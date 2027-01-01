//! Unified K2 HTTP routes (Axum):
//! - Local / Agent routes:
//!   - `POST /v1/batch` — single-round parallel multi-query RPC
//!   - `POST /v1/sql/sandbox` — 4-layer C-authorizer read-only SQL sandbox
//!   - `POST /v1/analytics/overview`
//!   - `POST /v1/analytics/file-history`
//!   - `POST /v1/analytics/failures`
//!   - `POST /v1/analytics/recap`
//!   - `POST /v1/memory/export-markdown`
//! - Remote multi-machine sync routes (fail-closed peer IP + no CORS `OPTIONS`
//!   + pre-body constant-time SHA-256 Bearer auth):
//!   - `GET  /v1/remote/status`
//!   - `POST /v1/remote/handshake`
//!   - `POST /v1/remote/push`
//!   - `POST /v1/remote/pull`
//!   - `POST /v1/remote/query`

use crate::analytics::{
    export_memories_markdown, failures, file_history, overview, recap, FailuresRequest,
    FileHistoryRequest, MemoryExportOptions, OverviewRequest, RecapRequest,
};
use crate::query_engine::{execute_with_pool, ExecutionContext, QueryRequest};
use crate::read_pool::ReadPool;
use crate::remote_sync::{
    validate_bind_addr, validate_network_ip, HandshakeRequest, PullRequest, PushBatchRequest,
    RemoteQueryRequest, RemoteSyncError, RemoteSyncNode, MAX_SYNC_COMPRESSED_BYTES,
};
use crate::sql_sandbox::{execute_sandboxed_sql, SqlSandboxRequest};
use axum::body::Body;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

pub const MAX_BATCH_QUERIES: usize = 32;

// ---------------------------------------------------------------------------
// Local / Agent K2 State & Batch RPC
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct K2LocalState {
    pub read_pool: ReadPool,
    pub cursor_secret: Arc<Vec<u8>>,
    pub authorization_hash: String,
}

