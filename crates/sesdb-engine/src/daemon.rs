use crate::index::QueryFilters;
use crate::index::Sidecar;
use crate::ingest_batch::{
    ingest_sources_group_commit, BatchIngestConfig, ExistingSourceState, IngestTask,
};
use crate::model::*;
use crate::provider::{adapter, ProviderKind, SourceUnit, WatchTarget};
use crate::query_engine::{execute_scoped, requested_snapshot, ExecutionContext, QueryRequest};
use crate::read_service::{ReadService, WriteHandle};
use crate::{canonical_session_id, event_id, Paths, LOCAL_API_VERSION, RPC_VERSION};
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use fs2::FileExt;
use notify::{RecursiveMode, Watcher as NotifyWatcher};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use usl_core::{Record, SessionId, Store, StoreOpts, StoredRecord};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    pub enabled: bool,
    pub roots: Vec<PathBuf>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Config {
    pub providers: BTreeMap<String, ProviderConfig>,
    #[serde(default)]
    pub policy: BTreeMap<String, PolicyRule>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyRule {
    #[serde(default)]
    pub providers: Vec<String>,
    #[serde(default)]
    pub projects: Vec<String>,
    #[serde(default)]
    pub resource_labels: Vec<String>,
}

impl Default for Config {
    fn default() -> Self {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        Self {
            providers: crate::provider::default_all_provider_configs(&home),
            policy: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Descriptor {
    pub api_version: String,
    pub base_url: String,
    pub token: String,
    pub pid: u32,
    pub started_at_ms: u64,
}

pub struct Writer {
    pub paths: Paths,
    pub store: Store,
    pub sidecar: Sidecar,
    pub config: Config,
    pub degraded: bool,
    replay: ReplayState,
    hot_files: Vec<HotSource>,
    last_inventory_ms: u64,
    missing_since: BTreeMap<(String, String), u64>,
    _lock: File,
}

const MAX_HOT_FILES: usize = 128;
const INVENTORY_AUDIT_MS: u64 = 30_000;

#[derive(Clone)]
struct HotSource {
    provider: ProviderKind,
    source: SourceUnit,
    modified_ms: u64,
}

#[derive(Default)]
struct ReplayState {
    event_ids: HashSet<String>,
    sources: BTreeMap<(String, String), SourceCheckpoint>,
    hidden_generations: HashSet<(String, String, u64)>,
}

impl ReplayState {
    fn load(store: &Store) -> Result<Self, String> {
        let mut state = Self::default();
        // Reopen large archives without retaining every decompressed evidence body.
        let mut next = 0;
        while next < store.next_seq() {
            let page = store
                .scan_frames_from(next, 2048)
                .map_err(|e| e.to_string())?;
            next = page.last().ok_or("unexpected end of L1 during replay")?.seq + 1;
            for record in page {
                state.apply(&record);
            }
        }
        Ok(state)
    }

    fn apply(&mut self, record: &StoredRecord) {
        match record.kind {
            KIND_CANONICAL_EVENT => {
                if let Ok(body) = serde_json::from_slice::<CanonicalEventBody>(&record.body) {
                    self.event_ids.insert(body.event_id);
                }
            }
            KIND_SOURCE_CHECKPOINT => {
                if let Ok(checkpoint) = serde_json::from_slice::<SourceCheckpoint>(&record.body) {
                    self.sources.insert(
                        (checkpoint.provider.clone(), checkpoint.source_path.clone()),
                        checkpoint,
                    );
                }
            }
            KIND_VISIBILITY => {
                if let Ok(control) = serde_json::from_slice::<VisibilityControl>(&record.body) {
                    self.hidden_generations.insert((
                        control.provider,
                        control.source_path,
                        control.source_generation,
                    ));
                }
            }
            _ => {}
        }
    }

    fn source(&self, provider: &str, path: &str) -> Option<&SourceCheckpoint> {
        self.sources.get(&(provider.to_owned(), path.to_owned()))
    }

    fn source_paths(&self, provider: &str) -> Vec<String> {
        self.sources
            .iter()
            .filter(|((candidate, _), cp)| {
                candidate == provider && cp.tracking.as_deref() != Some("detached")
            })
            .map(|(k, _)| k)
            .map(|(_, path)| path.clone())
            .collect()
    }
}

fn provider_home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}
// Native watchers can return resolved paths (e.g. /private/var on macOS)
// while source identities and checkpoints use the configured spelling.
#[derive(Default)]
struct WatchRoots {
    physical: HashSet<PathBuf>,
    aliases: Vec<(PathBuf, PathBuf)>,
}
impl WatchRoots {
    fn new(configured: &HashSet<PathBuf>) -> Self {
        let mut roots = Self::default();
        for root in configured {
            let physical = root.canonicalize().unwrap_or_else(|_| root.clone());
            if physical != *root {
                roots.aliases.push((physical.clone(), root.clone()));
            }
            roots.physical.insert(physical);
        }
        roots
    }

    fn map_hints(&self, hints: &mut HashSet<PathBuf>) {
        // Resolve only configured roots, never an event path. The latter can
        // already be gone, or contain a link not followed by discovery.
        if self.aliases.is_empty() {
            return;
        }
        let mut extra = Vec::new();
        for path in hints.iter() {
            for (physical, configured) in &self.aliases {
                if let Ok(suffix) = path.strip_prefix(physical) {
                    extra.push(configured.join(suffix));
                }
            }
        }
        hints.extend(extra);
    }
}

fn effective_roots(config: &Config, kind: ProviderKind) -> Vec<PathBuf> {
    let roots = &config.providers[kind.name()].roots;
    if kind == ProviderKind::DsBot {
        crate::provider::deduplicate_ds_bot_roots(roots, &config.providers["deepseek"].roots)
    } else {
        roots.clone()
    }
}
impl Writer {
    pub fn open(paths: Paths) -> Result<Self, String> {
        std::fs::create_dir_all(&paths.home).map_err(|e| e.to_string())?;
        set_dir_private(&paths.home).map_err(|e| e.to_string())?;
        let lock_path = PathBuf::from(format!("{}.lock", paths.log.display()));
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)
            .map_err(|e| e.to_string())?;
        set_file_private(&lock_path).map_err(|e| e.to_string())?;
        lock.try_lock_exclusive()
            .map_err(|e| format!("SESDB store is already owned by another writer: {e}"))?;
        let store = if paths.log.exists() {
            Store::open(&paths.log, StoreOpts::default())
        } else {
            Store::create(&paths.log, StoreOpts::default())
        }
        .map_err(|e| e.to_string())?;
        set_file_private(&paths.log).map_err(|e| e.to_string())?;
        let replay = ReplayState::load(&store)?;
        let config = if paths.config.exists() {
            let saved: Config =
                serde_json::from_slice(&std::fs::read(&paths.config).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
            let mut value = Config::default();
            value.providers.extend(saved.providers);
            value.policy.extend(saved.policy);
            write_json_atomic(&paths.config, &value).map_err(|e| e.to_string())?;
            value
        } else {
            let value = Config::default();
            write_json_atomic(&paths.config, &value).map_err(|e| e.to_string())?;
            value
        };
        let authorization_policy_hash = hex::encode(Sha256::digest(
            serde_json::to_vec(&config.policy).map_err(|e| e.to_string())?,
        ));
        let sidecar = Sidecar::open_or_rebuild_with_policy(
            &paths.sqlite,
            &store,
            "local-redaction-v1",
            &authorization_policy_hash,
        )?;
        Ok(Self {
            paths,
            store,
            sidecar,
            config,
            degraded: false,
            replay,
            hot_files: Vec::new(),
            last_inventory_ms: 0,
            missing_since: BTreeMap::new(),
            _lock: lock,
        })
    }

    pub fn enable(&mut self, provider: ProviderKind, root: Option<PathBuf>) -> Result<(), String> {
        let mut next = self.config.clone();
        let config = next
            .providers
            .get_mut(provider.name())
            .ok_or("provider config missing")?;
        config.enabled = true;
        if let Some(path) = root {
            config.roots = vec![path];
        }
        self.replace_config(next)
    }
    pub fn disable(&mut self, provider: ProviderKind) -> Result<(), String> {
        let mut next = self.config.clone();
        next.providers
            .get_mut(provider.name())
            .ok_or("unknown provider")?
            .enabled = false;
        self.replace_config(next)
    }
    pub(crate) fn replace_config(&mut self, next: Config) -> Result<(), String> {
        write_json_atomic(&self.paths.config, &next).map_err(|e| e.to_string())?;
        self.config = next;
        self.hot_files.clear();
        self.last_inventory_ms = 0;
        Ok(())
    }
    pub fn discover(&self, selected: Option<ProviderKind>) -> Result<Value, String> {
        crate::c1_routes::discover_config(&self.config, &provider_home(), selected)
    }
    pub fn reconcile(&mut self, selected: Option<ProviderKind>) -> Result<Value, String> {
        self.reconcile_at(selected, now_ms())
    }

    fn reconcile_at(
        &mut self,
        selected: Option<ProviderKind>,
        reconciliation_ms: u64,
    ) -> Result<Value, String> {
        self.ensure_projection()?;
        let mut items = Vec::new();
        let mut errors = Vec::new();
        let mut missing = Vec::new();
        let mut counts = BTreeMap::new();
        for kind in ProviderKind::ALL_HARNESSES {
            if selected.is_some_and(|k| k != kind) || !self.config.providers[kind.name()].enabled {
                continue;
            }
            let roots = effective_roots(&self.config, kind);
            let discovered = match adapter(kind).discover(&roots) {
                Ok(v) => v,
                Err(error) => {
                    errors.push(json!({"provider":kind.name(),"error":error}));
                    continue;
                }
            };
            counts.insert(kind.name(), discovered.len());
            let seen: HashSet<_> = discovered.iter().map(|s| s.path.clone()).collect();
            for path in self.replay.source_paths(kind.name()) {
                if !seen.contains(&path) {
                    let key = (kind.name().to_string(), path.clone());
                    let since = *self.missing_since.entry(key).or_insert(reconciliation_ms);
                    if reconciliation_ms.saturating_sub(since) >= 5000 {
                        missing.push((kind, path));
                    }
                }
            }
            items.extend(discovered.into_iter().map(|s| (kind, s)));
        }
        if selected.is_none() {
            self.last_inventory_ms = reconciliation_ms;
        }
        let mut report = self.ingest(items)?;
        if !self.degraded {
            for (kind, path) in missing {
                if let Err(e) = self.retract_missing(kind, &path) {
                    errors.push(json!({"error":e}));
                    break;
                }
                self.missing_since
                    .insert((kind.name().to_string(), path), u64::MAX);
            }
        }
        report["indexedSources"]=json!(counts);
        report["errors"].as_array_mut().unwrap().extend(errors);
        report["asOfSeq"] = json!(self.store.next_seq());
        Ok(report)
    }

    fn ingest(&mut self, mut items: Vec<(ProviderKind, SourceUnit)>) -> Result<Value, String> {
        items.sort_unstable_by(|(a, x), (b, y)| (a.name(), &x.path).cmp(&(b.name(), &y.path)));
        items.dedup_by(|a, b| a.0 == b.0 && a.1.path == b.1.path);
        let mut tasks = Vec::with_capacity(items.len());
        for (provider, source) in items {
            let key = (provider.name().to_owned(), source.path.clone());
            let previous = self.replay.sources.get(&key);
            if previous.is_some_and(|cp| cp.tracking.as_deref() == Some("detached")) {
                continue;
            }
            let force_replacement = self.missing_since.remove(&key) == Some(u64::MAX)
                || previous.is_some_and(|cp| {
                    self.replay.hidden_generations.contains(&(
                        key.0.clone(),
                        key.1.clone(),
                        cp.generation,
                    ))
                });
            let previous = previous.map(|cp| ExistingSourceState {
                generation: cp.generation,
                committed_offset: cp.committed_offset,
                snapshot_length: cp.snapshot_length,
                chunks: cp.chunks.clone(),
            });
            if self.hot_files.len() < MAX_HOT_FILES
                || self
                    .hot_files
                    .last()
                    .is_some_and(|f| f.modified_ms < source.modified_ms)
            {
                self.remember_hot(provider, source.clone());
            }
            tasks.push(IngestTask {
                provider,
                source,
                previous,
                force_replacement,
            });
        }
        let result = ingest_sources_group_commit(
            &mut self.store,
            &mut self.sidecar,
            &mut self.replay.event_ids,
            &tasks,
            &BatchIngestConfig::default(),
        );
        let report = match result {
            Ok(v) => v,
            Err(e) => {
                self.degraded = true;
                self.replay = ReplayState::load(&self.store)?;
                return Ok(
                    json!({"errors":[{"error":e}],"sources":tasks.len(),"events":0,"degraded":true,"asOfSeq":self.store.next_seq()}),
                );
            }
        };
        for cp in report.checkpoints {
            self.replay
                .sources
                .insert((cp.provider.clone(), cp.source_path.clone()), cp);
        }
        let errors: Vec<_> = report
            .errors
            .into_iter()
            .map(|e| json!({"provider":e.provider,"path":e.path,"error":e.error}))
            .collect();
        Ok(
            json!({"sources":tasks.len(),"events":report.events_ingested,"errors":errors,"commitBatches":report.commit_batches,"recordsCommitted":report.records_committed,"degraded":false,"asOfSeq":self.store.next_seq()}),
        )
    }

    fn remember_hot(&mut self, provider: ProviderKind, source: SourceUnit) {
        self.hot_files.retain(|candidate| {
            !(candidate.provider == provider && candidate.source.path == source.path)
        });
        let modified_ms = source.modified_ms;
        self.hot_files.push(HotSource {
            provider,
            source,
            modified_ms,
        });
        self.hot_files.sort_by(|a, b| {
            b.modified_ms
                .cmp(&a.modified_ms)
                .then_with(|| a.source.path.cmp(&b.source.path))
        });
        self.hot_files.truncate(MAX_HOT_FILES);
    }

    pub(crate) fn hot_paths(&self) -> Vec<PathBuf> {
        self.hot_files
            .iter()
            .flat_map(|f| f.source.watch_targets.iter())
            .filter_map(|t| match t {
                WatchTarget::ExactFile { path } => Some(path.clone()),
                WatchTarget::Tree { .. } => None,
            })
            .collect()
    }

    pub fn watch_tick(&mut self, hints: Vec<PathBuf>) -> Result<Value, String> {
        self.watch_tick_at(hints, now_ms())
    }

    fn watch_tick_at(&mut self, hints: Vec<PathBuf>, tick_ms: u64) -> Result<Value, String> {
        self.ensure_projection()?;
        if self.last_inventory_ms == 0
            || tick_ms.saturating_sub(self.last_inventory_ms) >= INVENTORY_AUDIT_MS
        {
            return self.reconcile_at(None, tick_ms);
        }

        let mut candidates = Vec::new();
        let mut hints = hints;
        // An exact hit on the bounded hot set avoids rediscovering a 10k root.
        hints.retain(|path| {
            let mut found = false;
            for hot in &self.hot_files {
                if hot
                    .source
                    .watch_targets
                    .iter()
                    .any(|t| matches!(t,WatchTarget::ExactFile{path:p} if p==path))
                    && hot.source.artifacts.iter().all(|a| a.path.is_file())
                {
                    candidates.push((hot.provider, hot.source.clone()));
                    found = true;
                }
            }
            !found
        });
        if hints.is_empty() && candidates.is_empty() {
            candidates.extend(
                self.hot_files
                    .iter()
                    .filter(|h| h.source.artifacts.iter().all(|a| a.path.is_file()))
                    .map(|h| (h.provider, h.source.clone())),
            );
        } else {
            for kind in ProviderKind::ALL_HARNESSES {
                if !self.config.providers[kind.name()].enabled {
                    continue;
                }
                let roots = effective_roots(&self.config, kind);
                if !roots
                    .iter()
                    .any(|r| hints.iter().any(|p| p.starts_with(r) || r.starts_with(p)))
                {
                    continue;
                }
                for source in adapter(kind).discover(&roots)? {
                    if hints.iter().any(|p| {
                        source.watch_targets.iter().any(|t| match t {
                            WatchTarget::ExactFile { path } => p == path || path.starts_with(p),
                            WatchTarget::Tree { path } => {
                                p.starts_with(path) || path.starts_with(p)
                            }
                        }) || source
                            .artifacts
                            .iter()
                            .any(|a| p == &a.path || a.path.starts_with(p))
                    }) {
                        candidates.push((kind, source));
                    }
                }
            }
        }
        let mut report = self.ingest(candidates)?;
        report["audit"] = json!(false);
        Ok(report)
    }

    pub(crate) fn imported(&self, id: &str) -> bool {
        self.replay.event_ids.contains(id)
    }
    pub fn retract_missing(&mut self, provider: ProviderKind, path: &str) -> Result<(), String> {
        if let Some(generation) = self
            .replay
            .source(provider.name(), path)
            .map(|value| value.generation)
        {
            let control = VisibilityControl {
                version: 1,
                action: VisibilityAction::Retract,
                provider: provider.name().into(),
                source_path: path.into(),
                source_generation: generation,
                reason: "source deleted after grace period".into(),
            };
            self.append_project(vec![Record::new(
                parse_id(&canonical_session_id(provider.name(), path))?,
                KIND_VISIBILITY,
                now_ms(),
                serde_json::to_vec(&control).map_err(|e| e.to_string())?,
            )])?;
        }
        Ok(())
    }

    pub(crate) fn append_project(&mut self, records: Vec<Record>) -> Result<(), String> {
        if records.is_empty() {
            return Ok(());
        }
        let seqs = self
            .store
            .append_batch(&records)
            .map_err(|e| e.to_string())?;
        self.store.flush().map_err(|e| e.to_string())?;
        let stored = records
            .iter()
            .zip(seqs)
            .map(|(record, seq)| StoredRecord::from_record(seq, record))
            .collect::<Vec<_>>();
        for record in &stored {
            self.replay.apply(record);
        }
        if let Err(error) = self.sidecar.project(&stored) {
            self.degraded = true;
            return Err(format!(
                "L1 committed but sidecar projection failed: {error}"
            ));
        }
        self.degraded = false;
        Ok(())
    }

    pub(crate) fn ensure_projection(&mut self) -> Result<(), String> {
        let status = self.sidecar.status(self.store.next_seq(), self.degraded);
        if !self.degraded && status.built_through_seq == self.store.next_seq() {
            return Ok(());
        }
        self.degraded = true;
        self.sidecar
            .repair_live(&self.store)
            .map_err(|error| format!("sidecar is degraded and automatic repair failed: {error}"))?;
        self.degraded = false;
        Ok(())
    }

    pub fn rebuild(&mut self) -> Result<Value, String> {
        self.sidecar.rebuild_live(&self.store)?;
        self.degraded = false;
        Ok(serde_json::to_value(self.sidecar.status(self.store.next_seq(), false)).unwrap())
    }

    pub fn propose_memory(
        &mut self,
        content: String,
        scope: Value,
        evidence_seqs: Vec<u64>,
    ) -> Result<Value, String> {
        self.write_candidate(content, scope, evidence_seqs, None)
    }

    // Revision validation and append share the single writer. Any edited
    // content must pass the same evidence checks and be approved again.
    fn write_candidate(
        &mut self,
        content: String,
        scope: Value,
        mut evidence_seqs: Vec<u64>,
        prior: Option<(String, u64)>,
    ) -> Result<Value, String> {
        let content = content.trim().to_owned();
        if content.is_empty() || content.len() > 16_384 {
            return Err("memory content must contain 1..16384 bytes".into());
        }
        if scope.is_null() {
            return Err("memory scope is required".into());
        }
        evidence_seqs.sort_unstable();
        evidence_seqs.dedup();
        if evidence_seqs.is_empty() {
            return Err("memory requires at least one evidence seq".into());
        }
        for seq in &evidence_seqs {
            let valid = self
                .store
                .scan_all_limited(*seq, 1)
                .map_err(|error| error.to_string())?
                .first()
                .is_some_and(|record| record.seq == *seq && record.kind == KIND_EVIDENCE);
            if !valid {
                return Err(format!(
                    "evidence seq {seq} does not identify native evidence"
                ));
            }
        }
        let (memory_id, revision) = if let Some((id, expected)) = prior {
            let current = self.sidecar.memory(&id)?.ok_or("memory not found")?;
            if current["revision"].as_u64() != Some(expected) {
                return Err("memory revision conflict".into());
            }
            (id, expected.checked_add(1).ok_or("memory revision overflow")?)
        } else {
            let mut nonce = [0u8; 32];
            rand::rng().fill_bytes(&mut nonce);
            (event_id(&[content.as_bytes(), &nonce]), 1)
        };
        self.append_memory(MemoryRecord {
            version: 1,
            memory_id: memory_id.clone(),
            action: MemoryAction::Candidate,
            content,
            scope,
            evidence_seqs,
            revision,
            updated_at_ms: now_ms(),
        })?;
        self.sidecar
            .memory(&memory_id)?
            .ok_or("memory projection missing".into())
    }

    pub fn decide_memory(
        &mut self,
        id: &str,
        expected_revision: u64,
        action: MemoryAction,
    ) -> Result<Value, String> {
        let current = self.sidecar.memory(id)?.ok_or("memory not found")?;
        let revision = current["revision"]
            .as_u64()
            .ok_or("memory revision missing")?;
        if revision != expected_revision {
            return Err(format!(
                "memory revision conflict: expected {expected_revision}, current {revision}"
            ));
        }
        let status = current["status"].as_str().unwrap_or("unknown");
        match action {
            MemoryAction::Approve if status != "candidate" => {
                return Err("only candidate memory can be approved".into())
            }
            MemoryAction::Revoke if status != "approved" => {
                return Err("only approved memory can be revoked".into())
            }
            MemoryAction::Candidate => return Err("invalid memory decision".into()),
            _ => {}
        }
        let evidence_seqs = current["evidenceSeqs"]
            .as_array()
            .ok_or("memory evidence missing")?
            .iter()
            .map(|value| value.as_u64().ok_or("invalid memory evidence"))
            .collect::<Result<Vec<_>, _>>()?;
        self.append_memory(MemoryRecord {
            version: 1,
            memory_id: id.into(),
            action,
            content: current["content"]
                .as_str()
                .ok_or("memory content missing")?
                .into(),
            scope: current["scope"].clone(),
            evidence_seqs,
            revision: revision + 1,
            updated_at_ms: now_ms(),
        })?;
        self.sidecar
            .memory(id)?
            .ok_or("memory projection missing".into())
    }

    fn append_memory(&mut self, memory: MemoryRecord) -> Result<(), String> {
        let session = parse_id(&canonical_session_id("memory", &memory.memory_id))?;
        self.append_project(vec![Record::new(
            session,
            KIND_MEMORY,
            memory.updated_at_ms,
            serde_json::to_vec(&memory).map_err(|error| error.to_string())?,
        )])
    }
}

#[derive(Clone)]
struct AppState {
    reads: ReadService,
    writes: WriteHandle,
    token: String,
    read_token: String,
    browser_codes: Arc<Mutex<BTreeMap<String, u64>>>,
    credentials: Arc<Mutex<BTreeMap<String, CredentialRecord>>>,
    allowed_authorities: Arc<HashSet<String>>,
    shutdown: Arc<Mutex<Option<oneshot::Sender<()>>>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CredentialRecord {
    id: String,
    kind: String,
    token_hash: String,
    revoked: bool,
}

const BROWSER_CODE_TTL_MS: u64 = 60_000;

fn principal_scopes(kind: &str) -> &'static [&'static str] {
    match kind {
        "desktop" => &[
            "query:read",
            "evidence:redacted",
            "evidence:raw",
            "memory:propose",
            "memory:approve",
            "settings:write",
            "index:write",
        ],
        "browser" | "skill" => &["query:read", "evidence:redacted", "memory:propose"],
        _ => &[],
    }
}
fn scopes_for_management(kind: &str) -> bool {
    kind == "desktop"
}
fn credentials_path(home: &Path) -> PathBuf {
    home.join("auth/credentials.json")
}
fn load_credentials(home: &Path) -> BTreeMap<String, CredentialRecord> {
    std::fs::read(credentials_path(home))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}
fn save_credentials(
    home: &Path,
    credentials: &BTreeMap<String, CredentialRecord>,
) -> Result<(), String> {
    write_json_atomic(&credentials_path(home), credentials).map_err(|e| e.to_string())
}

pub async fn run(paths: Paths) -> Result<Descriptor, String> {
    let writer = Writer::open(paths.clone())?;
    let (reads, writes) = crate::read_service::start(writer)?;
    serve(reads, writes).await
}
mod wave;
pub async fn serve(reads: ReadService, writes: WriteHandle) -> Result<Descriptor, String> {
    let paths = reads.paths.clone();
    let remote = if let Ok(addr) = std::env::var("SESDB_REMOTE_BIND") {
        let node = crate::remote_sync::RemoteSyncNode::from_daemon(
            reads.clone(),
            writes.clone(),
            "sesdbd",
        )?;
        Some(
            crate::k2_routes::start_remote_server(
                addr.parse().map_err(|_| "invalid SESDB_REMOTE_BIND")?,
                Arc::new(node),
            )
            .await?,
        )
    } else {
        None
    };
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| e.to_string())?;
    let address = listener.local_addr().map_err(|e| e.to_string())?;
    let mut secret = [0u8; 32];
    rand::rng().fill_bytes(&mut secret);
    let token = hex::encode(secret);
    rand::rng().fill_bytes(&mut secret);
    let read_token = hex::encode(secret);
    let descriptor = Descriptor {
        api_version: LOCAL_API_VERSION.into(),
        base_url: format!("http://{address}"),
        token: token.clone(),
        pid: std::process::id(),
        started_at_ms: now_ms(),
    };
    write_json_atomic(&paths.descriptor, &descriptor).map_err(|e| e.to_string())?;
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    let state = AppState {
        reads,
        writes,
        token,
        read_token,
        browser_codes: Arc::new(Mutex::new(BTreeMap::new())),
        credentials: Arc::new(Mutex::new(load_credentials(&paths.home))),
        allowed_authorities: Arc::new(HashSet::from([
            format!("127.0.0.1:{}", address.port()),
            format!("localhost:{}", address.port()),
        ])),
        shutdown: Arc::new(Mutex::new(Some(shutdown_tx))),
    };
    let watcher_state = state.clone();
    let watcher_descriptor = paths.descriptor.clone();
    let watcher_hints = Arc::new(Mutex::new(HashSet::<PathBuf>::new()));
    let notify_hints = watcher_hints.clone();
    let mut notify_watcher = notify::RecommendedWatcher::new(
        move |event: notify::Result<notify::Event>| {
            if let Ok(event) = event {
                if event.kind.is_access() {
                    return;
                }
                if let Ok(mut hints) = notify_hints.lock() {
                    hints.extend(event.paths);
                }
            }
        },
        notify::Config::default().with_poll_interval(std::time::Duration::from_millis(25)),
    )
    .ok();
    let watcher_task = tokio::spawn(async move {
        let mut roots = HashSet::new();
        let mut watched = WatchRoots::default();
        let mut observed = BTreeMap::new();
        let mut last = std::time::Instant::now();
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            if !watcher_descriptor.exists() {
                break;
            }
            let current = watcher_state.reads.snapshot();
            let next: HashSet<_> = ProviderKind::ALL_HARNESSES
                .into_iter()
                .filter(|k| current.config.providers[k.name()].enabled)
                .flat_map(|k| effective_roots(&current.config, k))
                .collect();
            let hot_paths=current.hot_paths.clone();
            drop(current);
            let changed = roots != next;
            if changed {
                let incoming = WatchRoots::new(&next);
                if let Some(w) = notify_watcher.as_mut() {
                    for r in watched.physical.difference(&incoming.physical) {
                        let _ = w.unwatch(r);
                    }
                    for r in incoming.physical.difference(&watched.physical) {
                        let _ = w.watch(r, RecursiveMode::Recursive);
                    }
                }
                watched = incoming;
                roots = next;
                // Coalesce initial root registration with an explicit reconcile.
                // Registration happens first so no changes can be lost.
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
            let mut hints: HashSet<PathBuf> = watcher_hints
                .lock()
                .map(|mut h| h.drain().collect())
                .unwrap_or_default();
            watched.map_hints(&mut hints);
            // FSEvents may coalesce a hot file notification beyond our latency budget.
            // Compare metadata only and send changed paths to the single writer.
            if changed {
                observed.clear();
            }
            for file in &hot_paths {
                let stamp = std::fs::metadata(file)
                    .ok()
                    .map(|m| (m.len(), m.modified().ok()));
                // A write can land between discovery and this path's first
                // poll. Recheck a newly promoted file once against its checkpoint.
                let prior = observed.insert(file.clone(), stamp);
                if prior.map_or(stamp.is_some(), |previous| previous != stamp) {
                    hints.insert(file.clone());
                }
            }
            if observed.len() > MAX_HOT_FILES * 4 {
                observed.retain(|f, _| hot_paths.contains(f));
            }
            let hints: Vec<_> = hints.into_iter().collect();
            if roots.is_empty()
                || (!changed
                    && hints.is_empty()
                    && last.elapsed().as_millis() < INVENTORY_AUDIT_MS as u128)
            {
                continue;
            }
            last = std::time::Instant::now();
            let writes = watcher_state.writes.clone();
            if let Ok(Err(e)) =
                tokio::task::spawn_blocking(move || writes.call(move |w| w.watch_tick(hints))).await
            {
                eprintln!("watch tick: {e}");
            }
        }
    });
    let app = Router::new()
        .route("/health", get(health))
        .route("/capabilities", get(capabilities))
        .route("/providers", get(providers))
        .route("/providers/discover", get(discover_all))
        .route("/providers/{provider}/enable", post(enable))
        .route("/providers/{provider}/disable", post(disable))
        .route("/providers/{provider}/reconcile", post(reconcile_one))
        .route("/index/status", get(index_status))
        .route("/index/reconcile", post(reconcile_all))
        .route("/index/rebuild", post(rebuild))
        .route("/sessions", get(sessions))
        .route("/sessions/{id}", get(session))
        .route("/sessions/{id}/events", get(events))
        .route("/search", get(search))
        .route("/v1/query/execute", post(query_execute))
        .route("/v1/query/explain", post(query_explain))
        .route("/v1/sql/query", post(sql_query))
        .route("/v1/auth/credentials", post(issue_credential))
        .route("/v1/auth/credentials/{id}/revoke", post(revoke_credential))
        .route("/evidence/{seq}", get(evidence))
        .route("/memory", get(memories))
        .route(
            "/memory/candidates",
            get(memory_candidates).post(propose_memory),
        )
        .route("/memory/{id}", get(memory))
        .route("/memory/{id}/revisions", post(revise_memory))
        .route("/memory/{id}/approve", post(approve_memory))
        .route("/memory/{id}/revoke", post(revoke_memory))
        .route("/rpc", post(rpc))
        .route("/daemon/stop", post(stop))
        .route("/browser-session", post(browser_session))
        .route("/auth/browser", get(browser_auth))
        .route("/console", get(console))
        .route("/console-mode.js", get(console_mode))
        .route("/universal-session-log/console-mode.js", get(console_mode))
        .fallback(get(static_asset))
        .with_state(state.clone())
        .merge(wave::router(state.clone()))
        .merge(crate::h_routes::router(
            crate::h_routes::HRouteState {
                read_pool: {
                    let reads = state.reads.clone();
                    Arc::new(move || reads.snapshot().pool.clone())
                },
                sesdb_home: paths.home.clone(),
                user_home: None,
                auth_guard: Some({
                    let guard_state = state.clone();
                    Arc::new(move |headers, is_write| {
                        let who = authorized(headers, &guard_state, is_write)?;
                        let needed = if is_write { "settings:write" } else { "query:read" };
                        if !who.scopes.iter().any(|s| s == needed) {
                            return Err(api_error(
                                StatusCode::FORBIDDEN,
                                "permission_denied",
                                "insufficient scope",
                            ));
                        }
                        Ok(())
                    })
                }),
            },
        ));
    let app = app.clone()
        .merge(crate::ui_routes::router(app, state.reads, state.writes, state.token, address))
        .into_make_service_with_connect_info::<std::net::SocketAddr>();
    let cleanup = paths.descriptor.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = shutdown_rx.await;
            })
            .await;
        watcher_task.abort();
        drop(remote);
        let _ = std::fs::remove_file(cleanup);
    });
    Ok(descriptor)
}

