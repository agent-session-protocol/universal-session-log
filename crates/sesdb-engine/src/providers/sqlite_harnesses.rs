//! Native read-only SQLite WAL & hybrid harness adapters:
//! - `dimagent` (USL exclusive: `~/.dimcode/v2/dimcode.sqlite`)
//! - `opencode` (`opencode.db`, V1 + V2 schema, revert inactive branch preservation)
//! - `copilot` (VS Code workspace JSON/JSONL chatSessions + Chronicle/CLI SQLite)
//! - `devin` (`sessions.db`, unreachable rewind chain `visibility: "inactive"`)
//! - `hermes` (`state.db`, compacted/reverted history `visibility: "inactive"`)
//! - `kiro` (local JSON/JSONL + `kiro-cli/data.sqlite3`)
//! - `zcode` (`db.sqlite`, rewind `visibility: "inactive"`)
//!
//! Safety contract:
//! - Host databases are opened read-only. SQLite may coordinate with live WAL readers.
//! - Primary capture uses `SQLITE_OPEN_READ_ONLY` + `rusqlite::backup::Backup` into an
//!   isolated temp file to produce a transaction-consistent WAL-merged snapshot; on lock
//!   or permission conflict, copies a stable DB + WAL pair to a private directory.
//! - `watch_targets()` always includes `-wal` sidecar hints for SQLite sources.
//! - `discover()` performs metadata-only `stat` checks (zero content reads).

use crate::provider::{
    ParsedNativeEvent, ProviderAdapter, ProviderHealth, ProviderKind, SnapshotArtifact,
    SourceSnapshot, SourceUnit, WatchTarget, MAX_SOURCE_BYTES,
};
use crate::providers::{
    classify_generic_event_type, compute_active_tree_ids, evidence_span, is_sqlite_bytes,
    make_single_file_unit, make_structured_event, normalize_path, parse_jsonl_lines,
    parse_timestamp_json, parse_timestamp_ms, string_at, timestamp_from_value, wal_sidecar_path,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn unique_temp_dir(prefix: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "sesdb-{prefix}-{}-{nonce}-{seq}",
        std::process::id()
    ))
}

struct Scratch(PathBuf);
impl Scratch {
    fn create(prefix: &str) -> Result<Self, String> {
        let path = unique_temp_dir(prefix);
        #[cfg(unix)]
        let created = {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&path)
        };
        #[cfg(not(unix))]
        let created = fs::create_dir(&path);
        created.map_err(|e| e.to_string())?;
        Ok(Self(path))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn backup_bounded(src: &Connection, dst: &mut Connection) -> Result<(), String> {
    use rusqlite::backup::{Backup, StepResult};
    let page_size = src
        .query_row("PRAGMA page_size", [], |r| r.get::<_, u64>(0))
        .map_err(|e| e.to_string())?;
    let backup = Backup::new(src, dst).map_err(|e| e.to_string())?;
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let step = backup.step(256).map_err(|e| e.to_string())?;
        if (backup.progress().pagecount as u64).saturating_mul(page_size) > MAX_SOURCE_BYTES {
            return Err("sqlite snapshot exceeds byte budget".into());
        }
        if std::time::Instant::now() >= deadline {
            return Err("sqlite snapshot timed out".into());
        }
        match step {
            StepResult::Done => return Ok(()),
            StepResult::More => {}
            _ => std::thread::sleep(Duration::from_millis(2)),
        }
    }
}

/// RAII wrapper for opening a self-contained SQLite byte snapshot read-only in a temp file.
pub(crate) struct SnapshotSqlite {
    conn: Connection,
    _dir: Scratch,
}

impl SnapshotSqlite {
    pub fn open_bytes(bytes: &[u8]) -> Result<Self, String> {
        if !is_sqlite_bytes(bytes) {
            return Err("snapshot bytes do not start with SQLite header".into());
        }
        let scratch = Scratch::create("sqlite-parse")?;
        let dir = &scratch.0;
        let db_path = dir.join("snapshot.sqlite");
        fs::write(&db_path, bytes).map_err(|e| e.to_string())?;
        let uri = sqlite_readonly_uri(&db_path, true);
        let conn = Connection::open_with_flags(
            &uri,
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("cannot open snapshot sqlite: {e}"))?;
        Ok(Self {
            _dir: scratch,
            conn,
        })
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }
}

fn sqlite_readonly_uri(path: &Path, immutable: bool) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 32);
    for byte in raw.bytes() {
        match byte {
            b'?' => encoded.push_str("%3F"),
            b'#' => encoded.push_str("%23"),
            b'%' => encoded.push_str("%25"),
            b' ' => encoded.push_str("%20"),
            0x80..=0xff => encoded.push_str(&format!("%{byte:02X}")),
            _ => encoded.push(byte as char),
        }
    }
    if immutable {
        format!("file:{encoded}?mode=ro&immutable=1")
    } else {
        format!("file:{encoded}?mode=ro")
    }
}

/// Captures a transaction-consistent, WAL-merged, self-contained SQLite byte snapshot
/// with STRICT zero-host-write guarantee: never opens SQLite directly against the host
/// directory (never creates `-shm` or mutates a single byte of host `.db` or `-wal`).
pub(crate) fn snapshot_sqlite_zero_host_write(path: &Path) -> Result<Vec<u8>, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("cannot stat sqlite source: {e}"))?;
    if !meta.is_file() || meta.len() > MAX_SOURCE_BYTES {
        return Err(format!("sqlite source exceeds {MAX_SOURCE_BYTES} bytes"));
    }
    let wal_path = wal_sidecar_path(path, "-wal");
    let has_wal = match fs::symlink_metadata(&wal_path) {
        Ok(m) if !m.is_file() || m.len() > MAX_SOURCE_BYTES => {
            return Err("invalid or oversized SQLite WAL sidecar".into());
        }
        Ok(m) => m.len() > 0,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e.to_string()),
    };
    if !has_wal {
        let bytes = crate::provider::snapshot(path)?;
        if is_sqlite_bytes(&bytes) {
            return Ok(bytes);
        }
        return Err("file does not start with SQLite magic".into());
    }
    backup_via_isolated_copy(path, &wal_path)
}

/// Zero-host-write reader for Antigravity `conversation_summaries.db` (and sibling
/// `brain/<id>` metadata/summary files). Returns `(title, workspace_path)`.
pub(crate) fn read_antigravity_conversation_summary(
    transcript_path: &Path,
    conversation_id: &str,
) -> Option<(Option<String>, Option<String>)> {
    let mut title: Option<String> = None;
    let mut workspace: Option<String> = None;

    // 1. Check candidate `conversation_summaries.db` locations in ancestor directories
    //    (e.g. `~/.gemini/antigravity/conversation_summaries.db`, `agy-sessions/<id>/...`,
    //    or sibling/parent of `brain/<id>/`).
    let mut candidates = Vec::new();
    let mut cursor = transcript_path.parent();
    for _ in 0..6 {
        let Some(dir) = cursor else { break };
        candidates.push(dir.join("conversation_summaries.db"));
        if let Some(parent) = dir.parent() {
            candidates.push(parent.join("conversation_summaries.db"));
        }
        if dir
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| matches!(n, "antigravity" | "agy-sessions"))
        {
            break;
        }
        cursor = dir.parent();
    }

    let mut seen_db = HashSet::new();
    for db_path in candidates {
        if !db_path.is_file() || !seen_db.insert(db_path.clone()) {
            continue;
        }
        if let Ok(bytes) = snapshot_sqlite_zero_host_write(&db_path) {
            if let Ok(db) = SnapshotSqlite::open_bytes(&bytes) {
                if let Some((t, w)) = lookup_summary_in_conn(db.conn(), conversation_id) {
                    if title.is_none() {
                        title = t;
                    }
                    if workspace.is_none() {
                        workspace = w;
                    }
                    if title.is_some() && workspace.is_some() {
                        return Some((title, workspace));
                    }
                }
            }
        }
    }

    // 2. Fallback: inspect `brain/<id>/metadata.json` or `summary.json` (read-only)
    if let Some(brain_dir) = find_antigravity_brain_dir(transcript_path) {
        for name in ["metadata.json", "summary.json", "conversation.json"] {
            let meta_path = brain_dir.join(name);
            if meta_path.is_file() {
                if let Ok(raw) = fs::read(&meta_path) {
                    if let Ok(doc) = serde_json::from_slice::<Value>(&raw) {
                        if title.is_none() {
                            title = string_at(&doc, &["title"])
                                .or_else(|| string_at(&doc, &["summaryTitle"]))
                                .or_else(|| string_at(&doc, &["name"]));
                        }
                        if workspace.is_none() {
                            workspace = extract_workspace_value(&doc);
                        }
                    }
                }
            }
        }
    }

    if title.is_some() || workspace.is_some() {
        Some((title, workspace))
    } else {
        None
    }
}

fn find_antigravity_brain_dir(transcript_path: &Path) -> Option<PathBuf> {
    let mut cur = transcript_path.parent()?;
    for _ in 0..4 {
        if cur.file_name().and_then(|n| n.to_str()) == Some(".system_generated") {
            return cur.parent().map(Path::to_path_buf);
        }
        cur = cur.parent()?;
    }
    None
}

fn extract_workspace_value(doc: &Value) -> Option<String> {
    for key in [
        "workspacePath",
        "workspace_path",
        "workspace",
        "workspaceUri",
        "workspace_uri",
        "projectPath",
        "project_path",
        "project",
        "cwd",
        "rootPath",
        "root_path",
    ] {
        if let Some(s) = doc.get(key).and_then(Value::as_str).filter(|v| !v.is_empty()) {
            return Some(s.strip_prefix("file://").unwrap_or(s).to_owned());
        }
    }
    if let Some(arr) = doc.get("workspaces").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item
                .as_str()
                .or_else(|| item.get("path").and_then(Value::as_str))
                .or_else(|| item.get("uri").and_then(Value::as_str))
                .filter(|v| !v.is_empty())
            {
                return Some(s.strip_prefix("file://").unwrap_or(s).to_owned());
            }
        }
    }
    None
}

