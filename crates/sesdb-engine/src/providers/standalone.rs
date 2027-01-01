//! Standalone single-file auto-identification and offline parsing
//! (`discover_standalone` / `parse_standalone`).
//!
//! Recognizes any detached `.jsonl`, `.jsonl.zst`, `.jsonl.zstd`, `.json`,
//! or `.sqlite`/`.sqlite3`/`.db` session file outside default installation paths
//! by inspecting magic bytes, SQLite table schemas, or first-line JSON structure.

use crate::provider::{adapter, snapshot, ParsedNativeEvent, ProviderKind, SourceUnit};
use crate::providers::sqlite_harnesses::{
    snapshot_sqlite_readonly, sqlite_table_names, SnapshotSqlite,
};
use crate::providers::{
    decompress_zstd_frames, is_sqlite_bytes, is_zstd_bytes, is_zstd_path, make_single_file_unit,
    parse_jsonl_lines, string_at,
};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StandaloneDiscovery {
    pub provider: ProviderKind,
    pub format: &'static str,
    pub reason: String,
    pub unit: SourceUnit,
}

#[derive(Clone, Debug)]
pub struct StandaloneParseResult {
    pub(crate) length: u64,
    pub(crate) chunks: Vec<String>,
    pub provider: ProviderKind,
    pub format: &'static str,
    pub reason: String,
    pub events: Vec<ParsedNativeEvent>,
}

/// Identifies the owning harness for a detached single file and returns a `SourceUnit`.
pub fn discover_standalone(path: &Path) -> Result<StandaloneDiscovery, String> {
    if !path.is_file() {
        return Err(format!(
            "standalone source is not a file: {}",
            path.display()
        ));
    }
    let (provider, format, reason) = detect_file_harness(path)?;
    let is_sqlite = format == "sqlite";
    let unit = make_single_file_unit(provider, path.to_path_buf(), format, is_sqlite)?;
    Ok(StandaloneDiscovery {
        provider,
        format,
        reason,
        unit,
    })
}

/// Auto-detects (or uses an explicit override for) a detached single file and parses it
/// into canonical ASP `ParsedNativeEvent` records.
pub fn parse_standalone(
    path: &Path,
    explicit_provider: Option<ProviderKind>,
) -> Result<StandaloneParseResult, String> {
    if !std::fs::symlink_metadata(path)
        .map_err(|e| e.to_string())?
        .is_file()
    {
        return Err("expected regular source file".into());
    }
    let (provider, format, reason) = match explicit_provider {
        Some(kind) => (
            kind,
            infer_format_from_path(path),
            "explicit provider override".to_owned(),
        ),
        None => detect_file_harness(path)?,
    };

    let bytes = if format == "sqlite" || is_sqlite_file_header(path) {
        snapshot_sqlite_readonly(path)?
    } else {
        snapshot(path)?
    };
    let provider_adapter = adapter(provider);
    let events = provider_adapter.parse_snapshot(path, &bytes, 0)?;
    Ok(StandaloneParseResult {
        length: bytes.len() as u64,
        chunks: crate::provider::fingerprints(&bytes),
        provider,
        format,
        reason,
        events,
    })
}

fn infer_format_from_path(path: &Path) -> &'static str {
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if name.ends_with(".sqlite") || name.ends_with(".sqlite3") || name.ends_with(".db") {
        "sqlite"
    } else if name.ends_with(".jsonl.zst")
        || name.ends_with(".jsonl.zstd")
        || name.ends_with(".zst")
        || name.ends_with(".zstd")
    {
        "zstd-jsonl"
    } else if name.ends_with(".json") {
        "json"
    } else {
        "jsonl"
    }
}

fn is_sqlite_file_header(path: &Path) -> bool {
    let Ok(mut f) = std::fs::File::open(path) else {
        return false;
    };
    use std::io::Read;
    let mut magic = [0u8; 16];
    f.read_exact(&mut magic).is_ok() && is_sqlite_bytes(&magic)
}

