//! Wave 4 Track H-Rust integration verification:
//! 1. 18/18 native harness writeback & round-trip matrix (CJK, tool calls,
//!    subagents, opaque continuation tokens, inactive branch trees, security
//!    invariants, dryRun, anti-overwrite fork semantics, and live HTTP routes).
//! 2. Physical projection tables (`subagents`, `workflows`, `workflow_agents`),
//!    unified token/model columns, Antigravity zero-host-write `conversation_summaries.db`
//!    join-read, Claude sidechain (`agent-<id>.jsonl`) + workflow projections,
//!    SQL sandbox JOIN + `EXPLAIN QUERY PLAN` covering-index assertions.
//! 3. Legacy v7 sidecar auto-upgrade via clean L1 rebuild when new tables are missing.

use rusqlite::{params, Connection};
use serde_json::{json, Value};
use sesdb_engine::analytics::{overview, recap, OverviewRequest, RecapRequest};
use sesdb_engine::daemon::{self, Descriptor, Writer};
use sesdb_engine::index::Sidecar;
use sesdb_engine::ingest_batch::{ingest_provider_roots_group_commit, BatchIngestConfig};
use sesdb_engine::model::{
    CanonicalEventBody, NativeEvidence, SourceCheckpoint, VisibilityAction, VisibilityControl,
    KIND_CANONICAL_EVENT, KIND_EVIDENCE, KIND_SOURCE_CHECKPOINT, KIND_VISIBILITY,
};
use sesdb_engine::provider::{adapter, ProviderKind};
use sesdb_engine::providers::writeback::{
    list_harness_targets, writeback_session, WritebackError, WritebackRequest,
};
use sesdb_engine::read_pool::ReadPool;
use sesdb_engine::read_service;
use sesdb_engine::sql_sandbox::{execute_sandboxed_sql, SqlSandboxRequest};
use sesdb_engine::{canonical_session_id, event_id, Paths};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use usl_core::{Record, SessionId, Store, StoreOpts};

fn temp_dir(tag: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "usl-w4-hrust-{tag}-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn sha256_file(path: &Path) -> String {
    hex::encode(Sha256::digest(fs::read(path).unwrap()))
}

fn parse_sid_bytes(hex_id: &str) -> SessionId {
    let raw = hex::decode(hex_id).unwrap();
    SessionId(raw.try_into().unwrap())
}

fn http_raw(
    d: &Descriptor,
    method: &str,
    path: &str,
    body: Option<&Value>,
    token: Option<&str>,
    host_override: Option<&str>,
    origin: Option<&str>,
) -> (u16, Value) {
    let authority = d.base_url.strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(authority).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let data = body.map(|v| v.to_string()).unwrap_or_default();
    let host = host_override.unwrap_or(authority);
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\n");
    if let Some(tok) = token {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    if let Some(orig) = origin {
        req.push_str(&format!("Origin: {orig}\r\n"));
    }
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", data.len()));
    }
    req.push_str("Connection: close\r\n\r\n");
    req.push_str(&data);
    stream.write_all(req.as_bytes()).unwrap();
    let mut resp = String::new();
    stream.read_to_string(&mut resp).unwrap();
    let (headers, body_str) = resp.split_once("\r\n\r\n").unwrap();
    let status: u16 = headers
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let json_val: Value = serde_json::from_str(body_str).unwrap_or_else(|_| json!({ "raw": body_str }));
    (status, json_val)
}