impl K2LocalState {
    pub fn new(read_pool: ReadPool, cursor_secret: Vec<u8>, authorization_hash: String) -> Self {
        Self {
            read_pool,
            cursor_secret: Arc::new(cursor_secret),
            authorization_hash,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRequest {
    pub queries: Vec<BatchSubquery>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BatchSubquery {
    Sql {
        name: String,
        sql: String,
        #[serde(default)]
        params: Vec<Value>,
        #[serde(default, rename = "maxRows")]
        max_rows: Option<usize>,
        #[serde(default, rename = "timeoutMs")]
        timeout_ms: Option<u64>,
    },
    Sessionql {
        name: String,
        sessionql: String,
        #[serde(default)]
        parameters: BTreeMap<String, Value>,
        #[serde(default, rename = "pageSize")]
        page_size: Option<usize>,
        #[serde(default, rename = "includeExplain")]
        include_explain: bool,
    },
    Overview {
        name: String,
        #[serde(default)]
        params: OverviewRequest,
    },
    FileHistory {
        name: String,
        params: FileHistoryRequest,
    },
    Failures {
        name: String,
        #[serde(default)]
        params: FailuresRequest,
    },
    Recap {
        name: String,
        #[serde(default)]
        params: RecapRequest,
    },
}

impl BatchSubquery {
    pub fn name(&self) -> &str {
        match self {
            Self::Sql { name, .. }
            | Self::Sessionql { name, .. }
            | Self::Overview { name, .. }
            | Self::FileHistory { name, .. }
            | Self::Failures { name, .. }
            | Self::Recap { name, .. } => name,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchItemResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
    pub elapsed_ms: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchResponse {
    pub results: BTreeMap<String, BatchItemResult>,
    pub query_count: usize,
    pub total_elapsed_ms: f64,
    pub as_of_seq: u64,
    pub generation: String,
}

/// Build the local K2 Axum router (suitable for mounting into `sesdbd` or running standalone).
pub fn local_router(state: K2LocalState) -> Router {
    daemon_router(Arc::new(move || state.clone()))
}
#[derive(Clone)]
struct Source(Arc<dyn Fn() -> K2LocalState + Send + Sync>);
impl axum::extract::FromRef<Source> for K2LocalState {
    fn from_ref(source: &Source) -> Self {
        (source.0)()
    }
}
pub(crate) fn daemon_router(source: Arc<dyn Fn() -> K2LocalState + Send + Sync>) -> Router {
    Router::<Source>::new()
        .route("/v1/batch", post(handle_batch))
        .route("/v1/sql/sandbox", post(handle_sql_sandbox))
        .route("/v1/analytics/overview", post(handle_overview))
        .route("/v1/analytics/file-history", post(handle_file_history))
        .route("/v1/analytics/failures", post(handle_failures))
        .route("/v1/analytics/recap", post(handle_recap))
        .route("/v1/memory/export-markdown", post(handle_memory_export))
        .with_state(Source(source))
}

/// Execute a multi-query batch in parallel across the [`ReadPool`].
pub async fn execute_batch(
    state: &K2LocalState,
    req: BatchRequest,
) -> Result<BatchResponse, (StatusCode, Value)> {
    let started = Instant::now();
    if req.queries.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            error_json("invalid_request", "batch queries array must not be empty"),
        ));
    }
    if req.queries.len() > MAX_BATCH_QUERIES {
        return Err((
            StatusCode::BAD_REQUEST,
            error_json(
                "resource_limit",
                &format!("batch exceeds maximum of {MAX_BATCH_QUERIES} subqueries"),
            ),
        ));
    }

    let mut names = std::collections::HashSet::new();
    if req.queries.iter().any(|sub| !names.insert(sub.name())) {
        return Err((
            StatusCode::BAD_REQUEST,
            error_json("duplicate_name", "batch names must be unique"),
        ));
    }

    // Short, SQL-only batches share one pinned WAL snapshot. Keep the same
    // lexical, authorizer, query_only and watchdog checks on every statement.
    if req.queries.len() <= 4
        && req
            .queries
            .iter()
            .all(|q| matches!(q, BatchSubquery::Sql { .. }))
    {
        let pool = state.read_pool.clone();
        return tokio::task::spawn_blocking(move || -> Result<BatchResponse, String> {
            let conn = pool.acquire()?;
            let (generation, as_of_seq) = conn
                .query_row(
                    "SELECT generation,built_through_seq FROM meta WHERE singleton=1",
                    [],
                    |r| Ok((r.get::<_, u64>(0)?.to_string(), r.get::<_, u64>(1)?)),
                )
                .map_err(|e| e.to_string())?;
            let mut results = BTreeMap::new();
            for query in req.queries {
                let BatchSubquery::Sql {
                    name,
                    sql,
                    params,
                    max_rows,
                    timeout_ms,
                } = query
                else {
                    unreachable!()
                };
                let item_start = Instant::now();
                let result = crate::sql_sandbox::execute_sandboxed_sql_on_conn(
                    &conn,
                    &SqlSandboxRequest {
                        sql,
                        params,
                        max_rows,
                        timeout_ms,
                        max_bytes: None,
                    },
                );
                let (data, error) = match result {
                    Ok(mut rows) => {
                        rows.generation = Some(generation.clone());
                        rows.as_of_seq = Some(as_of_seq);
                        (Some(json!(rows)), None)
                    }
                    Err(e) => (None, Some(json!(e))),
                };
                results.insert(
                    name,
                    BatchItemResult {
                        ok: error.is_none(),
                        data,
                        error,
                        elapsed_ms: item_start.elapsed().as_secs_f64() * 1000.,
                    },
                );
            }
            Ok(BatchResponse {
                query_count: results.len(),
                results,
                as_of_seq,
                generation,
                total_elapsed_ms: started.elapsed().as_secs_f64() * 1000.,
            })
        })
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                error_json("join_error", &e.to_string()),
            )
        })?
        .map_err(|e| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                error_json("storage_error", &e),
            )
        });
    }

    let probe = state.read_pool.clone();
    let (generation, built_through_seq) = tokio::task::spawn_blocking(move || probe.meta())
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                error_json("join_error", &e.to_string()),
            )
        })?
        .map_err(|e| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                error_json("storage_error", &e),
            )
        })?;
    let mut handles = Vec::with_capacity(req.queries.len());
    for sub in req.queries {
        let mut pool = state.read_pool.clone();
        pool.expected = Some((generation, built_through_seq));
        let secret = state.cursor_secret.clone();
        let auth_hash = state.authorization_hash.clone();
        handles.push(tokio::task::spawn_blocking(move || {
            let name = sub.name().to_owned();
            let item_start = Instant::now();
            let outcome = run_single_batch_item(
                sub,
                &pool,
                &secret,
                &auth_hash,
                generation,
                built_through_seq,
            );
            let elapsed_ms = item_start.elapsed().as_secs_f64() * 1_000.0;
            let entry = match outcome {
                Ok(data) => BatchItemResult {
                    ok: true,
                    data: Some(data),
                    error: None,
                    elapsed_ms,
                },
                Err(error) => BatchItemResult {
                    ok: false,
                    data: None,
                    error: Some(error),
                    elapsed_ms,
                },
            };
            (name, entry)
        }));
    }

    let mut results = BTreeMap::new();
    for handle in handles {
        match handle.await {
            Ok((name, entry)) => {
                results.insert(name, entry);
            }
            Err(join_err) => {
                results.insert(
                    "__internal_error".into(),
                    BatchItemResult {
                        ok: false,
                        data: None,
                        error: Some(error_json("internal_error", &join_err.to_string())),
                        elapsed_ms: 0.0,
                    },
                );
            }
        }
    }

    let query_count = results.len();
    Ok(BatchResponse {
        results,
        query_count,
        total_elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
        as_of_seq: built_through_seq,
        generation: generation.to_string(),
    })
}