/// Inspects magic bytes, SQLite table names, or JSON/JSONL first-line structure to
/// classify a standalone file to one of the 18 harnesses.
pub fn detect_file_harness(path: &Path) -> Result<(ProviderKind, &'static str, String), String> {
    let raw = snapshot(path)?;
    if raw.is_empty() {
        return Err(format!("standalone file is empty: {}", path.display()));
    }

    // 1. SQLite magic bytes check
    if is_sqlite_bytes(&raw) {
        let materialized = snapshot_sqlite_readonly(path)?;
        let db = SnapshotSqlite::open_bytes(&materialized)?;
        let tables = sqlite_table_names(db.conn());
        let (kind, reason) = classify_sqlite_tables(path, &tables, db.conn());
        return Ok((kind, "sqlite", reason));
    }

    // 2. Zstd magic bytes check
    let (format, logical_bytes) = if is_zstd_bytes(&raw) || is_zstd_path(path) {
        ("zstd-jsonl", decompress_zstd_frames(&raw)?)
    } else {
        let trimmed = raw
            .iter()
            .copied()
            .find(|b| !b.is_ascii_whitespace())
            .unwrap_or(b'{');
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let fmt = if name.ends_with(".json") || trimmed == b'[' {
            "json"
        } else {
            "jsonl"
        };
        (fmt, raw)
    };

    // 3. Single JSON document check
    if format == "json" {
        if let Ok(doc) = serde_json::from_slice::<Value>(&logical_bytes) {
            if let Some((kind, reason)) = classify_json_document(path, &doc) {
                return Ok((kind, "json", reason));
            }
        }
    }

    // 4. JSONL first-lines structure classification
    let lines = parse_jsonl_lines(&logical_bytes, true)?;
    if lines.is_empty() {
        return Err(format!(
            "standalone file contains no JSON records: {}",
            path.display()
        ));
    }
    let first = &lines[0].value;
    let second = lines.get(1).map(|l| &l.value);
    let (kind, reason) = classify_jsonl_records(path, first, second);
    Ok((kind, format, reason))
}

fn classify_sqlite_tables(
    path: &Path,
    tables: &std::collections::HashSet<String>,
    conn: &rusqlite::Connection,
) -> (ProviderKind, String) {
    let fname = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    // OpenCode V2 (`session`, `message`, `part`)
    if tables.contains("session") && tables.contains("message") && tables.contains("part") {
        return (
            ProviderKind::Opencode,
            "sqlite tables session+message+part (OpenCode V2)".into(),
        );
    }
    // Dimagent (`sessions`, `messages`, `session_states` or `dimcode` filename / `orderKey` column)
    if tables.contains("session_states") || fname.contains("dimcode") || fname.contains("dimagent")
    {
        return (
            ProviderKind::Dimagent,
            "sqlite schema session_states/dimcode (Dimagent)".into(),
        );
    }
    if tables.contains("messages") && has_column(conn, "messages", "orderKey") {
        return (
            ProviderKind::Dimagent,
            "sqlite messages.orderKey column (Dimagent)".into(),
        );
    }
    // Kiro CLI (`conversations_v2` or `conversations`)
    if tables.contains("conversations_v2") || tables.contains("conversations") {
        return (
            ProviderKind::Kiro,
            "sqlite conversations/conversations_v2 table (Kiro)".into(),
        );
    }
    // Copilot Chronicle (`sessions` + `turns` with `user_message` / `assistant_response`)
    if tables.contains("turns") && has_column(conn, "turns", "user_message") {
        return (
            ProviderKind::Copilot,
            "sqlite turns.user_message schema (Copilot Chronicle)".into(),
        );
    }
    // Hermes (`compactions` / `compaction_history` or `messages.compacted`)
    if tables.contains("compactions")
        || tables.contains("compaction_history")
        || fname == "state.db"
        || fname.contains("hermes")
        || (tables.contains("messages") && has_column(conn, "messages", "compacted"))
    {
        return (
            ProviderKind::Hermes,
            "sqlite compactions/state.db schema (Hermes)".into(),
        );
    }
    // ZCode (`rewound`/`is_rewound`/`head_message_id` or `zcode` / `db.sqlite`)
    if fname.contains("zcode")
        || (tables.contains("messages")
            && (has_column(conn, "messages", "rewound")
                || has_column(conn, "messages", "is_rewound")))
        || (tables.contains("sessions") && has_column(conn, "sessions", "head_message_id"))
    {
        return (
            ProviderKind::Zcode,
            "sqlite rewind/head_message_id schema (ZCode)".into(),
        );
    }
    // OpenCode V1 (`sessions.revert_message_id` or `messages.reverted` or filename `opencode`)
    if fname.contains("opencode")
        || (tables.contains("sessions") && has_column(conn, "sessions", "revert_message_id"))
        || (tables.contains("messages") && has_column(conn, "messages", "reverted"))
    {
        return (
            ProviderKind::Opencode,
            "sqlite revert schema (OpenCode V1)".into(),
        );
    }
    // Devin (`head_id` / `current_node_id` or `sessions.db`)
    if fname.contains("devin")
        || (tables.contains("sessions")
            && (has_column(conn, "sessions", "head_id")
                || has_column(conn, "sessions", "current_node_id")))
        || (tables.contains("messages") && has_column(conn, "messages", "parent_id"))
    {
        return (
            ProviderKind::Devin,
            "sqlite parent_id/head_id schema (Devin)".into(),
        );
    }
    // MiniMax metadata SQLite
    if tables.contains("session_metadata") || fname.contains("minimax") {
        return (
            ProviderKind::Minimax,
            "sqlite session_metadata schema (MiniMax)".into(),
        );
    }
    // Fallback by filename hints
    if fname.contains("chronicle") || fname.contains("copilot") || fname == "session-store.db" {
        return (ProviderKind::Copilot, "filename hint (Copilot)".into());
    }
    if fname == "db.sqlite" {
        return (ProviderKind::Zcode, "filename db.sqlite (ZCode)".into());
    }
    (
        ProviderKind::Devin,
        "generic sessions/messages sqlite fallback (Devin)".into(),
    )
}

