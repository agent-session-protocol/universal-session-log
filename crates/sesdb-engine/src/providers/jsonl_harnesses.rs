//! Native JSONL, compressed-snapshot, directory, and tree-branch harness adapters:
//! - `minimax` (session dirs + compressed `snapshots/` + optional SQLite metadata)
//! - `antigravity` (`brain/<id>/.system_generated/logs/transcript*.jsonl`)
//! - `antigravity-cli` (Antigravity CLI JSONL / `.jsonl.zst`)
//! - `codexhost-antigravity` (CodexHost Antigravity JSONL / `.jsonl.zst`)
//! - `omp` (tree-structured `parentId` JSONL + `visibility: "inactive"` branch preservation)
//! - `ds-bot` (DS Bot JSONL / `.jsonl.zstd` with automatic `deepseek` root deduplication)

use crate::provider::{
    ParsedNativeEvent, ProviderAdapter, ProviderHealth, ProviderKind, SnapshotArtifact,
    SourceArtifact, SourceSnapshot, SourceUnit, WatchTarget,
};
use crate::providers::sqlite_harnesses::{
    read_antigravity_conversation_summary, snapshot_sqlite_readonly, sqlite_table_names,
    SnapshotSqlite,
};
use crate::providers::{
    classify_generic_event_type, compute_active_tree_ids, decompress_zstd_frames,
    deduplicate_ds_bot_roots, default_roots_for_home, evidence_span, is_sqlite_bytes,
    is_zstd_bytes, make_single_file_unit, make_structured_event, modified_ms,
    normalize_path, parse_jsonl_lines, string_at, timestamp_from_value, wal_sidecar_path,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

// ============================================================================
// 13. MinimaxAdapter (session dir + compressed snapshots/ + SQLite metadata)
// ============================================================================

pub struct MinimaxAdapter;

impl ProviderAdapter for MinimaxAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Minimax
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        // Group session directories containing JSONL/JSON + snapshots/ + optional SQLite metadata.
        // Also supports flat session files directly inside a root.
        let mut dir_groups: BTreeMap<PathBuf, Vec<SourceArtifact>> = BTreeMap::new();
        let mut flat_files = Vec::new();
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
                let is_sqlite =
                    name.ends_with(".sqlite") || name.ends_with(".sqlite3") || name.ends_with(".db");
                let is_snapshot = path
                    .components()
                    .any(|c| c.as_os_str().to_string_lossy().eq_ignore_ascii_case("snapshots"));
                let is_transcript = name.ends_with(".jsonl")
                    || name.ends_with(".jsonl.zst")
                    || name.ends_with(".jsonl.zstd")
                    || name.ends_with(".json")
                    || name.ends_with(".json.zst")
                    || name.ends_with(".zst");
                if !is_sqlite && !is_transcript {
                    continue;
                }
                if !seen.insert(normalize_path(path)) {
                    continue;
                }

                let meta = fs::metadata(path).map_err(|e| e.to_string())?;
                let role = if is_sqlite {
                    "sqlite-meta"
                } else if is_snapshot {
                    "compressed-snapshot"
                } else {
                    "session-log"
                };

                // If inside a subdirectory of `root`, group by session directory (parent of `snapshots/` or direct subdir).
                let rel = path.strip_prefix(root).unwrap_or(path);
                let components: Vec<_> = rel.components().collect();
                if components.len() >= 2 {
                    let session_dir = root.join(components[0].as_os_str());
                    let logical_path = path
                        .strip_prefix(&session_dir)
                        .unwrap_or(path)
                        .to_string_lossy()
                        .replace('\\', "/");
                    dir_groups
                        .entry(session_dir)
                        .or_default()
                        .push(SourceArtifact {
                            logical_path,
                            path: path.to_path_buf(),
                            role: role.into(),
                            size: meta.len(),
                            modified_ms: modified_ms(&meta),
                        });
                } else {
                    flat_files.push(make_single_file_unit(
                        ProviderKind::Minimax,
                        path.to_path_buf(),
                        role,
                        is_sqlite,
                    )?);
                }
            }
        }

        let mut output = flat_files;
        for (dir, mut artifacts) in dir_groups {
            artifacts.sort_by(|a, b| a.logical_path.cmp(&b.logical_path));
            let size = artifacts.iter().map(|a| a.size).sum();
            let mtime = artifacts.iter().map(|a| a.modified_ms).max().unwrap_or(0);
            let mut watch_targets = Vec::new();
            for a in &artifacts {
                watch_targets.push(WatchTarget::ExactFile {
                    path: a.path.clone(),
                });
                if a.role == "sqlite-meta" {
                    watch_targets.push(WatchTarget::ExactFile {
                        path: wal_sidecar_path(&a.path, "-wal"),
                    });
                }
            }
            let path_text = dir.to_string_lossy().into_owned();
            output.push(SourceUnit {
                provider: ProviderKind::Minimax.name(),
                id: path_text.clone(),
                path: path_text,
                size,
                modified_ms: mtime,
                artifacts,
                watch_targets,
            });
        }
        output.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(output)
    }

    fn snapshot(&self, source: &SourceUnit) -> Result<SourceSnapshot, String> {
        let mut artifacts = Vec::new();
        for artifact in &source.artifacts {
            let bytes = if artifact.role == "sqlite-meta" {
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

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let default_sid = Path::new(&snapshot.unit.path)
            .file_stem()
            .and_then(|v| v.to_str())
            .unwrap_or("minimax-session")
            .to_owned();
        let mut output = Vec::new();

        for artifact in &snapshot.artifacts {
            let logical = &artifact.source.logical_path;
            if is_sqlite_bytes(&artifact.bytes) {
                output.extend(parse_minimax_sqlite(logical, &default_sid, &artifact.bytes)?);
                continue;
            }
            let payload = if is_zstd_bytes(&artifact.bytes) {
                decompress_zstd_frames(&artifact.bytes)?
            } else {
                artifact.bytes.clone()
            };
            let is_snapshot = artifact.source.role == "compressed-snapshot";
            output.extend(parse_minimax_payload(
                logical,
                &default_sid,
                &payload,
                is_snapshot,
                if snapshot.artifacts.len() == 1 && !is_zstd_bytes(&artifact.bytes) {
                    from_offset
                } else {
                    0
                },
            )?);
        }
        Ok(output)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let logical = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("minimax.jsonl");
        let default_sid = path
            .file_stem()
            .and_then(|v| v.to_str())
            .unwrap_or("minimax-session")
            .to_owned();
        if is_sqlite_bytes(snapshot) {
            return parse_minimax_sqlite(logical, &default_sid, snapshot);
        }
        let payload = if is_zstd_bytes(snapshot) {
            decompress_zstd_frames(snapshot)?
        } else {
            snapshot.to_vec()
        };
        parse_minimax_payload(
            logical,
            &default_sid,
            &payload,
            false,
            if is_zstd_bytes(snapshot) { 0 } else { from_offset },
        )
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "multi-artifact",
            watch_mode: "typed",
        }
    }
}