fn lookup_summary_in_conn(
    conn: &Connection,
    conversation_id: &str,
) -> Option<(Option<String>, Option<String>)> {
    let tables = sqlite_table_names(conn);
    for table in [
        "conversation_summaries",
        "conversations",
        "summaries",
        "sessions",
    ] {
        if !tables.contains(table) {
            continue;
        }
        let Ok(rows) = query_table_maps(conn, &format!("SELECT * FROM \"{table}\"")) else {
            continue;
        };
        for row in rows {
            let row_id = map_str(
                &row,
                &[
                    "conversation_id",
                    "conversationId",
                    "cascade_id",
                    "session_id",
                    "sessionId",
                    "id",
                ],
            );
            if row_id.as_deref() != Some(conversation_id) {
                continue;
            }
            let title = map_str(&row, &["title", "summary_title", "name", "subject", "summary"]);
            let workspace = map_str(
                &row,
                &[
                    "workspace_path",
                    "workspacePath",
                    "workspace",
                    "workspace_uri",
                    "workspaceUri",
                    "project_path",
                    "project",
                    "cwd",
                    "root_path",
                ],
            )
            .map(|s| s.strip_prefix("file://").unwrap_or(&s).to_owned())
            .or_else(|| {
                row.get("workspaces")
                    .map(|v| parse_maybe_json(Some(v)))
                    .and_then(|v| {
                        v.as_array().and_then(|arr| {
                            arr.first().and_then(|x| {
                                x.as_str()
                                    .or_else(|| x.get("path").and_then(Value::as_str))
                                    .or_else(|| x.get("uri").and_then(Value::as_str))
                                    .map(|s| s.strip_prefix("file://").unwrap_or(s).to_owned())
                            })
                        })
                    })
            })
            .or_else(|| {
                row.get("metadata")
                    .or_else(|| row.get("data"))
                    .map(|v| parse_maybe_json(Some(v)))
                    .and_then(|v| extract_workspace_value(&v))
            });
            return Some((title, workspace));
        }
    }
    None
}

/// Captures a transaction-consistent, WAL-merged, self-contained SQLite byte snapshot
/// WITHOUT writing a single byte to the host database or its directory.
pub fn snapshot_sqlite_readonly(path: &Path) -> Result<Vec<u8>, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("cannot stat sqlite source: {e}"))?;
    if !meta.is_file() || meta.len() > MAX_SOURCE_BYTES {
        return Err(format!("sqlite source exceeds {MAX_SOURCE_BYTES} bytes"));
    }

    let wal_path = wal_sidecar_path(path, "-wal");
    let shm_path = wal_sidecar_path(path, "-shm");
    let mut has_wal = false;
    for side in [&wal_path, &shm_path] {
        match fs::symlink_metadata(side) {
            Ok(m) if !m.is_file() || m.len() > MAX_SOURCE_BYTES => {
                return Err("invalid or oversized SQLite sidecar".into())
            }
            Ok(m) => {
                if side == &wal_path {
                    has_wal = m.len() > 0;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }

    // Strategy 1 (preferred for active WAL DBs or standard DBs):
    // Copy host files into an isolated temp dir when WAL exists OR when immutable read fails,
    // OR open directly read-only + Backup so host directory is NEVER touched (no -shm creation!).
    if !has_wal {
        // Pure immutable read-only backup or direct byte read: guaranteed zero host writes
        // (does not even create a -shm file in host dir).
        let bytes = crate::provider::snapshot(path)?;
        if is_sqlite_bytes(&bytes) {
            return Ok(bytes);
        }
    }

    // Strategy 2: WAL is present. First try live SQLITE_OPEN_READ_ONLY + Backup API
    // (respects SQLite's own WAL reader snapshot protocol, zero host writes when -shm exists).
    if shm_path.exists() {
        if let Ok(bytes) = backup_from_readonly_connection(path, false) {
            return Ok(bytes);
        }
    }

    // Strategy 3: copy the DB and WAL into an
    // isolated temp directory and run SQLite Backup there to materialize all WAL frames cleanly.
    backup_via_isolated_copy(path, &wal_path)
}

fn backup_from_readonly_connection(path: &Path, immutable: bool) -> Result<Vec<u8>, String> {
    let uri = sqlite_readonly_uri(path, immutable);
    let src = Connection::open_with_flags(
        &uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("readonly open failed: {e}"))?;
    let _ = src.busy_timeout(Duration::from_millis(250));
    let _ = src.execute_batch("PRAGMA query_only = ON;");

    let scratch = Scratch::create("sqlite-backup")?;
    let dir = &scratch.0;
    let dst_path = dir.join("backup.sqlite");
    let res = (|| -> Result<Vec<u8>, String> {
        let mut dst = Connection::open(&dst_path).map_err(|e| e.to_string())?;
        {
            backup_bounded(&src, &mut dst)?;
        }
        drop(dst);
        fs::read(&dst_path).map_err(|e| e.to_string())
    })();
    res
}

fn backup_via_isolated_copy(db_path: &Path, wal_path: &Path) -> Result<Vec<u8>, String> {
    let scratch = Scratch::create("sqlite-walcopy")?;
    let dir = &scratch.0;
    let copied_db = dir.join("copy.sqlite");
    let copied_wal = dir.join("copy.sqlite-wal");
    let out_db = dir.join("materialized.sqlite");

    let res = (|| -> Result<Vec<u8>, String> {
        let stamp = |path: &Path| -> Result<_, String> {
            let m = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
            if !m.is_file() || m.len() > MAX_SOURCE_BYTES {
                return Err("invalid SQLite snapshot input".into());
            }
            Ok((m.len(), m.modified().map_err(|e| e.to_string())?))
        };
        let before = (stamp(db_path)?, stamp(wal_path)?);
        for (from, to) in [(db_path, &copied_db), (wal_path, &copied_wal)] {
            fs::write(to, crate::provider::snapshot(from)?).map_err(|e| e.to_string())?;
        }
        if before != (stamp(db_path)?, stamp(wal_path)?) {
            return Err("SQLite source changed during snapshot".into());
        }
        // Open the isolated copy (NOT the host DB!) to fold WAL frames into a single
        // clean snapshot via SQLite's Backup API.
        let src = Connection::open_with_flags(
            &copied_db,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("cannot open isolated sqlite copy: {e}"))?;
        let mut dst = Connection::open(&out_db).map_err(|e| e.to_string())?;
        {
            backup_bounded(&src, &mut dst)?;
        }
        drop(dst);
        drop(src);
        fs::read(&out_db).map_err(|e| e.to_string())
    })();
    res
}

pub(crate) fn sqlite_table_names(conn: &Connection) -> HashSet<String> {
    let mut stmt = match conn.prepare("SELECT name FROM sqlite_master WHERE type='table'") {
        Ok(s) => s,
        Err(_) => return HashSet::new(),
    };
    let rows = match stmt.query_map([], |row| row.get::<_, String>(0)) {
        Ok(r) => r,
        Err(_) => return HashSet::new(),
    };
    rows.filter_map(Result::ok).collect()
}

fn sqlite_table_columns(conn: &Connection, table: &str) -> HashSet<String> {
    let sql = format!("PRAGMA table_info(\"{}\")", table.replace('"', "\"\""));
    let mut stmt = match conn.prepare(&sql) {
        Ok(s) => s,
        Err(_) => return HashSet::new(),
    };
    let rows = match stmt.query_map([], |row| row.get::<_, String>(1)) {
        Ok(r) => r,
        Err(_) => return HashSet::new(),
    };
    rows.filter_map(Result::ok).collect()
}

fn sqlite_value_to_json(val: rusqlite::types::ValueRef<'_>) -> Value {
    use rusqlite::types::ValueRef;
    match val {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => Value::String(hex::encode(b)),
    }
}

/// Fetches all rows from a table as `Vec<serde_json::Map<String, Value>>` for schema-flexible reading.
fn query_table_maps(
    conn: &Connection,
    sql: &str,
) -> Result<Vec<serde_json::Map<String, Value>>, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let col_names: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let mut map = serde_json::Map::with_capacity(col_names.len());
        for (i, name) in col_names.iter().enumerate() {
            let v = row.get_ref(i).map_err(|e| e.to_string())?;
            map.insert(name.clone(), sqlite_value_to_json(v));
        }
        out.push(map);
    }
    Ok(out)
}

fn map_str(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(v) = map.get(*key) {
            if let Some(s) = v.as_str() {
                if !s.is_empty() {
                    return Some(s.to_owned());
                }
            } else if let Some(n) = v.as_i64() {
                return Some(n.to_string());
            }
        }
    }
    None
}

fn map_bool(map: &serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    for key in keys {
        if let Some(v) = map.get(*key) {
            if let Some(b) = v.as_bool() {
                if b {
                    return true;
                }
            } else if let Some(i) = v.as_i64() {
                if i != 0 {
                    return true;
                }
            } else if let Some(s) = v.as_str() {
                if matches!(
                    s.to_ascii_lowercase().as_str(),
                    "1" | "true"
                        | "yes"
                        | "reverted"
                        | "rewound"
                        | "compacted"
                        | "inactive"
                        | "archived"
                ) {
                    return true;
                }
            }
        }
    }
    false
}

fn map_ts(map: &serde_json::Map<String, Value>, keys: &[&str]) -> u64 {
    for key in keys {
        if let Some(v) = map.get(*key) {
            if let Some(ts) = parse_timestamp_json(v) {
                return ts;
            }
        }
    }
    0
}

