//! Real loopback HTTP, isolated storage, no workstation providers.
use serde_json::{json, Value};
use sesdb_engine::{daemon::Descriptor, Paths};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::Arc,
    time::{Duration, Instant},
};

struct Home(PathBuf);
impl Home {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "sesdb-ui-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
struct Daemon {
    child: Child,
    home: Home,
    host: String,
    owner: String,
    csrf: String,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Daemon {
    fn start() -> Self {
        let home = Home::new();
        let child = Command::new(env!("CARGO_BIN_EXE_sesdbd"))
            .env("SESDB_HOME", &home.0)
            .env("HOME", &home.0)
            .env("SESDB_HARDWARE_FINGERPRINT_OVERRIDE", "ui-test-local")
            .env_remove("SESDB_REMOTE_BIND")
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut d = Self {
            child,
            home,
            host: String::new(),
            owner: String::new(),
            csrf: String::new(),
        };
        let start = Instant::now();
        let descriptor: Descriptor = loop {
            if let Ok(data) = std::fs::read(d.home.0.join("run/daemon.json")) {
                if let Ok(v) = serde_json::from_slice(&data) {
                    break v;
                }
            }
            assert!(
                start.elapsed() < Duration::from_secs(10) && d.child.try_wait().unwrap().is_none()
            );
            std::thread::sleep(Duration::from_millis(15));
        };
        d.host = descriptor
            .base_url
            .strip_prefix("http://")
            .unwrap()
            .to_string();
        d.owner = descriptor.token;
        let (_, r) = d.raw(
            "GET",
            "/v1/ui/bootstrap",
            &d.host,
            &format!("Authorization: Bearer {}\r\n", d.owner),
            Value::Null,
        );
        d.csrf = r["csrfToken"].as_str().expect("bootstrap token").to_owned();
        d
    }

    fn raw(
        &self,
        method: &str,
        path: &str,
        host: &str,
        headers: &str,
        body: Value,
    ) -> (u16, Value) {
        let mut stream = TcpStream::connect(&self.host).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let s = if body.is_null() {
            String::new()
        } else {
            body.to_string()
        };
        // A rejected POST can finish before the server consumes its body.
        // Send headers and body together, then read the declared response
        // length. Waiting for EOF can report a reset after a complete reply.
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host}\r\n{headers}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{s}",
            s.len()
        );
        stream.write_all(request.as_bytes()).unwrap();
        let mut reader = BufReader::new(stream);
        let mut head = String::new();
        while !head.ends_with("\r\n\r\n") {
            assert_ne!(
                reader.read_line(&mut head).unwrap(),
                0,
                "short HTTP head for {method} {path}"
            );
        }
        let length = head
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
            .unwrap_or_else(|| panic!("expected Content-Length for {method} {path}"))
            .1
            .trim()
            .parse::<usize>()
            .unwrap();
        let mut bytes = vec![0; length];
        reader.read_exact(&mut bytes).unwrap();
        let body = std::str::from_utf8(&bytes).unwrap();
        let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
        if path.starts_with("/v1/ui/") {
            assert!(head
                .to_ascii_lowercase()
                .contains("cache-control: no-store"));
            assert!(!body.contains(&self.owner));
        }
        (
            status,
            serde_json::from_str(body).unwrap_or_else(|_| json!({"text":body})),
        )
    }

    fn ui(&self, path: &str, body: Value, expected: u16) -> Value {
        let method = if body.is_null() { "GET" } else { "POST" };
        let headers = format!(
            "Authorization: Bearer {}\r\nOrigin: http://{}\r\nSec-Fetch-Site: same-origin\r\nX-Sesdb-Ui-Csrf: {}\r\n",
            self.owner, self.host, self.csrf
        );
        let (status, result) = self.raw(
            method,
            &format!("/v1/ui/{path}"),
            &self.host,
            &headers,
            body,
        );
        assert_eq!(status, expected, "{path}: {result}");
        result
    }
    fn seed(&self) -> Value {
        let q = json!({
            "format":"asp", "provider":"codex","project":"fixture","nativeSessionId":"wave4",
            "events":[
                {"type":"message.user","timestampMs":1700000000000u64,"payload":{"text":"🦀 锁定 searchmarker"}},
                {"type":"tool.started","timestampMs":1700000000200u64,"payload":{"name":"edit","arguments":{"path":"src/router.rs"}}},
                {"type":"tool.completed","timestampMs":1700000000800u64,"payload":{"exitCode":17,"isError":true,"output":"exit code 17"}}
            ]
        });
        let (status, data) = self.raw(
            "POST",
            "/v1/import/events",
            &self.host,
            &format!("Authorization: Bearer {}\r\n", self.owner),
            q,
        );
        assert_eq!(status, 200, "{data}");
        data
    }
}

