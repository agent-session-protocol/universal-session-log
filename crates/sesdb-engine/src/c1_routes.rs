//! Wave 1 Track C1 HTTP router & service handlers for:
//! - Zero-content-read local 18-harness probing (`GET /v1/providers/detect`)
//! - 18-harness catalog & metadata-only discovery (`GET /v1/providers/all`, `GET /v1/providers/discover-all`)
//! - Batch opt-in provider enablement (`POST /v1/providers/enable-batch`)
//! - Standalone single-file auto-detect & offline import (`POST /v1/import/file`)
//!
//! The daemon binds these service functions through its authenticated single-writer router.

use crate::canonical_session_id;
use crate::daemon::{Config, ProviderConfig, Writer};
use crate::model::{
    CanonicalEventBody, NativeEvidence, SourceCheckpoint, KIND_CANONICAL_EVENT, KIND_EVIDENCE,
    KIND_SOURCE_CHECKPOINT,
};
use crate::provider::{
    adapter, canonical_id, deduplicate_ds_bot_roots, default_all_provider_configs,
    default_roots_for_home, detect_providers, detect_providers_for_home, event_digest,
    parse_standalone, session_id, DetectProvidersReport, ParsedNativeEvent, ProviderKind,
};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use usl_core::{Record, SessionId};

#[derive(Clone)]
pub struct C1State {
    pub writer: Arc<Mutex<Writer>>,
    pub home_override: Option<PathBuf>,
}

impl C1State {
    pub fn new(writer: Arc<Mutex<Writer>>) -> Self {
        Self {
            writer,
            home_override: None,
        }
    }

    pub fn with_home(writer: Arc<Mutex<Writer>>, home: PathBuf) -> Self {
        Self {
            writer,
            home_override: Some(home),
        }
    }
}

/// Builds an Axum router exposing all C1 routes.
/// Wave 2 integration: `.merge(crate::c1_routes::router(state.writer.clone()))`
pub fn router(writer: Arc<Mutex<Writer>>) -> Router {
    router_with_state(C1State::new(writer))
}