fn parse_maybe_json(value: Option<&Value>) -> Value {
    match value {
        Some(Value::String(s)) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| json!(s)),
        Some(other) => other.clone(),
        None => Value::Null,
    }
}

fn discover_sqlite_files(
    kind: ProviderKind,
    roots: &[PathBuf],
    preferred_names: &[&str],
    allow_any_sqlite: bool,
) -> Result<Vec<SourceUnit>, String> {
    let mut output = Vec::new();
    let mut seen = HashSet::new();
    for root in roots {
        if !root.exists() {
            continue;
        }
        for entry in WalkDir::new(root)
            .follow_links(false)
            .into_iter()
            .filter_map(Result::ok)
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            let name = path
                .file_name()
                .and_then(|v| v.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            // Never discover SQLite sidecar files as primary units
            if name.ends_with("-wal") || name.ends_with("-shm") || name.ends_with("-journal") {
                continue;
            }
            let matched = preferred_names.iter().any(|p| name == *p)
                || (allow_any_sqlite
                    && (name.ends_with(".sqlite")
                        || name.ends_with(".sqlite3")
                        || name.ends_with(".db")));
            if !matched {
                continue;
            }
            if !seen.insert(normalize_path(path)) {
                continue;
            }
            output.push(make_single_file_unit(
                kind,
                path.to_path_buf(),
                "sqlite-db",
                true,
            )?);
        }
    }
    output.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(output)
}

fn snapshot_sqlite_unit(source: &SourceUnit) -> Result<SourceSnapshot, String> {
    let mut artifacts = Vec::new();
    for artifact in &source.artifacts {
        let bytes = if artifact.role == "sqlite-db"
            || artifact
                .path
                .to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".sqlite")
            || artifact
                .path
                .to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".sqlite3")
            || artifact
                .path
                .to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".db")
        {
            snapshot_sqlite_readonly(&artifact.path)?
        } else {
            crate::provider::snapshot(&artifact.path)?
        };
        artifacts.push(SnapshotArtifact {
            source: artifact.clone(),
            bytes,
        });
    }
    Ok(SourceSnapshot {
        unit: source.clone(),
        artifacts,
    })
}

fn sqlite_watch_targets_for_roots(roots: &[PathBuf], preferred_names: &[&str]) -> Vec<WatchTarget> {
    let mut targets = Vec::new();
    for root in roots {
        targets.push(WatchTarget::Tree { path: root.clone() });
        for name in preferred_names {
            let db = root.join(name);
            targets.push(WatchTarget::ExactFile {
                path: wal_sidecar_path(&db, "-wal"),
            });
        }
    }
    targets
}

// ============================================================================
// 6. DimagentAdapter (USL exclusive: ~/.dimcode/v2/dimcode.sqlite WAL)
// ============================================================================

pub struct DimagentAdapter;

impl ProviderAdapter for DimagentAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Dimagent
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        discover_sqlite_files(
            ProviderKind::Dimagent,
            roots,
            &["dimcode.sqlite", "dimagent.sqlite"],
            true,
        )
    }

    fn snapshot(&self, source: &SourceUnit) -> Result<SourceSnapshot, String> {
        snapshot_sqlite_unit(source)
    }

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let artifact = snapshot
            .artifacts
            .first()
            .ok_or("dimagent snapshot has no artifacts")?;
        self.parse_snapshot(&artifact.source.path, &artifact.bytes, from_offset)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        _from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let db = SnapshotSqlite::open_bytes(snapshot)?;
        let conn = db.conn();
        let tables = sqlite_table_names(conn);
        if !tables.contains("sessions") || !tables.contains("messages") {
            return Err("dimagent sqlite missing required sessions/messages tables".into());
        }
        let logical = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("dimcode.sqlite");

        let sessions = query_table_maps(conn, "SELECT * FROM sessions")?;
        let states_by_session: HashMap<String, serde_json::Map<String, Value>> =
            if tables.contains("session_states") {
                query_table_maps(conn, "SELECT * FROM session_states")
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|m| map_str(&m, &["sessionId", "session_id"]).map(|id| (id, m)))
                    .collect()
            } else {
                HashMap::new()
            };

        let mut output = Vec::new();
        let mut session_meta: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();

        for row in &sessions {
            let sid = match map_str(row, &["sessionId", "session_id", "id"]) {
                Some(s) => s,
                None => continue,
            };
            let cwd = map_str(row, &["cwd", "project"]);
            let title = map_str(row, &["title"]);
            let created_ms = map_ts(row, &["createdAt", "created_at", "updatedAt"]);
            let state = states_by_session.get(&sid);
            let provider_id = state.and_then(|s| map_str(s, &["selectedProviderId"]));
            let model_id = state.and_then(|s| map_str(s, &["selectedModelId"]));

            session_meta.insert(sid.clone(), (cwd.clone(), title.clone()));
            output.push(make_structured_event(
                logical,
                sid.clone(),
                format!("{sid}:session"),
                "session.started",
                created_ms,
                Some("active"),
                cwd.as_deref(),
                title.as_deref(),
                json!({
                    "nativeType": "dimagent.session",
                    "status": row.get("status").cloned().unwrap_or(Value::Null),
                    "version": row.get("version").cloned().unwrap_or(Value::Null),
                    "selectedProviderId": provider_id,
                    "selectedModelId": model_id,
                }),
            ));
        }

        let msg_cols = sqlite_table_columns(conn, "messages");
        let order_clause = if msg_cols.contains("orderKey") {
            "ORDER BY orderKey ASC"
        } else if msg_cols.contains("createdAt") {
            "ORDER BY createdAt ASC"
        } else {
            "ORDER BY rowid ASC"
        };
        let messages = query_table_maps(conn, &format!("SELECT * FROM messages {order_clause}"))?;
        for row in messages {
            let sid = match map_str(&row, &["sessionId", "session_id"]) {
                Some(s) => s,
                None => continue,
            };
            let mid = map_str(&row, &["messageId", "message_id", "id"])
                .unwrap_or_else(|| format!("msg:{}", output.len()));
            let role = map_str(&row, &["role"]).unwrap_or_else(|| "unknown".into());
            let parts = parse_maybe_json(row.get("parts"));
            let attachments = parse_maybe_json(row.get("attachments"));
            let tool_meta = parse_maybe_json(row.get("toolMetadata"));
            let metadata = parse_maybe_json(row.get("metadata"));
            let run_id =
                string_at(&metadata, &["runId"]).or_else(|| string_at(&tool_meta, &["runId"]));
            let ts_ms = map_ts(&row, &["createdAt", "updatedAt", "created_at"]);
            let (cwd, title) = session_meta.get(&sid).cloned().unwrap_or((None, None));

            let canonical_role = if role == "tool_result" {
                "tool"
            } else {
                role.as_str()
            };
            let event_type = if canonical_role == "tool" {
                "tool.completed"
            } else {
                "message.created"
            };
            output.push(make_structured_event(
                logical,
                sid.clone(),
                mid.clone(),
                event_type,
                ts_ms,
                Some(metadata["visibility"].as_str().unwrap_or("active")),
                cwd.as_deref(),
                title.as_deref(),
                json!({
                    "nativeType": format!("dimagent.message.{role}"),
                    "runId": run_id,
                    "message": {
                        "id": mid,
                        "role": canonical_role,
                        "content": parts,
                    },
                    "attachments": attachments,
                    "toolMetadata": tool_meta,
                    "metadata": metadata,
                }),
            ));

            // Emit correlated tool.called events for assistant tool_use blocks.
            if let Some(arr) = parts.as_array() {
                for (idx, part) in arr.iter().enumerate() {
                    if string_at(part, &["type"]).as_deref() == Some("tool_use") {
                        let call_id =
                            string_at(part, &["id"]).unwrap_or_else(|| format!("{mid}:tool:{idx}"));
                        let name = string_at(part, &["name"]).unwrap_or_else(|| "unknown".into());
                        output.push(make_structured_event(
                            logical,
                            sid.clone(),
                            format!("{mid}:call:{call_id}"),
                            "tool.called",
                            ts_ms,
                            Some("active"),
                            cwd.as_deref(),
                            title.as_deref(),
                            json!({
                                "nativeType": "dimagent.tool_use",
                                "runId": run_id,
                                "tool": {
                                    "callId": call_id,
                                    "name": name,
                                    "input": part.get("input").cloned().unwrap_or(Value::Null),
                                }
                            }),
                        ));
                    }
                }
            }
        }
        Ok(output)
    }

    fn watch_targets(&self, roots: &[PathBuf]) -> Vec<WatchTarget> {
        sqlite_watch_targets_for_roots(roots, &["dimcode.sqlite"])
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "sqlite-wal",
            watch_mode: "typed",
        }
    }
}

// ============================================================================
// 7. OpencodeAdapter (opencode.db V1 + V2 + revert inactive preservation)
// ============================================================================

pub struct OpencodeAdapter;

impl ProviderAdapter for OpencodeAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Opencode
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        discover_sqlite_files(
            ProviderKind::Opencode,
            roots,
            &["opencode.db", "opencode.sqlite"],
            true,
        )
    }

    fn snapshot(&self, source: &SourceUnit) -> Result<SourceSnapshot, String> {
        snapshot_sqlite_unit(source)
    }

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let artifact = snapshot
            .artifacts
            .first()
            .ok_or("opencode snapshot has no artifacts")?;
        self.parse_snapshot(&artifact.source.path, &artifact.bytes, from_offset)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        _from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let db = SnapshotSqlite::open_bytes(snapshot)?;
        let conn = db.conn();
        let tables = sqlite_table_names(conn);
        let logical = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("opencode.db");

        // V2 schema: singular `session`, `message`, optional `part`
        if tables.contains("session") && tables.contains("message") {
            return parse_opencode_v2(conn, logical, &tables);
        }
        // V1 schema: plural `sessions`, `messages`
        if tables.contains("sessions") && tables.contains("messages") {
            return parse_opencode_v1(conn, logical);
        }
        Err(
            "opencode database missing V1 (sessions/messages) or V2 (session/message) tables"
                .into(),
        )
    }

    fn watch_targets(&self, roots: &[PathBuf]) -> Vec<WatchTarget> {
        sqlite_watch_targets_for_roots(roots, &["opencode.db"])
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "sqlite-wal",
            watch_mode: "typed",
        }
    }
}