#[test]
fn browser_boundary_and_capabilities() {
    let d = Daemon::start();
    let route = "/v1/ui/bootstrap";
    assert_eq!(d.raw("GET", route, &d.host, "", Value::Null).0, 403);
    let auth = format!("Authorization: Bearer {}\r\n", d.owner);
    let (status, r) = d.raw("GET", route, &d.host, &auth, Value::Null);
    for key in ["targetRoot", "outPath"] {
        d.ui("harnesses/writeback", json!({(key):"/outside"}), 403);
    }
    d.ui(
        "sql-explain",
        json!({"sql":" /* header */ -- query\n eXpLaIn QUERY PLAN SELECT * FROM sessions"}),
        200,
    );
    assert_eq!(status, 200);
    assert_eq!(r["mode"], "live");
    assert_eq!(r["totalHarnesses"], 18);
    assert_eq!(
        r["capabilities"],
        json!([
            "recall",
            "sql",
            "explain",
            "analytics",
            "memory_write",
            "provider_manage",
            "remote_sync",
            "harness_writeback"
        ])
    );
    assert_eq!(hex::decode(&d.csrf).unwrap().len(), 32);
    assert_ne!(d.csrf, d.owner);
    let localhost = d.host.replace("127.0.0.1", "localhost");
    assert_eq!(
        d.raw(
            "GET",
            route,
            &localhost,
            &format!("{auth}Origin: http://{localhost}\r\n"),
            Value::Null
        )
        .0,
        200
    );
    for h in [
        "Origin: null\r\n",
        "Origin: https://other.invalid\r\n",
        "Origin: http://localhost:1234\r\n",
        "Sec-Fetch-Site: cross-site\r\n",
        "Sec-Fetch-Site: same-site\r\n",
    ] {
        assert_eq!(d.raw("GET", route, &d.host, h, Value::Null).0, 403);
        assert_eq!(
            d.raw(
                "POST",
                "/v1/ui/providers/toggle",
                &d.host,
                &format!("{auth}{h}X-Sesdb-Ui-Csrf: {}\r\n", d.csrf),
                json!({})
            )
            .0,
            403
        );
    }
    assert_eq!(
        d.raw("GET", route, "localhost.example", "", Value::Null).0,
        403
    );
    for headers in [
        String::new(),
        format!("X-Sesdb-Ui-Csrf: {}\r\n", "0".repeat(64)),
        format!("X-Sesdb-Ui-Csrf: {}\r\nX-Sesdb-Ui-Csrf: junk\r\n", d.csrf),
    ] {
        for path in [
            "memories/approve",
            "providers/toggle",
            "providers/enable-batch",
            "remote/pull",
            "harnesses/writeback",
        ] {
            assert_eq!(
                d.raw(
                    "POST",
                    &format!("/v1/ui/{path}"),
                    &d.host,
                    &headers,
                    json!({})
                )
                .0,
                403
            );
        }
        assert_eq!(
            d.raw("GET", "/v1/ui/sessions", &d.host, &headers, Value::Null)
                .0,
            403
        );
    }
    d.ui("daemon/stop", json!({}), 404);
    d.ui("sessions/not-an-id/timeline", Value::Null, 400);
    d.ui("memories?status=invalid", Value::Null, 400);
    d.ui(
        "remote/pull",
        json!({"url":"not-a-numeric-address","token":"test"}),
        400,
    );
    assert_eq!(d.raw("GET", "/sessions", &d.host, "", Value::Null).0, 401);
    // The integration branch may also mount native harness routes. Only
    // exercise a real writeback when the upstream is a test double.
    let (status, targets) = d.raw(
        "GET",
        "/v1/ui/harnesses/targets",
        &d.host,
        &format!(
            "Authorization: Bearer {}\r\nX-Sesdb-Ui-Csrf: {}\r\n",
            d.owner, d.csrf
        ),
        Value::Null,
    );
    if status == 404 {
        assert_eq!(targets["code"], "unsupported_capability");
        assert_eq!(
            d.ui("harnesses/writeback", json!({}), 404)["code"],
            "unsupported_capability"
        );
    } else {
        assert_eq!(status, 200, "{targets}");
    }
}

