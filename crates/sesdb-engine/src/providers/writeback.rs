//! 18/18 Native Harness Writeback & `--resume` Engine.
//!
//! Translates any canonical USL session stored in the Sidecar back into real
//! native on-disk artifacts discoverable and parseable by the target harness's
//! `ProviderKind::adapter()`, preserving CJK text, tool calls/results, subagent
//! metadata, opaque continuation tokens (`thinking.signature`, `encrypted_content`)
//! where supported, and `visibility: "inactive"` fork/rewind trees where supported.

use crate::provider::{default_roots_for_home, ProviderKind};
use crate::read_pool::ReadPool;
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::io::{self, Write};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessTargetInfo {
    pub provider: String,
    pub aliases: Vec<String>,
    pub display_name: String,
    pub storage_kind: String,
    pub supports_resume_writeback: bool,
    pub supports_inactive_branches: bool,
    pub resume_argv_template: Vec<String>,
    pub supports_opaque_continuation: bool,
    pub opaque_fields: Vec<String>,
    pub default_target_root: String,
    pub resume_command_template: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessTargetsResponse {
    pub ok: bool,
    pub total_harnesses: usize,
    pub targets: Vec<HarnessTargetInfo>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WritebackRequest {
    pub session_id: String,
    #[serde(alias = "target")]
    pub target_provider: String,
    #[serde(default)]
    pub out_path: Option<PathBuf>,
    #[serde(default)]
    pub target_root: Option<PathBuf>,
    #[serde(default)]
    pub install_in_place: bool,
    #[serde(default)]
    pub fork_session_id: Option<String>,
    #[serde(default = "default_true")]
    pub include_inactive: bool,
    #[serde(default)]
    pub overwrite: bool,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritebackResponse {
    pub ok: bool,
    pub dry_run: bool,
    pub session_id: String,
    pub source_provider: String,
    pub target_provider: String,
    pub storage_kind: String,
    pub native_session_id: String,
    pub written_paths: Vec<String>,
    pub primary_path: String,
    pub event_count: usize,
    pub turn_count: usize,
    pub warnings: Vec<String>,
    pub loss: Vec<String>,
    pub preserved_opaque_fields: Vec<String>,
    pub dropped_opaque_fields: Vec<String>,
    pub resume_command: String,
    pub resume_argv: Vec<String>,
    pub cwd: String,
}

#[derive(Clone, Debug)]
pub enum WritebackError {
    BadRequest(String),
    NotFound(String),
    Conflict(String),
    Internal(String),
}

impl WritebackError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::BadRequest(_) => "invalid_parameter",
            Self::NotFound(_) => "not_found",
            Self::Conflict(_) => "already_exists",
            Self::Internal(_) => "writeback_error",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::BadRequest(m)
            | Self::NotFound(m)
            | Self::Conflict(m)
            | Self::Internal(m) => m,
        }
    }
}

impl std::fmt::Display for WritebackError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

/// Returns descriptor metadata for all 18 built-in harnesses.
pub fn list_harness_targets(user_home: &Path) -> HarnessTargetsResponse {
    let targets = ProviderKind::ALL_HARNESSES
        .iter()
        .map(|&kind| target_info(kind, user_home))
        .collect::<Vec<_>>();
    HarnessTargetsResponse {
        ok: true,
        total_harnesses: targets.len(),
        targets,
    }
}

fn target_info(kind: ProviderKind, user_home: &Path) -> HarnessTargetInfo {
    let default_root = default_roots_for_home(kind, user_home)
        .into_iter()
        .next()
        .unwrap_or_else(|| user_home.join(format!(".{}", kind.name())));
    let opaque_fields: Vec<String> = supported_opaque_fields(kind)
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    HarnessTargetInfo {
        provider: kind.name().to_owned(),
        aliases: harness_aliases(kind)
            .iter()
            .map(|s| (*s).to_owned())
            .collect(),
        display_name: harness_display_name(kind).to_owned(),
        storage_kind: target_storage(kind).to_owned(),
        supports_resume_writeback: true,
        supports_inactive_branches: supports_inactive(kind),
        resume_argv_template: resume_command_template(kind)
            .split_whitespace()
            .map(str::to_owned)
            .collect(),
        supports_opaque_continuation: !opaque_fields.is_empty(),
        opaque_fields,
        default_target_root: default_root.to_string_lossy().into_owned(),
        resume_command_template: resume_command_template(kind).to_owned(),
    }
}

fn harness_aliases(kind: ProviderKind) -> &'static [&'static str] {
    match kind {
        ProviderKind::Claude => &["claude-code"],
        ProviderKind::Codex => &["codex-cli"],
        ProviderKind::Pi => &["pi-agent"],
        ProviderKind::Kimi => &["kimi-code"],
        ProviderKind::Deepseek => &["dsh", "deepseek-harness"],
        ProviderKind::Dimagent => &["dimcode"],
        ProviderKind::Opencode => &[],
        ProviderKind::Copilot => &["github-copilot", "copilot-chat"],
        ProviderKind::Devin => &["devin-cli"],
        ProviderKind::Hermes => &["hermes-agent"],
        ProviderKind::Kiro => &["kiro-cli"],
        ProviderKind::Zcode => &[],
        ProviderKind::Minimax => &["minimax-code"],
        ProviderKind::Antigravity => &["agy", "antigravity-ide"],
        ProviderKind::AntigravityCli => &["agy-cli"],
        ProviderKind::CodexhostAntigravity => &["codexhost"],
        ProviderKind::Omp => &["oh-my-pi"],
        ProviderKind::DsBot => &["dsbot", "deepseek-bot"],
    }
}

fn harness_display_name(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::Claude => "Claude Code",
        ProviderKind::Codex => "Codex CLI",
        ProviderKind::Pi => "Pi Agent",
        ProviderKind::Kimi => "Kimi Code",
        ProviderKind::Deepseek => "DeepSeek Harness",
        ProviderKind::Dimagent => "Dimagent",
        ProviderKind::Opencode => "OpenCode",
        ProviderKind::Copilot => "GitHub Copilot",
        ProviderKind::Devin => "Devin CLI",
        ProviderKind::Hermes => "Hermes Agent",
        ProviderKind::Kiro => "Kiro",
        ProviderKind::Zcode => "ZCode",
        ProviderKind::Minimax => "MiniMax Code",
        ProviderKind::Antigravity => "Antigravity",
        ProviderKind::AntigravityCli => "Antigravity CLI",
        ProviderKind::CodexhostAntigravity => "CodexHost Antigravity",
        ProviderKind::Omp => "Oh-My-Pi (OMP)",
        ProviderKind::DsBot => "DS Bot",
    }
}

fn supports_inactive(kind: ProviderKind) -> bool {
    !matches!(kind, ProviderKind::Claude | ProviderKind::Codex)
}

fn target_storage(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::Deepseek => "zstd-jsonl",
        _ if kind.storage_kind() == "sqlite-wal" => "sqlite",
        _ => kind.storage_kind(),
    }
}

fn supported_opaque_fields(kind: ProviderKind) -> &'static [&'static str] {
    match kind {
        ProviderKind::Claude
        | ProviderKind::Pi
        | ProviderKind::Omp
        | ProviderKind::Antigravity
        | ProviderKind::AntigravityCli => &["thinking.signature"],
        ProviderKind::Codex => &["encrypted_content"],
        ProviderKind::CodexhostAntigravity => &["thinking.signature", "encrypted_content"],
        _ => &[],
    }
}

fn resume_command_template(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::Claude => "claude --resume {nativeSessionId}",
        ProviderKind::Codex => "codex resume {nativeSessionId}",
        ProviderKind::Pi => "pi --session {primaryPath}",
        ProviderKind::Kimi => "kimi --session {nativeSessionId}",
        ProviderKind::Deepseek => "dsh headless --session-id {nativeSessionId}",
        ProviderKind::Dimagent => "dimcode --resume {nativeSessionId}",
        ProviderKind::Opencode => "opencode --session {nativeSessionId}",
        ProviderKind::Copilot => "copilot --resume {nativeSessionId}",
        ProviderKind::Devin => "devin --resume {nativeSessionId}",
        ProviderKind::Hermes => "hermes --resume {nativeSessionId}",
        ProviderKind::Kiro => "kiro-cli chat --resume {nativeSessionId}",
        ProviderKind::Zcode => "zcode --resume {nativeSessionId}",
        ProviderKind::Minimax => "minimax --resume {nativeSessionId}",
        ProviderKind::Antigravity => "antigravity --conversation {nativeSessionId}",
        ProviderKind::AntigravityCli => "agy --resume {nativeSessionId}",
        ProviderKind::CodexhostAntigravity => "codexhost --resume {nativeSessionId}",
        ProviderKind::Omp => "omp --session {primaryPath}",
        ProviderKind::DsBot => "ds-bot --resume {nativeSessionId}",
    }
}

fn build_resume_argv(
    kind: ProviderKind,
    native_session_id: &str,
    primary_path: &str,
) -> Vec<String> {
    resume_command_template(kind)
        .split_whitespace()
        .map(|arg| {
            match arg {
                "{nativeSessionId}" => native_session_id,
                "{primaryPath}" => primary_path,
                other => other,
            }
            .to_owned()
        })
        .collect()
}

fn format_shell_command(argv: &[String]) -> String {
    argv.iter()
        .map(|arg| {
            if arg.is_empty()
                || !arg
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_./:@=+-".contains(&b))
            {
                format!("'{}'", arg.replace('\'', "'\\''"))
            } else {
                arg.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

// ============================================================================
// Validation helpers
// ============================================================================

fn validate_safe_path(path: &Path, label: &str) -> Result<(), WritebackError> {
    let text = path.to_string_lossy();
    if text.is_empty() {
        return Err(WritebackError::BadRequest(format!(
            "{label} must not be empty"
        )));
    }
    if text.contains('\0') {
        return Err(WritebackError::BadRequest(format!(
            "{label} must not contain NUL bytes"
        )));
    }
    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(WritebackError::BadRequest(format!(
                "{label} must not contain path traversal ('..'): {}",
                path.display()
            )));
        }
    }
    Ok(())
}

fn validate_fork_session_id(id: &str) -> Result<String, WritebackError> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err(WritebackError::BadRequest(
            "forkSessionId must not be empty".into(),
        ));
    }
    if trimmed == "."
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    {
        return Err(WritebackError::BadRequest(format!(
            "invalid forkSessionId '{trimmed}': only safe identifier characters allowed"
        )));
    }
    Ok(trimmed.to_owned())
}

fn random_uuid() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let h = hex::encode(bytes);
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

fn generate_fork_session_id(kind: ProviderKind, canonical: &str) -> String {
    let id = random_uuid();
    match kind {
        ProviderKind::Codex | ProviderKind::Claude | ProviderKind::Pi
        | ProviderKind::AntigravityCli => id,
        ProviderKind::Kimi => format!("session_{id}"),
        ProviderKind::Deepseek => format!("session-{id}"),
        ProviderKind::Opencode => format!("ses_{}", &id.replace('-', "")[..26]),
        _ => format!("usl-fork-{}-{}", &canonical[..canonical.len().min(8)], &id.replace('-', "")[..16]),
    }
}

fn claude_project_slug(cwd: &str) -> String {
    // Claude encodes the leading slash too. Dots and underscores are separators.
    cwd.encode_utf16().map(|c| {
        if c < 128 && (c as u8).is_ascii_alphanumeric() { c as u8 as char } else { '-' }
    }).collect()
}

fn kimi_workspace(cwd: &str) -> String {
    let name = cwd.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or_default();
    let slug: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') { c } else { '_' }).take(64).collect();
    format!("wd_{}_{}", slug, &hex::encode(Sha256::digest(cwd.as_bytes()))[..12])
}

fn dsh_segment(raw: &str) -> String {
    let mut out = String::new();
    for unit in raw.encode_utf16() {
        let ch = unit as u8;
        if unit < 128 && (ch.is_ascii_alphanumeric() || b"._-".contains(&ch)) {
            out.push(ch as char);
        } else {
            out.push_str(&format!("~{unit:04X}"));
        }
    }
    out
}

fn dsh_project_key(cwd: &str) -> String {
    let readable = cwd.split(['/', '\\', ':']).filter(|s| !s.is_empty())
        .map(dsh_segment).collect::<Vec<_>>().join("-");
    let key = readable.trim_start_matches('-');
    let key = if key.is_empty() { "root" } else { key };
    format!("--{}--", &key[..key.len().min(251)])
}

fn rfc3339_ms(ts_ms: u64) -> String {
    chrono::DateTime::from_timestamp_millis(ts_ms as i64)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_else(|| "2026-01-01T00:00:00.000Z".into())
}

// ============================================================================
// Canonical Session Loading & Intermediate Representation
// ============================================================================

#[derive(Clone, Debug)]
struct WritebackToolCall {
    id: String,
    name: String,
    arguments: Value,
}

#[derive(Clone, Debug)]
struct WritebackToolResult {
    call_id: String,
    name: Option<String>,
    output: String,
    is_error: bool,
}

#[allow(dead_code)]
#[derive(Clone, Debug)]
struct WritebackItem {
    id: String,
    parent_id: Option<String>,
    timestamp_ms: u64,
    event_type: String,
    role: String,
    text: String,
    thinking_text: Option<String>,
    thinking_signature: Option<String>,
    encrypted_content: Option<String>,
    tool_calls: Vec<WritebackToolCall>,
    tool_result: Option<WritebackToolResult>,
    subagent_id: Option<String>,
    model: Option<String>,
    usage: Option<Value>,
    visibility: String,
}

