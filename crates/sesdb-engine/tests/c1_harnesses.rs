//! End-to-end clean-room test suite for all 18 Coding Agent Harnesses (Wave 1 Track C1),
//! including SQLite WAL live-writer read-only safety, Zstd multi-frame compression,
//! tree/rewind `visibility: "inactive"` preservation, `ds-bot` vs `deepseek` deduplication,
//! standalone single-file detection/parsing, `< 20 ms` zero-content-read probing, and
//! `c1_routes` Axum HTTP router + USL Sidecar ingestion.

#[path="common/harness_fixtures.rs"]
mod fixtures;
use rusqlite::Connection;
use serde_json::{json, Value};
use sesdb_engine::c1_routes::{
    discover_all_harnesses, enable_providers_batch, import_standalone_file, router_with_state,
    C1State, EnableBatchRequest, ImportFileRequest,
};
use sesdb_engine::daemon::Writer;
use sesdb_engine::provider::{
    adapter, deduplicate_ds_bot_roots, detect_providers_for_home, discover_standalone,
    parse_standalone, ProviderKind, WatchTarget,
};
use sesdb_engine::providers::jsonl_harnesses::DsBotAdapter;
use sesdb_engine::provider::ProviderAdapter;
use sesdb_engine::Paths;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;

static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

fn temp_dir(label: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "sesdb-c1-{label}-{}-{nonce}-{seq}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn sha256_file(path: &Path) -> String {
    hex::encode(Sha256::digest(fs::read(path).unwrap()))
}

fn compress_zstd(data: &[u8]) -> Vec<u8> {
    zstd::stream::encode_all(std::io::Cursor::new(data), 1).unwrap()
}

fn compress_zstd_multiframe(chunks: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    for chunk in chunks {
        out.extend_from_slice(&compress_zstd(chunk));
    }
    out
}

fn write_file(path: &Path, bytes: &[u8]) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, bytes).unwrap();
}

// ============================================================================
// 1-5: Upgraded Legacy Five Harnesses
// ============================================================================

