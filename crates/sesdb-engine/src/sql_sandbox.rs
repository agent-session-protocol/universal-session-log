//! 4-Layer C-Level Authorizer Read-Only SQL Sandbox for SesDB.
//!
//! Security layers:
//! 1. Lexical single-statement gate: permits ONLY a single `SELECT`, `WITH`,
//!    or `EXPLAIN QUERY PLAN <SELECT|WITH>` statement (blocks multi-statement
//!    chaining, NUL bytes, PRAGMA, DML, DDL, ATTACH/DETACH, transactions).
//! 2. SQLite C-kernel `AuthAction` whitelist (`conn.authorizer`): hard-denies
//!    every write, schema, pragma, attach, transaction, internal table, and
//!    unsafe function inside SQLite's C compiler before bytecode is emitted.
//! 3. `SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only = ON` + `statement.readonly()`
//!    double-insurance via [`ReadPool`].
//! 4. Resource watchdogs: `progress_handler` timeout (default 5s, max 10s),
//!    row cap (default 2,000, max 10,000), and 8 MiB response byte cap, plus
//!    automatic `schemaHint` enrichment when table/column/auth errors occur.

use crate::read_pool::ReadPool;
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::types::Value as RusqliteValue;
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const DEFAULT_SQL_TIMEOUT_MS: u64 = 5_000;
pub const MAX_SQL_TIMEOUT_MS: u64 = 10_000;
pub const DEFAULT_SQL_MAX_ROWS: usize = 2_000;
pub const MAX_SQL_MAX_ROWS: usize = 10_000;
pub const DEFAULT_SQL_MAX_BYTES: usize = 8 * 1024 * 1024; // 8 MiB

const PUBLIC_TABLES_AND_VIEWS: &[&str] = &[
    "sessions",
    "events",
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
    "events_fts",
    "events_fts_trigram",
    "events_fts_cjk2",
];

const FTS_SHADOW_TABLES: &[&str] = &[
    "events_fts_cjk2_data",
    "events_fts_cjk2_idx",
    "events_fts_cjk2_config",
    "events_fts_data",
    "events_fts_idx",
    "events_fts_content",
    "events_fts_docsize",
    "events_fts_config",
    "events_fts_trigram_data",
    "events_fts_trigram_idx",
    "events_fts_trigram_content",
    "events_fts_trigram_docsize",
    "events_fts_trigram_config",
];

const SAFE_SQL_FUNCTIONS: &[&str] = &[
    "count",
    "sum",
    "avg",
    "min",
    "max",
    "total",
    "group_concat",
    "coalesce",
    "ifnull",
    "nullif",
    "iif",
    "json_extract",
    "json_type",
    "json_array_length",
    "json_valid",
    "json_quote",
    "json_object",
    "json_array",
    "typeof",
    "lower",
    "upper",
    "length",
    "octet_length",
    "substr",
    "substring",
    "instr",
    "trim",
    "ltrim",
    "rtrim",
    "replace",
    "printf",
    "format",
    "like",
    "glob",
    "unicode",
    "char",
    "hex",
    "abs",
    "round",
    "sign",
    "ceil",
    "floor",
    "date",
    "time",
    "datetime",
    "julianday",
    "unixepoch",
    "strftime",
    "bm25",
    "match",
    "snippet",
    "highlight",
    "events_fts",
    "events_fts_trigram",
    "events_fts_cjk2",
];

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlSandboxRequest {
    pub sql: String,
    #[serde(default)]
    pub params: Vec<Value>,
    #[serde(default)]
    pub max_rows: Option<usize>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub max_bytes: Option<usize>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlSandboxResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    pub row_count: usize,
    pub truncated: bool,
    pub returned_bytes: usize,
    pub elapsed_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub as_of_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlSandboxError {
    pub code: String,
    pub message: String,
    pub layer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_hint: Option<Value>,
    pub retryable: bool,
}

impl SqlSandboxError {
    fn new(
        code: impl Into<String>,
        message: impl Into<String>,
        layer: &'static str,
        include_schema_hint: bool,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            layer: layer.into(),
            schema_hint: if include_schema_hint {
                Some(public_schema_hint())
            } else {
                None
            },
            retryable: false,
        }
    }
}