#[test]
fn explain_uses_the_same_sandbox_and_bindings_as_query() {
    let d = Daemon::start();
    d.seed();
    let q="SELECT s.project, COUNT(e.event_id) FROM sessions s JOIN events e ON e.session_id = s.session_id GROUP BY s.project";
    let r = d.ui("sql-explain", json!({"sql":q}), 200);
    assert_eq!(r["ok"], true);
    assert!(r["elapsedMs"].is_number());
    assert!(
        r["planNodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["scanKind"] == "covering_index"
                && n["id"].is_number()
                && n["parent"].is_number()
                && n["notused"].is_number()),
        "{r}"
    );
    for action in ["sql", "sql-explain"] {
        for sql in [
            "SELECT * FROM meta",
            "SELECT * FROM sources",
            "SELECT * FROM evidence",
            "SELECT name FROM sqlite_master",
            "SELECT * FROM main.subagents",
            "SELECT * FROM main.workflows",
            "SELECT * FROM main.workflow_agents",
            "SELECT count(*) FROM session_usage",
            "SELECT count(*) FROM providers",
            "SELECT count(*) FROM event_types",
            "SELECT count(*) FROM source_dirs",
            "SELECT count(*) FROM event_blocks",
            "SELECT * FROM main.memories WHERE status='candidate'",
            "SELECT content FROM memories",
            "WITH x AS (SELECT * FROM meta) SELECT * FROM x",
            "SELECT 1; SELECT 2",
            "SELECT 1\0",
            "PRAGMA table_info(events)",
            "DELETE FROM sessions",
            "CREATE TABLE temp.t(v)",
            "INSERT INTO events VALUES(1)",
            "UPDATE sessions SET active=1",
            "WITH a AS (SELECT 1) DELETE FROM events",
            "SELECT readfile('anything')",
        ] {
            let (status, result) = d.raw(
                "POST",
                &format!("/v1/ui/{action}"),
                &d.host,
                &format!(
                    "Authorization: Bearer {}\r\nX-Sesdb-Ui-Csrf: {}\r\n",
                    d.owner, d.csrf
                ),
                json!({"sql":sql}),
            );
            assert!(matches!(status, 400 | 403), "{sql}: {status} {result}");
            assert!(
                matches!(
                    result["layer"].as_str(),
                    Some("lexical_gate" | "c_authorizer")
                ),
                "{sql}: {result}"
            );
        }
        d.ui(
            action,
            json!({"sql":"SELECT * FROM sessions WHERE provider = ?1","params":["codex"]}),
            200,
        );
        d.ui(
            action,
            json!({"sql":"SELECT * FROM sessions WHERE provider = :p","namedParams":{"p":"codex"}}),
            200,
        );
        d.ui(action, json!({"sql":"SELECT content FROM insights"}), 200);
    }
    let capped = d.ui(
        "sql",
        json!({"sql":"SELECT * FROM events","maxRows":1}),
        200,
    );
    assert_eq!(capped["truncated"], true);
    assert_eq!(capped["rows"].as_array().unwrap().len(), 1);
}

