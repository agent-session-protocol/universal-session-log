//! Wave 4 Track H-Rust HTTP routes for 18-harness native writeback & `--resume`:
//! - `GET  /v1/harnesses/targets`
//! - `POST /v1/harnesses/writeback`
//!
//! Inherits the daemon's Localhost Bearer + Host/Origin security policy when
//! mounted via [`router_with_guard`], and also provides a standalone [`router`]
//! constructor for isolated unit/integration testing.

use crate::providers::writeback::{
    list_harness_targets, writeback_session, WritebackError, WritebackRequest,
};
use crate::read_pool::ReadPool;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;

pub type AuthCheckFn =
    Arc<dyn Fn(&HeaderMap, bool) -> Result<(), Response> + Send + Sync>;

#[derive(Clone)]
pub struct HRouteState {
    pub read_pool: Arc<dyn Fn() -> ReadPool + Send + Sync>,
    pub sesdb_home: PathBuf,
    pub user_home: Option<PathBuf>,
    pub auth_guard: Option<AuthCheckFn>,
}

impl HRouteState {
    pub fn new(read_pool: ReadPool, sesdb_home: PathBuf) -> Self {
        Self {
            read_pool: Arc::new(move || read_pool.clone()),
            sesdb_home,
            user_home: None,
            auth_guard: None,
        }
    }

    pub fn with_user_home(mut self, home: PathBuf) -> Self {
        self.user_home = Some(home);
        self
    }

    pub fn with_auth_guard(mut self, guard: AuthCheckFn) -> Self {
        self.auth_guard = Some(guard);
        self
    }

    fn effective_user_home(&self) -> PathBuf {
        self.user_home.clone().unwrap_or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("."))
        })
    }
}

/// Standalone Axum router for `/v1/harnesses/targets` and `/v1/harnesses/writeback`.
pub fn router(state: HRouteState) -> Router {
    Router::new()
        .route("/v1/harnesses/targets", get(handle_list_targets))
        .route("/v1/harnesses/writeback", post(handle_writeback))
        .with_state(state)
}

async fn handle_list_targets(
    State(state): State<HRouteState>,
    headers: HeaderMap,
) -> Response {
    if let Some(ref guard) = state.auth_guard {
        if let Err(resp) = guard(&headers, false) {
            return resp;
        }
    }
    let home = state.effective_user_home();
    Json(list_harness_targets(&home)).into_response()
}

async fn handle_writeback(
    State(state): State<HRouteState>,
    headers: HeaderMap,
    Json(req): Json<WritebackRequest>,
) -> Response {
    if let Some(ref guard) = state.auth_guard {
        if let Err(resp) = guard(&headers, true) {
            return resp;
        }
    }
    let pool = (state.read_pool)();
    let sesdb_home = state.sesdb_home.clone();
    let user_home = state.effective_user_home();

    match tokio::task::spawn_blocking(move || {
        writeback_session(&pool, &sesdb_home, &user_home, &req)
    })
    .await
    {
        Ok(Ok(resp)) => Json(resp).into_response(),
        Ok(Err(err)) => writeback_err_response(err),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "ok": false,
                "code": "internal_error",
                "message": e.to_string(),
                "details": {},
                "retryable": false,
            })),
        )
            .into_response(),
    }
}

fn writeback_err_response(err: WritebackError) -> Response {
    let status = match &err {
        WritebackError::BadRequest(_) => StatusCode::BAD_REQUEST,
        WritebackError::NotFound(_) => StatusCode::NOT_FOUND,
        WritebackError::Conflict(_) => StatusCode::CONFLICT,
        WritebackError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (
        status,
        Json(json!({
            "ok": false,
            "code": err.code(),
            "message": err.message(),
            "details": {},
            "retryable": false,
        })),
    )
        .into_response()
}