#[derive(Clone)]
struct AuthorizationPrincipal {
    id: String,
    kind: String,
    scopes: Vec<String>,
}

fn authorized(
    headers: &HeaderMap,
    state: &AppState,
    management: bool,
) -> Result<AuthorizationPrincipal, Response> {
    validate_local_request(headers, state)?;
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    if bearer == Some(&state.token) {
        return Ok(AuthorizationPrincipal {
            id: "owner".into(),
            kind: "owner".into(),
            scopes: [
                "query:read",
                "evidence:redacted",
                "evidence:raw",
                "memory:propose",
                "memory:approve",
                "settings:write",
                "index:write",
                "sql:read",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect(),
        });
    }
    if let Some(token) = bearer {
        let digest = hex::encode(Sha256::digest(token.as_bytes()));
        if let Ok(credentials) = state.credentials.lock() {
            if let Some(record) = credentials
                .values()
                .find(|record| !record.revoked && record.token_hash == digest)
            {
                let scopes = principal_scopes(&record.kind)
                    .iter()
                    .copied()
                    .map(str::to_owned)
                    .collect();
                if management && !scopes_for_management(&record.kind) {
                    return Err(api_error(
                        StatusCode::FORBIDDEN,
                        "permission_denied",
                        "management scope is required",
                    ));
                }
                return Ok(AuthorizationPrincipal {
                    id: record.id.clone(),
                    kind: record.kind.clone(),
                    scopes,
                });
            }
        }
    }
    if !management {
        if let Some(cookie) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
            if cookie
                .split(';')
                .any(|v| v.trim() == format!("sesdb_read={}", state.read_token))
            {
                return Ok(AuthorizationPrincipal {
                    id: "browser".into(),
                    kind: "browser".into(),
                    scopes: ["query:read", "evidence:redacted", "memory:propose"]
                        .into_iter()
                        .map(str::to_owned)
                        .collect(),
                });
            }
        }
    }
    Err(api_error(
        StatusCode::UNAUTHORIZED,
        "permission_denied",
        "unauthorized",
    ))
}