/// Structured public schema hint returned to Agents when SQL references
/// unknown or disallowed tables/columns.
pub fn public_schema_hint() -> Value {
    json!({
        "tables": {
            "sessions": ["session_id", "native_session_id", "provider", "project", "title", "event_count", "first_seen_at", "last_updated_at", "active", "model", "input_tokens", "output_tokens", "cached_tokens", "reasoning_tokens", "duration_ms"],
            "events": ["seq", "event_id", "session_id", "native_session_id", "provider", "event_type", "ts_ms", "event_json", "evidence_seqs", "active"],
            "subagents": ["session_id", "provider", "project", "session_pk", "subagent_id", "parent_subagent_id", "parent_tool_call_id", "agent_kind", "model", "title", "depth", "status", "started_at_ms", "ended_at_ms", "duration_ms", "turn_count", "event_count", "input_tokens", "output_tokens", "cached_tokens", "reasoning_tokens", "active"],
            "workflows": ["session_id", "provider", "project", "session_pk", "workflow_id", "kind", "name", "trigger_source", "status", "started_at_ms", "ended_at_ms", "duration_ms", "step_count", "active"],
            "workflow_agents": ["session_id", "provider", "project", "session_pk", "workflow_id", "agent_id", "parent_agent_id", "role", "ordinal", "model", "status", "duration_ms", "input_tokens", "output_tokens", "active"],
            "turns": ["session_id", "run_id", "turn_id", "ts_ms", "event_type", "event_json"],
            "messages": ["session_id", "message_id", "ts_ms", "event_type", "event_json"],
            "tools": ["session_id", "tool_call_id", "ts_ms", "event_type", "event_json"],
            "approvals": ["session_id", "approval_id", "ts_ms", "event_type", "event_json"],
            "artifacts": ["session_id", "artifact_id", "ts_ms", "event_type", "event_json"],
            "chunks": ["chunk_id", "session_id", "text", "evidence_event_ids"],
            "lineage": ["edge_id", "session_id", "ts_ms", "event_type", "event_json"],
            "insights": ["insight_id", "revision", "state", "content", "scope_json", "evidence_seqs", "updated_at_ms"],
            "events_fts_cjk2":["rowid","tokens"],
            "events_fts": ["rowid", "search_text"],
            "events_fts_trigram": ["rowid", "search_text"]
        },
        "notes": [
            "Only single-statement SELECT, WITH, or EXPLAIN QUERY PLAN queries are allowed.",
            "Use `insights` view to query memories (direct access to internal `memories`, `sources`, `evidence`, `meta` is restricted).",
            "For JSON fields in events.event_json use json_extract(event_json, '$.payload...')."
        ],
        "examples": [
            "SELECT provider, count(*) AS sessions FROM sessions WHERE active = 1 GROUP BY provider",
            "SELECT e.seq, e.session_id, e.event_type, e.ts_ms FROM events e WHERE e.active = 1 ORDER BY e.ts_ms DESC LIMIT 20",
            "SELECT insight_id, state, content FROM insights WHERE state = 'approved' ORDER BY updated_at_ms DESC LIMIT 20"
        ]
    })
}

/// Layer 1: Lexical single-statement gate.
pub fn validate_lexical_single_statement(sql: &str) -> Result<(), SqlSandboxError> {
    is_query_plan(sql).map(|_| ())
}