fn run_single_batch_item(
    sub: BatchSubquery,
    pool: &ReadPool,
    secret: &[u8],
    auth_hash: &str,
    generation: u64,
    built_through_seq: u64,
) -> Result<Value, Value> {
    match sub {
        BatchSubquery::Sql {
            sql,
            params,
            max_rows,
            timeout_ms,
            ..
        } => execute_sandboxed_sql(
            pool,
            &SqlSandboxRequest {
                sql,
                params,
                max_rows,
                timeout_ms,
                max_bytes: None,
            },
        )
        .map(|res| serde_json::to_value(res).unwrap_or(Value::Null))
        .map_err(|e| serde_json::to_value(e).unwrap_or(Value::Null)),
        BatchSubquery::Sessionql {
            sessionql,
            parameters,
            page_size,
            include_explain,
            ..
        } => {
            let req: QueryRequest = serde_json::from_value(json!({
                "apiVersion": "query.usl.dev/v1",
                "query": { "sessionql": sessionql },
                "parameters": parameters,
                "page": { "size": page_size.unwrap_or(100) },
                "freshness": { "kind": "indexed" },
                "includeExplain": include_explain,
            }))
            .map_err(|e| error_json("invalid_request", &e.to_string()))?;
            execute_with_pool(
                req,
                pool,
                ExecutionContext {
                    secret,
                    authorization_hash: auth_hash,
                    generation,
                    built_through_seq,
                    committed_seq: built_through_seq,
                    now_ms: now_ms(),
                },
                false,
            )
        }
        BatchSubquery::Overview { params, .. } => {
            overview(pool, &params).map_err(|e| error_json("analytics_error", &e))
        }
        BatchSubquery::FileHistory { params, .. } => {
            file_history(pool, &params).map_err(|e| error_json("analytics_error", &e))
        }
        BatchSubquery::Failures { params, .. } => {
            failures(pool, &params).map_err(|e| error_json("analytics_error", &e))
        }
        BatchSubquery::Recap { params, .. } => {
            recap(pool, &params).map_err(|e| error_json("analytics_error", &e))
        }
    }
}

async fn handle_batch(
    State(state): State<K2LocalState>,
    Json(req): Json<BatchRequest>,
) -> Response {
    match execute_batch(&state, req).await {
        Ok(resp) => Json(resp).into_response(),
        Err((status, body)) => (status, Json(body)).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HttpSql {
    #[serde(flatten)]
    request: SqlSandboxRequest,
    named_params: Option<std::collections::BTreeMap<String, Value>>,
}
async fn handle_sql_sandbox(
    State(state): State<K2LocalState>,
    Json(req): Json<HttpSql>,
) -> Response {
    let pool = state.read_pool.clone();
    match tokio::task::spawn_blocking(move || {
        crate::sql_sandbox::execute_named(&pool, &req.request, req.named_params.as_ref())
    })
    .await
    {
        Ok(Ok(result)) => Json(result).into_response(),
        Ok(Err(err)) => {
            let status = if err.code == "sql_denied" {
                StatusCode::FORBIDDEN
            } else if err.code == "sql_timeout" {
                StatusCode::REQUEST_TIMEOUT
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, Json(err)).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(error_json("internal_error", &e.to_string())),
        )
            .into_response(),
    }
}

async fn handle_overview(
    State(state): State<K2LocalState>,
    Json(req): Json<OverviewRequest>,
) -> Response {
    let pool = state.read_pool.clone();
    match tokio::task::spawn_blocking(move || overview(&pool, &req)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => (
            StatusCode::BAD_REQUEST,
            Json(error_json("analytics_error", &e)),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(error_json("internal_error", &e.to_string())),
        )
            .into_response(),
    }
}

async fn handle_file_history(
    State(state): State<K2LocalState>,
    Json(req): Json<FileHistoryRequest>,
) -> Response {
    let pool = state.read_pool.clone();
    match tokio::task::spawn_blocking(move || file_history(&pool, &req)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => (
            StatusCode::BAD_REQUEST,
            Json(error_json("analytics_error", &e)),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(error_json("internal_error", &e.to_string())),
        )
            .into_response(),
    }
}

async fn handle_failures(
    State(state): State<K2LocalState>,
    Json(req): Json<FailuresRequest>,
) -> Response {
    let pool = state.read_pool.clone();
    match tokio::task::spawn_blocking(move || failures(&pool, &req)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => (
            StatusCode::BAD_REQUEST,
            Json(error_json("analytics_error", &e)),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(error_json("internal_error", &e.to_string())),
        )
            .into_response(),
    }
}

async fn handle_recap(
    State(state): State<K2LocalState>,
    Json(req): Json<RecapRequest>,
) -> Response {
    let pool = state.read_pool.clone();
    match tokio::task::spawn_blocking(move || recap(&pool, &req)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => (
            StatusCode::BAD_REQUEST,
            Json(error_json("analytics_error", &e)),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(error_json("internal_error", &e.to_string())),
        )
            .into_response(),
    }
}

async fn handle_memory_export(
    State(state): State<K2LocalState>,
    Json(req): Json<MemoryExportOptions>,
) -> Response {
    let pool = state.read_pool.clone();
    match tokio::task::spawn_blocking(move || export_memories_markdown(&pool, &req)).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(e)) => (
            StatusCode::BAD_REQUEST,
            Json(error_json("export_error", &e)),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(error_json("internal_error", &e.to_string())),
        )
            .into_response(),
    }
}