fn parse_minimax_sqlite(
    logical: &str,
    default_sid: &str,
    bytes: &[u8],
) -> Result<Vec<ParsedNativeEvent>, String> {
    let db = SnapshotSqlite::open_bytes(bytes)?;
    let conn = db.conn();
    let tables = sqlite_table_names(conn);
    let mut output = Vec::new();
    for table in ["sessions", "metadata", "session_metadata"] {
        if !tables.contains(table) {
            continue;
        }
        let mut stmt = conn
            .prepare(&format!("SELECT * FROM {table}"))
            .map_err(|e| e.to_string())?;
        let cols: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let mut obj = serde_json::Map::new();
            for (i, c) in cols.iter().enumerate() {
                if let Ok(v) = row.get::<_, String>(i) {
                    obj.insert(c.clone(), json!(v));
                } else if let Ok(v) = row.get::<_, i64>(i) {
                    obj.insert(c.clone(), json!(v));
                }
            }
            let val = Value::Object(obj);
            let sid = string_at(&val, &["session_id"])
                .or_else(|| string_at(&val, &["sessionId"]))
                .or_else(|| string_at(&val, &["id"]))
                .unwrap_or_else(|| default_sid.to_owned());
            let project = string_at(&val, &["cwd"]).or_else(|| string_at(&val, &["project"]));
            let title = string_at(&val, &["title"]);
            let ts = timestamp_from_value(&val);
            output.push(make_structured_event(
                logical,
                sid.clone(),
                format!("{sid}:meta:{table}:{}", output.len()),
                "session.metadata",
                ts,
                Some("active"),
                project.as_deref(),
                title.as_deref(),
                json!({
                    "nativeType": format!("minimax.sqlite.{table}"),
                    "metadata": val,
                }),
            ));
        }
    }
    Ok(output)
}