fn has_column(conn: &rusqlite::Connection, table: &str, column: &str) -> bool {
    let sql = format!("PRAGMA table_info(\"{}\")", table.replace('"', "\"\""));
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1)) else {
        return false;
    };
    let found = rows.filter_map(Result::ok).any(|c| c == column);
    found
}

fn classify_json_document(path: &Path, doc: &Value) -> Option<(ProviderKind, String)> {
    let fname = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if doc.get("requests").is_some()
        && (doc.get("requesterUsername").is_some()
            || doc.get("responderUsername").is_some()
            || doc.get("customTitle").is_some()
            || doc.get("sessionId").is_some())
    {
        return Some((
            ProviderKind::Copilot,
            "JSON requests/requesterUsername structure (Copilot)".into(),
        ));
    }
    if doc.get("agents").is_some() && (fname == "state.json" || doc.get("sessionId").is_some()) {
        return Some((
            ProviderKind::Kimi,
            "JSON state.json with agents map (Kimi)".into(),
        ));
    }
    if doc.get("conversation_id").is_some() || fname.contains("kiro") {
        return Some((
            ProviderKind::Kiro,
            "JSON conversation_id structure (Kiro)".into(),
        ));
    }
    if doc.get("snapshot").is_some() || fname.contains("minimax") {
        return Some((
            ProviderKind::Minimax,
            "JSON snapshot structure (MiniMax)".into(),
        ));
    }
    if doc.get("messages").is_some() {
        return Some((
            ProviderKind::Kiro,
            "JSON messages array structure (Kiro)".into(),
        ));
    }
    None
}

