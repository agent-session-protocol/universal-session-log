//! Modular 18-harness native provider adapters, SQLite WAL safe readers,
//! standalone single-file detection/parsing, and zero-content-read environment probing.
//!
//! 100% clean-room MIT / Apache-2.0 implementation.

pub mod detect;
pub mod jsonl_harnesses;
pub mod sqlite_harnesses;
pub mod standalone;
pub mod writeback;

use crate::provider::{
    complete_offset, EvidenceSpan, ParsedNativeEvent, ProviderKind, SourceArtifact, SourceUnit,
    WatchTarget, MAX_LINE_BYTES,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
pub const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];

#[derive(Clone, Debug)]
pub(crate) struct JsonlLine {
    pub start: u64,
    pub end: u64,
    pub raw: Vec<u8>,
    pub value: Value,
}

pub(crate) fn is_zstd_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 4 && bytes[..4] == ZSTD_MAGIC
}

pub(crate) fn is_sqlite_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 16 && &bytes[..16] == SQLITE_MAGIC
}

pub(crate) fn is_zstd_path(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    name.ends_with(".zst") || name.ends_with(".zstd")
}

/// Decompresses single-frame or multi-frame concatenated Zstd streams.
pub(crate) fn decompress_zstd_frames(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let mut output = Vec::new();
    // Decoder consumes concatenated frames by default. Enforce one aggregate
    // budget across them and bound the decoder history window independently.
    let mut decoder =
        zstd::stream::read::Decoder::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
    decoder.window_log_max(27).map_err(|e| e.to_string())?;
    let limit = crate::provider::MAX_SOURCE_BYTES;
    decoder
        .take(limit + 1)
        .read_to_end(&mut output)
        .map_err(|e| format!("invalid zstd stream: {e}"))?;
    if output.len() as u64 > limit {
        return Err("zstd source exceeds decoded byte limit".into());
    }
    Ok(output)
}

/// Parses complete newline-terminated JSONL records, deferring incomplete trailing lines
/// and tolerating a trailing record without newline only when `allow_trailing_without_newline` is true.
pub(crate) fn parse_jsonl_lines(
    snapshot: &[u8],
    allow_trailing_without_newline: bool,
) -> Result<Vec<JsonlLine>, String> {
    let end = if allow_trailing_without_newline {
        snapshot.len()
    } else {
        complete_offset(snapshot)
    };
    let mut output = Vec::new();
    let mut start = 0usize;
    while start < end {
        let finish = match snapshot[start..end].iter().position(|b| *b == b'\n') {
            Some(rel) => start + rel + 1,
            None => end,
        };
        if finish - start > MAX_LINE_BYTES {
            return Err(format!(
                "JSONL line at byte {start} exceeds {MAX_LINE_BYTES} bytes"
            ));
        }
        let raw = snapshot[start..finish].to_vec();
        if raw.iter().any(|b| !b.is_ascii_whitespace()) {
            let trimmed = raw
                .strip_suffix(b"\n")
                .unwrap_or(&raw)
                .strip_suffix(b"\r")
                .unwrap_or_else(|| raw.strip_suffix(b"\n").unwrap_or(&raw));
            let value = serde_json::from_slice(trimmed)
                .map_err(|e| format!("malformed JSONL at byte {start}: {e}"))?;
            output.push(JsonlLine {
                start: start as u64,
                end: finish as u64,
                raw,
                value,
            });
        }
        start = finish;
    }
    Ok(output)
}

pub(crate) fn evidence_span(
    logical_path: &str,
    byte_start: u64,
    byte_end: u64,
    raw: &[u8],
) -> EvidenceSpan {
    EvidenceSpan {
        logical_path: logical_path.into(),
        byte_start,
        byte_end,
        sha256: hex::encode(Sha256::digest(raw)),
    }
}

pub(crate) fn string_at(value: &Value, path: &[&str]) -> Option<String> {
    let mut current = value;
    for part in path {
        current = current.get(*part)?;
    }
    current.as_str().map(str::to_owned)
}