fn parse_opencode_v2(
    conn: &Connection,
    logical: &str,
    tables: &HashSet<String>,
) -> Result<Vec<ParsedNativeEvent>, String> {
    let sessions = query_table_maps(conn, "SELECT * FROM session")?;
    let mut output = Vec::new();
    let mut session_info: HashMap<String, (Option<String>, Option<String>, Option<String>)> =
        HashMap::new();

    for row in &sessions {
        let sid = match map_str(row, &["id"]) {
            Some(s) => s,
            None => continue,
        };
        let dir = map_str(row, &["directory", "project_path", "cwd"]);
        let title = map_str(row, &["title"]);
        let parent_id = map_str(row, &["parent_id", "parentId"]);
        let revert_raw = parse_maybe_json(row.get("revert"));
        let revert_msg_id = string_at(&revert_raw, &["messageID"])
            .or_else(|| string_at(&revert_raw, &["messageId"]))
            .or_else(|| revert_raw.as_str().map(str::to_owned));
        let ts = map_ts(row, &["time_created", "created_at", "time_updated"]);
        session_info.insert(
            sid.clone(),
            (dir.clone(), title.clone(), revert_msg_id.clone()),
        );
        output.push(make_structured_event(
            logical,
            sid.clone(),
            format!("{sid}:session"),
            "session.started",
            ts,
            Some("active"),
            dir.as_deref(),
            title.as_deref(),
            json!({
                "nativeType": "opencode.v2.session",
                "parentSessionId": parent_id,
                "revert": revert_raw,
            }),
        ));
    }

    let mut parts_by_message: HashMap<String, Vec<Value>> = HashMap::new();
    if tables.contains("part") {
        for p in query_table_maps(
            conn,
            "SELECT * FROM part ORDER BY time_created ASC, rowid ASC",
        )
        .unwrap_or_default()
        {
            if let Some(mid) = map_str(&p, &["message_id", "messageId"]) {
                let data = parse_maybe_json(p.get("data"));
                parts_by_message.entry(mid).or_default().push(data);
            }
        }
    }

    let messages = query_table_maps(
        conn,
        "SELECT * FROM message ORDER BY session_id ASC, time_created ASC, rowid ASC",
    )?;
    // Determine revert boundary timestamp per session so messages at or after revert.messageID
    // are marked visibility: "inactive" without losing any data.
    let mut revert_cutoff_by_session: HashMap<String, u64> = HashMap::new();
    for m in &messages {
        let sid = match map_str(m, &["session_id", "sessionId"]) {
            Some(s) => s,
            None => continue,
        };
        let mid = map_str(m, &["id"]).unwrap_or_default();
        if let Some((_, _, Some(ref revert_id))) = session_info.get(&sid) {
            if &mid == revert_id {
                let ts = map_ts(m, &["time_created", "created_at"]);
                revert_cutoff_by_session.insert(sid, ts);
            }
        }
    }

    for m in messages {
        let sid = match map_str(&m, &["session_id", "sessionId"]) {
            Some(s) => s,
            None => continue,
        };
        let mid = map_str(&m, &["id"]).unwrap_or_else(|| format!("msg:{}", output.len()));
        let data = parse_maybe_json(m.get("data"));
        let ts = map_ts(&m, &["time_created", "created_at", "time_updated"])
            .max(timestamp_from_value(&data));
        let role = string_at(&data, &["role"])
            .or_else(|| map_str(&m, &["role"]))
            .unwrap_or_else(|| "assistant".into());
        let (dir, title, revert_id) = session_info
            .get(&sid)
            .cloned()
            .unwrap_or((None, None, None));

        let is_reverted = map_bool(&m, &["reverted", "is_reverted"])
            || data
                .get("reverted")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            || revert_id.as_deref() == Some(mid.as_str())
            || revert_cutoff_by_session
                .get(&sid)
                .is_some_and(|cutoff| ts >= *cutoff && *cutoff > 0);
        let visibility = if is_reverted { "inactive" } else { "active" };

        let parts = parts_by_message.remove(&mid).unwrap_or_default();
            let has_tool = parts.iter().any(|p| {
                string_at(p, &["type"])
                    .map(|t| t.contains("tool"))
                    .unwrap_or(false)
            });
            let mut subagents = Vec::new();
            for (pidx, part) in parts.iter().enumerate() {
                let ptype = string_at(part, &["type"]).unwrap_or_default();
                let tool_name = string_at(part, &["tool"]).unwrap_or_default();
                if ptype == "subtask" || ptype == "agent" || tool_name.eq_ignore_ascii_case("task") {
                    let sub_id = string_at(part, &["sessionID"])
                        .or_else(|| string_at(part, &["callID"]))
                        .or_else(|| string_at(part, &["id"]))
                        .unwrap_or_else(|| format!("{mid}:sub:{pidx}"));
                    subagents.push(json!({
                        "subagentId": sub_id,
                        "parentToolCallId": string_at(part, &["callID"]),
                        "agentKind": string_at(part, &["agent"]).unwrap_or_else(|| ptype.clone()),
                        "title": string_at(part, &["description"]).or_else(|| string_at(part, &["prompt"])),
                        "model": string_at(part, &["model"]).or_else(|| string_at(&data, &["modelID"])),
                        "status": string_at(part, &["state", "status"]).unwrap_or_else(|| "completed".into()),
                        "startedAtMs": ts,
                        "eventCount": 1
                    }));
                }
            }
            let event_type = if role == "tool" {
                "tool.completed"
            } else {
                "message.created"
            };

            let mut ev_payload = json!({
                "nativeType": "opencode.v2.message",
                "reverted": is_reverted,
                "hasToolParts": has_tool,
                "model": string_at(&data, &["modelID"]).or_else(|| string_at(&data, &["model"])),
                "tokens": data.get("tokens").cloned().unwrap_or(Value::Null),
                "message": {
                    "id": mid,
                    "role": role,
                    "content": parts,
                    "data": data,
                }
            });
            if !subagents.is_empty() {
                ev_payload["subagents"] = Value::Array(subagents);
            }
            output.push(make_structured_event(
                logical,
                sid,
                mid.clone(),
                event_type,
                ts,
                Some(visibility),
                dir.as_deref(),
                title.as_deref(),
                ev_payload,
            ));
    }
    Ok(output)
}

fn parse_opencode_v1(conn: &Connection, logical: &str) -> Result<Vec<ParsedNativeEvent>, String> {
    let sessions = query_table_maps(conn, "SELECT * FROM sessions")?;
    let mut output = Vec::new();
    let mut session_info: HashMap<String, (Option<String>, Option<String>, Option<String>)> =
        HashMap::new();

    for row in &sessions {
        let sid = match map_str(row, &["id", "session_id"]) {
            Some(s) => s,
            None => continue,
        };
        let dir = map_str(row, &["directory", "project_path", "cwd"]);
        let title = map_str(row, &["title"]);
        let revert_id = map_str(row, &["revert_message_id", "revert"]);
        let ts = map_ts(row, &["created_at", "time_created", "updated_at"]);
        session_info.insert(sid.clone(), (dir.clone(), title.clone(), revert_id.clone()));
        output.push(make_structured_event(
            logical,
            sid.clone(),
            format!("{sid}:session"),
            "session.started",
            ts,
            Some("active"),
            dir.as_deref(),
            title.as_deref(),
            json!({
                "nativeType": "opencode.v1.session",
                "parentSessionId": map_str(row, &["parent_id", "parent_session_id"]),
                "revertMessageId": revert_id,
            }),
        ));
    }

    let messages = query_table_maps(conn, "SELECT * FROM messages ORDER BY rowid ASC")?;
    for m in messages {
        let sid = match map_str(&m, &["session_id", "sessionId"]) {
            Some(s) => s,
            None => continue,
        };
        let mid =
            map_str(&m, &["id", "message_id"]).unwrap_or_else(|| format!("msg:{}", output.len()));
        let role = map_str(&m, &["role"]).unwrap_or_else(|| "user".into());
        let parts = parse_maybe_json(m.get("parts").or_else(|| m.get("content")));
        let ts = map_ts(&m, &["created_at", "time_created", "updated_at"]);
        let (dir, title, revert_id) = session_info
            .get(&sid)
            .cloned()
            .unwrap_or((None, None, None));
        let is_reverted = map_bool(&m, &["reverted", "is_reverted"])
            || revert_id.as_deref() == Some(mid.as_str());
        let visibility = if is_reverted { "inactive" } else { "active" };
        let event_type = if role == "tool" {
            "tool.completed"
        } else {
            "message.created"
        };
        output.push(make_structured_event(
            logical,
            sid,
            mid.clone(),
            event_type,
            ts,
            Some(visibility),
            dir.as_deref(),
            title.as_deref(),
            json!({
                "nativeType": "opencode.v1.message",
                "reverted": is_reverted,
                "model": map_str(&m, &["model"]),
                "message": {
                    "id": mid,
                    "role": role,
                    "content": parts,
                }
            }),
        ));
    }
    Ok(output)
}

// ============================================================================
// 8. CopilotAdapter (VS Code chatSessions JSON/JSONL + Chronicle/CLI SQLite)
// ============================================================================