fn parse_minimax_payload(
    logical: &str,
    default_sid: &str,
    bytes: &[u8],
    is_snapshot: bool,
    from_offset: u64,
) -> Result<Vec<ParsedNativeEvent>, String> {
    let trimmed_start = bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    if trimmed_start >= bytes.len() {
        return Ok(Vec::new());
    }
    // Check if single JSON document (with `messages` or `events` array) vs JSONL
    if let Ok(doc) = serde_json::from_slice::<Value>(bytes) {
        if logical.ends_with("metadata.json") && doc.is_object() && doc.get("messages").is_none() {
            let sid = string_at(&doc, &["sessionId"]).unwrap_or_else(|| default_sid.to_owned());
            return Ok(vec![make_structured_event(
                logical,
                sid.clone(),
                format!("{sid}:metadata"),
                "session.metadata",
                timestamp_from_value(&doc),
                Some("active"),
                doc["cwd"].as_str(),
                doc["title"].as_str(),
                json!({"nativeType":"minimax.metadata","metadata":doc}),
            )]);
        }
        if doc.get("messages").is_some() || doc.get("snapshot").is_some() || doc.is_array() {
            let sid = string_at(&doc, &["sessionId"])
                .or_else(|| string_at(&doc, &["id"]))
                .unwrap_or_else(|| default_sid.to_owned());
            let project = string_at(&doc, &["cwd"]).or_else(|| string_at(&doc, &["project"]));
            let title = string_at(&doc, &["title"]);
            let ts = timestamp_from_value(&doc);
            let mut out = Vec::new();
            let items = doc
                .get("messages")
                .or_else(|| doc.pointer("/snapshot/messages"))
                .and_then(Value::as_array)
                .or_else(|| doc.as_array());
            if let Some(arr) = items {
                for (idx, item) in arr.iter().enumerate() {
                    let et = classify_generic_event_type(item);
                    let id = string_at(item, &["id"])
                        .unwrap_or_else(|| format!("{logical}:snap:{idx}"));
                    let mts = timestamp_from_value(item).max(ts);
                    out.push(make_structured_event(
                        logical,
                        sid.clone(),
                        id,
                        et,
                        mts,
                        Some(if is_snapshot { "inactive" } else { "active" }),
                        project.as_deref(),
                        title.as_deref(),
                        json!({
                            "nativeType": if is_snapshot { "minimax.snapshot" } else { "minimax.json" },
                            "isSnapshot": is_snapshot,
                            "entry": item,
                        }),
                    ));
                }
            }
            return Ok(out);
        }
    }

    let lines = parse_jsonl_lines(bytes, true)?;
    let mut sid = default_sid.to_owned();
    let mut output = Vec::new();
    for line in lines {
        if let Some(found) =
            string_at(&line.value, &["sessionId"]).or_else(|| string_at(&line.value, &["session_id"]))
        {
            sid = found;
        }
        if line.end <= from_offset {
            continue;
        }
        let ts = timestamp_from_value(&line.value);
        let et = classify_generic_event_type(&line.value);
        let identity = string_at(&line.value, &["id"])
            .or_else(|| string_at(&line.value, &["uuid"]))
            .unwrap_or_else(|| format!("{logical}:{}", line.start));
        let mut event = json!({
            "schemaVersion": "1.0",
            "type": et,
            "timestampMs": ts,
            "nativeType": if is_snapshot { "minimax.snapshot.jsonl" } else { "minimax.jsonl" },
            "visibility": if is_snapshot { "inactive" } else { "active" },
            "entry": line.value,
        });
        if let Some(p) = string_at(&line.value, &["cwd"]).or_else(|| string_at(&line.value, &["project"])) {
            event["project"] = json!(p);
        }
        if let Some(t) = string_at(&line.value, &["title"]) {
            event["title"] = json!(t);
        }
        output.push(ParsedNativeEvent {
            native_session_id: sid.clone(),
            native_identity: identity,
            event_type: et.into(),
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

// ============================================================================
// 14. AntigravityAdapter (brain/<id>/.system_generated/logs/transcript*.jsonl)
// ============================================================================

pub struct AntigravityAdapter;

impl ProviderAdapter for AntigravityAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Antigravity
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
                if !(name.starts_with("transcript") && name.ends_with(".jsonl")) {
                    continue;
                }
                // The IDE mirrors one conversation into compact and full logs.
                // Prefer compact, retain standalone full logs and rotated shards.
                if name == "transcript_full.jsonl"
                    && fs::symlink_metadata(path.with_file_name("transcript.jsonl"))
                        .is_ok_and(|m| m.is_file() && m.len() > 0)
                {
                    continue;
                }
                if name == "transcript.jsonl"
                    && entry.metadata().is_ok_and(|m| m.len() == 0)
                    && fs::symlink_metadata(path.with_file_name("transcript_full.jsonl"))
                        .is_ok_and(|m| m.is_file())
                {
                    continue;
                }
                // Match canonical `brain/<id>/.system_generated/logs/transcript*.jsonl`
                // OR direct `transcript*.jsonl` in an explicitly configured root.
                let path_str = path.to_string_lossy().replace('\\', "/");
                let canonical_layout = path_str.contains("/.system_generated/logs/");
                let direct_in_root = path.parent() == Some(root.as_path());
                if !canonical_layout && !direct_in_root {
                    continue;
                }
                if !seen.insert(normalize_path(path)) {
                    continue;
                }
                output.push(make_single_file_unit(
                    ProviderKind::Antigravity,
                    path.to_path_buf(),
                    "antigravity-transcript",
                    false,
                )?);
            }
        }
        output.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(output)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        parse_antigravity_family(ProviderKind::Antigravity, path, snapshot, from_offset)
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "transcript-jsonl",
            watch_mode: "typed",
        }
    }
}

fn antigravity_session_id_from_path(path: &Path) -> Option<String> {
    let parts: Vec<String> = path
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    // Look for `brain/<id>/.system_generated/logs/transcript*.jsonl`
    for w in parts.windows(3) {
        if w[0] == "brain" && w[2] == ".system_generated" {
            return Some(w[1].clone());
        }
    }
    for w in parts.windows(2) {
        if w[1] == ".system_generated" {
            return Some(w[0].clone());
        }
    }
    None
}