pub(crate) fn parse_timestamp_ms(value: &str) -> Option<u64> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(number) = trimmed.parse::<u64>() {
        // Heuristic: seconds vs milliseconds
        return Some(if number > 0 && number < 10_000_000_000 {
            number * 1000
        } else {
            number
        });
    }
    if let Ok(float_val) = trimmed.parse::<f64>() {
        if float_val.is_finite() && float_val >= 0.0 {
            let v = float_val as u64;
            return Some(if v > 0 && v < 10_000_000_000 {
                (float_val * 1000.0) as u64
            } else {
                v
            });
        }
    }
    chrono::DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
}

pub(crate) fn timestamp_from_value(value: &Value) -> u64 {
    for key in [
        "timestamp",
        "timestampMs",
        "timestamp_ms",
        "createdAt",
        "created_at",
        "updatedAt",
        "updated_at",
        "time",
        "ts",
    ] {
        if let Some(field) = value.get(key) {
            if let Some(ts) = parse_timestamp_json(field) {
                return ts;
            }
        }
    }
    if let Some(time_obj) = value.get("time").and_then(Value::as_object) {
        for key in ["created", "updated", "start"] {
            if let Some(field) = time_obj.get(key) {
                if let Some(ts) = parse_timestamp_json(field) {
                    return ts;
                }
            }
        }
    }
    0
}

pub(crate) fn parse_timestamp_json(field: &Value) -> Option<u64> {
    if let Some(num) = field.as_u64() {
        return Some(if num > 0 && num < 10_000_000_000 {
            num * 1000
        } else {
            num
        });
    }
    if let Some(num) = field.as_i64() {
        if num >= 0 {
            let u = num as u64;
            return Some(if u > 0 && u < 10_000_000_000 {
                u * 1000
            } else {
                u
            });
        }
    }
    if let Some(f) = field.as_f64() {
        if f.is_finite() && f >= 0.0 {
            let u = f as u64;
            return Some(if u > 0 && u < 10_000_000_000 {
                (f * 1000.0) as u64
            } else {
                u
            });
        }
    }
    field.as_str().and_then(parse_timestamp_ms)
}