pub struct CopilotAdapter;

impl ProviderAdapter for CopilotAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Copilot
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        let mut output = Vec::new();
        let mut seen = HashSet::new();
        for root in roots {
            if !root.exists() {
                continue;
            }
            for entry in WalkDir::new(root)
                .follow_links(false)
                .into_iter()
                .filter_map(Result::ok)
            {
                if !entry.file_type().is_file() {
                    continue;
                }
                let path = entry.path();
                let name = path
                    .file_name()
                    .and_then(|v| v.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if name.ends_with("-wal") || name.ends_with("-shm") || name.ends_with("-journal") {
                    continue;
                }
                let path_str = path.to_string_lossy().replace('\\', "/");
                let is_chat_session = (path_str.contains("/chatSessions/")
                    || path_str.contains("/copilot/")
                    || path_str.contains("copilot"))
                    && (name.ends_with(".json") || name.ends_with(".jsonl"));
                let is_sqlite = matches!(
                    name.as_str(),
                    "session-store.db" | "chronicle.db" | "chronicle.sqlite" | "copilot.sqlite"
                ) || name.ends_with(".sqlite")
                    || name.ends_with(".db");

                if !is_chat_session && !is_sqlite {
                    continue;
                }
                if !seen.insert(normalize_path(path)) {
                    continue;
                }
                let role = if is_sqlite {
                    "sqlite-db"
                } else {
                    "copilot-chat-session"
                };
                output.push(make_single_file_unit(
                    ProviderKind::Copilot,
                    path.to_path_buf(),
                    role,
                    is_sqlite,
                )?);
            }
        }
        output.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(output)
    }

    fn snapshot(&self, source: &SourceUnit) -> Result<SourceSnapshot, String> {
        snapshot_sqlite_unit(source)
    }

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let artifact = snapshot
            .artifacts
            .first()
            .ok_or("copilot snapshot has no artifacts")?;
        self.parse_snapshot(&artifact.source.path, &artifact.bytes, from_offset)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        if is_sqlite_bytes(snapshot) {
            return parse_copilot_sqlite(path, snapshot);
        }
        let logical = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("copilot-session.json");
        let name_lower = logical.to_ascii_lowercase();
        if name_lower.ends_with(".jsonl") {
            return parse_copilot_jsonl(path, logical, snapshot, from_offset);
        }
        parse_copilot_json(path, logical, snapshot)
    }

    fn watch_targets(&self, roots: &[PathBuf]) -> Vec<WatchTarget> {
        sqlite_watch_targets_for_roots(
            roots,
            &["session-store.db", "chronicle.db", "chronicle.sqlite"],
        )
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "hybrid",
            watch_mode: "typed",
        }
    }
}

fn parse_copilot_json(
    path: &Path,
    logical: &str,
    snapshot: &[u8],
) -> Result<Vec<ParsedNativeEvent>, String> {
    let doc: Value = serde_json::from_slice(snapshot)
        .map_err(|e| format!("malformed Copilot JSON session: {e}"))?;
    let sid = string_at(&doc, &["sessionId"])
        .or_else(|| string_at(&doc, &["id"]))
        .or_else(|| path.file_stem().and_then(|v| v.to_str()).map(str::to_owned))
        .unwrap_or_else(|| "copilot-session".into());
    let title = string_at(&doc, &["customTitle"]).or_else(|| string_at(&doc, &["title"]));
    let project = string_at(&doc, &["workspace", "uri"])
        .or_else(|| string_at(&doc, &["cwd"]))
        .or_else(|| string_at(&doc, &["project"]));
    let created_ms = timestamp_from_value(&doc).max(
        doc.get("creationDate")
            .and_then(parse_timestamp_json)
            .unwrap_or(0),
    );

    let mut output = vec![make_structured_event(
        logical,
        sid.clone(),
        format!("{sid}:session"),
        "session.started",
        created_ms,
        Some("active"),
        project.as_deref(),
        title.as_deref(),
        json!({
            "nativeType": "copilot.vscode.session",
            "requesterUsername": doc.get("requesterUsername"),
            "responderUsername": doc.get("responderUsername"),
        }),
    )];

    if let Some(messages) = doc
        .get("messages")
        .and_then(Value::as_array)
        .filter(|v| !v.is_empty())
    {
        for (idx, item) in messages.iter().enumerate() {
            output.push(make_structured_event(
                logical,
                sid.clone(),
                string_at(item, &["id"]).unwrap_or_else(|| format!("{sid}:m{idx}")),
                if item["role"] == "tool" {
                    "tool.completed"
                } else {
                    "message.created"
                },
                timestamp_from_value(item).max(created_ms),
                Some(item["visibility"].as_str().unwrap_or("active")),
                project.as_deref(),
                title.as_deref(),
                json!({"nativeType":"copilot.vscode.message", "message":item}),
            ));
        }
    } else if let Some(requests) = doc.get("requests").and_then(Value::as_array) {
        for (idx, req) in requests.iter().enumerate() {
            let req_id = string_at(req, &["requestId"])
                .or_else(|| string_at(req, &["id"]))
                .unwrap_or_else(|| format!("req-{idx}"));
            let ts = req
                .get("timestamp")
                .and_then(parse_timestamp_json)
                .unwrap_or(created_ms);
            let user_text = string_at(req, &["message", "text"])
                .or_else(|| string_at(req, &["message"]))
                .unwrap_or_default();
            output.push(make_structured_event(
                logical,
                sid.clone(),
                format!("{req_id}:user"),
                "message.created",
                ts,
                Some("active"),
                project.as_deref(),
                title.as_deref(),
                json!({
                    "nativeType": "copilot.request",
                    "message": {
                        "id": format!("{req_id}:user"),
                        "role": "user",
                        "content": [{"type": "text", "text": user_text}],
                    },
                    "variableData": req.get("variableData"),
                }),
            ));
            if let Some(resp) = req.get("response") {
                let mut text_parts = Vec::new();
                if let Some(arr) = resp.as_array() {
                    for chunk in arr {
                        if let Some(v) = string_at(chunk, &["value"]) {
                            text_parts.push(v);
                        } else if let Some(v) = chunk.as_str() {
                            text_parts.push(v.to_owned());
                        }
                    }
                } else if let Some(s) = resp.as_str() {
                    text_parts.push(s.to_owned());
                }
                output.push(make_structured_event(
                    logical,
                    sid.clone(),
                    format!("{req_id}:assistant"),
                    "message.created",
                    ts,
                    Some("active"),
                    project.as_deref(),
                    title.as_deref(),
                    json!({
                        "nativeType": "copilot.response",
                        "message": {
                            "id": format!("{req_id}:assistant"),
                            "role": "assistant",
                            "content": [{"type": "text", "text": text_parts.join("")}],
                        },
                        "result": req.get("result"),
                    }),
                ));
            }
        }
    }
    Ok(output)
}

fn parse_copilot_jsonl(
    path: &Path,
    logical: &str,
    snapshot: &[u8],
    from_offset: u64,
) -> Result<Vec<ParsedNativeEvent>, String> {
    let lines = parse_jsonl_lines(snapshot, true)?;
    let mut sid = path
        .file_stem()
        .and_then(|v| v.to_str())
        .unwrap_or("copilot-session")
        .to_owned();
    let mut output = Vec::new();
    for line in lines {
        if let Some(found) = string_at(&line.value, &["sessionId"])
            .or_else(|| string_at(&line.value, &["v", "sessionId"]))
        {
            sid = found;
        }
        if line.end <= from_offset {
            continue;
        }
        let ts = timestamp_from_value(&line.value);
        let event_type = classify_generic_event_type(&line.value);
        let identity = string_at(&line.value, &["requestId"])
            .or_else(|| string_at(&line.value, &["id"]))
            .unwrap_or_else(|| format!("line:{}", line.start));
        let project = string_at(&line.value, &["cwd"])
            .or_else(|| string_at(&line.value, &["v", "workspace", "uri"]));
        let title = string_at(&line.value, &["customTitle"])
            .or_else(|| string_at(&line.value, &["v", "customTitle"]));
        let mut event = json!({
            "schemaVersion": "1.0",
            "type": event_type,
            "timestampMs": ts,
            "nativeType": "copilot.jsonl",
            "entry": line.value,
        });
        if let Some(p) = project {
            event["project"] = json!(p);
        }
        if let Some(t) = title {
            event["title"] = json!(t);
        }
        output.push(ParsedNativeEvent {
            native_session_id: sid.clone(),
            native_identity: identity,
            event_type: event_type.into(),
            timestamp_ms: ts,
            byte_start: line.start,
            byte_end: line.end,
            evidence_spans: vec![evidence_span(logical, line.start, line.end, &line.raw)],
            raw: line.raw,
            entity_revision: 1,
            event,
        });
    }
    Ok(output)
}