/// Classify only after the same comment-aware, single statement validation.
pub(crate) fn is_query_plan(sql: &str) -> Result<bool, SqlSandboxError> {
    if sql.contains('\0') {
        return Err(SqlSandboxError::new(
            "sql_denied",
            "SQL input must not contain NUL bytes",
            "lexical_gate",
            false,
        ));
    }

    let bytes = sql.as_bytes();
    let mut i = 0;
    let mut leading_words: Vec<String> = Vec::new();
    let mut seen_semicolon = false;

    while i < bytes.len() {
        let ch = bytes[i];
        if ch.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Line comment: -- ... \n
        if ch == b'-' && bytes.get(i + 1) == Some(&b'-') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment: /* ... */
        if ch == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            let mut closed = false;
            while i + 1 < bytes.len() {
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return Err(SqlSandboxError::new(
                    "sql_syntax_error",
                    "unterminated SQL block comment",
                    "lexical_gate",
                    false,
                ));
            }
            continue;
        }

        if seen_semicolon {
            return Err(SqlSandboxError::new(
                "sql_denied",
                "SQL input must contain exactly one statement (multiple statements rejected)",
                "lexical_gate",
                true,
            ));
        }

        // Quoted strings / identifiers
        if ch == b'\'' || ch == b'"' || ch == b'`' {
            let quote = ch;
            i += 1;
            let mut closed = false;
            while i < bytes.len() {
                if bytes[i] == quote {
                    if bytes.get(i + 1) == Some(&quote) {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return Err(SqlSandboxError::new(
                    "sql_syntax_error",
                    "unterminated SQL string or identifier literal",
                    "lexical_gate",
                    false,
                ));
            }
            continue;
        }
        if ch == b'[' {
            i += 1;
            while i < bytes.len() && bytes[i] != b']' {
                i += 1;
            }
            if i >= bytes.len() {
                return Err(SqlSandboxError::new(
                    "sql_syntax_error",
                    "unterminated bracketed identifier",
                    "lexical_gate",
                    false,
                ));
            }
            i += 1;
            continue;
        }

        if ch == b';' {
            seen_semicolon = true;
            i += 1;
            continue;
        }

        if ch.is_ascii_alphabetic() || ch == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            if leading_words.len() < 4 {
                leading_words.push(sql[start..i].to_ascii_uppercase());
            }
            continue;
        }

        i += 1;
    }

    let Some(first) = leading_words.first().map(String::as_str) else {
        return Err(SqlSandboxError::new(
            "invalid_sql",
            "SQL statement must not be empty",
            "lexical_gate",
            true,
        ));
    };

    match first {
        "SELECT" | "WITH" => Ok(false),
        "EXPLAIN" => {
            let second = leading_words.get(1).map(String::as_str);
            let third = leading_words.get(2).map(String::as_str);
            let fourth = leading_words.get(3).map(String::as_str);
            if second == Some("QUERY")
                && third == Some("PLAN")
                && matches!(fourth, Some("SELECT" | "WITH"))
            {
                Ok(true)
            } else {
                Err(SqlSandboxError::new(
                    "sql_denied",
                    "only EXPLAIN QUERY PLAN SELECT|WITH is allowed",
                    "lexical_gate",
                    true,
                ))
            }
        }
        other => Err(SqlSandboxError::new(
            "sql_denied",
            format!("statement starting with {other} is not allowed; only SELECT, WITH, or EXPLAIN QUERY PLAN is permitted"),
            "lexical_gate",
            true,
        )),
    }
}

/// Execute a read-only SQL query through all 4 sandbox layers using a [`ReadPool`].
pub fn execute_sandboxed_sql(
    pool: &ReadPool,
    request: &SqlSandboxRequest,
) -> Result<SqlSandboxResult, SqlSandboxError> {
    execute_named(pool, request, None)
}

pub(crate) fn execute_named(
    pool: &ReadPool,
    request: &SqlSandboxRequest,
    named: Option<&std::collections::BTreeMap<String, Value>>,
) -> Result<SqlSandboxResult, SqlSandboxError> {
    let conn = pool
        .acquire()
        .map_err(|e| SqlSandboxError::new("storage_error", e, "readonly_guard", false))?;
    let meta = conn
        .query_row(
            "SELECT generation, built_through_seq FROM meta WHERE singleton = 1",
            [],
            |row| Ok((row.get::<_, u64>(0)?, row.get::<_, u64>(1)?)),
        )
        .ok();
    let mut result = execute_named_on_conn(&conn, request, named)?;
    if let Some((generation, built_through_seq)) = meta {
        result.generation = Some(generation.to_string());
        result.as_of_seq = Some(built_through_seq);
    }
    Ok(result)
}