pub(crate) fn modified_ms(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
        .map(|v| v.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn make_single_file_unit(
    kind: ProviderKind,
    path: PathBuf,
    role: &str,
    include_wal_watch: bool,
) -> Result<SourceUnit, String> {
    let metadata = fs::metadata(&path).map_err(|e| e.to_string())?;
    let mtime = modified_ms(&metadata);
    let size = metadata.len();
    let path_text = path.to_string_lossy().into_owned();
    let logical_path = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("source.native")
        .to_owned();
    let artifact = SourceArtifact {
        logical_path,
        path: path.clone(),
        role: role.into(),
        size,
        modified_ms: mtime,
    };
    let mut watch_targets = vec![WatchTarget::ExactFile { path: path.clone() }];
    if include_wal_watch {
        watch_targets.push(WatchTarget::ExactFile {
            path: wal_sidecar_path(&path, "-wal"),
        });
    }
    Ok(SourceUnit {
        provider: kind.name(),
        id: path_text.clone(),
        path: path_text,
        size,
        modified_ms: mtime,
        artifacts: vec![artifact],
        watch_targets,
    })
}

pub(crate) fn wal_sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

/// Computes the active node set for a tree-structured session (`id` -> `parentId`).
/// Returns `(has_tree_structure, active_ids)`.
///
/// Nodes reachable by walking `parentId` backwards from `active_leaf` (or the last
/// node with an `id` in file order when `active_leaf` is `None`) are active;
/// all other nodes with an `id` are on forked/rewound branches and should be
/// tagged `visibility: "inactive"` without dropping any data.
pub(crate) fn compute_active_tree_ids(
    nodes: &[(String, Option<String>)],
    explicit_leaf: Option<&str>,
) -> (bool, HashSet<String>) {
    let mut parent_map: HashMap<&str, Option<&str>> = HashMap::new();
    let mut children_count: HashMap<&str, usize> = HashMap::new();
    let mut last_id: Option<&str> = None;

    for (id, parent) in nodes {
        parent_map.insert(id.as_str(), parent.as_deref());
        if let Some(p) = parent.as_deref() {
            *children_count.entry(p).or_insert(0) += 1;
        }
        last_id = Some(id.as_str());
    }

    // Check whether there is any actual parent-child link or branching.
    let has_parent_links = nodes.iter().any(|(_, p)| p.is_some());
    if !has_parent_links && explicit_leaf.is_none() {
        return (false, nodes.iter().map(|(id, _)| id.clone()).collect());
    }

    let leaf = explicit_leaf
        .filter(|id| parent_map.contains_key(*id))
        .or(last_id);

    let mut active = HashSet::new();
    let mut cursor = leaf;
    let mut guard = 0usize;
    while let Some(id) = cursor {
        if !active.insert(id.to_owned()) {
            break; // cycle protection
        }
        guard += 1;
        if guard > nodes.len() + 1 {
            break;
        }
        cursor = parent_map.get(id).copied().flatten();
    }
    (true, active)
}

/// Normalizes a generic message/event JSON object into a canonical ASP event type.
pub(crate) fn classify_generic_event_type(entry: &Value) -> &'static str {
    let kind = string_at(entry, &["type"])
        .or_else(|| string_at(entry, &["kind"]))
        .or_else(|| string_at(entry, &["event"]))
        .unwrap_or_default()
        .to_ascii_lowercase();
    let role = string_at(entry, &["role"])
        .or_else(|| string_at(entry, &["message", "role"]))
        .unwrap_or_default()
        .to_ascii_lowercase();

    if kind == "session" || kind == "session_meta" || kind == "session.started" {
        return "session.started";
    }
    if kind.contains("summary") || kind.contains("compact") {
        return "session.summary";
    }
    if kind.contains("title") {
        return "session.title.updated";
    }
    if kind.contains("tool")
        && (kind.contains("result") || kind.contains("output") || kind.contains("complete"))
    {
        return "tool.completed";
    }
    if kind.contains("tool")
        && (kind.contains("call") || kind.contains("use") || kind.contains("start"))
    {
        return "tool.called";
    }
    if kind.contains("reason") || kind.contains("think") {
        return "reasoning.created";
    }
    if kind.contains("model") {
        return "model.changed";
    }
    if kind.contains("turn") && kind.contains("start") {
        return "turn.started";
    }
    if kind.contains("turn") && (kind.contains("end") || kind.contains("complete")) {
        return "turn.completed";
    }
    if kind.contains("abort") {
        return "turn.aborted";
    }
    if role == "tool" || role == "toolresult" || role == "tool_result" {
        return "tool.completed";
    }
    if kind == "message"
        || kind == "user"
        || kind == "assistant"
        || kind.contains("message")
        || matches!(role.as_str(), "user" | "assistant" | "system")
    {
        return "message.created";
    }
    "native.event"
}

/// Helper to build a normalized message/event `ParsedNativeEvent` from SQLite or structured JSON rows.
#[allow(clippy::too_many_arguments)]
pub(crate) fn make_structured_event(
    logical_path: &str,
    native_session_id: String,
    native_identity: String,
    event_type: &str,
    timestamp_ms: u64,
    visibility: Option<&str>,
    project: Option<&str>,
    title: Option<&str>,
    mut payload: Value,
) -> ParsedNativeEvent {
    if let Some(obj) = payload.as_object_mut() {
        obj.entry("schemaVersion".to_string())
            .or_insert_with(|| json!("1.0"));
        obj.insert("type".to_string(), json!(event_type));
        obj.insert("timestampMs".to_string(), json!(timestamp_ms));
        if let Some(vis) = visibility {
            obj.insert("visibility".to_string(), json!(vis));
        }
        if let Some(proj) = project {
            if !proj.is_empty() {
                obj.entry("project".to_string())
                    .or_insert_with(|| json!(proj));
            }
        }
        if let Some(t) = title {
            if !t.is_empty() {
                obj.entry("title".to_string()).or_insert_with(|| json!(t));
            }
        }
    }
    let raw = serde_json::to_vec(&payload).unwrap_or_default();
    let len = raw.len() as u64;
    let span = evidence_span(logical_path, 0, len, &raw);
    ParsedNativeEvent {
        native_session_id,
        native_identity,
        event_type: event_type.into(),
        timestamp_ms,
        byte_start: 0,
        byte_end: len,
        raw,
        evidence_spans: vec![span],
        entity_revision: 1,
        event: payload,
    }
}

/// Canonicalizes a path if possible, falling back to the raw path.
pub(crate) fn normalize_path(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Deduplicates `ds-bot` roots against `deepseek` roots so overlapping directories
/// are never double-ingested under both providers.
pub fn deduplicate_ds_bot_roots(
    ds_bot_roots: &[PathBuf],
    deepseek_roots: &[PathBuf],
) -> Vec<PathBuf> {
    let deepseek_norm: Vec<PathBuf> = deepseek_roots.iter().map(|p| normalize_path(p)).collect();
    let mut seen = HashSet::new();
    let mut output = Vec::new();
    for root in ds_bot_roots {
        let norm = normalize_path(root);
        let overlaps_deepseek = deepseek_norm
            .iter()
            .any(|ds| norm == *ds || norm.starts_with(ds) || ds.starts_with(&norm));
        if overlaps_deepseek {
            continue;
        }
        if seen.insert(norm) {
            output.push(root.clone());
        }
    }
    output
}

/// Resolves default root directories for all 18 harnesses under `home`.
pub fn default_roots_for_home(kind: ProviderKind, home: &Path) -> Vec<PathBuf> {
    match kind {
        ProviderKind::Claude => vec![
            home.join(".claude/projects"),
            home.join(".config/claude/projects"),
        ],
        ProviderKind::Codex => vec![
            home.join(".codex/sessions"),
            home.join(".codex/archived_sessions"),
        ],
        ProviderKind::Pi => vec![home.join(".pi/agent/sessions")],
        ProviderKind::Kimi => vec![
            home.join(".kimi-code/sessions"),
            home.join(".kimi/sessions"),
        ],
        ProviderKind::Deepseek => vec![home.join(".dsh/sessions"), home.join(".deepseek/sessions")],
        ProviderKind::Dimagent => vec![home.join(".dimcode/v2"), home.join(".dimcode")],
        ProviderKind::Opencode => vec![
            home.join(".local/share/opencode"),
            home.join("Library/Application Support/opencode"),
        ],
        ProviderKind::Copilot => vec![
            home.join("Library/Application Support/Code/User/workspaceStorage"),
            home.join(".config/Code/User/workspaceStorage"),
            home.join(".copilot"),
            home.join(".config/github-copilot"),
        ],
        ProviderKind::Devin => vec![
            home.join(".devin"),
            home.join(".local/share/devin"),
            home.join("Library/Application Support/devin"),
        ],
        ProviderKind::Hermes => vec![home.join(".hermes"), home.join(".local/share/hermes")],
        ProviderKind::Kiro => vec![
            home.join(".kiro/sessions"),
            home.join(".local/share/kiro-cli"),
            home.join("Library/Application Support/kiro-cli"),
            home.join("Library/Application Support/Kiro"),
        ],
        ProviderKind::Zcode => vec![home.join(".zcode"), home.join(".local/share/zcode")],
        ProviderKind::Minimax => vec![
            home.join(".minimax/sessions"),
            home.join(".minimax-code/sessions"),
        ],
        ProviderKind::Antigravity => vec![
            home.join(".gemini/antigravity/brain"),
            home.join("Library/Application Support/orca/agy-sessions"),
        ],
        ProviderKind::AntigravityCli => vec![
            home.join(".antigravity/sessions"),
            home.join(".config/antigravity-cli/sessions"),
            home.join(".gemini/antigravity-cli/sessions"),
        ],
        ProviderKind::CodexhostAntigravity => vec![
            home.join(".codexhost-antigravity/sessions"),
            home.join(".codexhost/antigravity/sessions"),
        ],
        ProviderKind::Omp => vec![home.join(".omp/agent/sessions"), home.join(".omp/sessions")],
        ProviderKind::DsBot => vec![
            home.join(".ds-bot/sessions"),
            home.join(".dsh-bot/sessions"),
        ],
    }
}

/// Builds a disabled-by-default provider config map for all 18 harnesses.
pub fn default_all_provider_configs(
    home: &Path,
) -> BTreeMap<String, crate::daemon::ProviderConfig> {
    let mut map = BTreeMap::new();
    for kind in ProviderKind::ALL_HARNESSES {
        map.insert(
            kind.name().to_owned(),
            crate::daemon::ProviderConfig {
                enabled: false,
                roots: default_roots_for_home(kind, home),
            },
        );
    }
    map
}