fn parse_copilot_sqlite(path: &Path, snapshot: &[u8]) -> Result<Vec<ParsedNativeEvent>, String> {
    let db = SnapshotSqlite::open_bytes(snapshot)?;
    let conn = db.conn();
    let tables = sqlite_table_names(conn);
    let logical = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("session-store.db");
    let mut output = Vec::new();
    let mut session_meta: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();

    if tables.contains("sessions") {
        for row in query_table_maps(conn, "SELECT * FROM sessions")? {
            let sid = match map_str(&row, &["id", "session_id", "sessionId"]) {
                Some(s) => s,
                None => continue,
            };
            let cwd = map_str(&row, &["cwd", "repository", "workspace", "project"]);
            let title = map_str(&row, &["summary", "title"]);
            let ts = map_ts(&row, &["created_at", "updated_at", "timestamp"]);
            session_meta.insert(sid.clone(), (cwd.clone(), title.clone()));
            output.push(make_structured_event(
                logical,
                sid.clone(),
                format!("{sid}:session"),
                "session.started",
                ts,
                Some("active"),
                cwd.as_deref(),
                title.as_deref(),
                json!({
                    "nativeType": "copilot.chronicle.session",
                    "branch": map_str(&row, &["branch"]),
                    "record": row,
                }),
            ));
        }
    }

    // Chronicle stores turns (`turns`) or messages (`messages` / `events`)
    if tables.contains("turns") {
        for row in query_table_maps(conn, "SELECT * FROM turns ORDER BY rowid ASC")? {
            let sid = match map_str(&row, &["session_id", "sessionId"]) {
                Some(s) => s,
                None => continue,
            };
            let turn_id = map_str(&row, &["id", "turn_index"])
                .unwrap_or_else(|| format!("turn:{}", output.len()));
            let ts = map_ts(&row, &["timestamp", "created_at"]);
            let (cwd, title) = session_meta.get(&sid).cloned().unwrap_or((None, None));
            if let Some(user_msg) = map_str(&row, &["user_message", "prompt"]) {
                output.push(make_structured_event(
                    logical,
                    sid.clone(),
                    format!("{turn_id}:user"),
                    "message.created",
                    ts,
                    Some("active"),
                    cwd.as_deref(),
                    title.as_deref(),
                    json!({
                        "nativeType": "copilot.chronicle.turn.user",
                        "message": {"role": "user", "content": [{"type": "text", "text": user_msg}]},
                    }),
                ));
            }
            if let Some(asst_msg) = map_str(&row, &["assistant_response", "response"]) {
                output.push(make_structured_event(
                    logical,
                    sid.clone(),
                    format!("{turn_id}:assistant"),
                    "message.created",
                    ts,
                    Some("active"),
                    cwd.as_deref(),
                    title.as_deref(),
                    json!({
                        "nativeType": "copilot.chronicle.turn.assistant",
                        "message": {"role": "assistant", "content": [{"type": "text", "text": asst_msg}]},
                    }),
                ));
            }
        }
    }

    for table in ["messages", "events"] {
        if tables.contains(table) {
            for row in query_table_maps(conn, &format!("SELECT * FROM {table} ORDER BY rowid ASC"))?
            {
                let sid = match map_str(&row, &["session_id", "sessionId"]) {
                    Some(s) => s,
                    None => continue,
                };
                let id = map_str(&row, &["id", "event_id", "message_id"])
                    .unwrap_or_else(|| format!("{table}:{}", output.len()));
                let role = map_str(&row, &["role"]).unwrap_or_else(|| "assistant".into());
                let content = parse_maybe_json(row.get("content").or_else(|| row.get("data")));
                let ts = map_ts(&row, &["timestamp", "created_at"]);
                let (cwd, title) = session_meta.get(&sid).cloned().unwrap_or((None, None));
                output.push(make_structured_event(
                    logical,
                    sid,
                    id.clone(),
                    if role == "tool" {
                        "tool.completed"
                    } else {
                        "message.created"
                    },
                    ts,
                    Some("active"),
                    cwd.as_deref(),
                    title.as_deref(),
                    json!({
                        "nativeType": format!("copilot.chronicle.{table}"),
                        "message": {"id": id, "role": role, "content": content},
                    }),
                ));
            }
        }
    }
    Ok(output)
}

// ============================================================================
// 9. DevinAdapter (sessions.db SQLite + unreachable rewind chain inactive)
// ============================================================================

pub struct DevinAdapter;

impl ProviderAdapter for DevinAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Devin
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        discover_sqlite_files(
            ProviderKind::Devin,
            roots,
            &["sessions.db", "devin.db", "devin.sqlite"],
            true,
        )
    }

    fn snapshot(&self, source: &SourceUnit) -> Result<SourceSnapshot, String> {
        snapshot_sqlite_unit(source)
    }

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let artifact = snapshot
            .artifacts
            .first()
            .ok_or("devin snapshot has no artifacts")?;
        self.parse_snapshot(&artifact.source.path, &artifact.bytes, from_offset)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        _from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let db = SnapshotSqlite::open_bytes(snapshot)?;
        let conn = db.conn();
        let tables = sqlite_table_names(conn);
        let logical = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("sessions.db");
        let msg_table = if tables.contains("messages") {
            "messages"
        } else if tables.contains("events") {
            "events"
        } else {
            return Err("devin sqlite missing messages/events table".into());
        };

        let mut output = Vec::new();
        let mut session_info: HashMap<String, (Option<String>, Option<String>, Option<String>)> =
            HashMap::new();

        if tables.contains("sessions") {
            for row in query_table_maps(conn, "SELECT * FROM sessions")? {
                let sid = match map_str(&row, &["id", "session_id"]) {
                    Some(s) => s,
                    None => continue,
                };
                let cwd = map_str(&row, &["cwd", "workdir", "project"]);
                let title = map_str(&row, &["title", "name"]);
                let head = map_str(
                    &row,
                    &["head_id", "current_node_id", "active_message_id", "leaf_id"],
                );
                let ts = map_ts(&row, &["created_at", "updated_at", "timestamp"]);
                session_info.insert(sid.clone(), (cwd.clone(), title.clone(), head.clone()));
                output.push(make_structured_event(
                    logical,
                    sid.clone(),
                    format!("{sid}:session"),
                    "session.started",
                    ts,
                    Some("active"),
                    cwd.as_deref(),
                    title.as_deref(),
                    json!({
                        "nativeType": "devin.session",
                        "headId": head,
                    }),
                ));
            }
        }

        let rows = query_table_maps(
            conn,
            &format!("SELECT * FROM {msg_table} ORDER BY rowid ASC"),
        )?;
        let mut by_session: HashMap<String, Vec<serde_json::Map<String, Value>>> = HashMap::new();
        for row in rows {
            let sid = map_str(&row, &["session_id", "sessionId"])
                .unwrap_or_else(|| "devin-default".into());
            by_session.entry(sid).or_default().push(row);
        }

        for (sid, srows) in by_session {
            let (cwd, title, head) = session_info
                .get(&sid)
                .cloned()
                .unwrap_or((None, None, None));
            let nodes: Vec<(String, Option<String>)> = srows
                .iter()
                .enumerate()
                .map(|(idx, r)| {
                    let id = map_str(r, &["id", "message_id", "event_id"])
                        .unwrap_or_else(|| format!("node:{idx}"));
                    let parent = map_str(r, &["parent_id", "parentId"]);
                    (id, parent)
                })
                .collect();
            let (has_tree, active_ids) = compute_active_tree_ids(&nodes, head.as_deref());

            for (idx, row) in srows.into_iter().enumerate() {
                let id = nodes[idx].0.clone();
                let parent = nodes[idx].1.clone();
                let role =
                    map_str(&row, &["role", "kind", "type"]).unwrap_or_else(|| "assistant".into());
                let content = parse_maybe_json(
                    row.get("content")
                        .or_else(|| row.get("payload"))
                        .or_else(|| row.get("body")),
                );
                let ts = map_ts(&row, &["created_at", "timestamp", "ts"]);
                let explicitly_inactive = map_bool(&row, &["reverted", "rewound", "inactive"]);
                let unreachable = has_tree && !active_ids.contains(&id);
                let visibility = if explicitly_inactive || unreachable {
                    "inactive"
                } else {
                    "active"
                };
                let event_type = if role == "tool" || role.contains("tool_result") {
                    "tool.completed"
                } else if role.contains("tool_call") || role.contains("tool_use") {
                    "tool.called"
                } else {
                    "message.created"
                };
                output.push(make_structured_event(
                    logical,
                    sid.clone(),
                    id.clone(),
                    event_type,
                    ts,
                    Some(visibility),
                    cwd.as_deref(),
                    title.as_deref(),
                    json!({
                        "nativeType": format!("devin.{msg_table}"),
                        "parentId": parent,
                        "unreachable": unreachable,
                        "message": {
                            "id": id,
                            "role": role,
                            "content": content,
                        }
                    }),
                ));
            }
        }
        Ok(output)
    }

    fn watch_targets(&self, roots: &[PathBuf]) -> Vec<WatchTarget> {
        sqlite_watch_targets_for_roots(roots, &["sessions.db"])
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "sqlite-wal",
            watch_mode: "typed",
        }
    }
}

// ============================================================================
// 10. HermesAdapter (state.db SQLite + compacted/reverted history preserved)
// ============================================================================

pub struct HermesAdapter;