#[derive(Clone, Debug)]
struct WritebackSession {
    session_id: String,
    source_provider: String,
    cwd: String,
    title: Option<String>,
    model: Option<String>,
    first_seen_at: u64,
    last_updated_at: u64,
    items: Vec<WritebackItem>,
}

fn load_session(
    conn: &Connection,
    session_query: &str,
    include_inactive: bool,
) -> Result<WritebackSession, WritebackError> {
    let q = session_query.trim();
    if q.is_empty() {
        return Err(WritebackError::BadRequest(
            "sessionId must not be empty".into(),
        ));
    }

    // 1. Exact canonical 64-hex or native_session_id match
    let exact: Option<(i64, String, String, Option<String>, Option<String>, Option<String>, u64, u64)> = conn
        .query_row(
            "SELECT session_pk, session_id, provider, project, title, model, first_seen_at, last_updated_at
             FROM sessions
             WHERE active = 1 AND (lower(session_id) = lower(?1) OR native_session_id = ?1)
             LIMIT 1",
            [q],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            },
        )
        .optional()
        .map_err(|e| WritebackError::Internal(e.to_string()))?;

    let (session_pk, session_id, source_provider, project, title, sess_model, first_seen_at, last_updated_at) =
        if let Some(found) = exact {
            found
        } else {
            // 2. Unique hex prefix match (>= 4 hex chars)
            let q_lower = q.to_ascii_lowercase();
            if q_lower.len() < 4 || !q_lower.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(WritebackError::NotFound(format!(
                    "session not found: {q}"
                )));
            }
            let pattern = format!("{q_lower}%");
            let mut stmt = conn
                .prepare(
                    "SELECT session_pk, session_id, provider, project, title, model, first_seen_at, last_updated_at
                     FROM sessions
                     WHERE active = 1 AND session_id LIKE ?1
                     LIMIT 2",
                )
                .map_err(|e| WritebackError::Internal(e.to_string()))?;
            let mut rows: Vec<_> = stmt
                .query_map([pattern], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, u64>(6)?,
                        r.get::<_, u64>(7)?,
                    ))
                })
                .map_err(|e| WritebackError::Internal(e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| WritebackError::Internal(e.to_string()))?;
            if rows.is_empty() {
                return Err(WritebackError::NotFound(format!(
                    "session not found for prefix: {q}"
                )));
            }
            if rows.len() > 1 {
                return Err(WritebackError::BadRequest(format!(
                    "ambiguous sessionId prefix '{q}': matches multiple sessions"
                )));
            }
            rows.remove(0)
        };

    let mut stmt = conn
        .prepare(
            "SELECT seq, event_id, event_type, ts_ms, event_json
             FROM events
             WHERE session_pk = ?1 AND active = 1
             ORDER BY seq ASC",
        )
        .map_err(|e| WritebackError::Internal(e.to_string()))?;

    let ev_rows = stmt
        .query_map([session_pk], |r| {
            Ok((
                r.get::<_, u64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, u64>(3)?,
                r.get::<_, String>(4)?,
            ))
        })
        .map_err(|e| WritebackError::Internal(e.to_string()))?;

    let mut items = Vec::new();
    let mut detected_model = sess_model;
    let mut detected_title = title;
    let mut detected_cwd = project;

    for row in ev_rows {
        let (seq, event_id, event_type, ts_ms, event_json) =
            row.map_err(|e| WritebackError::Internal(e.to_string()))?;
        let val: Value = serde_json::from_str(&event_json).unwrap_or(Value::Null);
        let payload = val.get("payload").unwrap_or(&val);

        if detected_cwd.is_none() {
            detected_cwd = val
                .get("project")
                .or_else(|| payload.get("project"))
                .or_else(|| payload.pointer("/entry/cwd"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        if detected_title.is_none() {
            detected_title = val
                .get("title")
                .or_else(|| payload.get("title"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        if detected_model.is_none() {
            detected_model = crate::analytics::extract_model(&val);
        }

        // Skip purely header/metadata/usage-only events from generating empty turns
        if matches!(
            event_type.as_str(),
            "session.started" | "session.metadata" | "session.title.updated" | "model.changed" | "reasoning.level.changed" | "usage.updated"
        ) {
            continue;
        }

        if let Some(item) = extract_writeback_item(seq, &event_id, &event_type, ts_ms, &val, payload)
        {
            if !include_inactive && item.visibility == "inactive" {
                continue;
            }
            items.push(item);
        }
    }

    Ok(WritebackSession {
        session_id,
        source_provider,
        cwd: detected_cwd.unwrap_or_else(|| "/workspace".into()),
        title: detected_title,
        model: detected_model,
        first_seen_at,
        last_updated_at,
        items,
    })
}

fn extract_writeback_item(
    seq: u64,
    event_id: &str,
    event_type: &str,
    ts_ms: u64,
    event: &Value,
    payload: &Value,
) -> Option<WritebackItem> {
    let entry = payload.get("entry").unwrap_or(payload);
    let envelope = entry
        .get("data")
        .filter(|v| !v.is_null())
        .or_else(|| entry.get("body"))
        .or_else(|| entry.get("payload"))
        .unwrap_or(entry);
    let msg = payload
        .get("message")
        .or_else(|| entry.get("message"))
        .or_else(|| payload.get("payload"))
        .or_else(|| envelope.get("message"))
        .unwrap_or(entry);

    let visibility = payload
        .get("visibility")
        .or_else(|| entry.get("visibility"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if payload.get("reverted").and_then(Value::as_bool) == Some(true)
                || payload.get("rewound").and_then(Value::as_bool) == Some(true)
                || payload.get("compacted").and_then(Value::as_bool) == Some(true)
                || payload.get("unreachable").and_then(Value::as_bool) == Some(true)
            {
                "inactive".into()
            } else {
                "active".into()
            }
        });

    let id = payload
        .get("uuid")
        .or_else(|| entry.get("id"))
        .or_else(|| msg.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("ev-{seq}-{}", &event_id[..event_id.len().min(8)]));

    let parent_id = payload
        .get("parentId")
        .or_else(|| payload.get("parentUuid"))
        .or_else(|| entry.get("parentId"))
        .or_else(|| entry.get("parentUuid"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let mut role = msg
        .get("role")
        .or_else(|| entry.get("role"))
        .or_else(|| payload.get("role"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    if role == "toolresult" || role == "tool_result" {
        role = "tool".into();
    }
    if role.is_empty() {
        role = match event_type {
            "tool.completed" => "tool".into(),
            "tool.called" | "reasoning.created" => "assistant".into(),
            _ => {
                let nt = payload
                    .get("nativeType")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if nt.contains("user") {
                    "user".into()
                } else {
                    "assistant".into()
                }
            }
        };
    }

    let mut text_parts = Vec::new();
    let mut thinking_text: Option<String> = None;
    let mut thinking_signature: Option<String> = None;
    let mut encrypted_content: Option<String> = None;
    let mut tool_calls: Vec<WritebackToolCall> = Vec::new();
    let mut tool_result: Option<WritebackToolResult> = None;

    // Direct opaque fields at top/payload/entry/msg levels
    for src in [payload, entry, msg] {
        if thinking_signature.is_none() {
            thinking_signature = src
                .get("thoughtSignature")
                .or_else(|| src.get("thought_signature"))
                .or_else(|| src.get("thinkingSignature"))
                .or_else(|| src.pointer("/thinking/signature"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        if encrypted_content.is_none() {
            encrypted_content = src
                .get("encrypted_content")
                .or_else(|| src.get("encryptedContent"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
    }

    // Extract content from msg.content / entry.content / payload.text / entry.text / payload.payload
    let content_val = msg
        .get("content")
        .or_else(|| entry.get("content"))
        .or_else(|| payload.get("content"))
        .or_else(|| payload.get("text"))
        .or_else(|| entry.get("text"));

    if let Some(cv) = content_val {
        match cv {
            Value::String(s) if !s.is_empty() => text_parts.push(s.clone()),
            Value::Array(arr) => {
                for (idx, block) in arr.iter().enumerate() {
                    if let Some(s) = block.as_str() {
                        if !s.is_empty() {
                            text_parts.push(s.to_owned());
                        }
                        continue;
                    }
                    let btype = block
                        .get("type")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    match btype {
                        "text" | "input_text" | "output_text" => {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    text_parts.push(t.to_owned());
                                }
                            }
                        }
                        "thinking" | "reasoning" => {
                            if let Some(t) = block
                                .get("thinking")
                                .or_else(|| block.get("text"))
                                .and_then(Value::as_str)
                            {
                                if !t.is_empty() {
                                    thinking_text = Some(t.to_owned());
                                }
                            }
                            if let Some(sig) = block
                                .get("signature")
                                .or_else(|| block.get("thinkingSignature"))
                                .or_else(|| block.get("thoughtSignature"))
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                thinking_signature = Some(sig.to_owned());
                            }
                            if let Some(enc) = block
                                .get("encrypted_content")
                                .or_else(|| block.get("encryptedContent"))
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                encrypted_content = Some(enc.to_owned());
                            }
                        }
                        "tool_use" | "toolCall" | "tool-call" | "function_call" => {
                            let cid = block
                                .get("id")
                                .or_else(|| block.get("callId"))
                                .or_else(|| block.get("call_id"))
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("{id}:tc:{idx}"));
                            let name = block
                                .get("name")
                                .or_else(|| block.get("tool"))
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_owned();
                            let args = block
                                .get("input")
                                .or_else(|| block.get("arguments"))
                                .cloned()
                                .unwrap_or_else(|| json!({}));
                            tool_calls.push(WritebackToolCall {
                                id: cid,
                                name,
                                arguments: args,
                            });
                        }
                        "tool_result" | "tool-result" | "toolResult" => {
                            let cid = block
                                .get("tool_use_id")
                                .or_else(|| block.get("callId"))
                                .or_else(|| block.get("toolCallId"))
                                .or_else(|| block.get("call_id"))
                                .and_then(Value::as_str)
                                .unwrap_or("call")
                                .to_owned();
                            let out = extract_text_from_value(
                                block
                                    .get("content")
                                    .or_else(|| block.get("output"))
                                    .or_else(|| block.get("result")),
                            );
                            tool_result = Some(WritebackToolResult {
                                call_id: cid,
                                name: block.get("name").and_then(Value::as_str).map(str::to_owned),
                                output: out,
                                is_error: block
                                    .get("is_error")
                                    .or_else(|| block.get("isError"))
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false),
                            });
                        }
                        "tool" => {
                            // OpenCode V2 tool part
                            let cid = block
                                .get("callID")
                                .or_else(|| block.get("id"))
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("{id}:tc:{idx}"));
                            let name = block
                                .get("tool")
                                .or_else(|| block.get("name"))
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_owned();
                            let args = block
                                .pointer("/state/input")
                                .or_else(|| block.get("input"))
                                .cloned()
                                .unwrap_or_else(|| json!({}));
                            tool_calls.push(WritebackToolCall {
                                id: cid.clone(),
                                name: name.clone(),
                                arguments: args,
                            });
                            if let Some(out) = block.pointer("/state/output") {
                                let out_s = extract_text_from_value(Some(out));
                                if !out_s.is_empty() {
                                    tool_result = Some(WritebackToolResult {
                                        call_id: cid,
                                        name: Some(name),
                                        output: out_s,
                                        is_error: false,
                                    });
                                }
                            }
                        }
                        _ => {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    text_parts.push(t.to_owned());
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    // Also inspect Codex response_item function_call / function_call_output / reasoning summary
    if let Some(resp_type) = msg.get("type").and_then(Value::as_str) {
        match resp_type {
            "function_call" | "custom_tool_call" => {
                let cid = msg
                    .get("call_id")
                    .or_else(|| msg.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("call")
                    .to_owned();
                let name = msg
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_owned();
                let args = msg
                    .get("arguments")
                    .or_else(|| msg.get("input"))
                    .cloned()
                    .map(|v| match v {
                        Value::String(s) => serde_json::from_str(&s).unwrap_or(Value::String(s)),
                        other => other,
                    })
                    .unwrap_or_else(|| json!({}));
                if tool_calls.is_empty() {
                    tool_calls.push(WritebackToolCall {
                        id: cid,
                        name,
                        arguments: args,
                    });
                }
            }
            "function_call_output" | "custom_tool_call_output" => {
                let cid = msg
                    .get("call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("call")
                    .to_owned();
                let out = extract_text_from_value(msg.get("output"));
                tool_result = Some(WritebackToolResult {
                    call_id: cid,
                    name: None,
                    output: out,
                    is_error: false,
                });
                role = "tool".into();
            }
            "reasoning" => {
                if thinking_text.is_none() {
                    if let Some(sum) = msg.pointer("/summary/0/text").and_then(Value::as_str) {
                        thinking_text = Some(sum.to_owned());
                    }
                }
            }
            _ => {}
        }
    }

    // Also inspect structured `payload.tool` or `entry.toolCalls` or `entry.data` (DSH)
    if let Some(tool_obj) = payload.get("tool").or_else(|| {
        matches!(
            entry["type"].as_str(),
            Some(
                "tool/call"
                    | "tool_call"
                    | "tool.call"
                    | "tool/result"
                    | "tool_result"
                    | "tool.result"
            )
        )
        .then_some(envelope)
    }) {
        let cid = tool_obj
            .get("callId")
            .or_else(|| tool_obj.get("call_id"))
            .or_else(|| tool_obj.get("toolCallId"))
            .or_else(|| tool_obj.get("id"))
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .to_owned();
        let name = tool_obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("tool")
            .to_owned();
        if event_type == "tool.called" && tool_calls.is_empty() {
            tool_calls.push(WritebackToolCall {
                id: cid,
                name,
                arguments: tool_obj
                    .get("input")
                    .or_else(|| tool_obj.get("arguments"))
                    .cloned()
                    .unwrap_or_else(|| json!({})),
            });
        } else if event_type == "tool.completed" && tool_result.is_none() {
            tool_result = Some(WritebackToolResult {
                call_id: cid,
                name: Some(name),
                output: extract_text_from_value(
                    tool_obj.get("output").or_else(|| tool_obj.get("result")),
                ),
                is_error: tool_obj
                    .get("isError")
                    .or_else(|| tool_obj.get("is_error"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            });
        }
    }

    if let Some(tc_arr) = entry
        .get("toolCalls")
        .or_else(|| payload.get("toolCalls"))
        .and_then(Value::as_array)
    {
        for (idx, tc) in tc_arr.iter().enumerate() {
            let cid = tc
                .get("id")
                .or_else(|| tc.get("callId"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{id}:tc:{idx}"));
            let name = tc
                .get("name")
                .or_else(|| tc.pointer("/function/name"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let args = tc
                .get("arguments")
                .or_else(|| tc.get("input"))
                .or_else(|| tc.pointer("/function/arguments"))
                .cloned()
                .unwrap_or_else(|| json!({}));
            if !tool_calls.iter().any(|existing| existing.id == cid) {
                tool_calls.push(WritebackToolCall {
                    id: cid,
                    name,
                    arguments: args,
                });
            }
        }
    }

    if event_type == "tool.completed" && tool_result.is_none() {
        let cid = msg
            .get("toolCallId")
            .or_else(|| entry.get("toolCallId"))
            .or_else(|| payload.get("callId"))
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .to_owned();
        let out = if !text_parts.is_empty() {
            text_parts.join("\n")
        } else {
            extract_text_from_value(
                entry
                    .get("output")
                    .or_else(|| envelope.get("output"))
                    .or_else(|| envelope.get("result"))
                    .or_else(|| msg.get("content")),
            )
        };
        tool_result = Some(WritebackToolResult {
            call_id: cid,
            name: entry
                .get("toolName")
                .or_else(|| msg.get("toolName"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            output: out,
            is_error: false,
        });
    }

    let text = text_parts.join("\n");
    if text.is_empty()
        && thinking_text.is_none()
        && thinking_signature.is_none()
        && encrypted_content.is_none()
        && tool_calls.is_empty()
        && tool_result.is_none()
    {
        // Still keep summary records if they have a summary field
        if let Some(summary) = payload
            .get("summary")
            .or_else(|| entry.get("summary"))
            .or_else(|| payload.pointer("/record/summary"))
            .and_then(Value::as_str)
        {
            return Some(WritebackItem {
                id,
                parent_id,
                timestamp_ms: ts_ms,
                event_type: "session.summary".into(),
                role: "assistant".into(),
                text: summary.to_owned(),
                thinking_text: None,
                thinking_signature: None,
                encrypted_content: None,
                tool_calls: Vec::new(),
                tool_result: None,
                subagent_id: None,
                model: crate::analytics::extract_model(event),
                usage: None,
                visibility,
            });
        }
        return None;
    }

    let subagent_id = payload
        .get("agentId")
        .or_else(|| payload.get("subagentId"))
        .or_else(|| payload.pointer("/subagent/subagentId"))
        .or_else(|| entry.get("agentId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && *s != "main")
        .map(str::to_owned);

    let usage = payload
        .get("usage")
        .or_else(|| msg.get("usage"))
        .or_else(|| entry.get("usage"))
        .cloned();

    Some(WritebackItem {
        id,
        parent_id,
        timestamp_ms: ts_ms,
        event_type: event_type.to_owned(),
        role,
        text,
        thinking_text,
        thinking_signature,
        encrypted_content,
        tool_calls,
        tool_result,
        subagent_id,
        model: crate::analytics::extract_model(event),
        usage,
        visibility,
    })
}

fn extract_text_from_value(val: Option<&Value>) -> String {
    let Some(v) = val else {
        return String::new();
    };
    match v {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .map(str::to_owned)
                    .or_else(|| item.get("text").and_then(Value::as_str).map(str::to_owned))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(obj) => obj
            .get("text")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| serde_json::to_string(v).unwrap_or_default()),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

// ============================================================================
// Main Writeback Entrypoint
// ============================================================================

pub fn writeback_session(
    pool: &ReadPool,
    sesdb_home: &Path,
    user_home: &Path,
    req: &WritebackRequest,
) -> Result<WritebackResponse, WritebackError> {
    let target = ProviderKind::parse(&req.target_provider).ok_or_else(|| {
        WritebackError::BadRequest(format!("unknown targetProvider: {}", req.target_provider))
    })?;

    if let Some(ref p) = req.out_path {
        validate_safe_path(p, "outPath")?;
    }
    if let Some(ref p) = req.target_root {
        validate_safe_path(p, "targetRoot")?;
    }
    let explicit_fork = match req.fork_session_id.as_deref() {
        Some(raw) => Some(validate_fork_session_id(raw)?),
        None => None,
    };

    let conn = pool
        .acquire()
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
    let session = load_session(&conn, &req.session_id, req.include_inactive)?;
    drop(conn);

    // Default fork ID guarantees zero overwrite of existing sessions when overwrite == false
    let native_session_id = explicit_fork
        .unwrap_or_else(|| generate_fork_session_id(target, &session.session_id));

    // Resolve destination root
    let base_root: PathBuf = if let Some(ref tr) = req.target_root {
        tr.clone()
    } else if req.install_in_place {
        default_roots_for_home(target, user_home)
            .into_iter()
            .next()
            .unwrap_or_else(|| sesdb_home.join("exports/resume").join(target.name()))
    } else {
        sesdb_home
            .join("exports/resume")
            .join(target.name())
            .join(&native_session_id)
    };

    if req.install_in_place && (req.out_path.is_some() || req.target_root.is_some()) {
        return Err(WritebackError::BadRequest(
            "installInPlace uses the provider default root".into(),
        ));
    }
    let allowed = match (&req.target_root, &req.out_path) {
        (None, Some(path)) => path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
        _ => &base_root,
    };
    let canonical_root = checked_path(allowed)?;
    if let Some(out) = &req.out_path {
        if !checked_path(out)?.starts_with(&canonical_root) {
            return Err(WritebackError::BadRequest(
                "outPath escapes targetRoot".into(),
            ));
        }
    }
    // Validate every destination, including generated sidecars, before creating any of them.
    let plan = execute_target_write(
        target,
        &session,
        &native_session_id,
        &base_root,
        req.out_path.as_deref(),
        req.overwrite,
        true,
    )?;
    for file in &plan.1 {
        let dest = checked_path(file)?;
        if !dest.starts_with(&canonical_root) || dest == canonical_root {
            return Err(WritebackError::BadRequest(
                "artifact escapes target root".into(),
            ));
        }
    }
    let mut loss = Vec::new();
    if target == ProviderKind::Opencode && plan.0.extension().is_some_and(|ext| ext == "json") {
        loss.push("OpenCode 1.1 JSON store: global project, active history only, tools rendered as text".into());
    }
    if target == ProviderKind::Kimi {
        loss.push("Kimi may require --model <configured-alias> on the first prompt after import.".into());
    }
    if target == ProviderKind::AntigravityCli {
        loss.push("agy 1.6.5 cannot resume a JSONL transcript by ID without a native conversation. The command requires a separately registered conversation.".into());
    }
    if !supports_inactive(target) && session.items.iter().any(|i| i.visibility == "inactive") {
        loss.push("Native format flattens inactive branches into the conversation".to_string());
    }

    // Determine exact opaque field preservation vs drop based on source content
    let mut source_opaque = BTreeSet::new();
    for item in &session.items {
        if item.thinking_signature.is_some() {
            source_opaque.insert("thinking.signature");
        }
        if item.encrypted_content.is_some() {
            source_opaque.insert("encrypted_content");
        }
    }
    let supported = supported_opaque_fields(target);
    let mut preserved_opaque_fields = Vec::new();
    let mut dropped_opaque_fields = Vec::new();
    for field in source_opaque {
        if supported.contains(&field) {
            preserved_opaque_fields.push(field.to_owned());
        } else {
            dropped_opaque_fields.push(field.to_owned());
        }
    }

    loss.extend(dropped_opaque_fields.iter().cloned());
    let turn_count = session
        .items
        .iter()
        .filter(|i| i.role == "user" && i.visibility == "active")
        .count()
        .max(usize::from(!session.items.is_empty()));
    let event_count = session.items.len();

    // Plan and optionally execute the native format write
    let (primary_path, written_paths) = if req.dry_run {
        plan
    } else {
        execute_target_write(
            target,
            &session,
            &native_session_id,
            &base_root,
            req.out_path.as_deref(),
            req.overwrite,
            false,
        )?
    };

    let primary_str = primary_path.to_string_lossy().into_owned();
    let written_strs: Vec<String> = written_paths
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    let resume_argv = build_resume_argv(target, &native_session_id, &primary_str);
    let resume_command = format_shell_command(&resume_argv);

    Ok(WritebackResponse {
        ok: true,
        dry_run: req.dry_run,
        session_id: session.session_id,
        source_provider: session.source_provider,
        target_provider: target.name().to_owned(),
        storage_kind: if target == ProviderKind::Opencode && primary_path.extension().is_some_and(|ext| ext == "json") {
            "multi-artifact".to_owned()
        } else {
            target_storage(target).to_owned()
        },
        native_session_id,
        written_paths: written_strs,
        primary_path: primary_str,
        event_count,
        turn_count,
        warnings: loss.clone(),
        loss,
        preserved_opaque_fields,
        dropped_opaque_fields,
        resume_command,
        resume_argv,
        cwd: session.cwd,
    })
}

fn io_error(error: io::Error) -> WritebackError {
    WritebackError::Internal(error.to_string())
}

// Resolve the deepest existing ancestor without following user symlinks.
// Missing suffixes remain lexical so dry-run never creates directories.
fn checked_path(path: &Path) -> Result<PathBuf, WritebackError> {
    validate_safe_path(path, "destination")?;
    let absolute = std::path::absolute(path).map_err(io_error)?;
    let mut current = PathBuf::new();
    for component in absolute.components() {
        current.push(component);
        // On Windows a drive prefix alone refers to the drive's current
        // directory. Wait for its root separator before inspecting it.
        #[cfg(windows)]
        if matches!(component, Component::Prefix(_)) {
            continue;
        }
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                // macOS exposes these root-owned system aliases to tempdir().
                #[cfg(target_os = "macos")]
                if current == Path::new("/tmp") || current == Path::new("/var") {
                    current = current.canonicalize().map_err(io_error)?;
                    continue;
                }
                return Err(WritebackError::BadRequest(format!(
                    "symlink in destination: {}",
                    current.display()
                )));
            }
            #[cfg(windows)]
            Ok(meta) => {
                use std::os::windows::fs::MetadataExt;
                // Reject junctions and all other reparse points. canonicalize()
                // returns a verbatim path with the Windows extended-length prefix.
                if meta.file_attributes() & 0x400 != 0 {
                    return Err(WritebackError::BadRequest(
                        "reparse point in destination".into(),
                    ));
                }
                current = current.canonicalize().map_err(io_error)?;
            }
            #[cfg(not(windows))]
            Ok(_) => {
                if current.canonicalize().map_err(io_error)? != current {
                    return Err(WritebackError::BadRequest(
                        "non-canonical destination".into(),
                    ));
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_error(e)),
        }
    }
    Ok(current)
}

fn prepare_parent(path: &Path) -> Result<(), WritebackError> {
    if let Some(dir) = path.parent() {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        builder.mode(0o700);
        builder.recursive(true).create(dir).map_err(io_error)?;
        checked_path(dir)?;
    }
    Ok(())
}

fn private_file(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    options.open(path)
}

fn check_file_no_overwrite(path: &Path, overwrite: bool) -> Result<(), WritebackError> {
    let path = checked_path(path)?;
    if !overwrite && path.try_exists().map_err(io_error)? {
        return Err(WritebackError::Conflict(format!(
            "target already exists: {}",
            path.display()
        )));
    }
    Ok(())
}

fn write_bytes_checked(
    path: &Path,
    bytes: &[u8],
    overwrite: bool,
    dry_run: bool,
) -> Result<(), WritebackError> {
    check_file_no_overwrite(path, overwrite)?;
    if dry_run {
        return Ok(());
    }
    let dest = checked_path(path)?;
    prepare_parent(&dest)?;
    let mut suffix = [0u8; 16];
    rand::rng().fill_bytes(&mut suffix);
    let tmp = dest.with_file_name(format!(".usl-tmp-{}", hex::encode(suffix)));
    let mut file = private_file(&tmp).map_err(io_error)?;
    let result = (|| {
        file.write_all(bytes).map_err(io_error)?;
        drop(file);
        checked_path(&dest)?;
        if overwrite {
            fs::rename(&tmp, &dest).map_err(io_error)
        } else {
            fs::hard_link(&tmp, &dest).map_err(|e| {
                if e.kind() == io::ErrorKind::AlreadyExists {
                    WritebackError::Conflict(format!("target already exists: {}", dest.display()))
                } else {
                    io_error(e)
                }
            })
        }
    })();
    if !overwrite || result.is_err() {
        let cleanup = fs::remove_file(tmp).map_err(io_error);
        result?;
        return cleanup;
    }
    result
}

fn maybe_zstd_encode(path: &Path, plain: &[u8]) -> Result<Vec<u8>, WritebackError> {
    let lower = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if lower.ends_with(".zst") || lower.ends_with(".zstd") {
        zstd::bulk::compress(plain, 3).map_err(|e| WritebackError::Internal(e.to_string()))
    } else {
        Ok(plain.to_vec())
    }
}

fn push_jsonl_line(buf: &mut Vec<u8>, val: &Value) -> Result<(), WritebackError> {
    serde_json::to_writer(&mut *buf, val).map_err(|e| WritebackError::Internal(e.to_string()))?;
    buf.push(b'\n');
    Ok(())
}

fn execute_target_write(
    target: ProviderKind,
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    match target {
        ProviderKind::Claude => {
            write_claude(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Codex => {
            write_codex(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Pi => write_pi_or_omp(
            session, native_id, base_root, out_path, overwrite, dry_run, false,
        ),
        ProviderKind::Omp => write_pi_or_omp(
            session, native_id, base_root, out_path, overwrite, dry_run, true,
        ),
        ProviderKind::Kimi => {
            write_kimi(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Deepseek => {
            write_deepseek(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Dimagent => {
            write_dimagent(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Opencode => {
            // 1.1.x initialized a JSON store. Never create an empty V2 database
            // over that store, or place compatibility files into existing V2 data.
            if out_path.is_none() && base_root.join("storage/migration").is_file()
                && !base_root.join("opencode.db").exists()
            {
                write_opencode_json(session, native_id, base_root, overwrite, dry_run)
            } else {
                write_opencode(session, native_id, base_root, out_path, overwrite, dry_run)
            }
        }
        ProviderKind::Copilot => {
            write_copilot(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Devin => {
            write_devin(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Hermes => {
            write_hermes(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Kiro => {
            write_kiro(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Zcode => {
            write_zcode(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Minimax => {
            write_minimax(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::Antigravity => {
            write_antigravity(session, native_id, base_root, out_path, overwrite, dry_run)
        }
        ProviderKind::AntigravityCli => write_antigravity_cli_or_codexhost(
            session,
            native_id,
            base_root,
            out_path,
            overwrite,
            dry_run,
            ProviderKind::AntigravityCli,
        ),
        ProviderKind::CodexhostAntigravity => write_antigravity_cli_or_codexhost(
            session,
            native_id,
            base_root,
            out_path,
            overwrite,
            dry_run,
            ProviderKind::CodexhostAntigravity,
        ),
        ProviderKind::DsBot => {
            write_ds_bot(session, native_id, base_root, out_path, overwrite, dry_run)
        }
    }
}

// ============================================================================
// 1. Claude Code JSONL
// ============================================================================

fn write_claude(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let path = out_path.map(Path::to_path_buf).unwrap_or_else(|| {
        base_root
            .join(claude_project_slug(&session.cwd))
            .join(format!("{native_id}.jsonl"))
    });
    let mut buf = Vec::new();
    let mut prev_uuid: Option<String> = None;

    if let Some(ref title) = session.title {
        let uid = random_uuid();
        push_jsonl_line(
            &mut buf,
            &json!({
                "type": "custom-title",
                "uuid": uid,
                "parentUuid": Value::Null,
                "sessionId": native_id,
                "cwd": session.cwd,
                "customTitle": title,
                "timestamp": rfc3339_ms(session.first_seen_at),
            }),
        )?;
        prev_uuid = Some(uid);
    }

    for (idx, item) in session.items.iter().enumerate() {
        let uid = random_uuid();
        let ts = rfc3339_ms(item.timestamp_ms);
        let is_sidechain = item.subagent_id.is_some();

        if let Some(ref tr) = item.tool_result {
            push_jsonl_line(
                &mut buf,
                &json!({
                    "type": "user",
                    "uuid": uid,
                    "parentUuid": prev_uuid,
                    "sessionId": native_id,
                    "cwd": session.cwd,
                    "isSidechain": is_sidechain,
                    "agentId": item.subagent_id,
                    "timestamp": ts,
                    "message": {
                        "role": "user",
                        "content": [{
                            "type": "tool_result",
                            "tool_use_id": tr.call_id,
                            "content": tr.output,
                            "is_error": tr.is_error,
                        }]
                    }
                }),
            )?;
        } else if item.role == "user" {
            push_jsonl_line(
                &mut buf,
                &json!({
                    "type": "user",
                    "uuid": uid,
                    "parentUuid": prev_uuid,
                    "sessionId": native_id,
                    "cwd": session.cwd,
                    "isSidechain": is_sidechain,
                    "agentId": item.subagent_id,
                    "timestamp": ts,
                    "message": {
                        "role": "user",
                        "content": item.text,
                    }
                }),
            )?;
        } else {
            let mut blocks = Vec::new();
            if item.thinking_text.is_some() || item.thinking_signature.is_some() {
                let mut tb = json!({
                    "type": "thinking",
                    "thinking": item.thinking_text.as_deref().unwrap_or(""),
                });
                if let Some(ref sig) = item.thinking_signature {
                    tb["signature"] = json!(sig);
                }
                blocks.push(tb);
            }
            if !item.text.is_empty() {
                blocks.push(json!({"type": "text", "text": item.text}));
            }
            for tc in &item.tool_calls {
                blocks.push(json!({
                    "type": "tool_use",
                    "id": tc.id,
                    "name": tc.name,
                    "input": tc.arguments,
                }));
            }
            if blocks.is_empty() {
                blocks.push(json!({"type": "text", "text": ""}));
            }
            let mut msg = json!({
                "id": format!("msg_{native_id}_{idx}"),
                "role": "assistant",
                "model": item.model.as_deref().or(session.model.as_deref()).unwrap_or("claude-sonnet-4"),
                "content": blocks,
            });
            if let Some(ref usage) = item.usage {
                msg["usage"] = usage.clone();
            }
            push_jsonl_line(
                &mut buf,
                &json!({
                    "type": "assistant",
                    "uuid": uid,
                    "parentUuid": prev_uuid,
                    "sessionId": native_id,
                    "cwd": session.cwd,
                    "isSidechain": is_sidechain,
                    "agentId": item.subagent_id,
                    "timestamp": ts,
                    "message": msg,
                }),
            )?;
        }
        prev_uuid = Some(uid);
    }

    write_bytes_checked(&path, &buf, overwrite, dry_run)?;
    Ok((path.clone(), vec![path]))
}

// ============================================================================
// 2. Codex CLI JSONL / .jsonl.zst
// ============================================================================

fn codex_complete_turn(
    buf: &mut Vec<u8>, turn: &str, time: u64, message: Option<&str>,
) -> Result<(), WritebackError> {
    push_jsonl_line(buf, &json!({
        "type": "event_msg", "timestamp": rfc3339_ms(time),
        "payload": {"type":"task_complete", "turn_id":turn, "completed_at":time / 1000,
            "last_agent_message":message}
    }))
}

fn write_codex(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let started = rfc3339_ms(session.first_seen_at);
    let path = out_path.map(Path::to_path_buf).unwrap_or_else(|| {
        let day = started[..10].replace('-', "/");
        let stamp = started[..19].replace(':', "-");
        base_root.join(day).join(format!("rollout-{stamp}-{native_id}.jsonl"))
    });
    let mut buf = Vec::new();
    let model = session.model.as_deref().unwrap_or("gpt-5-codex");

    push_jsonl_line(
        &mut buf,
        &json!({
            "type": "session_meta",
            "timestamp": rfc3339_ms(session.first_seen_at),
            "payload": {
                "id": native_id,
                "timestamp": started,
                "originator": "codex_cli_rs",
                "cli_version": "0.0.0",
                "source": "cli",
                "model_provider": "openai",
                "cwd": session.cwd,
                "model": model,
            }
        }),
    )?;
    // Codex rebuilds model history from response_item but populates
    // thread/read and thread/resume turns from the parallel UI event stream.
    let mut turn_id = String::new();
    let mut last_agent_message: Option<&str> = None;
    let mut previous_time = session.first_seen_at;
    for (idx, item) in session.items.iter().enumerate() {
        let ts = rfc3339_ms(item.timestamp_ms);
        if idx == 0 || (item.role == "user" && item.tool_result.is_none()) {
            if idx != 0 {
                codex_complete_turn(&mut buf, &turn_id, previous_time, last_agent_message)?;
            }
            turn_id = random_uuid();
            last_agent_message = None;
            push_jsonl_line(&mut buf, &json!({
                "type": "event_msg", "timestamp": ts,
                "payload": {"type":"task_started", "turn_id":turn_id,
                    "started_at":item.timestamp_ms / 1000, "collaboration_mode_kind":"default"}
            }))?;
            push_jsonl_line(&mut buf, &json!({
                "type":"turn_context", "timestamp":ts,
                "payload":{"turn_id":turn_id, "cwd":session.cwd, "approval_policy":"never",
                    "sandbox_policy":{"type":"read-only"}, "summary":"auto", "model":model}
            }))?;
        }
        previous_time = item.timestamp_ms;
        if item.encrypted_content.is_some() || item.thinking_text.is_some() {
            let mut rp = json!({
                "type": "reasoning",
                "id": format!("rs_{idx}"),
                "summary": [{"type": "summary_text", "text": item.thinking_text.as_deref().unwrap_or("reasoning")}],
            });
            if let Some(ref enc) = item.encrypted_content {
                rp["encrypted_content"] = json!(enc);
            }
            push_jsonl_line(
                &mut buf,
                &json!({
                    "type": "response_item",
                    "timestamp": ts,
                    "payload": rp,
                }),
            )?;
        }

        if let Some(ref tr) = item.tool_result {
            push_jsonl_line(
                &mut buf,
                &json!({
                    "type": "response_item",
                    "timestamp": ts,
                    "payload": {
                        "type": "function_call_output",
                        "call_id": tr.call_id,
                        "output": tr.output,
                    }
                }),
            )?;
        } else if !item.text.is_empty() || item.tool_calls.is_empty() {
            let ctype = if item.role == "user" {
                "input_text"
            } else {
                "output_text"
            };
            push_jsonl_line(
                &mut buf,
                &json!({
                    "type": "response_item",
                    "timestamp": ts,
                    "payload": {
                        "type": "message",
                        "id": format!("msg_{idx}"),
                        "role": if item.role == "user" { "user" } else { "assistant" },
                        "content": [{"type": ctype, "text": item.text}],
                    }
                }),
            )?;
            let payload = if item.role == "user" {
                json!({"type":"user_message", "message":item.text, "images":[],
                    "local_images":[], "text_elements":[]})
            } else {
                last_agent_message = Some(&item.text);
                json!({"type":"agent_message", "message":item.text})
            };
            push_jsonl_line(&mut buf, &json!({
                "type":"event_msg", "timestamp":ts, "payload":payload
            }))?;
        }

        for (tidx, tc) in item.tool_calls.iter().enumerate() {
            let args_str = match &tc.arguments {
                Value::String(s) => s.clone(),
                other => serde_json::to_string(other).unwrap_or_else(|_| "{}".into()),
            };
            push_jsonl_line(
                &mut buf,
                &json!({
                    "type": "response_item",
                    "timestamp": ts,
                    "payload": {
                        "type": "function_call",
                        "id": format!("fc_{idx}_{tidx}"),
                        "call_id": tc.id,
                        "name": tc.name,
                        "arguments": args_str,
                    }
                }),
            )?;
        }
    }

    if !turn_id.is_empty() {
        codex_complete_turn(&mut buf, &turn_id, previous_time, last_agent_message)?;
    }
    let encoded = maybe_zstd_encode(&path, &buf)?;
    write_bytes_checked(&path, &encoded, overwrite, dry_run)?;
    Ok((path.clone(), vec![path]))
}

// ============================================================================
// 3 & 17. Pi / OMP Tree JSONL (preserves thinking.signature + inactive branches)
// ============================================================================

fn write_pi_or_omp(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
    is_omp: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let path = out_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_root.join(format!("{native_id}.jsonl")));
    let mut buf = Vec::new();

    let mut header = json!({
        "type": "session",
        "version": 3,
        "id": native_id,
        "timestamp": rfc3339_ms(session.first_seen_at),
        "cwd": session.cwd,
    });
    if is_omp {
        header["harness"] = json!("omp");
    }
    push_jsonl_line(&mut buf, &header)?;

    let mut root_anchor_id: Option<String> = None;
    if let Some(ref model) = session.model {
        let mid = format!("{native_id}-model");
        push_jsonl_line(
            &mut buf,
            &json!({
                "type": "model_change",
                "id": mid,
                "parentId": Value::Null,
                "timestamp": rfc3339_ms(session.first_seen_at),
                "provider": if is_omp { "omp" } else { "pi" },
                "modelId": model,
            }),
        )?;
        root_anchor_id = Some(mid);
    }

    // Separate active chain and inactive branch items so `compute_active_tree_ids`
    // cleanly marks inactive nodes `visibility: "inactive"` and active nodes `"active"`.
    let active_indices: Vec<usize> = session
        .items
        .iter()
        .enumerate()
        .filter(|(_, i)| i.visibility != "inactive")
        .map(|(idx, _)| idx)
        .collect();
    let inactive_indices: Vec<usize> = session
        .items
        .iter()
        .enumerate()
        .filter(|(_, i)| i.visibility == "inactive")
        .map(|(idx, _)| idx)
        .collect();

    let last_active_node_id = active_indices
        .last()
        .map(|idx| format!("n{idx}"));

    // Emit inactive branch nodes FIRST (branched off root_anchor_id)
    let mut inactive_prev = root_anchor_id.clone();
    for idx in inactive_indices {
        let item = &session.items[idx];
        let node_id = format!("n{idx}");
        let rec = build_pi_node_record(
            item,
            &node_id,
            inactive_prev.as_deref(),
            None,
        );
        push_jsonl_line(&mut buf, &rec)?;
        inactive_prev = Some(node_id);
    }

    // Emit active chain LAST ending at `last_active_node_id` (also carry explicit `leafId`)
    let mut active_prev = root_anchor_id;
    let last_pos = active_indices.len().saturating_sub(1);
    for (pos, idx) in active_indices.into_iter().enumerate() {
        let item = &session.items[idx];
        let node_id = format!("n{idx}");
        let leaf_hint = if pos == last_pos {
            last_active_node_id.as_deref()
        } else {
            None
        };
        let rec = build_pi_node_record(item, &node_id, active_prev.as_deref(), leaf_hint);
        push_jsonl_line(&mut buf, &rec)?;
        active_prev = Some(node_id);
    }

    write_bytes_checked(&path, &buf, overwrite, dry_run)?;
    Ok((path.clone(), vec![path]))
}

fn build_pi_node_record(
    item: &WritebackItem,
    node_id: &str,
    parent_id: Option<&str>,
    leaf_id: Option<&str>,
) -> Value {
    let ts = rfc3339_ms(item.timestamp_ms);
    let mut rec = if let Some(ref tr) = item.tool_result {
        json!({
            "type": "message",
            "id": node_id,
            "parentId": parent_id,
            "timestamp": ts,
            "message": {
                "role": "toolResult",
                "toolCallId": tr.call_id,
                "content": [{"type": "text", "text": tr.output}],
            }
        })
    } else if item.role == "user" {
        json!({
            "type": "message",
            "id": node_id,
            "parentId": parent_id,
            "timestamp": ts,
            "message": {
                "role": "user",
                "content": [{"type": "text", "text": item.text}],
            }
        })
    } else {
        let mut content = Vec::new();
        if item.thinking_text.is_some() || item.thinking_signature.is_some() {
            let mut tb = json!({
                "type": "thinking",
                "thinking": item.thinking_text.as_deref().unwrap_or(""),
            });
            if let Some(ref sig) = item.thinking_signature {
                tb["thinkingSignature"] = json!(sig);
                tb["signature"] = json!(sig);
            }
            content.push(tb);
        }
        for tc in &item.tool_calls {
            content.push(json!({
                "type": "toolCall",
                "id": tc.id,
                "name": tc.name,
                "arguments": tc.arguments,
            }));
        }
        if !item.text.is_empty() || content.is_empty() {
            content.push(json!({"type": "text", "text": item.text}));
        }
        let mut msg = json!({
            "role": "assistant",
            "content": content,
        });
        if let Some(ref m) = item.model {
            msg["model"] = json!(m);
        }
        json!({
            "type": "message",
            "id": node_id,
            "parentId": parent_id,
            "timestamp": ts,
            "message": msg,
        })
    };
    if item.visibility == "inactive" {
        rec["message"]["details"] = json!({"visibility":"inactive"});
    }
    if let Some(leaf) = leaf_id {
        rec["leafId"] = json!(leaf);
    }
    rec
}

// ============================================================================
// 4. Kimi Code multi-artifact directory (`state.json` + `wire.jsonl`)
// ============================================================================

fn write_kimi(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let dir = match out_path {
        Some(p)
            if p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n == "wire.jsonl" || n == "state.json") =>
        {
            p.parent().unwrap_or(base_root).to_path_buf()
        }
        Some(p) => p.to_path_buf(),
        None => base_root.join(kimi_workspace(&session.cwd)).join(native_id),
    };
    let state_path = dir.join("state.json");
    let wire_path = dir.join("agents/main/wire.jsonl");

    let mut agents_map = serde_json::Map::new();
    agents_map.insert("main".into(), json!({"id": "main", "type": "main"}));
    for item in &session.items {
        if let Some(ref sub) = item.subagent_id {
            agents_map.insert(
                sub.clone(),
                json!({"id": sub, "parentAgentId": "main"}),
            );
        }
    }
    let state_doc = json!({
        "id": native_id, "version": 2, "archived": false,
        "clientKind": "cli", "visibility": ["cli"], "custom": {},
        "sessionId": native_id,
        "cwd": session.cwd,
        "title": session.title,
        "model": session.model,
        "createdAt": session.first_seen_at,
        "updatedAt": session.last_updated_at,
        "agents": Value::Object(agents_map),
    });
    let state_bytes =
        serde_json::to_vec_pretty(&state_doc).map_err(|e| WritebackError::Internal(e.to_string()))?;

    let mut wire_buf = Vec::new();
    push_jsonl_line(&mut wire_buf, &json!({
        "type":"metadata", "protocol_version":"1.5", "min_protocol_version":"1.5",
        "created_at": session.first_seen_at,
    }))?;
    for (idx, item) in session.items.iter().enumerate() {
        let ts = item.timestamp_ms;
        if let Some(ref tr) = item.tool_result {
            push_jsonl_line(
                &mut wire_buf,
                &json!({
                    "type": "tool_result",
                    "id": format!("tr_{idx}"),
                    "callId": tr.call_id,
                    "visibility": item.visibility,
                    "timestamp": ts,
                    "output": tr.output,
                    "isError": tr.is_error,
                }),
            )?;
        } else {
            push_jsonl_line(
                &mut wire_buf,
                &json!({
                    "type": "context.append_message",
                    "agentId": "main", "time": ts,
                    "id": format!("m_{idx}"),
                    "visibility": item.visibility,
                    "timestamp": ts,
                    "message": {
                        "id": format!("msg_{idx}"), "role": item.role,
                        "content": [{"type": "text", "text": item.text}], "toolCalls": []
                    }
                }),
            )?;
            for (tidx, tc) in item.tool_calls.iter().enumerate() {
                push_jsonl_line(
                    &mut wire_buf,
                    &json!({
                        "type": "tool_call",
                        "id": format!("tc_{idx}_{tidx}"),
                        "callId": tc.id,
                        "name": tc.name,
                        "arguments": tc.arguments,
                        "visibility": item.visibility,
                        "timestamp": ts,
                    }),
                )?;
            }
        }
    }

    check_file_no_overwrite(&state_path, overwrite)?;
    check_file_no_overwrite(&wire_path, overwrite)?;
    write_bytes_checked(&state_path, &state_bytes, overwrite, dry_run)?;
    write_bytes_checked(&wire_path, &wire_buf, overwrite, dry_run)?;
    Ok((wire_path.clone(), vec![state_path, wire_path]))
}

// ============================================================================
// 5. DeepSeek Harness (DSH V4) JSONL / .jsonl.zstd
// ============================================================================

fn write_deepseek(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let path = out_path.map(Path::to_path_buf).unwrap_or_else(|| {
        base_root.join(dsh_project_key(&session.cwd)).join(dsh_segment(native_id))
            .join("session.v4.jsonl.zstd")
    });
    // The loader reads the header as a single Zstd frame, then appends events.
    // Encoding a whole transcript in one frame is rejected as a corrupt header.
    let mut encoded = Vec::new();
    let mut append = |row: Value| -> Result<(), WritebackError> {
        let mut line = Vec::new();
        push_jsonl_line(&mut line, &row)?;
        encoded.extend(maybe_zstd_encode(&path, &line)?);
        Ok(())
    };
    append(json!({
        "type": "session", "version": 4, "id": native_id, "cwd": session.cwd,
        "createdAt": session.first_seen_at, "isSeeded": false, "delegationDepth": 0,
    }))?;
    let mut seq = 0;
    let mut event = |kind: &str, time: u64, data: Value, visibility: &str| {
        let mut row = json!({"type":kind, "seq":seq, "time":time, "data":data});
        if visibility == "inactive" {
            row["visibility"] = json!("inactive");
        }
        if matches!(kind, "user/message" | "assistant/message" | "tool/result") {
            row["surfaceOp"] = json!("append");
        }
        seq += 1;
        append(row)
    };
    let step = json!({"turn": 1, "step": 1});
    event("turn/start", session.first_seen_at, json!({"turn":1}), "active")?;
    event("step/start", session.first_seen_at, step.clone(), "active")?;
    for item in &session.items {
        let ts = item.timestamp_ms;
        let vis = item.visibility.as_str();
        let text = json!([{"type":"text", "text":item.text}]);
        if let Some(ref tr) = item.tool_result {
            event("tool/result", ts, json!({
                "turn":1, "step":1, "callId":tr.call_id, "output":tr.output, "isError":tr.is_error,
                "message":{"id":random_uuid(), "role":"tool", "toolCallId":tr.call_id, "source":{"kind":"tool", "callId":tr.call_id},
                    "content":[{"type":"tool_result","toolCallId":tr.call_id,"content":tr.output,"isError":tr.is_error}]}
            }), vis)?;
        } else if item.role == "user" {
            event("user/message", ts, json!({
                "id":random_uuid(), "role":"user", "source":{"kind":"user"}, "content":text
            }), vis)?;
        } else {
            event("assistant/message", ts, json!({
                "turn":1, "step":1, "stream":[],
                "message":{"id":random_uuid(), "role":"assistant", "content":text,
                    "source":{"kind":"model", "provider":session.source_provider, "model":item.model.as_deref().or(session.model.as_deref()).unwrap_or("unknown")}}
            }), vis)?;
            for tc in &item.tool_calls {
                event("tool/call", ts, json!({"turn":1,"step":1,"callId":tc.id,
                    "name":tc.name,"arguments":tc.arguments}), vis)?;
            }
        }
    }
    event("step/end", session.last_updated_at, step, "active")?;
    event("turn/end", session.last_updated_at, json!({"turn":1,"reason":{"kind":"completed"}}), "active")?;
    write_bytes_checked(&path, &encoded, overwrite, dry_run)?;
    Ok((path.clone(), vec![path]))
}

// ============================================================================
// SQLite target helper (ensures overwrite=false never overwrites an existing session row)
// ============================================================================

// A concurrent SQLite commit can remove its journal between our metadata and
// canonicalization checks. Hold a per-destination stripe through connection
// close, including dry-run readers. BEGIN IMMEDIATE still arbitrates with
// independent processes. The fixed set keeps lock memory bounded.
struct SqliteTarget {
    connection: Connection,
    _guard: std::sync::MutexGuard<'static, ()>,
}

impl std::ops::Deref for SqliteTarget {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        &self.connection
    }
}

fn open_or_check_sqlite_target(
    db_path: &Path,
    table: &str,
    id_column: &str,
    native_id: &str,
    overwrite: bool,
    dry_run: bool,
) -> Result<Option<SqliteTarget>, WritebackError> {
    use rusqlite::OpenFlags;
    use std::hash::{DefaultHasher, Hash, Hasher};
    use std::sync::Mutex;
    static LOCKS: [Mutex<()>; 64] = [const { Mutex::new(()) }; 64];

    let db_path = checked_path(db_path)?;
    let mut hash = DefaultHasher::new();
    db_path.hash(&mut hash);
    let guard = LOCKS[hash.finish() as usize % LOCKS.len()]
        .lock()
        .map_err(|_| WritebackError::Internal("SQLite destination lock poisoned".into()))?;
    for suffix in ["-wal", "-journal", "-shm"] {
        let mut sidecar = db_path.as_os_str().to_owned();
        sidecar.push(suffix);
        checked_path(Path::new(&sidecar))?;
    }
    if !db_path.try_exists().map_err(io_error)? {
        if dry_run {
            return Ok(None);
        }
        prepare_parent(&db_path)?;
        if let Err(e) = private_file(&db_path) {
            if e.kind() != io::ErrorKind::AlreadyExists {
                return Err(io_error(e));
            }
        }
    }
    let mode = if dry_run {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let sql_error =
        |e: rusqlite::Error| WritebackError::Internal(format!("sqlite {}: {e}", db_path.display()));
    let conn = Connection::open_with_flags(&db_path, mode | OpenFlags::SQLITE_OPEN_NOFOLLOW)
        .map_err(sql_error)?;
    if !dry_run {
        // Keep this transaction open through schema creation and all inserts.
        // Connection drop rolls back every early return.
        conn.execute_batch("BEGIN IMMEDIATE").map_err(sql_error)?;
    }
    let has_table: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [table],
            |row| row.get(0),
        )
        .map_err(sql_error)?;
    if has_table && !overwrite {
        let exists: bool = conn
            .query_row(
                &format!(r#"SELECT EXISTS(SELECT 1 FROM "{table}" WHERE "{id_column}"=?1)"#),
                [native_id],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        if exists {
            return Err(WritebackError::Conflict(format!(
                "SQLite session '{native_id}' already exists in {}",
                db_path.display()
            )));
        }
    }
    Ok((!dry_run).then_some(SqliteTarget {
        connection: conn,
        _guard: guard,
    }))
}

// ============================================================================
// 6. Dimagent SQLite (`dimcode.sqlite`)
// ============================================================================

fn write_dimagent(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let db_path = out_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_root.join("dimcode.sqlite"));
    let Some(conn) = open_or_check_sqlite_target(
        &db_path,
        "sessions",
        "sessionId",
        native_id,
        overwrite,
        dry_run,
    )?
    else {
        return Ok((db_path.clone(), vec![db_path]));
    };

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sessions(
           sessionId TEXT PRIMARY KEY,
           cwd TEXT,
           title TEXT,
           status TEXT,
           version INTEGER,
           createdAt INTEGER,
           updatedAt INTEGER
         );
         CREATE TABLE IF NOT EXISTS session_states(
           sessionId TEXT PRIMARY KEY,
           selectedProviderId TEXT,
           selectedModelId TEXT
         );
         CREATE TABLE IF NOT EXISTS messages(
           messageId TEXT PRIMARY KEY,
           sessionId TEXT NOT NULL,
           orderKey INTEGER NOT NULL,
           role TEXT NOT NULL,
           parts TEXT NOT NULL,
           attachments TEXT,
           toolMetadata TEXT,
           metadata TEXT,
           createdAt INTEGER,
           updatedAt INTEGER
         );",
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;

    let tx = &conn;
    if overwrite {
        tx.execute("DELETE FROM messages WHERE sessionId=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        tx.execute("DELETE FROM session_states WHERE sessionId=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        tx.execute("DELETE FROM sessions WHERE sessionId=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
    }
    tx.execute(
        "INSERT INTO sessions(sessionId, cwd, title, status, version, createdAt, updatedAt) VALUES(?1,?2,?3,'active',2,?4,?5)",
        params![
            native_id,
            session.cwd,
            session.title,
            session.first_seen_at as i64,
            session.last_updated_at as i64
        ],
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;
    tx.execute(
        "INSERT INTO session_states(sessionId, selectedProviderId, selectedModelId) VALUES(?1,'dimagent',?2)",
        params![native_id, session.model],
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;

    for (idx, item) in session.items.iter().enumerate() {
        let mid = format!("{native_id}:m{idx}");
        let (role, parts) = if let Some(ref tr) = item.tool_result {
            (
                "tool_result",
                json!([{"type": "tool_result", "tool_use_id": tr.call_id, "text": tr.output}]),
            )
        } else {
            let mut arr = Vec::new();
            if !item.text.is_empty() {
                arr.push(json!({"type": "text", "text": item.text}));
            }
            for tc in &item.tool_calls {
                arr.push(json!({
                    "type": "tool_use",
                    "id": tc.id,
                    "name": tc.name,
                    "input": tc.arguments,
                }));
            }
            (item.role.as_str(), Value::Array(arr))
        };
        tx.execute(
            "INSERT INTO messages(messageId, sessionId, orderKey, role, parts, attachments, toolMetadata, metadata, createdAt, updatedAt)
             VALUES(?1,?2,?3,?4,?5,'[]','{}',?6,?7,?7)",
            params![
                mid,
                native_id,
                idx as i64,
                role,
                parts.to_string(),
                json!({"model": item.model, "visibility": item.visibility}).to_string(),
                item.timestamp_ms as i64
            ],
        )
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
    }
    tx.execute_batch("COMMIT")
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
    Ok((db_path.clone(), vec![db_path]))
}

// ============================================================================
// 7. OpenCode V2 SQLite (`opencode.db`, preserves inactive via `reverted`)
// ============================================================================

fn write_opencode_json(
    session: &WritebackSession,
    id: &str,
    root: &Path,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let storage = root.join("storage");
    let primary = storage.join("session/global").join(format!("{id}.json"));
    let mut docs = Vec::new();
    let suffix = hex::encode(Sha256::digest(id.as_bytes()));
    let mut parent = None;
    for (idx, item) in session.items.iter().enumerate() {
        if item.visibility == "inactive" { continue; }
        let mid = format!("msg_{idx:08x}{}", &suffix[..18]);
        let pid = format!("prt_{idx:08x}{}", &suffix[..18]);
        let mut info = json!({
            "id":mid, "sessionID":id, "role":item.role, "agent":"build",
            "time":{"created":item.timestamp_ms}
        });
        if item.role == "user" {
            parent = Some(mid.clone());
        } else {
            info["role"] = json!("assistant");
            info["parentID"] = json!(parent);
            info["mode"] = json!("build");
            info["modelID"] = json!(item.model.as_deref().or(session.model.as_deref()).unwrap_or("unknown"));
            info["providerID"] = json!(session.source_provider);
            info["path"] = json!({"cwd":session.cwd,"root":session.cwd});
            info["cost"] = json!(0);
            info["tokens"] = json!({"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}});
            info["finish"] = json!("stop");
        }
        let mut text = item.text.clone();
        for tool in &item.tool_calls {
            text.push_str(&format!("\n{} {} {}", tool.id, tool.name, tool.arguments));
        }
        if let Some(ref result) = item.tool_result {
            text.push_str(&format!("\n{} {}", result.call_id, result.output));
        }
        docs.push((storage.join("message").join(id).join(format!("{mid}.json")), info));
        docs.push((storage.join("part").join(&mid).join(format!("{pid}.json")),
            json!({"type":"text","text":text,"id":pid,"messageID":mid,"sessionID":id})));
    }
    // Publish the discoverable record last.
    docs.push((primary.clone(), json!({
        "id":id, "slug":"usl", "projectID":"global", "directory":session.cwd,
        "title":session.title.as_deref().unwrap_or("USL"), "version":"1.1.53",
        "time":{"created":session.first_seen_at,"updated":session.last_updated_at}
    })));
    let mut paths = Vec::new();
    for (path, doc) in docs {
        write_bytes_checked(&path, doc.to_string().as_bytes(), overwrite, dry_run)?;
        paths.push(path);
    }
    Ok((primary, paths))
}

fn write_opencode(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let db_path = out_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_root.join("opencode.db"));
    let Some(conn) =
        open_or_check_sqlite_target(&db_path, "session", "id", native_id, overwrite, dry_run)?
    else {
        return Ok((db_path.clone(), vec![db_path]));
    };

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS session(
           id TEXT PRIMARY KEY,
           directory TEXT,
           title TEXT,
           parent_id TEXT,
           revert TEXT,
           time_created INTEGER,
           time_updated INTEGER
         );
         CREATE TABLE IF NOT EXISTS message(
           id TEXT PRIMARY KEY,
           session_id TEXT NOT NULL,
           role TEXT,
           data TEXT NOT NULL,
           reverted INTEGER NOT NULL DEFAULT 0,
           time_created INTEGER,
           time_updated INTEGER
         );
         CREATE TABLE IF NOT EXISTS part(
           id TEXT PRIMARY KEY,
           message_id TEXT NOT NULL,
           session_id TEXT NOT NULL,
           data TEXT NOT NULL,
           time_created INTEGER
         );",
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;

    let tx = &conn;
    if overwrite {
        tx.execute("DELETE FROM part WHERE session_id=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        tx.execute("DELETE FROM message WHERE session_id=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        tx.execute("DELETE FROM session WHERE id=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
    }
    tx.execute(
        "INSERT INTO session(id, directory, title, parent_id, revert, time_created, time_updated) VALUES(?1,?2,?3,NULL,NULL,?4,?5)",
        params![
            native_id,
            session.cwd,
            session.title,
            session.first_seen_at as i64,
            session.last_updated_at as i64
        ],
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;

    for (idx, item) in session.items.iter().enumerate() {
        let mid = format!("{native_id}:msg:{idx}");
        let reverted = item.visibility == "inactive";
        let role = if item.tool_result.is_some() {
            "tool"
        } else {
            item.role.as_str()
        };
        let msg_data = json!({
            "role": role,
            "modelID": item.model.as_deref().or(session.model.as_deref()),
            "reverted": reverted,
        });
        tx.execute(
            "INSERT INTO message(id, session_id, role, data, reverted, time_created, time_updated) VALUES(?1,?2,?3,?4,?5,?6,?6)",
            params![
                mid,
                native_id,
                role,
                msg_data.to_string(),
                if reverted { 1i64 } else { 0i64 },
                item.timestamp_ms as i64
            ],
        )
        .map_err(|e| WritebackError::Internal(e.to_string()))?;

        let mut p_idx = 0usize;
        if !item.text.is_empty() {
            tx.execute(
                "INSERT INTO part(id, message_id, session_id, data, time_created) VALUES(?1,?2,?3,?4,?5)",
                params![
                    format!("{mid}:p{p_idx}"),
                    mid,
                    native_id,
                    json!({"type": "text", "text": item.text}).to_string(),
                    item.timestamp_ms as i64
                ],
            )
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
            p_idx += 1;
        }
        for tc in &item.tool_calls {
            tx.execute(
                "INSERT INTO part(id, message_id, session_id, data, time_created) VALUES(?1,?2,?3,?4,?5)",
                params![
                    format!("{mid}:p{p_idx}"),
                    mid,
                    native_id,
                    json!({"type": "tool", "callID": tc.id, "tool": tc.name, "state": {"status": "completed", "input": tc.arguments}}).to_string(),
                    item.timestamp_ms as i64
                ],
            )
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
            p_idx += 1;
        }
        if let Some(ref tr) = item.tool_result {
            tx.execute(
                "INSERT INTO part(id, message_id, session_id, data, time_created) VALUES(?1,?2,?3,?4,?5)",
                params![
                    format!("{mid}:p{p_idx}"),
                    mid,
                    native_id,
                    json!({"type": "tool", "callID": tr.call_id, "tool": tr.name.as_deref().unwrap_or("tool"), "state": {"status": "completed", "output": tr.output}}).to_string(),
                    item.timestamp_ms as i64
                ],
            )
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        }
    }
    tx.execute_batch("COMMIT")
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
    Ok((db_path.clone(), vec![db_path]))
}

// ============================================================================
// 8. GitHub Copilot (VS Code `chatSessions/<id>.json` or Chronicle `session-store.db`)
// ============================================================================

fn write_copilot(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let is_sqlite = out_path.is_some_and(|p| {
        let lower = p.to_string_lossy().to_ascii_lowercase();
        lower.ends_with(".db") || lower.ends_with(".sqlite") || lower.ends_with(".sqlite3")
    });
    if is_sqlite {
        let db_path = out_path.unwrap().to_path_buf();
        let Some(conn) =
            open_or_check_sqlite_target(&db_path, "sessions", "id", native_id, overwrite, dry_run)?
        else {
            return Ok((db_path.clone(), vec![db_path]));
        };
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, cwd TEXT, summary TEXT, created_at INTEGER, updated_at INTEGER);
             CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT, content TEXT, timestamp INTEGER);",
        )
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
        let tx = &conn;
        if overwrite {
            tx.execute("DELETE FROM messages WHERE session_id=?1", [native_id])
                .map_err(|e| WritebackError::Internal(e.to_string()))?;
            tx.execute("DELETE FROM sessions WHERE id=?1", [native_id])
                .map_err(|e| WritebackError::Internal(e.to_string()))?;
        }
        tx.execute(
            "INSERT INTO sessions(id, cwd, summary, created_at, updated_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                native_id,
                session.cwd,
                session.title,
                session.first_seen_at as i64,
                session.last_updated_at as i64
            ],
        )
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
        for (idx, item) in session.items.iter().enumerate() {
            let content = if let Some(ref tr) = item.tool_result {
                json!([{"type": "tool_result", "tool_use_id":tr.call_id, "content": tr.output, "is_error":tr.is_error}])
            } else {
                let mut arr = vec![json!({"type": "text", "text": item.text})];
                for tc in &item.tool_calls {
                    arr.push(json!({"type": "tool_use", "id": tc.id, "name": tc.name, "input": tc.arguments}));
                }
                Value::Array(arr)
            };
            tx.execute(
                "INSERT INTO messages(id, session_id, role, content, timestamp) VALUES(?1,?2,?3,?4,?5)",
                params![
                    format!("{native_id}:m{idx}"),
                    native_id,
                    item.role,
                    content.to_string(),
                    item.timestamp_ms as i64
                ],
            )
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        }
        tx.execute_batch("COMMIT")
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        return Ok((db_path.clone(), vec![db_path]));
    }

    let path = out_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_root.join("chatSessions").join(format!("{native_id}.json")));

    // Group items into Copilot `requests` turns
    let mut requests = Vec::new();
    let mut cur_user: Option<(String, u64)> = None;
    let mut cur_resp_parts: Vec<Value> = Vec::new();
    let mut cur_tools: Vec<Value> = Vec::new();

    let flush_req = |requests: &mut Vec<Value>,
                     cur_user: &mut Option<(String, u64)>,
                     cur_resp_parts: &mut Vec<Value>,
                     cur_tools: &mut Vec<Value>| {
        if let Some((utext, ts)) = cur_user.take() {
            let ridx = requests.len();
            requests.push(json!({
                "requestId": format!("{native_id}-req-{ridx}"),
                "timestamp": ts,
                "message": {"text": utext},
                "response": std::mem::take(cur_resp_parts),
                "result": {"tools": std::mem::take(cur_tools)},
            }));
        }
    };

    for item in session
        .items
        .iter()
        .filter(|item| item.visibility != "inactive")
    {
        if item.role == "user" && item.tool_result.is_none() {
            flush_req(
                &mut requests,
                &mut cur_user,
                &mut cur_resp_parts,
                &mut cur_tools,
            );
            cur_user = Some((item.text.clone(), item.timestamp_ms));
        } else {
            if cur_user.is_none() {
                cur_user = Some((String::new(), item.timestamp_ms));
            }
            if !item.text.is_empty() {
                cur_resp_parts.push(json!({"value": item.text}));
            }
            for tc in &item.tool_calls {
                cur_resp_parts.push(json!({"value": format!("[tool:{}]", tc.name)}));
                cur_tools.push(json!({"id": tc.id, "name": tc.name, "arguments": tc.arguments}));
            }
            if let Some(ref tr) = item.tool_result {
                cur_resp_parts.push(json!({"value": tr.output}));
                cur_tools.push(json!({"callId": tr.call_id, "output": tr.output}));
            }
        }
    }
    flush_req(&mut requests, &mut cur_user, &mut cur_resp_parts, &mut cur_tools);

    let doc = json!({
        "sessionId": native_id,
        "customTitle": session.title,
        "workspace": {"uri": session.cwd},
        "creationDate": session.first_seen_at,
        "requesterUsername": "user",
        "responderUsername": "copilot",
        "requests": requests,
        "messages": conversation_messages(session, native_id),
    });
    let bytes =
        serde_json::to_vec_pretty(&doc).map_err(|e| WritebackError::Internal(e.to_string()))?;
    write_bytes_checked(&path, &bytes, overwrite, dry_run)?;
    Ok((path.clone(), vec![path]))
}

// ============================================================================
// 9. Devin CLI SQLite (`sessions.db`, preserves inactive branches via head_id/reverted)
// ============================================================================

fn write_devin(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let db_path = out_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_root.join("sessions.db"));
    let Some(conn) =
        open_or_check_sqlite_target(&db_path, "sessions", "id", native_id, overwrite, dry_run)?
    else {
        return Ok((db_path.clone(), vec![db_path]));
    };

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sessions(
           id TEXT PRIMARY KEY,
           cwd TEXT,
           title TEXT,
           head_id TEXT,
           created_at INTEGER,
           updated_at INTEGER
         );
         CREATE TABLE IF NOT EXISTS messages(
           id TEXT PRIMARY KEY,
           session_id TEXT NOT NULL,
           parent_id TEXT,
           role TEXT NOT NULL,
           content TEXT NOT NULL,
           reverted INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER
         );",
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;

    let tx = &conn;
    if overwrite {
        tx.execute("DELETE FROM messages WHERE session_id=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        tx.execute("DELETE FROM sessions WHERE id=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
    }

    let mut last_active_id: Option<String> = None;
    let mut last_inactive_id: Option<String> = None;
    let mut rows_to_insert = Vec::new();
    for (idx, item) in session.items.iter().enumerate() {
        let mid = format!("{native_id}:n{idx}");
        let is_inactive = item.visibility == "inactive";
        let parent_id = if is_inactive {
            last_inactive_id.clone()
        } else {
            last_active_id.clone()
        };
        if is_inactive {
            last_inactive_id = Some(mid.clone());
        } else {
            last_active_id = Some(mid.clone());
        }
        let (role, content) = if let Some(ref tr) = item.tool_result {
            (
                "tool_result",
                json!([{"type": "tool_result", "tool_use_id":tr.call_id, "content": tr.output, "is_error":tr.is_error}]),
            )
        } else if !item.tool_calls.is_empty() && item.text.is_empty() {
            (
                "tool_call",
                Value::Array(
                    item.tool_calls
                        .iter()
                        .map(|tc| json!({"type": "tool_use", "id": tc.id, "name": tc.name, "input": tc.arguments}))
                        .collect(),
                ),
            )
        } else {
            let mut arr = vec![json!({"type": "text", "text": item.text})];
            for tc in &item.tool_calls {
                arr.push(json!({"type": "tool_use", "id": tc.id, "name": tc.name, "input": tc.arguments}));
            }
            (item.role.as_str(), Value::Array(arr))
        };
        rows_to_insert.push((
            mid,
            parent_id,
            role.to_owned(),
            content.to_string(),
            if is_inactive { 1i64 } else { 0i64 },
            item.timestamp_ms as i64,
        ));
    }

    tx.execute(
        "INSERT INTO sessions(id, cwd, title, head_id, created_at, updated_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            native_id,
            session.cwd,
            session.title,
            last_active_id,
            session.first_seen_at as i64,
            session.last_updated_at as i64
        ],
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;

    for (mid, pid, role, content, rev, ts) in rows_to_insert {
        tx.execute(
            "INSERT INTO messages(id, session_id, parent_id, role, content, reverted, created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![mid, native_id, pid, role, content, rev, ts],
        )
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
    }
    tx.execute_batch("COMMIT")
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
    Ok((db_path.clone(), vec![db_path]))
}

// ============================================================================
// 10. Hermes Agent SQLite (`state.db`, preserves inactive via compacted/reverted)
// ============================================================================

fn write_hermes(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let db_path = out_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_root.join("state.db"));
    let Some(conn) =
        open_or_check_sqlite_target(&db_path, "sessions", "id", native_id, overwrite, dry_run)?
    else {
        return Ok((db_path.clone(), vec![db_path]));
    };

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sessions(
           id TEXT PRIMARY KEY,
           cwd TEXT,
           title TEXT,
           model TEXT,
           source TEXT,
           created_at INTEGER,
           updated_at INTEGER
         );
         CREATE TABLE IF NOT EXISTS messages(
           id TEXT PRIMARY KEY,
           session_id TEXT NOT NULL,
           role TEXT NOT NULL,
           content TEXT NOT NULL,
           tool_calls TEXT,
           compacted INTEGER NOT NULL DEFAULT 0,
           reverted INTEGER NOT NULL DEFAULT 0,
           active INTEGER NOT NULL DEFAULT 1,
           timestamp INTEGER
         );
         CREATE TABLE IF NOT EXISTS compactions(
           id TEXT PRIMARY KEY,
           session_id TEXT NOT NULL,
           summary TEXT,
           created_at INTEGER
         );",
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;

    let tx = &conn;
    if overwrite {
        tx.execute("DELETE FROM compactions WHERE session_id=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        tx.execute("DELETE FROM messages WHERE session_id=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        tx.execute("DELETE FROM sessions WHERE id=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
    }
    tx.execute(
        "INSERT INTO sessions(id, cwd, title, model, source, created_at, updated_at) VALUES(?1,?2,?3,?4,'usl',?5,?6)",
        params![
            native_id,
            session.cwd,
            session.title,
            session.model,
            session.first_seen_at as i64,
            session.last_updated_at as i64
        ],
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;

    for (idx, item) in session.items.iter().enumerate() {
        let mid = format!("{native_id}:h{idx}");
        let is_inactive = item.visibility == "inactive";
        let role = if item.tool_result.is_some() {
            "tool"
        } else {
            item.role.as_str()
        };
        let content = if let Some(ref tr) = item.tool_result {
            json!([{"type": "tool_result", "tool_use_id":tr.call_id, "content": tr.output, "is_error":tr.is_error}])
        } else {
            json!([{"type": "text", "text": item.text}])
        };
        let tc_json = if item.tool_calls.is_empty() {
            None
        } else {
            Some(
                Value::Array(
                    item.tool_calls
                        .iter()
                        .map(|tc| json!({"id": tc.id, "name": tc.name, "arguments": tc.arguments}))
                        .collect(),
                )
                .to_string(),
            )
        };
        tx.execute(
            "INSERT INTO messages(id, session_id, role, content, tool_calls, compacted, reverted, active, timestamp)
             VALUES(?1,?2,?3,?4,?5,?6,0,?7,?8)",
            params![
                mid,
                native_id,
                role,
                content.to_string(),
                tc_json,
                if is_inactive { 1i64 } else { 0i64 },
                if is_inactive { 0i64 } else { 1i64 },
                item.timestamp_ms as i64
            ],
        )
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
    }
    tx.execute_batch("COMMIT")
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
    Ok((db_path.clone(), vec![db_path]))
}

// ============================================================================
// 11. Kiro (JSON or `data.sqlite3`)
// ============================================================================

fn conversation_messages(session: &WritebackSession, native_id: &str) -> Vec<Value> {
    session.items.iter().enumerate().map(|(idx, item)| {
            if let Some(ref tr) = item.tool_result {
                json!({
                    "id": format!("{native_id}:m{idx}"),
                    "visibility": item.visibility,
                    "role": "tool",
                    "toolCallId": tr.call_id,
                    "timestamp": item.timestamp_ms,
                    "content": [{"type": "tool_result", "tool_use_id":tr.call_id, "content":tr.output, "is_error":tr.is_error}],
                })
            } else {
                let mut content = Vec::new();
                if !item.text.is_empty() {
                    content.push(json!({"type": "text", "text": item.text}));
                }
                for tc in &item.tool_calls {
                    content.push(json!({"type": "tool_use", "id": tc.id, "name": tc.name, "input": tc.arguments}));
                }
                json!({
                    "id": format!("{native_id}:m{idx}"),
                    "visibility": item.visibility,
                    "role": item.role,
                    "timestamp": item.timestamp_ms,
                    "content": content,
                })
            }
        })
        .collect()
}

fn write_kiro(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let is_sqlite = out_path.is_some_and(|p| {
        let lower = p.to_string_lossy().to_ascii_lowercase();
        lower.ends_with(".sqlite3") || lower.ends_with(".sqlite") || lower.ends_with(".db")
    });
    let messages = conversation_messages(session, native_id);
    if is_sqlite {
        let db_path = out_path.unwrap().to_path_buf();
        let Some(conn) = open_or_check_sqlite_target(
            &db_path,
            "conversations_v2",
            "conversation_id",
            native_id,
            overwrite,
            dry_run,
        )?
        else {
            return Ok((db_path.clone(), vec![db_path]));
        };
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS conversations_v2(
               key TEXT,
               conversation_id TEXT PRIMARY KEY,
               value TEXT NOT NULL,
               created_at INTEGER,
               updated_at INTEGER
             );",
        )
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
        let tx = &conn;
        if overwrite {
            tx.execute(
                "DELETE FROM conversations_v2 WHERE conversation_id=?1",
                [native_id],
            )
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        }
        let val = json!({
            "conversation_id": native_id,
            "title": session.title,
            "messages": messages,
        });
        tx.execute(
            "INSERT INTO conversations_v2(key, conversation_id, value, created_at, updated_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                session.cwd,
                native_id,
                val.to_string(),
                session.first_seen_at as i64,
                session.last_updated_at as i64
            ],
        )
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
        tx.execute_batch("COMMIT")
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        return Ok((db_path.clone(), vec![db_path]));
    }

    let path = out_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_root.join(format!("{native_id}.json")));
    let doc = json!({
        "conversation_id": native_id,
        "cwd": session.cwd,
        "title": session.title,
        "createdAt": session.first_seen_at,
        "messages": messages,
    });
    let bytes =
        serde_json::to_vec_pretty(&doc).map_err(|e| WritebackError::Internal(e.to_string()))?;
    write_bytes_checked(&path, &bytes, overwrite, dry_run)?;
    Ok((path.clone(), vec![path]))
}

// ============================================================================
// 12. ZCode SQLite (`db.sqlite`, preserves inactive branches via rewound/head_message_id)
// ============================================================================

fn write_zcode(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let db_path = out_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_root.join("db.sqlite"));
    let Some(conn) =
        open_or_check_sqlite_target(&db_path, "sessions", "id", native_id, overwrite, dry_run)?
    else {
        return Ok((db_path.clone(), vec![db_path]));
    };

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sessions(
           id TEXT PRIMARY KEY,
           cwd TEXT,
           title TEXT,
           head_message_id TEXT,
           created_at INTEGER,
           updated_at INTEGER
         );
         CREATE TABLE IF NOT EXISTS messages(
           id TEXT PRIMARY KEY,
           session_id TEXT NOT NULL,
           parent_id TEXT,
           role TEXT NOT NULL,
           content TEXT NOT NULL,
           rewound INTEGER NOT NULL DEFAULT 0,
           active INTEGER NOT NULL DEFAULT 1,
           created_at INTEGER
         );",
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;

    let tx = &conn;
    if overwrite {
        tx.execute("DELETE FROM messages WHERE session_id=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
        tx.execute("DELETE FROM sessions WHERE id=?1", [native_id])
            .map_err(|e| WritebackError::Internal(e.to_string()))?;
    }

    let mut last_active: Option<String> = None;
    let mut last_inactive: Option<String> = None;
    let mut rows_to_insert = Vec::new();
    for (idx, item) in session.items.iter().enumerate() {
        let mid = format!("{native_id}:z{idx}");
        let is_inactive = item.visibility == "inactive";
        let parent_id = if is_inactive {
            last_inactive.clone()
        } else {
            last_active.clone()
        };
        if is_inactive {
            last_inactive = Some(mid.clone());
        } else {
            last_active = Some(mid.clone());
        }
        let (role, content) = if let Some(ref tr) = item.tool_result {
            (
                "tool",
                json!([{"type": "tool_result", "tool_use_id":tr.call_id, "content": tr.output, "is_error":tr.is_error}]),
            )
        } else {
            let mut arr = vec![json!({"type": "text", "text": item.text})];
            for tc in &item.tool_calls {
                arr.push(json!({"type": "tool_use", "id": tc.id, "name": tc.name, "input": tc.arguments}));
            }
            (item.role.as_str(), Value::Array(arr))
        };
        rows_to_insert.push((
            mid,
            parent_id,
            role.to_owned(),
            content.to_string(),
            if is_inactive { 1i64 } else { 0i64 },
            if is_inactive { 0i64 } else { 1i64 },
            item.timestamp_ms as i64,
        ));
    }

    tx.execute(
        "INSERT INTO sessions(id, cwd, title, head_message_id, created_at, updated_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            native_id,
            session.cwd,
            session.title,
            last_active,
            session.first_seen_at as i64,
            session.last_updated_at as i64
        ],
    )
    .map_err(|e| WritebackError::Internal(e.to_string()))?;

    for (mid, pid, role, content, rewound, active, ts) in rows_to_insert {
        tx.execute(
            "INSERT INTO messages(id, session_id, parent_id, role, content, rewound, active, created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![mid, native_id, pid, role, content, rewound, active, ts],
        )
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
    }
    tx.execute_batch("COMMIT")
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
    Ok((db_path.clone(), vec![db_path]))
}

// ============================================================================
// 13. MiniMax multi-artifact (`session.jsonl` + `metadata.json` + `snapshots/0001.json.zst`)
// ============================================================================

fn write_minimax(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let dir = match out_path {
        Some(p)
            if p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n == "session.jsonl" || n == "metadata.json") =>
        {
            p.parent().unwrap_or(base_root).to_path_buf()
        }
        Some(p) => p.to_path_buf(),
        None => base_root.join(native_id),
    };
    let log_path = dir.join("session.jsonl");
    let meta_path = dir.join("metadata.json");
    let snap_path = dir.join("snapshots").join("0001.json.zst");

    let mut log_buf = Vec::new();
    let mut snap_messages = Vec::new();
    for (idx, item) in session.items.iter().enumerate() {
        let rec = if let Some(ref tr) = item.tool_result {
            json!({
                "type": "tool_result",
                "id": format!("{native_id}:mm{idx}"),
                "sessionId": native_id,
                "cwd": session.cwd,
                "role": "tool",
                "toolCallId": tr.call_id,
                "content": [{"type":"tool_result", "tool_use_id":tr.call_id, "content":tr.output,"is_error":tr.is_error}],
                "timestamp": item.timestamp_ms,
            })
        } else {
            let mut content = Vec::new();
            if !item.text.is_empty() {
                content.push(json!({"type": "text", "text": item.text}));
            }
            for tc in &item.tool_calls {
                content.push(json!({"type": "tool_use", "id": tc.id, "name": tc.name, "input": tc.arguments}));
            }
            json!({
                "type": "message",
                "id": format!("{native_id}:mm{idx}"),
                "sessionId": native_id,
                "cwd": session.cwd,
                "title": session.title,
                "role": item.role,
                "content": content,
                "timestamp": item.timestamp_ms,
            })
        };
        if item.visibility == "inactive" {
            snap_messages.push(rec);
        } else {
            push_jsonl_line(&mut log_buf, &rec)?;
        }
    }

    let meta_line = format!(
        "{}\n",
        json!({
            "type": "session",
            "sessionId": native_id,
            "cwd": session.cwd,
            "title": session.title,
            "model": session.model,
            "timestamp": session.first_seen_at,
        })
    );
    let snap_doc = json!({
        "sessionId": native_id,
        "cwd": session.cwd,
        "title": session.title,
        "timestamp": session.first_seen_at,
        "snapshot": { "messages": snap_messages }
    });
    let snap_plain =
        serde_json::to_vec(&snap_doc).map_err(|e| WritebackError::Internal(e.to_string()))?;
    let snap_zst =
        zstd::bulk::compress(&snap_plain, 3).map_err(|e| WritebackError::Internal(e.to_string()))?;

    check_file_no_overwrite(&log_path, overwrite)?;
    check_file_no_overwrite(&meta_path, overwrite)?;
    check_file_no_overwrite(&snap_path, overwrite)?;
    write_bytes_checked(&log_path, &log_buf, overwrite, dry_run)?;
    write_bytes_checked(&meta_path, meta_line.as_bytes(), overwrite, dry_run)?;
    write_bytes_checked(&snap_path, &snap_zst, overwrite, dry_run)?;
    Ok((log_path.clone(), vec![log_path, meta_path, snap_path]))
}

// ============================================================================
// 14. Antigravity IDE (`brain/<id>/.system_generated/logs/transcript.jsonl` + `metadata.json`)
// ============================================================================

fn write_antigravity(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let transcript_path = match out_path {
        Some(p)
            if p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with(".jsonl")) =>
        {
            p.to_path_buf()
        }
        Some(p) => p
            .join("brain")
            .join(native_id)
            .join(".system_generated/logs/transcript.jsonl"),
        None => base_root
            .join("brain")
            .join(native_id)
            .join(".system_generated/logs/transcript.jsonl"),
    };
    let brain_dir = transcript_path
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .map(Path::to_path_buf);
    let meta_path = brain_dir
        .as_ref()
        .filter(|_| out_path != Some(transcript_path.as_path()))
        .filter(|_d| {
            transcript_path
                .to_string_lossy()
                .replace('\\', "/")
                .contains("/.system_generated/logs/")
        })
        .map(|d| d.join("metadata.json"));

    let buf = build_antigravity_jsonl(session, native_id, ProviderKind::Antigravity)?;
    check_file_no_overwrite(&transcript_path, overwrite)?;
    if let Some(ref mp) = meta_path {
        check_file_no_overwrite(mp, overwrite)?;
    }
    write_bytes_checked(&transcript_path, &buf, overwrite, dry_run)?;
    let mut written = vec![transcript_path.clone()];
    if let Some(mp) = meta_path {
        let meta = serde_json::to_vec_pretty(&json!({
            "conversationId": native_id,
            "title": session.title,
            "workspacePath": session.cwd,
            "model": session.model,
        }))
        .map_err(|e| WritebackError::Internal(e.to_string()))?;
        write_bytes_checked(&mp, &meta, overwrite, dry_run)?;
        written.push(mp);
    }
    Ok((transcript_path, written))
}

// ============================================================================
// 15 & 16. Antigravity CLI & CodexHost Antigravity JSONL
// ============================================================================

fn write_antigravity_cli_or_codexhost(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
    kind: ProviderKind,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let path = out_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_root.join(format!("{native_id}.jsonl")));
    let buf = build_antigravity_jsonl(session, native_id, kind)?;
    let encoded = maybe_zstd_encode(&path, &buf)?;
    write_bytes_checked(&path, &encoded, overwrite, dry_run)?;
    Ok((path.clone(), vec![path]))
}

fn build_antigravity_jsonl(
    session: &WritebackSession,
    native_id: &str,
    kind: ProviderKind,
) -> Result<Vec<u8>, WritebackError> {
    let mut buf = Vec::new();
    let preserve_encrypted = kind == ProviderKind::CodexhostAntigravity;

    for (idx, item) in session.items.iter().enumerate() {
        let mut rec = if let Some(ref tr) = item.tool_result {
            json!({
                "harness": kind.name(),
                "conversationId": native_id,
                "stepId": format!("step-{idx}"),
                "type": "tool_result",
                "role": "tool",
                "toolCallId": tr.call_id,
                "toolName": tr.name.as_deref().unwrap_or("tool"),
                "output": tr.output,
                "cwd": session.cwd,
                "title": session.title,
                "visibility": item.visibility,
                "timestamp": item.timestamp_ms,
            })
        } else {
            let mut content = Vec::new();
            if item.thinking_text.is_some() || item.thinking_signature.is_some() {
                let mut tb = json!({
                    "type": "thinking",
                    "thinking": item.thinking_text.as_deref().unwrap_or(""),
                });
                if let Some(ref sig) = item.thinking_signature {
                    tb["signature"] = json!(sig);
                }
                content.push(tb);
            }
            if !item.text.is_empty() {
                content.push(json!({"type": "text", "text": item.text}));
            }
            let tool_calls: Vec<Value> = item
                .tool_calls
                .iter()
                .map(|tc| {
                    json!({
                        "type": "tool_use",
                        "id": tc.id,
                        "name": tc.name,
                        "arguments": tc.arguments,
                    })
                })
                .collect();
            let mut r = json!({
                "harness": kind.name(),
                "conversationId": native_id,
                "stepId": format!("step-{idx}"),
                "type": "message",
                "role": item.role,
                "content": content,
                "cwd": session.cwd,
                "title": session.title,
                "model": item.model.as_deref().or(session.model.as_deref()),
                "visibility": item.visibility,
                "timestamp": item.timestamp_ms,
            });
            if !tool_calls.is_empty() {
                r["toolCalls"] = Value::Array(tool_calls);
            }
            if let Some(ref sig) = item.thinking_signature {
                r["thoughtSignature"] = json!(sig);
            }
            if preserve_encrypted {
                if let Some(ref enc) = item.encrypted_content {
                    r["encrypted_content"] = json!(enc);
                }
            }
            r
        };
        if let Some(ref sub) = item.subagent_id {
            rec["subagentId"] = json!(sub);
        }
        push_jsonl_line(&mut buf, &rec)?;
    }
    Ok(buf)
}

// ============================================================================
// 18. DS Bot JSONL
// ============================================================================

fn write_ds_bot(
    session: &WritebackSession,
    native_id: &str,
    base_root: &Path,
    out_path: Option<&Path>,
    overwrite: bool,
    dry_run: bool,
) -> Result<(PathBuf, Vec<PathBuf>), WritebackError> {
    let path = out_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| base_root.join(format!("{native_id}.jsonl")));
    let mut buf = Vec::new();
    let mut seq = 1u64;

    push_jsonl_line(
        &mut buf,
        &json!({
            "type": "session",
            "id": native_id,
            "sessionId": native_id,
            "channel": "ds-bot",
            "cwd": session.cwd,
            "title": session.title,
            "timestamp": session.first_seen_at,
        }),
    )?;

    for item in &session.items {
        if let Some(ref tr) = item.tool_result {
            push_jsonl_line(
                &mut buf,
                &json!({
                    "type": "tool/result",
                    "seq": seq,
                    "sessionId": native_id,
                    "channel": "ds-bot",
                    "callId": tr.call_id,
                    "output": tr.output,
                    "isError": tr.is_error,
                    "visibility": item.visibility,
                    "timestamp": item.timestamp_ms,
                }),
            )?;
            seq += 1;
        } else {
            let kind = if item.role == "user" {
                "user/message"
            } else {
                "assistant/message"
            };
            push_jsonl_line(
                &mut buf,
                &json!({
                    "type": kind,
                    "seq": seq,
                    "sessionId": native_id,
                    "channel": "ds-bot",
                    "role": item.role,
                    "model": item.model.as_deref().or(session.model.as_deref()),
                    "content": [{"type": "text", "text": item.text}],
                    "visibility": item.visibility,
                    "timestamp": item.timestamp_ms,
                }),
            )?;
            seq += 1;
            for tc in &item.tool_calls {
                push_jsonl_line(
                    &mut buf,
                    &json!({
                        "type": "tool/call",
                        "seq": seq,
                        "sessionId": native_id,
                        "channel": "ds-bot",
                        "callId": tc.id,
                        "name": tc.name,
                        "arguments": tc.arguments,
                        "visibility": item.visibility,
                        "timestamp": item.timestamp_ms,
                    }),
                )?;
                seq += 1;
            }
        }
    }

    let encoded = maybe_zstd_encode(&path, &buf)?;
    write_bytes_checked(&path, &encoded, overwrite, dry_run)?;
    Ok((path.clone(), vec![path]))
}

#[cfg(test)]
mod atomic_tests {
    use super::*;

    #[test]
    fn concurrent_writers_have_exactly_one_winner() {
        let root = std::env::temp_dir().join(format!("sesdb-race-{}", rand::random::<u128>()));
        let path = root.join("out");
        std::thread::scope(|scope| {
            let jobs: Vec<_> = (0..8u8)
                .map(|byte| {
                    let dest = &path;
                    scope.spawn(move || {
                        write_bytes_checked(dest, &[byte; 4096], false, false).map(|_| byte)
                    })
                })
                .collect();
            let mut winners = vec![];
            for job in jobs {
                match job.join().unwrap() {
                    Ok(byte) => winners.push(byte),
                    Err(WritebackError::Conflict(_)) => (),
                    Err(e) => panic!("{e}"),
                }
            }
            assert_eq!(winners.len(), 1);
            assert_eq!(fs::read(&path).unwrap(), vec![winners[0]; 4096]);
        });
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }
}
