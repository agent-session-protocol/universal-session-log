use crate::model::{
    MemoryAction, MemoryRecord, SourceCheckpoint, VisibilityControl, KIND_CANONICAL_EVENT,
    KIND_EVIDENCE, KIND_MEMORY, KIND_SOURCE_CHECKPOINT, KIND_VISIBILITY,
};
use rusqlite::{
    params, types::ValueRef, Connection, OptionalExtension, Transaction, TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use usl_core::{Store, StoredRecord};

pub const SCHEMA_VERSION: i64 = 7;
const FALLBACK_SCAN_BUDGET: i64 = 10_000;
// Positional trigram postings can exceed the original tool output several times.
// Cap the projection, preserving complete evidence and the search_limits marker.
const MAX_INDEXED_TEXT_BYTES: usize = 8 * 1024;
/// Minimum batch size to fan out CPU-bound JSON decoding + block compression.
const PARALLEL_DECODE_THRESHOLD: usize = 256;
/// Number of events packed into a single Zstd-compressed `event_blocks` row.
const EVENT_BLOCK_SIZE: usize = 128;

const FLAG_DEHYDRATED_EVENT_ID: u8 = 0x02;
const FLAG_DEHYDRATED_SESSION_ID: u8 = 0x04;
const FLAG_DEHYDRATED_TYPE: u8 = 0x08;
const FLAG_DEHYDRATED_TS_MS: u8 = 0x10;

#[derive(Debug)]
pub struct Sidecar {
    root: PathBuf,
    path: PathBuf,
    connection: Connection,
    generation: u64,
    built_through_seq: u64,
    redaction_policy_hash: String,
    authorization_policy_hash: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CurrentGeneration {
    generation: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndexManifestV1 {
    pub manifest_version: String,
    pub index_kind: String,
    pub generation: String,
    pub built_through_seq: u64,
    pub created_at: String,
    pub schema_version: String,
    pub asp: Value,
    pub redaction_policy_hash: String,
    pub authorization_policy_hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatus {
    pub schema_version: i64,
    pub generation: u64,
    pub built_through_seq: u64,
    pub as_of_seq: u64,
    pub degraded: bool,
    pub rebuilding: bool,
    /// SQLite row changes observed by this sidecar connection. This is a
    /// portable write-amplification signal, not a count of filesystem writes.
    pub sqlite_write_changes: u64,
}

#[derive(Clone, Debug, Default)]
pub struct QueryFilters {
    pub provider: Option<String>,
    pub project: Option<String>,
    pub session_id: Option<String>,
    pub from_ms: Option<u64>,
    pub to_ms: Option<u64>,
}

impl Sidecar {
    pub fn open_or_rebuild(path: impl AsRef<Path>, store: &Store) -> Result<Self, String> {
        Self::open_or_rebuild_with_policy(path, store, "local-redaction-v1", "local-policy-v1")
    }

    pub fn open_or_rebuild_with_policy(
        path: impl AsRef<Path>,
        store: &Store,
        redaction_policy_hash: &str,
        authorization_policy_hash: &str,
    ) -> Result<Self, String> {
        let legacy_path = path.as_ref();
        let root = generation_root(legacy_path);
        std::fs::create_dir_all(root.join("generations")).map_err(|e| e.to_string())?;
        if let Ok(pointer) = serde_json::from_slice::<CurrentGeneration>(
            &std::fs::read(root.join("current.json")).unwrap_or_default(),
        ) {
            let current_path = root
                .join("generations")
                .join(pointer.generation)
                .join("data.sqlite");
            if let Ok(mut sidecar) = Self::open_existing_at(&root, &current_path) {
                if sidecar.redaction_policy_hash == redaction_policy_hash
                    && sidecar.authorization_policy_hash == authorization_policy_hash
                    && sidecar.built_through_seq <= store.next_seq()
                {
                    if sidecar.catch_up(store).is_ok() {
                        return Ok(sidecar);
                    }
                }
            }
        }
        Self::rebuild_with_policy(
            legacy_path,
            store,
            redaction_policy_hash,
            authorization_policy_hash,
        )
    }

    fn open_existing_at(root: &Path, path: &Path) -> Result<Self, String> {
        let connection = Connection::open(path).map_err(|e| e.to_string())?;
        let values: Option<(i64, u64, u64)> = connection
            .query_row(
                "SELECT schema_version, generation, built_through_seq FROM meta WHERE singleton=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((schema, generation, built)) = values else {
            return Err("missing sidecar metadata".into());
        };
        if schema != SCHEMA_VERSION
            || path
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                .and_then(|s| s.parse().ok())
                != Some(generation)
        {
            return Err("sidecar schema mismatch".into());
        }
        let integrity: String = connection
            .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        if integrity != "ok" {
            return Err(format!("sidecar integrity check failed: {integrity}"));
        }
        let mut stmt = connection
            .prepare("SELECT name FROM sqlite_master")
            .map_err(|e| e.to_string())?;
        let existing: HashSet<String> = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<HashSet<_>, _>>()
            .map_err(|e| e.to_string())?;
        drop(stmt);
        for required in [
            "meta",
            "providers",
            "event_types",
            "source_dirs",
            "sources",
            "sessions",
            "evidence",
            "events",
            "event_blocks",
            "event_evidence",
            "memories",
            "events_fts",
            "events_fts_trigram",
            "events_fts_cjk2",
            "search_limits",
            "event_stats",
            "file_touches",
            "activity_totals",
            "session_usage",
            "subagents",
            "workflows",
            "workflow_agents",
            "turns",
            "messages",
            "tools",
            "approvals",
            "artifacts",
            "chunks",
            "lineage",
            "insights",
        ] {
            if !existing.contains(required) {
                return Err(format!("sidecar schema is missing {required}"));
            }
        }
        let manifest = path
            .parent()
            .and_then(|directory| std::fs::read(directory.join("manifest.json")).ok())
            .and_then(|bytes| serde_json::from_slice::<IndexManifestV1>(&bytes).ok());
        Ok(Self {
            root: root.to_path_buf(),
            path: path.to_path_buf(),
            connection,
            generation,
            built_through_seq: built,
            redaction_policy_hash: manifest
                .as_ref()
                .map(|value| value.redaction_policy_hash.clone())
                .unwrap_or_else(|| "local-redaction-v1".into()),
            authorization_policy_hash: manifest
                .as_ref()
                .map(|value| value.authorization_policy_hash.clone())
                .unwrap_or_else(|| "local-policy-v1".into()),
        })
    }

    /// Fast open for a generation we just constructed and committed in this process.
    fn open_fresh_at(
        root: &Path,
        path: &Path,
        generation: u64,
        built_through_seq: u64,
        redaction_policy_hash: &str,
        authorization_policy_hash: &str,
    ) -> Result<Self, String> {
        let connection = Connection::open(path).map_err(|e| e.to_string())?;
        Ok(Self {
            root: root.to_path_buf(),
            path: path.to_path_buf(),
            connection,
            generation,
            built_through_seq,
            redaction_policy_hash: redaction_policy_hash.to_owned(),
            authorization_policy_hash: authorization_policy_hash.to_owned(),
        })
    }

    pub fn rebuild(path: impl AsRef<Path>, store: &Store) -> Result<Self, String> {
        Self::rebuild_with_policy(path, store, "local-redaction-v1", "local-policy-v1")
    }

    fn rebuild_with_policy(
        path: impl AsRef<Path>,
        store: &Store,
        redaction_policy_hash: &str,
        authorization_policy_hash: &str,
    ) -> Result<Self, String> {
        let root = generation_root(path.as_ref());
        let mut bulk = BulkGeneration::new(
            &root,
            current_generation(&root).unwrap_or(0),
            redaction_policy_hash,
            authorization_policy_hash,
        )?;
        while bulk.through < store.next_seq() {
            let rows = store
                .scan_frames_from(bulk.through, 16_384)
                .map_err(|e| e.to_string())?;
            if rows.is_empty() {
                return Err("unexpected end of L1 during rebuild".into());
            }
            bulk.push_records(&rows)?;
        }
        bulk.seal()?;
        bulk.publish()
    }

    pub(crate) fn cold_builder(&self) -> Result<BulkGeneration, String> {
        if self.built_through_seq != 0 {
            return Err("cold build requires an empty projection".into());
        }
        BulkGeneration::new(
            &self.root,
            self.generation,
            &self.redaction_policy_hash,
            &self.authorization_policy_hash,
        )
    }

    /// Project a contiguous batch of `StoredRecord`s into the sidecar in a single
    /// `BEGIN IMMEDIATE ... COMMIT` transaction using cached prepared statements
    /// and in-memory per-session aggregation (eliminating per-event `SELECT count(*)`).
    pub fn project_batch(&mut self, records: &[StoredRecord]) -> Result<(), String> {
        self.project_ingest_chunk(records, self.generation)
    }

    // A writer job publishes its read pool only after the entire ingest. Once
    // it has forked a generation, subsequent chunks can extend that same WAL
    // without making a full SQLite backup for every window of source bytes.
    pub(crate) fn project_ingest_chunk(
        &mut self,
        records: &[StoredRecord],
        initial_generation: u64,
    ) -> Result<(), String> {
        if let Some(first) = records.first() {
            if first.seq != self.built_through_seq {
                return Err(format!(
                    "sidecar projection gap: built through {}, next record is {}",
                    self.built_through_seq, first.seq
                ));
            }
        }
        if records.is_empty() {
            return Ok(());
        }
        let built = records
            .last()
            .map(|r| r.seq + 1)
            .unwrap_or(self.built_through_seq);

        if self.built_through_seq == 0 {
            let mut bulk = self.cold_builder()?;
            bulk.push_records(records)?;
            bulk.seal()?;
            *self = bulk.publish()?;
            return Ok(());
        }

        if records.len() <= 512 || self.generation != initial_generation {
            self.detach_mirrors()?;
            let next: i64 = self
                .connection
                .query_row(
                    "SELECT coalesce(max(block_id),0)+1 FROM event_blocks",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            let (decoded, blocks) = decode_and_pack_records(records, next);
            self.connection
                .execute_batch("PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=128;")
                .map_err(|e| e.to_string())?;
            project_decoded_in_tx(
                &mut self.connection,
                &decoded,
                &blocks,
                built,
                None,
                self.generation,
            )
            .map_err(|e| e.to_string())?;
            self.built_through_seq = built;
            return Ok(());
        }
        let generation = self.generation.saturating_add(1).max(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        );
        let temporary = self
            .root
            .join("generations")
            .join(format!(".building-{generation}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temporary);
        std::fs::create_dir_all(&temporary).map_err(|e| e.to_string())?;
        let target_path = temporary.join("data.sqlite");

        let next_block_id: i64 = self
            .connection
            .query_row(
                "SELECT coalesce(max(block_id), 0) + 1 FROM event_blocks",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let (decoded, blocks) = decode_and_pack_records(records, next_block_id);

        let mut target = Connection::open(&target_path).map_err(|e| e.to_string())?;
        {
            let backup = rusqlite::backup::Backup::new(&self.connection, &mut target)
                .map_err(|e| e.to_string())?;
            backup
                .run_to_completion(4096, std::time::Duration::ZERO, None)
                .map_err(|e| e.to_string())?;
        }
        target
            .execute_batch("PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32768;")
            .map_err(|e| e.to_string())?;
        project_decoded_in_tx(&mut target, &decoded, &blocks, built, None, generation)
            .map_err(|e| e.to_string())?;
        target
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|e| e.to_string())?;
        drop(target);

        write_manifest(
            &temporary,
            "structured",
            generation,
            built,
            &self.redaction_policy_hash,
            &self.authorization_policy_hash,
            true,
        )?;
        sync_sqlite_file(&target_path)?;
        let final_dir = self.root.join("generations").join(generation.to_string());
        std::fs::rename(&temporary, &final_dir).map_err(|e| e.to_string())?;
        publish_pointer(&self.root, generation, true)?;
        mirror_generations(
            &self.root,
            generation,
            built,
            &final_dir.join("data.sqlite"),
            &self.redaction_policy_hash,
            &self.authorization_policy_hash,
        )?;
        *self = Self::open_fresh_at(
            &self.root.clone(),
            &final_dir.join("data.sqlite"),
            generation,
            built,
            &self.redaction_policy_hash.clone(),
            &self.authorization_policy_hash.clone(),
        )?;
        Ok(())
    }

    // A database that starts receiving live WAL deltas must have only one path.
    // Mirror readers resolve the structured path instead of opening an alias.
    #[cfg(not(unix))]
    fn detach_mirrors(&self) -> Result<(), String> {
        // Windows SQLite handles do not share delete access. Keep the links
        // until generation cleanup. Live reads use the structured WAL path.
        Ok(())
    }

    #[cfg(unix)]
    fn detach_mirrors(&self) -> Result<(), String> {
        let root = self.root.parent().ok_or("missing index root")?;
        for kind in ["analytics", "fulltext", "lineage"] {
            let alias = root
                .join(kind)
                .join("generations")
                .join(self.generation.to_string())
                .join("data.sqlite");
            if alias.is_symlink() {
                continue;
            }
            let tmp = alias.with_extension("redirect");
            let _ = std::fs::remove_file(&tmp);
            std::os::unix::fs::symlink(
                &self.path.canonicalize().map_err(|e| e.to_string())?,
                &tmp,
            )
            .map_err(|e| e.to_string())?;
            std::fs::rename(tmp, &alias).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn project(&mut self, records: &[StoredRecord]) -> Result<(), String> {
        self.project_batch(records)
    }

    pub fn catch_up(&mut self, store: &Store) -> Result<(), String> {
        if self.built_through_seq > store.next_seq() {
            return Err(format!(
                "sidecar is ahead of L1: {} > {}",
                self.built_through_seq,
                store.next_seq()
            ));
        }
        if self.built_through_seq == store.next_seq() {
            return Ok(());
        }
        let records = store
            .scan_all(self.built_through_seq)
            .map_err(|e| e.to_string())?;
        self.project_batch(&records)
    }

    pub fn repair_live(&mut self, store: &Store) -> Result<(), String> {
        if self.catch_up(store).is_ok() {
            return Ok(());
        }
        self.rebuild_live(store)
    }

    pub fn rebuild_live(&mut self, store: &Store) -> Result<(), String> {
        let replacement = Self::rebuild_with_policy(
            self.path.clone(),
            store,
            &self.redaction_policy_hash,
            &self.authorization_policy_hash,
        )?;
        *self = replacement;
        Ok(())
    }

    pub fn status(&self, as_of_seq: u64, degraded: bool) -> IndexStatus {
        IndexStatus {
            schema_version: SCHEMA_VERSION,
            generation: self.generation,
            built_through_seq: self.built_through_seq,
            as_of_seq,
            degraded,
            rebuilding: false,
            sqlite_write_changes: self.connection.total_changes(),
        }
    }

    /// Active published generation identifier for this sidecar.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// Prune superseded `generations/<old_g>` directories across all index kinds
    /// (`structured`, `fulltext`, `lineage`, `analytics`), always retaining the
    /// active `self.generation` plus any generation IDs listed in `retain`.
    /// Returns the number of generation directories removed.
    pub fn prune_generations(&self, retain: &[u64]) -> Result<usize, String> {
        let mut keep: HashSet<u64> = retain.iter().copied().collect();
        keep.insert(self.generation);
        let indexes = self.root.parent().ok_or("structured index has no parent")?;
        let mut removed = 0usize;
        for kind in ["structured", "fulltext", "lineage", "analytics"] {
            let generations_dir = indexes.join(kind).join("generations");
            let Ok(entries) = std::fs::read_dir(&generations_dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if let Ok(gen_id) = name.parse::<u64>() {
                    if !keep.contains(&gen_id) {
                        std::fs::remove_dir_all(&path).map_err(|e| e.to_string())?;
                        removed += 1;
                    }
                }
            }
        }
        Ok(removed)
    }

    pub fn sessions(&self, limit: usize, offset: usize) -> Result<Value, String> {
        self.sessions_filtered(limit, offset, &QueryFilters::default())
    }

    pub fn sessions_filtered(
        &self,
        limit: usize,
        offset: usize,
        filters: &QueryFilters,
    ) -> Result<Value, String> {
        let session_filter = filters.session_id.as_deref().map(id_to_sql);
        let mut statement = self
            .connection
            .prepare(
                "SELECT s.session_id, s.native_session_id, p.name, s.project, s.title, s.event_count, s.first_seen_at, s.last_updated_at \
                 FROM sessions s \
                 JOIN providers p ON p.provider_id = s.provider_id \
                 WHERE s.active=1 \
                   AND (?1 IS NULL OR p.name=?1) \
                   AND (?2 IS NULL OR s.project=?2) \
                   AND (?3 IS NULL OR s.session_id=?3) \
                   AND (?4 IS NULL OR s.last_updated_at>=?4) \
                   AND (?5 IS NULL OR s.first_seen_at<=?5) \
                 ORDER BY s.last_updated_at DESC, s.session_id \
                 LIMIT ?6 OFFSET ?7",
            )
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map(
                params![
                    filters.provider,
                    filters.project,
                    session_filter,
                    filters.from_ms,
                    filters.to_ms,
                    limit as i64,
                    offset as i64
                ],
                |row| {
                    let id = sql_ref_to_id(row.get_ref(0)?);
                    Ok(json!({
                        "id": id,
                        "nativeSessionId": row.get::<_, String>(1)?,
                        "provider": row.get::<_, String>(2)?,
                        "project": row.get::<_, Option<String>>(3)?,
                        "title": row.get::<_, Option<String>>(4)?,
                        "eventCount": row.get::<_, u64>(5)?,
                        "firstSeenAt": row.get::<_, u64>(6)?,
                        "lastUpdatedAt": row.get::<_, u64>(7)?,
                        "status": "synced"
                    }))
                },
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(json!({
            "items": rows,
            "generation": self.generation,
            "builtThroughSeq": self.built_through_seq
        }))
    }

    pub fn session(&self, id: &str) -> Result<Option<Value>, String> {
        let id_sql = id_to_sql(id);
        let session = self
            .connection
            .query_row(
                "SELECT s.session_id, s.native_session_id, p.name, s.project, s.title, s.event_count, s.first_seen_at, s.last_updated_at \
                 FROM sessions s \
                 JOIN providers p ON p.provider_id = s.provider_id \
                 WHERE lower(hex(s.session_id))=lower(hex(?1)) AND s.active=1",
                params![id_sql],
                |row| {
                    let sid = sql_ref_to_id(row.get_ref(0)?);
                    Ok(json!({
                        "id": sid,
                        "nativeSessionId": row.get::<_, String>(1)?,
                        "provider": row.get::<_, String>(2)?,
                        "project": row.get::<_, Option<String>>(3)?,
                        "title": row.get::<_, Option<String>>(4)?,
                        "eventCount": row.get::<_, u64>(5)?,
                        "firstSeenAt": row.get::<_, u64>(6)?,
                        "lastUpdatedAt": row.get::<_, u64>(7)?,
                        "status": "synced"
                    }))
                },
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(session)
    }

    pub fn events(
        &self,
        session_id: &str,
        include_history: bool,
        limit: usize,
        offset: usize,
    ) -> Result<Value, String> {
        self.events_window(session_id, include_history, limit, offset, None, None)
    }

    pub fn events_window(
        &self,
        session_id: &str,
        include_history: bool,
        limit: usize,
        offset: usize,
        from_ms: Option<u64>,
        to_ms: Option<u64>,
    ) -> Result<Value, String> {
        let sid_sql = id_to_sql(session_id);
        let Some(session_pk): Option<i64> = self
            .connection
            .query_row(
                "SELECT session_pk FROM sessions WHERE lower(hex(session_id))=lower(hex(?1))",
                params![sid_sql],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
        else {
            return Ok(json!({
                "items": [],
                "generation": self.generation,
                "builtThroughSeq": self.built_through_seq
            }));
        };
        let mut statement = self
            .connection
            .prepare(
                "SELECT e.seq, e.event_id, et.name, e.ts_ms, e.event_json, e.block_id, e.block_slot, e.evidence_seqs, e.active \
                 FROM events e \
                 JOIN event_types et ON et.type_id = e.event_type_id \
                 WHERE e.session_pk=?1 AND (?2 OR e.active=1) \
                   AND (?3 IS NULL OR e.ts_ms>=?3) \
                   AND (?4 IS NULL OR e.ts_ms<=?4) \
                 ORDER BY e.seq LIMIT ?5 OFFSET ?6",
            )
            .map_err(|e| e.to_string())?;
        let mut cache = EventBlockCache::default();
        let rows = statement
            .query_map(
                params![
                    session_pk,
                    include_history,
                    from_ms,
                    to_ms,
                    limit as i64,
                    offset as i64
                ],
                |row| {
                    let seq: u64 = row.get(0)?;
                    let event_id = sql_ref_to_id(row.get_ref(1)?);
                    let event_type: String = row.get(2)?;
                    let ts_ms: u64 = row.get(3)?;
                    let block_id: Option<i64> = row.get(5)?;
                    let block_slot: Option<i64> = row.get(6)?;
                    let event = hydrate_event(
                        &self.connection,
                        &mut cache,
                        row.get_ref(4)?,
                        block_id,
                        block_slot,
                        &event_id,
                        session_id,
                        &event_type,
                        ts_ms,
                    );
                    let evidence = decode_evidence_seqs_ref(row.get_ref(7)?);
                    Ok(json!({
                        "seq": seq,
                        "eventId": event_id,
                        "eventType": event_type,
                        "timestamp": ts_ms,
                        "event": event,
                        "evidenceSeqs": evidence,
                        "active": row.get::<_, bool>(8)?
                    }))
                },
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(json!({
            "items": rows,
            "generation": self.generation,
            "builtThroughSeq": self.built_through_seq
        }))
    }

    pub fn search(
        &self,
        text: &str,
        include_history: bool,
        limit: usize,
        offset: usize,
    ) -> Result<Value, String> {
        self.search_filtered(
            text,
            include_history,
            limit,
            offset,
            &QueryFilters::default(),
        )
    }

    pub fn search_filtered(
        &self,
        text: &str,
        include_history: bool,
        limit: usize,
        offset: usize,
        filters: &QueryFilters,
    ) -> Result<Value, String> {
        if text.is_empty() {
            return Err("search text must not be empty".into());
        }
        if text.chars().count() < 3 {
            return self.search_bounded_substring(text, include_history, limit, offset, filters);
        }
        let phrase = format!("\"{}\"", text.replace('"', "\"\""));
        let session_filter = filters.session_id.as_deref().map(id_to_sql);
        let sql = "SELECT e.seq, e.event_id, s.session_id, et.name, e.ts_ms, e.event_json, e.block_id, e.block_slot, e.evidence_seqs, bm25(events_fts_trigram) \
                   FROM events_fts_trigram \
                   JOIN events e ON e.seq=events_fts_trigram.rowid \
                   JOIN event_types et ON et.type_id=e.event_type_id \
                   JOIN providers p ON p.provider_id=e.provider_id \
                   LEFT JOIN sessions s ON s.session_pk=e.session_pk \
                   WHERE events_fts_trigram MATCH ?1 \
                     AND (?2 OR e.active=1) \
                     AND (?3 IS NULL OR p.name=?3) \
                     AND (?4 IS NULL OR s.project=?4) \
                     AND (?5 IS NULL OR s.session_id=?5) \
                     AND (?6 IS NULL OR e.ts_ms>=?6) \
                     AND (?7 IS NULL OR e.ts_ms<=?7) \
                   ORDER BY bm25(events_fts_trigram), e.seq \
                   LIMIT ?8 OFFSET ?9";
        let mut statement = self.connection.prepare(sql).map_err(|e| e.to_string())?;
        let mut cache = EventBlockCache::default();
        let hits = statement
            .query_map(
                params![
                    phrase,
                    include_history,
                    filters.provider,
                    filters.project,
                    session_filter,
                    filters.from_ms,
                    filters.to_ms,
                    limit as i64,
                    offset as i64
                ],
                |row| {
                    let seq: u64 = row.get(0)?;
                    let event_id = sql_ref_to_id(row.get_ref(1)?);
                    let session_id = sql_ref_to_id(row.get_ref(2)?);
                    let event_type: String = row.get(3)?;
                    let ts_ms: u64 = row.get(4)?;
                    let block_id: Option<i64> = row.get(6)?;
                    let block_slot: Option<i64> = row.get(7)?;
                    let event = hydrate_event(
                        &self.connection,
                        &mut cache,
                        row.get_ref(5)?,
                        block_id,
                        block_slot,
                        &event_id,
                        &session_id,
                        &event_type,
                        ts_ms,
                    );
                    let evidence = decode_evidence_seqs_ref(row.get_ref(8)?);
                    Ok(json!({
                        "seq": seq,
                        "eventId": event_id,
                        "sessionId": session_id,
                        "eventType": event_type,
                        "timestamp": ts_ms,
                        "event": event,
                        "evidenceSeqs": evidence,
                        "score": row.get::<_, f64>(9)?
                    }))
                },
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(json!({
            "items": hits,
            "generation": self.generation,
            "builtThroughSeq": self.built_through_seq,
            "partial": false,
            "matchMode": "trigram"
        }))
    }

    fn search_bounded_substring(
        &self,
        text: &str,
        include_history: bool,
        limit: usize,
        offset: usize,
        filters: &QueryFilters,
    ) -> Result<Value, String> {
        let session_filter = filters.session_id.as_deref().map(id_to_sql);
        let sql = "SELECT seq, event_id, session_id, event_type, ts_ms, event_json, block_id, block_slot, evidence_seqs \
                   FROM ( \
                     SELECT e.seq, e.event_id, s.session_id, et.name AS event_type, e.ts_ms, e.event_json, e.block_id, e.block_slot, e.evidence_seqs, e.search_text \
                     FROM events e \
                     JOIN event_types et ON et.type_id=e.event_type_id \
                     JOIN providers p ON p.provider_id=e.provider_id \
                     LEFT JOIN sessions s ON s.session_pk=e.session_pk \
                     WHERE (?1 OR e.active=1) \
                       AND (?2 IS NULL OR p.name=?2) \
                       AND (?3 IS NULL OR s.project=?3) \
                       AND (?4 IS NULL OR s.session_id=?4) \
                       AND (?5 IS NULL OR e.ts_ms>=?5) \
                       AND (?6 IS NULL OR e.ts_ms<=?6) \
                     ORDER BY e.seq DESC LIMIT ?7 \
                   ) \
                   WHERE instr(lower(search_text), lower(?8)) > 0 \
                   ORDER BY seq LIMIT ?9 OFFSET ?10";
        let mut statement = self.connection.prepare(sql).map_err(|e| e.to_string())?;
        let mut cache = EventBlockCache::default();
        let hits = statement
            .query_map(
                params![
                    include_history,
                    filters.provider,
                    filters.project,
                    session_filter,
                    filters.from_ms,
                    filters.to_ms,
                    FALLBACK_SCAN_BUDGET,
                    text,
                    limit as i64,
                    offset as i64
                ],
                |row| {
                    let seq: u64 = row.get(0)?;
                    let event_id = sql_ref_to_id(row.get_ref(1)?);
                    let session_id = sql_ref_to_id(row.get_ref(2)?);
                    let event_type: String = row.get(3)?;
                    let ts_ms: u64 = row.get(4)?;
                    let block_id: Option<i64> = row.get(6)?;
                    let block_slot: Option<i64> = row.get(7)?;
                    let event = hydrate_event(
                        &self.connection,
                        &mut cache,
                        row.get_ref(5)?,
                        block_id,
                        block_slot,
                        &event_id,
                        &session_id,
                        &event_type,
                        ts_ms,
                    );
                    let evidence = decode_evidence_seqs_ref(row.get_ref(8)?);
                    Ok(json!({
                        "seq": seq,
                        "eventId": event_id,
                        "sessionId": session_id,
                        "eventType": event_type,
                        "timestamp": ts_ms,
                        "event": event,
                        "evidenceSeqs": evidence,
                        "score": Value::Null
                    }))
                },
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        let eligible: i64 = self
            .connection
            .query_row(
                "SELECT count(*) FROM events e \
                 JOIN providers p ON p.provider_id=e.provider_id \
                 LEFT JOIN sessions s ON s.session_pk=e.session_pk \
                 WHERE (?1 OR e.active=1) AND (?2 IS NULL OR p.name=?2) AND (?3 IS NULL OR s.project=?3) \
                   AND (?4 IS NULL OR s.session_id=?4) AND (?5 IS NULL OR e.ts_ms>=?5) AND (?6 IS NULL OR e.ts_ms<=?6)",
                params![
                    include_history,
                    filters.provider,
                    filters.project,
                    session_filter,
                    filters.from_ms,
                    filters.to_ms
                ],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(json!({
            "items": hits,
            "generation": self.generation,
            "builtThroughSeq": self.built_through_seq,
            "partial": eligible > FALLBACK_SCAN_BUDGET,
            "matchMode": "boundedSubstring",
            "scanBudget": FALLBACK_SCAN_BUDGET
        }))
    }

    pub fn source(
        &self,
        provider: &str,
        path: &str,
    ) -> Result<Option<(u64, u64, u64, Vec<String>)>, String> {
        let (dir_path, file_name) = split_source_path(path);
        self.connection
            .query_row(
                "SELECT s.generation, s.committed_offset, s.snapshot_length, s.chunks_blob \
                 FROM sources s \
                 JOIN providers p ON p.provider_id = s.provider_id \
                 JOIN source_dirs d ON d.dir_id = s.dir_id \
                 WHERE p.name=?1 AND d.dir_path=?2 AND s.file_name=?3 AND s.generation > 0",
                params![provider, dir_path, file_name],
                |row| {
                    let chunks_blob: Vec<u8> = row.get(3)?;
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        decode_chunks_blob(&chunks_blob),
                    ))
                },
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    /// Batch-fetch all committed source checkpoints for `provider` in a single query.
    pub fn sources_for_provider(
        &self,
        provider: &str,
    ) -> Result<HashMap<String, (u64, u64, u64, Vec<String>)>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT d.dir_path, s.file_name, s.generation, s.committed_offset, s.snapshot_length, s.chunks_blob \
                 FROM sources s \
                 JOIN providers p ON p.provider_id = s.provider_id \
                 JOIN source_dirs d ON d.dir_id = s.dir_id \
                 WHERE p.name=?1 AND s.generation > 0",
            )
            .map_err(|e| e.to_string())?;
        let mut out = HashMap::new();
        let rows = statement
            .query_map([provider], |row| {
                let dir: String = row.get(0)?;
                let name: String = row.get(1)?;
                let chunks_blob: Vec<u8> = row.get(5)?;
                Ok((
                    join_source_path(&dir, &name),
                    (
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        decode_chunks_blob(&chunks_blob),
                    ),
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (path, state) = row.map_err(|e| e.to_string())?;
            out.insert(path, state);
        }
        Ok(out)
    }

    pub fn contains_event(&self, event_id: &str) -> Result<bool, String> {
        let id_sql = id_to_sql(event_id);
        self.connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE substr(event_id,1,6)=substr(?1,1,6) AND event_id=?1)",
                params![id_sql],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())
    }

    pub fn source_paths(&self, provider: &str) -> Result<Vec<String>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT d.dir_path, s.file_name \
                 FROM sources s \
                 JOIN providers p ON p.provider_id = s.provider_id \
                 JOIN source_dirs d ON d.dir_id = s.dir_id \
                 WHERE p.name=?1 AND s.generation > 0",
            )
            .map_err(|e| e.to_string())?;
        let paths = statement
            .query_map([provider], |row| {
                let dir: String = row.get(0)?;
                let name: String = row.get(1)?;
                Ok(join_source_path(&dir, &name))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(paths)
    }

    pub fn memories(&self, status: &str, limit: usize) -> Result<Value, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT memory_id, content, scope_json, evidence_seqs, revision, status, updated_at_ms \
                 FROM memories WHERE status=?1 ORDER BY updated_at_ms DESC, memory_id LIMIT ?2",
            )
            .map_err(|error| error.to_string())?;
        let items = statement
            .query_map(params![status, limit as i64], |row| {
                let scope: String = row.get(2)?;
                let evidence: String = row.get(3)?;
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "content": row.get::<_, String>(1)?,
                    "scope": serde_json::from_str::<Value>(&scope).unwrap_or(Value::Null),
                    "evidenceSeqs": serde_json::from_str::<Value>(&evidence).unwrap_or(json!([])),
                    "revision": row.get::<_, u64>(4)?,
                    "status": row.get::<_, String>(5)?,
                    "updatedAt": row.get::<_, u64>(6)?
                }))
            })
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        Ok(json!({
            "items": items,
            "generation": self.generation,
            "builtThroughSeq": self.built_through_seq
        }))
    }

    pub fn memory(&self, id: &str) -> Result<Option<Value>, String> {
        self.connection
            .query_row(
                "SELECT memory_id, content, scope_json, evidence_seqs, revision, status, updated_at_ms \
                 FROM memories WHERE memory_id=?1",
                [id],
                |row| {
                    let scope: String = row.get(2)?;
                    let evidence: String = row.get(3)?;
                    Ok(json!({
                        "id": row.get::<_, String>(0)?,
                        "content": row.get::<_, String>(1)?,
                        "scope": serde_json::from_str::<Value>(&scope).unwrap_or(Value::Null),
                        "evidenceSeqs": serde_json::from_str::<Value>(&evidence).unwrap_or(json!([])),
                        "revision": row.get::<_, u64>(4)?,
                        "status": row.get::<_, String>(5)?,
                        "updatedAt": row.get::<_, u64>(6)?
                    }))
                },
            )
            .optional()
            .map_err(|error| error.to_string())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Canonical rows for the SessionQL executor. This is deliberately a
    /// snapshot copy so execution never exposes the SQLite connection.
    pub fn query_rows(&self, source: &str, as_of_seq: u64) -> Result<Vec<Value>, String> {
        if source == "sessions" {
            let mut statement = self
                .connection
                .prepare(
                    "SELECT s.session_id, s.native_session_id, p.name, s.project, s.title, s.event_count, s.first_seen_at, s.last_updated_at \
                     FROM sessions s \
                     JOIN providers p ON p.provider_id = s.provider_id \
                     WHERE s.active=1 ORDER BY s.session_id",
                )
                .map_err(|e| e.to_string())?;
            return statement
                .query_map([], |row| {
                    let sid = sql_ref_to_id(row.get_ref(0)?);
                    let first = row.get::<_, u64>(6)?;
                    let last = row.get::<_, u64>(7)?;
                    Ok(json!({
                        "sessionId": sid,
                        "nativeSessionId": row.get::<_, String>(1)?,
                        "provider": row.get::<_, String>(2)?,
                        "project": row.get::<_, Option<String>>(3)?,
                        "title": row.get::<_, Option<String>>(4)?,
                        "eventCount": row.get::<_, u64>(5)?,
                        "firstSeenAt": first,
                        "lastUpdatedAt": last,
                        "firstSeenAtMs": first,
                        "lastUpdatedAtMs": last
                    }))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string());
        }
        if ![
            "events",
            "turns",
            "messages",
            "tools",
            "approvals",
            "artifacts",
            "lineage",
            "insights",
            "chunks",
        ]
        .contains(&source)
        {
            return Err(format!("unknown query source: {source}"));
        }
        if source == "chunks" {
            return Ok(Vec::new());
        }
        if source == "insights" {
            let mut statement = self
                .connection
                .prepare(
                    "SELECT memory_id, content, scope_json, revision, status, updated_at_ms, evidence_seqs \
                     FROM memories ORDER BY memory_id, revision",
                )
                .map_err(|e| e.to_string())?;
            return statement
                .query_map([], |row| {
                    let scope: String = row.get(2)?;
                    let evidence: String = row.get(6)?;
                    Ok(json!({
                        "insightId": row.get::<_, String>(0)?,
                        "content": row.get::<_, String>(1)?,
                        "scope": serde_json::from_str::<Value>(&scope).unwrap_or(Value::Null),
                        "revision": row.get::<_, u64>(3)?,
                        "state": row.get::<_, String>(4)?,
                        "updatedAt": row.get::<_, u64>(5)?,
                        "evidenceSeqs": serde_json::from_str::<Value>(&evidence).unwrap_or(json!([]))
                    }))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string());
        }
        let prefix = match source {
            "turns" => Some("turn."),
            "messages" => Some("message."),
            "tools" => Some("tool."),
            "approvals" => Some("approval."),
            "artifacts" => Some("artifact."),
            "lineage" => Some("lineage."),
            _ => None,
        };
        let mut statement = self
            .connection
            .prepare(
                "SELECT e.seq, e.event_id, s.session_id, p.name, et.name, e.ts_ms, e.event_json, e.block_id, e.block_slot, e.evidence_seqs, \
                        COALESCE( \
                          (SELECT json_object( \
                             'sourcePath', CASE WHEN v.path_mode=1 THEN src.file_name ELSE d.dir_path || src.file_name END, \
                             'sourceDigest', lower(hex(v.sha256)), \
                             'byteStart', v.byte_start, \
                             'byteEnd', v.byte_end, \
                             'parserVersion', 'sesdb-engine@0.4' \
                           ) \
                           FROM evidence v \
                           JOIN sources src ON src.source_id = v.source_id \
                           JOIN source_dirs d ON d.dir_id = src.dir_id \
                           WHERE typeof(e.evidence_seqs)='integer' AND v.seq = e.evidence_seqs), \
                          (SELECT json_object( \
                             'sourcePath', CASE WHEN v.path_mode=1 THEN src.file_name ELSE d.dir_path || src.file_name END, \
                             'sourceDigest', lower(hex(v.sha256)), \
                             'byteStart', v.byte_start, \
                             'byteEnd', v.byte_end, \
                             'parserVersion', 'sesdb-engine@0.4' \
                           ) \
                           FROM event_evidence x \
                           JOIN evidence v ON v.seq = x.evidence_seq \
                           JOIN sources src ON src.source_id = v.source_id \
                           JOIN source_dirs d ON d.dir_id = src.dir_id \
                           WHERE x.event_seq = e.seq ORDER BY x.evidence_seq LIMIT 1) \
                        ), \
                        s.project \
                 FROM events e \
                 JOIN sessions s ON s.session_pk = e.session_pk \
                 JOIN providers p ON p.provider_id = e.provider_id \
                 JOIN event_types et ON et.type_id = e.event_type_id \
                 WHERE e.active=1 AND e.seq<?1 \
                 ORDER BY e.seq, e.event_id",
            )
            .map_err(|e| e.to_string())?;
        let mut cache = EventBlockCache::default();
        let output = statement
            .query_map([as_of_seq], |row| {
                let seq: u64 = row.get(0)?;
                let event_id = sql_ref_to_id(row.get_ref(1)?);
                let session_id = sql_ref_to_id(row.get_ref(2)?);
                let provider: String = row.get(3)?;
                let event_type: String = row.get(4)?;
                let ts_ms: u64 = row.get(5)?;
                let block_id: Option<i64> = row.get(7)?;
                let block_slot: Option<i64> = row.get(8)?;
                let mut event = hydrate_event(
                    &self.connection,
                    &mut cache,
                    row.get_ref(6)?,
                    block_id,
                    block_slot,
                    &event_id,
                    &session_id,
                    &event_type,
                    ts_ms,
                );
                if !event.is_object() {
                    event = json!({});
                }
                let evidence = decode_evidence_seqs_ref(row.get_ref(9)?);
                if let Some(object) = event.as_object_mut() {
                    object.insert("globalSeq".into(), json!(seq));
                    object.insert("eventId".into(), json!(event_id));
                    object.insert("sessionId".into(), json!(session_id));
                    object.insert("provider".into(), json!(provider));
                    object.insert("project".into(), json!(row.get::<_, Option<String>>(11)?));
                    object.insert("timestampMs".into(), json!(ts_ms));
                    object.insert("evidenceSeqs".into(), evidence);
                    let evidence_json: Option<String> = row.get(10)?;
                    if let Some(mut ev_val) =
                        evidence_json.and_then(|value| serde_json::from_str::<Value>(&value).ok())
                    {
                        if let Some(ev_obj) = ev_val.as_object_mut() {
                            ev_obj.insert("sessionId".into(), json!(session_id));
                            ev_obj.insert("eventId".into(), json!(event_id));
                        }
                        object.insert("evidence".into(), ev_val);
                    }
                }
                Ok((event_type, event))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|result| match result {
                Ok((kind, row)) if prefix.is_none_or(|p| kind.starts_with(p)) => Some(Ok(row)),
                Ok(_) => None,
                Err(e) => Some(Err(e)),
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string());
        output
    }

    pub fn query_rows_at_generation(
        &self,
        generation: u64,
        source: &str,
        as_of_seq: u64,
    ) -> Result<(Vec<Value>, u64), String> {
        if generation == self.generation {
            return Ok((self.query_rows(source, as_of_seq)?, self.built_through_seq));
        }
        let path = self
            .root
            .join("generations")
            .join(generation.to_string())
            .join("data.sqlite");
        let historical = Self::open_existing_at(&self.root, &path)
            .map_err(|_| "cursor generation is no longer retained".to_string())?;
        Ok((
            historical.query_rows(source, as_of_seq)?,
            historical.built_through_seq,
        ))
    }

    pub fn readonly_sql(&self, sql: &str, max_rows: usize) -> Result<Value, String> {
        let indexes = self.root.parent().ok_or("structured index has no parent")?;
        let path = indexes
            .join("analytics/generations")
            .join(self.generation.to_string())
            .join("data.sqlite");
        let connection =
            Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|e| e.to_string())?;
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
        connection.authorizer(Some(|context: AuthContext<'_>| match context.action {
            AuthAction::Select | AuthAction::Recursive => Authorization::Allow,
            AuthAction::Read { table_name, .. }
                if [
                    "sessions",
                    "events",
                    "event_types",
                    "providers",
                    "turns",
                    "messages",
                    "tools",
                    "approvals",
                    "artifacts",
                    "chunks",
                    "lineage",
                    "insights",
                ]
                .contains(&table_name) =>
            {
                Authorization::Allow
            }
            AuthAction::Read {
                table_name: "memories",
                ..
            } if context.accessor == Some("insights") => Authorization::Allow,
            AuthAction::Function { function_name }
                if [
                    "count",
                    "sum",
                    "avg",
                    "min",
                    "max",
                    "coalesce",
                    "json_extract",
                    "typeof",
                    "lower",
                    "upper",
                    "length",
                    "abs",
                    "round",
                    "hex",
                ]
                .contains(&function_name.to_ascii_lowercase().as_str()) =>
            {
                Authorization::Allow
            }
            _ => Authorization::Deny,
        }));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        connection.progress_handler(1_000, Some(move || std::time::Instant::now() >= deadline));
        if sqlite_statement_count(&connection, sql)? != 1 {
            return Err("SQL input must contain exactly one statement".into());
        }
        let mut statement = connection.prepare(sql).map_err(|e| e.to_string())?;
        if !statement.readonly() {
            return Err("SQL statement is not read-only".into());
        }
        let columns = statement
            .column_names()
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let mut cursor = statement.query([]).map_err(|e| e.to_string())?;
        let mut rows = Vec::new();
        let mut truncated = false;
        let mut returned_bytes = 0usize;
        while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
            if rows.len() == max_rows {
                truncated = true;
                break;
            }
            let mut values = Vec::with_capacity(columns.len());
            for index in 0..columns.len() {
                values.push(match row.get_ref(index).map_err(|e| e.to_string())? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(v) => json!(v),
                    ValueRef::Real(v) => json!(v),
                    ValueRef::Text(v) => Value::String(String::from_utf8_lossy(v).into_owned()),
                    ValueRef::Blob(b) => {
                        if b.len() == 32
                            && matches!(
                                columns[index].as_str(),
                                "session_id" | "event_id" | "edge_id"
                            )
                        {
                            Value::String(hex::encode(b))
                        } else {
                            return Err("SQL blob columns are not supported".into());
                        }
                    }
                });
            }
            let values = Value::Array(values);
            returned_bytes = returned_bytes.saturating_add(values.to_string().len());
            if returned_bytes > 256 * 1024 * 1024 {
                return Err("SQL result exceeds 256 MiB".into());
            }
            rows.push(values);
        }
        Ok(json!({"columns": columns, "rows": rows, "truncated": truncated}))
    }
}

/// Ask SQLite's own parser to walk the complete input rather than accepting
/// only the first statement returned by `prepare`.
fn sqlite_statement_count(connection: &Connection, sql: &str) -> Result<usize, String> {
    use std::ffi::{CStr, CString};
    let input = CString::new(sql).map_err(|_| "SQL contains a NUL byte".to_string())?;
    let mut count = 0usize;
    unsafe {
        let database = connection.handle();
        let end = input.as_ptr().add(input.as_bytes().len());
        let mut cursor = input.as_ptr();
        while cursor < end {
            let remaining = end.offset_from(cursor);
            let length = i32::try_from(remaining).map_err(|_| "SQL input is too large")?;
            let mut statement = std::ptr::null_mut();
            let mut tail = std::ptr::null();
            let code = rusqlite::ffi::sqlite3_prepare_v3(
                database,
                cursor,
                length,
                0,
                &mut statement,
                &mut tail,
            );
            if code != rusqlite::ffi::SQLITE_OK {
                let message = CStr::from_ptr(rusqlite::ffi::sqlite3_errmsg(database))
                    .to_string_lossy()
                    .into_owned();
                if !statement.is_null() {
                    rusqlite::ffi::sqlite3_finalize(statement);
                }
                return Err(message);
            }
            if !statement.is_null() {
                count += 1;
                rusqlite::ffi::sqlite3_finalize(statement);
            }
            if tail.is_null() || tail <= cursor {
                break;
            }
            cursor = tail;
        }
    }
    Ok(count)
}

fn generation_root(path: &Path) -> PathBuf {
    for ancestor in path.ancestors() {
        if ancestor.file_name().and_then(|v| v.to_str()) == Some("structured")
            && ancestor
                .parent()
                .and_then(|v| v.file_name())
                .and_then(|v| v.to_str())
                == Some("indexes")
        {
            return ancestor.to_path_buf();
        }
    }
    path.parent()
        .unwrap_or_else(|| Path::new("."))
        .join("indexes/structured")
}

fn current_generation(root: &Path) -> Option<u64> {
    serde_json::from_slice::<CurrentGeneration>(&std::fs::read(root.join("current.json")).ok()?)
        .ok()?
        .generation
        .parse()
        .ok()
}

fn write_manifest(
    directory: &Path,
    kind: &str,
    generation: u64,
    built: u64,
    redaction_policy_hash: &str,
    authorization_policy_hash: &str,
    fsync: bool,
) -> Result<(), String> {
    let manifest = IndexManifestV1 {
        manifest_version: "1.0".into(),
        index_kind: kind.into(),
        generation: generation.to_string(),
        built_through_seq: built,
        created_at: chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
            .to_rfc3339(),
        schema_version: SCHEMA_VERSION.to_string(),
        asp: json!({"eventSchema":"1.0","projection":"1.2"}),
        redaction_policy_hash: redaction_policy_hash.into(),
        authorization_policy_hash: authorization_policy_hash.into(),
    };
    let path = directory.join("manifest.json");
    let file = std::fs::File::create(&path).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(&file, &manifest).map_err(|e| e.to_string())?;
    if fsync {
        file.sync_data().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn sync_sqlite_file(path: &Path) -> Result<(), String> {
    // Windows FlushFileBuffers requires a writable handle. Never create/truncate.
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .and_then(|file| file.sync_data())
        .map_err(|e| e.to_string())
}

fn mirror_generations(
    structured_root: &Path,
    generation: u64,
    built: u64,
    data: &Path,
    redaction_policy_hash: &str,
    authorization_policy_hash: &str,
) -> Result<(), String> {
    let indexes = structured_root
        .parent()
        .ok_or("structured generation has no indexes parent")?;
    for kind in ["fulltext", "lineage", "analytics"] {
        let root = indexes.join(kind);
        let final_dir = root.join("generations").join(generation.to_string());
        if final_dir.exists() {
            publish_pointer(&root, generation, false)?;
            continue;
        }
        let temporary = root
            .join("generations")
            .join(format!(".building-{generation}-{}", std::process::id()));
        std::fs::create_dir_all(&temporary).map_err(|e| e.to_string())?;
        let linked = std::fs::hard_link(data, temporary.join("data.sqlite")).is_ok();
        if !linked {
            std::fs::copy(data, temporary.join("data.sqlite")).map_err(|e| e.to_string())?;
            sync_sqlite_file(&temporary.join("data.sqlite"))?;
        }
        write_manifest(
            &temporary,
            kind,
            generation,
            built,
            redaction_policy_hash,
            authorization_policy_hash,
            false,
        )?;
        std::fs::rename(&temporary, &final_dir).map_err(|e| e.to_string())?;
        publish_pointer(&root, generation, false)?;
    }
    Ok(())
}

fn publish_pointer(root: &Path, generation: u64, fsync: bool) -> Result<(), String> {
    let temporary = root.join(format!(".current-{}.json", std::process::id()));
    let file = std::fs::File::create(&temporary).map_err(|e| e.to_string())?;
    serde_json::to_writer(
        &file,
        &CurrentGeneration {
            generation: generation.to_string(),
        },
    )
    .map_err(|e| e.to_string())?;
    if fsync {
        file.sync_data().map_err(|e| e.to_string())?;
    }
    drop(file);
    std::fs::rename(temporary, root.join("current.json")).map_err(|e| e.to_string())
}

/// Create Schema v7 base tables. In `bulk_mode`, ALL unique/secondary indexes
/// and FTS5 population are deferred until after the bulk insert for 3-5x faster
/// builds and near-100% B-tree page density.
fn create_base_schema(
    connection: &Connection,
    generation: u64,
    bulk_mode: bool,
) -> rusqlite::Result<()> {
    let pragmas = if bulk_mode {
        "PRAGMA page_size = 4096;
         PRAGMA auto_vacuum = INCREMENTAL;
         PRAGMA journal_mode = OFF;
         PRAGMA synchronous = OFF;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -65536;"
    } else {
        "PRAGMA page_size = 4096;
         PRAGMA auto_vacuum = INCREMENTAL;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = FULL;"
    };
    connection.execute_batch(pragmas)?;
    connection.execute_batch(
        "CREATE TABLE meta(
           singleton INTEGER PRIMARY KEY CHECK(singleton=1),
           schema_version INTEGER NOT NULL,
           generation INTEGER NOT NULL,
           built_through_seq INTEGER NOT NULL
         );
         CREATE TABLE providers(
           provider_id INTEGER PRIMARY KEY,
           name TEXT NOT NULL
         );
         CREATE TABLE event_types(
           type_id INTEGER PRIMARY KEY,
           name TEXT NOT NULL
         );
         CREATE TABLE source_dirs(
           dir_id INTEGER PRIMARY KEY,
           dir_path TEXT NOT NULL
         );
         CREATE TABLE sources(
           source_id INTEGER PRIMARY KEY,
           provider_id INTEGER NOT NULL,
           dir_id INTEGER NOT NULL,
           file_name TEXT NOT NULL,
           generation INTEGER NOT NULL,
           committed_offset INTEGER NOT NULL,
           snapshot_length INTEGER NOT NULL,
           chunks_blob BLOB NOT NULL
         );
         CREATE TABLE sessions(
           session_pk INTEGER PRIMARY KEY,
           session_id BLOB NOT NULL,
           native_session_id TEXT NOT NULL,
           provider_id INTEGER NOT NULL,
           project TEXT,
           title TEXT,
           event_count INTEGER NOT NULL,
           first_seen_at INTEGER NOT NULL,
           last_updated_at INTEGER NOT NULL,
           active INTEGER NOT NULL DEFAULT 1
         );
         CREATE TABLE session_usage(
           session_pk INTEGER PRIMARY KEY,
           model TEXT,
           input_tokens INTEGER NOT NULL DEFAULT 0,
           output_tokens INTEGER NOT NULL DEFAULT 0,
           cached_tokens INTEGER NOT NULL DEFAULT 0,
           reasoning_tokens INTEGER NOT NULL DEFAULT 0,
           duration_ms INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE subagents(
           session_pk INTEGER NOT NULL,
           subagent_id TEXT NOT NULL,
           parent_subagent_id TEXT,
           parent_tool_call_id TEXT,
           agent_kind TEXT,
           model TEXT,
           title TEXT,
           depth INTEGER NOT NULL DEFAULT 1,
           status TEXT NOT NULL DEFAULT 'running',
           started_at_ms INTEGER NOT NULL DEFAULT 0,
           ended_at_ms INTEGER,
           duration_ms INTEGER,
           turn_count INTEGER NOT NULL DEFAULT 0,
           event_count INTEGER NOT NULL DEFAULT 0,
           input_tokens INTEGER NOT NULL DEFAULT 0,
           output_tokens INTEGER NOT NULL DEFAULT 0,
           cached_tokens INTEGER NOT NULL DEFAULT 0,
           reasoning_tokens INTEGER NOT NULL DEFAULT 0,
           active INTEGER NOT NULL DEFAULT 1,
           PRIMARY KEY (session_pk, subagent_id)
         );
         CREATE TABLE workflows(
           session_pk INTEGER NOT NULL,
           workflow_id TEXT NOT NULL,
           kind TEXT,
           name TEXT,
           trigger_source TEXT,
           status TEXT NOT NULL DEFAULT 'running',
           started_at_ms INTEGER NOT NULL DEFAULT 0,
           ended_at_ms INTEGER,
           duration_ms INTEGER,
           step_count INTEGER NOT NULL DEFAULT 0,
           active INTEGER NOT NULL DEFAULT 1,
           PRIMARY KEY (session_pk, workflow_id)
         );
         CREATE TABLE workflow_agents(
           session_pk INTEGER NOT NULL,
           workflow_id TEXT NOT NULL,
           agent_id TEXT NOT NULL,
           parent_agent_id TEXT,
           role TEXT,
           ordinal INTEGER NOT NULL DEFAULT 0,
           model TEXT,
           status TEXT NOT NULL DEFAULT 'running',
           duration_ms INTEGER,
           input_tokens INTEGER NOT NULL DEFAULT 0,
           output_tokens INTEGER NOT NULL DEFAULT 0,
           active INTEGER NOT NULL DEFAULT 1,
           PRIMARY KEY (session_pk, workflow_id, agent_id)
         );
         CREATE TABLE evidence(
           seq INTEGER PRIMARY KEY,
           source_id INTEGER NOT NULL,
           path_mode INTEGER NOT NULL DEFAULT 0,
           source_generation INTEGER NOT NULL,
           byte_start INTEGER NOT NULL,
           byte_end INTEGER NOT NULL,
           sha256 BLOB NOT NULL
         );
         CREATE TABLE event_blocks(
           block_id INTEGER PRIMARY KEY,
           zstd_data BLOB NOT NULL
         );
         CREATE TABLE events(
           seq INTEGER PRIMARY KEY,
           event_id BLOB NOT NULL,
           session_pk INTEGER NOT NULL,
           native_identity TEXT NOT NULL,
           source_id INTEGER NOT NULL,
           source_generation INTEGER NOT NULL,
           provider_id INTEGER NOT NULL,
           event_type_id INTEGER NOT NULL,
           ts_ms INTEGER NOT NULL,
           event_json BLOB,
           block_id INTEGER,
           block_slot INTEGER,
           evidence_seqs,
           search_text TEXT NOT NULL,
           active INTEGER NOT NULL DEFAULT 1
         );
         CREATE TABLE event_evidence(
           event_seq INTEGER NOT NULL,
           evidence_seq INTEGER NOT NULL,
           PRIMARY KEY(event_seq, evidence_seq)
         ) WITHOUT ROWID;
         CREATE TABLE memories(
           memory_id TEXT PRIMARY KEY,
           content TEXT NOT NULL,
           scope_json TEXT NOT NULL,
           evidence_seqs TEXT NOT NULL,
           revision INTEGER NOT NULL,
           status TEXT NOT NULL,
           updated_at_ms INTEGER NOT NULL
         );
         CREATE TABLE chunks(
           chunk_id TEXT PRIMARY KEY,
           session_id TEXT NOT NULL,
           text TEXT NOT NULL,
           evidence_event_ids TEXT NOT NULL
         );
         CREATE VIEW turns AS
           SELECT s.session_id,
                  CASE WHEN typeof(e.event_json)='text' THEN json_extract(e.event_json,'$.correlation.runId') END AS run_id,
                  CASE WHEN typeof(e.event_json)='text' THEN json_extract(e.event_json,'$.correlation.turnId') END AS turn_id,
                  e.ts_ms, et.name AS event_type, e.event_json
           FROM events e
           JOIN sessions s ON s.session_pk=e.session_pk
           JOIN event_types et ON et.type_id=e.event_type_id
           WHERE et.name LIKE 'turn.%' AND e.active=1;
         CREATE VIEW messages AS
           SELECT s.session_id,
                  CASE WHEN typeof(e.event_json)='text' THEN json_extract(e.event_json,'$.correlation.messageId') END AS message_id,
                  e.ts_ms, et.name AS event_type, e.event_json
           FROM events e
           JOIN sessions s ON s.session_pk=e.session_pk
           JOIN event_types et ON et.type_id=e.event_type_id
           WHERE et.name LIKE 'message.%' AND e.active=1;
         CREATE VIEW tools AS
           SELECT s.session_id,
                  CASE WHEN typeof(e.event_json)='text' THEN json_extract(e.event_json,'$.correlation.toolCallId') END AS tool_call_id,
                  e.ts_ms, et.name AS event_type, e.event_json
           FROM events e
           JOIN sessions s ON s.session_pk=e.session_pk
           JOIN event_types et ON et.type_id=e.event_type_id
           WHERE et.name LIKE 'tool.%' AND e.active=1;
         CREATE VIEW approvals AS
           SELECT s.session_id,
                  CASE WHEN typeof(e.event_json)='text' THEN json_extract(e.event_json,'$.correlation.approvalId') END AS approval_id,
                  e.ts_ms, et.name AS event_type, e.event_json
           FROM events e
           JOIN sessions s ON s.session_pk=e.session_pk
           JOIN event_types et ON et.type_id=e.event_type_id
           WHERE et.name LIKE 'approval.%' AND e.active=1;
         CREATE VIEW artifacts AS
           SELECT s.session_id,
                  CASE WHEN typeof(e.event_json)='text' THEN json_extract(e.event_json,'$.correlation.artifactId') END AS artifact_id,
                  e.ts_ms, et.name AS event_type, e.event_json
           FROM events e
           JOIN sessions s ON s.session_pk=e.session_pk
           JOIN event_types et ON et.type_id=e.event_type_id
           WHERE et.name LIKE 'artifact.%' AND e.active=1;
         CREATE VIEW lineage AS
           SELECT e.event_id AS edge_id, s.session_id, e.ts_ms, et.name AS event_type, e.event_json
           FROM events e
           JOIN sessions s ON s.session_pk=e.session_pk
           JOIN event_types et ON et.type_id=e.event_type_id
           WHERE et.name IN ('session.forked','session.resumed','session.handoff','subagent.started') AND e.active=1;
         CREATE VIEW insights AS
           SELECT memory_id AS insight_id, revision, status AS state, content, scope_json, evidence_seqs, updated_at_ms
           FROM memories WHERE status=\'approved\';
         CREATE TABLE search_limits(seq INTEGER PRIMARY KEY);
         CREATE TABLE file_touches(path TEXT NOT NULL,ts_ms INTEGER NOT NULL,seq INTEGER NOT NULL,
             PRIMARY KEY(path,ts_ms DESC,seq DESC)) WITHOUT ROWID;
         CREATE TABLE event_stats(seq INTEGER PRIMARY KEY,ts_ms INTEGER NOT NULL,tool TEXT NOT NULL,
             reason TEXT,exit_code INTEGER,duration REAL,input INTEGER,output INTEGER,cache_read INTEGER,
             cache_write INTEGER,reasoning INTEGER NOT NULL DEFAULT 0,total INTEGER,model TEXT);
         CREATE INDEX idx_failures_time ON event_stats(ts_ms DESC,seq DESC) WHERE reason IS NOT NULL;
         CREATE TABLE activity_totals(tool TEXT PRIMARY KEY,calls INTEGER,errors INTEGER,duration REAL,
             timed INTEGER,input INTEGER,output INTEGER,cache_read INTEGER,cache_write INTEGER,
             reasoning INTEGER,total INTEGER) WITHOUT ROWID;
         CREATE TRIGGER stat_added AFTER INSERT ON event_stats BEGIN
           INSERT INTO activity_totals VALUES(new.tool,1,new.reason IS NOT NULL,coalesce(new.duration,0),
             new.duration IS NOT NULL,new.input,new.output,new.cache_read,new.cache_write,new.reasoning,new.total)
           ON CONFLICT(tool) DO UPDATE SET calls=calls+1,errors=errors+excluded.errors,
             duration=duration+excluded.duration,timed=timed+excluded.timed,
             input=input+excluded.input,output=output+excluded.output,
             cache_read=cache_read+excluded.cache_read,cache_write=cache_write+excluded.cache_write,
             reasoning=reasoning+excluded.reasoning,total=total+excluded.total;
         END;
         CREATE TRIGGER stat_retired AFTER UPDATE OF active ON events WHEN old.active=1 AND new.active=0 BEGIN
           UPDATE activity_totals SET calls=calls-1,errors=errors-(f.reason IS NOT NULL),
             duration=activity_totals.duration-coalesce(f.duration,0),timed=timed-(f.duration IS NOT NULL),
             input=activity_totals.input-f.input,output=activity_totals.output-f.output,
             cache_read=activity_totals.cache_read-f.cache_read,cache_write=activity_totals.cache_write-f.cache_write,
             reasoning=activity_totals.reasoning-f.reasoning,total=activity_totals.total-f.total
           FROM event_stats AS f WHERE f.seq=new.seq AND activity_totals.tool=f.tool;
         END;
         CREATE VIRTUAL TABLE IF NOT EXISTS events_fts_cjk2 USING fts5(tokens, content='', detail='none', columnsize=0);
         CREATE VIRTUAL TABLE events_fts USING fts5(
           search_text,
           content='events',
           content_rowid='seq',
           tokenize='unicode61',
           detail=none,
           columnsize=0
         );
         CREATE VIRTUAL TABLE events_fts_trigram USING fts5(
           search_text,
           content='events',
           content_rowid='seq',
           tokenize='trigram',columnsize=0
         );",
    )?;
    if !bulk_mode {
        create_all_indexes(connection, false)?;
    }
    connection.execute(
        "INSERT INTO meta VALUES(1,?1,?2,0)",
        params![SCHEMA_VERSION, generation],
    )?;
    Ok(())
}

fn create_all_indexes(connection: &Connection, dense: bool) -> rusqlite::Result<()> {
    // Long histories amortize an index of the public ID expression. This
    // lets COUNT(event_id) read rendered keys without invoking hex per row.
    // Keep the raw key as well so SQLite can prove the public CASE is
    // covered, even on engines that do not infer expression coverage.
    // Short histories use only the compact BLOB.
    if dense {
        connection.execute_batch(
            "CREATE INDEX idx_events_session_active_seq ON events(session_pk,active,seq,
                 CASE typeof(event_id) WHEN 'blob' THEN lower(hex(event_id)) ELSE event_id END,event_id);
             CREATE INDEX idx_events_active_session ON events(active,session_pk);
             CREATE INDEX idx_sessions_project ON sessions(project,lower(hex(session_id)));",
        )?;
    }

    connection.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_providers_name
           ON providers(name);
         CREATE UNIQUE INDEX IF NOT EXISTS idx_event_types_name
           ON event_types(name);
         CREATE UNIQUE INDEX IF NOT EXISTS idx_source_dirs_path
           ON source_dirs(dir_path);
         CREATE UNIQUE INDEX IF NOT EXISTS idx_sources_key
           ON sources(provider_id, dir_id, file_name);
         CREATE INDEX IF NOT EXISTS idx_events_event_id
           ON events(substr(event_id,1,6));
         CREATE TRIGGER IF NOT EXISTS unique_event_id BEFORE INSERT ON events
           WHEN EXISTS (SELECT 1 FROM events WHERE substr(event_id,1,6)=substr(new.event_id,1,6)
                        AND event_id=new.event_id)
           BEGIN SELECT RAISE(IGNORE); END;
         CREATE INDEX IF NOT EXISTS idx_events_session_active_seq
           ON events(session_pk, active, seq, event_id);
         CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_hex ON sessions(lower(hex(session_id)));
         CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);
         CREATE INDEX IF NOT EXISTS idx_events_source_identity
           ON events(source_id, source_generation, native_identity) WHERE active=1;
         CREATE INDEX IF NOT EXISTS idx_events_active_provider_ts
           ON events(active, provider_id, ts_ms DESC);
         CREATE INDEX IF NOT EXISTS idx_events_active_type_ts
           ON events(active, event_type_id, ts_ms DESC);
         CREATE INDEX IF NOT EXISTS idx_sessions_active_updated
           ON sessions(active, last_updated_at DESC);
         CREATE INDEX IF NOT EXISTS idx_subagents_session_active
           ON subagents(session_pk, active, started_at_ms);
         CREATE INDEX IF NOT EXISTS idx_workflows_session_active
           ON workflows(session_pk, active, started_at_ms);
         CREATE INDEX IF NOT EXISTS idx_workflow_agents_session_wf
           ON workflow_agents(session_pk, workflow_id, active, ordinal);",
    )
}

fn index_short(conn: &Connection, seq: u64, text: &str) -> rusqlite::Result<()> {
    if text.ends_with('\u{001e}') {
        conn.prepare_cached("INSERT OR IGNORE INTO search_limits VALUES(?1)")?
            .execute([seq])?;
    }
    if text.is_ascii() {
        return Ok(());
    }
    let tokens = usl_query::pushdown::short_tokens(text);
    if !tokens.is_empty() {
        conn.prepare_cached("INSERT INTO events_fts_cjk2(rowid,tokens) VALUES(?1,?2)")?
            .execute(params![seq, tokens])?;
    }
    Ok(())
}

fn rebuild_fts_tables(connection: &Connection) -> rusqlite::Result<()> {
    let tx = connection.unchecked_transaction()?;
    {
        let mut stmt = tx.prepare("SELECT seq,search_text FROM events")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            index_short(&tx, row.get(0)?, row.get_ref(1)?.as_str().unwrap_or(""))?;
        }
    }
    tx.commit()?;
    connection.execute_batch(
        "INSERT INTO events_fts(events_fts) VALUES('rebuild');
         INSERT INTO events_fts_trigram(events_fts_trigram) VALUES('rebuild');
         INSERT INTO events_fts_trigram(events_fts_trigram) VALUES('optimize');
         INSERT INTO events_fts(events_fts) VALUES('optimize');
         ",
    )?;
    let mut reclaim = connection.prepare("PRAGMA incremental_vacuum")?;
    let mut pages = reclaim.query([])?;
    while pages.next()?.is_some() {}
    Ok(())
}

// ---------------------------------------------------------------------------
// Lean projection decoders + 128-event Zstd block packer (parallelized)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvidenceMetaOnly<'a> {
    provider: Cow<'a, str>,
    source_path: Cow<'a, str>,
    source_generation: u64,
    byte_start: u64,
    byte_end: u64,
    sha256: Cow<'a, str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalEventProjection<'a> {
    provider: Cow<'a, str>,
    native_session_id: Cow<'a, str>,
    source_path: Cow<'a, str>,
    source_generation: u64,
    event_id: Cow<'a, str>,
    native_identity: Cow<'a, str>,
    event: Value,
    evidence_seqs: Vec<u64>,
}

pub(crate) enum DecodedRecord {
    Evidence {
        seq: u64,
        provider: String,
        source_path: String,
        source_generation: u64,
        byte_start: u64,
        byte_end: u64,
        sha256: rusqlite::types::Value,
    },
    Memory {
        memory_id: String,
        content: String,
        scope_json: String,
        evidence_seqs: String,
        revision: u64,
        status: &'static str,
        updated_at_ms: u64,
    },
    CanonicalEvent {
        seq: u64,
        event_id_key: Vec<u8>,
        event_id: rusqlite::types::Value,
        session_id: [u8; 32],
        native_session_id: String,
        native_identity: String,
        provider: String,
        source_path: String,
        source_generation: u64,
        event_type: String,
        ts_ms: u64,
        project: Option<String>,
        title: Option<String>,
        dehydrated_flags: u8,
        dehydrated_json: Vec<u8>,
        block_id: i64,
        block_slot: i64,
        evidence_seqs_sql: rusqlite::types::Value,
        evidence_seqs: Vec<u64>,
        search_text: String,
        facts: Box<crate::analytics::EventFacts>,
    },
    Visibility(VisibilityControl),
    SourceCheckpoint {
        provider: String,
        source_path: String,
        generation: u64,
        committed_offset: u64,
        snapshot_length: u64,
        chunks_blob: Vec<u8>,
    },
    Skip,
}

pub(crate) struct CompressedEventBlock {
    block_id: i64,
    zstd_data: Vec<u8>,
}

fn parse_evidence_meta_fast(body: &[u8]) -> Option<EvidenceMetaOnly<'_>> {
    // Fast path: `NativeEvidence` places `"raw":[...]` at the end of the JSON object.
    // Slicing off `,"raw":[...` avoids lexing millions of byte-array integers in `IgnoredAny`.
    const NEEDLE: &[u8] = b",\"raw\":[";
    if let Some(pos) = body.windows(NEEDLE.len()).position(|w| w == NEEDLE) {
        let mut trimmed = Vec::with_capacity(pos + 1);
        trimmed.extend_from_slice(&body[..pos]);
        trimmed.push(b'}');
        if let Ok(parsed) = serde_json::from_slice::<EvidenceMetaOnly<'_>>(&trimmed) {
            return Some(EvidenceMetaOnly {
                provider: Cow::Owned(parsed.provider.into_owned()),
                source_path: Cow::Owned(parsed.source_path.into_owned()),
                source_generation: parsed.source_generation,
                byte_start: parsed.byte_start,
                byte_end: parsed.byte_end,
                sha256: Cow::Owned(parsed.sha256.into_owned()),
            });
        }
    }
    serde_json::from_slice::<EvidenceMetaOnly<'_>>(body).ok()
}

fn decode_one_record(record: &StoredRecord) -> DecodedRecord {
    decode_one_parts(
        record.seq,
        record.session_id,
        record.kind,
        record.ts_ms,
        &record.body,
    )
}

fn decode_one_parts(
    seq: u64,
    session_id: usl_core::SessionId,
    kind: u8,
    ts_ms_fallback: u64,
    body: &[u8],
) -> DecodedRecord {
    match kind {
        KIND_EVIDENCE => {
            if let Some(value) = parse_evidence_meta_fast(body) {
                return DecodedRecord::Evidence {
                    seq,
                    provider: value.provider.into_owned(),
                    source_path: value.source_path.into_owned(),
                    source_generation: value.source_generation,
                    byte_start: value.byte_start,
                    byte_end: value.byte_end,
                    sha256: id_to_sql(&value.sha256),
                };
            }
        }
        KIND_MEMORY => {
            if let Ok(value) = serde_json::from_slice::<MemoryRecord>(body) {
                let status = match value.action {
                    MemoryAction::Candidate => "candidate",
                    MemoryAction::Approve => "approved",
                    MemoryAction::Revoke => "revoked",
                };
                return DecodedRecord::Memory {
                    memory_id: value.memory_id,
                    content: value.content,
                    scope_json: serde_json::to_string(&value.scope)
                        .unwrap_or_else(|_| "null".into()),
                    evidence_seqs: serde_json::to_string(&value.evidence_seqs)
                        .unwrap_or_else(|_| "[]".into()),
                    revision: value.revision,
                    status,
                    updated_at_ms: value.updated_at_ms,
                };
            }
        }
        KIND_CANONICAL_EVENT => {
            if let Ok(mut value) = serde_json::from_slice::<CanonicalEventProjection<'_>>(body) {
                let event_type = value
                    .event
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_owned();
                let ts_ms = value
                    .event
                    .get("timestampMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(ts_ms_fallback);
                let project = value
                    .event
                    .get("project")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let title = value
                    .event
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let facts = Box::new(crate::analytics::event_facts(&event_type, &value.event));
                let search_text = bounded_searchable_text(&value.event);
                let session_id_hex = session_id.to_hex();
                let (dehydrated_flags, dehydrated_json) = dehydrate_event_json(
                    &mut value.event,
                    &value.event_id,
                    &session_id_hex,
                    &event_type,
                    ts_ms,
                );
                let evidence_seqs_sql = encode_evidence_seqs_sql(&value.evidence_seqs);
                let event_id_sql = id_to_sql(&value.event_id);
                let event_id_key = match &event_id_sql {
                    rusqlite::types::Value::Blob(b) => b.clone(),
                    rusqlite::types::Value::Text(t) => t.as_bytes().to_vec(),
                    _ => Vec::new(),
                };
                return DecodedRecord::CanonicalEvent {
                    seq,
                    event_id_key,
                    event_id: event_id_sql,
                    facts,
                    session_id: session_id.0,
                    native_session_id: value.native_session_id.into_owned(),
                    native_identity: value.native_identity.into_owned(),
                    provider: value.provider.into_owned(),
                    source_path: value.source_path.into_owned(),
                    source_generation: value.source_generation,
                    event_type,
                    ts_ms,
                    project,
                    title,
                    dehydrated_flags,
                    dehydrated_json,
                    block_id: 0,
                    block_slot: 0,
                    evidence_seqs_sql,
                    evidence_seqs: value.evidence_seqs,
                    search_text,
                };
            }
        }
        KIND_VISIBILITY => {
            if let Ok(value) = serde_json::from_slice::<VisibilityControl>(body) {
                return DecodedRecord::Visibility(value);
            }
        }
        KIND_SOURCE_CHECKPOINT => {
            if let Ok(value) = serde_json::from_slice::<SourceCheckpoint>(body) {
                return DecodedRecord::SourceCheckpoint {
                    provider: value.provider,
                    source_path: value.source_path,
                    generation: value.generation,
                    committed_offset: value.committed_offset,
                    snapshot_length: value.snapshot_length,
                    chunks_blob: encode_chunks_blob(&value.chunks),
                };
            }
        }
        _ => {}
    }
    DecodedRecord::Skip
}

pub(crate) fn decoded_evidence(
    seq: u64,
    provider: String,
    source_path: String,
    source_generation: u64,
    byte_start: u64,
    byte_end: u64,
    sha256: &str,
) -> DecodedRecord {
    DecodedRecord::Evidence {
        seq,
        provider,
        source_path,
        source_generation,
        byte_start,
        byte_end,
        sha256: id_to_sql(sha256),
    }
}

pub(crate) fn decoded_canonical_event(
    seq: u64,
    session_id: usl_core::SessionId,
    ts_ms_fallback: u64,
    body: crate::model::CanonicalEventBody,
) -> DecodedRecord {
    let mut event = body.event;
    let event_type = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_owned();
    let ts_ms = event
        .get("timestampMs")
        .and_then(Value::as_u64)
        .unwrap_or(ts_ms_fallback);
    let project = event
        .get("project")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let title = event
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let facts = Box::new(crate::analytics::event_facts(&event_type, &event));
    let search_text = bounded_searchable_text(&event);
    let session_id_hex = session_id.to_hex();
    let (dehydrated_flags, dehydrated_json) = dehydrate_event_json(
        &mut event,
        &body.event_id,
        &session_id_hex,
        &event_type,
        ts_ms,
    );
    let evidence_seqs_sql = encode_evidence_seqs_sql(&body.evidence_seqs);
    let event_id_sql = id_to_sql(&body.event_id);
    let event_id_key = match &event_id_sql {
        rusqlite::types::Value::Blob(b) => b.clone(),
        rusqlite::types::Value::Text(t) => t.as_bytes().to_vec(),
        _ => Vec::new(),
    };
    DecodedRecord::CanonicalEvent {
        seq,
        event_id_key,
        event_id: event_id_sql,
        facts,
        session_id: session_id.0,
        native_session_id: body.native_session_id,
        native_identity: body.native_identity,
        provider: body.provider,
        source_path: body.source_path,
        source_generation: body.source_generation,
        event_type,
        ts_ms,
        project,
        title,
        dehydrated_flags,
        dehydrated_json,
        block_id: 0,
        block_slot: 0,
        evidence_seqs_sql,
        evidence_seqs: body.evidence_seqs,
        search_text,
    }
}

pub(crate) fn decoded_checkpoint(cp: &SourceCheckpoint) -> DecodedRecord {
    DecodedRecord::SourceCheckpoint {
        provider: cp.provider.clone(),
        source_path: cp.source_path.clone(),
        generation: cp.generation,
        committed_offset: cp.committed_offset,
        snapshot_length: cp.snapshot_length,
        chunks_blob: encode_chunks_blob(&cp.chunks),
    }
}

pub(crate) fn decoded_visibility(control: VisibilityControl) -> DecodedRecord {
    DecodedRecord::Visibility(control)
}

pub(crate) fn pack_decoded_event_blocks(
    decoded: &mut [DecodedRecord],
    first_block_id: i64,
) -> Vec<CompressedEventBlock> {
    pack_event_blocks(decoded, first_block_id)
}

pub(crate) fn decode_and_pack_records(
    records: &[StoredRecord],
    first_block_id: i64,
) -> (Vec<DecodedRecord>, Vec<CompressedEventBlock>) {
    let mut decoded: Vec<DecodedRecord> = if records.len() < PARALLEL_DECODE_THRESHOLD {
        records.iter().map(decode_one_record).collect()
    } else {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 8)
            .min(records.len());
        let chunk_size = records.len().div_ceil(workers);
        let mut parts: Vec<Vec<DecodedRecord>> = (0..workers).map(|_| Vec::new()).collect();
        std::thread::scope(|scope| {
            let mut out_iter = parts.iter_mut();
            for slice in records.chunks(chunk_size) {
                let slot = out_iter.next().unwrap();
                scope.spawn(move || {
                    slot.reserve(slice.len());
                    for rec in slice {
                        slot.push(decode_one_record(rec));
                    }
                });
            }
        });
        let mut all = Vec::with_capacity(records.len());
        for mut part in parts {
            all.append(&mut part);
        }
        all
    };

    let compressed_blocks = pack_event_blocks(&mut decoded, first_block_id);
    (decoded, compressed_blocks)
}

fn pack_event_blocks(
    decoded: &mut [DecodedRecord],
    first_block_id: i64,
) -> Vec<CompressedEventBlock> {
    let mut raw_blocks: Vec<(i64, Vec<(u8, Vec<u8>)>)> = Vec::new();
    let mut current_block_id = first_block_id;
    let mut current_items: Vec<(u8, Vec<u8>)> = Vec::with_capacity(EVENT_BLOCK_SIZE);

    for rec in decoded {
        if let DecodedRecord::CanonicalEvent {
            dehydrated_flags,
            dehydrated_json,
            block_id,
            block_slot,
            ..
        } = rec
        {
            if current_items.len() >= EVENT_BLOCK_SIZE {
                raw_blocks.push((current_block_id, std::mem::take(&mut current_items)));
                current_block_id += 1;
            }
            *block_id = current_block_id;
            *block_slot = current_items.len() as i64;
            current_items.push((*dehydrated_flags, std::mem::take(dehydrated_json)));
        }
    }
    if !current_items.is_empty() {
        raw_blocks.push((current_block_id, current_items));
    }

    if raw_blocks.len() <= 2 {
        raw_blocks
            .into_iter()
            .map(|(bid, items)| compress_event_block(bid, &items))
            .collect()
    } else {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 8)
            .min(raw_blocks.len());
        let step = raw_blocks.len().div_ceil(workers);
        let mut out: Vec<Option<CompressedEventBlock>> =
            (0..raw_blocks.len()).map(|_| None).collect();
        std::thread::scope(|scope| {
            let mut out_chunks = out.chunks_mut(step);
            for block_chunk in raw_blocks.chunks(step) {
                let dst_slice = out_chunks.next().unwrap();
                scope.spawn(move || {
                    for ((bid, items), dst) in block_chunk.iter().zip(dst_slice.iter_mut()) {
                        *dst = Some(compress_event_block(*bid, items));
                    }
                });
            }
        });
        out.into_iter().map(|b| b.unwrap()).collect()
    }
}

fn compress_event_block(block_id: i64, items: &[(u8, Vec<u8>)]) -> CompressedEventBlock {
    let total_raw: usize = 4 + items.iter().map(|(_, b)| 5 + b.len()).sum::<usize>();
    let mut buf = Vec::with_capacity(total_raw);
    buf.extend_from_slice(&(items.len() as u32).to_le_bytes());
    for (flags, payload) in items {
        buf.push(*flags);
        buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        buf.extend_from_slice(payload);
    }
    let zstd_data = zstd::bulk::compress(&buf, 1).unwrap_or(buf);
    CompressedEventBlock {
        block_id,
        zstd_data,
    }
}

pub(crate) fn decompress_event_block(zstd_data: &[u8]) -> Option<Vec<(u8, Vec<u8>)>> {
    let raw = zstd::stream::decode_all(zstd_data).ok()?;
    if raw.len() < 4 {
        return None;
    }
    let count = u32::from_le_bytes(raw[0..4].try_into().unwrap()) as usize;
    let mut items = Vec::with_capacity(count);
    let mut pos = 4usize;
    for _ in 0..count {
        if pos + 5 > raw.len() {
            return None;
        }
        let flags = raw[pos];
        let len = u32::from_le_bytes(raw[pos + 1..pos + 5].try_into().unwrap()) as usize;
        pos += 5;
        if pos + len > raw.len() {
            return None;
        }
        items.push((flags, raw[pos..pos + len].to_vec()));
        pos += len;
    }
    Some(items)
}

#[derive(Default)]
pub(crate) struct EventBlockCache {
    blocks: HashMap<i64, Vec<(u8, Vec<u8>)>>,
}

impl EventBlockCache {
    fn get_slot(&mut self, conn: &Connection, block_id: i64, slot: i64) -> Option<(u8, &[u8])> {
        if !self.blocks.contains_key(&block_id) {
            let blob: Option<Vec<u8>> = conn
                .prepare_cached("SELECT zstd_data FROM event_blocks WHERE block_id=?1")
                .ok()?
                .query_row([block_id], |row| row.get(0))
                .optional()
                .ok()?;
            let items = decompress_event_block(&blob?)?;
            self.blocks.insert(block_id, items);
        }
        let items = self.blocks.get(&block_id)?;
        let (flags, bytes) = items.get(slot as usize)?;
        Some((*flags, bytes.as_slice()))
    }
}

// ---------------------------------------------------------------------------
// Single-transaction O(N) projection engine with interned providers/types,
// deduplicated sources (no duplicate relative-path evidence stubs), and
// in-memory per-session aggregation
// ---------------------------------------------------------------------------

struct SessionBatchState {
    session_pk: i64,
    session_id: [u8; 32],
    native_session_id: String,
    provider_id: i64,
    project: Option<String>,
    title: Option<String>,
    model: Option<String>,
    first_seen_at: u64,
    last_updated_at: u64,
    event_count_delta: i64,
    input_tokens_delta: i64,
    output_tokens_delta: i64,
    cached_tokens_delta: i64,
    reasoning_tokens_delta: i64,
    duration_ms_delta: i64,
    needs_recount: bool,
}

struct BulkSourceState {
    source_id: i64,
    provider_id: i64,
    dir_id: i64,
    file_name: String,
    generation: u64,
    committed_offset: u64,
    snapshot_length: u64,
    chunks_blob: Vec<u8>,
}

fn ensure_provider_id_inc(
    tx: &Transaction<'_>,
    cache: &mut HashMap<String, i64>,
    name: &str,
) -> rusqlite::Result<i64> {
    if let Some(&id) = cache.get(name) {
        return Ok(id);
    }
    {
        let mut ins = tx.prepare_cached("INSERT OR IGNORE INTO providers(name) VALUES(?1)")?;
        ins.execute([name])?;
    }
    let id: i64 = {
        let mut sel = tx.prepare_cached("SELECT provider_id FROM providers WHERE name=?1")?;
        sel.query_row([name], |row| row.get(0))?
    };
    cache.insert(name.to_owned(), id);
    Ok(id)
}

fn ensure_event_type_id_inc(
    tx: &Transaction<'_>,
    cache: &mut HashMap<String, i64>,
    name: &str,
) -> rusqlite::Result<i64> {
    if let Some(&id) = cache.get(name) {
        return Ok(id);
    }
    {
        let mut ins = tx.prepare_cached("INSERT OR IGNORE INTO event_types(name) VALUES(?1)")?;
        ins.execute([name])?;
    }
    let id: i64 = {
        let mut sel = tx.prepare_cached("SELECT type_id FROM event_types WHERE name=?1")?;
        sel.query_row([name], |row| row.get(0))?
    };
    cache.insert(name.to_owned(), id);
    Ok(id)
}

fn ensure_dir_id_inc(
    tx: &Transaction<'_>,
    dir_cache: &mut HashMap<String, i64>,
    dir_path: &str,
) -> rusqlite::Result<i64> {
    if let Some(&id) = dir_cache.get(dir_path) {
        return Ok(id);
    }
    {
        let mut ins =
            tx.prepare_cached("INSERT OR IGNORE INTO source_dirs(dir_path) VALUES(?1)")?;
        ins.execute([dir_path])?;
    }
    let id: i64 = {
        let mut sel = tx.prepare_cached("SELECT dir_id FROM source_dirs WHERE dir_path=?1")?;
        sel.query_row([dir_path], |row| row.get(0))?
    };
    dir_cache.insert(dir_path.to_owned(), id);
    Ok(id)
}

fn ensure_source_id_inc(
    tx: &Transaction<'_>,
    dir_cache: &mut HashMap<String, i64>,
    source_cache: &mut HashMap<(i64, String), i64>,
    provider_id: i64,
    source_path: &str,
) -> rusqlite::Result<i64> {
    let key = (provider_id, source_path.to_owned());
    if let Some(&id) = source_cache.get(&key) {
        return Ok(id);
    }
    let (dir_path, file_name) = split_source_path(source_path);
    let dir_id = ensure_dir_id_inc(tx, dir_cache, dir_path)?;
    {
        let mut ins = tx.prepare_cached(
            "INSERT OR IGNORE INTO sources(provider_id, dir_id, file_name, generation, committed_offset, snapshot_length, chunks_blob) \
             VALUES(?1, ?2, ?3, 0, 0, 0, X'01')",
        )?;
        ins.execute(params![provider_id, dir_id, file_name])?;
    }
    let id: i64 = {
        let mut sel = tx.prepare_cached(
            "SELECT source_id FROM sources WHERE provider_id=?1 AND dir_id=?2 AND file_name=?3",
        )?;
        sel.query_row(params![provider_id, dir_id, file_name], |row| row.get(0))?
    };
    source_cache.insert(key, id);
    Ok(id)
}

fn intern_bulk(cache: &mut HashMap<String, i64>, next_id: &mut i64, key: &str) -> i64 {
    if let Some(&id) = cache.get(key) {
        return id;
    }
    let id = *next_id;
    *next_id += 1;
    cache.insert(key.to_owned(), id);
    id
}

#[allow(clippy::too_many_arguments)]
fn ensure_bulk_source(
    dir_cache: &mut HashMap<String, i64>,
    next_dir_id: &mut i64,
    bulk_sources: &mut HashMap<(i64, String), BulkSourceState>,
    bulk_by_filename: &mut HashMap<(i64, String), i64>,
    next_source_id: &mut i64,
    provider_id: i64,
    source_path: &str,
) -> i64 {
    let key = (provider_id, source_path.to_owned());
    if let Some(s) = bulk_sources.get(&key) {
        return s.source_id;
    }
    let (dir_path, file_name) = split_source_path(source_path);
    let dir_id = intern_bulk(dir_cache, next_dir_id, dir_path);
    let sid = *next_source_id;
    *next_source_id += 1;
    if !dir_path.is_empty() {
        bulk_by_filename
            .entry((provider_id, file_name.to_owned()))
            .or_insert(sid);
    }
    bulk_sources.insert(
        key,
        BulkSourceState {
            source_id: sid,
            provider_id,
            dir_id,
            file_name: file_name.to_owned(),
            generation: 0,
            committed_offset: 0,
            snapshot_length: 0,
            chunks_blob: vec![0x01],
        },
    );
    sid
}

/// Only interning, deduplication and visibility state survives a batch. Neither
/// parsed documents, evidence bytes nor compressed event blocks are retained.
#[derive(Default)]
struct BulkState {
    provider_cache: HashMap<String, i64>,
    event_type_cache: HashMap<String, i64>,
    dir_cache: HashMap<String, i64>,
    bulk_sources: HashMap<(i64, String), BulkSourceState>,
    bulk_by_filename: HashMap<(i64, String), i64>,
    sessions_by_id: HashMap<[u8; 32], SessionBatchState>,
    bulk_seen_event_ids: HashSet<Vec<u8>>,
    bulk_active_identities: HashMap<(i64, u64, String), ([u8; 32], u64)>,
}

struct StagingDir(PathBuf);
impl Drop for StagingDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The database is private until seal has completed and the caller has
/// durably flushed L1. Each chunk can release its input and its transaction.
pub(crate) struct BulkGeneration {
    db: Connection,
    temporary: StagingDir,
    root: PathBuf,
    generation: u64,
    redaction: String,
    authorization: String,
    state: BulkState,
    through: u64,
    pub(crate) next_block: i64,
    sealed: bool,
}

impl BulkGeneration {
    fn new(
        root: &Path,
        previous: u64,
        redaction: &str,
        authorization: &str,
    ) -> Result<Self, String> {
        let clock = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let generation = (previous + 1).max(clock);
        let dir = root.join("generations");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join(format!(".building-{generation}-{}", std::process::id()));
        std::fs::create_dir(&path).map_err(|e| e.to_string())?;
        let temporary = StagingDir(path);
        let db = Connection::open(temporary.0.join("data.sqlite")).map_err(|e| e.to_string())?;
        create_base_schema(&db, generation, true).map_err(|e| e.to_string())?;
        Ok(Self {
            db,
            temporary,
            root: root.into(),
            generation,
            redaction: redaction.into(),
            authorization: authorization.into(),
            state: BulkState::default(),
            through: 0,
            next_block: 1,
            sealed: false,
        })
    }

    fn push_records(&mut self, rows: &[StoredRecord]) -> Result<(), String> {
        let (decoded, blocks) = decode_and_pack_records(rows, self.next_block);
        self.push(
            rows.first().map_or(self.through, |r| r.seq),
            &decoded,
            &blocks,
        )
    }

    pub(crate) fn push(
        &mut self,
        start: u64,
        decoded: &[DecodedRecord],
        blocks: &[CompressedEventBlock],
    ) -> Result<(), String> {
        if start != self.through || self.sealed {
            return Err("non-contiguous bulk projection".into());
        }
        let end = start + decoded.len() as u64;
        project_decoded_in_tx(
            &mut self.db,
            decoded,
            blocks,
            end,
            Some((&mut self.state, false)),
            self.generation,
        )
        .map_err(|e| e.to_string())?;
        self.through = end;
        self.next_block += blocks.len() as i64;
        Ok(())
    }

    pub(crate) fn seal(&mut self) -> Result<(), String> {
        project_decoded_in_tx(
            &mut self.db,
            &[],
            &[],
            self.through,
            Some((&mut self.state, true)),
            self.generation,
        )
        .map_err(|e| e.to_string())?;
        let count = self.state.bulk_seen_event_ids.len();
        let dense = count >= 4096 && count > 4 * self.state.sessions_by_id.len();
        drop(std::mem::take(&mut self.state));
        create_all_indexes(&self.db, dense).map_err(|e| e.to_string())?;
        rebuild_fts_tables(&self.db).map_err(|e| e.to_string())?;
        // Without cardinalities SQLite favors the low-selectivity active flag
        // and performs one random table lookup per event for a session join.
        if self.through >= 1024 {
            self.db
                .execute_batch("ANALYZE sessions; ANALYZE events;")
                .map_err(|e| e.to_string())?;
        }
        self.db
            .execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;")
            .map_err(|e| e.to_string())?;
        self.sealed = true;
        Ok(())
    }

    pub(crate) fn publish(self) -> Result<Sidecar, String> {
        if !self.sealed {
            return Err("cannot publish unsealed generation".into());
        }
        let Self {
            db,
            temporary,
            root,
            generation,
            through,
            redaction,
            authorization,
            ..
        } = self;
        drop(db);
        write_manifest(
            &temporary.0,
            "structured",
            generation,
            through,
            &redaction,
            &authorization,
            true,
        )?;
        sync_sqlite_file(&temporary.0.join("data.sqlite"))?;
        let dir = root.join("generations").join(generation.to_string());
        std::fs::rename(&temporary.0, &dir).map_err(|e| e.to_string())?;
        let db_path = dir.join("data.sqlite");
        let opened = Sidecar::open_fresh_at(
            &root,
            &db_path,
            generation,
            through,
            &redaction,
            &authorization,
        )?;
        mirror_generations(
            &root,
            generation,
            through,
            &db_path,
            &redaction,
            &authorization,
        )?;
        publish_pointer(&root, generation, true)?;
        #[cfg(target_os = "macos")]
        if through >= 16_384 {
            extern "C" {
                fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
            }
            // SAFETY: Darwin accepts a null zone to request relief from all zones.
            unsafe {
                malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
            }
        }
        Ok(opened)
    }
}

fn project_decoded_in_tx(
    connection: &mut Connection,
    records: &[DecodedRecord],
    blocks: &[CompressedEventBlock],
    built_through_seq: u64,
    bulk: Option<(&mut BulkState, bool)>,
    generation: u64,
) -> rusqlite::Result<()> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;

    if !blocks.is_empty() {
        let mut ins_block =
            tx.prepare_cached("INSERT INTO event_blocks(block_id, zstd_data) VALUES(?1, ?2)")?;
        for block in blocks {
            ins_block.execute(params![block.block_id, block.zstd_data.as_slice()])?;
        }
    }

    let bulk_mode = bulk.is_some();
    let mut local = BulkState::default();
    let (state, finalize) = bulk.unwrap_or((&mut local, false));
    let BulkState {
        provider_cache,
        event_type_cache,
        dir_cache,
        bulk_sources,
        bulk_by_filename,
        sessions_by_id,
        bulk_seen_event_ids,
        bulk_active_identities,
    } = state;
    let mut next_bulk_provider_id = provider_cache.len() as i64 + 1;
    let mut next_bulk_type_id = event_type_cache.len() as i64 + 1;
    let mut next_bulk_dir_id = dir_cache.len() as i64 + 1;
    let mut next_bulk_source_id = bulk_sources.len() as i64 + 1;
    let mut next_bulk_session_pk = sessions_by_id.len() as i64 + 1;
    let mut source_cache_inc: HashMap<(i64, String), i64> = HashMap::new();

    // In bulk_mode, pre-register canonical/checkpoint full source paths first so
    // relative-path `Evidence` rows (e.g. "i0-pi-00000000.jsonl") reuse the exact
    // same `source_id` with `path_mode=1` instead of doubling the `sources` table!
    if bulk_mode {
        for rec in records {
            match rec {
                DecodedRecord::CanonicalEvent {
                    provider,
                    source_path,
                    ..
                }
                | DecodedRecord::SourceCheckpoint {
                    provider,
                    source_path,
                    ..
                } => {
                    let pid = intern_bulk(provider_cache, &mut next_bulk_provider_id, provider);
                    let _ = ensure_bulk_source(
                        dir_cache,
                        &mut next_bulk_dir_id,
                        bulk_sources,
                        bulk_by_filename,
                        &mut next_bulk_source_id,
                        pid,
                        source_path,
                    );
                }
                _ => {}
            }
        }
    }

    let mut incremental_recount_pks: HashSet<i64> = HashSet::new();

    // Hoist hot SQLite prepared statements outside the per-record loop to avoid
    // repeated SQL string hashing in `prepare_cached`.
    let mut stmt_ins_evidence = tx.prepare(
        "INSERT OR IGNORE INTO evidence(seq, source_id, path_mode, source_generation, byte_start, byte_end, sha256) \
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?;
    let mut stmt_ins_event = tx.prepare(
        "INSERT OR IGNORE INTO events(\
           seq, event_id, session_pk, native_identity, source_id, source_generation, \
           provider_id, event_type_id, ts_ms, event_json, block_id, block_slot, evidence_seqs, search_text, active\
         ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?10, ?11, ?12, ?13, 1)",
    )?;
    let mut stmt_deact_seq = tx.prepare("UPDATE events SET active=0 WHERE seq=?1")?;
    let mut stmt_ev_link =
        tx.prepare("INSERT OR IGNORE INTO event_evidence(event_seq, evidence_seq) VALUES(?1, ?2)")?;

    for decoded in records {
        match decoded {
            DecodedRecord::Evidence {
                seq,
                provider,
                source_path,
                source_generation,
                byte_start,
                byte_end,
                sha256,
            } => {
                let (source_id, path_mode) = if bulk_mode {
                    let pid = intern_bulk(provider_cache, &mut next_bulk_provider_id, provider);
                    if split_source_path(source_path).0.is_empty() {
                        if let Some(&matched_sid) =
                            bulk_by_filename.get(&(pid, source_path.clone()))
                        {
                            (matched_sid, 1i64)
                        } else {
                            let sid = ensure_bulk_source(
                                dir_cache,
                                &mut next_bulk_dir_id,
                                bulk_sources,
                                bulk_by_filename,
                                &mut next_bulk_source_id,
                                pid,
                                source_path,
                            );
                            (sid, 0i64)
                        }
                    } else {
                        let sid = ensure_bulk_source(
                            dir_cache,
                            &mut next_bulk_dir_id,
                            bulk_sources,
                            bulk_by_filename,
                            &mut next_bulk_source_id,
                            pid,
                            source_path,
                        );
                        (sid, 0i64)
                    }
                } else {
                    let pid = ensure_provider_id_inc(&tx, provider_cache, provider)?;
                    let sid = ensure_source_id_inc(
                        &tx,
                        dir_cache,
                        &mut source_cache_inc,
                        pid,
                        source_path,
                    )?;
                    (sid, 0i64)
                };
                stmt_ins_evidence.execute(params![
                    seq,
                    source_id,
                    path_mode,
                    source_generation,
                    byte_start,
                    byte_end,
                    sha256
                ])?;
            }
            DecodedRecord::Memory {
                memory_id,
                content,
                scope_json,
                evidence_seqs,
                revision,
                status,
                updated_at_ms,
            } => {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO memories(memory_id, content, scope_json, evidence_seqs, revision, status, updated_at_ms) \
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7) \
                     ON CONFLICT(memory_id) DO UPDATE SET \
                       content=excluded.content, \
                       scope_json=excluded.scope_json, \
                       evidence_seqs=excluded.evidence_seqs, \
                       revision=excluded.revision, \
                       status=excluded.status, \
                       updated_at_ms=excluded.updated_at_ms \
                     WHERE excluded.revision > memories.revision",
                )?;
                stmt.execute(params![
                    memory_id,
                    content,
                    scope_json,
                    evidence_seqs,
                    revision,
                    status,
                    updated_at_ms
                ])?;
            }
            DecodedRecord::CanonicalEvent {
                seq,
                event_id_key,
                event_id,
                session_id,
                native_session_id,
                native_identity,
                provider,
                source_path,
                source_generation,
                event_type,
                ts_ms,
                project,
                title,
                block_id,
                block_slot,
                evidence_seqs_sql,
                evidence_seqs,
                search_text,
                facts,
                ..
            } => {
                // The prefix only narrows the lookup. Compare the entire ID before
                // touching visibility, including when two prefixes coincide.
                if bulk_mode {
                    if !bulk_seen_event_ids.insert(event_id_key.clone()) { continue; }
                } else if tx.prepare_cached("SELECT EXISTS(SELECT 1 FROM events WHERE substr(event_id,1,6)=substr(?1,1,6) AND event_id=?1)")?
                    .query_row([event_id], |row| row.get::<_,bool>(0))? {
                    continue;
                }
                let (provider_id, event_type_id, source_id) = if bulk_mode {
                    let pid = intern_bulk(provider_cache, &mut next_bulk_provider_id, provider);
                    let tid = intern_bulk(event_type_cache, &mut next_bulk_type_id, event_type);
                    let sid = ensure_bulk_source(
                        dir_cache,
                        &mut next_bulk_dir_id,
                        bulk_sources,
                        bulk_by_filename,
                        &mut next_bulk_source_id,
                        pid,
                        source_path,
                    );
                    (pid, tid, sid)
                } else {
                    let pid = ensure_provider_id_inc(&tx, provider_cache, provider)?;
                    let tid = ensure_event_type_id_inc(&tx, event_type_cache, event_type)?;
                    let sid = ensure_source_id_inc(
                        &tx,
                        dir_cache,
                        &mut source_cache_inc,
                        pid,
                        source_path,
                    )?;
                    (pid, tid, sid)
                };

                let session_pk = if let Some(state) = sessions_by_id.get(session_id) {
                    state.session_pk
                } else if bulk_mode {
                    let pk = next_bulk_session_pk;
                    next_bulk_session_pk += 1;
                    sessions_by_id.insert(
                        *session_id,
                        SessionBatchState {
                            session_pk: pk,
                            session_id: *session_id,
                            native_session_id: native_session_id.clone(),
                            provider_id,
                            project: project.clone(),
                            title: title.clone(),
                            model: facts.model.clone(),
                            first_seen_at: *ts_ms,
                            last_updated_at: *ts_ms,
                            event_count_delta: 0,
                            input_tokens_delta: 0,
                            output_tokens_delta: 0,
                            cached_tokens_delta: 0,
                            reasoning_tokens_delta: 0,
                            duration_ms_delta: 0,
                            needs_recount: false,
                        },
                    );
                    pk
                } else {
                    let existing_pk: Option<i64> = {
                        let mut sel = tx.prepare_cached(
                            "SELECT session_pk FROM sessions WHERE lower(hex(session_id))=lower(hex(?1))",
                        )?;
                        sel.query_row(params![session_id.as_slice()], |row| row.get(0))
                            .optional()?
                    };
                    let pk = match existing_pk {
                        Some(pk) => pk,
                        None => {
                            let mut ins = tx.prepare_cached(
                                "INSERT INTO sessions(session_id, native_session_id, provider_id, project, title, event_count, first_seen_at, last_updated_at, active) \
                                 VALUES(?1, ?2, ?3, ?4, ?5, 0, ?6, ?6, 0)",
                            )?;
                            ins.execute(params![
                                session_id.as_slice(),
                                native_session_id,
                                provider_id,
                                project,
                                title,
                                ts_ms
                            ])?;
                            tx.last_insert_rowid()
                        }
                    };
                    sessions_by_id.insert(
                        *session_id,
                        SessionBatchState {
                            session_pk: pk,
                            session_id: *session_id,
                            native_session_id: native_session_id.clone(),
                            provider_id,
                            project: project.clone(),
                            title: title.clone(),
                            model: facts.model.clone(),
                            first_seen_at: *ts_ms,
                            last_updated_at: *ts_ms,
                            event_count_delta: 0,
                            input_tokens_delta: 0,
                            output_tokens_delta: 0,
                            cached_tokens_delta: 0,
                            reasoning_tokens_delta: 0,
                            duration_ms_delta: 0,
                            needs_recount: false,
                        },
                    );
                    pk
                };

                if bulk_mode {
                    let id_key = (source_id, *source_generation, native_identity.clone());
                    if let Some((old_sid, old_seq)) = bulk_active_identities.get(&id_key).copied() {
                        stmt_deact_seq.execute([old_seq])?;
                        if let Some(old_state) = sessions_by_id.get_mut(&old_sid) {
                            old_state.event_count_delta -= 1;
                            old_state.needs_recount = true;
                        }
                    }
                    bulk_active_identities.insert(id_key, (*session_id, *seq));
                } else {
                    let mut upd = tx.prepare_cached(
                        "UPDATE events SET active=0 \
                         WHERE source_id=?1 AND source_generation=?2 AND native_identity=?3 AND active=1",
                    )?;
                    let deactivated = upd.execute(params![
                        source_id,
                        source_generation,
                        native_key(native_identity)
                    ])?;
                    if deactivated > 0 {
                        if let Some(state) = sessions_by_id.get_mut(session_id) {
                            state.needs_recount = true;
                        }
                        incremental_recount_pks.insert(session_pk);
                    }
                }

                let inserted = stmt_ins_event.execute(params![
                    seq,
                    event_id,
                    session_pk,
                    native_key(native_identity),
                    source_id,
                    source_generation,
                    provider_id,
                    event_type_id,
                    ts_ms,
                    block_id,
                    block_slot,
                    evidence_seqs_sql,
                    search_text
                ])?;

                if inserted > 0 {
                    facts.insert(&tx, *seq, *ts_ms, session_pk)?;
                    if !bulk_mode {
                        let mut fts1 = tx.prepare_cached(
                            "INSERT INTO events_fts(rowid, search_text) VALUES(?1, ?2)",
                        )?;
                        fts1.execute(params![seq, search_text])?;
                        let mut fts2 = tx.prepare_cached(
                            "INSERT INTO events_fts_trigram(rowid, search_text) VALUES(?1, ?2)",
                        )?;
                        fts2.execute(params![seq, search_text])?;
                        index_short(&tx, *seq, search_text)?;
                    }
                    // Single-evidence events already store `evidence_seqs` directly as an integer
                    // column on `events`; only multi-evidence events need `event_evidence` rows.
                    if evidence_seqs.len() > 1 {
                        for evidence_seq in evidence_seqs {
                            stmt_ev_link.execute(params![seq, evidence_seq])?;
                        }
                    }
                    if let Some(state) = sessions_by_id.get_mut(session_id) {
                        state.event_count_delta += 1;
                        let (in_tok, out_tok, cached_tok, reason_tok) = facts.usage_totals();
                        state.input_tokens_delta += in_tok;
                        state.output_tokens_delta += out_tok;
                        state.cached_tokens_delta += cached_tok;
                        state.reasoning_tokens_delta += reason_tok;
                        state.duration_ms_delta += facts.duration_ms_i64();
                        if *ts_ms < state.first_seen_at {
                            state.first_seen_at = *ts_ms;
                        }
                        if *ts_ms > state.last_updated_at {
                            state.last_updated_at = *ts_ms;
                        }
                        if state.project.is_none() && project.is_some() {
                            state.project = project.clone();
                        }
                        if state.title.is_none() && title.is_some() {
                            state.title = title.clone();
                        }
                        if facts.model.is_some() {
                            state.model = facts.model.clone();
                        }
                    }
                }
            }
            DecodedRecord::Visibility(control) => {
                if bulk_mode {
                    let pid = intern_bulk(
                        provider_cache,
                        &mut next_bulk_provider_id,
                        &control.provider,
                    );
                    let source_id = ensure_bulk_source(
                        dir_cache,
                        &mut next_bulk_dir_id,
                        bulk_sources,
                        bulk_by_filename,
                        &mut next_bulk_source_id,
                        pid,
                        &control.source_path,
                    );
                    let mut to_remove = Vec::new();
                    let mut affected_pks = HashSet::new();
                    for (key, &(sid, seq)) in bulk_active_identities.iter() {
                        if key.0 == source_id && key.1 == control.source_generation {
                            to_remove.push((key.clone(), sid, seq));
                        }
                    }
                    for (key, sid, seq) in to_remove {
                        bulk_active_identities.remove(&key);
                        stmt_deact_seq.execute([seq])?;
                        if let Some(state) = sessions_by_id.get_mut(&sid) {
                            state.event_count_delta -= 1;
                            state.needs_recount = true;
                            affected_pks.insert(state.session_pk);
                        }
                    }
                    for pk in affected_pks {
                        tx.prepare_cached("UPDATE subagents SET active=0 WHERE session_pk=?1")?
                            .execute([pk])?;
                        tx.prepare_cached("UPDATE workflows SET active=0 WHERE session_pk=?1")?
                            .execute([pk])?;
                        tx.prepare_cached(
                            "UPDATE workflow_agents SET active=0 WHERE session_pk=?1",
                        )?
                        .execute([pk])?;
                    }
                } else {
                    let pid = ensure_provider_id_inc(&tx, provider_cache, &control.provider)?;
                    let source_id = ensure_source_id_inc(
                        &tx,
                        dir_cache,
                        &mut source_cache_inc,
                        pid,
                        &control.source_path,
                    )?;
                    let affected_pks: Vec<i64> = {
                        let mut sel = tx.prepare_cached(
                            "SELECT DISTINCT session_pk FROM events \
                             WHERE source_id=?1 AND source_generation=?2 AND active=1",
                        )?;
                        let rows = sel
                            .query_map(params![source_id, control.source_generation], |row| {
                                row.get::<_, i64>(0)
                            })?
                            .collect::<rusqlite::Result<Vec<_>>>()?;
                        rows
                    };
                    for &pk in &affected_pks {
                        incremental_recount_pks.insert(pk);
                        tx.prepare_cached("UPDATE subagents SET active=0 WHERE session_pk=?1")?
                            .execute([pk])?;
                        tx.prepare_cached("UPDATE workflows SET active=0 WHERE session_pk=?1")?
                            .execute([pk])?;
                        tx.prepare_cached(
                            "UPDATE workflow_agents SET active=0 WHERE session_pk=?1",
                        )?
                        .execute([pk])?;
                    }
                    let mut upd = tx.prepare_cached(
                        "UPDATE events SET active=0 \
                         WHERE source_id=?1 AND source_generation=?2 AND active=1",
                    )?;
                    upd.execute(params![source_id, control.source_generation])?;
                }
            }
            DecodedRecord::SourceCheckpoint {
                provider,
                source_path,
                generation,
                committed_offset,
                snapshot_length,
                chunks_blob,
            } => {
                if bulk_mode {
                    let pid = intern_bulk(provider_cache, &mut next_bulk_provider_id, provider);
                    let _ = ensure_bulk_source(
                        dir_cache,
                        &mut next_bulk_dir_id,
                        bulk_sources,
                        bulk_by_filename,
                        &mut next_bulk_source_id,
                        pid,
                        source_path,
                    );
                    if let Some(state) = bulk_sources.get_mut(&(pid, source_path.clone())) {
                        state.generation = *generation;
                        state.committed_offset = *committed_offset;
                        state.snapshot_length = *snapshot_length;
                        state.chunks_blob = chunks_blob.clone();
                    }
                } else {
                    let pid = ensure_provider_id_inc(&tx, provider_cache, provider)?;
                    let (dir_path, file_name) = split_source_path(source_path);
                    let dir_id = ensure_dir_id_inc(&tx, dir_cache, dir_path)?;
                    let mut stmt = tx.prepare_cached(
                        "INSERT INTO sources(provider_id, dir_id, file_name, generation, committed_offset, snapshot_length, chunks_blob) \
                         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7) \
                         ON CONFLICT(provider_id, dir_id, file_name) DO UPDATE SET \
                           generation=excluded.generation, \
                           committed_offset=excluded.committed_offset, \
                           snapshot_length=excluded.snapshot_length, \
                           chunks_blob=excluded.chunks_blob",
                    )?;
                    stmt.execute(params![
                        pid,
                        dir_id,
                        file_name,
                        generation,
                        committed_offset,
                        snapshot_length,
                        chunks_blob.as_slice()
                    ])?;
                }
            }
            DecodedRecord::Skip => {}
        }
    }

    if finalize {
        let mut providers: Vec<(&String, &i64)> = provider_cache.iter().collect();
        providers.sort_unstable_by_key(|(_, id)| **id);
        let mut ins_prov =
            tx.prepare_cached("INSERT INTO providers(provider_id, name) VALUES(?1, ?2)")?;
        for (name, id) in providers {
            ins_prov.execute(params![id, name])?;
        }

        let mut etypes: Vec<(&String, &i64)> = event_type_cache.iter().collect();
        etypes.sort_unstable_by_key(|(_, id)| **id);
        let mut ins_et =
            tx.prepare_cached("INSERT INTO event_types(type_id, name) VALUES(?1, ?2)")?;
        for (name, id) in etypes {
            ins_et.execute(params![id, name])?;
        }

        let mut dirs: Vec<(&String, &i64)> = dir_cache.iter().collect();
        dirs.sort_unstable_by_key(|(_, id)| **id);
        let mut ins_dir =
            tx.prepare_cached("INSERT INTO source_dirs(dir_id, dir_path) VALUES(?1, ?2)")?;
        for (path, id) in dirs {
            ins_dir.execute(params![id, path])?;
        }

        let mut sources: Vec<&BulkSourceState> = bulk_sources.values().collect();
        sources.sort_unstable_by_key(|s| s.source_id);
        let mut ins_src = tx.prepare_cached(
            "INSERT INTO sources(source_id, provider_id, dir_id, file_name, generation, committed_offset, snapshot_length, chunks_blob) \
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )?;
        for s in sources {
            ins_src.execute(params![
                s.source_id,
                s.provider_id,
                s.dir_id,
                s.file_name,
                s.generation,
                s.committed_offset,
                s.snapshot_length,
                s.chunks_blob.as_slice()
            ])?;
        }

        let mut ordered: Vec<&SessionBatchState> = sessions_by_id.values().collect();
        ordered.sort_unstable_by_key(|s| s.session_pk);
        let mut ins_sess = tx.prepare_cached(
            "INSERT INTO sessions(\
               session_pk, session_id, native_session_id, provider_id, project, title, \
               event_count, first_seen_at, last_updated_at, active\
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        )?;
        let mut ins_usage = tx.prepare_cached(
            "INSERT INTO session_usage(\
               session_pk, model, input_tokens, output_tokens, cached_tokens, reasoning_tokens, duration_ms\
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;
        let mut bulk_recount_pks = Vec::new();
        for s in ordered {
            let count = s.event_count_delta.max(0);
            let active = if count > 0 { 1i64 } else { 0i64 };
            ins_sess.execute(params![
                s.session_pk,
                s.session_id.as_slice(),
                s.native_session_id,
                s.provider_id,
                s.project,
                s.title,
                count,
                s.first_seen_at,
                s.last_updated_at,
                active
            ])?;
            let has_usage = s.model.is_some()
                || s.input_tokens_delta > 0
                || s.output_tokens_delta > 0
                || s.cached_tokens_delta > 0
                || s.reasoning_tokens_delta > 0
                || s.duration_ms_delta > 0;
            if has_usage {
                let span_dur = s.last_updated_at.saturating_sub(s.first_seen_at) as i64;
                let dur = if s.duration_ms_delta > 0 {
                    s.duration_ms_delta
                } else {
                    span_dur
                };
                ins_usage.execute(params![
                    s.session_pk,
                    s.model,
                    s.input_tokens_delta.max(0),
                    s.output_tokens_delta.max(0),
                    s.cached_tokens_delta.max(0),
                    s.reasoning_tokens_delta.max(0),
                    dur.max(0)
                ])?;
            }
            if s.needs_recount && has_usage {
                bulk_recount_pks.push(s.session_pk);
            }
        }
        if !bulk_recount_pks.is_empty() {
            let mut recount_tokens = tx.prepare_cached(
                "UPDATE session_usage SET \
                   input_tokens = coalesce((SELECT sum(es.input) FROM event_stats es JOIN events e ON e.seq=es.seq WHERE e.session_pk=?1 AND e.active=1), 0), \
                   output_tokens = coalesce((SELECT sum(es.output) FROM event_stats es JOIN events e ON e.seq=es.seq WHERE e.session_pk=?1 AND e.active=1), 0), \
                   cached_tokens = coalesce((SELECT sum(es.cache_read + es.cache_write) FROM event_stats es JOIN events e ON e.seq=es.seq WHERE e.session_pk=?1 AND e.active=1), 0), \
                   reasoning_tokens = coalesce((SELECT sum(es.reasoning) FROM event_stats es JOIN events e ON e.seq=es.seq WHERE e.session_pk=?1 AND e.active=1), 0) \
                 WHERE session_pk=?1",
            )?;
            for pk in bulk_recount_pks {
                recount_tokens.execute([pk])?;
            }
        }
    } else if !bulk_mode {
        let mut upd_fast = tx.prepare_cached(
            "UPDATE sessions SET \
               event_count = max(0, event_count + ?2), \
               first_seen_at = min(first_seen_at, ?3), \
               last_updated_at = max(last_updated_at, ?4), \
               project = coalesce(?5, project), \
               title = coalesce(?6, title), \
               active = CASE WHEN max(0, event_count + ?2) > 0 THEN 1 ELSE 0 END \
             WHERE session_pk = ?1",
        )?;
        let mut upd_meta = tx.prepare_cached(
            "UPDATE sessions SET \
               first_seen_at = min(first_seen_at, ?2), \
               last_updated_at = max(last_updated_at, ?3), \
               project = coalesce(?4, project), \
               title = coalesce(?5, title) \
             WHERE session_pk = ?1",
        )?;
        let mut upsert_usage = tx.prepare_cached(
            "INSERT INTO session_usage(session_pk, model, input_tokens, output_tokens, cached_tokens, reasoning_tokens, duration_ms) \
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7) \
             ON CONFLICT(session_pk) DO UPDATE SET \
               model = coalesce(excluded.model, session_usage.model), \
               input_tokens = max(0, session_usage.input_tokens + excluded.input_tokens), \
               output_tokens = max(0, session_usage.output_tokens + excluded.output_tokens), \
               cached_tokens = max(0, session_usage.cached_tokens + excluded.cached_tokens), \
               reasoning_tokens = max(0, session_usage.reasoning_tokens + excluded.reasoning_tokens), \
               duration_ms = max(session_usage.duration_ms + excluded.duration_ms, excluded.duration_ms)",
        )?;
        for s in sessions_by_id.values() {
            if s.needs_recount || incremental_recount_pks.contains(&s.session_pk) {
                upd_meta.execute(params![
                    s.session_pk,
                    s.first_seen_at,
                    s.last_updated_at,
                    s.project,
                    s.title
                ])?;
                incremental_recount_pks.insert(s.session_pk);
            } else if s.event_count_delta != 0 || s.project.is_some() || s.title.is_some() {
                upd_fast.execute(params![
                    s.session_pk,
                    s.event_count_delta,
                    s.first_seen_at,
                    s.last_updated_at,
                    s.project,
                    s.title
                ])?;
            }
            if s.model.is_some()
                || s.input_tokens_delta != 0
                || s.output_tokens_delta != 0
                || s.cached_tokens_delta != 0
                || s.reasoning_tokens_delta != 0
                || s.duration_ms_delta != 0
            {
                upsert_usage.execute(params![
                    s.session_pk,
                    s.model,
                    s.input_tokens_delta.max(0),
                    s.output_tokens_delta.max(0),
                    s.cached_tokens_delta.max(0),
                    s.reasoning_tokens_delta.max(0),
                    s.duration_ms_delta.max(0)
                ])?;
            }
        }
        if !incremental_recount_pks.is_empty() {
            let mut recount = tx.prepare_cached(
                "UPDATE sessions SET \
                   event_count = (SELECT count(*) FROM events WHERE session_pk=?1 AND active=1), \
                   active = EXISTS(SELECT 1 FROM events WHERE session_pk=?1 AND active=1) \
                 WHERE session_pk=?1",
            )?;
            let mut recount_usage = tx.prepare_cached(
                "UPDATE session_usage SET \
                   input_tokens = coalesce((SELECT sum(es.input) FROM event_stats es JOIN events e ON e.seq=es.seq WHERE e.session_pk=?1 AND e.active=1), 0), \
                   output_tokens = coalesce((SELECT sum(es.output) FROM event_stats es JOIN events e ON e.seq=es.seq WHERE e.session_pk=?1 AND e.active=1), 0), \
                   cached_tokens = coalesce((SELECT sum(es.cache_read + es.cache_write) FROM event_stats es JOIN events e ON e.seq=es.seq WHERE e.session_pk=?1 AND e.active=1), 0), \
                   reasoning_tokens = coalesce((SELECT sum(es.reasoning) FROM event_stats es JOIN events e ON e.seq=es.seq WHERE e.session_pk=?1 AND e.active=1), 0) \
                 WHERE session_pk=?1",
            )?;
            for pk in incremental_recount_pks {
                recount.execute([pk])?;
                recount_usage.execute([pk])?;
            }
        }
    }

    drop(stmt_ins_evidence);
    drop(stmt_ins_event);
    drop(stmt_deact_seq);
    drop(stmt_ev_link);

    tx.execute(
        "UPDATE meta SET built_through_seq=?1,generation=?2 WHERE singleton=1",
        [built_through_seq, generation],
    )?;
    tx.commit()
}

// ---------------------------------------------------------------------------
// Dehydration / hydration, ID encoding, path splitting & searchable text
// ---------------------------------------------------------------------------

fn dehydrate_event_json(
    event: &mut Value,
    event_id_hex: &str,
    session_id_hex: &str,
    event_type: &str,
    ts_ms: u64,
) -> (u8, Vec<u8>) {
    let mut flags: u8 = 0;
    if let Some(obj) = event.as_object_mut() {
        if obj.get("eventId").and_then(Value::as_str) == Some(event_id_hex) {
            obj.remove("eventId");
            flags |= FLAG_DEHYDRATED_EVENT_ID;
        }
        if obj.get("sessionId").and_then(Value::as_str) == Some(session_id_hex) {
            obj.remove("sessionId");
            flags |= FLAG_DEHYDRATED_SESSION_ID;
        }
        if obj.get("type").and_then(Value::as_str) == Some(event_type) {
            obj.remove("type");
            flags |= FLAG_DEHYDRATED_TYPE;
        }
        if obj.get("timestampMs").and_then(Value::as_u64) == Some(ts_ms) {
            obj.remove("timestampMs");
            flags |= FLAG_DEHYDRATED_TS_MS;
        }
    }
    let raw = serde_json::to_vec(event).unwrap_or_else(|_| b"null".to_vec());
    (flags, raw)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn hydrate_event(
    conn: &Connection,
    cache: &mut EventBlockCache,
    inline_json: ValueRef<'_>,
    block_id: Option<i64>,
    block_slot: Option<i64>,
    event_id_hex: &str,
    session_id_hex: &str,
    event_type: &str,
    ts_ms: u64,
) -> Value {
    if let (Some(bid), Some(slot)) = (block_id, block_slot) {
        if let Some((flags, raw)) = cache.get_slot(conn, bid, slot) {
            let mut value: Value = serde_json::from_slice(raw).unwrap_or(Value::Null);
            if let Some(obj) = value.as_object_mut() {
                if (flags & FLAG_DEHYDRATED_EVENT_ID) != 0 {
                    obj.insert("eventId".into(), Value::String(event_id_hex.to_owned()));
                }
                if (flags & FLAG_DEHYDRATED_SESSION_ID) != 0 {
                    obj.insert("sessionId".into(), Value::String(session_id_hex.to_owned()));
                }
                if (flags & FLAG_DEHYDRATED_TYPE) != 0 {
                    obj.insert("type".into(), Value::String(event_type.to_owned()));
                }
                if (flags & FLAG_DEHYDRATED_TS_MS) != 0 {
                    obj.insert("timestampMs".into(), json!(ts_ms));
                }
            }
            return value;
        }
    }
    match inline_json {
        ValueRef::Text(t) | ValueRef::Blob(t) => serde_json::from_slice(t).unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

fn encode_evidence_seqs_sql(seqs: &[u64]) -> rusqlite::types::Value {
    if seqs.len() == 1 {
        if let Ok(n) = i64::try_from(seqs[0]) {
            return rusqlite::types::Value::Integer(n);
        }
    }
    rusqlite::types::Value::Text(serde_json::to_string(seqs).unwrap_or_else(|_| "[]".into()))
}

pub(crate) fn decode_evidence_seqs_ref(val: ValueRef<'_>) -> Value {
    match val {
        ValueRef::Integer(n) => json!([n as u64]),
        ValueRef::Text(t) => serde_json::from_slice(t).unwrap_or(json!([])),
        _ => json!([]),
    }
}

// Lowercase hexadecimal native keys have a lossless, disjoint BLOB encoding.
// Keep all other keys as text so "AB" and "ab" remain distinct.
fn native_key(id: &str) -> rusqlite::types::Value {
    if id.len() >= 8
        && id.len() % 2 == 0
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        if let Ok(bytes) = hex::decode(id) {
            return rusqlite::types::Value::Blob(bytes);
        }
    }
    rusqlite::types::Value::Text(id.to_owned())
}
fn id_to_sql(id: &str) -> rusqlite::types::Value {
    if id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        if let Ok(bytes) = hex::decode(id) {
            if bytes.len() == 32 {
                return rusqlite::types::Value::Blob(bytes);
            }
        }
    }
    rusqlite::types::Value::Text(id.to_owned())
}

pub(crate) fn sql_ref_to_id(val: ValueRef<'_>) -> String {
    match val {
        ValueRef::Blob(b) => hex::encode(b),
        ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned(),
        _ => String::new(),
    }
}

fn split_source_path(source_path: &str) -> (&str, &str) {
    // Prefix interning and the evidence basename lookup must agree. Keep
    // the actual separator in the directory for byte-exact reconstruction.
    split_source_path_by(source_path, std::path::is_separator)
}

fn split_source_path_by(source_path: &str, separator: fn(char) -> bool) -> (&str, &str) {
    match source_path.rfind(separator) {
        Some(idx) => (&source_path[..=idx], &source_path[idx + 1..]),
        None => ("", source_path),
    }
}

fn join_source_path(dir_path: &str, file_name: &str) -> String {
    let mut out = String::with_capacity(dir_path.len() + file_name.len());
    out.push_str(dir_path);
    out.push_str(file_name);
    out
}

fn encode_chunks_blob(chunks: &[String]) -> Vec<u8> {
    if chunks
        .iter()
        .all(|c| c.len() == 64 && c.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
    {
        let mut out = Vec::with_capacity(1 + chunks.len() * 32);
        out.push(0x01);
        for chunk in chunks {
            if let Ok(raw) = hex::decode(chunk) {
                out.extend_from_slice(&raw);
            }
        }
        return out;
    }
    let json_bytes = serde_json::to_vec(chunks).unwrap_or_else(|_| b"[]".to_vec());
    let mut out = Vec::with_capacity(1 + json_bytes.len());
    out.push(0x00);
    out.extend_from_slice(&json_bytes);
    out
}

fn decode_chunks_blob(blob: &[u8]) -> Vec<String> {
    if blob.is_empty() {
        return Vec::new();
    }
    if blob[0] == 0x01 && (blob.len() - 1) % 32 == 0 {
        return blob[1..].chunks_exact(32).map(hex::encode).collect();
    }
    if blob[0] == 0x00 {
        return serde_json::from_slice(&blob[1..]).unwrap_or_default();
    }
    serde_json::from_slice(blob).unwrap_or_default()
}

/// Collect bounded, non-opaque original strings before search normalization.
pub(crate) fn bounded_original_text(value: &Value) -> String {
    fn visit<'a>(value: &'a Value, out: &mut Vec<&'a str>, seen: &mut HashSet<&'a str>) {
        match value {
            Value::String(s) => {
                if !s.is_empty() && seen.insert(s.as_str()) {
                    out.push(s.as_str());
                }
            }
            Value::Array(a) => {
                for v in a {
                    visit(v, out, seen);
                }
            }
            Value::Object(o) => {
                let kind = o.get("type").and_then(Value::as_str);
                let redacted = matches!(kind, Some("redacted_thinking" | "image" | "base64"));
                for (k, v) in o {
                    // Omit transport identifiers and binary blocks only from the
                    // search projection. Canonical data keeps every original field.
                    if (redacted && k == "data")
                        || (k == "visibility" && o.contains_key("nativeType"))
                        || (k == "id"
                            && (matches!(kind, Some("message" | "toolCall" | "tool_use"))
                                || (o.contains_key("role") && o.contains_key("content"))))
                        || matches!(
                            k.as_str(),
                            "threadId"
                                | "parentThreadId"
                                | "turn_id"
                                | "tool_use_id"
                                | "toolCallId"
                                | "call_id"
                                | "agentId"
                        )
                    {
                        continue;
                    }
                    if !matches!(
                        k.as_str(),
                        "encrypted_content"
                            | "encryptedContent"
                            | "thoughtSignature"
                            | "thought_signature"
                            | "signature"
                            | "raw"
                            | "eventId"
                            | "sessionId"
                            | "schemaVersion"
                            | "timestamp"
                            | "type"
                            | "nativeType"
                            | "role"
                            | "parentId"
                            | "parentUuid"
                            | "uuid"
                            | "customType"
                    ) {
                        visit(v, out, seen);
                    }
                }
            }
            _ => {}
        }
    }
    let mut parts = Vec::new();
    let mut seen = HashSet::new();
    visit(value, &mut parts, &mut seen);
    let mut text = String::new();
    for (i, part) in parts.into_iter().enumerate() {
        if i > 0 {
            if text.len() >= MAX_INDEXED_TEXT_BYTES {
                break;
            }
            text.push('\n');
        }
        let remaining = MAX_INDEXED_TEXT_BYTES.saturating_sub(text.len());
        if remaining == 0 {
            break;
        }
        if part.len() <= remaining {
            text.push_str(part);
        } else {
            let mut end = remaining;
            while !part.is_char_boundary(end) {
                end -= 1;
            }
            text.push_str(&part[..end]);
            break;
        }
    }
    text
}

fn bounded_searchable_text(value: &Value) -> String {
    let text = bounded_original_text(value);
    let mut normalized = usl_query::pushdown::normalize(&text);
    // Conservatively mark boundary-length inputs too.
    if text.len() >= MAX_INDEXED_TEXT_BYTES.saturating_sub(3)
        || normalized.len() >= MAX_INDEXED_TEXT_BYTES
    {
        let mut end = normalized.len().min(MAX_INDEXED_TEXT_BYTES);
        while !normalized.is_char_boundary(end) {
            end -= 1;
        }
        normalized.truncate(end);
        normalized.push('\u{001e}');
    }
    normalized
}

#[cfg(test)]
mod projection_budget_tests {
    use super::*;

    #[test]
    fn oversized_tool_output_keeps_evidence_and_marks_the_search_boundary() {
        let value = json!({"text":"工具".repeat(50_000)});
        let projection = bounded_searchable_text(&value);
        assert!(projection.starts_with("工具"));
        assert!(projection.ends_with('\u{001e}'));
        assert!(projection.len() <= MAX_INDEXED_TEXT_BYTES + 1);
        assert_eq!(value["text"].as_str().unwrap().len(), 300_000);
        assert_eq!(bounded_searchable_text(&json!({"text":"short"})), "short");
    }
}

#[test]
fn source_directory_is_interned_for_windows_and_posix_separators() {
    let windows: fn(char) -> bool = |c| matches!(c, '/' | '\\');
    for path in [
        r"C:\fixture\pi\sample.jsonl",
        r"\\server\share\pi\sample.jsonl",
        r"C:\fixture/pi\sample.jsonl",
        "/fixture/pi/sample.jsonl",
    ] {
        let (dir, file) = split_source_path_by(path, windows);
        assert!(!dir.is_empty());
        assert_eq!(file, "sample.jsonl");
        assert_eq!(join_source_path(dir, file), path);
    }
    assert_eq!(split_source_path("sample.jsonl"), ("", "sample.jsonl"));
    let native = std::path::Path::new("pi").join("sample.jsonl");
    assert_eq!(split_source_path(native.to_str().unwrap()).1, "sample.jsonl");
}