impl ProviderAdapter for HermesAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Hermes
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        discover_sqlite_files(
            ProviderKind::Hermes,
            roots,
            &["state.db", "hermes.db", "hermes.sqlite"],
            true,
        )
    }

    fn snapshot(&self, source: &SourceUnit) -> Result<SourceSnapshot, String> {
        snapshot_sqlite_unit(source)
    }

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let artifact = snapshot
            .artifacts
            .first()
            .ok_or("hermes snapshot has no artifacts")?;
        self.parse_snapshot(&artifact.source.path, &artifact.bytes, from_offset)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        _from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let db = SnapshotSqlite::open_bytes(snapshot)?;
        let conn = db.conn();
        let tables = sqlite_table_names(conn);
        let logical = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("state.db");
        if !tables.contains("sessions") && !tables.contains("messages") {
            return Err("hermes state.db missing sessions/messages tables".into());
        }

        let mut output = Vec::new();
        let mut session_meta: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();

        if tables.contains("sessions") {
            for row in query_table_maps(conn, "SELECT * FROM sessions")? {
                let sid = match map_str(&row, &["id", "session_id"]) {
                    Some(s) => s,
                    None => continue,
                };
                let cwd = map_str(&row, &["cwd", "project", "workspace"]);
                let title = map_str(&row, &["title", "name"]);
                let ts = map_ts(&row, &["created_at", "started_at", "updated_at"]);
                session_meta.insert(sid.clone(), (cwd.clone(), title.clone()));
                output.push(make_structured_event(
                    logical,
                    sid.clone(),
                    format!("{sid}:session"),
                    "session.started",
                    ts,
                    Some("active"),
                    cwd.as_deref(),
                    title.as_deref(),
                    json!({
                        "nativeType": "hermes.session",
                        "model": map_str(&row, &["model"]),
                        "source": map_str(&row, &["source", "platform"]),
                    }),
                ));
            }
        }

        if tables.contains("messages") {
            for row in query_table_maps(conn, "SELECT * FROM messages ORDER BY rowid ASC")? {
                let sid = match map_str(&row, &["session_id", "sessionId"]) {
                    Some(s) => s,
                    None => continue,
                };
                let mid = map_str(&row, &["id", "message_id"])
                    .unwrap_or_else(|| format!("msg:{}", output.len()));
                let role = map_str(&row, &["role"]).unwrap_or_else(|| "assistant".into());
                let content = parse_maybe_json(row.get("content").or_else(|| row.get("parts")));
                let tool_calls = parse_maybe_json(row.get("tool_calls"));
                let ts = map_ts(&row, &["timestamp", "created_at"]);
                let is_inactive = map_bool(
                    &row,
                    &[
                        "compacted",
                        "reverted",
                        "archived",
                        "is_compacted",
                        "is_reverted",
                    ],
                ) || row.get("active").and_then(Value::as_i64) == Some(0);
                let visibility = if is_inactive { "inactive" } else { "active" };
                let (cwd, title) = session_meta.get(&sid).cloned().unwrap_or((None, None));
                let event_type = if role == "tool" {
                    "tool.completed"
                } else {
                    "message.created"
                };
                output.push(make_structured_event(
                    logical,
                    sid,
                    mid.clone(),
                    event_type,
                    ts,
                    Some(visibility),
                    cwd.as_deref(),
                    title.as_deref(),
                    json!({
                        "nativeType": "hermes.message",
                        "compacted": map_bool(&row, &["compacted", "is_compacted"]),
                        "reverted": map_bool(&row, &["reverted", "is_reverted"]),
                        "toolCalls": tool_calls,
                        "message": {
                            "id": mid,
                            "role": role,
                            "content": content,
                        }
                    }),
                ));
            }
        }

        // Preserve compaction summaries and historical/archived pre-compaction records
        for comp_table in ["compactions", "compaction_history", "history"] {
            if tables.contains(comp_table) {
                for row in query_table_maps(
                    conn,
                    &format!("SELECT * FROM {comp_table} ORDER BY rowid ASC"),
                )? {
                    let sid = match map_str(&row, &["session_id", "sessionId"]) {
                        Some(s) => s,
                        None => continue,
                    };
                    let id = map_str(&row, &["id"])
                        .unwrap_or_else(|| format!("{comp_table}:{}", output.len()));
                    let ts = map_ts(&row, &["created_at", "timestamp"]);
                    let (cwd, title) = session_meta.get(&sid).cloned().unwrap_or((None, None));
                    let is_summary = row.contains_key("summary");
                    let mut rec_payload = json!({
                        "nativeType": format!("hermes.{comp_table}"),
                        "record": row,
                    });
                    if is_summary {
                        rec_payload["workflow"] = json!({
                            "workflowId": format!("hermes-compaction:{id}"),
                            "kind": "compaction",
                            "name": "hermes.compaction",
                            "triggerSource": "hermes",
                            "status": "completed",
                            "startedAtMs": ts,
                            "endedAtMs": ts,
                            "stepCount": 1
                        });
                    }
                    output.push(make_structured_event(
                        logical,
                        sid,
                        format!("{comp_table}:{id}"),
                        if is_summary {
                            "session.summary"
                        } else {
                            "message.created"
                        },
                        ts,
                        Some(if is_summary { "active" } else { "inactive" }),
                        cwd.as_deref(),
                        title.as_deref(),
                        rec_payload,
                    ));
                }
            }
        }
        Ok(output)
    }

    fn watch_targets(&self, roots: &[PathBuf]) -> Vec<WatchTarget> {
        sqlite_watch_targets_for_roots(roots, &["state.db"])
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "sqlite-wal",
            watch_mode: "typed",
        }
    }
}

// ============================================================================
// 11. KiroAdapter (local JSON/JSONL + kiro-cli/data.sqlite3)
// ============================================================================

pub struct KiroAdapter;

impl ProviderAdapter for KiroAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Kiro
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        let mut output = Vec::new();
        let mut seen = HashSet::new();
        for root in roots {
            if !root.exists() {
                continue;
            }
            for entry in WalkDir::new(root)
                .follow_links(false)
                .into_iter()
                .filter_map(Result::ok)
            {
                if !entry.file_type().is_file() {
                    continue;
                }
                let path = entry.path();
                let name = path
                    .file_name()
                    .and_then(|v| v.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if name.ends_with("-wal") || name.ends_with("-shm") || name.ends_with("-journal") {
                    continue;
                }
                let is_sqlite = name == "data.sqlite3"
                    || name.ends_with(".sqlite3")
                    || name.ends_with(".sqlite")
                    || name.ends_with(".db");
                let is_session_file = name.ends_with(".jsonl") || name.ends_with(".json");
                if !is_sqlite && !is_session_file {
                    continue;
                }
                if !seen.insert(normalize_path(path)) {
                    continue;
                }
                output.push(make_single_file_unit(
                    ProviderKind::Kiro,
                    path.to_path_buf(),
                    if is_sqlite {
                        "sqlite-db"
                    } else {
                        "kiro-session"
                    },
                    is_sqlite,
                )?);
            }
        }
        output.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(output)
    }

    fn snapshot(&self, source: &SourceUnit) -> Result<SourceSnapshot, String> {
        snapshot_sqlite_unit(source)
    }

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let artifact = snapshot
            .artifacts
            .first()
            .ok_or("kiro snapshot has no artifacts")?;
        self.parse_snapshot(&artifact.source.path, &artifact.bytes, from_offset)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        if is_sqlite_bytes(snapshot) {
            return parse_kiro_sqlite(path, snapshot);
        }
        let logical = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("kiro-session.json");
        if logical.to_ascii_lowercase().ends_with(".jsonl") {
            return parse_kiro_jsonl(path, logical, snapshot, from_offset);
        }
        parse_kiro_json(path, logical, snapshot)
    }

    fn watch_targets(&self, roots: &[PathBuf]) -> Vec<WatchTarget> {
        sqlite_watch_targets_for_roots(roots, &["data.sqlite3"])
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "hybrid",
            watch_mode: "typed",
        }
    }
}

fn parse_kiro_sqlite(path: &Path, snapshot: &[u8]) -> Result<Vec<ParsedNativeEvent>, String> {
    let db = SnapshotSqlite::open_bytes(snapshot)?;
    let conn = db.conn();
    let tables = sqlite_table_names(conn);
    let logical = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("data.sqlite3");
    let mut output = Vec::new();

    // kiro-cli stores conversations in `conversations_v2` (key, conversation_id, value JSON)
    // or `conversations` (key, value JSON)
    for table in ["conversations_v2", "conversations"] {
        if !tables.contains(table) {
            continue;
        }
        for row in query_table_maps(conn, &format!("SELECT * FROM {table} ORDER BY rowid ASC"))? {
            let key = map_str(&row, &["key", "workspace", "directory"]);
            let val = parse_maybe_json(row.get("value").or_else(|| row.get("data")));
            let sid = map_str(&row, &["conversation_id", "id"])
                .or_else(|| string_at(&val, &["conversation_id"]))
                .or_else(|| string_at(&val, &["id"]))
                .or_else(|| key.clone())
                .unwrap_or_else(|| format!("kiro-conv:{}", output.len()));
            let created_ms =
                map_ts(&row, &["created_at", "updated_at"]).max(timestamp_from_value(&val));
            output.push(make_structured_event(
                logical,
                sid.clone(),
                format!("{sid}:session"),
                "session.started",
                created_ms,
                Some("active"),
                key.as_deref(),
                string_at(&val, &["title"]).as_deref(),
                json!({
                    "nativeType": format!("kiro.{table}"),
                    "key": key,
                }),
            ));
            if let Some(history) = val
                .get("history")
                .or_else(|| val.get("messages"))
                .and_then(Value::as_array)
            {
                for (idx, item) in history.iter().enumerate() {
                    let ts = timestamp_from_value(item).max(created_ms);
                    // Kiro history entries may be `{user: ..., assistant: ...}` pairs or role-based messages
                    if item.get("user").is_some() || item.get("assistant").is_some() {
                        if let Some(user) = item.get("user") {
                            output.push(make_structured_event(
                                logical,
                                sid.clone(),
                                format!("{sid}:h{idx}:user"),
                                "message.created",
                                ts,
                                Some("active"),
                                key.as_deref(),
                                None,
                                json!({
                                    "nativeType": "kiro.history.user",
                                    "message": {"role": "user", "content": user},
                                }),
                            ));
                        }
                        if let Some(assistant) = item.get("assistant") {
                            output.push(make_structured_event(
                                logical,
                                sid.clone(),
                                format!("{sid}:h{idx}:assistant"),
                                "message.created",
                                ts,
                                Some("active"),
                                key.as_deref(),
                                None,
                                json!({
                                    "nativeType": "kiro.history.assistant",
                                    "message": {"role": "assistant", "content": assistant},
                                }),
                            ));
                        }
                    } else {
                        let role = string_at(item, &["role"]).unwrap_or_else(|| "assistant".into());
                        output.push(make_structured_event(
                            logical,
                            sid.clone(),
                            string_at(item, &["id"]).unwrap_or_else(|| format!("{sid}:m{idx}")),
                            if role == "tool" {
                                "tool.completed"
                            } else {
                                "message.created"
                            },
                            ts,
                            Some("active"),
                            key.as_deref(),
                            None,
                            json!({
                                "nativeType": "kiro.message",
                                "message": item,
                            }),
                        ));
                    }
                }
            }
        }
    }

    if output.is_empty() && tables.contains("sessions") && tables.contains("messages") {
        for row in query_table_maps(conn, "SELECT * FROM messages ORDER BY rowid ASC")? {
            let sid = map_str(&row, &["session_id", "conversation_id"])
                .unwrap_or_else(|| "kiro-db".into());
            let mid = map_str(&row, &["id"]).unwrap_or_else(|| format!("m:{}", output.len()));
            let role = map_str(&row, &["role"]).unwrap_or_else(|| "user".into());
            let ts = map_ts(&row, &["created_at", "timestamp"]);
            output.push(make_structured_event(
                logical,
                sid,
                mid.clone(),
                if role == "tool" {
                    "tool.completed"
                } else {
                    "message.created"
                },
                ts,
                Some("active"),
                None,
                None,
                json!({
                    "nativeType": "kiro.sqlite.message",
                    "message": {
                        "id": mid,
                        "role": role,
                        "content": parse_maybe_json(row.get("content")),
                    }
                }),
            ));
        }
    }
    Ok(output)
}