/// Execute a read-only SQL query through all 4 sandbox layers on an already-opened
/// read-only SQLite connection.
pub fn execute_sandboxed_sql_on_conn(
    conn: &Connection,
    request: &SqlSandboxRequest,
) -> Result<SqlSandboxResult, SqlSandboxError> {
    execute_named_on_conn(conn, request, None)
}
fn execute_named_on_conn(
    conn: &Connection,
    request: &SqlSandboxRequest,
    named: Option<&std::collections::BTreeMap<String, Value>>,
) -> Result<SqlSandboxResult, SqlSandboxError> {
    let started = Instant::now();

    // Layer 1: Lexical single-statement gate
    validate_lexical_single_statement(&request.sql)?;

    let max_rows = request
        .max_rows
        .unwrap_or(DEFAULT_SQL_MAX_ROWS)
        .clamp(1, MAX_SQL_MAX_ROWS);
    let timeout_ms = request
        .timeout_ms
        .unwrap_or(DEFAULT_SQL_TIMEOUT_MS)
        .clamp(1, MAX_SQL_TIMEOUT_MS);
    let max_bytes = request
        .max_bytes
        .unwrap_or(DEFAULT_SQL_MAX_BYTES)
        .clamp(1_024, DEFAULT_SQL_MAX_BYTES);

    // Layer 3 verification: confirm connection is strictly query_only = ON
    let query_only: i64 = conn
        .query_row("PRAGMA query_only", [], |row| row.get(0))
        .map_err(|e| {
            SqlSandboxError::new("readonly_guard", e.to_string(), "readonly_guard", false)
        })?;
    if query_only != 1 {
        return Err(SqlSandboxError::new(
            "sql_denied",
            "SQLite connection is not in query_only mode",
            "readonly_guard",
            false,
        ));
    }

    // Layer 2: SQLite C-kernel AuthAction whitelist hook
    let denied_reason: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let denied_capture = denied_reason.clone();
    conn.authorizer(Some(
        move |context: AuthContext<'_>| match authorize_action(&context) {
            Authorization::Allow => Authorization::Allow,
            Authorization::Ignore => Authorization::Ignore,
            _ => {
                if let Ok(mut slot) = denied_capture.lock() {
                    if slot.is_none() {
                        *slot = Some(describe_denied(&context));
                    }
                }
                Authorization::Deny
            }
        },
    ));

    // Layer 4: Timeout watchdog via SQLite progress_handler
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let timed_out = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let timed_out_flag = timed_out.clone();
    conn.progress_handler(
        1_000,
        Some(move || {
            if Instant::now() >= deadline {
                timed_out_flag.store(true, std::sync::atomic::Ordering::Relaxed);
                true
            } else {
                false
            }
        }),
    );

    // Ensure hooks are always cleared before returning even if called on a non-pooled conn.
    struct HookReset<'a>(&'a Connection);
    impl Drop for HookReset<'_> {
        fn drop(&mut self) {
            self.0
                .authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
            self.0.progress_handler(0, None::<fn() -> bool>);
        }
    }
    let _reset = HookReset(conn);

    // Verify with SQLite C parser that there is strictly 1 statement.
    let stmt_count = sqlite_statement_count(conn, &request.sql).map_err(|msg| {
        classify_sqlite_error(
            &msg,
            &denied_reason,
            timed_out.load(std::sync::atomic::Ordering::Relaxed),
        )
    })?;
    if stmt_count != 1 {
        return Err(SqlSandboxError::new(
            "sql_denied",
            format!("SQL input must contain exactly one statement (found {stmt_count})"),
            "lexical_gate",
            true,
        ));
    }

    let mut statement = conn.prepare(&request.sql).map_err(|e| {
        classify_sqlite_error(
            &e.to_string(),
            &denied_reason,
            timed_out.load(std::sync::atomic::Ordering::Relaxed),
        )
    })?;

    if !statement.readonly() {
        return Err(SqlSandboxError::new(
            "sql_denied",
            "SQL statement is not read-only according to SQLite compiler",
            "readonly_guard",
            false,
        ));
    }

    let columns: Vec<String> = statement
        .column_names()
        .into_iter()
        .map(str::to_owned)
        .collect();

    // SQLite defines the binding order, including repeated placeholders.
    let bound_params = if let Some(named) = named.filter(|m| !m.is_empty()) {
        let mut positional = request.params.iter();
        let mut values = Vec::new();
        for index in 1..=statement.parameter_count() {
            let value = match statement.parameter_name(index) {
                Some(key) if key.starts_with([':', '$', '@']) => {
                    named.get(key).or_else(|| named.get(&key[1..]))
                }
                _ => positional.next(),
            }
            .ok_or_else(|| {
                SqlSandboxError::new(
                    "invalid_parameter",
                    format!("missing SQL parameter {index}"),
                    "bindings",
                    false,
                )
            })?;
            values.push(value.clone());
        }
        if positional.next().is_some() {
            return Err(SqlSandboxError::new(
                "invalid_parameter",
                "extra SQL parameter",
                "bindings",
                false,
            ));
        }
        convert_params(&values)?
    } else {
        convert_params(&request.params)?
    };
    let mut cursor = statement
        .query(rusqlite::params_from_iter(bound_params.iter()))
        .map_err(|e| {
            classify_sqlite_error(
                &e.to_string(),
                &denied_reason,
                timed_out.load(std::sync::atomic::Ordering::Relaxed),
            )
        })?;

    let mut rows = Vec::new();
    let mut truncated = false;
    let mut returned_bytes = 0usize;

    loop {
        match cursor.next() {
            Ok(Some(row)) => {
                if rows.len() >= max_rows {
                    truncated = true;
                    break;
                }
                let mut values = Vec::with_capacity(columns.len());
                for idx in 0..columns.len() {
                    let cell = match row.get_ref(idx).map_err(|e| {
                        SqlSandboxError::new(
                            "storage_error",
                            e.to_string(),
                            "resource_watchdog",
                            false,
                        )
                    })? {
                        ValueRef::Null => Value::Null,
                        ValueRef::Integer(v) => json!(v),
                        ValueRef::Real(v) => json!(v),
                        ValueRef::Text(v) => Value::String(String::from_utf8_lossy(v).into_owned()),
                        ValueRef::Blob(_) => {
                            return Err(SqlSandboxError::new(
                                "invalid_sql",
                                "SQL blob columns are not supported in sandboxed JSON responses",
                                "resource_watchdog",
                                false,
                            ))
                        }
                    };
                    values.push(cell);
                }
                let row_bytes = serde_json::to_string(&values).map(|s| s.len()).unwrap_or(0);
                returned_bytes = returned_bytes.saturating_add(row_bytes);
                if returned_bytes > max_bytes {
                    return Err(SqlSandboxError::new(
                        "resource_limit",
                        format!("SQL result exceeds {} byte response limit", max_bytes),
                        "resource_watchdog",
                        false,
                    ));
                }
                rows.push(values);
            }
            Ok(None) => break,
            Err(e) => {
                return Err(classify_sqlite_error(
                    &e.to_string(),
                    &denied_reason,
                    timed_out.load(std::sync::atomic::Ordering::Relaxed),
                ));
            }
        }
    }

    Ok(SqlSandboxResult {
        columns,
        row_count: rows.len(),
        rows,
        truncated,
        returned_bytes,
        elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
        as_of_seq: None,
        generation: None,
    })
}