// ---------------------------------------------------------------------------
// Remote Multi-Machine Sync Router & Fail-Closed Guard Middleware
// ---------------------------------------------------------------------------

/// Build the fail-closed remote sync router.
///
/// Middleware executes BEFORE any request body is buffered:
/// 1. Rejects all `OPTIONS` / CORS preflights with `403 Forbidden` (no CORS headers).
/// 2. Rejects any cross-origin `Origin` header with `403 Forbidden`.
/// 3. Validates TCP peer IP (`ConnectInfo<SocketAddr>`) against Loopback / Tailscale / RFC1918
///    (and hard-rejects IPv4-mapped IPv6 bypasses).
/// 4. Verifies `Authorization: Bearer <token>` via constant-time SHA-256 comparison BEFORE
///    reading the request body.
pub fn remote_router(node: Arc<RemoteSyncNode>) -> Router {
    Router::new()
        .route("/v1/remote/status", get(handle_remote_status))
        .route("/v1/remote/handshake", post(handle_remote_handshake))
        .route("/v1/remote/push", post(handle_remote_push))
        .route("/v1/remote/pull", post(handle_remote_pull))
        .route("/v1/remote/query", post(handle_remote_query))
        .fallback(handle_remote_fallback)
        .layer(DefaultBodyLimit::max(
            // Base64 wire bytes plus room for padding and the JSON envelope.
            (MAX_SYNC_COMPRESSED_BYTES * 4 / 3) + 1024 * 1024,
        ))
        .layer(middleware::from_fn_with_state(
            node.clone(),
            remote_security_guard,
        ))
        .with_state(node)
}

async fn remote_security_guard(
    State(node): State<Arc<RemoteSyncNode>>,
    req: Request<Body>,
    next: Next,
) -> Response {
    // 1. Hard-reject CORS OPTIONS preflights (never emit Access-Control-Allow-*)
    if req.method() == Method::OPTIONS
        || req.headers().contains_key("access-control-request-method")
    {
        return (
            StatusCode::FORBIDDEN,
            Json(error_json(
                "cors_forbidden",
                "CORS OPTIONS preflight requests are strictly rejected",
            )),
        )
            .into_response();
    }

    // 2. Reject browser cross-origin Origin headers
    if req.headers().contains_key(header::ORIGIN) {
        return (
            StatusCode::FORBIDDEN,
            Json(error_json(
                "origin_forbidden",
                "Origin header is forbidden on remote sync endpoints",
            )),
        )
            .into_response();
    }

    // 3. The transport must supply a verified TCP peer before authentication.
    let Some(ConnectInfo(peer)) = req.extensions().get::<ConnectInfo<SocketAddr>>() else {
        return (
            StatusCode::FORBIDDEN,
            Json(error_json(
                "network_policy_denied",
                "missing TCP peer address",
            )),
        )
            .into_response();
    };
    if let Err(err) = validate_network_ip(peer.ip()) {
        return (
            StatusCode::FORBIDDEN,
            Json(error_json(err.code, &err.message)),
        )
            .into_response();
    }

    // 4. Constant-time SHA-256 Bearer auth BEFORE reading any body bytes
    if !check_bearer_auth(req.headers(), &node) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(error_json(
                "permission_denied",
                "invalid or missing bearer token",
            )),
        )
            .into_response();
    }

    next.run(req).await
}