fn validate_local_request(headers: &HeaderMap, state: &AppState) -> Result<(), Response> {
    let host = crate::ui_routes::single(headers, "host");
    if !host.is_some_and(|value| state.allowed_authorities.contains(value)) {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "host is not allowed",
        ));
    }
    if headers.contains_key(header::ORIGIN) {
        let Some(origin) = crate::ui_routes::single(headers, "origin") else {
            return Err(api_error(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "invalid origin header",
            ));
        };
        let parsed = origin.parse::<Uri>().ok();
        let allowed = parsed.as_ref().is_some_and(|uri| {
            uri.scheme_str() == Some("http")
                && uri
                    .authority()
                    .is_some_and(|authority| state.allowed_authorities.contains(authority.as_str()))
                && uri.path() == "/"
                && uri.query().is_none()
        });
        if !allowed {
            return Err(api_error(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "origin is not allowed",
            ));
        }
    }
    Ok(())
}
fn api_error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({"code":code,"message":message,"details":{},"retryable":false})),
    )
        .into_response()
}
fn internal(error: String) -> Response {
    api_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error", &error)
}
/// Runs a synchronous writer operation off the async scheduler. Writer work
/// (reconcile, rebuild, appends) can hold the lock for many seconds; running
/// it directly on an axum worker stalls the whole runtime (timers included),
/// which is what let CLI health probes time out and orphan live daemons.
/// block_in_place hands the worker's scheduling duties to a spare thread for
/// the duration, so /health and other requests keep flowing. The writer
/// mutex still serializes all access: the single-writer invariant is kept.
async fn with_writer<T: Serialize + Send + 'static>(
    headers: HeaderMap,
    state: AppState,
    management: bool,
    f: impl FnOnce(&mut Writer) -> Result<T, String> + Send + 'static,
) -> Response {
    if let Err(r) = authorized(&headers, &state, management) {
        return r;
    }
    blocking(move || state.writes.call(f)).await
}
async fn with_scope<T: Serialize + Send + 'static>(
    headers: HeaderMap,
    state: AppState,
    scope: &str,
    f: impl FnOnce(&mut Writer) -> Result<T, String> + Send + 'static,
) -> Response {
    let principal = match authorized(&headers, &state, false) {
        Ok(value) => value,
        Err(response) => return response,
    };
    if !principal.scopes.iter().any(|candidate| candidate == scope) {
        return api_error(
            StatusCode::FORBIDDEN,
            "permission_denied",
            &format!("{scope} scope is required"),
        );
    }
    blocking(move || state.writes.call(f)).await
}
async fn blocking<T: Serialize + Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Response {
    match tokio::task::spawn_blocking(f).await {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => internal(e),
        Err(e) => internal(e.to_string()),
    }
}
async fn health(State(s): State<AppState>, h: HeaderMap) -> Response {
    if let Err(response) = authorized(&h, &s, false) {
        return response;
    }
    match health_state(&s) {
        Ok(payload) => Json(payload).into_response(),
        Err(response) => response,
    }
}

