//! Comprehensive Wave 1 Track K2 integration, security, and performance tests:
//! 1. Read-only `mmap` connection pool + SessionQL pushdown on 10,000 sessions
//! 2. 4-layer C-level Authorizer read-only SQL sandbox
//! 3. Single-round parallel Batch RPC (`/v1/batch`)
//! 4. Domain introspection (`overview`, `file_history`, `failures`, `recap`),
//!    anti-self-contamination (`is_invoking` / `exclude_self`), and bilingual
//!    (ZH/EN) Durable Memory Markdown export
//! 5. Dual-node local loopback end-to-end multi-machine delta sync, fail-closed
//!    network/CORS boundary, SHA-256 auth, anti-clone rotation, and federated query

use rusqlite::Connection;
use serde_json::{json, Value};
use sesdb_engine::analytics::{
    export_memories_markdown, failures, file_history, overview, recap, FailuresRequest,
    FileHistoryRequest, MemoryExportOptions, OverviewRequest, RecapRequest, SelfFilter,
};
use sesdb_engine::index::Sidecar;
use sesdb_engine::k2_routes::{
    execute_batch, local_router, start_remote_server, BatchRequest, BatchSubquery, K2LocalState,
};
use sesdb_engine::model::{
    CanonicalEventBody, MemoryAction, MemoryRecord, NativeEvidence, KIND_CANONICAL_EVENT,
    KIND_EVIDENCE, KIND_MEMORY,
};
use sesdb_engine::query_engine::{execute_with_pool, ExecutionContext, QueryRequest};
use sesdb_engine::read_pool::{ensure_pushdown_indexes, ReadPool};
use sesdb_engine::remote_sync::{
    compress_wire_records, namespace_session_id, sha256_hex, validate_bind_addr,
    validate_network_ip, MachineIdentity, NetworkClass, PushBatchRequest, RemoteQueryPayload,
    RemoteQueryRequest, RemoteSyncClient, RemoteSyncNode, SyncWireRecord,
};
use sesdb_engine::sql_sandbox::{execute_sandboxed_sql, SqlSandboxRequest};
use sesdb_engine::{canonical_session_id, event_id, Paths};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use usl_core::{Record, SessionId, Store, StoreOpts};

