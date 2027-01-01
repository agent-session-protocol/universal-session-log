//! Browser boundary for the local workbench. There is no second TCP hop. An
//! allowlisted UI request is dispatched into a snapshot of the authenticated
//! daemon router taken *before* this router is merged. This keeps authorization,
//! publication leases, query budgets and the writer queue identical to the CLI.
use crate::provider::ProviderKind;
use crate::read_service::{ReadService, WriteHandle};
use crate::remote_sync::{
    constant_time_eq, sha256_hex, MachineIdentity, PeerEntry, PushBatchRequest, RemoteSyncClient,
    RemoteSyncNode,
};
use axum::body::{to_bytes, Body};
use axum::extract::{ConnectInfo, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;

const CSRF: &str = "x-sesdb-ui-csrf";
const MAX_BODY: usize = 2 * 1024 * 1024;

struct Ui {
    address: SocketAddr,
    csrf: String,
    bearer: HeaderValue,
    cookie: String,
    reads: ReadService,
    writes: WriteHandle,
    sync: Arc<tokio::sync::Mutex<()>>,
}

pub fn router(
    api: Router,
    reads: ReadService,
    writes: WriteHandle,
    owner: String,
    address: SocketAddr,
) -> Router {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    // The daemon supplies a hex string, never anything from the client.
    let Ok(mut bearer) = HeaderValue::from_str(&format!("Bearer {owner}")) else {
        return Router::new();
    };
    bearer.set_sensitive(true);
    let ui = Arc::new(Ui {
        address,
        csrf: hex::encode(bytes),
        bearer,
        cookie: browser_cookie(&owner, address.port()),
        reads,
        writes,
        sync: Arc::new(tokio::sync::Mutex::new(())),
    });
    Router::new()
        .route_service("/v1/ui/{*action}", api.into_service::<Body>())
        .route_layer(middleware::from_fn_with_state(ui, dispatch))
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({"ok":false, "code":code, "message":message})),
    )
        .into_response()
}

fn invalid(message: &str) -> Response {
    error(StatusCode::BAD_REQUEST, "invalid_request", message)
}

pub(crate) fn single<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = h.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

// Keep the management session separate from the read-only browser cookie.
// Cookies are host scoped, so give each daemon port its own name.
pub(crate) fn browser_cookie(owner: &str, port: u16) -> String {
    let secret = sha256_hex(format!("sesdb-ui-v1:{port}:{owner}").as_bytes());
    format!("sesdb_ui_{port}={secret}")
}

fn authenticated(h: &HeaderMap, ui: &Ui) -> bool {
    single(h, "authorization").is_some_and(|v| constant_time_eq(v.as_bytes(), ui.bearer.as_bytes()))
        || single(h, "cookie").is_some_and(|cookies| {
            cookies
                .split(';')
                .any(|v| constant_time_eq(v.trim().as_bytes(), ui.cookie.as_bytes()))
        })
}

fn local(req: &Request, bind: SocketAddr) -> bool {
    let Some(ConnectInfo(peer)) = req.extensions().get::<ConnectInfo<SocketAddr>>() else {
        return false;
    };
    let h = req.headers();
    let Some(host) = single(h, "host") else {
        return false;
    };
    if !peer.ip().is_loopback()
        || !bind.ip().is_loopback()
        || (host != bind.to_string() && host != format!("localhost:{}", bind.port()))
    {
        return false;
    }
    // Do not trust forwarding headers, wildcard subdomains, another port on
    // localhost, opaque origins, or a duplicated / non-UTF8 security header.
    if h.contains_key(header::ORIGIN)
        && !single(h, "origin").is_some_and(|origin| origin == format!("http://{host}"))
    {
        return false;
    }
    !h.contains_key("sec-fetch-site")
        || matches!(single(h, "sec-fetch-site"), Some("same-origin" | "none"))
}

