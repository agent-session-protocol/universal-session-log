//! Live HTTP tests use a writer barrier, independent WAL snapshots and a temporary HOME.
#[path = "common/harness_fixtures.rs"]
mod fixtures;
use serde_json::{json, Value};
use sesdb_engine::{
    daemon::{self, Descriptor, Writer},
    model::*,
    provider::ProviderKind,
    read_service,
    remote_sync::RemoteSyncNode,
    Paths,
};
use std::{
    fs,
    io::{Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    sync::{Arc, Barrier},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
fn temp() -> PathBuf {
    let p = std::env::temp_dir().join(format!(
        "usl-w2-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&p).unwrap();
    p
}
fn http(d: &Descriptor, path: &str, body: Value) -> Value {
    let authority = d.base_url.strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(authority).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(4)))
        .unwrap();
    let method = if body.is_null() { "GET" } else { "POST" };
    let data = if body.is_null() {
        String::new()
    } else {
        body.to_string()
    };
    write!(stream,"{method} {path} HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",d.token,data.len()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let (headers, body) = response.split_once("\r\n\r\n").unwrap();
    assert!(headers.starts_with("HTTP/1.1 200"), "{path} {response}");
    serde_json::from_str(body).unwrap()
}
fn import(id: &str, text: &str) -> Value {
    json!({"format":"canonical","provider":"claude","sessionId":id,"project":"integration","events":[{"type":"message.created","timestampMs":500,"payload":{"text":text}}]})
}
fn search(d: &Descriptor, q: &str, exact: bool) -> Value {
    http(
        d,
        "/v1/query/execute",
        json!({"apiVersion":"query.usl.dev/v1","query":{"sessionql":"from events | search text $q | sort by timestampMs asc"},"parameters":{"q":q},"freshness":{"kind":"indexed"},"exact":exact}),
    )
}
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn daemon_detached_import_recall_and_frozen_reads() {
    let root = temp();
    let paths = Paths::under(root.join("home"));
    let (reads, writes) = read_service::start(Writer::open(paths.clone()).unwrap()).unwrap();
    let node = RemoteSyncNode::from_daemon(reads.clone(), writes.clone(), "W2").unwrap();
    let d = daemon::serve(reads.clone(), writes.clone()).await.unwrap();
    assert_eq!(
        http(&d, "/capabilities", Value::Null)["providers"]
            .as_array()
            .unwrap()
            .len(),
        18
    );
    assert_eq!(
        search(&d, "no_match", false)["emptyReason"],
        "no_providers_enabled"
    );
    let f = root.join("detached.jsonl");
    fs::write(&f,r#"{"type":"user","uuid":"u1","parentUuid":null,"sessionId":"offline","timestamp":"2026-08-14T09:00:00.000Z","message":{"role":"user","content":"detachedmarker"}}
"#).unwrap();
    let file = http(&d, "/v1/import/file", json!({"path":f,"provider":"claude"}));
    assert_eq!(file["importedEvents"], 1);
    let mut a = import("A", "SQLite 处理死锁 堆栈 锁争 鉴权 ＡＢＣ");
    a["rawEvidence"] = json!({"text":"raw","byteLength":3});
    a["nativeSessionId"] = json!("A");
    let start = reads.snapshot().log.next_seq;
    let mut dry = a.clone();
    dry["dryRun"] = json!(true);
    assert_eq!(http(&d, "/v1/import/events", dry)["asOfSeq"], start);
    let first = http(&d, "/v1/import/events", a.clone());
    assert_eq!(first["importedEvents"], 1);
    assert_eq!(http(&d, "/v1/import/events", a)["skippedDuplicates"], 1);
    let pair = reads.snapshot().log.scan_frames_from(start, 3).unwrap();
    assert_eq!(
        pair.iter().map(|r| r.kind).collect::<Vec<_>>(),
        [KIND_EVIDENCE, KIND_CANONICAL_EVENT, KIND_SOURCE_CHECKPOINT]
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&pair[2].body).unwrap()["tracking"],
        "detached"
    );
    assert_eq!(
        serde_json::from_slice::<NativeEvidence>(&pair[0].body)
            .unwrap()
            .raw,
        b"raw"
    );
    let second = http(
        &d,
        "/v1/import/events",
        import("B", "SQLite 死锁 invokingnonce"),
    );
    for (q, n) in [
        ("锁", 2),
        ("死锁", 2),
        ("堆栈", 1),
        ("锁争", 1),
        ("鉴权", 1),
        ("SQLite 死锁", 2),
        ("abc", 1),
    ] {
        let r = search(&d, q, false);
        assert_eq!(r["rows"].as_array().unwrap().len(), n, "{q}: {r}");
        assert!(r["rows"][0]["searchText"].is_string());
        assert_eq!(r["diagnostics"]["partial"], false);
        if q.chars().count() < 3 {
            assert_eq!(r["diagnostics"]["ftsStrategy"], "events_fts_cjk2");
        }
    }
    assert_eq!(
        search(&d, "SQLite 死锁", true)["rows"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let sql = http(
        &d,
        "/v1/sql/sandbox",
        json!({"sql":"SELECT provider,session_id,event_type,json_extract(event_json,'$.payload.text') FROM events WHERE seq=?1","params":[start+1]}),
    );
    assert_eq!(sql["rows"][0][1], first["sessionIds"][0]);
    assert!(sql["rows"][0][3].as_str().unwrap().contains("堆栈"));
    let page = http(&d, "/search?q=sqlite&limit=1", Value::Null);
    let next = http(
        &d,
        &format!(
            "/search?q=sqlite&limit=1&cursor={}",
            page["nextCursor"].as_str().unwrap()
        ),
        Value::Null,
    );
    assert_ne!(page["items"][0]["eventId"], next["items"][0]["eventId"]);
    assert_eq!(next["items"].as_array().unwrap().len(), 1);
    let named = http(
        &d,
        "/v1/sql/sandbox",
        json!({"sql":"SELECT :x AS first, :x AS again, @y AS last","namedParams":{"x":"w2","y":5}}),
    );
    assert_eq!(named["rows"][0], json!(["w2", "w2", 5]));
    let filtered = http(
        &d,
        &format!(
            "/search?q=sqlite&freshness=wait&timeoutMs=1000&excludeSessionId={}",
            first["sessionIds"][0].as_str().unwrap()
        ),
        Value::Null,
    );
    assert_eq!(filtered["items"].as_array().unwrap().len(), 1);
    for (text, approve, revoke) in [
        ("死锁 approved", true, false),
        ("死锁 revoked", true, true),
        ("死锁 candidate", false, false),
    ] {
        let m = http(
            &d,
            "/memory/candidates",
            json!({"content":text,"scope":{"project":"integration"},"evidenceSeqs":[start]}),
        );
        let id = m["id"].as_str().unwrap();
        if approve {
            http(
                &d,
                &format!("/memory/{id}/approve"),
                json!({"expectedRevision":1}),
            );
        }
        if revoke {
            http(
                &d,
                &format!("/memory/{id}/revoke"),
                json!({"expectedRevision":2}),
            );
        }
    }
    let disabled = root.join("empty");
    fs::create_dir_all(&disabled).unwrap();
    fs::remove_file(f).unwrap();
    let batch = http(
        &d,
        "/v1/providers/enable-batch",
        json!({"mode":"explicit","providers":["claude"],"roots":{"claude":[disabled]},"reconcile":true}),
    );
    assert_eq!(batch["reconciled"], true);
    assert_eq!(batch["reconcile"]["events"], 0);
    tokio::time::sleep(Duration::from_millis(5100)).await;
    http(&d, "/index/reconcile", json!({}));
    assert_eq!(
        search(&d, "detachedmarker", false)["rows"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let before = reads.snapshot();
    let barrier = Arc::new(Barrier::new(2));
    let b = barrier.clone();
    let (release, wait) = std::sync::mpsc::channel();
    let t = std::thread::spawn(move || {
        writes.call(move |_| {
            b.wait();
            let _ = wait.recv_timeout(Duration::from_secs(20));
            Ok(())
        })
    });
    barrier.wait();
    assert_eq!(http(&d, "/health", Value::Null)["busy"], true);
    for path in [
        "/index/status",
        "/providers",
        "/sessions",
        "/search?q=SQLite",
        "/memory",
        "/v1/providers/all",
    ] {
        http(&d, path, Value::Null);
    }
    assert_eq!(
        search(&d, "死锁", false)["rows"].as_array().unwrap().len(),
        2
    );
    http(
        &d,
        "/v1/sql/sandbox",
        json!({"sql":"SELECT count(*) FROM sessions"}),
    );
    http(
        &d,
        "/v1/batch",
        json!({"queries":[{"name":"size","kind":"sql","sql":"SELECT count(*) FROM events"}]}),
    );
    http(&d, "/v1/analytics/overview", json!({}));
    http(&d, &format!("/evidence/{start}"), Value::Null);
    let r = http(
        &d,
        "/v1/recall",
        json!({"query":"死锁","invokingNonce":"invokingnonce"}),
    );
    assert_eq!(r["query"]["mode"], "all");
    assert!(r["asOf"]["generation"].is_string());
    assert_eq!(r["sessions"].as_array().unwrap().len(), 1, "{r}");
    assert_eq!(r["sessions"][0]["sessionId"], first["sessionIds"][0]);
    assert_eq!(r["memories"].as_array().unwrap().len(), 1);
    assert_eq!(r["memories"][0]["content"], "死锁 approved");
    let r = http(
        &d,
        "/v1/recall",
        json!({"query":"死锁","excludeSessionId":first["sessionIds"][0]}),
    );
    assert_eq!(r["sessions"][0]["sessionId"], second["sessionIds"][0]);
    assert_eq!(r["memories"], json!([]));
    assert_eq!(node.status_snapshot()["serverNextSeq"], before.log.next_seq);
    assert_eq!(node.read_pool.meta().unwrap().1, before.log.next_seq);
    assert!(reads.busy());
    release.send(()).unwrap();
    t.join().unwrap().unwrap();
    let r = usl_core::Record::new(pair[0].session_id, 0x42, 100, vec![1, 2]);
    assert_eq!(
        node.append_local_records(vec![r]).unwrap(),
        vec![before.log.next_seq]
    );
    assert_eq!(reads.snapshot().log.next_seq, before.log.next_seq + 1);
    let old = before.pool.current_path();
    http(&d, "/index/rebuild", json!({}));
    assert!(old.exists());
    drop(before);
    assert!(!old.exists());
    assert_eq!(
        node.read_pool.meta().unwrap().0,
        reads.snapshot().status.generation
    );
    assert_eq!(
        search(&d, "鉴权", false)["rows"].as_array().unwrap().len(),
        1
    );
    http(&d, "/daemon/stop", json!({}));
    drop(node);
    drop(reads);
    let _ = fs::remove_dir_all(root);
}

fn create_pi_corpus(root: &Path, sessions: usize) -> PathBuf {
    let fixture_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/providers/pi/session.jsonl");
    let source = fs::read_to_string(&fixture_path).expect("read pi fixture");
    let lines: Vec<&str> = source.trim_end().lines().collect();
    let template = format!("{}\n{}\n", lines[0], lines[3]);

    let corpus_dir = root.join("pi-corpus");
    fs::create_dir_all(&corpus_dir).unwrap();

    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8);
    let chunk = sessions.div_ceil(workers);
    std::thread::scope(|scope| {
        for w in 0..workers {
            let start = w * chunk;
            let end = (start + chunk).min(sessions);
            if start >= end {
                continue;
            }
            let dir = &corpus_dir;
            let tmpl = &template;
            scope.spawn(move || {
                for index in start..end {
                    let id = format!("i0-pi-{index:08}");
                    let content = tmpl.replace("019fff74-b539-7a7d-90c9-ad8895912e04", &id);
                    fs::write(dir.join(format!("{id}.jsonl")), content).unwrap();
                }
            });
        }
    });
    corpus_dir
}

fn file_size_or_zero(path: &Path) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

#[test]
fn all_harnesses_binary_snapshots_dedup_and_watch() {
    let root = temp();
    let mut w = Writer::open(Paths::under(root.join("home"))).unwrap();
    assert_eq!(w.config.providers.len(), 18);
    assert!(w.config.providers.values().all(|v| !v.enabled));
    let mut hints = Vec::new();
    for k in ProviderKind::ALL_HARNESSES {
        let dir = root.join(k.name());
        fs::create_dir_all(&dir).unwrap();
        w.enable(k, Some(dir.clone())).unwrap();
        hints.push(dir);
    }
    w.config
        .providers
        .get_mut("ds-bot")
        .unwrap()
        .roots
        .push(root.join("deepseek"));
    fixtures::opencode(&root.join("opencode"));
    fixtures::copilot(&root.join("copilot"));
    fixtures::devin(&root);
    fixtures::hermes(&root);
    fixtures::kiro(&root);
    fixtures::zcode(&root);
    fixtures::minimax(&root);
    fixtures::antigravity(&root.join("antigravity"));
    fixtures::antigravity_cli(&root);
    fixtures::codexhost_antigravity(&root);
    fixtures::omp(&root);
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/providers");
    for path in [
        "pi/session.jsonl",
        "claude/session.jsonl",
        "kimi/state.json",
        "kimi/agents/main/wire.jsonl",
        "kimi/agents/agent-0/wire.jsonl",
        "deepseek/session.jsonl.zstd",
    ] {
        let out = root.join(path);
        fs::create_dir_all(out.parent().unwrap()).unwrap();
        fs::copy(src.join(path), out).unwrap();
    }
    let dir = root.join("dimagent");
    let db_path = dir.join("dimcode.sqlite");
    let conn = rusqlite::Connection::open(&db_path).unwrap();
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
    let raw = concat!(
        "{\"timestamp\":\"2026-08-14T10:00:00.000Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"cx-sub-1\",\"cwd\":\"/repo/codex\",\"thread_id\":\"thr-child\",\"source\":{\"subagent\":{\"thread_spawn\":{\"parent_thread_id\":\"thr-parent\",\"depth\":2}}}}}\n",
        "{\"timestamp\":\"2026-08-14T10:00:01.000Z\",\"type\":\"turn_context\",\"payload\":{\"cwd\":\"/repo/codex\",\"model\":\"o3\"}}\n",
        "{\"timestamp\":\"2026-08-14T10:00:02.000Z\",\"type\":\"response_item\",\"payload\":{\"type\":\"reasoning\",\"id\":\"r1\",\"encrypted_content\":\"ENC_OPAQUE_BLOB_12345==\"}}\n",
        "{\"timestamp\":\"2026-08-14T10:00:03.000Z\",\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"id\":\"m1\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"w2zstmarker\"}]}}\n"
    );

    let zst = root.join("codex/rollout-w2.jsonl.zst");
    let bytes = zstd::stream::encode_all(raw.as_bytes(), 1).unwrap();
    fs::write(&zst, &bytes).unwrap();
    fs::write(root.join("deepseek/dsh.jsonl"),b"{\"type\":\"session\",\"version\":3,\"id\":\"dsh-1\",\"createdAt\":\"2026-08-14T12:00:00.000Z\"}\n").unwrap();
    fs::write(root.join("ds-bot/bot.jsonl"),b"{\"type\":\"bot/message\",\"sessionId\":\"bot-1\",\"id\":\"b1\",\"channel\":\"slack\",\"timestamp\":1700000001000,\"text\":\"hello bot\"}\n").unwrap();
    let sources = w.discover(None).unwrap();
    assert_eq!(
        sources["sources"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["provider"] == "ds-bot")
            .count(),
        1
    );
    let result = w.reconcile(None).unwrap();
    assert_eq!(result["errors"], json!([]), "{result}");
    assert_eq!(result["commitBatches"], 1);
    let records = w.store.scan_all(0).unwrap();
    let providers: std::collections::BTreeSet<_> = records
        .iter()
        .filter(|r| r.kind == KIND_CANONICAL_EVENT)
        .map(|r| {
            serde_json::from_slice::<CanonicalEventBody>(&r.body)
                .unwrap()
                .provider
        })
        .collect();
    for kind in ProviderKind::ALL_HARNESSES {
        assert!(
            providers.contains(kind.name()),
            "missing {} from {providers:?}",
            kind.name()
        );
    }
    assert_eq!(
        w.sidecar.search("check wal", false, 10, 0).unwrap()["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        w.sidecar.search("w2zstmarker", false, 10, 0).unwrap()["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let tick = w.watch_tick(hints).unwrap();
    assert_eq!(tick["errors"], json!([]));
    assert_eq!(tick["events"], 0);
    assert_eq!(tick["sources"], result["sources"]);
    conn.execute("UPDATE messages SET parts='[{\"type\":\"text\",\"text\":\"walupdate\"}]' WHERE messageId='m1'",[]).unwrap();
    let wal = dir.join("dimcode.sqlite-wal");
    assert!(w.watch_tick(vec![wal]).unwrap()["events"].as_u64().unwrap() > 0);
    assert_eq!(
        w.sidecar.search("walupdate", false, 10, 0).unwrap()["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let update = raw.replace("w2zstmarker", "zstupdate");
    fs::write(
        &zst,
        zstd::stream::encode_all(update.as_bytes(), 1).unwrap(),
    )
    .unwrap();
    assert_eq!(w.watch_tick(vec![zst]).unwrap()["events"], 2);
    assert_eq!(
        w.sidecar.search("zstupdate", false, 10, 0).unwrap()["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    drop(conn);
    drop(w);
    fs::remove_dir_all(root).unwrap();
}

fn disk(path: &Path) -> u64 {
    file_size_or_zero(path)
        + file_size_or_zero(&PathBuf::from(format!("{}-wal", path.display())))
        + file_size_or_zero(&PathBuf::from(format!("{}-shm", path.display())))
}
#[test]
fn ten_thousand_sessions_single_group_storage_and_cjk() {
    let root = temp();
    let corpus = create_pi_corpus(&root, 10_000);
    let first = corpus.join("i0-pi-00000000.jsonl");
    fs::write(
        &first,
        fs::read_to_string(&first)
            .unwrap()
            .replace("hello agent", "SQLite 死锁 堆栈 锁争 鉴权"),
    )
    .unwrap();
    let mut w = Writer::open(Paths::under(root.join("home"))).unwrap();
    w.enable(ProviderKind::Pi, Some(corpus)).unwrap();
    let result = w.reconcile(None).unwrap();
    assert_eq!(result["commitBatches"], 1);
    assert_eq!(result["events"], 20_000);
    let (r, h) = read_service::start(w).unwrap();
    let p = r.snapshot();
    let bytes = disk(&p.pool.current_path());
    let l1 = file_size_or_zero(&r.paths.log);
    eprintln!(
        "[W2 10k] L1={l1}, SQLite+WAL+SHM={bytes}, total={}",
        l1 + bytes
    );
    assert!(l1 + bytes < 14_000_000);
    let db = p.pool.acquire().unwrap();
    for q in ["锁", "死锁", "鉴权", "锁争", "堆栈"] {
        let mut micros = Vec::new();
        for _ in 0..25 {
            use sesdb_engine::query_engine::*;
            let req:QueryRequest=serde_json::from_value(json!({"apiVersion":"query.usl.dev/v1","query":{"sessionql":"from events | search text $q | sort by timestampMs asc, eventId asc"},"parameters":{"q":q},"freshness":{"kind":"indexed"}})).unwrap();
            let t = Instant::now();
            let v = execute_on_connection(
                req,
                &db,
                ExecutionContext {
                    secret: b"test",
                    authorization_hash: "test",
                    generation: p.status.generation,
                    built_through_seq: p.log.next_seq,
                    committed_seq: p.log.next_seq,
                    now_ms: 1,
                },
                false,
            )
            .unwrap();
            micros.push(t.elapsed().as_micros());
            assert_eq!(v["diagnostics"]["partial"], false);
            assert_eq!(v["diagnostics"]["ftsStrategy"], "events_fts_cjk2");
            assert_eq!(v["rows"].as_array().unwrap().len(), 1);
        }
        micros.sort_unstable();
        eprintln!("[W2 10k] {q} p50={}us p95={}us", micros[12], micros[23]);
    }
    drop(db);
    drop(p);
    drop(h);
    drop(r);
    let _ = fs::remove_dir_all(root);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fifty_wal_deltas_keep_one_generation() {
    let root = temp();
    let corpus = create_pi_corpus(&root, 100);
    let mut w = Writer::open(Paths::under(root.join("home"))).unwrap();
    w.enable(ProviderKind::Pi, Some(corpus.clone())).unwrap();
    assert_eq!(w.reconcile(None).unwrap()["commitBatches"], 1);
    let (r, h) = read_service::start(w).unwrap();
    let d = daemon::serve(r.clone(), h).await.unwrap();
    let p = r.snapshot();
    let db = p.pool.acquire().unwrap();
    let count = |db: &rusqlite::Connection| {
        db.query_row("SELECT count(*) FROM events", [], |r| r.get::<_, u64>(0))
            .unwrap()
    };
    assert_eq!(count(&db), 200);
    let mut timings = Vec::new();
    for i in 0..50 {
        let mark = format!("marker{i:04} 锁争");
        let t = Instant::now();
        let v = http(&d, "/v1/import/events", import("delta", &mark));
        assert_eq!(v["importedEvents"], 1);
        assert_eq!(v["generation"], p.status.generation.to_string());
        assert_eq!(
            search(&d, &mark, false)["rows"].as_array().unwrap().len(),
            1
        );
        timings.push(t.elapsed().as_millis());
    }
    assert_eq!(count(&db), 200);
    drop(db);
    let current = r.snapshot();
    let path = current.pool.current_path();
    assert_eq!(count(&current.pool.acquire().unwrap()), 250);
    assert_eq!(
        current.pool.meta().unwrap(),
        (p.status.generation, current.log.next_seq)
    );
    for kind in ["structured", "analytics", "lineage", "fulltext"] {
        let dir = r.paths.home.join("indexes").join(kind).join("generations");
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
    }
    let used = disk(&path);
    timings.sort_unstable();
    eprintln!(
        "[W2 100] 50 HTTP commits + search p95={}ms disk={used}",
        timings[47]
    );
    assert!(used < 5 * 1024 * 1024);
    let file = corpus.join("i0-pi-00000001.jsonl");
    let mut f = fs::OpenOptions::new().append(true).open(file).unwrap();
    let mut live = Vec::new();
    for i in 0..20 {
        let start = Instant::now();
        let mark = format!("livewatch{i:03}");
        writeln!(f,"{}",json!({"type":"message","id":mark,"timestamp":"2026-08-14T08:47:49.000Z","message":{"role":"user","content":[{"type":"text","text":mark}]}})).unwrap();
        while search(&d, &mark, false)["rows"]
            .as_array()
            .unwrap()
            .is_empty()
        {
            assert!(
                start.elapsed() < Duration::from_secs(3),
                "no watcher update"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        live.push(start.elapsed().as_millis());
    }
    live.sort_unstable();
    eprintln!(
        "[W2 watcher] 20 file appends p50={}ms p95={}ms",
        live[10], live[18]
    );
    http(&d, "/daemon/stop", json!({}));
    let _ = fs::remove_dir_all(root);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn w2c_covering_join_opaque_invariance_and_synchronous_gc() {
    let root = temp();
    let (r, h) =
        read_service::start(Writer::open(Paths::under(root.join("home"))).unwrap()).unwrap();
    let d = daemon::serve(r.clone(), h).await.unwrap();
    let mut request = import("opaque", "visible");
    let opaque = json!({"text":"visible","signature":"claudeopaque","encrypted_content":"codexopaque",
        "thoughtSignature":"thoughtopaque","thinking":{"type":"redacted_thinking","data":"redactedopaque"},
        "document":{"data":"ordinarydata"}});
    request["events"][0]["payload"] = opaque.clone();
    http(&d, "/v1/import/events", request);
    let dir = r.paths.home.join("indexes/structured/generations");
    for _ in 0..2 {
        let version = http(&d, "/index/rebuild", json!({}));
        let generations: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|f| f.unwrap().file_name().into_string().unwrap())
            .collect();
        eprintln!("[W2C] immediate generations {generations:?}");
        assert_eq!(
            generations,
            [version["generation"].as_u64().unwrap().to_string()]
        );
        let data = http(
            &d,
            "/v1/sql/sandbox",
            json!({"sql":"SELECT search_text,event_json FROM events"}),
        );
        let text = data["rows"][0][0].as_str().unwrap();
        assert!(
            !text.contains("opaque") && text.contains("ordinarydata"),
            "{text}"
        );
        let event: Value = serde_json::from_str(data["rows"][0][1].as_str().unwrap()).unwrap();
        assert_eq!(event["payload"], opaque);
        for what in ["e.event_id", "*"] {
            let sql=format!("SELECT s.project, COUNT({what}) FROM sessions s JOIN events e ON e.session_id = s.session_id GROUP BY s.project");
            let plan = http(
                &d,
                "/v1/sql/sandbox",
                json!({"sql":format!("EXPLAIN QUERY PLAN {sql}")}),
            )["rows"]
                .to_string();
            eprintln!("[W2C] count({what}) {plan}");
            assert!(
                plan.contains("USING COVERING INDEX idx_events_session_active_seq")
                    && !plan.contains("AUTOMATIC")
                    && !plan.contains("SCAN e"),
                "{plan}"
            );
            assert_eq!(
                http(&d, "/v1/sql/sandbox", json!({"sql":sql}))["rows"][0][1],
                1
            );
        }
    }
    let lease = r.snapshot();
    let old = lease.pool.current_path();
    http(&d, "/index/rebuild", json!({}));
    assert!(old.exists());
    drop(lease);
    assert!(!old.exists());
    http(&d, "/daemon/stop", json!({}));
    drop(r);
    // Stop acknowledges the request before the asynchronous server and writer
    // have closed their SQLite handles. Windows forbids unlinking open files.
    #[cfg(windows)]
    {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match fs::remove_dir_all(&root) {
                Ok(()) => return,
                Err(e)
                    if matches!(e.raw_os_error(), Some(5 | 32 | 145))
                        && Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Err(e) => panic!("fixture cleanup failed after daemon shutdown: {e}"),
            }
        }
    }
    #[cfg(not(windows))]
    fs::remove_dir_all(root).unwrap();
}