/// Liveness snapshot that never queues behind the writer lock. A reconcile
/// holds that lock for the whole pass; a blocked /health let CLI clients
/// declare the live daemon stale, unlink its descriptor, and spawn an orphan.
/// While the writer is busy the probe still answers with busy/indexing flags;
/// live index details are included whenever the lock is free.
fn health_state(state: &AppState) -> Result<Value, Response> {
    let p = state.reads.snapshot();
    let busy = state.reads.busy();
    Ok(
        json!({"ok":true,"apiVersion":LOCAL_API_VERSION,"degraded":p.status.degraded,"asOfSeq":p.log.next_seq,"busy":busy,"indexing":busy}),
    )
}
async fn capabilities(State(s): State<AppState>, h: HeaderMap) -> Response {
    if let Err(e) = authorized(&h, &s, false) {
        return e;
    }
    Json(
            json!({"apiVersion":LOCAL_API_VERSION,"rpcVersion":RPC_VERSION,"providers":ProviderKind::ALL_HARNESSES.map(|k|k.name()),"features":["fts5","evidence","rebuild","sessions","approvedMemory","sessionql"],"unavailable":["semanticSearch","match","traverse","subscription"],"queryPlane":{"apiVersion":"query.usl.dev/v1","irVersions":["1.0"],"sources":["sessions","events","turns","messages","tools","approvals","artifacts","chunks","lineage","insights"],"stages":["where","search:text","project","sort","limit","group","summarize"],"indexes":["structured","fulltext","lineage","analytics"],"limits":{"defaultPageSize":100,"maxPageSize":1000,"maxSnapshotScanRows":100000,"queryTimeoutMs":10000,"sqlMaxRows":10000,"sqlMaxMemoryBytes":268435456}}}),
        ).into_response()
}

async fn query_execute(State(s): State<AppState>, h: HeaderMap, body: Bytes) -> Response {
    if let Err(response) = authorized(&h, &s, false) {
        return response;
    }
    let request = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                &error.to_string(),
            )
        }
    };
    query_request(s, h, request, false).await
}

async fn query_explain(State(s): State<AppState>, h: HeaderMap, body: Bytes) -> Response {
    if let Err(response) = authorized(&h, &s, false) {
        return response;
    }
    let request = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                &error.to_string(),
            )
        }
    };
    query_request(s, h, request, true).await
}

async fn query_request(
    state: AppState,
    headers: HeaderMap,
    request: QueryRequest,
    explain: bool,
) -> Response {
    // Authentication and scope resolution deliberately happen before parsing,
    // planning, row counts, cursor validation, or cache lookup.
    let principal = match authorized(&headers, &state, false) {
        Ok(value) if value.scopes.iter().any(|scope| scope == "query:read") => value,
        Ok(_) => {
            return api_error(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "query:read scope is required",
            )
        }
        Err(response) => return response,
    };
    if let crate::query_engine::Freshness::Wait { timeout_ms } = request.freshness {
        if timeout_ms <= 10_000 {
            if let Err(e) = state.reads.wait(timeout_ms).await {
                return api_error(StatusCode::REQUEST_TIMEOUT, "index_timeout", &e);
            }
        }
    }
    tokio::task::spawn_blocking(move || {
        let p = state.reads.snapshot();
        let policy_json = serde_json::to_string(&p.config.policy).unwrap_or_default();
        let authorization_hash = hex::encode(Sha256::digest(format!(
            "{}:{}:{}:{:?}:{}",
            state.reads.paths.home.display(),
            principal.kind,
            principal.id,
            principal.scopes,
            policy_json
        )));
        let db = match p.pool.acquire() {
            Ok(c) => c,
            Err(e) => return internal(e),
        };
        let (generation, built_through_seq) = match db.query_row(
            "SELECT generation,built_through_seq FROM meta WHERE singleton=1",
            [],
            |r| Ok((r.get::<_, u64>(0)?, r.get::<_, u64>(1)?)),
        ) {
            Ok(m) => m,
            Err(e) => return internal(e.to_string()),
        };
        match requested_snapshot(
            &request,
            state.token.as_bytes(),
            &authorization_hash,
            now_ms(),
        ) {
            Ok(Some((g, seq))) if g != generation || seq != built_through_seq => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "cursor_expired",
                    "snapshot has advanced",
                )
            }
            Err(v) => return (StatusCode::BAD_REQUEST, Json(v)).into_response(),
            _ => {}
        }
        match execute_scoped(
            request,
            &db,
            ExecutionContext {
                secret: state.token.as_bytes(),
                authorization_hash: &authorization_hash,
                generation,
                built_through_seq,
                committed_seq: p.log.next_seq.max(built_through_seq),
                now_ms: now_ms(),
            },
            explain,
            p.config.policy.get(&principal.kind),
            principal.scopes.iter().any(|s| s == "evidence:raw"),
        ) {
            Ok(mut value) => {
                if value["rows"].as_array().is_some_and(Vec::is_empty) {
                    value["emptyReason"] = json!(wave::empty_reason(&db, &p.config));
                }
                Json(value).into_response()
            }
            Err(value) => {
                let code = value
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("invalid_query");
                let status = if code == "permission_denied" {
                    StatusCode::FORBIDDEN
                } else {
                    StatusCode::BAD_REQUEST
                };
                (status, Json(value)).into_response()
            }
        }
    })
    .await
    .unwrap_or_else(|e| internal(e.to_string()))
}