fn parse_antigravity_family(
    kind: ProviderKind,
    path: &Path,
    snapshot: &[u8],
    from_offset: u64,
) -> Result<Vec<ParsedNativeEvent>, String> {
    let decompressed = if is_zstd_bytes(snapshot) {
        Some(decompress_zstd_frames(snapshot)?)
    } else {
        None
    };
    let bytes = decompressed.as_deref().unwrap_or(snapshot);
    let effective_offset = if decompressed.is_some() { 0 } else { from_offset };
    let logical = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("transcript.jsonl");
    let mut sid = antigravity_session_id_from_path(path)
        .or_else(|| {
            path.file_stem()
                .and_then(|v| v.to_str())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| format!("{}-session", kind.name()));

    let lines = parse_jsonl_lines(bytes, false)?;
    for line in &lines {
        if let Some(found) = string_at(&line.value, &["conversationId"])
            .or_else(|| string_at(&line.value, &["sessionId"]))
            .or_else(|| string_at(&line.value, &["session_id"]))
            .or_else(|| string_at(&line.value, &["conversation_id"]))
        {
            sid = found;
            break;
        }
    }

    // Zero-host-write enrichment from sibling/ancestor `conversation_summaries.db`
    // and `brain/<id>/metadata.json` (never writes a single byte or `-shm` to host DB).
    let (summary_title, summary_workspace) =
        read_antigravity_conversation_summary(path, &sid).unwrap_or((None, None));

    // Pre-pass: correlate `invoke_subagent` call IDs -> returned conversationId / role / model
    let mut subagent_id_by_call: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
    for line in &lines {
        collect_antigravity_call_results(&line.value, &mut subagent_id_by_call);
    }

    let mut output = Vec::new();
    let mut wf_ordinal: i64 = 0;
    for line in lines {
        if let Some(found) = string_at(&line.value, &["conversationId"])
            .or_else(|| string_at(&line.value, &["sessionId"]))
            .or_else(|| string_at(&line.value, &["session_id"]))
            .or_else(|| string_at(&line.value, &["conversation_id"]))
        {
            sid = found;
        }
        if line.end <= effective_offset {
            continue;
        }
        let ts = timestamp_from_value(&line.value);
        let et = classify_generic_event_type(&line.value);
        let identity = string_at(&line.value, &["stepId"])
            .or_else(|| string_at(&line.value, &["eventId"]))
            .or_else(|| string_at(&line.value, &["id"]))
            .or_else(|| string_at(&line.value, &["uuid"]))
            .unwrap_or_else(|| format!("line:{}", line.start));
        let visibility = string_at(&line.value, &["visibility"]).unwrap_or_else(|| "active".into());
        let mut event = json!({
            "schemaVersion": "1.0",
            "type": et,
            "timestampMs": ts,
            "nativeType": format!("{}.record", kind.name()),
            "visibility": visibility,
            "entry": line.value,
        });
        let project = string_at(&line.value, &["cwd"])
            .or_else(|| string_at(&line.value, &["workspace"]))
            .or_else(|| string_at(&line.value, &["project"]))
            .or_else(|| summary_workspace.clone());
        if let Some(p) = project {
            event["project"] = json!(p);
        }
        let title = string_at(&line.value, &["title"]).or_else(|| summary_title.clone());
        if let Some(t) = title {
            event["title"] = json!(t);
        }
        if let Some(model) = string_at(&line.value, &["model"])
            .or_else(|| string_at(&line.value, &["message", "model"]))
        {
            event["model"] = json!(model);
        }
        if let Some(usage) = line
            .value
            .get("usage")
            .or_else(|| line.value.pointer("/message/usage"))
            .or_else(|| line.value.get("tokens"))
        {
            event["usage"] = usage.clone();
        }

        // Extract `invoke_subagent` / `manage_subagents` / `send_message` / `run_workflow` / `swarm`
        let (subs, wfs, wf_agents) = extract_antigravity_orchestration(
            &sid,
            &line.value,
            ts,
            &subagent_id_by_call,
            &mut wf_ordinal,
        );
        if !subs.is_empty() {
            event["subagents"] = Value::Array(subs);
        }
        if !wfs.is_empty() {
            event["workflows"] = Value::Array(wfs);
        }
        if !wf_agents.is_empty() {
            event["workflowAgents"] = Value::Array(wf_agents);
        }

        output.push(ParsedNativeEvent {
            native_session_id: sid.clone(),
            native_identity: identity,
            event_type: et.into(),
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

fn collect_antigravity_call_results(
    entry: &Value,
    map: &mut std::collections::HashMap<String, String>,
) {
    let mut nodes: Vec<&Value> = vec![entry];
    for ptr in ["/content", "/parts", "/message/content", "/toolResults", "/toolCalls"] {
        if let Some(arr) = entry.pointer(ptr).and_then(Value::as_array) {
            nodes.extend(arr.iter());
        }
    }
    for (idx, node) in nodes.into_iter().enumerate() {
        let call_id = string_at(node, &["toolCallId"])
            .or_else(|| string_at(node, &["tool_use_id"]))
            .or_else(|| string_at(node, &["callId"]))
            .or_else(|| string_at(node, &["call_id"]));
        let conv_id = string_at(node, &["result", "conversationId"])
            .or_else(|| string_at(node, &["output", "conversationId"]))
            .or_else(|| string_at(node, &["subagentId"]))
            .or_else(|| {
                if idx > 0 {
                    string_at(node, &["conversationId"])
                } else {
                    None
                }
            })
            .or_else(|| {
                node.get("output")
                    .or_else(|| node.get("content"))
                    .and_then(Value::as_str)
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    .and_then(|v| {
                        string_at(&v, &["conversationId"])
                            .or_else(|| string_at(&v, &["subagentId"]))
                    })
            });
        if let (Some(cid), Some(sub_id)) = (call_id, conv_id) {
            map.insert(cid, sub_id);
        }
    }
}

fn extract_antigravity_orchestration(
    sid: &str,
    entry: &Value,
    ts: u64,
    subagent_id_by_call: &std::collections::HashMap<String, String>,
    wf_ordinal: &mut i64,
) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
    let mut subagents = Vec::new();
    let mut workflows = Vec::new();
    let mut workflow_agents = Vec::new();

    let mut nodes: Vec<&Value> = vec![entry];
    for ptr in ["/content", "/parts", "/message/content", "/toolCalls", "/tool_calls"] {
        if let Some(arr) = entry.pointer(ptr).and_then(Value::as_array) {
            nodes.extend(arr.iter());
        }
    }
    if let Some(tool_obj) = entry.get("tool") {
        nodes.push(tool_obj);
    }

    let wf_id = format!("agy-orchestration:{sid}");
    for (idx, node) in nodes.into_iter().enumerate() {
        let name = string_at(node, &["name"])
            .or_else(|| string_at(node, &["toolName"]))
            .or_else(|| string_at(node, &["tool_name"]))
            .or_else(|| string_at(node, &["function", "name"]))
            .unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        let args = node
            .get("arguments")
            .or_else(|| node.get("input"))
            .or_else(|| node.get("args"))
            .or_else(|| node.pointer("/function/arguments"))
            .cloned()
            .map(|v| match v {
                Value::String(s) => serde_json::from_str::<Value>(&s).unwrap_or(Value::String(s)),
                other => other,
            })
            .unwrap_or(Value::Null);
        let call_id = string_at(node, &["id"])
            .or_else(|| string_at(node, &["toolCallId"]))
            .or_else(|| string_at(node, &["callId"]))
            .or_else(|| string_at(node, &["call_id"]))
            .unwrap_or_else(|| format!("agy-call-{ts}-{idx}"));

        match name.as_str() {
            "invoke_subagent" => {
                let sub_id = subagent_id_by_call
                    .get(&call_id)
                    .cloned()
                    .or_else(|| string_at(&args, &["conversationId"]))
                    .or_else(|| string_at(&args, &["subagentId"]))
                    .unwrap_or_else(|| call_id.clone());
                let role = string_at(&args, &["Role"])
                    .or_else(|| string_at(&args, &["role"]))
                    .unwrap_or_else(|| "subagent".into());
                let kind = string_at(&args, &["TypeName"])
                    .or_else(|| string_at(&args, &["typeName"]))
                    .unwrap_or_else(|| "subagent".into());
                let model = string_at(&args, &["Model"]).or_else(|| string_at(&args, &["model"]));
                let in_tok = node
                    .pointer("/usage/inputTokens")
                    .or_else(|| node.pointer("/usage/input_tokens"))
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                let out_tok = node
                    .pointer("/usage/outputTokens")
                    .or_else(|| node.pointer("/usage/output_tokens"))
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                subagents.push(json!({
                    "subagentId": sub_id,
                    "parentToolCallId": call_id,
                    "agentKind": kind,
                    "model": model,
                    "title": role,
                    "depth": 1,
                    "status": "running",
                    "startedAtMs": ts,
                    "turnDelta": 1,
                    "eventDelta": 1,
                    "inputTokens": in_tok,
                    "outputTokens": out_tok
                }));
                workflows.push(json!({
                    "workflowId": wf_id,
                    "kind": "subagent_orchestration",
                    "name": "antigravity.subagents",
                    "triggerSource": "invoke_subagent",
                    "status": "running",
                    "startedAtMs": ts,
                    "stepDelta": 1
                }));
                *wf_ordinal += 1;
                workflow_agents.push(json!({
                    "workflowId": wf_id,
                    "agentId": sub_id,
                    "role": role,
                    "ordinal": *wf_ordinal,
                    "model": model,
                    "status": "running",
                    "inputTokens": in_tok,
                    "outputTokens": out_tok
                }));
            }
            "send_message" => {
                if let Some(recipient) =
                    string_at(&args, &["Recipient"]).or_else(|| string_at(&args, &["recipient"]))
                {
                    subagents.push(json!({
                        "subagentId": recipient,
                        "parentToolCallId": call_id,
                        "agentKind": "subagent",
                        "status": "running",
                        "startedAtMs": ts,
                        "turnDelta": 1,
                        "eventDelta": 1
                    }));
                    workflows.push(json!({
                        "workflowId": wf_id,
                        "kind": "subagent_orchestration",
                        "name": "antigravity.subagents",
                        "triggerSource": "send_message",
                        "status": "running",
                        "startedAtMs": ts,
                        "stepDelta": 1
                    }));
                }
            }
            "manage_subagents" => {
                let action = string_at(&args, &["Action"])
                    .or_else(|| string_at(&args, &["action"]))
                    .unwrap_or_default();
                let status = if action.starts_with("kill") {
                    "completed"
                } else {
                    "running"
                };
                if let Some(ids) = args
                    .get("ConversationIds")
                    .or_else(|| args.get("conversationIds"))
                    .and_then(Value::as_array)
                {
                    for id_val in ids {
                        if let Some(sub_id) = id_val.as_str() {
                            subagents.push(json!({
                                "subagentId": sub_id,
                                "status": status,
                                "endedAtMs": if status == "completed" { Some(ts) } else { None },
                                "eventDelta": 1
                            }));
                            workflow_agents.push(json!({
                                "workflowId": wf_id,
                                "agentId": sub_id,
                                "status": status
                            }));
                        }
                    }
                }
                workflows.push(json!({
                    "workflowId": wf_id,
                    "kind": "subagent_orchestration",
                    "name": "antigravity.subagents",
                    "triggerSource": "manage_subagents",
                    "status": status,
                    "endedAtMs": if status == "completed" { Some(ts) } else { None },
                    "stepDelta": 1
                }));
            }
            "run_workflow" | "swarm" => {
                let desc = string_at(&args, &["Description"])
                    .or_else(|| string_at(&args, &["title"]))
                    .or_else(|| string_at(&args, &["name"]))
                    .unwrap_or_else(|| name.clone());
                let custom_wf_id = format!("agy-{name}:{call_id}");
                workflows.push(json!({
                    "workflowId": custom_wf_id,
                    "kind": name,
                    "name": desc,
                    "triggerSource": name,
                    "status": "running",
                    "startedAtMs": ts,
                    "stepDelta": 1
                }));
                if let Some(worker_name) = string_at(&args, &["name"]) {
                    *wf_ordinal += 1;
                    workflow_agents.push(json!({
                        "workflowId": custom_wf_id,
                        "agentId": worker_name,
                        "role": worker_name,
                        "ordinal": *wf_ordinal,
                        "model": string_at(&args, &["model"]),
                        "status": "running"
                    }));
                }
            }
            _ => {}
        }
    }

    // Also handle tool result lines carrying `subagentResult` / `conversationId` completion
    let tool_name = string_at(entry, &["toolName"]).or_else(|| string_at(entry, &["name"]));
    if matches!(
        tool_name.as_deref(),
        Some("invoke_subagent" | "send_message" | "manage_subagents")
    ) && (string_at(entry, &["type"]).as_deref() == Some("tool_result")
        || string_at(entry, &["role"]).as_deref() == Some("tool"))
    {
        let call_id = string_at(entry, &["toolCallId"])
            .or_else(|| string_at(entry, &["callId"]))
            .or_else(|| string_at(entry, &["tool_use_id"]));
        let sub_id = string_at(entry, &["result", "conversationId"])
            .or_else(|| string_at(entry, &["subagentId"]))
            .or_else(|| call_id.as_ref().and_then(|c| subagent_id_by_call.get(c).cloned()))
            .or(call_id.clone());
        if let Some(sub_id) = sub_id {
            let status = string_at(entry, &["status"]).unwrap_or_else(|| "completed".into());
            let in_tok = entry
                .pointer("/usage/inputTokens")
                .or_else(|| entry.pointer("/result/usage/inputTokens"))
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let out_tok = entry
                .pointer("/usage/outputTokens")
                .or_else(|| entry.pointer("/result/usage/outputTokens"))
                .and_then(Value::as_i64)
                .unwrap_or(0);
            subagents.push(json!({
                "subagentId": sub_id,
                "parentToolCallId": call_id,
                "status": status,
                "endedAtMs": ts,
                "durationMs": entry.get("durationMs").and_then(Value::as_i64),
                "eventDelta": 1,
                "inputTokens": in_tok,
                "outputTokens": out_tok
            }));
            workflow_agents.push(json!({
                "workflowId": wf_id,
                "agentId": sub_id,
                "status": status,
                "durationMs": entry.get("durationMs").and_then(Value::as_i64),
                "inputTokens": in_tok,
                "outputTokens": out_tok
            }));
        }
    }

    (subagents, workflows, workflow_agents)
}

// ============================================================================
// 15. AntigravityCliAdapter (Antigravity CLI session logs)
// ============================================================================

pub struct AntigravityCliAdapter;

impl ProviderAdapter for AntigravityCliAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::AntigravityCli
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        discover_jsonl_family(ProviderKind::AntigravityCli, roots, "antigravity-cli-log")
    }

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let artifact = snapshot
            .artifacts
            .first()
            .ok_or("antigravity-cli snapshot has no artifacts")?;
        self.parse_snapshot(&artifact.source.path, &artifact.bytes, from_offset)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        parse_antigravity_family(ProviderKind::AntigravityCli, path, snapshot, from_offset)
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "jsonl",
            watch_mode: "typed",
        }
    }
}

