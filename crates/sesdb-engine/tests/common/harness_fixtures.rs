//! Shared native fixture builders for adapter and daemon integration tests.
use rusqlite::Connection;
use serde_json::json;
use std::{
    fs,
    path::{Path, PathBuf},
};
fn write_file(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}
fn compress_zstd(bytes: &[u8]) -> Vec<u8> {
    zstd::stream::encode_all(bytes, 1).unwrap()
}
pub fn opencode(dir: &Path) {
    let v1_path = dir.join("opencode-v1.db");
    let conn1 = Connection::open(&v1_path).unwrap();
    conn1
        .execute_batch(
            "CREATE TABLE sessions(id TEXT PRIMARY KEY, directory TEXT, title TEXT, revert_message_id TEXT, created_at INTEGER);
             CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, parts TEXT, reverted INTEGER, created_at INTEGER);
             INSERT INTO sessions VALUES('oc-v1','/repo/oc1','OpenCode V1',NULL,1700000000000);
             INSERT INTO messages VALUES('vm1','oc-v1','user','[{\"type\":\"text\",\"text\":\"v1 hi\"}]',0,1700000001000);
             INSERT INTO messages VALUES('vm2','oc-v1','assistant','[{\"type\":\"text\",\"text\":\"v1 reverted\"}]',1,1700000002000);"
        )
        .unwrap();
    drop(conn1);
}
pub fn copilot(dir: &Path) {
    let chat_json = dir.join("ws1/chatSessions/s1.json");
    write_file(
        &chat_json,
        serde_json::to_vec(&json!({
            "sessionId": "cp-json-1",
            "customTitle": "Fix auth",
            "requesterUsername": "dev",
            "responderUsername": "GitHub Copilot",
            "creationDate": 1700000000000u64,
            "requests": [{
                "requestId": "req-1",
                "timestamp": 1700000001000u64,
                "message": {"text": "why 401?"},
                "response": [{"value": "check bearer header"}]
            }]
        }))
        .unwrap()
        .as_slice(),
    );
}
pub fn devin(dir: &Path) -> PathBuf {
    let devin_dir = dir.join("devin");
    fs::create_dir_all(&devin_dir).unwrap();
    let devin_db = devin_dir.join("sessions.db");
    let c = Connection::open(&devin_db).unwrap();
    c.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE sessions(id TEXT PRIMARY KEY, cwd TEXT, title TEXT, head_id TEXT, created_at INTEGER);
         CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, parent_id TEXT, role TEXT, content TEXT, created_at INTEGER);
         INSERT INTO sessions VALUES('dev-1','/repo/devin','Devin task','n3',1700000000000);
         INSERT INTO messages VALUES('n1','dev-1',NULL,'user','start',1700000001000);
         INSERT INTO messages VALUES('n2_dead','dev-1','n1','assistant','rewound attempt',1700000002000);
         INSERT INTO messages VALUES('n3','dev-1','n1','assistant','active final',1700000003000);"
    )
    .unwrap();
    drop(c);

    devin_dir
}
pub fn hermes(dir: &Path) -> PathBuf {
    let hermes_dir = dir.join("hermes");
    fs::create_dir_all(&hermes_dir).unwrap();
    let hermes_db = hermes_dir.join("state.db");
    let c = Connection::open(&hermes_db).unwrap();
    c.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE sessions(id TEXT PRIMARY KEY, cwd TEXT, title TEXT, model TEXT, created_at INTEGER);
         CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, compacted INTEGER, reverted INTEGER, timestamp INTEGER);
         CREATE TABLE compactions(id TEXT PRIMARY KEY, session_id TEXT, summary TEXT, created_at INTEGER);
         INSERT INTO sessions VALUES('her-1','/repo/hermes','Hermes run','gpt-5',1700000000000);
         INSERT INTO messages VALUES('hm1','her-1','user','old msg',1,0,1700000001000);
         INSERT INTO messages VALUES('hm2','her-1','assistant','current msg',0,0,1700000002000);
         INSERT INTO compactions VALUES('cmp-1','her-1','compacted summary',1700000001500);"
    )
    .unwrap();
    drop(c);

    hermes_dir
}
pub fn kiro(dir: &Path) -> PathBuf {
    let kiro_dir = dir.join("kiro");
    write_file(
        &kiro_dir.join("sessions/k1.json"),
        serde_json::to_vec(&json!({
            "conversation_id": "kiro-json-1",
            "cwd": "/repo/kiro",
            "title": "Kiro JSON",
            "messages": [{"id": "km1", "role": "user", "content": "hi kiro"}]
        }))
        .unwrap()
        .as_slice(),
    );
    let kiro_db = kiro_dir.join("kiro-cli/data.sqlite3");
    fs::create_dir_all(kiro_db.parent().unwrap()).unwrap();
    let c = Connection::open(&kiro_db).unwrap();
    c.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE conversations_v2(key TEXT, conversation_id TEXT, value TEXT, created_at INTEGER);
         INSERT INTO conversations_v2 VALUES('/repo/kiro-cli','kiro-sql-1','{\"conversation_id\":\"kiro-sql-1\",\"history\":[{\"user\":{\"content\":\"explain\"},\"assistant\":{\"content\":\"explained\"}}]}',1700000000000);"
    )
    .unwrap();
    drop(c);

    kiro_dir
}
pub fn zcode(dir: &Path) -> PathBuf {
    let zcode_dir = dir.join("zcode");
    fs::create_dir_all(&zcode_dir).unwrap();
    let zcode_db = zcode_dir.join("db.sqlite");
    let c = Connection::open(&zcode_db).unwrap();
    c.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE sessions(id TEXT PRIMARY KEY, cwd TEXT, title TEXT, head_message_id TEXT, created_at INTEGER);
         CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, parent_id TEXT, role TEXT, content TEXT, rewound INTEGER, created_at INTEGER);
         INSERT INTO sessions VALUES('zc-1','/repo/zcode','ZCode session','zm2',1700000000000);
         INSERT INTO messages VALUES('zm1','zc-1',NULL,'user','prompt',0,1700000001000);
         INSERT INTO messages VALUES('zm_old','zc-1','zm1','assistant','rewound',1,1700000002000);
         INSERT INTO messages VALUES('zm2','zc-1','zm1','assistant','kept',0,1700000003000);"
    )
    .unwrap();
    drop(c);

    zcode_dir
}
pub fn minimax(dir: &Path) {
    let mm_dir = dir.join("minimax/sess-1");
    write_file(
        &mm_dir.join("session.jsonl"),
        b"{\"sessionId\":\"mm-1\",\"id\":\"e1\",\"role\":\"user\",\"timestamp\":1700000001000,\"content\":\"build\"}\n",
    );
    let snap_payload = serde_json::to_vec(&json!({
        "sessionId": "mm-1",
        "messages": [{"id": "snap-1", "role": "assistant", "content": "pre-compact snapshot"}]
    }))
    .unwrap();
    write_file(
        &mm_dir.join("snapshots/s0.json.zst"),
        &compress_zstd(&snap_payload),
    );
    let mm_db = mm_dir.join("metadata.sqlite");
    let c = Connection::open(&mm_db).unwrap();
    c.execute_batch(
        "CREATE TABLE session_metadata(session_id TEXT PRIMARY KEY, cwd TEXT, title TEXT, created_at INTEGER);
         INSERT INTO session_metadata VALUES('mm-1','/repo/minimax','MiniMax task',1700000000000);"
    )
    .unwrap();
    drop(c);
}
pub fn antigravity(dir: &Path) -> PathBuf {
    let agy_root = dir.join("agy/brain");
    write_file(
        &agy_root.join("conv-abc-123/.system_generated/logs/transcript.jsonl"),
        b"{\"stepId\":\"s1\",\"role\":\"user\",\"timestamp\":\"2026-08-14T10:00:00.000Z\",\"content\":\"hi agy\"}\n",
    );
    agy_root
}
pub fn antigravity_cli(dir: &Path) -> PathBuf {
    let agy_cli_root = dir.join("antigravity-cli");
    write_file(
        &agy_cli_root.join("run.jsonl"),
        b"{\"harness\":\"antigravity-cli\",\"sessionId\":\"acli-1\",\"id\":\"m1\",\"role\":\"user\",\"timestamp\":1700000001000,\"text\":\"cli prompt\"}\n",
    );
    agy_cli_root
}
pub fn codexhost_antigravity(dir: &Path) -> PathBuf {
    let ch_root = dir.join("codexhost-antigravity");
    write_file(
        &ch_root.join("host.jsonl"),
        b"{\"harness\":\"codexhost-antigravity\",\"sessionId\":\"ch-1\",\"id\":\"m1\",\"role\":\"assistant\",\"timestamp\":1700000002000,\"text\":\"hosted\"}\n",
    );
    ch_root
}
pub fn omp(dir: &Path) -> PathBuf {
    let omp_root = dir.join("omp");
    let omp_log = concat!(
        "{\"type\":\"session\",\"harness\":\"omp\",\"id\":\"omp-1\",\"cwd\":\"/repo/omp\",\"timestamp\":\"2026-08-14T11:00:00.000Z\"}\n",
        "{\"type\":\"message\",\"id\":\"o1\",\"parentId\":null,\"timestamp\":\"2026-08-14T11:00:01.000Z\",\"message\":{\"role\":\"user\",\"content\":\"start\"}}\n",
        "{\"type\":\"message\",\"id\":\"o2_dead\",\"parentId\":\"o1\",\"timestamp\":\"2026-08-14T11:00:02.000Z\",\"message\":{\"role\":\"assistant\",\"content\":\"branch A\"}}\n",
        "{\"type\":\"message\",\"id\":\"o2_live\",\"parentId\":\"o1\",\"timestamp\":\"2026-08-14T11:00:03.000Z\",\"message\":{\"role\":\"assistant\",\"content\":\"branch B\"}}\n"
    );
    write_file(&omp_root.join("omp.jsonl"), omp_log.as_bytes());
    omp_root
}