fn authorize_action(context: &AuthContext<'_>) -> Authorization {
    match context.action {
        AuthAction::Select | AuthAction::Recursive => Authorization::Allow,
        AuthAction::Read { table_name, .. } => {
            let lower = table_name.to_ascii_lowercase();
            // SQLite also emits READ with an empty column for count(*) / EXISTS.
            // Only the specific public views may access these backing tables.
            let allowed = match lower.as_str() {
                "subagents" | "workflows" | "workflow_agents"
                    if context.database_name != Some("temp") =>
                {
                    Some(context.accessor == Some(lower.as_str()))
                }
                "session_usage" => Some(context.accessor == Some("sessions")),
                "providers" => Some(matches!(
                    context.accessor,
                    Some("events" | "sessions" | "subagents" | "workflows" | "workflow_agents")
                )),
                "event_types" | "event_blocks" => Some(context.accessor == Some("events")),
                "source_dirs" => Some(false),
                _ => None,
            };
            if let Some(allowed) = allowed {
                return if allowed {
                    Authorization::Allow
                } else {
                    Authorization::Deny
                };
            }
            if PUBLIC_TABLES_AND_VIEWS.contains(&lower.as_str()) {
                return Authorization::Allow;
            }
            if lower == "memories" && context.accessor == Some("insights") {
                return Authorization::Allow;
            }
            if FTS_SHADOW_TABLES.contains(&lower.as_str()) {
                return Authorization::Allow;
            }
            Authorization::Deny
        }
        AuthAction::Function { function_name } => {
            let lower = function_name.to_ascii_lowercase();
            if lower == "sesdb_event" && context.accessor == Some("events") {
                return Authorization::Allow;
            }
            if SAFE_SQL_FUNCTIONS.contains(&lower.as_str()) {
                Authorization::Allow
            } else {
                Authorization::Deny
            }
        }
        // SQLite FTS5 internally executes `PRAGMA data_version` (no arg) to
        // check cache freshness during MATCH queries. Top-level PRAGMA statements
        // remain hard-rejected at Layer 1 (lexical gate).
        AuthAction::Pragma {
            pragma_name,
            pragma_value: None,
        } if pragma_name.eq_ignore_ascii_case("data_version") => Authorization::Allow,
        // Hard-deny Insert, Update, Delete, Drop*, Alter*, Create*, Attach,
        // Detach, Transaction, Pragma, Savepoint, Reindex, Analyze, Copy, etc.
        _ => Authorization::Deny,
    }
}