// ============================================================================
// 16. CodexhostAntigravityAdapter (CodexHost Antigravity session logs)
// ============================================================================

pub struct CodexhostAntigravityAdapter;

impl ProviderAdapter for CodexhostAntigravityAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::CodexhostAntigravity
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        discover_jsonl_family(
            ProviderKind::CodexhostAntigravity,
            roots,
            "codexhost-antigravity-log",
        )
    }

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let artifact = snapshot
            .artifacts
            .first()
            .ok_or("codexhost-antigravity snapshot has no artifacts")?;
        self.parse_snapshot(&artifact.source.path, &artifact.bytes, from_offset)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        parse_antigravity_family(
            ProviderKind::CodexhostAntigravity,
            path,
            snapshot,
            from_offset,
        )
    }

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "jsonl",
            watch_mode: "typed",
        }
    }
}

fn discover_jsonl_family(
    kind: ProviderKind,
    roots: &[PathBuf],
    role: &str,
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
            if !(name.ends_with(".jsonl") || name.ends_with(".jsonl.zst") || name.ends_with(".jsonl.zstd")) {
                continue;
            }
            if !seen.insert(normalize_path(path)) {
                continue;
            }
            output.push(make_single_file_unit(kind, path.to_path_buf(), role, false)?);
        }
    }
    output.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(output)
}