pub(crate) fn policy_allows(row: &Value, rule: &PolicyRule) -> bool {
    let provider = row
        .get("provider")
        .and_then(Value::as_str)
        .or_else(|| row.pointer("/provenance/runtime").and_then(Value::as_str));
    if !rule.providers.is_empty()
        && !provider.is_some_and(|value| rule.providers.iter().any(|allowed| allowed == value))
    {
        return false;
    }
    let project = row
        .get("project")
        .and_then(Value::as_str)
        .or_else(|| row.pointer("/scope/project").and_then(Value::as_str))
        .or_else(|| row.pointer("/payload/project").and_then(Value::as_str));
    if !rule.projects.is_empty()
        && !project.is_some_and(|value| rule.projects.iter().any(|allowed| allowed == value))
    {
        return false;
    }
    if !rule.resource_labels.is_empty() {
        let labels = row
            .get("resourceLabels")
            .and_then(Value::as_array)
            .or_else(|| {
                row.pointer("/scope/resourceLabels")
                    .and_then(Value::as_array)
            })
            .or_else(|| {
                row.pointer("/payload/resourceLabels")
                    .and_then(Value::as_array)
            });
        if !labels.is_some_and(|values| {
            !values.is_empty()
                && values.iter().all(|label| {
                    label.as_str().is_some_and(|label| {
                        rule.resource_labels.iter().any(|allowed| allowed == label)
                    })
                })
        }) {
            return false;
        }
    }
    true
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SqlQueryBody {
    sql: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssueCredentialBody {
    kind: String,
}

async fn issue_credential(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<IssueCredentialBody>,
) -> Response {
    let principal = match authorized(&headers, &state, true) {
        Ok(value) => value,
        Err(response) => return response,
    };
    if principal.kind != "owner" {
        return api_error(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "only owner may issue credentials",
        );
    }
    if !["desktop", "skill"].contains(&body.kind.as_str()) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_parameter",
            "credential kind must be desktop or skill",
        );
    }
    let mut secret = [0u8; 32];
    rand::rng().fill_bytes(&mut secret);
    let token = hex::encode(secret);
    let digest = hex::encode(Sha256::digest(token.as_bytes()));
    let id = digest[..24].to_owned();
    let record = CredentialRecord {
        id: id.clone(),
        kind: body.kind.clone(),
        token_hash: digest,
        revoked: false,
    };
    let mut credentials = match state.credentials.lock() {
        Ok(value) => value,
        Err(_) => return internal("credential lock poisoned".into()),
    };
    credentials.insert(id.clone(), record);
    if let Err(error) = save_credentials(&state.reads.paths.home, &credentials) {
        return internal(error);
    }
    Json(json!({"id":id,"kind":body.kind,"token":token,"scopes":principal_scopes(&body.kind)}))
        .into_response()
}

async fn revoke_credential(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let principal = match authorized(&headers, &state, true) {
        Ok(value) => value,
        Err(response) => return response,
    };
    if principal.kind != "owner" {
        return api_error(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "only owner may revoke credentials",
        );
    }
    let mut credentials = match state.credentials.lock() {
        Ok(value) => value,
        Err(_) => return internal("credential lock poisoned".into()),
    };
    let Some(record) = credentials.get_mut(&id) else {
        return api_error(StatusCode::NOT_FOUND, "not_found", "credential not found");
    };
    record.revoked = true;
    if let Err(error) = save_credentials(&state.reads.paths.home, &credentials) {
        return internal(error);
    }
    Json(json!({"id":id,"revoked":true})).into_response()
}

async fn sql_query(State(state): State<AppState>, headers: HeaderMap, raw_body: Bytes) -> Response {
    let principal = match authorized(&headers, &state, true) {
        Ok(value) => value,
        Err(response) => return response,
    };
    if !principal.scopes.iter().any(|scope| scope == "sql:read") {
        return api_error(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "sql:read scope is required",
        );
    }
    let body: SqlQueryBody = match serde_json::from_slice(&raw_body) {
        Ok(value) => value,
        Err(error) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                &error.to_string(),
            )
        }
    };
    let p = state.reads.snapshot();
    tokio::task::spawn_blocking(move || {
        use crate::sql_sandbox::*;
        match execute_sandboxed_sql(
            &p.pool,
            &SqlSandboxRequest {
                sql: body.sql,
                params: vec![],
                max_rows: Some(10000),
                max_bytes: None,
                timeout_ms: None,
            },
        ) {
            Ok(result) => {
                let mut v = json!(result);
                v["warnings"] = json!([]);
                Json(v).into_response()
            }
            Err(e) => api_error(StatusCode::BAD_REQUEST, "invalid_sql", &e.message),
        }
    })
    .await
    .unwrap_or_else(|e| internal(e.to_string()))
}

async fn providers(State(s): State<AppState>, h: HeaderMap) -> Response {
    if let Err(e) = authorized(&h, &s, false) {
        return e;
    }
    Json(json!({"providers":s.reads.snapshot().config.providers})).into_response()
}
#[derive(Deserialize)]
struct DiscoverQuery {
    provider: Option<String>,
}
async fn discover_all(
    State(s): State<AppState>,
    h: HeaderMap,
    Query(q): Query<DiscoverQuery>,
) -> Response {
    if let Err(e) = authorized(&h, &s, false) {
        return e;
    }
    blocking(move || {
        let selected = match q.provider.as_deref() {
            Some(value) => Some(ProviderKind::parse(value).ok_or("unknown provider")?),
            None => None,
        };
        crate::c1_routes::discover_config(&s.reads.snapshot().config, &provider_home(), selected)
    })
    .await
}
#[derive(Deserialize)]
struct RootBody {
    root: Option<PathBuf>,
}
async fn enable(
    State(s): State<AppState>,
    h: HeaderMap,
    AxumPath(p): AxumPath<String>,
    body: Option<Json<RootBody>>,
) -> Response {
    with_writer(h, s, true, move |w| {
        let k = ProviderKind::parse(&p).ok_or("unknown provider")?;
        w.enable(k, body.and_then(|v| v.0.root))?;
        Ok(json!({"ok":true}))
    })
    .await
}
async fn disable(
    State(s): State<AppState>,
    h: HeaderMap,
    AxumPath(p): AxumPath<String>,
) -> Response {
    with_writer(h, s, true, move |w| {
        w.disable(ProviderKind::parse(&p).ok_or("unknown provider")?)?;
        Ok(json!({"ok":true}))
    })
    .await
}
async fn reconcile_one(
    State(s): State<AppState>,
    h: HeaderMap,
    AxumPath(p): AxumPath<String>,
) -> Response {
    with_writer(h, s, true, move |w| {
        w.reconcile(Some(ProviderKind::parse(&p).ok_or("unknown provider")?))
    })
    .await
}
async fn reconcile_all(State(s): State<AppState>, h: HeaderMap) -> Response {
    with_writer(h, s, true, move |w| w.reconcile(None)).await
}
async fn index_status(State(s): State<AppState>, h: HeaderMap) -> Response {
    if let Err(response) = authorized(&h, &s, false) {
        return response;
    }
    match index_status_state(&s) {
        Ok(payload) => Json(payload).into_response(),
        Err(response) => response,
    }
}