fn classify_jsonl_records(
    path: &Path,
    first: &Value,
    second: Option<&Value>,
) -> (ProviderKind, String) {
    let path_str = path.to_string_lossy().to_ascii_lowercase();
    let fname = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let first_type = string_at(first, &["type"]).unwrap_or_default();
    let second_type = second
        .and_then(|v| string_at(v, &["type"]))
        .unwrap_or_default();

    // 1. Codex CLI: `session_meta` / `turn_context` / `response_item`
    if matches!(
        first_type.as_str(),
        "session_meta" | "turn_context" | "response_item" | "event_msg"
    ) {
        return (
            ProviderKind::Codex,
            format!("JSONL record type '{first_type}' (Codex)"),
        );
    }

    // 2. Claude Code: `sessionId` + (`parentUuid` | `isSidechain` | `uuid` with `user`/`assistant`)
    if first.get("sessionId").is_some()
        && (first.get("parentUuid").is_some()
            || first.get("isSidechain").is_some()
            || (first.get("uuid").is_some()
                && matches!(
                    first_type.as_str(),
                    "user" | "assistant" | "system" | "summary" | "progress" | "workflow"
                )))
    {
        return (
            ProviderKind::Claude,
            "JSONL sessionId+uuid/isSidechain structure (Claude)".into(),
        );
    }

    // 3. DS Bot vs DeepSeek Harness (DSH): `delegationDepth` or `turn/start` or `user/message`
    if first.get("channel").is_some()
        || first_type.starts_with("bot/")
        || path_str.contains("ds-bot")
        || path_str.contains("dsbot")
    {
        return (
            ProviderKind::DsBot,
            "JSONL channel/bot record structure (DS Bot)".into(),
        );
    }
    if first_type == "session"
        && (first.get("delegationDepth").is_some()
            || first.get("createdAt").is_some()
            || second_type.contains('/'))
    {
        return (
            ProviderKind::Deepseek,
            "JSONL DSH session header + slash-namespaced records (DeepSeek)".into(),
        );
    }
    if first_type.contains('/') && (first.get("seq").is_some() || first.get("data").is_some()) {
        return (
            ProviderKind::Deepseek,
            format!("JSONL slash-namespaced type '{first_type}' (DeepSeek)"),
        );
    }

    // 4. OMP vs Pi: both have `type: "session"` + tree `parentId`
    if first_type == "session" {
        if string_at(first, &["harness"]).as_deref() == Some("omp")
            || string_at(first, &["agent"]).as_deref() == Some("omp")
            || first.get("ompVersion").is_some()
            || path_str.contains("/.omp/")
            || fname.contains("omp")
        {
            return (
                ProviderKind::Omp,
                "JSONL OMP tree session header (OMP)".into(),
            );
        }
        return (
            ProviderKind::Pi,
            "JSONL Pi session header structure (Pi)".into(),
        );
    }

    // 5. CodexHost Antigravity / Antigravity CLI / Antigravity IDE
    if string_at(first, &["harness"]).as_deref() == Some("codexhost-antigravity")
        || first.get("codexhost").is_some()
        || path_str.contains("codexhost")
    {
        return (
            ProviderKind::CodexhostAntigravity,
            "JSONL codexhost-antigravity marker (CodexHost Antigravity)".into(),
        );
    }
    if string_at(first, &["harness"]).as_deref() == Some("antigravity-cli")
        || path_str.contains("antigravity-cli")
        || path_str.contains(".antigravity/")
    {
        return (
            ProviderKind::AntigravityCli,
            "JSONL antigravity-cli marker (Antigravity CLI)".into(),
        );
    }
    if first.get("conversationId").is_some()
        || first.get("stepId").is_some()
        || path_str.contains(".system_generated/logs")
        || fname.starts_with("transcript")
    {
        return (
            ProviderKind::Antigravity,
            "JSONL conversationId/transcript structure (Antigravity)".into(),
        );
    }

    // 6. Kimi wire.jsonl
    if fname == "wire.jsonl" || first_type.starts_with("llm.") || first_type.contains("wire") {
        return (
            ProviderKind::Kimi,
            "JSONL wire record structure (Kimi)".into(),
        );
    }

    // 7. MiniMax / Copilot / Kiro JSONL hints
    if path_str.contains("minimax") || first.get("minimax").is_some() {
        return (
            ProviderKind::Minimax,
            "JSONL MiniMax marker (MiniMax)".into(),
        );
    }
    if first.get("requestId").is_some() || first.get("v").is_some() || path_str.contains("copilot")
    {
        return (
            ProviderKind::Copilot,
            "JSONL Copilot chat session structure (Copilot)".into(),
        );
    }
    if first.get("conversation_id").is_some() || path_str.contains("kiro") {
        return (
            ProviderKind::Kiro,
            "JSONL Kiro conversation structure (Kiro)".into(),
        );
    }

    // Default fallback
    (
        ProviderKind::Pi,
        "generic JSONL session fallback (Pi)".into(),
    )
}
