use serde_json::Value;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct Daemon {
    child: Child,
    home: PathBuf,
    port: u16,
    token: String,
}

impl Daemon {
    fn start() -> Self {
        static NEXT_ID: AtomicU64 = AtomicU64::new(0);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let home = std::env::temp_dir().join(format!(
            "sesdb-local-api-{}-{nonce}-{}",
            std::process::id(),
            NEXT_ID.fetch_add(1, Ordering::Relaxed)
        ));
        let child = Command::new(env!("CARGO_BIN_EXE_sesdbd"))
            .env("SESDB_HOME", &home)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let descriptor = home.join("run/daemon.json");
        let mut daemon = Self {
            child,
            home,
            port: 0,
            token: String::new(),
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        let value: Value = loop {
            if let Ok(bytes) = std::fs::read(&descriptor) {
                if let Ok(value) = serde_json::from_slice(&bytes) {
                    break value;
                }
            }
            if let Some(status) = daemon.child.try_wait().unwrap() {
                let mut stderr = String::new();
                daemon
                    .child
                    .stderr
                    .take()
                    .unwrap()
                    .read_to_string(&mut stderr)
                    .unwrap();
                panic!("daemon exited early ({status}): {stderr}");
            }
            assert!(Instant::now() < deadline, "daemon descriptor timed out");
            std::thread::sleep(Duration::from_millis(20));
        };
        let base_url = value["baseUrl"].as_str().unwrap();
        daemon.port = base_url.rsplit_once(':').unwrap().1.parse().unwrap();
        daemon.token = value["token"].as_str().unwrap().to_owned();
        daemon
    }

    fn request(&self, host: &str, origin: Option<&str>) -> (u16, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        let origin = origin
            .map(|value| format!("Origin: {value}\r\n"))
            .unwrap_or_default();
        write!(
            stream,
            "GET /health HTTP/1.1\r\nHost: {host}\r\n{origin}Authorization: Bearer {}\r\nConnection: close\r\n\r\n",
            self.token
        )
        .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap();
        let status = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, serde_json::from_str(body).unwrap())
    }

    fn post(&self, path: &str, token: &str, body: Value) -> (u16, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        let authority = format!("127.0.0.1:{}", self.port);
        let body = serde_json::to_string(&body).unwrap();
        write!(
            stream,
            "POST {path} HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap();
        let status = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, serde_json::from_str(body).unwrap())
    }

    fn get(&self, path: &str, token: &str) -> (u16, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        let authority = format!("127.0.0.1:{}", self.port);
        write!(
            stream,
            "GET {path} HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap();
        let status = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, serde_json::from_str(body).unwrap())
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

#[test]
fn host_and_origin_are_compared_as_exact_local_authorities() {
    let daemon = Daemon::start();
    let authority = format!("127.0.0.1:{}", daemon.port);
    let (status, body) = daemon.request(&authority, Some(&format!("http://{authority}")));
    assert_eq!(status, 200);
    assert_eq!(body["ok"], true);

    let origin = format!("http://{authority}");
    for extra in [
        format!("Host: {authority}").into_bytes(),
        format!("Origin: {origin}\r\nOrigin: {origin}").into_bytes(),
        b"Origin: \xff".to_vec(),
    ] {
        let mut stream = TcpStream::connect(("127.0.0.1", daemon.port)).unwrap();
        write!(
            stream,
            "GET /health HTTP/1.1\r\nHost: {authority}\r\nAuthorization: Bearer {}\r\n",
            daemon.token
        )
        .unwrap();
        stream.write_all(&extra).unwrap();
        stream.write_all(b"\r\nConnection: close\r\n\r\n").unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 403"), "{response}");
    }
    let (status, body) = daemon.request(&format!("{authority}.evil.example"), None);
    assert_eq!(status, 403);
    assert_eq!(body["code"], "permission_denied");
    assert!(body.get("details").is_some());

    let (status, body) = daemon.request(&authority, Some(&format!("http://{authority}.evil")));
    assert_eq!(status, 403);
    assert_eq!(body["code"], "permission_denied");
    assert!(body.get("details").is_some());
}

#[test]
fn query_sql_and_delegated_credentials_enforce_scopes() {
    let daemon = Daemon::start();
    let query = serde_json::json!({
        "apiVersion": "query.usl.dev/v1",
        "query": { "sessionql": "from events | limit 1" },
        "parameters": {},
        "freshness": { "kind": "indexed" }
    });
    let (status, result) = daemon.post("/v1/query/execute", &daemon.token, query.clone());
    assert_eq!(status, 200);
    assert_eq!(result["apiVersion"], "query.usl.dev/v1");
    for path in [
        "/sessions",
        "/search?q=fixture",
        "/memory",
        "/memory/candidates",
    ] {
        let (status, result) = daemon.get(path, &daemon.token);
        assert_eq!(status, 200, "{path}: {result}");
        assert!(result["items"].is_array(), "{path}: {result}");
    }

    let (status, result) = daemon.post(
        "/v1/sql/query",
        &daemon.token,
        serde_json::json!({"sql":"SELECT count(*) AS total FROM events"}),
    );
    assert_eq!(status, 200);
    assert_eq!(result["columns"], serde_json::json!(["total"]));
    let (status, result) = daemon.post(
        "/v1/sql/query",
        &daemon.token,
        serde_json::json!({"sql":"DELETE FROM events"}),
    );
    assert_eq!(status, 400);
    assert_eq!(result["code"], "invalid_sql");
    for sql in [
        "PRAGMA database_list",
        "ATTACH DATABASE '/tmp/sesdb-escape.sqlite' AS escaped",
        "SELECT readfile('/etc/passwd')",
        "SELECT 1; SELECT 2",
        "WITH doomed AS (SELECT 1) DELETE FROM events",
        "SELECT load_extension('anything')",
    ] {
        let (status, result) = daemon.post(
            "/v1/sql/query",
            &daemon.token,
            serde_json::json!({"sql":sql}),
        );
        assert_eq!(status, 400, "{sql}: {result}");
        assert_eq!(result["code"], "invalid_sql", "{sql}: {result}");
    }

    let (status, issued) = daemon.post(
        "/v1/auth/credentials",
        &daemon.token,
        serde_json::json!({"kind":"skill"}),
    );
    assert_eq!(status, 200);
    let skill_token = issued["token"].as_str().unwrap();
    let credential_id = issued["id"].as_str().unwrap();
    assert_eq!(
        daemon
            .post("/v1/query/execute", skill_token, query.clone())
            .0,
        200
    );
    assert_eq!(
        daemon
            .post(
                "/v1/sql/query",
                skill_token,
                serde_json::json!({"sql":"SELECT 1"}),
            )
            .0,
        403
    );

    let (status, revoked) = daemon.post(
        &format!("/v1/auth/credentials/{credential_id}/revoke"),
        &daemon.token,
        serde_json::json!({}),
    );
    assert_eq!(status, 200);
    assert_eq!(revoked["revoked"], true);
    assert_eq!(daemon.post("/v1/query/execute", skill_token, query).0, 401);
}