fn parse_kiro_json(
    path: &Path,
    logical: &str,
    snapshot: &[u8],
) -> Result<Vec<ParsedNativeEvent>, String> {
    let doc: Value =
        serde_json::from_slice(snapshot).map_err(|e| format!("malformed Kiro JSON: {e}"))?;
    let sid = string_at(&doc, &["sessionId"])
        .or_else(|| string_at(&doc, &["conversation_id"]))
        .or_else(|| string_at(&doc, &["id"]))
        .or_else(|| path.file_stem().and_then(|v| v.to_str()).map(str::to_owned))
        .unwrap_or_else(|| "kiro-session".into());
    let project = string_at(&doc, &["cwd"]).or_else(|| string_at(&doc, &["workspace"]));
    let title = string_at(&doc, &["title"]);
    let ts = timestamp_from_value(&doc);

    let mut output = vec![make_structured_event(
        logical,
        sid.clone(),
        format!("{sid}:session"),
        "session.started",
        ts,
        Some("active"),
        project.as_deref(),
        title.as_deref(),
        json!({ "nativeType": "kiro.json.session" }),
    )];
    if let Some(items) = doc
        .get("messages")
        .or_else(|| doc.get("history"))
        .and_then(Value::as_array)
    {
        for (idx, item) in items.iter().enumerate() {
            let role = string_at(item, &["role"]).unwrap_or_else(|| "user".into());
            let mts = timestamp_from_value(item).max(ts);
            output.push(make_structured_event(
                logical,
                sid.clone(),
                string_at(item, &["id"]).unwrap_or_else(|| format!("{sid}:m{idx}")),
                if role == "tool" {
                    "tool.completed"
                } else {
                    "message.created"
                },
                mts,
                Some(item["visibility"].as_str().unwrap_or("active")),
                project.as_deref(),
                title.as_deref(),
                json!({
                    "nativeType": "kiro.json.message",
                    "message": item,
                }),
            ));
        }
    }
    Ok(output)
}

fn parse_kiro_jsonl(
    path: &Path,
    logical: &str,
    snapshot: &[u8],
    from_offset: u64,
) -> Result<Vec<ParsedNativeEvent>, String> {
    let lines = parse_jsonl_lines(snapshot, true)?;
    let mut sid = path
        .file_stem()
        .and_then(|v| v.to_str())
        .unwrap_or("kiro-session")
        .to_owned();
    let mut output = Vec::new();
    for line in lines {
        if let Some(found) = string_at(&line.value, &["sessionId"])
            .or_else(|| string_at(&line.value, &["conversation_id"]))
        {
            sid = found;
        }
        if line.end <= from_offset {
            continue;
        }
        let ts = timestamp_from_value(&line.value);
        let event_type = classify_generic_event_type(&line.value);
        let identity =
            string_at(&line.value, &["id"]).unwrap_or_else(|| format!("line:{}", line.start));
        output.push(ParsedNativeEvent {
            native_session_id: sid.clone(),
            native_identity: identity,
            event_type: event_type.into(),
            timestamp_ms: ts,
            byte_start: line.start,
            byte_end: line.end,
            evidence_spans: vec![evidence_span(logical, line.start, line.end, &line.raw)],
            raw: line.raw,
            entity_revision: 1,
            event: json!({
                "schemaVersion": "1.0",
                "type": event_type,
                "timestampMs": ts,
                "nativeType": "kiro.jsonl",
                "entry": line.value,
            }),
        });
    }
    Ok(output)
}

// ============================================================================
// 12. ZcodeAdapter (db.sqlite + rewind inactive preservation)
// ============================================================================

pub struct ZcodeAdapter;

impl ProviderAdapter for ZcodeAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Zcode
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        discover_sqlite_files(
            ProviderKind::Zcode,
            roots,
            &["db.sqlite", "zcode.sqlite", "zcode.db"],
            true,
        )
    }

    fn snapshot(&self, source: &SourceUnit) -> Result<SourceSnapshot, String> {
        snapshot_sqlite_unit(source)
    }

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let artifact = snapshot
            .artifacts
            .first()
            .ok_or("zcode snapshot has no artifacts")?;
        self.parse_snapshot(&artifact.source.path, &artifact.bytes, from_offset)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        _from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let db = SnapshotSqlite::open_bytes(snapshot)?;
        let conn = db.conn();
        let tables = sqlite_table_names(conn);
        let logical = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("db.sqlite");
        let msg_table = if tables.contains("messages") {
            "messages"
        } else if tables.contains("turns") {
            "turns"
        } else {
            return Err("zcode db.sqlite missing messages/turns table".into());
        };

        let mut output = Vec::new();
        let mut session_info: HashMap<String, (Option<String>, Option<String>, Option<String>)> =
            HashMap::new();

        if tables.contains("sessions") {
            for row in query_table_maps(conn, "SELECT * FROM sessions")? {
                let sid = match map_str(&row, &["id", "session_id"]) {
                    Some(s) => s,
                    None => continue,
                };
                let cwd = map_str(&row, &["cwd", "project", "workspace_path"]);
                let title = map_str(&row, &["title", "name"]);
                let head = map_str(&row, &["head_message_id", "head_id", "active_turn_id"]);
                let ts = map_ts(&row, &["created_at", "updated_at"]);
                session_info.insert(sid.clone(), (cwd.clone(), title.clone(), head.clone()));
                output.push(make_structured_event(
                    logical,
                    sid.clone(),
                    format!("{sid}:session"),
                    "session.started",
                    ts,
                    Some("active"),
                    cwd.as_deref(),
                    title.as_deref(),
                    json!({
                        "nativeType": "zcode.session",
                        "headMessageId": head,
                    }),
                ));
            }
        }

        let rows = query_table_maps(
            conn,
            &format!("SELECT * FROM {msg_table} ORDER BY rowid ASC"),
        )?;
        let mut by_session: HashMap<String, Vec<serde_json::Map<String, Value>>> = HashMap::new();
        for row in rows {
            let sid = map_str(&row, &["session_id", "sessionId"])
                .unwrap_or_else(|| "zcode-default".into());
            by_session.entry(sid).or_default().push(row);
        }

        for (sid, srows) in by_session {
            let (cwd, title, head) = session_info
                .get(&sid)
                .cloned()
                .unwrap_or((None, None, None));
            let nodes: Vec<(String, Option<String>)> = srows
                .iter()
                .enumerate()
                .map(|(idx, r)| {
                    let id = map_str(r, &["id", "message_id", "turn_id"])
                        .unwrap_or_else(|| format!("msg:{idx}"));
                    let parent = map_str(r, &["parent_id", "parentId"]);
                    (id, parent)
                })
                .collect();
            let (has_tree, active_ids) = compute_active_tree_ids(&nodes, head.as_deref());

            for (idx, row) in srows.into_iter().enumerate() {
                let id = nodes[idx].0.clone();
                let parent = nodes[idx].1.clone();
                let role = map_str(&row, &["role"]).unwrap_or_else(|| "assistant".into());
                let content = parse_maybe_json(row.get("content").or_else(|| row.get("parts")));
                let ts = map_ts(&row, &["created_at", "timestamp"]);
                let is_rewound = map_bool(&row, &["rewound", "is_rewound", "reverted", "inactive"])
                    || row.get("active").and_then(Value::as_i64) == Some(0)
                    || (has_tree && !active_ids.contains(&id));
                let visibility = if is_rewound { "inactive" } else { "active" };
                let event_type = if role == "tool" {
                    "tool.completed"
                } else {
                    "message.created"
                };
                output.push(make_structured_event(
                    logical,
                    sid.clone(),
                    id.clone(),
                    event_type,
                    ts,
                    Some(visibility),
                    cwd.as_deref(),
                    title.as_deref(),
                    json!({
                        "nativeType": format!("zcode.{msg_table}"),
                        "parentId": parent,
                        "rewound": is_rewound,
                        "message": {
                            "id": id,
                            "role": role,
                            "content": content,
                        }
                    }),
                ));
            }
        }
        Ok(output)
    }

    fn watch_targets(&self, roots: &[PathBuf]) -> Vec<WatchTarget> {
        sqlite_watch_targets_for_roots(roots, &["db.sqlite"])
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "sqlite-wal",
            watch_mode: "typed",
        }
    }
}

#[allow(dead_code)]
fn _parse_ts_unused(_s: &str) -> Option<u64> {
    parse_timestamp_ms(_s)
}