// ============================================================================
// 17. OmpAdapter (tree-branch JSONL + inactive branch lossless preservation)
// ============================================================================

pub struct OmpAdapter;

impl ProviderAdapter for OmpAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Omp
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        discover_jsonl_family(ProviderKind::Omp, roots, "omp-tree-log")
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let lines = parse_jsonl_lines(snapshot, false)?;
        let header = lines
            .iter()
            .find(|l| string_at(&l.value, &["type"]).as_deref() == Some("session"));
        let native_session_id = header
            .and_then(|l| string_at(&l.value, &["id"]))
            .or_else(|| {
                path.file_stem()
                    .and_then(|v| v.to_str())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| "omp-session".into());
        let project = header.and_then(|l| string_at(&l.value, &["cwd"]));
        let logical = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("omp.jsonl");

        // Build tree nodes (`id`, `parentId`) excluding the session header record.
        let mut explicit_leaf: Option<String> = None;
        let mut tree_nodes: Vec<(String, Option<String>)> = Vec::new();
        for line in &lines {
            let kind = string_at(&line.value, &["type"]).unwrap_or_default();
            if kind == "session" {
                continue;
            }
            if let Some(leaf) = string_at(&line.value, &["leafId"])
                .or_else(|| string_at(&line.value, &["activeLeafId"]))
            {
                explicit_leaf = Some(leaf);
            }
            if let Some(id) = string_at(&line.value, &["id"]) {
                let parent = string_at(&line.value, &["parentId"]);
                tree_nodes.push((id, parent));
            }
        }
        let (has_tree, active_ids) =
            compute_active_tree_ids(&tree_nodes, explicit_leaf.as_deref());

        let mut output = Vec::new();
        for line in lines {
            if line.end <= from_offset {
                continue;
            }
            let kind = string_at(&line.value, &["type"]).unwrap_or_else(|| "unknown".into());
            let id = string_at(&line.value, &["id"]);
            let parent_id = string_at(&line.value, &["parentId"]);
            let identity = id
                .clone()
                .unwrap_or_else(|| format!("{kind}:{}", line.start));
            let ts = timestamp_from_value(&line.value);
            let event_type = match kind.as_str() {
                "session" => "session.started",
                "message" => match string_at(&line.value, &["message", "role"]).as_deref() {
                    Some("toolResult") | Some("tool") => "tool.completed",
                    _ => "message.created",
                },
                "branch_summary" | "compaction" => "session.summary",
                "model_change" => "model.changed",
                "thinking_level_change" => "reasoning.level.changed",
                _ => classify_generic_event_type(&line.value),
            };
            let visibility = if kind == "session" {
                "active"
            } else if has_tree {
                match &id {
                    Some(node_id) if active_ids.contains(node_id) => "active",
                    Some(_) => "inactive",
                    None => "active",
                }
            } else {
                "active"
            };

            let mut event = json!({
                "schemaVersion": "1.0",
                "type": event_type,
                "timestampMs": ts,
                "nativeType": kind,
                "visibility": visibility,
                "parentId": parent_id,
                "entry": line.value,
            });
            if has_tree && (active_ids.len() < tree_nodes.len() || explicit_leaf.is_some()) {
                event["treeTopology"] = json!({
                    "hasBranches": true,
                    "activeLeafId": explicit_leaf,
                    "isActiveBranch": visibility == "active",
                });
            }
            if let Some(model) = string_at(&line.value, &["modelId"])
                .or_else(|| string_at(&line.value, &["message", "model"]))
            {
                event["model"] = json!(model);
            }
            if event_type == "session.started" {
                if let Some(ref p) = project {
                    event["project"] = json!(p);
                }
            }
            output.push(ParsedNativeEvent {
                native_session_id: native_session_id.clone(),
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

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "tree-jsonl",
            watch_mode: "typed",
        }
    }
}

// ============================================================================
// 18. DsBotAdapter (DS Bot JSONL with automatic deepseek root deduplication)
// ============================================================================

pub struct DsBotAdapter {
    deepseek_roots: Vec<PathBuf>,
}

impl DsBotAdapter {
    pub fn new() -> Self {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        Self {
            deepseek_roots: default_roots_for_home(ProviderKind::Deepseek, &home),
        }
    }

    pub fn with_deepseek_roots(deepseek_roots: Vec<PathBuf>) -> Self {
        Self { deepseek_roots }
    }
}

impl Default for DsBotAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl ProviderAdapter for DsBotAdapter {
    fn kind(&self) -> ProviderKind {
        ProviderKind::DsBot
    }

    fn discover(&self, roots: &[PathBuf]) -> Result<Vec<SourceUnit>, String> {
        // Automatically deduplicate against deepseek roots so the exact same directory
        // is never double-ingested under both `deepseek` and `ds-bot`.
        let deduped_roots = deduplicate_ds_bot_roots(roots, &self.deepseek_roots);
        discover_jsonl_family(ProviderKind::DsBot, &deduped_roots, "ds-bot-log")
    }

    fn parse(
        &self,
        snapshot: &SourceSnapshot,
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let artifact = snapshot
            .artifacts
            .first()
            .ok_or("ds-bot snapshot has no artifacts")?;
        self.parse_snapshot(&artifact.source.path, &artifact.bytes, from_offset)
    }

    fn parse_snapshot(
        &self,
        path: &Path,
        snapshot: &[u8],
        from_offset: u64,
    ) -> Result<Vec<ParsedNativeEvent>, String> {
        let decompressed = if is_zstd_bytes(snapshot) {
            Some(decompress_zstd_frames(snapshot)?)
        } else {
            None
        };
        let bytes = decompressed.as_deref().unwrap_or(snapshot);
        let effective_offset = if decompressed.is_some() { 0 } else { from_offset };
        let logical = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("ds-bot.jsonl");

        // If the file uses DSH session envelope format, reuse DSH-compatible parsing;
        // otherwise parse standard DS Bot JSONL records.
        let lines = parse_jsonl_lines(bytes, false)?;
        let mut sid = path
            .file_stem()
            .and_then(|v| v.to_str())
            .unwrap_or("ds-bot-session")
            .to_owned();
        let mut output = Vec::new();

        for line in lines {
            if let Some(found) = string_at(&line.value, &["sessionId"])
                .or_else(|| string_at(&line.value, &["session_id"]))
                .or_else(|| string_at(&line.value, &["chatId"]))
                .or_else(|| {
                    if string_at(&line.value, &["type"]).as_deref() == Some("session") {
                        string_at(&line.value, &["id"])
                    } else {
                        None
                    }
                })
            {
                sid = found;
            }
            if line.end <= effective_offset {
                continue;
            }
            let ts = timestamp_from_value(&line.value);
            let kind = string_at(&line.value, &["type"]).unwrap_or_else(|| "message".into());
            let event_type = match kind.as_str() {
                "session" => "session.started",
                "user/message" | "assistant/message" | "bot/message" | "message" => "message.created",
                "tool/call" => "tool.called",
                "tool/result" => "tool.completed",
                "compaction/summary" => "session.summary",
                _ => classify_generic_event_type(&line.value),
            };
            let identity = string_at(&line.value, &["id"])
                .or_else(|| string_at(&line.value, &["messageId"]))
                .or_else(|| {
                    line.value
                        .get("seq")
                        .and_then(Value::as_u64)
                        .map(|s| format!("seq:{s}"))
                })
                .unwrap_or_else(|| format!("line:{}", line.start));
            let mut event = json!({
                "schemaVersion": "1.0",
                "type": event_type,
                "timestampMs": ts,
                "nativeType": format!("ds-bot.{kind}"),
                "visibility": line.value["visibility"].as_str().unwrap_or("active"),
                "channel": string_at(&line.value, &["channel"]),
                "entry": line.value,
            });
            if let Some(model) = string_at(&line.value, &["model"])
                .or_else(|| string_at(&line.value, &["data", "model"]))
                .or_else(|| string_at(&line.value, &["message", "model"]))
            {
                event["model"] = json!(model);
            }
            if let Some(usage) = line
                .value
                .get("usage")
                .or_else(|| line.value.pointer("/data/usage"))
                .or_else(|| line.value.pointer("/message/usage"))
            {
                event["usage"] = usage.clone();
            }
            if let Some(p) = string_at(&line.value, &["cwd"]).or_else(|| string_at(&line.value, &["project"])) {
                event["project"] = json!(p);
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

    fn health(&self) -> ProviderHealth {
        ProviderHealth {
            status: "ready",
            source_units: "jsonl-dedup",
            watch_mode: "typed",
        }
    }
}