async fn dispatch(State(ui): State<Arc<Ui>>, req: Request, next: Next) -> Response {
    let mut response = if !local(&req, ui.address) {
        error(
            StatusCode::FORBIDDEN,
            "forbidden_origin",
            "Expected a same-origin loopback request",
        )
    } else if !authenticated(req.headers(), &ui) {
        error(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Open a session with sesdb console",
        )
    } else if req.method() == Method::GET && req.uri().path() == "/v1/ui/bootstrap" {
        Json(json!({
            "ok":true, "mode":"live", "csrfToken":ui.csrf,
            "capabilities":["recall","sql","explain","analytics","memory_write","provider_manage","remote_sync","harness_writeback"],
            "totalHarnesses":ProviderKind::ALL_HARNESSES.len()
        })).into_response()
    } else if !single(req.headers(), CSRF)
        .is_some_and(|v| constant_time_eq(v.as_bytes(), ui.csrf.as_bytes()))
    {
        error(
            StatusCode::FORBIDDEN,
            "invalid_csrf",
            "Missing or invalid X-Sesdb-Ui-Csrf",
        )
    } else {
        forward(ui, req, next).await.unwrap_or_else(|r| r)
    };
    let h = response.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    response
}

#[derive(Deserialize)]
struct MemoryList {
    #[serde(alias = "state")]
    status: Option<String>,
    limit: Option<usize>,
    cursor: Option<String>,
}

async fn json_body(body: Body) -> Result<Value, Response> {
    let bytes = to_bytes(body, MAX_BODY).await.map_err(|_| {
        error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "request_too_large",
            "Body exceeds 2 MiB",
        )
    })?;
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .filter(Value::is_object)
        .ok_or_else(|| invalid("Expected a JSON object"))
}

fn provider(body: &Value) -> Result<&'static str, Response> {
    body["provider"]
        .as_str()
        .and_then(ProviderKind::parse)
        .map(ProviderKind::name)
        .ok_or_else(|| invalid("Choose one of the 18 built-in harnesses"))
}