/// Index-status snapshot that never queues behind the writer lock. During a
/// long reconcile, status pollers waiting on the mutex pile up and can starve
/// the very reconcile request they are waiting for; while the writer is busy
/// the route answers with busy/indexing flags instead of full details, and
/// live details are included whenever the lock is free.
fn index_status_state(state: &AppState) -> Result<Value, Response> {
    if state.reads.busy() {
        return Ok(json!({"busy":true,"indexing":true}));
    }
    let mut value = json!(state.reads.snapshot().status);
    let paths = &state.reads.paths;
    value["legacySidecar"] = if paths.sqlite.exists() {
        json!({"path":paths.sqlite,"used":false,"safeToDelete":true})
    } else {
        Value::Null
    };
    value["generationsRoot"] = json!(paths.home.join("indexes"));
    value["busy"] = json!(false);
    value["indexing"] = json!(false);
    Ok(value)
}
async fn rebuild(State(s): State<AppState>, h: HeaderMap) -> Response {
    with_writer(h, s, true, Writer::rebuild).await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListQuery {
    limit: Option<usize>,
    cursor: Option<String>,
    provider: Option<String>,
    project: Option<String>,
    session_id: Option<String>,
    from_ms: Option<u64>,
    to_ms: Option<u64>,
}
async fn sessions(State(s): State<AppState>, h: HeaderMap, Query(q): Query<ListQuery>) -> Response {
    let limit = q.limit.unwrap_or(100).min(1000);
    let filters = match checked_filters(q.provider, q.project, q.session_id, q.from_ms, q.to_ms) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, "invalid_parameter", &error),
    };
    let request = match compatibility_query("sessions", None, &filters, limit, q.cursor) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, "invalid_request", &error),
    };
    adapt_query_response(
        query_request(s, h, request, false).await,
        &filters,
        limit,
        false,
    )
    .await
}
async fn session(
    State(s): State<AppState>,
    h: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let filters = QueryFilters {
        session_id: Some(id),
        ..Default::default()
    };
    let request = match compatibility_query("sessions", None, &filters, 1, None) {
        Ok(q) => q,
        Err(e) => return internal(e),
    };
    let r = query_request(s, h, request, false).await;
    if !r.status().is_success() {
        return r;
    }
    let bytes = axum::body::to_bytes(r.into_body(), 1024 * 1024)
        .await
        .unwrap_or_default();
    let data: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    if data["rows"][0].is_null() {
        return api_error(StatusCode::NOT_FOUND, "not_found", "session not found");
    }
    let mut v = data["rows"][0].clone();
    v["id"] = v["sessionId"].clone();
    v["status"] = json!("synced");
    Json(v).into_response()
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventsQuery {
    limit: Option<usize>,
    history: Option<bool>,
    cursor: Option<String>,
    from_ms: Option<u64>,
    to_ms: Option<u64>,
}
async fn events(
    State(s): State<AppState>,
    h: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<EventsQuery>,
) -> Response {
    let history = q.history.unwrap_or(false);
    let limit = q.limit.unwrap_or(1000).min(1000);
    let filters = match checked_filters(None, None, Some(id), q.from_ms, q.to_ms) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, "invalid_parameter", &error),
    };
    let request = match compatibility_query("events", None, &filters, limit, q.cursor) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, "invalid_request", &error),
    };
    adapt_query_response(
        query_request(s, h, request, false).await,
        &filters,
        limit,
        history,
    )
    .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchQuery {
    exclude_session_id: Option<String>,
    freshness: Option<String>,
    timeout_ms: Option<u64>,
    #[serde(default)]
    exact: bool,
    q: String,
    limit: Option<usize>,
    history: Option<bool>,
    cursor: Option<String>,
    provider: Option<String>,
    project: Option<String>,
    session_id: Option<String>,
    from_ms: Option<u64>,
    to_ms: Option<u64>,
}
async fn wait_for_index(s: &AppState, kind: &str, timeout: Option<u64>) -> Result<(), Response> {
    match kind {
        "indexed" => Ok(()),
        "wait" if timeout.unwrap_or(1000) <= 10000 => s
            .reads
            .wait(timeout.unwrap_or(1000))
            .await
            .map_err(|e| api_error(StatusCode::REQUEST_TIMEOUT, "index_timeout", &e)),
        _ => Err(api_error(
            StatusCode::BAD_REQUEST,
            "invalid_parameter",
            "invalid freshness or timeout",
        )),
    }
}
async fn search(State(s): State<AppState>, h: HeaderMap, Query(q): Query<SearchQuery>) -> Response {
    let history = q.history.unwrap_or(false);
    let limit = q.limit.unwrap_or(100).min(1000);
    let filters = match checked_filters(q.provider, q.project, q.session_id, q.from_ms, q.to_ms) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, "invalid_parameter", &error),
    };
    let mut request = match compatibility_query("events", Some(q.q), &filters, limit, q.cursor) {
        Ok(value) => value,
        Err(error) => return api_error(StatusCode::BAD_REQUEST, "invalid_request", &error),
    };
    if let Err(e) = authorized(&h, &s, false) {
        return e;
    }
    if let Some(f) = q.freshness {
        if let Err(e) = wait_for_index(&s, &f, q.timeout_ms).await {
            return e;
        }
    }
    if let Some(exclude) = q.exclude_session_id {
        if let crate::query_engine::QueryInput::Text { sessionql } = &mut request.query {
            *sessionql = sessionql.replacen(
                "from events",
                "from events | where sessionId != $excludeSessionId",
                1,
            );
            request
                .parameters
                .insert("excludeSessionId".into(), json!(exclude));
        }
    }
    request.exact = q.exact;
    adapt_query_response(
        query_request(s, h, request, false).await,
        &filters,
        limit,
        history,
    )
    .await
}

fn compatibility_query(
    source: &str,
    search: Option<String>,
    filters: &QueryFilters,
    limit: usize,
    cursor: Option<String>,
) -> Result<QueryRequest, String> {
    let mut predicates = Vec::new();
    let mut parameters = serde_json::Map::new();
    for (field, name, value) in [
        ("provider", "provider", filters.provider.as_ref()),
        ("project", "project", filters.project.as_ref()),
        ("sessionId", "sessionId", filters.session_id.as_ref()),
    ] {
        if let Some(value) = value {
            predicates.push(format!("{field} = ${name}"));
            parameters.insert(name.into(), json!(value));
        }
    }
    let time_field = if source == "sessions" {
        "lastUpdatedAtMs"
    } else {
        "timestampMs"
    };
    if let Some(value) = filters.from_ms {
        predicates.push(format!("{time_field} >= $fromMs"));
        parameters.insert("fromMs".into(), json!(value));
    }
    if let Some(value) = filters.to_ms {
        predicates.push(format!("{time_field} < $toMs"));
        parameters.insert("toMs".into(), json!(value));
    }
    if let Some(value) = search {
        parameters.insert("query".into(), json!(value));
    }
    let mut stages = Vec::new();
    if !predicates.is_empty() {
        stages.push(format!("where {}", predicates.join(" and ")));
    }
    if parameters.contains_key("query") {
        stages.push("search text $query".into());
    }
    stages.push(if source == "sessions" {
        "sort by lastUpdatedAt desc, sessionId asc".into()
    } else {
        "sort by timestampMs asc, eventId asc".into()
    });
    let sessionql = format!("from {source} | {}", stages.join(" | "));
    serde_json::from_value(json!({
        "apiVersion":"query.usl.dev/v1",
        "query":{"sessionql":sessionql},
        "parameters":parameters,
        "page":{"size":limit,"cursor":cursor},
        "freshness":{"kind":"indexed"}
    }))
    .map_err(|error| error.to_string())
}

async fn adapt_query_response(
    response: Response,
    filters: &QueryFilters,
    limit: usize,
    history: bool,
) -> Response {
    let status = response.status();
    let bytes = match axum::body::to_bytes(response.into_body(), 256 * 1024 * 1024).await {
        Ok(value) => value,
        Err(error) => return internal(error.to_string()),
    };
    let mut value: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(error) => return internal(error.to_string()),
    };
    if status != StatusCode::OK {
        return (status, Json(value)).into_response();
    }
    let generation = value
        .get("watermarks")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("index") == Some(&json!("structured")))
        })
        .and_then(|item| item.get("generation"))
        .and_then(|item| item.as_u64().or_else(|| item.as_str()?.parse().ok()))
        .unwrap_or(0);
    let built_through_seq = value
        .get("watermarks")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .and_then(|item| item.get("builtThroughSeq"))
        .cloned()
        .unwrap_or(Value::Null);
    let items = value
        .get_mut("rows")
        .map(Value::take)
        .unwrap_or_else(|| json!([]));
    let next_cursor = value
        .get_mut("nextCursor")
        .map(Value::take)
        .unwrap_or(Value::Null);
    let mut result = json!({
        "items":items,
        "generation":generation,
        "builtThroughSeq":built_through_seq,
        "asOf":value.get("asOfSeq").cloned().unwrap_or(Value::Null),
        "diagnostics":{"bounded":true,"activeOnly":!history,"limit":limit,"filters":{"provider":filters.provider,"project":filters.project,"sessionId":filters.session_id,"fromMs":filters.from_ms,"toMs":filters.to_ms}}
    });
    if let Some(d) = value["diagnostics"].as_object() {
        result["diagnostics"]
            .as_object_mut()
            .unwrap()
            .extend(d.clone());
    }
    result["nextActions"] = json!([]);
    result["partial"] = json!(value["diagnostics"]["partial"].as_bool().unwrap_or(false));
    if !value["emptyReason"].is_null() {
        result["emptyReason"] = value["emptyReason"].clone();
    }
    if !next_cursor.is_null() {
        result["nextCursor"] = next_cursor;
    }
    Json(result).into_response()
}

fn checked_filters(
    provider: Option<String>,
    project: Option<String>,
    session_id: Option<String>,
    from_ms: Option<u64>,
    to_ms: Option<u64>,
) -> Result<QueryFilters, String> {
    if let Some(value) = provider.as_deref() {
        ProviderKind::parse(value).ok_or_else(|| format!("unknown provider filter: {value}"))?;
    }
    if session_id.as_deref().is_some_and(|value| {
        !value.bytes().all(|byte| byte.is_ascii_hexdigit()) || value.len() != 64
    }) {
        return Err("sessionId must be 64 hexadecimal characters".into());
    }
    if from_ms.zip(to_ms).is_some_and(|(from, to)| from > to) {
        return Err("fromMs must not exceed toMs".into());
    }
    Ok(QueryFilters {
        provider,
        project,
        session_id,
        from_ms,
        to_ms,
    })
}

async fn evidence(
    State(s): State<AppState>,
    h: HeaderMap,
    AxumPath(seq): AxumPath<u64>,
) -> Response {
    let principal = match authorized(&h, &s, false) {
        Ok(p) => p,
        Err(e) => return e,
    };
    if !principal.scopes.iter().any(|s| s == "evidence:raw") {
        return api_error(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "evidence:raw required",
        );
    }
    blocking(move||{
        let record=s.reads.snapshot().log.scan_frames_from(seq,1)
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|r| r.seq == seq && r.kind == KIND_EVIDENCE)
            .ok_or("evidence not found")?;
        let body: NativeEvidence =
            serde_json::from_slice(&record.body).map_err(|e| e.to_string())?;
        Ok(
            json!({"seq":seq,"provider":body.provider,"sourcePath":body.source_path,"byteStart":body.byte_start,"byteEnd":body.byte_end,"sha256":body.sha256,"rawBase64":base64::engine::general_purpose::STANDARD.encode(body.raw)}),
        )
    }).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryListQuery {
    limit: Option<usize>,
}
async fn memories(
    State(s): State<AppState>,
    h: HeaderMap,
    Query(q): Query<MemoryListQuery>,
) -> Response {
    memory_query(s, h, "approved", q.limit.unwrap_or(100).min(1000), None).await
}
async fn memory_candidates(
    State(s): State<AppState>,
    h: HeaderMap,
    Query(q): Query<MemoryListQuery>,
) -> Response {
    memory_query(s, h, "candidate", q.limit.unwrap_or(100).min(1000), None).await
}
async fn memory(
    State(s): State<AppState>,
    h: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    memory_query(s, h, "*", 1, Some(id)).await
}