/// Seed a rich multi-turn canonical session containing CJK text, tool calls + tool results,
/// subagent metadata, `thinking.signature`, `encrypted_content`, and an `inactive` branch.
fn seed_rich_session(store: &mut Store, sidecar: &mut Sidecar) -> String {
    let provider = "claude";
    let native_sid = "rich-session-w4-001";
    let sid_hex = canonical_session_id(provider, native_sid);
    let sid_bytes = parse_sid_bytes(&sid_hex);
    let source_path = "/synthetic/rich-session-w4-001.jsonl";

    let raw_events: Vec<(&str, u64, Value)> = vec![
        (
            "message.created",
            1_760_000_001_000,
            json!({
                "schemaVersion": "1.0",
                "type": "message.created",
                "timestampMs": 1_760_000_001_000u64,
                "project": "/workspace/usl-demo",
                "title": "数据库死锁排查与跨引擎迁移",
                "visibility": "active",
                "message": {
                    "id": "m-user-1",
                    "role": "user",
                    "content": [{"type": "text", "text": "请排查数据库死锁问题并修复索引配置🧭🔐ＡＢＣ全角"}]
                }
            }),
        ),
        (
            "message.created",
            1_760_000_002_000,
            json!({
                "schemaVersion": "1.0",
                "type": "message.created",
                "timestampMs": 1_760_000_002_000u64,
                "project": "/workspace/usl-demo",
                "visibility": "active",
                "model": "claude-sonnet-4-20250514",
                "encrypted_content": "enc_opaque_codex_reasoning_v4_112233",
                "message": {
                    "id": "m-asst-1",
                    "role": "assistant",
                    "model": "claude-sonnet-4-20250514",
                    "usage": {
                        "input_tokens": 1200,
                        "output_tokens": 350,
                        "cache_creation_input_tokens": 200,
                        "cache_read_input_tokens": 400
                    },
                    "content": [
                        {
                            "type": "thinking",
                            "thinking": "分析锁争用链路与索引覆盖情况",
                            "signature": "sig_opaque_claude_thinking_v4_998877"
                        },
                        {
                            "type": "text",
                            "text": "已定位并发写入导致的锁争用，正在检查查询计划。"
                        },
                        {
                            "type": "tool_use",
                            "id": "tc-bash-1",
                            "name": "bash",
                            "input": {"command": "sqlite3 data.db 'EXPLAIN QUERY PLAN SELECT 1'"}
                        }
                    ]
                }
            }),
        ),
        (
            "tool.completed",
            1_760_000_003_000,
            json!({
                "schemaVersion": "1.0",
                "type": "tool.completed",
                "timestampMs": 1_760_000_003_000u64,
                "project": "/workspace/usl-demo",
                "visibility": "active",
                "tool": {
                    "callId": "tc-bash-1",
                    "name": "bash",
                    "output": "SEARCH subagents USING INDEX idx_subagents_session_active 结果🧭Ａ"
                },
                "message": {
                    "id": "m-tool-1",
                    "role": "tool",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": "tc-bash-1",
                        "content": "SEARCH subagents USING INDEX idx_subagents_session_active 结果🧭Ａ"
                    }]
                }
            }),
        ),
        // Inactive rewound/forked branch message (must be preserved by branch-capable harnesses)
        (
            "message.created",
            1_760_000_003_500,
            json!({
                "schemaVersion": "1.0",
                "type": "message.created",
                "timestampMs": 1_760_000_003_500u64,
                "project": "/workspace/usl-demo",
                "visibility": "inactive",
                "reverted": true,
                "message": {
                    "id": "m-inactive-branch-1",
                    "role": "assistant",
                    "content": [{"type": "text", "text": "已回滚分支上的草稿方案记录"}]
                }
            }),
        ),
        // Subagent sidechain turn
        (
            "message.created",
            1_760_000_004_000,
            json!({
                "schemaVersion": "1.0",
                "type": "message.created",
                "timestampMs": 1_760_000_004_000u64,
                "project": "/workspace/usl-demo",
                "visibility": "active",
                "isSidechain": true,
                "agentId": "sub-verifier-1",
                "parentToolUseId": "tc-bash-1",
                "message": {
                    "id": "m-sub-1",
                    "role": "assistant",
                    "model": "claude-sonnet-4-20250514",
                    "content": [{"type": "text", "text": "子代理验证完成：全部覆盖索引生效。"}]
                }
            }),
        ),
        // Turn 2 user + assistant
        (
            "message.created",
            1_760_000_005_000,
            json!({
                "schemaVersion": "1.0",
                "type": "message.created",
                "timestampMs": 1_760_000_005_000u64,
                "project": "/workspace/usl-demo",
                "visibility": "active",
                "message": {
                    "id": "m-user-2",
                    "role": "user",
                    "content": [{"type": "text", "text": "请补充回归测试验证中文分词保真度"}]
                }
            }),
        ),
        (
            "message.created",
            1_760_000_006_000,
            json!({
                "schemaVersion": "1.0",
                "type": "message.created",
                "timestampMs": 1_760_000_006_000u64,
                "project": "/workspace/usl-demo",
                "visibility": "active",
                "message": {
                    "id": "m-asst-2",
                    "role": "assistant",
                    "model": "claude-sonnet-4-20250514",
                    "content": [{"type": "text", "text": "已补充全量回归测试，所有断言通过。"}]
                }
            }),
        ),
    ];

    let mut records = Vec::new();
    let base_seq = store.next_seq();
    for (idx, (etype, ts, payload)) in raw_events.into_iter().enumerate() {
        let ev_seq = base_seq + records.len() as u64;
        let raw_bytes = serde_json::to_vec(&payload).unwrap();
        let sha = hex::encode(Sha256::digest(&raw_bytes));
        let evidence = NativeEvidence {
            version: 1,
            provider: provider.into(),
            source_path: source_path.into(),
            source_generation: 1,
            byte_start: idx as u64 * 100,
            byte_end: (idx as u64 + 1) * 100,
            sha256: sha,
            raw: raw_bytes,
        };
        records.push(Record::new(
            sid_bytes,
            KIND_EVIDENCE,
            ts,
            serde_json::to_vec(&evidence).unwrap(),
        ));

        let eid = event_id(&[provider.as_bytes(), native_sid.as_bytes(), &idx.to_le_bytes()]);
        let mut canonical_event = json!({
            "schemaVersion": "1.0",
            "eventId": eid,
            "sessionId": sid_hex,
            "type": etype,
            "timestampMs": ts,
            "project": "/workspace/usl-demo",
            "title": "数据库死锁排查与跨引擎迁移",
            "payload": payload,
        });
        if let Some(t) = canonical_event["payload"].get("title").cloned() {
            canonical_event["title"] = t;
        }
        let body = CanonicalEventBody {
            version: 1,
            provider: provider.into(),
            native_session_id: native_sid.into(),
            source_path: source_path.into(),
            source_generation: 1,
            event_id: eid,
            native_identity: format!("rich-ev-{idx}"),
            entity_revision: 1,
            event: canonical_event,
            evidence: None,
            evidence_seqs: vec![ev_seq],
        };
        records.push(Record::new(
            sid_bytes,
            KIND_CANONICAL_EVENT,
            ts,
            serde_json::to_vec(&body).unwrap(),
        ));
    }

    let cp = SourceCheckpoint {
        tracking: Some("detached".into()),
        version: 1,
        provider: provider.into(),
        source_path: source_path.into(),
        generation: 1,
        committed_offset: 1024,
        snapshot_length: 1024,
        chunks: vec![],
    };
    records.push(Record::new(
        parse_sid_bytes(&canonical_session_id(provider, source_path)),
        KIND_SOURCE_CHECKPOINT,
        1_760_000_006_000,
        serde_json::to_vec(&cp).unwrap(),
    ));

    let seqs = store.append_batch(&records).unwrap();
    store.flush().unwrap();
    let stored: Vec<_> = records
        .into_iter()
        .zip(seqs)
        .map(|(r, seq)| usl_core::StoredRecord {
            seq,
            session_id: r.session_id,
            kind: r.kind,
            ts_ms: r.ts_ms,
            body: r.body,
        })
        .collect();
    sidecar.project_batch(&stored).unwrap();
    sid_hex
}