fn check_bearer_auth(headers: &HeaderMap, node: &RemoteSyncNode) -> bool {
    let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    else {
        return false;
    };
    node.verify_bearer_token(token)
}

async fn handle_remote_fallback(req: Request<Body>) -> Response {
    if req.method() == Method::OPTIONS {
        return (
            StatusCode::FORBIDDEN,
            Json(error_json("cors_forbidden", "OPTIONS is forbidden")),
        )
            .into_response();
    }
    (
        StatusCode::NOT_FOUND,
        Json(error_json("not_found", "unknown remote endpoint")),
    )
        .into_response()
}

async fn handle_remote_status(State(node): State<Arc<RemoteSyncNode>>) -> Response {
    Json(node.status_snapshot()).into_response()
}

async fn handle_remote_handshake(
    State(node): State<Arc<RemoteSyncNode>>,
    Json(req): Json<HandshakeRequest>,
) -> Response {
    match tokio::task::spawn_blocking(move || node.handshake(&req)).await {
        Ok(Ok(resp)) => Json(resp).into_response(),
        Ok(Err(err)) => remote_err_response(err),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(error_json("internal_error", &e.to_string())),
        )
            .into_response(),
    }
}

async fn handle_remote_push(
    State(node): State<Arc<RemoteSyncNode>>,
    Json(req): Json<PushBatchRequest>,
) -> Response {
    match tokio::task::spawn_blocking(move || node.apply_push(&req)).await {
        Ok(Ok(resp)) => Json(resp).into_response(),
        Ok(Err(err)) => remote_err_response(err),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(error_json("internal_error", &e.to_string())),
        )
            .into_response(),
    }
}

async fn handle_remote_pull(
    State(node): State<Arc<RemoteSyncNode>>,
    Json(req): Json<PullRequest>,
) -> Response {
    match tokio::task::spawn_blocking(move || node.pull(&req)).await {
        Ok(Ok(resp)) => Json(resp).into_response(),
        Ok(Err(err)) => remote_err_response(err),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(error_json("internal_error", &e.to_string())),
        )
            .into_response(),
    }
}

async fn handle_remote_query(
    State(node): State<Arc<RemoteSyncNode>>,
    Json(req): Json<RemoteQueryRequest>,
) -> Response {
    match tokio::task::spawn_blocking(move || node.execute_remote_query(&req)).await {
        Ok(Ok(resp)) => Json(resp).into_response(),
        Ok(Err(err)) => remote_err_response(err),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(error_json("internal_error", &e.to_string())),
        )
            .into_response(),
    }
}

fn remote_err_response(err: RemoteSyncError) -> Response {
    let status = match &err {
        RemoteSyncError::MachineIdConflict(_) => StatusCode::CONFLICT,
        RemoteSyncError::BadRequest(_) => StatusCode::BAD_REQUEST,
        RemoteSyncError::Unauthorized(_) => StatusCode::UNAUTHORIZED,
        RemoteSyncError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    let retryable = matches!(err, RemoteSyncError::MachineIdConflict(_));
    (
        status,
        Json(json!({
            "code": err.code(),
            "message": err.message(),
            "details": {},
            "retryable": retryable,
        })),
    )
        .into_response()
}

/// Handle to a running fail-closed remote sync HTTP server.
pub struct RunningRemoteServer {
    pub local_addr: SocketAddr,
    shutdown: Option<oneshot::Sender<()>>,
}

impl RunningRemoteServer {
    pub fn stop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for RunningRemoteServer {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Start a fail-closed multi-machine sync server bound strictly to an allowed
/// Loopback, Tailscale, or RFC1918 LAN address.
pub async fn start_remote_server(
    bind_addr: SocketAddr,
    node: Arc<RemoteSyncNode>,
) -> Result<RunningRemoteServer, String> {
    validate_bind_addr(bind_addr).map_err(|e| e.to_string())?;
    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|e| format!("failed to bind {bind_addr}: {e}"))?;
    let local_addr = listener.local_addr().map_err(|e| e.to_string())?;
    let app = remote_router(node);
    let (tx, rx) = oneshot::channel();
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async {
            let _ = rx.await;
        })
        .await;
    });
    Ok(RunningRemoteServer {
        local_addr,
        shutdown: Some(tx),
    })
}

fn error_json(code: &str, message: &str) -> Value {
    json!({
        "code": code,
        "message": message,
        "details": {},
        "retryable": false,
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