#[test]
fn query_analytics_memory_and_provider_lifecycle() {
    let d = Daemon::start();
    let seed = d.seed();
    let sid = &seed["sessionIds"][0];
    let sessions = d.ui("sessions?limit=10", Value::Null, 200);
    assert_eq!(sessions["items"][0]["sessionId"], *sid);
    let timeline = d.ui(
        &format!("sessions/{}/timeline?limit=1", sid.as_str().unwrap()),
        Value::Null,
        200,
    );
    assert_eq!(timeline["items"].as_array().unwrap().len(), 1);
    assert!(timeline["nextCursor"].is_string());
    let hits = d.ui(
        "recall",
        json!({"query":"searchmarker","project":"fixture","provider":"codex"}),
        200,
    );
    assert_eq!(hits["sessions"][0]["sessionId"], *sid, "{hits}");
    assert_eq!(
        hits["sessions"][0]["hits"][0]["seq"],
        timeline["items"][0]["globalSeq"]
    );
    assert!(hits["sessions"][0]["hits"][0]["spans"][0]["start"].is_number());
    assert_eq!(
        d.ui("sql", json!({"sql":"SELECT count(*) FROM events"}), 200)["rows"][0][0],
        3
    );
    let q=d.ui("query",json!({"apiVersion":"query.usl.dev/v1","query":{"sessionql":"from sessions | where provider = $p"},"parameters":{"p":"codex"},"freshness":{"kind":"indexed"}}),200);
    assert_eq!(q["rows"][0]["sessionId"], *sid);
    let overview = d.ui("analytics/overview", json!({}), 200);
    assert_eq!(overview["totalEvents"], 3);
    assert_eq!(
        d.ui(
            "analytics/recap",
            json!({"fromMs":1,"toMs":1700000010000u64}),
            200
        )["dailyHeatmap"][0]["eventCount"],
        3
    );
    let history = d.ui(
        "analytics/file-history",
        json!({"path":"src/router.rs"}),
        200,
    );
    assert_eq!(history["matches"][0]["sessionId"], *sid, "{history}");
    let failures = d.ui("analytics/failures", json!({}), 200);
    assert!(failures["failureCount"].as_u64().unwrap() > 0, "{failures}");

    let memory=d.ui("memories/propose",json!({"content":"searchmarker memory","scope":{"sessionId":sid},"evidenceSeqs":[seed["evidenceSeq"]]}),200);
    assert_eq!(memory["status"], "candidate");
    let id = &memory["id"];
    assert_eq!(
        d.ui("memories?status=candidate", Value::Null, 200)["items"][0]["id"],
        *id
    );
    assert_eq!(
        d.ui("recall", json!({"query":"searchmarker"}), 200)["memories"],
        json!([])
    );
    let approved = d.ui(
        "memories/approve",
        json!({"id":id,"expectedRevision":1}),
        200,
    );
    assert_eq!(approved["status"], "approved");
    assert_eq!(d.ui("memories", Value::Null, 200)["items"][0]["id"], *id);
    assert_eq!(
        d.ui("recall", json!({"query":"searchmarker"}), 200)["memories"][0]["id"],
        *id
    );
    assert_eq!(
        d.ui(
            "memories/revoke",
            json!({"id":id,"expectedRevision":1}),
            409
        )["code"],
        "revision_conflict"
    );
    let revoked = d.ui(
        "memories/revoke",
        json!({"id":id,"expectedRevision":2}),
        200,
    );
    assert_eq!(revoked["revision"], 3);
    assert_eq!(
        d.ui("memories?status=revoked", Value::Null, 200)["items"][0]["status"],
        "revoked"
    );
    assert_eq!(
        d.ui("sql", json!({"sql":"SELECT * FROM insights"}), 200)["rowCount"],
        0
    );
    let providers = d.ui("providers", Value::Null, 200);
    assert_eq!(providers["providers"].as_array().unwrap().len(), 18);
    assert_eq!(
        d.ui("providers/detect", json!({}), 200)["contentRead"],
        false
    );
    d.ui(
        "providers/enable-batch",
        json!({"mode":"explicit","providers":["claude"]}),
        200,
    );
    for enabled in [false, true, false] {
        d.ui(
            "providers/toggle",
            json!({"provider":"claude","enabled":enabled}),
            200,
        );
        assert_eq!(
            d.ui("providers", Value::Null, 200)["providers"][0]["enabled"],
            enabled
        );
    }
    d.ui(
        "providers/toggle",
        json!({"provider":"community","enabled":true}),
        400,
    );
    d.ui("providers/reconcile", json!({}), 200);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pulls_verified_deltas_and_publishes_a_cursor_only_after_ingestion() {
    use sesdb_engine::{k2_routes::start_remote_server, remote_sync::RemoteSyncNode};
    let home = Home::new();
    let hub = Arc::new(
        RemoteSyncNode::open_with_fingerprint(Paths::under(&home.0), "hub", "hub-test").unwrap(),
    );
    let token = hub.issue_bearer_token().unwrap();
    let server = start_remote_server("127.0.0.1:0".parse().unwrap(), hub.clone())
        .await
        .unwrap();
    let d = Daemon::start();
    let path = "remote/pull";
    let url = format!("http://{}", server.local_addr);
    let status = d.ui("remote/status", Value::Null, 200);
    assert!(status["machineId"].is_string());
    assert!(status.get("hardwareFingerprintHash").is_none());
    d.ui(path, json!({"url":url,"token":"wrong"}), 502);
    assert_eq!(
        d.ui("remote/status", Value::Null, 200)["pullCursors"],
        json!({})
    );
    let native = "remote-session";
    let sid = sesdb_engine::canonical_session_id("codex", native);
    let body = json!({"version":1,"provider":"codex","nativeSessionId":native,"sourcePath":"remote-fixture","sourceGeneration":1,"eventId":"remote-event-1","nativeIdentity":"remote-event-1","entityRevision":1,"event":{"sessionId":sid,"type":"message.user","payload":{"text":"from peer"}},"evidenceSeqs":[]});
    let record = usl_core::Record::new(
        usl_core::SessionId(hex::decode(&sid).unwrap().try_into().unwrap()),
        sesdb_engine::model::KIND_CANONICAL_EVENT,
        1000,
        serde_json::to_vec(&body).unwrap(),
    );
    hub.append_local_records(vec![record]).unwrap();
    let pulled = d.ui(path, json!({"url":url,"token":token}), 200);
    assert_eq!(pulled["acceptedRecords"], 1, "{pulled}");
    assert_eq!(
        d.ui("remote/status", Value::Null, 200)["pullCursors"][&url],
        pulled["nextFromSeq"]
    );
    let again = d.ui(path, json!({"url":url,"token":token}), 200);
    assert_eq!(again["recordCount"], 0);
    assert_eq!(
        d.ui("sql", json!({"sql":"SELECT count(*) FROM events"}), 200)["rows"][0][0],
        1
    );
    let incoming = d.home.0.join("remote/incoming/remote/peers.json");
    let mut pinned: Value = serde_json::from_slice(&std::fs::read(&incoming).unwrap()).unwrap();
    pinned.as_object_mut().unwrap().values_mut().next().unwrap()["machineId"] =
        json!("different-machine");
    std::fs::write(&incoming, serde_json::to_vec(&pinned).unwrap()).unwrap();
    let err = d.ui(path, json!({"url":url,"token":token}), 502);
    assert!(err["message"]
        .as_str()
        .unwrap()
        .contains("Peer identity changed"));
    assert_eq!(
        d.ui("remote/status", Value::Null, 200)["pullCursors"][&url],
        pulled["nextFromSeq"]
    );
    drop(server);
}

#[tokio::test]
async fn mounted_harness_service_receives_the_original_request_and_owner_authority() {
    use axum::{
        body::{to_bytes, Body},
        extract::ConnectInfo,
        http::{HeaderMap, Request},
        routing::{get, post},
        Json, Router,
    };
    use sesdb_engine::{daemon::Writer, read_service, ui_routes};
    use tower::ServiceExt;
    let home = Home::new();
    let (reads, writes) =
        read_service::start(Writer::open(Paths::under(&home.0)).unwrap()).unwrap();
    let upstream = Router::new()
        .route(
            "/v1/harnesses/targets",
            get(|| async { Json(json!({"targets":["codex"]})) }),
        )
        .route(
            "/v1/harnesses/writeback",
            post(|headers: HeaderMap, Json(q): Json<Value>| async move {
                assert_eq!(headers["authorization"], "Bearer fixture-owner");
                assert!(headers.get("x-sesdb-ui-csrf").is_none());
                assert_eq!(q["target"], "codex");
                Json(json!({"resumeCommand":"codex resume abc"}))
            }),
        );
    let addr = "127.0.0.1:4000".parse().unwrap();
    let api = ui_routes::router(upstream, reads, writes, "fixture-owner".into(), addr);
    async fn call(api: Router, path: &str, csrf: &str, msg: Value) -> Value {
        let req = Request::builder()
            .uri(format!("/v1/ui/{path}"))
            .method(if msg.is_null() { "GET" } else { "POST" })
            .header("host", "127.0.0.1:4000")
            .header("authorization", "Bearer fixture-owner")
            .header("x-sesdb-ui-csrf", csrf)
            .extension(ConnectInfo(
                "127.0.0.1:9000".parse::<std::net::SocketAddr>().unwrap(),
            ))
            .body(Body::from(msg.to_string()))
            .unwrap();
        let response = api.oneshot(req).await.unwrap();
        assert_eq!(response.status(), 200);
        serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap()).unwrap()
    }
    let bootstrap = call(api.clone(), "bootstrap", "", Value::Null).await;
    let token = bootstrap["csrfToken"].as_str().unwrap();
    assert_eq!(
        call(api.clone(), "harnesses/targets", token, Value::Null).await["targets"][0],
        "codex"
    );
    assert_eq!(
        call(api, "harnesses/writeback", token, json!({"target":"codex"})).await["resumeCommand"],
        "codex resume abc"
    );
}