async fn forward(ui: Arc<Ui>, req: Request, next: Next) -> Result<Response, Response> {
    let (parts, mut body) = req.into_parts();
    let mut method = parts.method;
    let uri = parts.uri;
    let action = uri.path().strip_prefix("/v1/ui/").unwrap_or("");
    let suffix = uri.query().map(|q| format!("?{q}")).unwrap_or_default();
    let path: String = match (&method, action) {
        // The Site dashboard needs integrity metadata only. Never pass through
        // a renderer-provided method or raw RPC parameters.
        (&Method::POST, "storage/verify") => {
            body = Body::from(r#"{"method":"verify"}"#);
            "/rpc".into()
        }
        (&Method::GET, "sessions") => format!("/sessions{suffix}"),
        (&Method::GET, p) if p.starts_with("sessions/") && p.ends_with("/timeline") => {
            let Some(id) = p
                .strip_prefix("sessions/")
                .and_then(|p| p.strip_suffix("/timeline"))
                .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
            else {
                return Err(invalid("Expected a canonical session ID"));
            };
            format!("/sessions/{id}/events{suffix}")
        }
        (&Method::POST, "recall") => "/v1/recall".into(),
        (&Method::POST, "query") => "/v1/query/execute".into(),
        (&Method::POST, "sql") => "/v1/sql/sandbox".into(),
        (&Method::POST, "sql-explain") => {
            let mut request = json_body(body).await?;
            let sql = request["sql"]
                .as_str()
                .ok_or_else(|| invalid("sql is required"))?;
            if !crate::sql_sandbox::is_query_plan(sql).unwrap_or(false) {
                request["sql"] = json!(format!("EXPLAIN QUERY PLAN {sql}"));
            }
            body = Body::from(request.to_string());
            // This exact endpoint runs sql_sandbox::execute_named, including
            // the C authorizer, readonly guard, resource limits and bindings.
            "/v1/sql/sandbox".into()
        }
        (
            &Method::POST,
            "analytics/overview"
            | "analytics/recap"
            | "analytics/file-history"
            | "analytics/failures",
        ) => format!("/v1/{action}"),
        (&Method::GET, "memories") => {
            let Query(q) = Query::<MemoryList>::try_from_uri(&uri)
                .map_err(|_| invalid("Invalid memory filter"))?;
            let state = q.status.as_deref().unwrap_or("approved");
            if !matches!(state, "approved" | "candidate" | "revoked") {
                return Err(invalid("Invalid memory state"));
            }
            method = Method::POST;
            body = Body::from(json!({
                "apiVersion":"query.usl.dev/v1",
                "query":{"sessionql":"from insights | where state = $state | sort by updatedAt desc, insightId asc"},
                "parameters":{"state":state},
                "page":{"size":q.limit.unwrap_or(100).clamp(1,1000),"cursor":q.cursor},
                "freshness":{"kind":"indexed"}
            }).to_string());
            "/v1/query/execute".into()
        }
        (&Method::POST, "memories/propose") => "/memory/candidates".into(),
        (&Method::POST, "memories/approve" | "memories/revoke") => {
            let q = json_body(body).await?;
            let id = q["id"]
                .as_str()
                .or_else(|| q["memoryId"].as_str())
                .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or_else(|| invalid("Expected a memory ID"))?;
            let revision = q["expectedRevision"]
                .as_u64()
                .ok_or_else(|| invalid("expectedRevision is required"))?;
            body = Body::from(json!({"expectedRevision":revision}).to_string());
            format!(
                "/memory/{id}/{}",
                if action.ends_with("approve") {
                    "approve"
                } else {
                    "revoke"
                }
            )
        }
        (&Method::GET, "providers") => "/v1/providers/all".into(),
        (&Method::POST, "providers/detect") => {
            method = Method::GET;
            body = Body::empty();
            "/v1/providers/detect".into()
        }
        (&Method::POST, "providers/enable-batch") => "/v1/providers/enable-batch".into(),
        (&Method::POST, "providers/toggle") => {
            let q = json_body(body).await?;
            let enabled = q["enabled"]
                .as_bool()
                .ok_or_else(|| invalid("enabled must be a boolean"))?;
            body = Body::from("{}");
            format!(
                "/providers/{}/{}",
                provider(&q)?,
                if enabled { "enable" } else { "disable" }
            )
        }
        (&Method::POST, "providers/reconcile") => "/index/reconcile".into(),
        (&Method::GET, "remote/status") => return remote(&ui, None).await,
        (&Method::POST, "remote/pull") => return remote(&ui, Some(json_body(body).await?)).await,
        (&Method::GET, "harnesses/targets") => format!("/v1/{action}"),
        (&Method::POST, "harnesses/writeback") => {
            let q = json_body(body).await?;
            let root = ui.reads.paths.home.join("exports/resume");
            for key in ["targetRoot", "outPath"] {
                if let Some(raw) = q[key].as_str() {
                    let path = std::path::Path::new(raw);
                    if q["installInPlace"] == true
                        || !path.starts_with(&root)
                        || path
                            .components()
                            .any(|c| c == std::path::Component::ParentDir)
                        || (key == "outPath" && path == root)
                    {
                        return Err(error(
                            StatusCode::FORBIDDEN,
                            "permission_denied",
                            "UI exports must stay under SESDB_HOME/exports/resume",
                        ));
                    }
                }
            }
            body = Body::from(q.to_string());
            format!("/v1/{action}")
        }
        _ => {
            return Err(error(
                StatusCode::NOT_FOUND,
                "unknown_action",
                "Unknown UI action or method",
            ))
        }
    };
    // A fresh request drops the original wildcard path capture, cookies, CSRF,
    // content length, method overrides and all user-supplied credentials.
    let mut inner = Request::new(body);
    *inner.method_mut() = method;
    *inner.uri_mut() = path
        .parse::<Uri>()
        .map_err(|_| invalid("Invalid UI path"))?;
    inner
        .headers_mut()
        .insert(header::HOST, parts.headers[header::HOST].clone());
    inner.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    inner
        .headers_mut()
        .insert(header::AUTHORIZATION, ui.bearer.clone());
    if let Some(peer) = parts.extensions.get::<ConnectInfo<SocketAddr>>() {
        inner.extensions_mut().insert(*peer);
    }
    let response = next.run(inner).await;
    // A mounted writeback service can legitimately return a structured 404
    // for a missing session. Do not hide that behind the capability fallback.
    if action == "harnesses/writeback"
        && response.status() == StatusCode::NOT_FOUND
        && response
            .headers()
            .get(header::CONTENT_TYPE)
            .is_some_and(|v| v.as_bytes().starts_with(b"application/json"))
    {
        return Ok(response);
    }
    if action.starts_with("harnesses/")
        && matches!(
            response.status(),
            StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED
        )
    {
        return Err(error(
            StatusCode::NOT_FOUND,
            "unsupported_capability",
            "Native writeback is not installed in this daemon. Portable exports are available.",
        ));
    }
    if action.starts_with("memories/") && response.status() == StatusCode::INTERNAL_SERVER_ERROR {
        let mut result = read_json(response).await?;
        let message = result["message"].as_str().unwrap_or_default();
        if message.contains("revision conflict") || message.starts_with("only ") {
            return Err(error(StatusCode::CONFLICT, "revision_conflict", message));
        }
        if message.starts_with("memory ") || message.starts_with("evidence seq") {
            return Err(invalid(message));
        }
        return Ok((StatusCode::INTERNAL_SERVER_ERROR, Json(result.take())).into_response());
    }
    if !response.status().is_success() {
        return Ok(response);
    }
    match action {
        "sql-explain" => {
            let plan = read_json(response).await?;
            let nodes: Vec<Value> = plan["rows"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|row| {
                    json!({"id":row[0], "parent":row[1], "notused":row[2], "detail":row[3],
                    "scanKind":scan_kind(row[3].as_str().unwrap_or_default())})
                })
                .collect();
            Ok(Json(
                json!({"ok":true, "planNodes":nodes, "elapsedMs":plan["elapsedMs"],
                "truncated":plan["truncated"]}),
            )
            .into_response())
        }
        "memories" => {
            let mut page = read_json(response).await?;
            let mut items = page["rows"].take();
            for item in items.as_array_mut().into_iter().flatten() {
                item["id"] = item["insightId"].clone();
                item["status"] = item["state"].clone();
            }
            Ok(
                Json(json!({"ok":true,"items":items,"nextCursor":page["nextCursor"]}))
                    .into_response(),
            )
        }
        _ => Ok(response),
    }
}

async fn read_json(response: Response) -> Result<Value, Response> {
    let bytes = to_bytes(response.into_body(), 32 * 1024 * 1024)
        .await
        .map_err(|_| invalid("Response too large. Reduce the page size."))?;
    serde_json::from_slice(&bytes).map_err(|_| invalid("Invalid daemon response"))
}

fn scan_kind(detail: &str) -> &'static str {
    let d = detail.to_ascii_uppercase();
    if d.contains("COVERING INDEX") {
        "covering_index"
    } else if d.contains("TEMP B-TREE") {
        "temp_btree"
    } else if d.starts_with("SEARCH ") {
        "index_search"
    } else if d.contains("USING INDEX") || d.contains("USING AUTOMATIC INDEX") {
        "index_scan"
    } else {
        "table_scan"
    }
}