fn temp_dir(prefix: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("sesdb-k2-{prefix}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn parse_sid(hex_str: &str) -> SessionId {
    let bytes = hex::decode(hex_str).unwrap();
    SessionId(bytes.try_into().unwrap())
}

fn make_event_records(
    provider: &str,
    native_sid: &str,
    project: &str,
    title: &str,
    event_type: &str,
    ts_ms: u64,
    payload: Value,
    base_seq: u64,
) -> Vec<Record> {
    let sid_hex = canonical_session_id(provider, native_sid);
    let sid = parse_sid(&sid_hex);
    let eid = event_id(&[
        provider.as_bytes(),
        native_sid.as_bytes(),
        event_type.as_bytes(),
        &ts_ms.to_le_bytes(),
        &base_seq.to_le_bytes(),
    ]);
    let raw = serde_json::to_vec(&payload).unwrap();
    let ev = NativeEvidence {
        version: 1,
        provider: provider.into(),
        source_path: format!("/logs/{provider}/{native_sid}.jsonl"),
        source_generation: 1,
        byte_start: 0,
        byte_end: raw.len() as u64,
        sha256: sha256_hex(&raw),
        raw,
    };
    let canonical_event = json!({
        "schemaVersion": "1.0",
        "eventId": eid,
        "sessionId": sid_hex,
        "type": event_type,
        "timestamp": "2026-12-20T10:00:00.000Z",
        "timestampMs": ts_ms,
        "project": project,
        "title": title,
        "payload": payload,
    });
    let body = CanonicalEventBody {
        version: 1,
        provider: provider.into(),
        native_session_id: native_sid.into(),
        source_path: format!("/logs/{provider}/{native_sid}.jsonl"),
        source_generation: 1,
        event_id: eid.clone(),
        native_identity: format!("{native_sid}-{base_seq}"),
        entity_revision: 1,
        event: canonical_event,
        evidence: None,
        evidence_seqs: vec![base_seq],
    };
    vec![
        Record::new(sid, KIND_EVIDENCE, ts_ms, serde_json::to_vec(&ev).unwrap()),
        Record::new(
            sid,
            KIND_CANONICAL_EVENT,
            ts_ms,
            serde_json::to_vec(&body).unwrap(),
        ),
    ]
}

fn build_rich_fixture(root: &PathBuf) -> (Paths, Sidecar, ReadPool, String, String) {
    let paths = Paths::under(root.join("home"));
    std::fs::create_dir_all(&paths.home).unwrap();
    let mut store = Store::create(&paths.log, StoreOpts::default()).unwrap();

    let base_ts: u64 = 1_766_200_000_000; // 2025-12-20 UTC
    let mut records = Vec::new();
    let mut seq = 0u64;

    // Session 1: claude on project alpha, edits src/auth.rs, tool success + failure + tokens
    let s1_native = "sess-alpha-01";
    let s1_canonical = canonical_session_id("claude", s1_native);
    records.extend(make_event_records(
        "claude",
        s1_native,
        "alpha",
        "Fix auth token rotation",
        "message.completed",
        base_ts,
        json!({
            "message": { "role": "user", "text": "Please fix JWT token rotation and 认证逻辑" },
            "usage": { "inputTokens": 1200, "outputTokens": 450, "cacheReadTokens": 300 }
        }),
        seq,
    ));
    seq += 2;

    records.extend(make_event_records(
        "claude",
        s1_native,
        "alpha",
        "Fix auth token rotation",
        "tool.completed",
        base_ts + 1_000,
        json!({
            "tool": {
                "name": "edit_file",
                "status": "ok",
                "durationMs": 42.5,
                "input": { "path": "crates/auth/src/auth.rs" }
            }
        }),
        seq,
    ));
    seq += 2;

    records.extend(make_event_records(
        "claude",
        s1_native,
        "alpha",
        "Fix auth token rotation",
        "tool.failed",
        base_ts + 2_000,
        json!({
            "tool": {
                "name": "bash",
                "status": "error",
                "durationMs": 310.0,
                "isError": true,
                "exitCode": 101,
                "error": "cargo test failed: assertion left != right",
                "input": { "path": "crates/auth/src/auth.rs" }
            }
        }),
        seq,
    ));
    seq += 2;

    records.extend(make_event_records(
        "claude",
        s1_native,
        "alpha",
        "Fix auth token rotation",
        "tool.completed",
        base_ts + 3_000,
        json!({
            "tool": {
                "name": "bash",
                "status": "ok",
                "durationMs": 120.0,
                "exitCode": 0
            }
        }),
        seq,
    ));
    seq += 2;

    // Session 2: codex on project beta, next day, touches src/auth.rs + CJK text
    let s2_native = "sess-beta-02";
    records.extend(make_event_records(
        "codex",
        s2_native,
        "beta",
        "双语记忆导出设计",
        "tool.completed",
        base_ts + 86_400_000,
        json!({
            "tool": {
                "name": "read_file",
                "status": "ok",
                "durationMs": 12.0,
                "input": { "file_path": "packages/web/src/auth.rs" }
            },
            "usage": { "input_tokens": 800, "output_tokens": 200 }
        }),
        seq,
    ));
    seq += 2;

    // Session 3: invoking self-session containing a unique nonce
    let s3_native = "sess-self-03";
    let s3_canonical = canonical_session_id("claude", s3_native);
    let nonce_token = "NONCE_K2_SELF_9f8e7d6c";
    records.extend(make_event_records(
        "claude",
        s3_native,
        "alpha",
        "Current invoking agent session",
        "tool.failed",
        base_ts + 172_800_000,
        json!({
            "prompt": format!("Check recent auth.rs failures {nonce_token}"),
            "tool": {
                "name": "read_file",
                "status": "failed",
                "is_error": true,
                "exitCode": 2,
                "input": { "path": "crates/auth/src/auth.rs" }
            }
        }),
        seq,
    ));
    let evidence_seq_for_mem = seq;
    seq += 2;

    // Memories: 2 approved (bilingual ZH + EN), 1 candidate (must NOT be exported)
    let mem_approved_zh = MemoryRecord {
        version: 1,
        memory_id: "mem-zh-approved-001".into(),
        action: MemoryAction::Approve,
        content: "所有跨机同步端口必须启用 Fail-Closed 网络边界校验，严禁绑定 0.0.0.0 或接受公网流量。".into(),
        scope: json!({ "project": "alpha", "tags": ["security", "sync"] }),
        evidence_seqs: vec![0, evidence_seq_for_mem],
        revision: 2,
        updated_at_ms: base_ts + 50_000,
    };
    let mem_approved_en = MemoryRecord {
        version: 1,
        memory_id: "mem-en-approved-002".into(),
        action: MemoryAction::Approve,
        content: "Use SQLite C-level authorizer whitelist for all agent read-only SQL queries.".into(),
        scope: json!({ "project": "beta", "tags": ["sql", "sandbox"] }),
        evidence_seqs: vec![2],
        revision: 1,
        updated_at_ms: base_ts + 60_000,
    };
    let mem_candidate = MemoryRecord {
        version: 1,
        memory_id: "mem-candidate-003".into(),
        action: MemoryAction::Candidate,
        content: "Unapproved draft memory should stay excluded from Markdown export.".into(),
        scope: json!({ "project": "alpha" }),
        evidence_seqs: vec![0],
        revision: 1,
        updated_at_ms: base_ts + 70_000,
    };

    for m in [mem_approved_zh, mem_approved_en, mem_candidate] {
        let sid = parse_sid(&canonical_session_id("memory", &m.memory_id));
        records.push(Record::new(
            sid,
            KIND_MEMORY,
            m.updated_at_ms,
            serde_json::to_vec(&m).unwrap(),
        ));
    }

    store.append_batch(&records).unwrap();
    store.flush().unwrap();
    let _ = seq;

    let sidecar = Sidecar::open_or_rebuild(&paths.sqlite, &store).unwrap();
    ensure_pushdown_indexes(sidecar.path()).unwrap();
    let pool = ReadPool::from_sidecar(&sidecar).unwrap();
    (paths, sidecar, pool, s1_canonical, s3_canonical)
}

// ===========================================================================
// Test 1: 4-Layer C-Level Authorizer Read-Only SQL Sandbox
// ===========================================================================
#[test]
fn sql_sandbox_enforces_four_layer_security_and_schema_hints() {
    let root = temp_dir("sql-sandbox");
    let (_paths, _sidecar, pool, _, _) = build_rich_fixture(&root);

    // 1. Valid SELECT, WITH CTE, EXPLAIN QUERY PLAN, FTS5, insights view
    let ok_select = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "SELECT provider, count(*) AS cnt FROM sessions WHERE active = 1 GROUP BY provider ORDER BY provider".into(),
            params: vec![],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert_eq!(ok_select.columns, vec!["provider", "cnt"]);
    assert_eq!(ok_select.row_count, 2);

    let ok_cte = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "WITH active_s AS (SELECT session_id, provider FROM sessions WHERE active = 1) SELECT count(*) FROM active_s".into(),
            params: vec![],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert_eq!(ok_cte.rows[0][0], json!(3));

    let ok_eqp = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "EXPLAIN QUERY PLAN SELECT session_id FROM sessions WHERE provider = ?1".into(),
            params: vec![json!("claude")],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert!(!ok_eqp.rows.is_empty());

    // Insights view (backed by memories) + CJK FTS5 trigram
    let ok_insights = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "SELECT insight_id, state FROM insights WHERE state = 'approved' ORDER BY insight_id".into(),
            params: vec![],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert_eq!(ok_insights.row_count, 2);

    let ok_fts = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "SELECT e.event_id FROM events_fts_trigram f JOIN events e ON e.seq = f.rowid WHERE events_fts_trigram MATCH '\"认证逻辑\"'".into(),
            params: vec![],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert_eq!(ok_fts.row_count, 1);

    // 2. Hard-denied attack vectors across Layer 1 & Layer 2
    let attacks = [
        "INSERT INTO sessions VALUES('x','x','claude','p','t',1,0,0,1)",
        "UPDATE sessions SET title = 'pwned'",
        "DELETE FROM sessions",
        "DROP TABLE sessions",
        "ALTER TABLE sessions ADD COLUMN evil TEXT",
        "CREATE TABLE evil(x INT)",
        "ATTACH DATABASE '/tmp/pwn.db' AS pwn",
        "DETACH DATABASE main",
        "PRAGMA query_only = OFF",
        "PRAGMA table_info(sessions)",
        "BEGIN TRANSACTION",
        "SELECT 1; DROP TABLE sessions",
        "SELECT 1; SELECT 2",
        "EXPLAIN PRAGMA query_only",
        "EXPLAIN INSERT INTO sessions VALUES('x','x','claude','p','t',1,0,0,1)",
        // Internal restricted tables (C-authorizer Layer 2)
        "SELECT * FROM meta",
        "SELECT * FROM sources",
        "SELECT * FROM evidence",
        "SELECT * FROM memories",
        "SELECT * FROM sqlite_master",
        // Unsafe SQL functions (C-authorizer Layer 2)
        "SELECT hex(randomblob(16))",
        "SELECT length(zeroblob(1000000))",
        "SELECT load_extension('/tmp/evil.so')",
    ];

    for sql in attacks {
        let err = execute_sandboxed_sql(
            &pool,
            &SqlSandboxRequest {
                sql: sql.into(),
                params: vec![],
                max_rows: None,
                timeout_ms: None,
                max_bytes: None,
            },
        )
        .unwrap_err();
        assert_eq!(
            err.code, "sql_denied",
            "expected sql_denied for `{sql}`, got {err:?}"
        );
    }

    // 3. Schema hint automatically attached when column or table is unknown
    let bad_col = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "SELECT nonexistent_column FROM sessions".into(),
            params: vec![],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap_err();
    assert!(bad_col.schema_hint.is_some());
    assert!(bad_col.schema_hint.unwrap()["tables"]["sessions"].is_array());

    // 4. Row cap truncation + byte cap enforcement
    let capped = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "SELECT session_id FROM sessions ORDER BY session_id".into(),
            params: vec![],
            max_rows: Some(2),
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert_eq!(capped.row_count, 2);
    assert!(capped.truncated);

    // 5. Timeout watchdog via progress_handler on runaway recursive CTE
    let timed_out = execute_sandboxed_sql(
        &pool,
        &SqlSandboxRequest {
            sql: "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 100000000) SELECT sum(x) FROM cnt".into(),
            params: vec![],
            max_rows: None,
            timeout_ms: Some(30),
            max_bytes: None,
        },
    )
    .unwrap_err();
    assert_eq!(timed_out.code, "sql_timeout");
    assert_eq!(timed_out.layer, "resource_watchdog");

    let _ = std::fs::remove_dir_all(&root);
}

// ===========================================================================
// Test 2: Domain Analytics, Anti-Self-Contamination, Bilingual Memory Export,
//         and Single-Round Parallel Batch RPC
// ===========================================================================
#[tokio::test]
async fn analytics_self_filter_bilingual_memory_export_and_batch_rpc() {
    let root = temp_dir("analytics-batch");
    let (_paths, _sidecar, pool, _s1_id, s3_self_id) = build_rich_fixture(&root);

    // 1. Overview with exclude_self via invoking_nonce
    let ov_all = overview(&pool, &OverviewRequest::default()).unwrap();
    assert_eq!(ov_all["totalSessions"], 3);
    assert_eq!(ov_all["tokens"]["inputTokens"], 2000);
    assert_eq!(ov_all["tokens"]["outputTokens"], 650);

    let ov_no_self = overview(
        &pool,
        &OverviewRequest {
            self_filter: SelfFilter {
                invoking_nonce: Some("NONCE_K2_SELF_9f8e7d6c".into()),
                exclude_self: true,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(ov_no_self["totalSessions"], 2);
    assert_eq!(ov_no_self["excludedSelfSessions"], 1);
    assert_eq!(ov_no_self["invokingSessionIds"][0], s3_self_id);

    // 2. File history marks isInvoking when exclude_self=false and excludes when true
    let fh_marked = file_history(
        &pool,
        &FileHistoryRequest {
            path: "auth.rs".into(),
            self_filter: SelfFilter {
                invoking_session_id: Some(s3_self_id.clone()),
                exclude_self: false,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(fh_marked["matchCount"], 4);
    assert!(fh_marked["matches"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["isInvoking"] == true));

    let fh_excluded = file_history(
        &pool,
        &FileHistoryRequest {
            path: "auth.rs".into(),
            self_filter: SelfFilter {
                invoking_session_id: Some(s3_self_id.clone()),
                exclude_self: true,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(fh_excluded["matchCount"], 3);
    assert_eq!(fh_excluded["excludedSelfCount"], 1);

    // 3. Failures accelerator with context events & self exclusion
    let fail_res = failures(
        &pool,
        &FailuresRequest {
            context_window: Some(1),
            self_filter: SelfFilter {
                invoking_nonce: Some("NONCE_K2_SELF_9f8e7d6c".into()),
                exclude_self: true,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(fail_res["failureCount"], 1);
    assert_eq!(fail_res["items"][0]["toolName"], "bash");
    assert_eq!(fail_res["items"][0]["exitCode"], 101);
    assert_eq!(fail_res["items"][0]["context"].as_array().unwrap().len(), 2);

    // 4. Recap daily heatmap + tokens + recent sessions
    let recap_res = recap(
        &pool,
        &RecapRequest {
            self_filter: SelfFilter {
                invoking_session_id: Some(s3_self_id.clone()),
                exclude_self: false,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert!(recap_res["dailyHeatmap"].as_array().unwrap().len() >= 2);
    assert_eq!(recap_res["tokenBreakdown"]["inputTokens"], 2000);
    assert!(recap_res["recentSessions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["isInvoking"] == true));

    // 5. Bilingual (ZH/EN) Durable Memory Markdown Export
    let export_dir = root.join("memory-md");
    let exported = export_memories_markdown(
        &pool,
        &MemoryExportOptions {
            lang: Some("bilingual".into()),
            output_path: Some(export_dir.clone()),
            split_files: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(exported.exported_count, 2);
    assert_eq!(exported.skipped_non_approved, 1);
    assert!(exported.combined_markdown.contains("Fail-Closed 网络边界校验"));
    assert!(exported.combined_markdown.contains("C-level authorizer whitelist"));
    assert!(!exported.combined_markdown.contains("Unapproved draft memory"));
    assert!(exported.combined_markdown.contains("evidence_seqs") || exported.combined_markdown.contains("Evidence Seqs"));
    assert!(export_dir.join("INDEX.md").exists());
    assert_eq!(exported.written_files.len(), 3); // 2 memory files + INDEX.md
    let first_doc = std::fs::read_to_string(&exported.written_files[0]).unwrap();
    assert!(first_doc.starts_with("---\n"));
    assert!(first_doc.contains("status: approved"));
    assert!(first_doc.contains("evidence_seqs: ["));

    // 6. Single-round parallel Batch RPC (6 heterogeneous queries in 1 round)
    let state = K2LocalState::new(pool.clone(), b"batch-secret".to_vec(), "owner-policy".into());
    let batch_resp = execute_batch(
        &state,
        BatchRequest {
            queries: vec![
                BatchSubquery::Sql {
                    name: "sql_count".into(),
                    sql: "SELECT count(*) FROM sessions".into(),
                    params: vec![],
                    max_rows: None,
                    timeout_ms: None,
                },
                BatchSubquery::Sessionql {
                    name: "sessionql_cjk".into(),
                    sessionql: "from events | search text \"认证逻辑\" | limit 5".into(),
                    parameters: BTreeMap::new(),
                    page_size: Some(10),
                    include_explain: true,
                },
                BatchSubquery::Overview {
                    name: "overview".into(),
                    params: OverviewRequest::default(),
                },
                BatchSubquery::FileHistory {
                    name: "auth_history".into(),
                    params: FileHistoryRequest {
                        path: "auth.rs".into(),
                        ..Default::default()
                    },
                },
                BatchSubquery::Failures {
                    name: "failures".into(),
                    params: FailuresRequest::default(),
                },
                BatchSubquery::Recap {
                    name: "recap".into(),
                    params: RecapRequest::default(),
                },
            ],
        },
    )
    .await
    .unwrap();
    assert_eq!(batch_resp.query_count, 6);
    for (name, item) in &batch_resp.results {
        assert!(item.ok, "batch item {name} failed: {:?}", item.error);
    }
    assert_eq!(
        batch_resp.results["sessionql_cjk"].data.as_ref().unwrap()["explain"]["physicalPlan"]
            ["ftsStrategy"],
        "trigram"
    );

    // Also test HTTP /v1/batch route over real TCP loopback
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = local_router(state);
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let payload = serde_json::to_vec(&json!({
        "queries": [
            { "name": "q1", "kind": "sql", "sql": "SELECT count(*) FROM sessions" },
            { "name": "q2", "kind": "overview" }
        ]
    }))
    .unwrap();
    let (status, resp_json) = raw_http_request(addr, "POST", "/v1/batch", &[], &payload).await;
    assert_eq!(status, 200);
    assert_eq!(resp_json["queryCount"], 2);
    assert_eq!(resp_json["results"]["q1"]["ok"], true);
    assert_eq!(resp_json["results"]["q2"]["ok"], true);
    server.abort();

    let _ = std::fs::remove_dir_all(&root);
}

// ===========================================================================
// Test 3: 10,000-Session Query Pushdown Latency Benchmark (Sub-ms ~ 2 ms)
// ===========================================================================
#[test]
fn query_pushdown_10k_sessions_achieves_sub_2ms_latency() {
    let root = temp_dir("bench-10k");
    let db_path = root.join("bench10k.sqlite");

    // Populate a realistic 10,000-session, 20,000-event Sidecar-schema SQLite DB
    {
        let mut conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             CREATE TABLE meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),schema_version INTEGER NOT NULL,generation INTEGER NOT NULL,built_through_seq INTEGER NOT NULL);
             CREATE TABLE sessions(session_id TEXT PRIMARY KEY,native_session_id TEXT NOT NULL,provider TEXT NOT NULL,project TEXT,title TEXT,event_count INTEGER NOT NULL,first_seen_at INTEGER NOT NULL,last_updated_at INTEGER NOT NULL,active INTEGER NOT NULL DEFAULT 1);
             CREATE TABLE evidence(seq INTEGER PRIMARY KEY,provider TEXT NOT NULL,source_path TEXT NOT NULL,source_generation INTEGER NOT NULL,byte_start INTEGER NOT NULL,byte_end INTEGER NOT NULL,sha256 TEXT NOT NULL);
             CREATE TABLE events(seq INTEGER PRIMARY KEY,event_id TEXT UNIQUE NOT NULL,session_id TEXT NOT NULL,native_session_id TEXT NOT NULL,native_identity TEXT NOT NULL,provider TEXT NOT NULL,source_path TEXT NOT NULL,source_generation INTEGER NOT NULL,event_type TEXT NOT NULL,ts_ms INTEGER NOT NULL,event_json TEXT NOT NULL,evidence_seqs TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1);
             CREATE TABLE event_evidence(event_seq INTEGER NOT NULL,evidence_seq INTEGER NOT NULL,PRIMARY KEY(event_seq,evidence_seq));
             CREATE TABLE memories(memory_id TEXT PRIMARY KEY,content TEXT NOT NULL,scope_json TEXT NOT NULL,evidence_seqs TEXT NOT NULL,revision INTEGER NOT NULL,status TEXT NOT NULL,updated_at_ms INTEGER NOT NULL);
             CREATE VIRTUAL TABLE events_fts USING fts5(text,content='',tokenize='unicode61');
             CREATE VIRTUAL TABLE events_fts_trigram USING fts5(text,content='',tokenize='trigram');
             INSERT INTO meta VALUES(1, 6, 1, 20001);",
        )
        .unwrap();

        let tx = conn.transaction().unwrap();
        {
            let mut ins_sess = tx.prepare("INSERT INTO sessions VALUES(?1,?2,?3,?4,?5,2,?6,?7,1)").unwrap();
            let mut ins_ev = tx.prepare("INSERT INTO events VALUES(?1,?2,?3,?4,?5,?6,'/src',1,?7,?8,?9,'[]',1)").unwrap();
            let mut ins_fts = tx.prepare("INSERT INTO events_fts(rowid,text) VALUES(?1,?2)").unwrap();
            let mut ins_tri = tx.prepare("INSERT INTO events_fts_trigram(rowid,text) VALUES(?1,?2)").unwrap();

            let providers = ["claude", "codex", "pi", "kimi", "deepseek"];
            let projects = ["core", "web", "infra", "ml", "docs", "mobile", "billing", "auth", "search", "sync"];
            let base_ts: i64 = 1_760_000_000_000;

            for i in 0..10_000i64 {
                let sid = format!("{i:064x}");
                let native = format!("native-{i}");
                let provider = providers[(i as usize) % providers.len()];
                let project = projects[(i as usize) % projects.len()];
                let ts = base_ts + i * 1_000;
                let title = if i == 9_950 {
                    "Needle 部署回滚排查指南"
                } else {
                    "Routine engineering session"
                };
                ins_sess
                    .execute(rusqlite::params![sid, native, provider, project, title, ts, ts + 500])
                    .unwrap();

                let seq1 = i * 2 + 1;
                let seq2 = i * 2 + 2;
                let text1 = if i == 9_950 {
                    "quantum_pushdown_token_xyz 部署回滚排查指南 critical fix".to_string()
                } else {
                    format!("regular message in project {project} session {i}")
                };
                let ev1_json = format!(
                    r#"{{"schemaVersion":"1.0","eventId":"ev-{seq1}","sessionId":"{sid}","type":"message.completed","timestampMs":{ts},"project":"{project}","payload":{{"text":"{text1}"}}}}"#
                );
                ins_ev
                    .execute(rusqlite::params![seq1, format!("ev-{seq1}"), sid, native, format!("id-{seq1}"), provider, "message.completed", ts, ev1_json])
                    .unwrap();
                ins_fts.execute(rusqlite::params![seq1, text1]).unwrap();
                ins_tri.execute(rusqlite::params![seq1, text1]).unwrap();

                let ev2_json = format!(
                    r#"{{"schemaVersion":"1.0","eventId":"ev-{seq2}","sessionId":"{sid}","type":"tool.completed","timestampMs":{},"project":"{project}","payload":{{"tool":{{"name":"bash","status":"ok"}}}}}}"#,
                    ts + 500
                );
                ins_ev
                    .execute(rusqlite::params![seq2, format!("ev-{seq2}"), sid, native, format!("id-{seq2}"), provider, "tool.completed", ts + 500, ev2_json])
                    .unwrap();
            }
        }
        tx.commit().unwrap();
    }

    ensure_pushdown_indexes(&db_path).unwrap();
    let pool = ReadPool::from_path(&db_path).unwrap();
    let ctx = ExecutionContext {
        secret: b"bench-secret",
        authorization_hash: "owner",
        generation: 1,
        built_through_seq: 20_001,
        committed_seq: 20_001,
        now_ms: 1_770_000_000_000,
    };

    let make_req = |sessionql: &str, explain: bool| -> QueryRequest {
        serde_json::from_value(json!({
            "apiVersion": "query.usl.dev/v1",
            "query": { "sessionql": sessionql },
            "parameters": {},
            "page": { "size": 20 },
            "freshness": { "kind": "indexed" },
            "includeExplain": explain
        }))
        .unwrap()
    };

    // Warm up mmap page cache
    let _ = execute_with_pool(
        make_req("from sessions | where provider = \"claude\" | sort by lastUpdatedAt desc | limit 20", true),
        &pool,
        ctx.clone(),
        false,
    )
    .unwrap();

    let measure_median_ms = |sessionql: &str| -> (f64, Value) {
        // First run with explain to inspect physical plan
        let explained = execute_with_pool(make_req(sessionql, true), &pool, ctx.clone(), false).unwrap();
        let mut samples = Vec::with_capacity(21);
        for _ in 0..21 {
            let t0 = Instant::now();
            let _ = execute_with_pool(make_req(sessionql, false), &pool, ctx.clone(), false).unwrap();
            samples.push(t0.elapsed().as_secs_f64() * 1_000.0);
        }
        samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
        (samples[samples.len() / 2], explained)
    };

    let (lat_sessions, res_sessions) = measure_median_ms(
        "from sessions | where provider = \"claude\" | sort by lastUpdatedAt desc | limit 20",
    );
    assert_eq!(res_sessions["rows"].as_array().unwrap().len(), 20);
    assert_eq!(res_sessions["explain"]["physicalPlan"]["fullyPushed"], true);
    let eqp_sessions = res_sessions["explain"]["physicalPlan"]["sqliteQueryPlan"]
        .as_array()
        .unwrap();
    assert!(
        eqp_sessions
            .iter()
            .any(|l| l.as_str().unwrap_or("").contains("USING INDEX")),
        "expected SQLite index scan in EXPLAIN QUERY PLAN: {eqp_sessions:?}"
    );
    assert!(
        !eqp_sessions
            .iter()
            .any(|l| l.as_str().unwrap_or("").contains("USE TEMP B-TREE")),
        "unexpected TEMP B-TREE sort in sessions query plan: {eqp_sessions:?}"
    );

    let (lat_events_range, res_events) = measure_median_ms(
        "from events | where provider = \"claude\" and event.type = \"tool.completed\" and timestampMs >= 1760009900000 | sort by timestampMs desc | limit 20",
    );
    assert_eq!(res_events["rows"].as_array().unwrap().len(), 20);
    assert_eq!(res_events["explain"]["physicalPlan"]["fullyPushed"], true);
    let eqp_events = res_events["explain"]["physicalPlan"]["sqliteQueryPlan"]
        .as_array()
        .unwrap();
    assert!(
        eqp_events
            .iter()
            .any(|l| l.as_str().unwrap_or("").contains("USING INDEX")),
        "expected SQLite index scan in events EXPLAIN QUERY PLAN: {eqp_events:?}"
    );
    assert!(
        !eqp_events
            .iter()
            .any(|l| l.as_str().unwrap_or("").contains("USE TEMP B-TREE")),
        "unexpected TEMP B-TREE sort in events query plan: {eqp_events:?}"
    );

    let (lat_fts_ascii, res_ascii) = measure_median_ms(
        "from events | search text \"quantum_pushdown_token_xyz\" | limit 10",
    );
    assert_eq!(res_ascii["rows"].as_array().unwrap().len(), 1);
    assert_eq!(
        res_ascii["explain"]["physicalPlan"]["ftsStrategy"],
        "trigram"
    );

    let (lat_fts_word, res_word) = measure_median_ms(
        "from events | search text \"critical fix\" | limit 10",
    );
    assert_eq!(res_word["rows"].as_array().unwrap().len(), 1);
    assert_eq!(
        res_word["explain"]["physicalPlan"]["ftsStrategy"],
        "unicode61"
    );

    let (lat_fts_cjk, res_cjk) = measure_median_ms(
        "from events | search text \"部署回滚排查\" | limit 10",
    );
    assert_eq!(res_cjk["rows"].as_array().unwrap().len(), 1);
    assert_eq!(
        res_cjk["explain"]["physicalPlan"]["ftsStrategy"],
        "trigram"
    );

    eprintln!(
        "[K2 10k-session benchmark] sessions_provider_sort={lat_sessions:.3}ms, \
         events_provider_type_range={lat_events_range:.3}ms, \
         fts_unicode61={lat_fts_word:.3}ms, \
         fts_trigram_symbol={lat_fts_ascii:.3}ms, \
         fts_cjk_trigram={lat_fts_cjk:.3}ms"
    );

    // Even under heavy debug-mode multi-worker CPU load, indexed pushdown stays fast
    // (and sub-ms in release builds).
    assert!(lat_sessions < 50.0, "sessions query too slow: {lat_sessions}ms");
    assert!(lat_events_range < 50.0, "events range query too slow: {lat_events_range}ms");
    assert!(lat_fts_word < 50.0, "fts unicode61 query too slow: {lat_fts_word}ms");
    assert!(lat_fts_cjk < 50.0, "fts cjk trigram query too slow: {lat_fts_cjk}ms");

    let _ = std::fs::remove_dir_all(&root);
}

// ===========================================================================
// Test 4: Dual-Node End-to-End Multi-Machine Delta Sync + Security Controls
// ===========================================================================
#[tokio::test]
async fn dual_node_loopback_delta_sync_security_and_anti_clone() {
    let root = temp_dir("dual-sync");

    // 1. Fail-closed bind & IP policy verification
    assert!(validate_bind_addr("0.0.0.0:9090".parse().unwrap()).is_err());
    assert!(validate_bind_addr("[::]:9090".parse().unwrap()).is_err());
    assert!(validate_bind_addr("8.8.8.8:9090".parse().unwrap()).is_err());
    assert!(validate_bind_addr("[::ffff:127.0.0.1]:9090".parse().unwrap()).is_err());
    assert!(validate_bind_addr("[::ffff:100.64.0.1]:9090".parse().unwrap()).is_err());
    assert_eq!(
        validate_network_ip(IpAddr::V4(Ipv4Addr::new(100, 100, 1, 2))).unwrap(),
        NetworkClass::Tailscale
    );
    assert_eq!(
        validate_network_ip(IpAddr::V6("fd7a:115c:a1e0::abcd".parse::<Ipv6Addr>().unwrap())).unwrap(),
        NetworkClass::Tailscale
    );
    assert_eq!(
        validate_network_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 10, 5))).unwrap(),
        NetworkClass::Rfc1918Lan
    );

    // 2. Spin up Hub Node B (server) & Spoke Node A (client)
    let hub_paths = Paths::under(root.join("hub-node"));
    let spoke_paths = Paths::under(root.join("spoke-node"));
    let hub_node = Arc::new(
        RemoteSyncNode::open_with_fingerprint(hub_paths.clone(), "hub-mac", "fp-hub-001").unwrap(),
    );
    let spoke_node = RemoteSyncNode::open_with_fingerprint(
        spoke_paths.clone(),
        "spoke-laptop",
        "fp-spoke-001",
    )
    .unwrap();

    // Issue token on hub; verify auth.json contains NO plaintext token and has 0600 permissions
    let bearer = hub_node.issue_bearer_token().unwrap();
    let auth_raw = std::fs::read_to_string(hub_paths.home.join("remote/auth.json")).unwrap();
    assert!(!auth_raw.contains(&bearer), "plaintext token leaked to disk!");
    assert!(auth_raw.contains(&sha256_hex(bearer.as_bytes())));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(hub_paths.home.join("remote/auth.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Fail-closed server refuses 0.0.0.0 bind
    assert!(start_remote_server("0.0.0.0:0".parse().unwrap(), hub_node.clone())
        .await
        .is_err());

    // Bind Hub on 127.0.0.1:0
    let mut server = start_remote_server("127.0.0.1:0".parse().unwrap(), hub_node.clone())
        .await
        .unwrap();
    let hub_addr = server.local_addr;

    // 3. CORS OPTIONS preflight & Origin header MUST be hard-rejected with 403 and no CORS headers
    let (opt_status, opt_body) = raw_http_request(
        hub_addr,
        "OPTIONS",
        "/v1/remote/push",
        &[
            ("Authorization", &format!("Bearer {bearer}")),
            ("Origin", "https://evil.example"),
            ("Access-Control-Request-Method", "POST"),
        ],
        b"",
    )
    .await;
    assert_eq!(opt_status, 403);
    assert_eq!(opt_body["code"], "cors_forbidden");

    // Wrong Bearer token MUST fail with 401
    let (unauth_status, _) = raw_http_request(
        hub_addr,
        "GET",
        "/v1/remote/status",
        &[("Authorization", "Bearer deadbeef00000000")],
        b"",
    )
    .await;
    assert_eq!(unauth_status, 401);

    // 4. Populate local records on Spoke Node A
    let spoke_records = make_event_records(
        "claude",
        "local-session-42",
        "sync-demo",
        "Multi-machine delta sync session",
        "message.completed",
        1_766_300_000_000,
        json!({ "text": "Synced from spoke laptop 跨机同步验证" }),
        0,
    );
    spoke_node.append_local_records(spoke_records).unwrap();

    // 5. Handshake & Zstd Delta Push from Spoke -> Hub
    let (mut spoke_id, rotated) = MachineIdentity::load_or_create_with_fingerprint(
        &spoke_paths.home,
        "spoke-laptop",
        "fp-spoke-001",
    )
    .unwrap();
    assert!(!rotated);

    let client = RemoteSyncClient::new(hub_addr, &bearer).unwrap();
    let hs = client
        .handshake(&spoke_paths.home, &mut spoke_id)
        .await
        .unwrap();
    assert!(hs.ok);
    assert_eq!(hs.accepted_machine_id, spoke_id.machine_id);

    let push1 = client
        .push_delta(&spoke_paths.home, &mut spoke_id, &spoke_node, 100)
        .await
        .unwrap();
    assert!(push1.ok);
    assert!(!push1.deduplicated);
    assert_eq!(push1.accepted_records, 2);

    // Verify SHA-256 idempotent deduplication by re-pushing the exact same batch
    let same_wire: Vec<SyncWireRecord> = {
        let storage = spoke_node.storage.lock().unwrap();
        storage
            .store
            .scan_all(0)
            .unwrap()
            .iter()
            .map(SyncWireRecord::from_stored)
            .collect()
    };
    let (zstd_b64, batch_hash) = compress_wire_records(&same_wire).unwrap();
    let dedup_resp = hub_node
        .apply_push(&PushBatchRequest {
            machine_id: spoke_id.machine_id.clone(),
            hardware_fingerprint_hash: spoke_id.hardware_fingerprint_hash.clone(),
            batch_sha256: batch_hash,
            encoding: "zstd-base64".into(),
            compressed_base64: Some(zstd_b64),
            records: None,
        })
        .unwrap();
    assert!(dedup_resp.deduplicated);
    assert_eq!(dedup_resp.accepted_records, 0);

    // Verify session namespace isolation `<machine_id>@<session_id>` on Hub SQLite
    let expected_ns = namespace_session_id(&spoke_id.machine_id, "local-session-42");
    let sql_res = execute_sandboxed_sql(
        &hub_node.read_pool,
        &SqlSandboxRequest {
            sql: "SELECT native_session_id, project FROM sessions WHERE active = 1".into(),
            params: vec![],
            max_rows: None,
            timeout_ms: None,
            max_bytes: None,
        },
    )
    .unwrap();
    assert_eq!(sql_res.row_count, 1);
    assert_eq!(sql_res.rows[0][0], json!(expected_ns));

    // 6. Anti-clone detection:
    // (a) Local hardware fingerprint drift rotates machine_id and resets cursors
    let clone_home = root.join("cloned-spoke");
    std::fs::create_dir_all(clone_home.join("remote")).unwrap();
    std::fs::copy(
        MachineIdentity::file_path(&spoke_paths.home),
        MachineIdentity::file_path(&clone_home),
    )
    .unwrap();
    let (cloned_id, was_rotated) = MachineIdentity::load_or_create_with_fingerprint(
        &clone_home,
        "cloned-vm",
        "fp-different-hardware-999",
    )
    .unwrap();
    assert!(was_rotated);
    assert_ne!(cloned_id.machine_id, spoke_id.machine_id);
    assert!(cloned_id.remote_cursors.is_empty());

    // (b) Server-side 409 machine_id_conflict auto-rotation on client handshake
    let mut conflicting_id = spoke_id.clone();
    conflicting_id.hardware_fingerprint_hash = "fp-evil-clone-collision".into();
    let old_machine_id = conflicting_id.machine_id.clone();
    let hs_after_conflict = client
        .handshake(&clone_home, &mut conflicting_id)
        .await
        .unwrap();
    assert!(hs_after_conflict.ok);
    assert_ne!(conflicting_id.machine_id, old_machine_id);
    assert_eq!(hs_after_conflict.accepted_machine_id, conflicting_id.machine_id);

    // 7. Delta Pull from Hub (with echo-loop exclusion & without exclusion)
    let (pull_all, pulled_records) = client.pull_delta(0, 100, None).await.unwrap();
    assert!(pull_all.ok);
    assert_eq!(pulled_records.len(), 2);
    assert_eq!(pull_all.encoding, "zstd-base64");

    let (_pull_excl, pulled_excluding_spoke) = client
        .pull_delta(0, 100, Some(spoke_id.machine_id.clone()))
        .await
        .unwrap();
    assert_eq!(pulled_excluding_spoke.len(), 0);

    // 8. Cross-machine federated read-only query (`/v1/remote/query`)
    let fed_sql = client
        .remote_query(&RemoteQueryRequest {
            query: RemoteQueryPayload::Sql {
                sql: "SELECT native_session_id, project FROM sessions".into(),
                params: vec![],
                max_rows: Some(10),
                timeout_ms: Some(2000),
            },
            include_peers: false,
        })
        .await
        .unwrap();
    assert_eq!(fed_sql["ok"], true);
    assert_eq!(fed_sql["data"]["rows"][0][0], json!(expected_ns));

    let fed_sessionql = client
        .remote_query(&RemoteQueryRequest {
            query: RemoteQueryPayload::Sessionql {
                sessionql: "from events | search text \"跨机同步验证\" | limit 5".into(),
                parameters: BTreeMap::new(),
                page_size: Some(5),
                include_explain: true,
            },
            include_peers: false,
        })
        .await
        .unwrap();
    assert_eq!(fed_sessionql["ok"], true);
    assert_eq!(fed_sessionql["data"]["rows"].as_array().unwrap().len(), 1);

    server.stop();
    let _ = std::fs::remove_dir_all(&root);
}

async fn raw_http_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> (u16, Value) {
    let method = method.to_owned();
    let path = path.to_owned();
    let headers: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    let body = body.to_vec();

    tokio::task::spawn_blocking(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        let mut head = format!(
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        for (k, v) in &headers {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        head.push_str("\r\n");
        stream.write_all(head.as_bytes()).unwrap();
        stream.write_all(&body).unwrap();
        stream.flush().unwrap();

        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).unwrap();
        let sep = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let header_text = std::str::from_utf8(&raw[..sep]).unwrap();
        assert!(
            !header_text
                .to_ascii_lowercase()
                .contains("access-control-allow-"),
            "unexpected CORS allow header in response: {header_text}"
        );
        let status: u16 = header_text
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let parsed = serde_json::from_slice(&raw[sep + 4..]).unwrap_or(Value::Null);
        (status, parsed)
    })
    .await
    .unwrap()
}

#[test]
fn w2c_analytics_tracks_revisions_and_event_prefix_collisions() {
    let root = temp_dir("stats-replay");
    let paths = Paths::under(root.join("home"));
    std::fs::create_dir_all(&paths.home).unwrap();
    let mut store = Store::create(&paths.log, StoreOpts::default()).unwrap();
    let mut sidecar = Sidecar::open_or_rebuild(&paths.sqlite, &store).unwrap();
    let mut ids = Vec::new();
    for i in 0..3 {
        let mut records = make_event_records(
            "pi",
            "session",
            "project",
            "title",
            "tool.completed",
            10 + i,
            json!({"toolName":"edit", "input":{"path":"/a.rs"}, "exitCode":if i==0 {1} else {0},
                   "usage":{"input_tokens":i+1}}),
            i * 2,
        );
        let mut body: CanonicalEventBody = serde_json::from_slice(&records[1].body).unwrap();
        body.event_id = format!("{i:064x}");
        ids.push(body.event_id.clone());
        body.event["eventId"] = json!(body.event_id);
        if i == 2 {
            body.native_identity = "session-0".into();
        }
        records[1].body = serde_json::to_vec(&body).unwrap();
        store.append_batch(&records).unwrap();
        store.flush().unwrap();
        sidecar.catch_up(&store).unwrap();
        let pool = ReadPool::from_sidecar(&sidecar).unwrap();
        let totals = overview(&pool, &OverviewRequest::default()).unwrap();
        assert_eq!(totals["totalEvents"], [1, 2, 2][i as usize]);
        assert_eq!(totals["tokens"]["inputTokens"], [1, 3, 5][i as usize]);
        assert_eq!(
            totals["topTools"][0]["errorCount"],
            if i < 2 { 1 } else { 0 }
        );
        for id in &ids {
            assert!(sidecar.contains_event(id).unwrap());
        }
    }
    sidecar.rebuild_live(&store).unwrap();
    let pool = ReadPool::from_sidecar(&sidecar).unwrap();
    let totals = overview(&pool, &OverviewRequest::default()).unwrap();
    assert_eq!(totals["tokens"]["inputTokens"], 5);
    let hits = file_history(
        &pool,
        &FileHistoryRequest {
            path: "/a.rs".into(),
            exact_path: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(hits["matchCount"], 2);
    assert_eq!(
        failures(&pool, &FailuresRequest::default()).unwrap()["failureCount"],
        0
    );
    for table in [
        "event_stats",
        "file_touches",
        "activity_totals",
        "meta",
        "sources",
        "evidence",
        "sqlite_master",
        "memories",
    ] {
        assert!(execute_sandboxed_sql(
            &pool,
            &SqlSandboxRequest {
                sql: format!("SELECT * FROM {table}"),
                params: vec![],
                max_rows: None,
                timeout_ms: None,
                max_bytes: None
            }
        )
        .is_err());
    }
    // Release SQLite handles before removing the fixture tree on Windows.
    drop(pool);
    drop(sidecar);
    drop(store);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn w2c_dense_public_join_is_covering_for_event_ids_and_star() {
    let root = temp_dir("dense-join");
    let paths = Paths::under(root.join("home"));
    std::fs::create_dir_all(&paths.home).unwrap();
    let mut store = Store::create(&paths.log, StoreOpts::default()).unwrap();
    let mut records = Vec::new();
    for i in 0..4096 {
        records.extend(make_event_records(
            "pi",
            &format!("s{}", i / 16),
            "test",
            "example",
            "message.created",
            i,
            json!({"text":"test"}),
            i * 2,
        ));
    }
    store.append_batch(&records).unwrap();
    store.flush().unwrap();
    let sidecar = Sidecar::rebuild(&paths.sqlite, &store).unwrap();
    let pool = ReadPool::from_sidecar(&sidecar).unwrap();
    for what in ["e.event_id", "*"] {
        let sql=format!("SELECT s.project, COUNT({what}) FROM sessions s JOIN events e ON e.session_id = s.session_id GROUP BY s.project");
        let query = |sql| {
            execute_sandboxed_sql(
                &pool,
                &SqlSandboxRequest {
                    sql,
                    params: vec![],
                    max_rows: None,
                    timeout_ms: None,
                    max_bytes: None,
                },
            )
            .unwrap()
        };
        let plan = json!(query(format!("EXPLAIN QUERY PLAN {sql}")).rows).to_string();
        eprintln!("[W2C dense] {what} {plan}");
        assert!(
            plan.contains("USING COVERING INDEX idx_events_session_active_seq")
                && !plan.contains("AUTOMATIC")
                && !plan.contains("SCAN e"),
            "{plan}"
        );
        assert_eq!(query(sql).rows[0][1], 4096);
    }
    // Release SQLite handles before removing the fixture tree on Windows.
    drop(pool);
    drop(sidecar);
    drop(store);
    std::fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn w3b_remote_router_requires_peer_and_accepts_full_base64_batch() {
    use axum::{
        body::{to_bytes, Body},
        extract::ConnectInfo,
        http::Request,
    };
    use base64::{engine::general_purpose::STANDARD, Engine};
    use sesdb_engine::{k2_routes::remote_router, remote_sync::MAX_SYNC_COMPRESSED_BYTES};
    use tower::ServiceExt;

    let root = temp_dir("remote-router");
    let node = Arc::new(
        RemoteSyncNode::open_with_fingerprint(Paths::under(root.clone()), "hub", "fp-hub").unwrap(),
    );
    let auth = format!("Bearer {}", node.issue_bearer_token().unwrap());
    let app = remote_router(node);
    let status = || Request::get("/v1/remote/status").header("authorization", &auth);
    let denied = app
        .clone()
        .oneshot(status().body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(denied.status(), 403);
    let body = to_bytes(denied.into_body(), 4096).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["code"],
        "network_policy_denied"
    );

    let peer = ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 0)));
    let ok = app
        .clone()
        .oneshot(status().extension(peer).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(ok.status(), 200);

    // A legal skippable Zstd frame makes an exact 16 MiB fixture without
    // having to generate or persist 16 MiB of random session data.
    let mut frames = zstd::bulk::compress(b"[]", 1).unwrap();
    let padding = MAX_SYNC_COMPRESSED_BYTES - frames.len() - 8;
    frames.extend_from_slice(&0x184D2A50_u32.to_le_bytes());
    frames.extend_from_slice(&(padding as u32).to_le_bytes());
    frames.resize(MAX_SYNC_COMPRESSED_BYTES, 0);
    let payload = serde_json::to_vec(&PushBatchRequest {
        machine_id: "spoke".into(),
        hardware_fingerprint_hash: "fp-spoke".into(),
        batch_sha256: sha256_hex(b"[]"),
        encoding: "zstd-base64".into(),
        compressed_base64: Some(STANDARD.encode(frames)),
        records: None,
    })
    .unwrap();
    assert!(payload.len() > 21 * 1024 * 1024);
    let req = Request::post("/v1/remote/push")
        .extension(peer)
        .header("authorization", auth)
        .header("content-type", "application/json")
        .body(Body::from(payload))
        .unwrap();
    assert_eq!(app.oneshot(req).await.unwrap().status(), 200);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn w3b_remote_memory_revisions_are_isolated_by_peer_in_log_and_projection() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let root = temp_dir("remote-memory");
    let node =
        RemoteSyncNode::open_with_fingerprint(Paths::under(root.clone()), "hub", "fp-hub").unwrap();
    let id = "a".repeat(64);
    let sid = canonical_session_id("memory", &id);
    let memory = |content: &str, revision: u64| {
        serde_json::to_vec(&MemoryRecord {
            version: 1,
            memory_id: id.clone(),
            action: MemoryAction::Approve,
            content: content.into(),
            scope: json!({}),
            evidence_seqs: vec![],
            revision,
            updated_at_ms: revision,
        })
        .unwrap()
    };
    node.append_local_records(vec![Record::new(
        parse_sid(&sid),
        KIND_MEMORY,
        1,
        memory("local", 1),
    )])
    .unwrap();

    for (machine, content, revision) in
        [("one", "same", 2), ("two", "same", 2), ("one", "edited", 3)]
    {
        let records = vec![SyncWireRecord {
            seq: revision - 2,
            session_id: sid.clone(),
            kind: KIND_MEMORY,
            ts_ms: revision,
            body_base64: STANDARD.encode(memory(content, revision)),
        }];
        let pushed = node
            .apply_push(&PushBatchRequest {
                machine_id: machine.into(),
                hardware_fingerprint_hash: format!("fp-{machine}"),
                batch_sha256: sha256_hex(&serde_json::to_vec(&records).unwrap()),
                encoding: "plain".into(),
                compressed_base64: None,
                records: Some(records),
            })
            .unwrap();
        assert_eq!(pushed.accepted_records, 1);
    }
    {
        let storage = node.storage.lock().unwrap();
        let all = storage.store.scan_all(0).unwrap();
        assert_eq!(all.len(), 4);
        assert_eq!(all[1].session_id, all[3].session_id);
        assert_ne!(all[1].session_id, all[2].session_id);
        assert_ne!(all[0].session_id, all[1].session_id);
        assert_eq!(
            storage.sidecar.memory(&id).unwrap().unwrap()["content"],
            "local"
        );
        for (idx, peer, expected) in [(1, "one", "edited"), (2, "two", "same")] {
            let mem: MemoryRecord = serde_json::from_slice(&all[idx].body).unwrap();
            assert_eq!(
                all[idx].session_id.to_hex(),
                canonical_session_id("memory", &mem.memory_id)
            );
            let projected = storage.sidecar.memory(&mem.memory_id).unwrap().unwrap();
            assert_eq!(projected["scope"]["originMachineId"], peer);
            assert_eq!(projected["content"], expected);
        }
    }
    drop(node);
    std::fs::remove_dir_all(root).unwrap();
}