/// Builds an Axum router with explicit `C1State` (supports custom HOME for isolated testing).
pub fn router_with_state(state: C1State) -> Router {
    Router::new()
        .route("/v1/providers/detect", get(http_detect_providers))
        .route("/v1/providers/all", get(http_list_all_providers))
        .route(
            "/v1/providers/discover-all",
            get(http_discover_all).post(http_discover_all),
        )
        .route("/v1/providers/enable-batch", post(http_enable_batch))
        .route("/v1/import/file", post(http_import_file))
        .with_state(state)
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectQuery {
    pub home: Option<PathBuf>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverAllQuery {
    pub provider: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnableBatchRequest {
    /// One of `"detected"`, `"all"`, or `"explicit"`.
    pub mode: String,
    #[serde(default)]
    pub providers: Vec<String>,
    #[serde(default)]
    pub roots: BTreeMap<String, Vec<PathBuf>>,
    #[serde(default)]
    pub home: Option<PathBuf>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnableBatchResponse {
    pub ok: bool,
    pub mode: String,
    pub enabled: Vec<String>,
    pub skipped: Vec<String>,
    pub total_enabled: usize,
    pub total_harnesses: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFileRequest {
    pub path: PathBuf,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFileResponse {
    pub ok: bool,
    pub dry_run: bool,
    pub provider: String,
    pub format: String,
    pub reason: String,
    pub source_path: String,
    pub session_ids: Vec<String>,
    pub total_parsed: usize,
    pub imported_events: usize,
    pub skipped_duplicates: usize,
    pub as_of_seq: u64,
}

/// Ensures all 18 harnesses exist in `config.providers` (new entries default to `enabled: false`).
pub fn ensure_all_provider_configs(config: &mut Config, home: &Path) {
    let defaults = default_all_provider_configs(home);
    for (name, default_cfg) in defaults {
        config.providers.entry(name).or_insert(default_cfg);
    }
}

/// Runs zero-content-read provider detection (optionally scoped to a custom home directory).
pub fn detect_providers_payload(home: Option<&Path>) -> DetectProvidersReport {
    match home {
        Some(dir) => detect_providers_for_home(dir),
        None => detect_providers(),
    }
}

/// Lists all 18 harnesses with their current config state, storage kind, and adapter health.
pub fn list_all_providers(writer: &Writer, home: &Path) -> Value {
    list_config(&writer.config, home)
}
pub fn list_config(config: &Config, home: &Path) -> Value {
    let mut items = Vec::with_capacity(ProviderKind::ALL_HARNESSES.len());
    for kind in ProviderKind::ALL_HARNESSES {
        let cfg = config.providers.get(kind.name());
        let prov = adapter(kind);
        let health = prov.health();
        items.push(json!({
            "provider": kind.name(),
            "enabled": cfg.map(|c| c.enabled).unwrap_or(false),
            "roots": cfg.map(|c| c.roots.clone()).unwrap_or_else(|| default_roots_for_home(kind, home)),
            "storageKind": kind.storage_kind(),
            "health": health,
        }));
    }
    json!({
        "providers": items,
        "totalHarnesses": ProviderKind::ALL_HARNESSES.len(),
    })
}

/// Metadata-only discovery across all 18 harnesses (or a single selected harness).
/// Automatically deduplicates `ds-bot` roots against `deepseek` roots.
pub fn discover_all_harnesses(
    writer: &Writer,
    home: &Path,
    selected: Option<ProviderKind>,
) -> Result<Value, String> {
    discover_config(&writer.config, home, selected)
}
pub fn discover_config(
    config: &Config,
    home: &Path,
    selected: Option<ProviderKind>,
) -> Result<Value, String> {
    let deepseek_roots = config
        .providers
        .get(ProviderKind::Deepseek.name())
        .map(|c| c.roots.clone())
        .unwrap_or_else(|| default_roots_for_home(ProviderKind::Deepseek, home));

    let mut sources = Vec::new();
    let mut health = serde_json::Map::new();
    for kind in ProviderKind::ALL_HARNESSES {
        if selected.is_some() && selected != Some(kind) {
            continue;
        }
        let mut roots = config
            .providers
            .get(kind.name())
            .map(|c| c.roots.clone())
            .unwrap_or_else(|| default_roots_for_home(kind, home));
        if kind == ProviderKind::DsBot {
            roots = deduplicate_ds_bot_roots(&roots, &deepseek_roots);
        }
        let prov = adapter(kind);
        health.insert(
            kind.name().into(),
            serde_json::to_value(prov.health()).map_err(|e| e.to_string())?,
        );
        sources.extend(prov.discover(&roots)?);
    }
    Ok(json!({
        "sources": sources,
        "health": health,
        "totalHarnesses": ProviderKind::ALL_HARNESSES.len(),
        "contentRead": false,
    }))
}

/// Batch opt-in provider enablement (`detected` | `all` | `explicit`).
pub fn enable_providers_batch(
    writer: &mut Writer,
    req: EnableBatchRequest,
    default_home: &Path,
) -> Result<EnableBatchResponse, String> {
    let (config, r) = plan_config(writer.config.clone(), req, default_home)?;
    writer.replace_config(config)?;
    Ok(r)
}
pub fn plan_config(
    mut config: Config,
    req: EnableBatchRequest,
    default_home: &Path,
) -> Result<(Config, EnableBatchResponse), String> {
    let explicit_home = req.home.as_deref();
    let home = explicit_home.unwrap_or(default_home);
    ensure_all_provider_configs(&mut config, home);
    if explicit_home.is_some() {
        for k in ProviderKind::ALL_HARNESSES {
            if let Some(c) = config.providers.get_mut(k.name()) {
                if !c.enabled {
                    c.roots = default_roots_for_home(k, home);
                }
            }
        }
    }
    let mut targets: Vec<ProviderKind> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();

    match req.mode.as_str() {
        "detected" => {
            let report = detect_providers_for_home(home);
            for info in report.providers {
                if let Some(kind) = ProviderKind::parse(info.provider) {
                    if info.detected {
                        targets.push(kind);
                    } else {
                        skipped.push(info.provider.to_owned());
                    }
                }
            }
        }
        "all" => {
            targets.extend(ProviderKind::ALL_HARNESSES);
        }
        "explicit" => {
            if req.providers.is_empty() {
                return Err("mode 'explicit' requires at least one provider name".into());
            }
            for raw in &req.providers {
                let kind =
                    ProviderKind::parse(raw).ok_or_else(|| format!("unknown provider: {raw}"))?;
                if !targets.contains(&kind) {
                    targets.push(kind);
                }
            }
        }
        other => {
            return Err(format!(
                "invalid enable-batch mode '{other}'; expected 'detected', 'all', or 'explicit'"
            ));
        }
    }

    let mut enabled = Vec::new();
    for kind in targets {
        let entry = config
            .providers
            .entry(kind.name().to_owned())
            .or_insert_with(|| ProviderConfig {
                enabled: false,
                roots: default_roots_for_home(kind, home),
            });
        if explicit_home.is_some() {
            entry.roots = default_roots_for_home(kind, home);
        }
        entry.enabled = true;
        if let Some(custom_roots) = req.roots.get(kind.name()) {
            if !custom_roots.is_empty() {
                entry.roots = custom_roots.clone();
            }
        }
        enabled.push(kind.name().to_owned());
    }

    let total_enabled = config.providers.values().filter(|cfg| cfg.enabled).count();

    Ok((
        config,
        EnableBatchResponse {
            ok: true,
            mode: req.mode,
            enabled,
            skipped,
            total_enabled,
            total_harnesses: ProviderKind::ALL_HARNESSES.len(),
        },
    ))
}

/// Imports a standalone detached session file into USL + Sidecar (or dry-run previews it).
pub fn import_standalone_file(
    writer: &mut Writer,
    req: ImportFileRequest,
) -> Result<ImportFileResponse, String> {
    import_file_with_session(writer, req, None)
}
pub(crate) fn import_file_with_session(
    writer: &mut Writer,
    req: ImportFileRequest,
    session: Option<String>,
) -> Result<ImportFileResponse, String> {
    let explicit = match req.provider.as_deref() {
        Some(name) if !name.trim().is_empty() => {
            Some(ProviderKind::parse(name).ok_or_else(|| format!("unknown provider: {name}"))?)
        }
        _ => None,
    };

    let mut parsed = parse_standalone(&req.path, explicit)?;
    if let Some(id) = session {
        for event in &mut parsed.events {
            event.native_session_id = id.clone();
        }
    }
    let source_path = req.path.to_string_lossy().into_owned();
    let total_parsed = parsed.events.len();
    let mut session_ids_set = BTreeSet::new();
    for ev in &parsed.events {
        session_ids_set.insert(session_id(parsed.provider, &ev.native_session_id));
    }

    if req.dry_run {
        return Ok(ImportFileResponse {
            ok: true,
            dry_run: true,
            provider: parsed.provider.name().to_owned(),
            format: parsed.format.to_owned(),
            reason: parsed.reason,
            source_path,
            session_ids: session_ids_set.into_iter().collect(),
            total_parsed,
            imported_events: 0,
            skipped_duplicates: 0,
            as_of_seq: writer.store.next_seq(),
        });
    }

    let (imported_events, skipped_duplicates) = commit_parsed_events(
        writer,
        parsed.provider,
        &source_path,
        &parsed.events,
        parsed.length,
        parsed.chunks,
    )?;

    Ok(ImportFileResponse {
        ok: true,
        dry_run: false,
        provider: parsed.provider.name().to_owned(),
        format: parsed.format.to_owned(),
        reason: parsed.reason,
        source_path,
        session_ids: session_ids_set.into_iter().collect(),
        total_parsed,
        imported_events,
        skipped_duplicates,
        as_of_seq: writer.store.next_seq(),
    })
}

/// Reconciles enabled providers across all 18 harnesses (supports Wave 2 integration & testing).
pub fn reconcile_all_harnesses(
    writer: &mut Writer,
    home: &Path,
    selected: Option<ProviderKind>,
) -> Result<Value, String> {
    let _ = home;
    writer.reconcile(selected)
}

fn commit_parsed_events(
    writer: &mut Writer,
    provider: ProviderKind,
    source_path: &str,
    events: &[ParsedNativeEvent],
    length: u64,
    chunks: Vec<String>,
) -> Result<(usize, usize), String> {
    let generation = writer
        .sidecar
        .source(provider.name(), source_path)?
        .map(|(gen, _, _, _)| gen)
        .unwrap_or(1);

    let mut records = Vec::new();
    let mut imported = 0usize;
    let mut skipped = 0usize;

    let mut seen = BTreeSet::new();
    for native in events {
        let id = canonical_id(provider, native, generation);
        if writer.imported(&id) || !seen.insert(id.clone()) {
            skipped += 1;
            continue;
        }
        let sid = session_id(provider, &native.native_session_id);
        let sid_bytes = parse_hex_session_id(&sid)?;
        let evidence_seq = writer.store.next_seq() + records.len() as u64;
        let raw_digest = event_digest(native);
        let evidence_path = native
            .evidence_spans
            .first()
            .map(|span| span.logical_path.clone())
            .unwrap_or_else(|| source_path.to_owned());

        let evidence = NativeEvidence {
            version: 1,
            provider: provider.name().into(),
            source_path: evidence_path,
            source_generation: generation,
            byte_start: native.byte_start,
            byte_end: native.byte_end,
            sha256: raw_digest.clone(),
            raw: native.raw.clone(),
        };
        records.push(Record::new(
            sid_bytes,
            KIND_EVIDENCE,
            native.timestamp_ms,
            serde_json::to_vec(&evidence).map_err(|e| e.to_string())?,
        ));

        let timestamp = chrono::DateTime::from_timestamp_millis(native.timestamp_ms as i64)
            .map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".into());
        let pointer = json!({
            "sessionId": sid,
            "eventId": id,
            "sourcePath": source_path,
            "sourceDigest": raw_digest,
            "byteStart": native.byte_start,
            "byteEnd": native.byte_end,
            "spans": native.evidence_spans,
            "parserVersion": format!("{}@2", provider.name()),
        });
        let mut canonical_event = json!({
            "schemaVersion": "1.0",
            "eventId": id,
            "sessionId": sid,
            "type": native.event_type,
            "timestamp": timestamp,
            "timestampMs": native.timestamp_ms,
            "payload": native.event,
        });
        for key in ["project", "title"] {
            if let Some(value) = canonical_event["payload"].get(key).cloned() {
                canonical_event[key] = value;
            }
        }
        let body = CanonicalEventBody {
            version: 1,
            provider: provider.name().into(),
            native_session_id: native.native_session_id.clone(),
            source_path: source_path.to_owned(),
            source_generation: generation,
            event_id: id,
            native_identity: native.native_identity.clone(),
            entity_revision: native.entity_revision,
            event: canonical_event,
            evidence: Some(pointer),
            evidence_seqs: vec![evidence_seq],
        };
        records.push(Record::new(
            sid_bytes,
            KIND_CANONICAL_EVENT,
            native.timestamp_ms,
            serde_json::to_vec(&body).map_err(|e| e.to_string())?,
        ));
        imported += 1;
    }

    if imported > 0 {
        let checkpoint = SourceCheckpoint {
            tracking: Some("detached".into()),
            version: 1,
            provider: provider.name().into(),
            source_path: source_path.to_owned(),
            generation,
            committed_offset: length,
            snapshot_length: length,
            chunks,
        };
        records.push(Record::new(
            parse_hex_session_id(&canonical_session_id(provider.name(), source_path))?,
            KIND_SOURCE_CHECKPOINT,
            now_ms(),
            serde_json::to_vec(&checkpoint).map_err(|e| e.to_string())?,
        ));
        writer.append_project(records)?;
    }

    Ok((imported, skipped))
}

fn parse_hex_session_id(hex_id: &str) -> Result<SessionId, String> {
    let bytes = hex::decode(hex_id).map_err(|e| format!("invalid session id hex: {e}"))?;
    let array: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "session id must be 32 bytes".to_owned())?;
    Ok(SessionId(array))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn effective_home(state: &C1State) -> PathBuf {
    state.home_override.clone().unwrap_or_else(|| {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
    })
}

fn api_error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({
            "code": code,
            "message": message,
            "details": {},
            "retryable": false,
        })),
    )
        .into_response()
}

// ============================================================================
// Axum HTTP handlers
// ============================================================================

async fn http_detect_providers(
    State(state): State<C1State>,
    Query(query): Query<DetectQuery>,
) -> Response {
    let target_home = query.home.or_else(|| state.home_override.clone());
    let report = tokio::task::block_in_place(|| detect_providers_payload(target_home.as_deref()));
    Json(report).into_response()
}

async fn http_list_all_providers(State(state): State<C1State>) -> Response {
    let home = effective_home(&state);
    tokio::task::block_in_place(|| match state.writer.lock() {
        Ok(writer) => Json(list_all_providers(&writer, &home)).into_response(),
        Err(_) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "storage_error",
            "writer lock poisoned",
        ),
    })
}

async fn http_discover_all(
    State(state): State<C1State>,
    Query(query): Query<DiscoverAllQuery>,
) -> Response {
    let selected = match query.provider.as_deref() {
        Some(raw) => match ProviderKind::parse(raw) {
            Some(kind) => Some(kind),
            None => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_parameter",
                    &format!("unknown provider: {raw}"),
                )
            }
        },
        None => None,
    };
    let home = effective_home(&state);
    tokio::task::block_in_place(|| match state.writer.lock() {
        Ok(writer) => match discover_all_harnesses(&writer, &home, selected) {
            Ok(payload) => Json(payload).into_response(),
            Err(err) => api_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error", &err),
        },
        Err(_) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "storage_error",
            "writer lock poisoned",
        ),
    })
}

async fn http_enable_batch(
    State(state): State<C1State>,
    Json(req): Json<EnableBatchRequest>,
) -> Response {
    let home = effective_home(&state);
    tokio::task::block_in_place(|| match state.writer.lock() {
        Ok(mut writer) => match enable_providers_batch(&mut writer, req, &home) {
            Ok(resp) => Json(resp).into_response(),
            Err(err) => api_error(StatusCode::BAD_REQUEST, "invalid_parameter", &err),
        },
        Err(_) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "storage_error",
            "writer lock poisoned",
        ),
    })
}

async fn http_import_file(
    State(state): State<C1State>,
    Json(req): Json<ImportFileRequest>,
) -> Response {
    tokio::task::block_in_place(|| match state.writer.lock() {
        Ok(mut writer) => match import_standalone_file(&mut writer, req) {
            Ok(resp) => Json(resp).into_response(),
            Err(err) => api_error(StatusCode::BAD_REQUEST, "import_failed", &err),
        },
        Err(_) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "storage_error",
            "writer lock poisoned",
        ),
    })
}