async fn memory_query(
    state: AppState,
    headers: HeaderMap,
    status: &str,
    limit: usize,
    id: Option<String>,
) -> Response {
    let sessionql = if id.is_some() {
        "from insights | where insightId = $id | sort by revision desc".to_string()
    } else {
        "from insights | where state = $state | sort by updatedAt desc, insightId asc".to_string()
    };
    let parameters = if let Some(id) = id.as_ref() {
        json!({"id":id})
    } else {
        json!({"state":status})
    };
    let request: QueryRequest = match serde_json::from_value(json!({
        "apiVersion":"query.usl.dev/v1",
        "query":{"sessionql":sessionql},
        "parameters":parameters,
        "page":{"size":limit},
        "freshness":{"kind":"indexed"}
    })) {
        Ok(value) => value,
        Err(error) => return internal(error.to_string()),
    };
    let response = query_request(state, headers, request, false).await;
    let response_status = response.status();
    let bytes = match axum::body::to_bytes(response.into_body(), 256 * 1024 * 1024).await {
        Ok(value) => value,
        Err(error) => return internal(error.to_string()),
    };
    let value: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(error) => return internal(error.to_string()),
    };
    if response_status != StatusCode::OK {
        return (response_status, Json(value)).into_response();
    }
    let items = value["rows"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|row| {
            json!({
                "id":row["insightId"],
                "content":row["content"],
                "scope":row["scope"],
                "evidenceSeqs":row["evidenceSeqs"],
                "revision":row["revision"],
                "status":row["state"],
                "updatedAt":row["updatedAt"]
            })
        })
        .collect::<Vec<_>>();
    if id.is_some() {
        return items
            .into_iter()
            .next()
            .map(Json)
            .map(IntoResponse::into_response)
            .unwrap_or_else(|| api_error(StatusCode::NOT_FOUND, "not_found", "memory not found"));
    }
    let watermark = value["watermarks"]
        .as_array()
        .and_then(|items| items.first());
    Json(json!({
        "items":items,
        "generation":watermark.and_then(|item| item["generation"].as_str()).and_then(|item| item.parse::<u64>().ok()).unwrap_or(0),
        "builtThroughSeq":watermark.and_then(|item| item["builtThroughSeq"].as_u64()).unwrap_or(value["asOfSeq"].as_u64().unwrap_or(0))
    })).into_response()
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProposeMemoryBody {
    content: String,
    scope: Value,
    evidence_seqs: Vec<u64>,
}
async fn propose_memory(
    State(s): State<AppState>,
    h: HeaderMap,
    Json(body): Json<ProposeMemoryBody>,
) -> Response {
    with_scope(h, s, "memory:propose", move |w| {
        w.propose_memory(body.content, body.scope, body.evidence_seqs)
    })
    .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviseMemoryBody {
    content: String,
    scope: Value,
    evidence_seqs: Vec<u64>,
    expected_revision: u64,
}

async fn revise_memory(
    State(s): State<AppState>,
    h: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<ReviseMemoryBody>,
) -> Response {
    // Replacing an approved row withdraws it from recall, so require owner
    // authority just as for revocation. A proposal-only client may not edit it.
    if let Err(r) = authorized(&h, &s, true) {
        return r;
    }
    match tokio::task::spawn_blocking(move || {
        s.writes.call(move |w| {
            w.write_candidate(
                body.content,
                body.scope,
                body.evidence_seqs,
                Some((id, body.expected_revision)),
            )
        })
    })
    .await
    {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(e)) if e == "memory revision conflict" => {
            api_error(StatusCode::CONFLICT, "revision_conflict", &e)
        }
        Ok(Err(e)) if e == "memory not found" => api_error(StatusCode::NOT_FOUND, "not_found", &e),
        Ok(Err(e)) if e.starts_with("memory ") || e.starts_with("evidence seq ") => {
            api_error(StatusCode::BAD_REQUEST, "invalid_parameter", &e)
        }
        Ok(Err(e)) => internal(e),
        Err(e) => internal(e.to_string()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MemoryDecisionBody {
    expected_revision: u64,
}
async fn approve_memory(
    State(s): State<AppState>,
    h: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<MemoryDecisionBody>,
) -> Response {
    with_writer(h, s, true, move |w| {
        w.decide_memory(&id, body.expected_revision, MemoryAction::Approve)
    })
    .await
}
async fn revoke_memory(
    State(s): State<AppState>,
    h: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<MemoryDecisionBody>,
) -> Response {
    with_writer(h, s, true, move |w| {
        w.decide_memory(&id, body.expected_revision, MemoryAction::Revoke)
    })
    .await
}
#[derive(Deserialize)]
struct RpcRequest {
    method: String,
    params: Option<Value>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RpcRecord {
    session_id: String,
    kind: u8,
    ts_ms: u64,
    body: Vec<u8>,
}
async fn rpc(State(s): State<AppState>, h: HeaderMap, Json(r): Json<RpcRequest>) -> Response {
    if !matches!(r.method.as_str(), "appendBatch" | "flush") {
        if let Err(e) = authorized(&h, &s, true) {
            return e;
        }
        let view = s.reads.snapshot();
        return blocking(move||match r.method.as_str(){
        "capabilities" => Ok(json!({"rpcVersion":RPC_VERSION})),
        "stats" => {
            let index = &view.status;
            Ok(
                json!({"nextSeq":view.log.next_seq,"sessionCount":view.log.session_count,"dataEnd":view.log.data_end,"generation":index.generation,"builtThroughSeq":index.built_through_seq}),
            )
        }
        "verify" => {
            let v = Store::verify(&s.reads.paths.log).map_err(|e| e.to_string())?;
            Ok(
                json!({"dataEnd":v.data_end,"nextSeq":v.next_seq,"sessionCount":v.session_count,"frameCount":v.frame_count,"truncationOffset":v.truncation_offset}),
            )
        }
        "scan" => {
            let p = r.params.unwrap_or(Value::Null);
            let from = p.get("fromSeq").and_then(Value::as_u64).unwrap_or(0);
            let limit = p
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(1000)
                .min(10000) as usize;
            let records = if let Some(session) = p.get("sessionId").and_then(Value::as_str) {
                view.log.scan_session(parse_id(session)?, from, limit + 1)
            } else {
                view.log.scan_frames_from(from, limit + 1)
            }
            .map_err(|e| e.to_string())?;
            let more = records.len() > limit;
            let values=records.into_iter().take(limit).map(|r|json!({"seq":r.seq,"sessionId":r.session_id.to_hex(),"kind":r.kind,"tsMs":r.ts_ms,"body":r.body})).collect::<Vec<_>>();
            Ok(
                json!({"nextSeq":view.log.next_seq,"nextFromSeq":values.last().and_then(|v|v["seq"].as_u64()).map(|v|v+1).unwrap_or(from),"hasMore":more,"records":values}),
            )
        }
            _=>Err("unsupported RPC method".into())
        }).await;
    }
    with_writer(h, s, true, move |w| match r.method.as_str() {
        "appendBatch" => {
            let params = r.params.unwrap_or(Value::Null);
            if params.get("flush") == Some(&Value::Bool(false)) {
                return Err("appendBatch always confirms durability".into());
            }
            let values = params
                .get("records")
                .and_then(Value::as_array)
                .ok_or("records must be an array")?;
            if values.len() > 10_000 {
                return Err("batch exceeds 10000 records".into());
            }
            let parsed = values
                .iter()
                .map(|value| {
                    let value: RpcRecord =
                        serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
                    Ok(Record::new(
                        parse_id(&value.session_id)?,
                        value.kind,
                        value.ts_ms,
                        value.body,
                    ))
                })
                .collect::<Result<Vec<_>, String>>()?;
            if parsed.iter().map(|record| record.body.len()).sum::<usize>() > 1024 * 1024 {
                return Err("batch body exceeds 1 MiB".into());
            }
            let before = w.store.next_seq();
            w.append_project(parsed)?;
            Ok(
                json!({"seqs":(before..w.store.next_seq()).collect::<Vec<_>>(),"nextSeq":w.store.next_seq()}),
            )
        }
        "flush" => {
            w.store.flush().map_err(|e| e.to_string())?;
            Ok(json!({"nextSeq":w.store.next_seq()}))
        }
        _ => Err("unsupported RPC method".into()),
    }).await
}
async fn stop(State(s): State<AppState>, h: HeaderMap) -> Response {
    if let Err(r) = authorized(&h, &s, true) {
        return r;
    }
    if let Some(tx) = s.shutdown.lock().ok().and_then(|mut v| v.take()) {
        let _ = tx.send(());
    }
    Json(json!({"ok":true})).into_response()
}
async fn browser_session(State(s): State<AppState>, h: HeaderMap) -> Response {
    match authorized(&h, &s, true) {
        Ok(principal) if principal.kind == "owner" => (),
        Ok(_) => return api_error(StatusCode::FORBIDDEN, "permission_denied", "owner required"),
        Err(r) => return r,
    }
    let mut bytes = [0u8; 24];
    rand::rng().fill_bytes(&mut bytes);
    let code = hex::encode(bytes);
    if let Ok(mut codes) = s.browser_codes.lock() {
        let now = now_ms();
        codes.retain(|_, expires_at| *expires_at > now);
        codes.insert(code.clone(), now.saturating_add(BROWSER_CODE_TTL_MS));
    }
    ([(header::CACHE_CONTROL,"no-store")], Json(json!({"url":format!("{}/auth/browser?code={}",read_descriptor_url(&s.reads.paths.descriptor),code)}))).into_response()
}
#[derive(Deserialize)]
struct BrowserQuery {
    code: String,
}
async fn browser_auth(
    State(s): State<AppState>,
    h: HeaderMap,
    Query(q): Query<BrowserQuery>,
) -> Response {
    if let Err(response) = validate_local_request(&h, &s) {
        return response;
    }
    let now = now_ms();
    let valid = s
        .browser_codes
        .lock()
        .ok()
        .is_some_and(|mut codes| consume_browser_code(&mut codes, &q.code, now));
    if !valid {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "permission_denied",
            "browser code is invalid or already used",
        );
    }
    let mut response =
        (StatusCode::SEE_OTHER, [(header::LOCATION, "/console")], "").into_response();
    if let Ok(value) = format!(
        "sesdb_read={}; HttpOnly; SameSite=Strict; Path=/",
        s.read_token
    )
    .parse()
    {
        response.headers_mut().insert(header::SET_COOKIE, value);
        let port = read_descriptor_url(&s.reads.paths.descriptor)
            .parse::<Uri>()
            .ok()
            .and_then(|uri| uri.port_u16());
        if let Some(port) = port {
            let cookie = crate::ui_routes::browser_cookie(&s.token, port);
            response.headers_mut().append(
                header::SET_COOKIE,
                format!("{cookie}; HttpOnly; SameSite=Strict; Path=/v1/ui")
                    .parse()
                    .unwrap(),
            );
        }
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
        response
            .headers_mut()
            .insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    }
    response
}
async fn console() -> Html<&'static str> {
    Html(include_str!("../../../packages/sesdb/console/index.html"))
}
async fn console_mode() -> Response {
    (
        [(header::CONTENT_TYPE, "application/javascript")],
        "window.__SESDB_CONSOLE__={mode:'daemon',baseUrl:''};",
    )
        .into_response()
}
async fn static_asset(State(s): State<AppState>, h: HeaderMap, uri: Uri) -> Response {
    if let Err(response) = authorized(&h, &s, false) {
        return response;
    }
    let requested = uri
        .path()
        .strip_prefix("/universal-session-log/")
        .unwrap_or("");
    if requested
        .split('/')
        .any(|part| part == ".." || part.contains('\\'))
    {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_parameter",
            "invalid asset path",
        );
    }
    let relative = if requested == "console" || requested == "console/" {
        "console.html"
    } else {
        requested
    };
    let Some(root) = console_export_root() else {
        if relative == "console.html" {
            return console().await.into_response();
        }
        return StatusCode::NOT_FOUND.into_response();
    };
    let path = root.join(relative);
    if !path.starts_with(&root) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_parameter",
            "invalid asset path",
        );
    }
    match std::fs::read(&path) {
        Ok(bytes) => {
            let mime = match path.extension().and_then(|v| v.to_str()) {
                Some("html") => "text/html; charset=utf-8",
                Some("js") => "application/javascript",
                Some("css") => "text/css",
                Some("json") => "application/json",
                Some("svg") => "image/svg+xml",
                Some("png") => "image/png",
                _ => "application/octet-stream",
            };
            ([(header::CONTENT_TYPE, mime)], bytes).into_response()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}
fn console_export_root() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("SESDB_CONSOLE_DIR").map(PathBuf::from) {
        if path.join("console.html").exists() {
            return Some(path);
        }
    }
    let executable = std::env::current_exe().ok()?;
    let packaged = executable
        .parent()?
        .parent()?
        .parent()?
        .join("console/site");
    if packaged.join("console.html").exists() {
        return Some(packaged);
    }
    let repository = executable.parent()?.parent()?.parent()?.join("site/out");
    if repository.join("console.html").exists() {
        return Some(repository);
    }
    None
}