fn describe_denied(context: &AuthContext<'_>) -> String {
    match context.action {
        AuthAction::Read {
            table_name,
            column_name,
        } => format!("read access to table '{table_name}.{column_name}' is not authorized"),
        AuthAction::Function { function_name } => {
            format!("SQL function '{function_name}' is not in the read-only allowlist")
        }
        AuthAction::Pragma { pragma_name, .. } => {
            format!("PRAGMA '{pragma_name}' is blocked by C-level authorizer")
        }
        AuthAction::Attach { .. } => "ATTACH DATABASE is blocked by C-level authorizer".into(),
        AuthAction::Detach { .. } => "DETACH DATABASE is blocked by C-level authorizer".into(),
        other => format!("SQL action {other:?} is blocked by C-level authorizer"),
    }
}

fn classify_sqlite_error(
    raw_msg: &str,
    denied_reason: &Arc<Mutex<Option<String>>>,
    timed_out: bool,
) -> SqlSandboxError {
    let lower = raw_msg.to_ascii_lowercase();
    if timed_out || lower.contains("interrupted") {
        return SqlSandboxError::new(
            "sql_timeout",
            "SQL query exceeded execution timeout watchdog",
            "resource_watchdog",
            false,
        );
    }
    if let Ok(guard) = denied_reason.lock() {
        if let Some(reason) = guard.as_ref() {
            let needs_hint = reason.contains("table '") || reason.contains("not authorized");
            return SqlSandboxError::new("sql_denied", reason.clone(), "c_authorizer", needs_hint);
        }
    }
    if lower.contains("not authorized") {
        return SqlSandboxError::new("sql_denied", raw_msg, "c_authorizer", true);
    }
    let needs_hint = lower.contains("no such table")
        || lower.contains("no such column")
        || lower.contains("ambiguous column name")
        || lower.contains("no such function");
    SqlSandboxError::new(
        if needs_hint {
            "sql_schema_error"
        } else {
            "sql_syntax_error"
        },
        raw_msg,
        "c_authorizer",
        needs_hint,
    )
}

fn convert_params(params: &[Value]) -> Result<Vec<RusqliteValue>, SqlSandboxError> {
    let mut out = Vec::with_capacity(params.len());
    for value in params {
        let converted = match value {
            Value::Null => RusqliteValue::Null,
            Value::Bool(b) => RusqliteValue::Integer(if *b { 1 } else { 0 }),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    RusqliteValue::Integer(i)
                } else if let Some(f) = n.as_f64() {
                    RusqliteValue::Real(f)
                } else {
                    return Err(SqlSandboxError::new(
                        "invalid_parameter",
                        "numeric parameter out of range",
                        "lexical_gate",
                        false,
                    ));
                }
            }
            Value::String(s) => RusqliteValue::Text(s.clone()),
            _ => {
                return Err(SqlSandboxError::new(
                    "invalid_parameter",
                    "SQL parameters must be scalar JSON values",
                    "lexical_gate",
                    false,
                ))
            }
        };
        out.push(converted);
    }
    Ok(out)
}

/// Walk the entire SQL input using `sqlite3_prepare_v3` to ensure there is
/// strictly one statement (not relying solely on regex/lexer heuristics).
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