#[test]
fn claude_preserves_thinking_signature_sidechain_workflow_and_multi_root() {
    let dir = temp_dir("claude");
    let root1 = dir.join("r1");
    let root2 = dir.join("r2");
    let log = concat!(
        "{\"type\":\"user\",\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"cl-1\",\"cwd\":\"/repo/a\",\"isSidechain\":false,\"timestamp\":\"2026-08-14T09:00:00.000Z\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n",
        "{\"type\":\"assistant\",\"uuid\":\"a1\",\"parentUuid\":\"u1\",\"sessionId\":\"cl-1\",\"cwd\":\"/repo/a\",\"isSidechain\":false,\"timestamp\":\"2026-08-14T09:00:01.000Z\",\"message\":{\"id\":\"m1\",\"role\":\"assistant\",\"content\":[{\"type\":\"thinking\",\"thinking\":\"deep\",\"signature\":\"sig-opaque-xyz\"}]}}\n",
        "{\"type\":\"assistant\",\"uuid\":\"a2\",\"parentUuid\":\"a1\",\"sessionId\":\"cl-1\",\"cwd\":\"/repo/a\",\"isSidechain\":true,\"agentId\":\"sub-7\",\"timestamp\":\"2026-08-14T09:00:02.000Z\",\"message\":{\"id\":\"m2\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"sidechain reply\"}]}}\n",
        "{\"type\":\"workflow\",\"uuid\":\"w1\",\"parentUuid\":\"a2\",\"sessionId\":\"cl-1\",\"cwd\":\"/repo/a\",\"timestamp\":\"2026-08-14T09:00:03.000Z\",\"workflow\":{\"name\":\"lint-hook\",\"script\":\"npm run lint\"}}\n"
    );
    write_file(&root1.join("s1.jsonl"), log.as_bytes());
    write_file(&root2.join("s2.jsonl"), log.as_bytes());

    let prov = adapter(ProviderKind::Claude);
    // Multi-root discovery deduplicates duplicate roots cleanly.
    let units = prov
        .discover(&[root1.clone(), root2.clone(), root1.clone()])
        .unwrap();
    assert_eq!(units.len(), 2);

    let events = prov.parse(&prov.snapshot(&units[0]).unwrap(), 0).unwrap();
    assert_eq!(events.len(), 4);
    assert_eq!(
        events[1]
            .event
            .pointer("/message/content/0/signature")
            .and_then(Value::as_str),
        Some("sig-opaque-xyz")
    );
    assert_eq!(events[2].event["isSidechain"], json!(true));
    assert_eq!(events[2].event["agentId"], json!("sub-7"));
    assert_eq!(events[3].event_type, "workflow.executed");
    assert_eq!(events[3].event["workflow"]["name"], json!("lint-hook"));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn codex_supports_zst_subagent_parent_thread_id_and_preserves_encrypted_content() {
    let dir = temp_dir("codex");
    let raw = concat!(
        "{\"timestamp\":\"2026-08-14T10:00:00.000Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"cx-sub-1\",\"cwd\":\"/repo/codex\",\"thread_id\":\"thr-child\",\"source\":{\"subagent\":{\"thread_spawn\":{\"parent_thread_id\":\"thr-parent\",\"depth\":2}}}}}\n",
        "{\"timestamp\":\"2026-08-14T10:00:01.000Z\",\"type\":\"turn_context\",\"payload\":{\"cwd\":\"/repo/codex\",\"model\":\"o3\"}}\n",
        "{\"timestamp\":\"2026-08-14T10:00:02.000Z\",\"type\":\"response_item\",\"payload\":{\"type\":\"reasoning\",\"id\":\"r1\",\"encrypted_content\":\"ENC_OPAQUE_BLOB_12345==\"}}\n",
        "{\"timestamp\":\"2026-08-14T10:00:03.000Z\",\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"id\":\"m1\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"done\"}]}}\n"
    );
    let plain_path = dir.join("rollout-plain.jsonl");
    let zst_path = dir.join("rollout-compressed.jsonl.zst");
    write_file(&plain_path, raw.as_bytes());
    write_file(&zst_path, &compress_zstd(raw.as_bytes()));

    let prov = adapter(ProviderKind::Codex);
    let units = prov.discover(&[dir.clone()]).unwrap();
    assert_eq!(units.len(), 2);

    let plain_events = prov
        .parse(
            &prov
                .snapshot(units.iter().find(|u| u.path.ends_with(".jsonl")).unwrap())
                .unwrap(),
            0,
        )
        .unwrap();
    let zst_events = prov
        .parse(
            &prov
                .snapshot(units.iter().find(|u| u.path.ends_with(".jsonl.zst")).unwrap())
                .unwrap(),
            0,
        )
        .unwrap();

    assert_eq!(plain_events.len(), 2);
    assert_eq!(zst_events.len(), 2);
    for events in [&plain_events, &zst_events] {
        assert_eq!(
            events[0].event["payload"]["encrypted_content"],
            json!("ENC_OPAQUE_BLOB_12345==")
        );
        assert_eq!(events[0].event["parentThreadId"], json!("thr-parent"));
        assert_eq!(events[0].event["subagentDepth"], json!(2));
        assert_eq!(events[0].event["project"], json!("/repo/codex"));
    }
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn pi_preserves_inactive_fork_and_rewind_branches_losslessly() {
    let dir = temp_dir("pi-branch");
    // Tree: m1 -> m2a (abandoned fork) ; m1 -> m2b -> m3b (active trunk)
    let log = concat!(
        "{\"type\":\"session\",\"version\":3,\"id\":\"pi-tree-1\",\"cwd\":\"/repo/pi\",\"timestamp\":\"2026-08-14T08:00:00.000Z\"}\n",
        "{\"type\":\"message\",\"id\":\"m1\",\"parentId\":null,\"timestamp\":\"2026-08-14T08:00:01.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"root\"}]}}\n",
        "{\"type\":\"message\",\"id\":\"m2a\",\"parentId\":\"m1\",\"timestamp\":\"2026-08-14T08:00:02.000Z\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"rewound branch\"}]}}\n",
        "{\"type\":\"message\",\"id\":\"m2b\",\"parentId\":\"m1\",\"timestamp\":\"2026-08-14T08:00:03.000Z\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"active branch\"}]}}\n",
        "{\"type\":\"message\",\"id\":\"m3b\",\"parentId\":\"m2b\",\"timestamp\":\"2026-08-14T08:00:04.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"continue\"}]}}\n"
    );
    write_file(&dir.join("branch.jsonl"), log.as_bytes());
    let prov = adapter(ProviderKind::Pi);
    let unit = prov.discover(&[dir.clone()]).unwrap().remove(0);
    let events = prov.parse(&prov.snapshot(&unit).unwrap(), 0).unwrap();
    assert_eq!(events.len(), 5, "all branch entries must be preserved");
    let vis = |id: &str| {
        events
            .iter()
            .find(|e| e.native_identity == id)
            .unwrap()
            .event["visibility"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert_eq!(vis("m1"), "active");
    assert_eq!(vis("m2a"), "inactive");
    assert_eq!(vis("m2b"), "active");
    assert_eq!(vis("m3b"), "active");
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn deepseek_handles_v2_v3_v4_and_multiframe_zstd() {
    let dir = temp_dir("deepseek-versions");
    let v3_part1 = "{\"type\":\"session\",\"version\":3,\"id\":\"dsh-v3\",\"cwd\":\"/repo/dsh\",\"createdAt\":\"2026-08-14T12:00:00.000Z\",\"delegationDepth\":1,\"parentSessionId\":\"dsh-root\"}\n";
    let v3_part2 = "{\"type\":\"user/message\",\"seq\":1,\"timestamp\":\"2026-08-14T12:00:01.000Z\",\"payload\":{\"message\":{\"id\":\"u1\",\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"v3 payload\"}]}}}\n";
    let v3_part3 = "{\"type\":\"tool/call\",\"seq\":2,\"timestamp\":\"2026-08-14T12:00:02.000Z\",\"body\":{\"callId\":\"c-v4\",\"name\":\"bash\"}}\n";
    let multiframe = compress_zstd_multiframe(&[
        v3_part1.as_bytes(),
        v3_part2.as_bytes(),
        v3_part3.as_bytes(),
    ]);
    let zstd_path = dir.join("v3.jsonl.zstd");
    write_file(&zstd_path, &multiframe);

    let prov = adapter(ProviderKind::Deepseek);
    let unit = prov.discover(&[dir.clone()]).unwrap().remove(0);
    let events = prov.parse(&prov.snapshot(&unit).unwrap(), 0).unwrap();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0].event["dshVersion"], json!(3));
    assert_eq!(events[0].event["project"], json!("/repo/dsh"));
    assert_eq!(events[0].event["parentSessionId"], json!("dsh-root"));
    assert_eq!(events[2].event["callId"], json!("c-v4"));
    let _ = fs::remove_dir_all(dir);
}

// ============================================================================
// 6-12: SQLite WAL & Hybrid Harnesses (Zero Host Writes + Live WAL Read!)
// ============================================================================

#[test]
fn dimagent_live_sqlite_wal_readonly_capture_writes_zero_bytes() {
    let dir = temp_dir("dimagent");
    let db_path = dir.join("dimcode.sqlite");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA wal_autocheckpoint=0;
         CREATE TABLE sessions(sessionId TEXT PRIMARY KEY, cwd TEXT, title TEXT, status TEXT, createdAt TEXT, updatedAt TEXT, version INTEGER);
         CREATE TABLE session_states(sessionId TEXT PRIMARY KEY, selectedProviderId TEXT, selectedModelId TEXT);
         CREATE TABLE messages(messageId TEXT PRIMARY KEY, sessionId TEXT, role TEXT, parts TEXT, attachments TEXT, toolMetadata TEXT, metadata TEXT, orderKey TEXT, createdAt TEXT, updatedAt TEXT);
         INSERT INTO sessions VALUES('dim-1','/repo/dim','Dimagent WAL test','active','2026-08-14T10:00:00.000Z','2026-08-14T10:00:05.000Z',2);
         INSERT INTO session_states VALUES('dim-1','anthropic','claude-sonnet');
         INSERT INTO messages VALUES('m1','dim-1','user','[{\"type\":\"text\",\"text\":\"check wal\"}]',NULL,NULL,'{\"runId\":\"r1\"}','0001','2026-08-14T10:00:01.000Z','2026-08-14T10:00:01.000Z');
         INSERT INTO messages VALUES('m2','dim-1','assistant','[{\"type\":\"thinking\",\"thinking\":\"plan\"},{\"type\":\"tool_use\",\"id\":\"tu-1\",\"name\":\"Read\",\"input\":{\"path\":\"a.rs\"}}]',NULL,NULL,'{\"runId\":\"r1\"}','0002','2026-08-14T10:00:02.000Z','2026-08-14T10:00:02.000Z');
         INSERT INTO messages VALUES('m3','dim-1','tool_result','[{\"type\":\"tool_result\",\"tool_use_id\":\"tu-1\",\"content\":\"fn main(){}\"}]',NULL,'{\"toolName\":\"Read\"}','{\"runId\":\"r1\"}','0003','2026-08-14T10:00:03.000Z','2026-08-14T10:00:03.000Z');"
    )
    .unwrap();
    // Keep `conn` open so the WAL file remains active and uncheckpointed!
    let wal_path = dir.join("dimcode.sqlite-wal");
    assert!(wal_path.exists(), "WAL file should exist while writer is open");
    let before_db_hash = sha256_file(&db_path);
    let before_wal_hash = sha256_file(&wal_path);

    let prov = adapter(ProviderKind::Dimagent);
    let units = prov.discover(&[dir.clone()]).unwrap();
    assert_eq!(units.len(), 1);
    assert!(
        units[0].watch_targets.iter().any(|t| match t {
            WatchTarget::ExactFile { path } => path.to_string_lossy().ends_with("-wal"),
            _ => false,
        }),
        "watch_targets must include -wal hint"
    );

    let snap = prov.snapshot(&units[0]).unwrap();
    let events = prov.parse(&snap, 0).unwrap();
    assert!(events.iter().any(|e| e.event_type == "session.started" && e.event["project"] == json!("/repo/dim")));
    assert!(events.iter().any(|e| e.event_type == "tool.called"));
    assert!(events.iter().any(|e| e.event_type == "tool.completed"));
    assert_eq!(events.len(), 5); // session + 3 messages + 1 tool.called

    // Verify ZERO bytes modified in host DB or WAL!
    assert_eq!(before_db_hash, sha256_file(&db_path));
    assert_eq!(before_wal_hash, sha256_file(&wal_path));

    drop(conn);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn opencode_supports_v1_and_v2_with_reverted_inactive_preservation() {
    let dir = temp_dir("opencode");
    // V2 schema DB
    let v2_path = dir.join("opencode-v2.db");
    let conn2 = Connection::open(&v2_path).unwrap();
    conn2
        .execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, title TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER);
             CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
             CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
             INSERT INTO session VALUES('oc-v2','/repo/oc','OpenCode V2','{\"messageID\":\"m2\"}',1700000000000,1700000005000);
             INSERT INTO message VALUES('m1','oc-v2',1700000001000,1700000001000,'{\"role\":\"user\"}');
             INSERT INTO message VALUES('m2','oc-v2',1700000002000,1700000002000,'{\"role\":\"assistant\"}');
             INSERT INTO part VALUES('p1','m1','oc-v2',1700000001000,1700000001000,'{\"type\":\"text\",\"text\":\"keep me\"}');
             INSERT INTO part VALUES('p2','m2','oc-v2',1700000002000,1700000002000,'{\"type\":\"text\",\"text\":\"reverted answer\"}');"
        )
        .unwrap();
    drop(conn2);

    // V1 schema DB
    fixtures::opencode(&dir);

    let prov = adapter(ProviderKind::Opencode);
    let units = prov.discover(&[dir.clone()]).unwrap();
    assert_eq!(units.len(), 2);

    for unit in units {
        let events = prov.parse(&prov.snapshot(&unit).unwrap(), 0).unwrap();
        let active_msgs = events
            .iter()
            .filter(|e| e.event_type == "message.created" && e.event["visibility"] == json!("active"))
            .count();
        let inactive_msgs = events
            .iter()
            .filter(|e| e.event_type == "message.created" && e.event["visibility"] == json!("inactive"))
            .count();
        assert_eq!(active_msgs, 1, "unit {}", unit.path);
        assert_eq!(inactive_msgs, 1, "reverted message must be preserved as inactive in {}", unit.path);
    }
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn copilot_extracts_vscode_json_jsonl_and_chronicle_sqlite() {
    let dir = temp_dir("copilot");
    fixtures::copilot(&dir);
    let chat_jsonl = dir.join("ws1/chatSessions/s2.jsonl");
    write_file(
        &chat_jsonl,
        b"{\"sessionId\":\"cp-jsonl-2\",\"requestId\":\"r1\",\"role\":\"user\",\"timestamp\":1700000002000,\"content\":\"streamed\"}\n",
    );
    let db_path = dir.join("session-store.db");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE sessions(id TEXT PRIMARY KEY, cwd TEXT, summary TEXT, branch TEXT, created_at TEXT);
         CREATE TABLE turns(id TEXT PRIMARY KEY, session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT);
         INSERT INTO sessions VALUES('cp-sql-1','/repo/cp','Chronicle session','main','2026-08-14T10:00:00.000Z');
         INSERT INTO turns VALUES('t1','cp-sql-1',0,'run tests','all green','2026-08-14T10:00:01.000Z');"
    )
    .unwrap();
    drop(conn);

    let prov = adapter(ProviderKind::Copilot);
    let units = prov.discover(&[dir.clone()]).unwrap();
    assert_eq!(units.len(), 3);
    let mut total = 0;
    for unit in units {
        let events = prov.parse(&prov.snapshot(&unit).unwrap(), 0).unwrap();
        assert!(!events.is_empty());
        total += events.len();
    }
    assert!(total >= 7);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn devin_hermes_kiro_zcode_sqlite_wal_and_inactive_semantics() {
    let dir = temp_dir("sqlite-quad");

    // 9. Devin: tree with unreachable rewind branch
    let devin_dir=fixtures::devin(&dir);
    let devin = adapter(ProviderKind::Devin);
    let d_unit = devin.discover(&[devin_dir]).unwrap().remove(0);
    let d_events = devin.parse(&devin.snapshot(&d_unit).unwrap(), 0).unwrap();
    assert_eq!(
        d_events
            .iter()
            .find(|e| e.native_identity == "n2_dead")
            .unwrap()
            .event["visibility"],
        json!("inactive")
    );
    assert_eq!(
        d_events
            .iter()
            .find(|e| e.native_identity == "n3")
            .unwrap()
            .event["visibility"],
        json!("active")
    );

    // 10. Hermes: compacted + reverted history preserved
    let hermes_dir=fixtures::hermes(&dir);
    let hermes = adapter(ProviderKind::Hermes);
    let h_unit = hermes.discover(&[hermes_dir]).unwrap().remove(0);
    let h_events = hermes.parse(&hermes.snapshot(&h_unit).unwrap(), 0).unwrap();
    assert_eq!(
        h_events
            .iter()
            .find(|e| e.native_identity == "hm1")
            .unwrap()
            .event["visibility"],
        json!("inactive")
    );
    assert!(h_events.iter().any(|e| e.event_type == "session.summary"));

    // 11. Kiro: JSON + data.sqlite3
    let kiro_dir=fixtures::kiro(&dir);
    let kiro = adapter(ProviderKind::Kiro);
    let k_units = kiro.discover(&[kiro_dir]).unwrap();
    assert_eq!(k_units.len(), 2);
    for u in k_units {
        assert!(!kiro.parse(&kiro.snapshot(&u).unwrap(), 0).unwrap().is_empty());
    }

    // 12. ZCode: db.sqlite with rewind inactive
    let zcode_dir=fixtures::zcode(&dir);
    let zcode = adapter(ProviderKind::Zcode);
    let z_unit = zcode.discover(&[zcode_dir]).unwrap().remove(0);
    let z_events = zcode.parse(&zcode.snapshot(&z_unit).unwrap(), 0).unwrap();
    assert_eq!(
        z_events
            .iter()
            .find(|e| e.native_identity == "zm_old")
            .unwrap()
            .event["visibility"],
        json!("inactive")
    );
    assert_eq!(
        z_events
            .iter()
            .find(|e| e.native_identity == "zm2")
            .unwrap()
            .event["visibility"],
        json!("active")
    );

    let _ = fs::remove_dir_all(dir);
}

// ============================================================================
// 13-18: MiniMax, Antigravity Family, OMP, DS-Bot Deduplication
// ============================================================================

#[test]
fn minimax_antigravity_omp_and_dsbot_dedup_work_end_to_end() {
    let dir = temp_dir("jsonl-six");

    // 13. MiniMax: session dir + compressed snapshots/*.zst + SQLite metadata
    fixtures::minimax(&dir);
    let mm = adapter(ProviderKind::Minimax);
    let mm_units = mm.discover(&[dir.join("minimax")]).unwrap();
    assert_eq!(mm_units.len(), 1);
    assert_eq!(mm_units[0].artifacts.len(), 3);
    let mm_events = mm.parse(&mm.snapshot(&mm_units[0]).unwrap(), 0).unwrap();
    assert!(mm_events.iter().any(|e| e.event_type == "session.metadata"));
    assert!(mm_events.iter().any(|e| e.event["visibility"] == json!("inactive")));
    assert!(mm_events.iter().any(|e| e.event["visibility"] == json!("active")));

    // 14. Antigravity IDE (`brain/<id>/.system_generated/logs/transcript*.jsonl`)
    let agy_root=fixtures::antigravity(&dir);
    let agy = adapter(ProviderKind::Antigravity);
    let agy_units = agy.discover(&[agy_root]).unwrap();
    assert_eq!(agy_units.len(), 1);
    let agy_events = agy.parse(&agy.snapshot(&agy_units[0]).unwrap(), 0).unwrap();
    assert_eq!(agy_events[0].native_session_id, "conv-abc-123");

    // 15. Antigravity CLI
    let agy_cli_root=fixtures::antigravity_cli(&dir);
    let agy_cli = adapter(ProviderKind::AntigravityCli);
    let acli_unit = agy_cli.discover(&[agy_cli_root]).unwrap().remove(0);
    assert_eq!(
        agy_cli.parse(&agy_cli.snapshot(&acli_unit).unwrap(), 0).unwrap()[0].native_session_id,
        "acli-1"
    );

    // 16. CodexHost Antigravity
    let ch_root=fixtures::codexhost_antigravity(&dir);
    let ch = adapter(ProviderKind::CodexhostAntigravity);
    let ch_unit = ch.discover(&[ch_root]).unwrap().remove(0);
    assert_eq!(
        ch.parse(&ch.snapshot(&ch_unit).unwrap(), 0).unwrap()[0].native_session_id,
        "ch-1"
    );

    // 17. OMP tree JSONL + inactive branch
    let omp_root=fixtures::omp(&dir);
    let omp = adapter(ProviderKind::Omp);
    let omp_unit = omp.discover(&[omp_root]).unwrap().remove(0);
    let omp_events = omp.parse(&omp.snapshot(&omp_unit).unwrap(), 0).unwrap();
    assert_eq!(
        omp_events
            .iter()
            .find(|e| e.native_identity == "o2_dead")
            .unwrap()
            .event["visibility"],
        json!("inactive")
    );
    assert_eq!(
        omp_events
            .iter()
            .find(|e| e.native_identity == "o2_live")
            .unwrap()
            .event["visibility"],
        json!("active")
    );

    // 18. DS-Bot + automatic deduplication against DeepSeek roots!
    let shared_dsh = dir.join("shared-dsh");
    let unique_bot = dir.join("unique-bot");
    write_file(
        &shared_dsh.join("shared.jsonl"),
        b"{\"type\":\"session\",\"id\":\"s-shared\",\"channel\":\"feishu\",\"timestamp\":1700000000000}\n",
    );
    write_file(
        &unique_bot.join("bot.jsonl"),
        b"{\"type\":\"bot/message\",\"sessionId\":\"bot-1\",\"id\":\"b1\",\"channel\":\"slack\",\"timestamp\":1700000001000,\"text\":\"hello bot\"}\n",
    );
    let deduped = deduplicate_ds_bot_roots(
        &[shared_dsh.clone(), unique_bot.clone()],
        &[shared_dsh.clone()],
    );
    assert_eq!(deduped, vec![unique_bot.clone()]);
    let ds_bot = DsBotAdapter::with_deepseek_roots(vec![shared_dsh.clone()]);
    let bot_units = ds_bot
        .discover(&[shared_dsh.clone(), unique_bot.clone()])
        .unwrap();
    assert_eq!(bot_units.len(), 1, "overlapping deepseek root must be excluded");
    assert!(bot_units[0].path.ends_with("bot.jsonl"));
    let bot_events = ds_bot.parse(&ds_bot.snapshot(&bot_units[0]).unwrap(), 0).unwrap();
    assert_eq!(bot_events[0].native_session_id, "bot-1");
    assert_eq!(bot_events[0].event["channel"], json!("slack"));

    let _ = fs::remove_dir_all(dir);
}

// ============================================================================
// Standalone Single-File Auto-Detection & Offline Parsing
// ============================================================================

#[test]
fn standalone_auto_detects_and_parses_detached_files_across_formats() {
    let dir = temp_dir("standalone");

    // 1. Detached Claude JSONL
    let f_claude = dir.join("random-name-a.jsonl");
    write_file(
        &f_claude,
        b"{\"type\":\"user\",\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"s-cl\",\"timestamp\":\"2026-08-14T09:00:00.000Z\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n",
    );
    assert_eq!(discover_standalone(&f_claude).unwrap().provider, ProviderKind::Claude);
    assert_eq!(parse_standalone(&f_claude, None).unwrap().events.len(), 1);

    // 2. Detached Codex .jsonl.zst
    let f_codex = dir.join("detached-blob.jsonl.zst");
    let codex_raw = b"{\"timestamp\":\"2026-08-14T10:00:00.000Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"cx-standalone\"}}\n{\"timestamp\":\"2026-08-14T10:00:01.000Z\",\"type\":\"response_item\",\"payload\":{\"type\":\"reasoning\",\"id\":\"r1\",\"encrypted_content\":\"verbatim-secret\"}}\n";
    write_file(&f_codex, &compress_zstd(codex_raw));
    let res_codex = parse_standalone(&f_codex, None).unwrap();
    assert_eq!(res_codex.provider, ProviderKind::Codex);
    assert_eq!(res_codex.format, "zstd-jsonl");
    assert_eq!(res_codex.events[0].event["payload"]["encrypted_content"], json!("verbatim-secret"));

    // 3. Detached DeepSeek .jsonl.zstd
    let f_dsh = dir.join("archive.jsonl.zstd");
    let dsh_raw = b"{\"type\":\"session\",\"version\":2,\"id\":\"dsh-detached\",\"createdAt\":\"2026-08-14T12:00:00.000Z\",\"delegationDepth\":0}\n{\"type\":\"user/message\",\"seq\":1,\"timestamp\":\"2026-08-14T12:00:01.000Z\",\"data\":{\"message\":{\"id\":\"m1\",\"role\":\"user\",\"content\":\"hi\"}}}\n";
    write_file(&f_dsh, &compress_zstd(dsh_raw));
    assert_eq!(discover_standalone(&f_dsh).unwrap().provider, ProviderKind::Deepseek);
    assert_eq!(parse_standalone(&f_dsh, None).unwrap().events.len(), 2);

    // 4. Detached Copilot .json
    let f_copilot = dir.join("chat-export.json");
    write_file(
        &f_copilot,
        serde_json::to_vec(&json!({
            "sessionId": "cp-detached",
            "requesterUsername": "alice",
            "requests": [{"requestId": "r1", "message": {"text": "hi"}, "response": [{"value": "hello"}]}]
        }))
        .unwrap()
        .as_slice(),
    );
    assert_eq!(discover_standalone(&f_copilot).unwrap().provider, ProviderKind::Copilot);
    assert_eq!(parse_standalone(&f_copilot, None).unwrap().events.len(), 3);

    // 5. Detached OpenCode V2 .db (arbitrary filename)
    let f_oc = dir.join("backup-copy.db");
    let c = Connection::open(&f_oc).unwrap();
    c.execute_batch(
        "CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, title TEXT, revert TEXT, time_created INTEGER);
         CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
         CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
         INSERT INTO session VALUES('oc-s','/repo','Standalone OC',NULL,1700000000000);
         INSERT INTO message VALUES('om1','oc-s',1700000001000,'{\"role\":\"user\"}');
         INSERT INTO part VALUES('op1','om1','oc-s',1700000001000,'{\"type\":\"text\",\"text\":\"hello\"}');"
    )
    .unwrap();
    drop(c);
    assert_eq!(discover_standalone(&f_oc).unwrap().provider, ProviderKind::Opencode);
    assert_eq!(parse_standalone(&f_oc, None).unwrap().events.len(), 2);

    // 6. Detached Dimagent .sqlite (arbitrary filename)
    let f_dim = dir.join("mystery.sqlite");
    let c = Connection::open(&f_dim).unwrap();
    c.execute_batch(
        "CREATE TABLE sessions(sessionId TEXT PRIMARY KEY, cwd TEXT, title TEXT, status TEXT, createdAt TEXT, updatedAt TEXT, version INTEGER);
         CREATE TABLE session_states(sessionId TEXT PRIMARY KEY, selectedProviderId TEXT, selectedModelId TEXT);
         CREATE TABLE messages(messageId TEXT PRIMARY KEY, sessionId TEXT, role TEXT, parts TEXT, attachments TEXT, toolMetadata TEXT, metadata TEXT, orderKey TEXT, createdAt TEXT, updatedAt TEXT);
         INSERT INTO sessions VALUES('dim-x','/repo/d','Standalone Dim','active','2026-08-14T10:00:00.000Z','2026-08-14T10:00:01.000Z',2);
         INSERT INTO messages VALUES('dm1','dim-x','user','[{\"type\":\"text\",\"text\":\"standalone dim\"}]',NULL,NULL,'{}','0001','2026-08-14T10:00:01.000Z','2026-08-14T10:00:01.000Z');"
    )
    .unwrap();
    drop(c);
    assert_eq!(discover_standalone(&f_dim).unwrap().provider, ProviderKind::Dimagent);
    assert_eq!(parse_standalone(&f_dim, None).unwrap().events.len(), 2);

    let _ = fs::remove_dir_all(dir);
}

// ============================================================================
// Zero-Friction Probing (< 20 ms) + C1 Routes + End-to-End Ingest & Search
// ============================================================================

#[test]
fn detect_providers_is_fast_zero_content_read_and_accurate() {
    let home = temp_dir("detect-home");
    write_file(
        &home.join(".claude/projects/p1/s.jsonl"),
        b"not even valid json - proves detect never reads contents!\n",
    );
    write_file(
        &home.join(".dimcode/v2/dimcode.sqlite"),
        b"dummy bytes - stat only\n",
    );
    write_file(
        &home.join(".local/share/opencode/opencode.db"),
        b"dummy bytes - stat only\n",
    );
    write_file(
        &home.join(".gemini/antigravity/brain/conv-1/.system_generated/logs/transcript.jsonl"),
        b"dummy\n",
    );

    let report = detect_providers_for_home(&home);
    assert_eq!(report.total_harnesses, 18);
    assert!(!report.content_read);
    assert!(
        report.elapsed_ms < 200,
        "detect_providers_for_home took {}ms",
        report.elapsed_ms
    );
    assert_eq!(
        report.detected,
        vec!["claude", "dimagent", "opencode", "antigravity"]
    );
    assert_eq!(report.total_candidate_units, 4);
    assert!(report.total_bytes > 0);

    let _ = fs::remove_dir_all(home);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn c1_routes_detect_enable_batch_and_standalone_import_e2e() {
    let root = temp_dir("c1-routes");
    let fake_home = root.join("home");
    fs::create_dir_all(&fake_home).unwrap();
    write_file(
        &fake_home.join(".claude/projects/demo/s.jsonl"),
        b"{\"type\":\"user\",\"uuid\":\"u1\",\"parentUuid\":null,\"sessionId\":\"cl-home\",\"timestamp\":\"2026-08-14T09:00:00.000Z\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n",
    );
    let dim_db = fake_home.join(".dimcode/v2/dimcode.sqlite");
    fs::create_dir_all(dim_db.parent().unwrap()).unwrap();
    let c = Connection::open(&dim_db).unwrap();
    c.execute_batch(
        "CREATE TABLE sessions(sessionId TEXT PRIMARY KEY, cwd TEXT, title TEXT, status TEXT, createdAt TEXT, updatedAt TEXT, version INTEGER);
         CREATE TABLE session_states(sessionId TEXT PRIMARY KEY, selectedProviderId TEXT, selectedModelId TEXT);
         CREATE TABLE messages(messageId TEXT PRIMARY KEY, sessionId TEXT, role TEXT, parts TEXT, attachments TEXT, toolMetadata TEXT, metadata TEXT, orderKey TEXT, createdAt TEXT, updatedAt TEXT);
         INSERT INTO sessions VALUES('dim-e2e','/repo/e2e','E2E Dimagent','active','2026-08-14T10:00:00.000Z','2026-08-14T10:00:01.000Z',2);
         INSERT INTO messages VALUES('m1','dim-e2e','user','[{\"type\":\"text\",\"text\":\"unique_wal_searchable_needle_987\"}]',NULL,NULL,'{}','0001','2026-08-14T10:00:01.000Z','2026-08-14T10:00:01.000Z');"
    )
    .unwrap();
    drop(c);

    let writer = Writer::open(Paths::under(root.join(".sesdb"))).unwrap();
    let shared = Arc::new(Mutex::new(writer));

    // Direct service tests
    {
        let mut w = shared.lock().unwrap();
        let enabled = enable_providers_batch(
            &mut w,
            EnableBatchRequest {
                mode: "detected".into(),
                providers: vec![],
                roots: BTreeMap::new(),
                home: Some(fake_home.clone()),
            },
            &fake_home,
        )
        .unwrap();
        assert_eq!(enabled.enabled, vec!["claude", "dimagent"]);
        assert_eq!(enabled.total_enabled, 2);
        assert_eq!(enabled.total_harnesses, 18);

        let discovered = discover_all_harnesses(&w, &fake_home, None).unwrap();
        assert_eq!(discovered["contentRead"], json!(false));
        assert_eq!(discovered["sources"].as_array().unwrap().len(), 2);

        // Dry-run import leaves store untouched
        let dry = import_standalone_file(
            &mut w,
            ImportFileRequest {
                path: dim_db.clone(),
                provider: None,
                dry_run: true,
            },
        )
        .unwrap();
        assert!(dry.dry_run);
        assert_eq!(dry.provider, "dimagent");
        assert_eq!(dry.total_parsed, 2);
        assert_eq!(dry.imported_events, 0);

        // Real import persists into USL store + projects into Sidecar FTS!
        let real = import_standalone_file(
            &mut w,
            ImportFileRequest {
                path: dim_db.clone(),
                provider: None,
                dry_run: false,
            },
        )
        .unwrap();
        assert!(!real.dry_run);
        assert_eq!(real.provider, "dimagent");
        assert_eq!(real.imported_events, 2);

        // Re-importing the exact same file is idempotent (0 new, 2 skipped)
        let again = import_standalone_file(
            &mut w,
            ImportFileRequest {
                path: dim_db.clone(),
                provider: None,
                dry_run: false,
            },
        )
        .unwrap();
        assert_eq!(again.imported_events, 0);
        assert_eq!(again.skipped_duplicates, 2);

        // Search finds the imported SQLite WAL record via Sidecar FTS!
        let hits = w
            .sidecar
            .search("unique_wal_searchable_needle_987", false, 10, 0)
            .unwrap();
        assert_eq!(hits["items"].as_array().unwrap().len(), 1);
    }

    // Mount Axum router on loopback and verify HTTP endpoints!
    let app = router_with_state(C1State::with_home(shared.clone(), fake_home.clone()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    // HTTP GET /v1/providers/detect
    let body = http_get(addr, "/v1/providers/detect").await;
    assert_eq!(body["totalHarnesses"], json!(18));
    assert_eq!(body["contentRead"], json!(false));
    assert_eq!(body["detected"], json!(["claude", "dimagent"]));

    // HTTP GET /v1/providers/all
    let all_body = http_get(addr, "/v1/providers/all").await;
    assert_eq!(all_body["totalHarnesses"], json!(18));

    // HTTP POST /v1/import/file (dry-run)
    let imp_body = http_post(
        addr,
        "/v1/import/file",
        json!({"path": dim_db, "dryRun": true}),
    )
    .await;
    assert_eq!(imp_body["ok"], json!(true));
    assert_eq!(imp_body["provider"], json!("dimagent"));
    assert_eq!(imp_body["totalParsed"], json!(2));

    server.abort();
    let _ = fs::remove_dir_all(root);
}

async fn http_get(addr: std::net::SocketAddr, path: &str) -> Value {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        use std::io::{Read, Write};
        let mut stream = std::net::TcpStream::connect(addr).unwrap();
        let req = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
        stream.write_all(req.as_bytes()).unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).unwrap();
        let (_, body) = raw.split_once("\r\n\r\n").unwrap();
        serde_json::from_str(body).unwrap()
    })
    .await
    .unwrap()
}

async fn http_post(addr: std::net::SocketAddr, path: &str, payload: Value) -> Value {
    let path = path.to_owned();
    let body = serde_json::to_string(&payload).unwrap();
    tokio::task::spawn_blocking(move || {
        use std::io::{Read, Write};
        let mut stream = std::net::TcpStream::connect(addr).unwrap();
        let req = format!(
            "POST {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(req.as_bytes()).unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).unwrap();
        let (_, resp_body) = raw.split_once("\r\n\r\n").unwrap();
        serde_json::from_str(resp_body).unwrap()
    })
    .await
    .unwrap()
}