fn parse_id(value: &str) -> Result<SessionId, String> {
    let bytes = hex::decode(value).map_err(|e| e.to_string())?;
    let array: [u8; 32] = bytes.try_into().map_err(|_| "invalid session id")?;
    Ok(SessionId(array))
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn read_descriptor_url(path: &Path) -> String {
    std::fs::read(path)
        .ok()
        .and_then(|v| serde_json::from_slice::<Descriptor>(&v).ok())
        .map(|v| v.base_url)
        .unwrap_or_default()
}
fn consume_browser_code(codes: &mut BTreeMap<String, u64>, code: &str, now: u64) -> bool {
    codes
        .remove(code)
        .is_some_and(|expires_at| expires_at > now)
}
fn write_json_atomic(path: &Path, value: &impl Serialize) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
        set_dir_private(parent)?;
    }
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    {
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        let file = options.open(&temporary)?;
        serde_json::to_writer_pretty(&file, value)?;
        file.sync_all()?;
    }
    set_file_private(&temporary)?;
    std::fs::rename(temporary, path)?;
    set_file_private(path)
}
#[cfg(unix)]
fn set_file_private(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}
#[cfg(not(unix))]
fn set_file_private(_: &Path) -> io::Result<()> {
    Ok(())
}
#[cfg(unix)]
fn set_dir_private(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}
#[cfg(not(unix))]
fn set_dir_private(_: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{consume_browser_code, ProviderKind, Writer};
    use crate::Paths;
    use std::collections::BTreeMap;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn browser_codes_are_single_use_and_expire() {
        let mut codes = BTreeMap::from([("fresh".to_owned(), 101), ("expired".to_owned(), 99)]);
        assert!(consume_browser_code(&mut codes, "fresh", 100));
        assert!(!consume_browser_code(&mut codes, "fresh", 100));
        assert!(!consume_browser_code(&mut codes, "expired", 100));
        assert!(codes.is_empty());
    }

    #[test]
    fn health_answers_liveness_while_the_writer_is_busy() {
        use super::{health_state, AppState};
        use std::collections::HashSet;
        use std::sync::{Arc, Mutex};
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("sesdb-health-busy-{}-{nonce}", std::process::id()));
        let writer = Writer::open(Paths::under(root.join("home"))).unwrap();
        let (reads, writes) = crate::read_service::start(writer).unwrap();
        let state = AppState {
            reads,
            writes,
            token: "owner-token".into(),
            read_token: "read-token".into(),
            browser_codes: Arc::new(Mutex::new(BTreeMap::new())),
            credentials: Arc::new(Mutex::new(BTreeMap::new())),
            allowed_authorities: Arc::new(HashSet::from(["127.0.0.1:9".to_owned()])),
            shutdown: Arc::new(Mutex::new(None)),
        };
        let idle = health_state(&state).unwrap();
        assert_eq!(idle["ok"], true);
        assert_eq!(idle["busy"], false);
        assert!(idle["asOfSeq"].is_number());
        state
            .reads
            .busy
            .store(true, std::sync::atomic::Ordering::Release);
        let busy = health_state(&state).unwrap();
        assert_eq!(busy["ok"], true);
        assert_eq!(busy["busy"], true);
        assert_eq!(busy["indexing"], true);
        state
            .reads
            .busy
            .store(false, std::sync::atomic::Ordering::Release);
        drop(state);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn index_status_reports_busy_while_the_writer_is_busy() {
        use super::{index_status_state, AppState};
        use std::collections::HashSet;
        use std::sync::{Arc, Mutex};
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("sesdb-status-busy-{}-{nonce}", std::process::id()));
        let writer = Writer::open(Paths::under(root.join("home"))).unwrap();
        let (reads, writes) = crate::read_service::start(writer).unwrap();
        let state = AppState {
            reads,
            writes,
            token: "owner-token".into(),
            read_token: "read-token".into(),
            browser_codes: Arc::new(Mutex::new(BTreeMap::new())),
            credentials: Arc::new(Mutex::new(BTreeMap::new())),
            allowed_authorities: Arc::new(HashSet::from(["127.0.0.1:9".to_owned()])),
            shutdown: Arc::new(Mutex::new(None)),
        };
        state
            .reads
            .busy
            .store(true, std::sync::atomic::Ordering::Release);
        let busy = index_status_state(&state).unwrap();
        assert_eq!(busy["busy"], true);
        assert_eq!(busy["indexing"], true);
        assert!(busy.get("asOfSeq").is_none());
        state
            .reads
            .busy
            .store(false, std::sync::atomic::Ordering::Release);
        let idle = index_status_state(&state).unwrap();
        assert_eq!(idle["busy"], false);
        assert_eq!(idle["indexing"], false);
        assert!(idle["asOfSeq"].is_number());
        drop(state);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn physical_watch_hint_finds_cold_file_through_configured_parent_alias() {
        use super::WatchRoots;
        use serde_json::json;
        use std::collections::HashSet;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "sesdb-watcher-alias-{}-{nonce}",
            std::process::id()
        ));
        let actual = root.join("real/claude");
        let configured = root.join("alias/claude");
        std::fs::create_dir_all(&actual).unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("alias")).unwrap();
        let mut writer = Writer::open(Paths::under(root.join("home"))).unwrap();
        writer
            .enable(ProviderKind::Claude, Some(configured.clone()))
            .unwrap();
        writer.watch_tick_at(vec![], 100_000).unwrap();
        let roots = WatchRoots::new(&HashSet::from([configured.clone()]));
        let file = actual.canonicalize().unwrap().join("new.jsonl");
        let message = json!({
            "type":"user", "sessionId":"alias", "uuid":"u",
            "timestamp":1000, "message":{"content":"cold marker"}
        });
        std::fs::write(&file, format!("{message}\n")).unwrap();
        let mut hints = HashSet::from([file.clone()]);
        roots.map_hints(&mut hints);
        assert!(hints.contains(&configured.join("new.jsonl")));
        let result = writer
            .watch_tick_at(hints.into_iter().collect(), 100_100)
            .unwrap();
        assert_eq!(result["events"], 1);
        assert_eq!(result["audit"], false);
        std::fs::remove_file(&file).unwrap();
        let mut removed = HashSet::from([file]);
        roots.map_hints(&mut removed);
        assert!(removed.contains(&configured.join("new.jsonl")));
        drop(writer);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inventory_audit_recovers_lost_hints_and_applies_delete_grace() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "sesdb-watcher-audit-{}-{nonce}",
            std::process::id()
        ));
        let provider = root.join("provider");
        std::fs::create_dir_all(&provider).unwrap();
        let first = provider.join("first.jsonl");
        let second = provider.join("second.jsonl");
        std::fs::write(&first, b"{\"type\":\"user\",\"sessionId\":\"audit-one\",\"uuid\":\"u1\",\"timestamp\":1000,\"message\":{\"content\":\"first audit needle\"}}\n").unwrap();
        let mut writer = Writer::open(Paths::under(root.join("home"))).unwrap();
        writer.enable(ProviderKind::Claude, Some(provider)).unwrap();

        assert_eq!(
            writer.watch_tick_at(Vec::new(), 100_000).unwrap()["events"],
            1
        );
        std::fs::write(&second, b"{\"type\":\"user\",\"sessionId\":\"audit-two\",\"uuid\":\"u2\",\"timestamp\":1001,\"message\":{\"content\":\"lost hint needle\"}}\n").unwrap();
        assert_eq!(
            writer.watch_tick_at(Vec::new(), 110_000).unwrap()["events"],
            0
        );
        assert!(writer
            .sidecar
            .search("lost hint needle", false, 10, 0)
            .unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty());
        assert_eq!(
            writer.watch_tick_at(Vec::new(), 130_001).unwrap()["events"],
            1
        );

        std::fs::remove_file(&first).unwrap();
        writer.watch_tick_at(Vec::new(), 160_002).unwrap();
        assert_eq!(
            writer
                .sidecar
                .search("first audit needle", false, 10, 0)
                .unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        writer.watch_tick_at(Vec::new(), 190_003).unwrap();
        assert!(writer
            .sidecar
            .search("first audit needle", false, 10, 0)
            .unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty());
        assert_eq!(
            writer.sidecar.sessions(10, 0).unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        drop(writer);
        std::fs::remove_dir_all(root).unwrap();
    }
}