#[test]
fn w4_18_harness_full_writeback_roundtrip_matrix_and_safety() {
    let root = temp_dir("matrix18");
    let src_paths = Paths::under(root.join("src-home"));
    fs::create_dir_all(&src_paths.home).unwrap();
    let mut store = Store::create(&src_paths.log, StoreOpts::default()).unwrap();
    let mut sidecar = Sidecar::open_or_rebuild(&src_paths.sqlite, &store).unwrap();
    let session_id = seed_rich_session(&mut store, &mut sidecar);
    let pool = ReadPool::from_sidecar(&sidecar).unwrap();
    let fake_user_home = root.join("fake-user-home");
    fs::create_dir_all(&fake_user_home).unwrap();

    // 1. Verify target catalog lists all 18 built-in harnesses
    let catalog = list_harness_targets(&fake_user_home);
    assert!(catalog.ok);
    assert_eq!(catalog.total_harnesses, 18);
    assert_eq!(catalog.targets.len(), 18);
    for kind in ProviderKind::ALL_HARNESSES {
        let info = catalog
            .targets
            .iter()
            .find(|t| t.provider == kind.name())
            .unwrap_or_else(|| panic!("missing target {}", kind.name()));
        assert!(info.supports_resume_writeback);
        assert!(!info.display_name.is_empty());
        assert!(!info.resume_command_template.is_empty());
    }

    // 2. Full 18/18 writeback -> discover -> parse -> re-ingest into fresh Sidecar matrix
    for kind in ProviderKind::ALL_HARNESSES {
        let export_root = root.join("exports").join(kind.name());
        let prefix = &session_id[..12]; // also validates unique prefix resolution
        let resp = writeback_session(
            &pool,
            &src_paths.home,
            &fake_user_home,
            &WritebackRequest {
                session_id: prefix.to_owned(),
                target_provider: kind.name().to_owned(),
                out_path: None,
                target_root: Some(export_root.clone()),
                install_in_place: false,
                fork_session_id: None,
                include_inactive: true,
                overwrite: false,
                dry_run: false,
            },
        )
        .unwrap_or_else(|e| panic!("writeback failed for {}: {e}", kind.name()));

        assert!(resp.ok, "{} ok=false", kind.name());
        assert!(!resp.dry_run);
        assert_eq!(resp.session_id, session_id);
        assert_eq!(resp.target_provider, kind.name());
        assert!(resp.event_count >= 5, "{} event_count", kind.name());
        assert!(resp.turn_count >= 2, "{} turn_count", kind.name());
        assert!(!resp.written_paths.is_empty(), "{} written_paths", kind.name());
        assert!(!resp.resume_command.is_empty(), "{} resume_command", kind.name());
        assert!(!resp.resume_argv.is_empty(), "{} resume_argv", kind.name());
        for p in &resp.written_paths {
            assert!(Path::new(p).exists(), "{} missing written file {p}", kind.name());
        }
        assert!(
            Path::new(&resp.primary_path).exists(),
            "{} missing primaryPath {}",
            kind.name(),
            resp.primary_path
        );

        let file = Path::new(&resp.primary_path);
        let id = &resp.native_session_id;
        match kind {
            ProviderKind::Codex | ProviderKind::Claude => {
                assert!(regex::Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").unwrap().is_match(id));
                if kind == ProviderKind::Codex {
                    assert!(file.file_name().unwrap().to_str().unwrap().ends_with(&format!("-{id}.jsonl")));
                    assert_eq!(file.strip_prefix(&export_root).unwrap().components().count(), 4);
                    let raw = fs::read_to_string(file).unwrap();
                    let meta: Value = serde_json::from_str(raw.lines().next().unwrap()).unwrap();
                    assert_eq!(meta["payload"]["id"], *id);
                    assert!(meta["payload"]["timestamp"].is_string());
                    let events: Vec<Value> = raw.lines().map(|line| serde_json::from_str(line).unwrap())
                        .filter(|row: &Value| row["type"] == "event_msg").collect();
                    assert_eq!(events.first().unwrap()["payload"]["type"], "task_started");
                    assert!(events.iter().any(|e| e["payload"]["type"] == "user_message"));
                    assert!(events.iter().any(|e| e["payload"]["type"] == "agent_message"));
                    assert_eq!(events.last().unwrap()["payload"]["type"], "task_complete");
                } else {
                    assert!(file.ends_with(format!("-workspace-usl-demo/{id}.jsonl")));
                }
            }
            ProviderKind::Kimi => {
                assert!(file.ends_with(format!("{id}/agents/main/wire.jsonl")));
                let raw = fs::read_to_string(file).unwrap();
                assert!(raw.contains("context.append_message"));
            }
            ProviderKind::Deepseek => {
                assert!(file.ends_with(format!("--workspace-usl-demo--/{id}/session.v4.jsonl.zstd")));
                assert_eq!(resp.resume_argv, ["dsh", "headless", "--session-id", id]);
                let mut first = zstd::stream::read::Decoder::new(fs::File::open(file).unwrap()).unwrap().single_frame();
                let mut header = String::new();
                first.read_to_string(&mut header).unwrap();
                assert_eq!(header.lines().count(), 1);
                assert_eq!(serde_json::from_str::<Value>(&header).unwrap()["version"], 4);
            }
            _ => {}
        }

        // Verify opaque continuation field reporting
        match kind {
            ProviderKind::Claude => {
                assert!(resp.preserved_opaque_fields.contains(&"thinking.signature".to_owned()));
                assert!(resp.dropped_opaque_fields.contains(&"encrypted_content".to_owned()));
            }
            ProviderKind::Codex => {
                assert!(resp.preserved_opaque_fields.contains(&"encrypted_content".to_owned()));
                assert!(resp.dropped_opaque_fields.contains(&"thinking.signature".to_owned()));
            }
            ProviderKind::CodexhostAntigravity => {
                assert!(resp.preserved_opaque_fields.contains(&"thinking.signature".to_owned()));
                assert!(resp.preserved_opaque_fields.contains(&"encrypted_content".to_owned()));
                assert!(resp.dropped_opaque_fields.is_empty());
            }
            ProviderKind::Pi
            | ProviderKind::Omp
            | ProviderKind::Antigravity
            | ProviderKind::AntigravityCli => {
                assert!(resp.preserved_opaque_fields.contains(&"thinking.signature".to_owned()));
                assert!(resp.dropped_opaque_fields.contains(&"encrypted_content".to_owned()));
            }
            _ => {
                assert!(resp.preserved_opaque_fields.is_empty(), "{} should not claim opaque preservation", kind.name());
                assert!(resp.dropped_opaque_fields.contains(&"thinking.signature".to_owned()));
                assert!(resp.dropped_opaque_fields.contains(&"encrypted_content".to_owned()));
            }
        }

        // Re-discover with the real adapter
        let prov_adapter = adapter(kind);
        let units = prov_adapter
            .discover(&[export_root.clone()])
            .unwrap_or_else(|e| panic!("{} discover failed: {e}", kind.name()));
        assert!(
            !units.is_empty(),
            "{} adapter failed to discover written artifacts under {}",
            kind.name(),
            export_root.display()
        );

        // Re-parse and ingest into a brand new Sidecar
        let rt_paths = Paths::under(root.join("roundtrip").join(kind.name()));
        fs::create_dir_all(&rt_paths.home).unwrap();
        let mut rt_store = Store::create(&rt_paths.log, StoreOpts::default()).unwrap();
        let mut rt_sidecar = Sidecar::open_or_rebuild(&rt_paths.sqlite, &rt_store).unwrap();
        let report = ingest_provider_roots_group_commit(
            &mut rt_store,
            &mut rt_sidecar,
            kind,
            &[export_root.clone()],
            &BatchIngestConfig::default(),
        )
        .unwrap_or_else(|e| panic!("{} roundtrip ingest failed: {e}", kind.name()));
        assert!(
            report.errors.is_empty(),
            "{} roundtrip ingest errors: {:?}",
            kind.name(),
            report.errors
        );
        assert!(
            report.events_ingested >= 2,
            "{} roundtrip ingested too few events: {}",
            kind.name(),
            report.events_ingested
        );

        // Inspect all re-imported events in the fresh Sidecar
        let rt_pool = ReadPool::from_sidecar(&rt_sidecar).unwrap();
        let sql_res = execute_sandboxed_sql(
            &rt_pool,
            &SqlSandboxRequest {
                sql: "SELECT event_type, event_json FROM events WHERE active = 1 ORDER BY seq ASC"
                    .into(),
                params: vec![],
                max_rows: Some(200),
                timeout_ms: None,
                max_bytes: None,
            },
        )
        .unwrap();
        let combined: String = sql_res
            .rows
            .iter()
            .filter_map(|r| r[1].as_str())
            .collect::<Vec<_>>()
            .join("\n");

        // CJK multi-turn fidelity across all 18 harnesses
        assert!(
            combined.contains("请排查数据库死锁问题并修复索引配置"),
            "{} lost turn-1 user CJK text",
            kind.name()
        );
        assert!(
            combined.contains("请补充回归测试验证中文分词保真度"),
            "{} lost turn-2 user CJK text",
            kind.name()
        );
        assert!(
            combined.contains("已补充全量回归测试"),
            "{} lost turn-2 assistant CJK text",
            kind.name()
        );
        // Tool call + tool output fidelity across all 18 harnesses
        assert!(
            combined.contains("bash") || combined.contains("idx_subagents_session_active"),
            "{} lost tool call/output fidelity",
            kind.name()
        );
        assert!(
            combined.contains("idx_subagents_session_active"),
            "{} lost tool result output",
            kind.name()
        );

        // Opaque continuation lossless preservation
        if kind == ProviderKind::Claude {
            assert!(
                combined.contains("sig_opaque_claude_thinking_v4_998877"),
                "claude lost thinking.signature on roundtrip"
            );
        }
        if kind == ProviderKind::Codex {
            assert!(
                combined.contains("enc_opaque_codex_reasoning_v4_112233"),
                "codex lost encrypted_content on roundtrip"
            );
        }

        // Inactive branch preservation on branch-aware harnesses
        if catalog
            .targets
            .iter()
            .find(|t| t.provider == kind.name())
            .unwrap()
            .supports_inactive_branches
        {
            let has_inactive = sql_res.rows.iter().any(|row| {
                let s = row[1].as_str().unwrap_or_default();
                s.contains("\"visibility\":\"inactive\"")
                    && s.contains("已回滚分支上的草稿方案记录")
            });
            assert!(
                has_inactive,
                "{} did not preserve visibility=\"inactive\" branch losslessly",
                kind.name()
            );
        } else {
            assert!(resp.loss.iter().any(|s| s.contains("inactive")));
        }
    }

    // 3. Path traversal rejection
    for bad_req in [
        WritebackRequest {
            session_id: session_id.clone(),
            target_provider: "claude".into(),
            out_path: Some(PathBuf::from("/tmp/../etc/passwd")),
            target_root: None,
            install_in_place: false,
            fork_session_id: None,
            include_inactive: true,
            overwrite: false,
            dry_run: false,
        },
        WritebackRequest {
            session_id: session_id.clone(),
            target_provider: "claude".into(),
            out_path: None,
            target_root: Some(PathBuf::from("relative/../escape")),
            install_in_place: false,
            fork_session_id: None,
            include_inactive: true,
            overwrite: false,
            dry_run: false,
        },
        WritebackRequest {
            session_id: session_id.clone(),
            target_provider: "claude".into(),
            out_path: None,
            target_root: Some(root.join("safe-root")),
            install_in_place: false,
            fork_session_id: Some("../evil".into()),
            include_inactive: true,
            overwrite: false,
            dry_run: false,
        },
    ] {
        let err = writeback_session(&pool, &src_paths.home, &fake_user_home, &bad_req)
            .expect_err("path traversal must be rejected");
        assert!(matches!(err, WritebackError::BadRequest(_)));
    }

    // 4. dryRun zero-write guarantee
    let dry_root = root.join("dry-run-dir");
    let dry_resp = writeback_session(
        &pool,
        &src_paths.home,
        &fake_user_home,
        &WritebackRequest {
            session_id: session_id.clone(),
            target_provider: "claude".into(),
            out_path: None,
            target_root: Some(dry_root.clone()),
            install_in_place: false,
            fork_session_id: Some("dry-fork-1".into()),
            include_inactive: true,
            overwrite: false,
            dry_run: true,
        },
    )
    .unwrap();
    assert!(dry_resp.dry_run);
    assert!(!dry_root.exists(), "dryRun must not create directories or files");

    // 5. Anti-overwrite protection (both JSONL file and SQLite session_id row) & default auto-fork
    let conflict_root = root.join("conflict-check");
    let first = writeback_session(
        &pool,
        &src_paths.home,
        &fake_user_home,
        &WritebackRequest {
            session_id: session_id.clone(),
            target_provider: "claude".into(),
            out_path: None,
            target_root: Some(conflict_root.clone()),
            install_in_place: false,
            fork_session_id: Some("fixed-id-1".into()),
            include_inactive: true,
            overwrite: false,
            dry_run: false,
        },
    )
    .unwrap();
    assert_eq!(first.native_session_id, "fixed-id-1");

    // Second call with same forkSessionId and overwrite=false MUST fail with Conflict
    let err = writeback_session(
        &pool,
        &src_paths.home,
        &fake_user_home,
        &WritebackRequest {
            session_id: session_id.clone(),
            target_provider: "claude".into(),
            out_path: None,
            target_root: Some(conflict_root.clone()),
            install_in_place: false,
            fork_session_id: Some("fixed-id-1".into()),
            include_inactive: true,
            overwrite: false,
            dry_run: false,
        },
    )
    .expect_err("duplicate fixed forkSessionId with overwrite=false must conflict");
    assert!(matches!(err, WritebackError::Conflict(_)));

    // Calling without forkSessionId auto-generates a distinct fork ID and succeeds without overwriting!
    let auto1 = writeback_session(
        &pool,
        &src_paths.home,
        &fake_user_home,
        &WritebackRequest {
            session_id: session_id.clone(),
            target_provider: "opencode".into(),
            out_path: None,
            target_root: Some(conflict_root.clone()),
            install_in_place: false,
            fork_session_id: None,
            include_inactive: true,
            overwrite: false,
            dry_run: false,
        },
    )
    .unwrap();
    let auto2 = writeback_session(
        &pool,
        &src_paths.home,
        &fake_user_home,
        &WritebackRequest {
            session_id: session_id.clone(),
            target_provider: "opencode".into(),
            out_path: None,
            target_root: Some(conflict_root.clone()),
            install_in_place: false,
            fork_session_id: None,
            include_inactive: true,
            overwrite: false,
            dry_run: false,
        },
    )
    .unwrap();
    assert_ne!(auto1.native_session_id, auto2.native_session_id);

    // SQLite duplicate session_id with overwrite=false MUST also fail with Conflict
    let sqlite_conflict = writeback_session(
        &pool,
        &src_paths.home,
        &fake_user_home,
        &WritebackRequest {
            session_id: session_id.clone(),
            target_provider: "opencode".into(),
            out_path: None,
            target_root: Some(conflict_root.clone()),
            install_in_place: false,
            fork_session_id: Some(auto1.native_session_id.clone()),
            include_inactive: true,
            overwrite: false,
            dry_run: false,
        },
    )
    .expect_err("duplicate SQLite session_id with overwrite=false must conflict");
    assert!(matches!(sqlite_conflict, WritebackError::Conflict(_)));

    // Default export root when outPath/targetRoot/installInPlace are all unset
    let default_resp = writeback_session(
        &pool,
        &src_paths.home,
        &fake_user_home,
        &WritebackRequest {
            session_id: session_id.clone(),
            target_provider: "claude-code".into(), // alias resolution
            out_path: None,
            target_root: None,
            install_in_place: false,
            fork_session_id: None,
            include_inactive: true,
            overwrite: false,
            dry_run: false,
        },
    )
    .unwrap();
    assert_eq!(default_resp.target_provider, "claude");
    assert!(
        Path::new(&default_resp.primary_path)
            .starts_with(src_paths.home.join("exports").join("resume").join("claude")),
        "expected default <SESDB_HOME>/exports/resume/<provider>/... got {}",
        default_resp.primary_path
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn w4_projections_antigravity_zero_write_claude_sidechain_and_explain_plan() {
    let root = temp_dir("projections");
    let paths = Paths::under(root.join("home"));
    fs::create_dir_all(&paths.home).unwrap();
    let mut store = Store::create(&paths.log, StoreOpts::default()).unwrap();
    let mut sidecar = Sidecar::open_or_rebuild(&paths.sqlite, &store).unwrap();

    // ------------------------------------------------------------------
    // A. Antigravity zero-host-write `conversation_summaries.db` (WAL mode)
    //    + `invoke_subagent` / `send_message` / `manage_subagents` / `run_workflow`
    // ------------------------------------------------------------------
    let agy_root = root.join("antigravity");
    let conv_id = "agy-conv-2027-001";
    let logs_dir = agy_root
        .join("brain")
        .join(conv_id)
        .join(".system_generated")
        .join("logs");
    fs::create_dir_all(&logs_dir).unwrap();

    let summary_db_path = agy_root.join("conversation_summaries.db");
    {
        let conn = Connection::open(&summary_db_path).unwrap();
        // Enable WAL mode and keep frames uncheckpointed in `-wal`
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA wal_autocheckpoint=0;
             CREATE TABLE conversation_summaries(
               conversation_id TEXT PRIMARY KEY,
               title TEXT,
               workspace_path TEXT
             );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES(?1, ?2, ?3)",
            params![
                conv_id,
                "Antigravity 零写入联读真实标题",
                "/Users/dev/antigravity-workspace"
            ],
        )
        .unwrap();
        // Force WAL write without checkpointing, then remove -shm after closing so
        // only `.db` and `-wal` exist on disk (no `-shm`!)
    }
    let shm_path = PathBuf::from(format!("{}-shm", summary_db_path.display()));
    let wal_path = PathBuf::from(format!("{}-wal", summary_db_path.display()));
    // Re-create WAL with uncheckpointed data using a second connection that stays open
    // during read OR keep the -wal file intact: let's keep a live writer connection open!
    let live_writer = Connection::open(&summary_db_path).unwrap();
    live_writer
        .execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
        .unwrap();
    live_writer
        .execute(
            "UPDATE conversation_summaries SET title = ?1 WHERE conversation_id = ?2",
            params!["Antigravity 实时WAL标题验证", conv_id],
        )
        .unwrap();
    assert!(wal_path.exists() && fs::metadata(&wal_path).unwrap().len() > 0);
    let db_sha_before = sha256_file(&summary_db_path);
    let wal_sha_before = sha256_file(&wal_path);

    let transcript_path = logs_dir.join("transcript.jsonl");
    let agy_lines = [
        json!({
            "conversationId": conv_id,
            "stepId": "s1",
            "timestamp": 1_760_100_001_000u64,
            "type": "message",
            "role": "user",
            "content": [{"type": "text", "text": "启动子代理并发分析索引性能"}]
        }),
        json!({
            "conversationId": conv_id,
            "stepId": "s2",
            "timestamp": 1_760_100_002_000u64,
            "type": "message",
            "role": "assistant",
            "model": "gemini-4-neon",
            "usage": {"inputTokens": 800, "outputTokens": 240, "reasoningTokens": 120},
            "toolCalls": [{
                "id": "call-sub-1",
                "name": "invoke_subagent",
                "arguments": {
                    "TypeName": "research",
                    "Role": "Index Profiler",
                    "Model": "gemini-4-neon",
                    "Prompt": "inspect covering indexes"
                }
            }]
        }),
        json!({
            "conversationId": conv_id,
            "stepId": "s3",
            "timestamp": 1_760_100_003_500u64,
            "type": "tool_result",
            "role": "tool",
            "toolCallId": "call-sub-1",
            "toolName": "invoke_subagent",
            "durationMs": 1500,
            "usage": {"inputTokens": 300, "outputTokens": 90},
            "result": {"conversationId": "sub-conv-99"}
        }),
        json!({
            "conversationId": conv_id,
            "stepId": "s4",
            "timestamp": 1_760_100_004_000u64,
            "type": "message",
            "role": "assistant",
            "toolCalls": [{
                "id": "call-msg-1",
                "name": "send_message",
                "arguments": {"Recipient": "sub-conv-99", "Message": "请补充 EXPLAIN 计划"}
            }]
        }),
        json!({
            "conversationId": conv_id,
            "stepId": "s5",
            "timestamp": 1_760_100_005_000u64,
            "type": "message",
            "role": "assistant",
            "toolCalls": [{
                "id": "call-kill-1",
                "name": "manage_subagents",
                "arguments": {"Action": "kill", "ConversationIds": ["sub-conv-99"]}
            }]
        }),
    ];
    let mut agy_text = String::new();
    for l in &agy_lines {
        agy_text.push_str(&l.to_string());
        agy_text.push('\n');
    }
    fs::write(&transcript_path, agy_text).unwrap();

    let agy_report = ingest_provider_roots_group_commit(
        &mut store,
        &mut sidecar,
        ProviderKind::Antigravity,
        &[agy_root.join("brain")],
        &BatchIngestConfig::default(),
    )
    .unwrap();
    assert!(agy_report.errors.is_empty());
    assert_eq!(agy_report.events_ingested, 5);
    assert_eq!(agy_report.checkpoints.len(), 1);
    let agy_source = &agy_report.checkpoints[0];
    assert_eq!(Path::new(&agy_source.source_path), transcript_path);
    assert_eq!(agy_source.generation, 1);

    // Zero host write verification: host .db and -wal SHA-256 unchanged!
    assert_eq!(sha256_file(&summary_db_path), db_sha_before);
    assert_eq!(sha256_file(&wal_path), wal_sha_before);
    drop(live_writer);

    // Also test when NO -shm exists on disk (read-only snapshot must NOT create -shm!)
    let agy_root2 = root.join("antigravity-no-shm");
    let conv_id2 = "agy-conv-noshm";
    let logs_dir2 = agy_root2
        .join("brain")
        .join(conv_id2)
        .join(".system_generated")
        .join("logs");
    fs::create_dir_all(&logs_dir2).unwrap();
    let db2 = agy_root2.join("conversation_summaries.db");
    {
        let c = Connection::open(&db2).unwrap();
        c.execute_batch(
            "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_path TEXT);
             INSERT INTO conversation_summaries VALUES('agy-conv-noshm', '无SHM零触碰标题', '/Users/dev/no-shm');",
        )
        .unwrap();
    }
    let db2_shm = PathBuf::from(format!("{}-shm", db2.display()));
    assert!(!db2_shm.exists());
    let db2_sha_before = sha256_file(&db2);
    fs::write(
        logs_dir2.join("transcript.jsonl"),
        format!(
            "{}\n",
            json!({"conversationId": conv_id2, "stepId": "1", "timestamp": 1_760_100_010_000u64, "type": "message", "role": "user", "content": "hi"})
        ),
    )
    .unwrap();
    let _ = ingest_provider_roots_group_commit(
        &mut store,
        &mut sidecar,
        ProviderKind::Antigravity,
        &[agy_root2.join("brain")],
        &BatchIngestConfig::default(),
    )
    .unwrap();
    assert!(!db2_shm.exists(), "must never create -shm in host directory");
    assert_eq!(sha256_file(&db2), db2_sha_before);
    let _ = shm_path;

    // ------------------------------------------------------------------
    // B. Claude Code: main session + `agent-<id>.jsonl` sidechain + workflow + tokens
    // ------------------------------------------------------------------
    let claude_dir = root.join("claude-projects").join("demo-proj");
    fs::create_dir_all(&claude_dir).unwrap();
    let claude_sid = "claude-sess-w4-99";
    let main_claude_lines = [
        json!({
            "type": "user",
            "uuid": "c-u1",
            "parentUuid": null,
            "sessionId": claude_sid,
            "cwd": "/workspace/claude-app",
            "timestamp": "2026-10-01T10:00:00.000Z",
            "message": {"role": "user", "content": "<command-name>/review</command-name> 检查并发锁"}
        }),
        json!({
            "type": "assistant",
            "uuid": "c-a1",
            "parentUuid": "c-u1",
            "sessionId": claude_sid,
            "cwd": "/workspace/claude-app",
            "timestamp": "2026-10-01T10:00:02.000Z",
            "message": {
                "id": "msg-c1",
                "role": "assistant",
                "model": "claude-opus-4-1",
                "usage": {
                    "input_tokens": 500,
                    "output_tokens": 150,
                    "cache_creation_input_tokens": 100,
                    "cache_read_input_tokens": 250
                },
                "content": [{
                    "type": "tool_use",
                    "id": "toolu_task_77",
                    "name": "Task",
                    "input": {
                        "subagent_type": "Explore",
                        "description": "审计锁机制",
                        "model": "claude-haiku-4-5"
                    }
                }]
            }
        }),
        json!({
            "type": "progress",
            "uuid": "c-hook-1",
            "parentUuid": "c-a1",
            "sessionId": claude_sid,
            "cwd": "/workspace/claude-app",
            "timestamp": "2026-10-01T10:00:03.000Z",
            "hookEvent": "PostToolUse",
            "data": {"type": "hook_progress", "hookName": "lint-check"}
        }),
    ];
    let mut main_txt = String::new();
    for l in &main_claude_lines {
        main_txt.push_str(&l.to_string());
        main_txt.push('\n');
    }
    fs::write(claude_dir.join(format!("{claude_sid}.jsonl")), main_txt).unwrap();

    // Sidechain file `agent-sub77.jsonl` sharing `sessionId`
    let sidechain_lines = [
        json!({
            "type": "user",
            "uuid": "sc-u1",
            "parentUuid": null,
            "sessionId": claude_sid,
            "isSidechain": true,
            "parentToolUseId": "toolu_task_77",
            "slug": "audit-locks",
            "cwd": "/workspace/claude-app",
            "timestamp": "2026-10-01T10:00:04.000Z",
            "message": {"role": "user", "content": "排查锁顺序"}
        }),
        json!({
            "type": "assistant",
            "uuid": "sc-a1",
            "parentUuid": "sc-u1",
            "sessionId": claude_sid,
            "isSidechain": true,
            "parentToolUseId": "toolu_task_77",
            "slug": "audit-locks",
            "cwd": "/workspace/claude-app",
            "timestamp": "2026-10-01T10:00:06.000Z",
            "message": {
                "id": "msg-sc1",
                "role": "assistant",
                "model": "claude-haiku-4-5",
                "usage": {
                    "input_tokens": 220,
                    "output_tokens": 80,
                    "cache_creation_input_tokens": 30,
                    "cache_read_input_tokens": 70
                },
                "content": [{"type": "text", "text": "未发现死锁隐患"}]
            }
        }),
    ];
    let mut sc_txt = String::new();
    for l in &sidechain_lines {
        sc_txt.push_str(&l.to_string());
        sc_txt.push('\n');
    }
    fs::write(claude_dir.join("agent-sub77.jsonl"), sc_txt).unwrap();

    let claude_report = ingest_provider_roots_group_commit(
        &mut store,
        &mut sidecar,
        ProviderKind::Claude,
        &[claude_dir.clone()],
        &BatchIngestConfig::default(),
    )
    .unwrap();
    assert!(claude_report.errors.is_empty());
    assert_eq!(claude_report.events_ingested, 5);

    // ------------------------------------------------------------------
    // C. Verify SQL Sandbox projections, JOINs, Token/Model summaries,
    //    and EXPLAIN QUERY PLAN covering index usage (NO SCAN subagents / workflows!)
    // ------------------------------------------------------------------
    let pool = ReadPool::from_sidecar(&sidecar).unwrap();
    let agy_canonical_id = canonical_session_id("antigravity", conv_id);
    let claude_canonical_id = canonical_session_id("claude", claude_sid);

    // 1. Antigravity title & workspace populated from conversation_summaries.db
    let agy_sess = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "SELECT title, project, model, input_tokens, output_tokens, reasoning_tokens FROM sessions WHERE session_id = ?1".into(),
            params: vec![json!(agy_canonical_id)],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert_eq!(agy_sess.row_count, 1);
    assert_eq!(agy_sess.rows[0][0], json!("Antigravity 实时WAL标题验证"));
    assert_eq!(agy_sess.rows[0][1], json!("/Users/dev/antigravity-workspace"));
    assert_eq!(agy_sess.rows[0][2], json!("gemini-4-neon"));
    assert_eq!(agy_sess.rows[0][3], json!(1100)); // 800 + 300
    assert_eq!(agy_sess.rows[0][4], json!(330));  // 240 + 90
    assert_eq!(agy_sess.rows[0][5], json!(120));

    // 2. Cross-table JOIN across sessions / subagents / workflows / workflow_agents
    let join_sql = "SELECT s.session_id, s.provider, sub.subagent_id, sub.status, sub.input_tokens, wf.workflow_id, wf.kind, wa.agent_id, wa.role \
                    FROM sessions s \
                    JOIN subagents sub ON sub.session_id = s.session_id \
                    JOIN workflows wf ON wf.session_id = s.session_id \
                    JOIN workflow_agents wa ON wa.session_id = wf.session_id AND wa.workflow_id = wf.workflow_id \
                    WHERE s.session_id = ?1";
    let join_res = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: join_sql.into(),
            params: vec![json!(agy_canonical_id)],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert!(join_res.row_count >= 1, "expected joined rows: {:?}", join_res.rows);
    assert_eq!(join_res.rows[0][2], json!("sub-conv-99"));
    assert_eq!(join_res.rows[0][3], json!("completed"));
    assert_eq!(join_res.rows[0][7], json!("sub-conv-99"));

    // 3. EXPLAIN QUERY PLAN must NOT full-table scan subagents, workflows, or workflow_agents!
    let eqp = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: format!("EXPLAIN QUERY PLAN {join_sql}"),
            params: vec![json!(agy_canonical_id)],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    let plan_lines: Vec<String> = eqp
        .rows
        .iter()
        .filter_map(|r| r.get(3).and_then(Value::as_str).map(str::to_owned))
        .collect();
    let plan_text = plan_lines.join("\n");
    println!("=== W4 EXPLAIN QUERY PLAN ===\n{plan_text}\n=============================");
    assert!(
        !plan_text.contains("SCAN subagents") && !plan_text.contains("SCAN sub"),
        "unexpected full table scan on subagents:\n{plan_text}"
    );
    assert!(
        !plan_text.contains("SCAN workflows") && !plan_text.contains("SCAN wf"),
        "unexpected full table scan on workflows:\n{plan_text}"
    );
    assert!(
        !plan_text.contains("SCAN workflow_agents") && !plan_text.contains("SCAN wa"),
        "unexpected full table scan on workflow_agents:\n{plan_text}"
    );
    assert!(
        plan_text.contains("idx_subagents_session_active"),
        "expected idx_subagents_session_active in plan:\n{plan_text}"
    );
    assert!(
        plan_text.contains("idx_workflows_session_active")
            || plan_text.contains("sqlite_autoindex_workflows_1"),
        "expected workflows index in plan:\n{plan_text}"
    );
    assert!(
        plan_text.contains("idx_workflow_agents_session_wf"),
        "expected idx_workflow_agents_session_wf in plan:\n{plan_text}"
    );

    // Also verify sessions JOIN workflows ordered by started_at_ms hits idx_workflows_session_active
    let wf_eqp = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "EXPLAIN QUERY PLAN SELECT wf.workflow_id, wf.started_at_ms FROM sessions s JOIN workflows wf ON wf.session_id = s.session_id WHERE s.session_id = ?1 ORDER BY wf.started_at_ms".into(),
            params: vec![json!(agy_canonical_id)],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    let wf_plan_text: String = wf_eqp
        .rows
        .iter()
        .filter_map(|r| r.get(3).and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n");
    println!("=== W4 WORKFLOWS EXPLAIN ===\n{wf_plan_text}\n============================");
    assert!(
        !wf_plan_text.contains("SCAN workflows") && !wf_plan_text.contains("SCAN wf"),
        "unexpected full table scan on workflows:\n{wf_plan_text}"
    );
    assert!(
        wf_plan_text.contains("idx_workflows_session_active"),
        "expected idx_workflows_session_active in workflows plan:\n{wf_plan_text}"
    );

    // 4. Claude sidechain `agent-sub77.jsonl` + workflow + token accounting verification
    let claude_subs = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "SELECT subagent_id, parent_tool_call_id, model, input_tokens, output_tokens, cached_tokens \
                  FROM subagents WHERE session_id = ?1 ORDER BY subagent_id".into(),
            params: vec![json!(claude_canonical_id)],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    let sub77 = claude_subs
        .rows
        .iter()
        .find(|r| r[0] == json!("sub77"))
        .unwrap_or_else(|| panic!("missing claude sidechain sub77 in {:?}", claude_subs.rows));
    assert_eq!(sub77[1], json!("toolu_task_77"));
    assert_eq!(sub77[2], json!("claude-haiku-4-5"));
    assert_eq!(sub77[3], json!(220));
    assert_eq!(sub77[4], json!(80));
    assert_eq!(sub77[5], json!(100)); // 30 cache_creation + 70 cache_read

    let claude_wfs = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "SELECT workflow_id, kind, name FROM workflows WHERE session_id = ?1 ORDER BY workflow_id".into(),
            params: vec![json!(claude_canonical_id)],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert!(
        claude_wfs.rows.iter().any(|r| r[1] == json!("slash_command") && r[2] == json!("/review")),
        "missing slash_command workflow: {:?}",
        claude_wfs.rows
    );
    assert!(
        claude_wfs.rows.iter().any(|r| r[1] == json!("hook")),
        "missing hook workflow: {:?}",
        claude_wfs.rows
    );

    // 5. Analytics overview & recap report real token & model stats without decompressing event_blocks
    let ov = overview(&pool, &OverviewRequest::default()).unwrap();
    assert!(ov["tokens"]["inputTokens"].as_u64().unwrap() >= 1820);
    assert!(ov["tokens"]["reasoningTokens"].as_u64().unwrap() >= 120);
    assert!(!ov["models"].as_array().unwrap().is_empty());

    let rc = recap(&pool, &RecapRequest::default()).unwrap();
    assert!(rc["tokenBreakdown"]["inputTokens"].as_u64().unwrap() >= 1820);
    assert!(rc["tokenBreakdown"]["cachedTokens"].as_u64().unwrap() >= 450);
    assert!(!rc["tokenBreakdown"]["byModel"].as_array().unwrap().is_empty());

    // 6. Legacy v7 auto-upgrade: drop the 3 new tables from the active SQLite file,
    //    then reopen via Sidecar::open_or_rebuild and verify clean automatic L1 rebuild!
    let db_file = sidecar.path().to_path_buf();
    drop(pool);
    drop(sidecar);
    {
        let rw = Connection::open(&db_file).unwrap();
        rw.execute_batch(
            "DROP TABLE subagents;
             DROP TABLE workflows;
             DROP TABLE workflow_agents;",
        )
        .unwrap();
    }
    let upgraded = Sidecar::open_or_rebuild(&paths.sqlite, &store).unwrap();
    let upgraded_pool = ReadPool::from_sidecar(&upgraded).unwrap();
    let after_upgrade = execute_sandboxed_sql(
        &upgraded_pool,
        &SqlSandboxRequest {
            sql: "SELECT count(*) FROM subagents".into(),
            params: vec![],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert!(
        after_upgrade.rows[0][0].as_i64().unwrap() >= 2,
        "legacy v7 auto-upgrade must rebuild subagents from L1"
    );

    // 7. VisibilityControl retract deactivates subagents/workflows cleanly on live WAL path
    let retract = VisibilityControl {
        version: 1,
        action: VisibilityAction::Retract,
        provider: "antigravity".into(),
        // Replay the exact persisted source key, including native separators.
        source_path: agy_source.source_path.clone(),
        source_generation: agy_source.generation,
        reason: "test retract".into(),
    };
    let rec = Record::new(
        parse_sid_bytes(&agy_canonical_id),
        KIND_VISIBILITY,
        1_760_100_020_000,
        serde_json::to_vec(&retract).unwrap(),
    );
    let seqs = store.append_batch(&[rec.clone()]).unwrap();
    store.flush().unwrap();
    let mut live_sidecar = upgraded;
    live_sidecar
        .project_batch(&[usl_core::StoredRecord {
            seq: seqs[0],
            session_id: rec.session_id,
            kind: rec.kind,
            ts_ms: rec.ts_ms,
            body: rec.body,
        }])
        .unwrap();
    let live_pool = ReadPool::from_sidecar(&live_sidecar).unwrap();
    let after_retract = execute_sandboxed_sql(
        &live_pool,
        &SqlSandboxRequest {
            sql: "SELECT count(*) FROM subagents WHERE session_id = ?1".into(),
            params: vec![json!(agy_canonical_id)],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert_eq!(after_retract.rows[0][0], json!(0));

    drop(live_pool);
    drop(upgraded_pool);
    drop(live_sidecar);
    drop(store);
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn w4_daemon_http_harnesses_routes_and_auth_guard() {
    let root = temp_dir("http-routes");
    let paths = Paths::under(root.join("home"));
    let (reads, writes) = read_service::start(Writer::open(paths.clone()).unwrap()).unwrap();
    let d = daemon::serve(reads.clone(), writes.clone()).await.unwrap();

    // 1. Auth guard blocks missing bearer token and foreign Origin
    let (st_noauth, _) = http_raw(&d, "GET", "/v1/harnesses/targets", None, None, None, None);
    assert_eq!(st_noauth, 401);

    let (st_bad_origin, _) = http_raw(
        &d,
        "GET",
        "/v1/harnesses/targets",
        None,
        Some(&d.token),
        None,
        Some("https://evil.example"),
    );
    assert_eq!(st_bad_origin, 403);

    // 2. GET /v1/harnesses/targets returns 18 harnesses
    let (st_targets, targets_body) = http_raw(
        &d,
        "GET",
        "/v1/harnesses/targets",
        None,
        Some(&d.token),
        None,
        None,
    );
    assert_eq!(st_targets, 200, "targets response: {targets_body}");
    assert_eq!(targets_body["ok"], true);
    assert_eq!(targets_body["totalHarnesses"], 18);
    assert_eq!(targets_body["targets"].as_array().unwrap().len(), 18);

    // 3. Import a session via HTTP then call POST /v1/harnesses/writeback
    let (st_imp, imp_body) = http_raw(
        &d,
        "POST",
        "/v1/import/events",
        Some(&json!({
            "format": "canonical",
            "provider": "claude",
            "sessionId": "http-wb-1",
            "project": "/workspace/http-demo",
            "events": [
                {"type": "message.created", "timestampMs": 1_760_200_001_000u64, "payload": {"role": "user", "text": "测试 HTTP 写回接口"}},
                {"type": "message.created", "timestampMs": 1_760_200_002_000u64, "payload": {"role": "assistant", "text": "HTTP 写回接口工作正常"}}
            ]
        })),
        Some(&d.token),
        None,
        None,
    );
    assert_eq!(st_imp, 200, "import response: {imp_body}");
    let sid = imp_body["sessionIds"][0].as_str().unwrap().to_owned();

    let out_root = root.join("http-export");
    let (st_wb, wb_body) = http_raw(
        &d,
        "POST",
        "/v1/harnesses/writeback",
        Some(&json!({
            "sessionId": sid,
            "targetProvider": "codex",
            "targetRoot": out_root,
            "includeInactive": true,
            "overwrite": false,
            "dryRun": false
        })),
        Some(&d.token),
        None,
        None,
    );
    assert_eq!(st_wb, 200, "writeback response: {wb_body}");
    assert_eq!(wb_body["ok"], true);
    assert_eq!(wb_body["targetProvider"], "codex");
    assert!(Path::new(wb_body["primaryPath"].as_str().unwrap()).exists());

    // 4. Path traversal returns 400 over HTTP
    let (st_bad, _) = http_raw(
        &d,
        "POST",
        "/v1/harnesses/writeback",
        Some(&json!({
            "sessionId": sid,
            "targetProvider": "claude",
            "outPath": "/tmp/../escape.jsonl"
        })),
        Some(&d.token),
        None,
        None,
    );
    assert_eq!(st_bad, 400);

    let _ = http_raw(
        &d,
        "POST",
        "/daemon/stop",
        Some(&json!({})),
        Some(&d.token),
        None,
        None,
    );
    let _ = fs::remove_dir_all(&root);
}

// The Node gate supplies a private exchange directory with 18 independent TS
// exports. Cargo alone still checks the Rust fixtures and destination guards.
#[test]
fn w6b_cross_engine_exchange() {
    let exchange = std::env::var_os("SESDB_TEST_INTEROP_DIR").map(PathBuf::from);
    let root = temp_dir("w6b");
    let paths = Paths::under(root.join("owner"));
    fs::create_dir_all(&paths.home).unwrap();
    let mut store = Store::create(&paths.log, StoreOpts::default()).unwrap();
    let mut sidecar = Sidecar::open_or_rebuild(&paths.sqlite, &store).unwrap();
    let session_id = seed_rich_session(&mut store, &mut sidecar);
    let pool = ReadPool::from_sidecar(&sidecar).unwrap();
    let mut receipts = Vec::new();
    for kind in ProviderKind::ALL_HARNESSES {
        let output = exchange
            .as_ref()
            .unwrap_or(&root)
            .join("rust")
            .join(kind.name());
        let request = WritebackRequest {
            session_id: session_id.clone(),
            target_provider: kind.name().into(),
            out_path: None,
            target_root: Some(output.clone()),
            install_in_place: false,
            fork_session_id: Some(format!("fixed-{}", kind.name())),
            include_inactive: true,
            overwrite: false,
            dry_run: false,
        };
        let write = |req: &WritebackRequest| writeback_session(&pool, &paths.home, &root, req);
        let receipt = write(&request).unwrap_or_else(|e| panic!("{}: {e}", kind.name()));
        assert!(matches!(write(&request), Err(WritebackError::Conflict(_))));
        let provider = adapter(kind);
        let incoming = exchange
            .as_ref()
            .map(|p| p.join("ts").join(kind.name()))
            .unwrap_or(output);
        let units = provider.discover(&[incoming]).unwrap();
        let mut parsed = Vec::new();
        for unit in &units {
            let snapshot = provider.snapshot(unit).unwrap();
            let events = provider
                .parse(&snapshot, 0)
                .unwrap_or_else(|err| panic!("{} {}: {err}", kind.name(), unit.path));
            parsed.extend(events.into_iter().map(|ev| ev.event));
        }
        if exchange.is_none() {
            assert!(!parsed.is_empty(), "{} empty", kind.name());
        } else {
            receipts.push(json!({"receipt":receipt, "events":parsed}));
        }
    }
    if let Some(dir) = exchange {
        let data = json!({"targets":list_harness_targets(&root).targets, "results":receipts});
        fs::write(
            dir.join("receipts.json"),
            serde_json::to_vec(&data).unwrap(),
        )
        .unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let export = root.join("export");
        fs::create_dir_all(&export).unwrap();
        symlink(&root, export.join("alias")).unwrap();
        symlink(root.join("missing"), export.join("dangling")).unwrap();
        let mut req = WritebackRequest {
            session_id,
            target_provider: "pi".into(),
            target_root: Some(export.clone()),
            out_path: None,
            install_in_place: false,
            fork_session_id: Some("fixed".into()),
            include_inactive: true,
            overwrite: true,
            dry_run: false,
        };
        for target in ["pi", "dimagent"] {
            req.target_provider = target.into();
            for path in [
                export.join("alias/escape"),
                export.join("dangling"),
                export.join("../escape"),
                root.join("outside"),
            ] {
                req.out_path = Some(path);
                assert!(matches!(
                    writeback_session(&pool, &paths.home, &root, &req),
                    Err(WritebackError::BadRequest(_))
                ));
            }
        }
        assert!(!root.join("escape").exists());
    }
    drop(pool);
    drop(sidecar);
    drop(store);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn antigravity_paired_transcripts_do_not_double_index_sessions() {
    let root = temp_dir("paired");
    let logs = root.join("brain/demo/.system_generated/logs");
    fs::create_dir_all(&logs).unwrap();
    let compact = logs.join("transcript.jsonl");
    let full = logs.join("transcript_full.jsonl");
    let line = b"{\"conversationId\":\"demo\",\"stepId\":\"one\",\"text\":\"hello\"}\n";
    fs::write(&full, line).unwrap();
    let discover = || {
        adapter(ProviderKind::Antigravity)
            .discover(std::slice::from_ref(&root))
            .unwrap()
            .into_iter()
            .map(|unit| PathBuf::from(unit.path))
            .collect::<Vec<_>>()
    };
    assert_eq!(discover(), [full.clone()]);
    fs::write(&compact, []).unwrap();
    assert_eq!(discover(), [full.clone()]);
    fs::write(&compact, line).unwrap();
    assert_eq!(discover(), [compact.clone()]);
    let shard = logs.join("transcript.2.jsonl");
    fs::write(&shard, line).unwrap();
    assert_eq!(discover(), [shard, compact]);
    assert_eq!(fs::read(full).unwrap(), line);
    fs::remove_dir_all(root).unwrap();
}