fn remote_error(message: &str) -> Response {
    error(StatusCode::BAD_GATEWAY, "remote_sync_failed", message)
}

fn peers(home: &std::path::Path) -> Result<BTreeMap<String, PeerEntry>, String> {
    match std::fs::read(home.join("remote/peers.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(e.to_string()),
    }
}

/// Pull credentials live for one request only. Cursor publication follows
/// verification and single-writer ingestion, so a failed pull is retryable.
async fn remote(ui: &Ui, request: Option<Value>) -> Result<Response, Response> {
    let guard = ui.sync.clone().lock_owned().await;
    let home = ui.reads.paths.home.clone();
    let dir = home.clone();
    let (identity, known) = tokio::task::spawn_blocking(move || {
        let (identity, _) = MachineIdentity::load_or_create(&dir, "sesdbd")?;
        let peers: Vec<_> = peers(&dir)?.into_values().map(|p| json!({
            "machineId":p.machine_id, "label":p.label, "lastSeenMs":p.last_seen_ms,
            "lastAckedSourceSeq":p.last_acked_source_seq, "totalPushedRecords":p.total_pushed_records
        })).collect();
        Ok::<_, String>((identity, peers))
    }).await.map_err(|_| remote_error("Identity task stopped"))?
        .map_err(|e| remote_error(&e))?;
    let Some(q) = request else {
        return Ok(Json(json!({
            "ok":true, "machineId":identity.machine_id, "label":identity.label,
            "serverNextSeq":ui.reads.snapshot().log.next_seq,
            "peers":known, "remoteCursors":identity.remote_cursors, "pullCursors":identity.pull_cursors
        })).into_response());
    };
    let url = q["url"]
        .as_str()
        .or_else(|| q["addr"].as_str())
        .unwrap_or("");
    let addr = url
        .strip_prefix("http://")
        .unwrap_or(url)
        .trim_end_matches('/')
        .parse::<SocketAddr>()
        .map_err(|_| invalid("Use the peer's numeric private IP and port"))?;
    let token = q["token"]
        .as_str()
        .filter(|t| !t.is_empty() && t.len() <= 4096 && t.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or_else(|| invalid("A remote access token is required"))?;
    if addr.port() == 0 || addr == ui.address {
        return Err(invalid("Select a remote sync server"));
    }
    let client = RemoteSyncClient::new(addr, token).map_err(|e| invalid(&e.message))?;
    let key = client.remote_key().to_owned();
    let from = identity.pull_cursors.get(&key).copied().unwrap_or(0);
    let limit = q["limit"].as_u64().unwrap_or(1000).clamp(1, 5000) as usize;
    // Do not serialize network waits across peers. The writer rechecks
    // identity and cursor under the same lock after verification.
    drop(guard);
    let pull = client.pull_delta(from, limit, Some(identity.machine_id.clone()));
    let delta = if let Some(ms) = q["timeoutMs"].as_u64() {
        tokio::time::timeout(std::time::Duration::from_millis(ms.clamp(1, 1500)), pull)
            .await
            .map_err(|_| error(StatusCode::GATEWAY_TIMEOUT, "peer_timeout", "Peer timed out"))?
    } else {
        pull.await
    };
    let (page, records) = delta.map_err(|_| {
            remote_error("Could not verify the delta. Check the peer address and its token.")
        })?;
    if !page.ok
        || (page.has_more && page.next_from_seq == from)
        || !matches!(page.encoding.as_str(), "zstd-base64" | "plain")
        || (page.encoding == "zstd-base64") != page.compressed_base64.is_some()
        || (page.encoding == "plain") != page.records.is_some()
        || page.server_machine_id.is_empty()
        || page.server_machine_id == identity.machine_id
        || page.from_seq != from
        || page.next_from_seq < from
        || page.next_from_seq > page.server_next_seq
        || page.next_from_seq - from > limit as u64
        || records.len() != page.record_count
        || records
            .iter()
            .any(|r| r.seq < from || r.seq >= page.next_from_seq)
        || records.windows(2).any(|pair| pair[0].seq >= pair[1].seq)
    {
        return Err(remote_error("Invalid remote identity or sequence range"));
    }
    // The shared client verifies compressed batches. Verify plain responses
    // too, including an empty filtered page, before advancing any cursor.
    if page.encoding == "plain" {
        let raw = serde_json::to_vec(&records).map_err(|_| remote_error("Invalid delta"))?;
        if !constant_time_eq(sha256_hex(&raw).as_bytes(), page.batch_sha256.as_bytes()) {
            return Err(remote_error("Invalid remote batch digest"));
        }
    }
    let guard = ui.sync.clone().lock_owned().await;
    let mut reads = ui.reads.clone();
    let writes = ui.writes.clone();
    let result = tokio::task::spawn_blocking(move || {
        // Keep the lock until the writer and receipt are both finished even
        // when a tab disappears while this blocking task is running.
        let _guard = guard;
        let (mut current, _) = MachineIdentity::load_or_create(&home, "sesdbd")?;
        if current.machine_id != identity.machine_id
            || current.pull_cursors.get(&key).copied().unwrap_or(0) != from
        {
            return Err("Local cursor or identity changed during pull".into());
        }
        let endpoint = sha256_hex(key.as_bytes());
        let incoming = home.join("remote/incoming");
        if from > 0
            && peers(&incoming)?.values().any(|p| {
                p.hardware_fingerprint_hash == endpoint && p.machine_id != page.server_machine_id
            })
        {
            return Err(
                "Peer identity changed. The saved cursor belongs to another machine".into(),
            );
        }
        let mut accepted = 0;
        if !records.is_empty() {
            // Pull responses carry a server ID but no hardware fingerprint.
            // Pin the pull source to its network endpoint in a *separate*
            // receipt registry. Never register a synthetic inbound peer or
            // overwrite the remote listener's authentication / push receipts.
            // ReadService's publication and the actual writer stay shared.
            reads.paths.home = incoming;
            let receiver = RemoteSyncNode::from_daemon(reads, writes, "sesdb-pull")?;
            let result = receiver
                .apply_push(&PushBatchRequest {
                    machine_id: page.server_machine_id.clone(),
                    hardware_fingerprint_hash: endpoint,
                    batch_sha256: page.batch_sha256,
                    encoding: "plain".into(),
                    compressed_base64: None,
                    records: Some(records),
                })
                .map_err(|e| e.message().to_owned())?;
            accepted = result.accepted_records;
        }
        current.pull_cursors.insert(key, page.next_from_seq);
        current.save(&home)?;
        Ok::<_, String>(json!({
            "ok":true,"serverMachineId":page.server_machine_id,"fromSeq":from,
            "nextFromSeq":page.next_from_seq,"hasMore":page.has_more,
            "recordCount":page.record_count,"acceptedRecords":accepted
        }))
    })
    .await
    .map_err(|_| remote_error("Pull task stopped"))?
    .map_err(|e| remote_error(&e))?;
    Ok(Json(result).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_missing_and_non_loopback_peer_even_with_local_headers() {
        let bind = "127.0.0.1:8000".parse().unwrap();
        let mut req = Request::builder()
            .header("host", "localhost:8000")
            .body(Body::empty())
            .unwrap();
        assert!(!local(&req, bind));
        for (addr, accepted) in [
            ("192.168.1.9:80", false),
            ("127.0.0.1:4100", true),
            ("[::1]:4100", true),
        ] {
            req.extensions_mut()
                .insert(ConnectInfo(addr.parse::<SocketAddr>().unwrap()));
            assert_eq!(local(&req, bind), accepted);
        }
        req.headers_mut()
            .append("origin", HeaderValue::from_static("http://localhost:8000"));
        req.headers_mut()
            .append("origin", HeaderValue::from_static("null"));
        assert!(!local(&req, bind));
    }

    #[test]
    fn plan_classification() {
        for (detail, kind) in [
            (
                "SEARCH e USING COVERING INDEX idx (seq>?)",
                "covering_index",
            ),
            ("SEARCH e USING INDEX idx (active=?)", "index_search"),
            ("SCAN s USING INDEX idx", "index_scan"),
            ("SCAN s", "table_scan"),
            ("USE TEMP B-TREE FOR GROUP BY", "temp_btree"),
        ] {
            assert_eq!(scan_kind(detail), kind);
        }
    }
}
