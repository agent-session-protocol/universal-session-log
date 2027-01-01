//! Fail-closed multi-machine L1 delta sync server & client (Tailscale / LAN / Loopback).
//!
//! Security & protocol guarantees:
//! - Fail-closed network boundary: allows ONLY Loopback (`127.0.0.0/8`, `::1`),
//!   Tailscale CGNAT/ULA (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`), and RFC1918
//!   private LAN (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`). Hard-rejects
//!   `0.0.0.0`, `::`, public IPs, IPv4-mapped IPv6 bypasses (`::ffff:x.x.x.x`),
//!   and CORS `OPTIONS` preflights.
//! - Auth: server persists only SHA-256 digests of Bearer tokens (`0600`) and
//!   performs constant-time verification BEFORE reading large request bodies.
//! - Anti-clone identity: client `machine.json` (`0600`) binds a hashed hardware
//!   fingerprint (macOS `IOPlatformUUID` / Linux `/etc/machine-id`). Fingerprint
//!   drift or server `409 machine_id_conflict` automatically rotates `machine_id`
//!   and resets sync cursors.
//! - Namespace isolation: remote pushed sessions are isolated as `<machine_id>@<session_id>`.
//! - Delta sync: Zstd-compressed batches with SHA-256 idempotent deduplication,
//!   incremental `from_seq` pull, and cross-machine federated read-only query.

use crate::analytics::{
    failures, file_history, overview, recap, FailuresRequest, FileHistoryRequest, OverviewRequest,
    RecapRequest,
};
use crate::index::Sidecar;
use crate::model::{
    CanonicalEventBody, MemoryRecord, NativeEvidence, KIND_CANONICAL_EVENT, KIND_EVIDENCE,
    KIND_MEMORY,
};
use crate::query_engine::{execute_with_pool, ExecutionContext, QueryRequest};
use crate::read_pool::ReadPool;
use crate::sql_sandbox::{execute_sandboxed_sql, SqlSandboxRequest};
use crate::{canonical_session_id, event_id, Paths};
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use usl_core::{Record, SessionId, Store, StoreOpts, StoredRecord};

pub const SYNC_PROTOCOL_VERSION: &str = "sesdb.sync/v1";
pub const MAX_SYNC_COMPRESSED_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const MAX_SYNC_UNCOMPRESSED_BYTES: usize = 64 * 1024 * 1024; // 64 MiB
pub const MAX_PULL_LIMIT: usize = 5_000;

// ---------------------------------------------------------------------------
// Fail-Closed Network Policy
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NetworkClass {
    Loopback,
    Tailscale,
    Rfc1918Lan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkPolicyError {
    pub code: &'static str,
    pub message: String,
}

impl std::fmt::Display for NetworkPolicyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for NetworkPolicyError {}

/// Fail-closed IP validator for both bind addresses and incoming peer IPs.
///
/// Explicitly rejects:
/// - IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) to prevent dual-stack bypasses
/// - Unspecified wildcard addresses (`0.0.0.0`, `::`)
/// - Public internet, multicast, link-local, and non-Tailscale IPv6 addresses
pub fn validate_network_ip(ip: IpAddr) -> Result<NetworkClass, NetworkPolicyError> {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_unspecified() {
                return Err(NetworkPolicyError {
                    code: "network_policy_denied",
                    message: format!("wildcard bind/peer address {v4} is forbidden"),
                });
            }
            let octets = v4.octets();
            if v4.is_loopback() {
                return Ok(NetworkClass::Loopback);
            }
            // Tailscale CGNAT: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
            if octets[0] == 100 && (octets[1] & 0b1100_0000) == 64 {
                return Ok(NetworkClass::Tailscale);
            }
            // RFC1918 private LAN: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
            if octets[0] == 10
                || (octets[0] == 172 && (16..=31).contains(&octets[1]))
                || (octets[0] == 192 && octets[1] == 168)
            {
                return Ok(NetworkClass::Rfc1918Lan);
            }
            Err(NetworkPolicyError {
                code: "network_policy_denied",
                message: format!(
                    "IPv4 address {v4} is outside Loopback, Tailscale (100.64.0.0/10), and RFC1918 LAN ranges"
                ),
            })
        }
        IpAddr::V6(v6) => {
            if v6.to_ipv4_mapped().is_some() {
                return Err(NetworkPolicyError {
                    code: "network_policy_denied",
                    message: format!("IPv4-mapped IPv6 address {v6} is explicitly rejected"),
                });
            }
            if v6.is_unspecified() {
                return Err(NetworkPolicyError {
                    code: "network_policy_denied",
                    message: format!("wildcard IPv6 address {v6} is forbidden"),
                });
            }
            if v6.is_loopback() {
                return Ok(NetworkClass::Loopback);
            }
            // Tailscale IPv6 ULA: fd7a:115c:a1e0::/48
            let segs = v6.segments();
            if segs[0] == 0xfd7a && segs[1] == 0x115c && segs[2] == 0xa1e0 {
                return Ok(NetworkClass::Tailscale);
            }
            Err(NetworkPolicyError {
                code: "network_policy_denied",
                message: format!(
                    "IPv6 address {v6} is outside ::1 and Tailscale ULA (fd7a:115c:a1e0::/48)"
                ),
            })
        }
    }
}

pub fn validate_bind_addr(addr: SocketAddr) -> Result<NetworkClass, NetworkPolicyError> {
    validate_network_ip(addr.ip())
}

// ---------------------------------------------------------------------------
// Constant-Time SHA-256 Token Store (0600, no plaintext persisted)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAuthFile {
    token_hashes: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct RemoteAuthStore {
    path: PathBuf,
    token_hashes: Vec<String>,
}

impl RemoteAuthStore {
    pub fn load_or_create(home: &Path) -> Result<Self, String> {
        let path = home.join("remote/auth.json");
        let token_hashes = if path.exists() {
            let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
            let parsed: PersistedAuthFile =
                serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            parsed.token_hashes
        } else {
            Vec::new()
        };
        Ok(Self { path, token_hashes })
    }

    /// Generate a fresh 256-bit Bearer token, persisting ONLY its SHA-256 hex digest (`0600`).
    pub fn issue_token(&mut self) -> Result<String, String> {
        let mut raw = [0u8; 32];
        rand::rng().fill_bytes(&mut raw);
        let token = hex::encode(raw);
        self.register_token(&token)?;
        Ok(token)
    }

    /// Register an existing token by hashing it with SHA-256 and persisting ONLY the digest (`0600`).
    pub fn register_token(&mut self, plaintext_token: &str) -> Result<String, String> {
        if plaintext_token.len() < 16 {
            return Err("bearer token must be at least 16 characters".into());
        }
        let digest = sha256_hex(plaintext_token.as_bytes());
        if !self.token_hashes.contains(&digest) {
            self.token_hashes.push(digest.clone());
            self.persist()?;
        }
        Ok(digest)
    }

    /// Verify a Bearer token using constant-time comparison over SHA-256 digests.
    pub fn verify_token(&self, candidate_token: &str) -> bool {
        if candidate_token.is_empty() || self.token_hashes.is_empty() {
            return false;
        }
        let candidate_digest = sha256_hex(candidate_token.as_bytes());
        let mut matched = false;
        for stored in &self.token_hashes {
            if constant_time_eq(candidate_digest.as_bytes(), stored.as_bytes()) {
                matched = true;
            }
        }
        matched
    }

    pub fn auth_file_path(&self) -> &Path {
        &self.path
    }

    fn persist(&self) -> Result<(), String> {
        write_json_atomic_private(
            &self.path,
            &PersistedAuthFile {
                token_hashes: self.token_hashes.clone(),
            },
        )
        .map_err(|e| e.to_string())
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

// ---------------------------------------------------------------------------
// Hardware Fingerprint & Anti-Clone Machine Identity (`machine.json`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineIdentity {
    pub machine_id: String,
    pub label: String,
    pub hardware_fingerprint_hash: String,
    pub created_at_ms: u64,
    pub rotated_count: u64,
    #[serde(default)]
    pub remote_cursors: BTreeMap<String, u64>,
    #[serde(default)]
    pub pull_cursors: BTreeMap<String, u64>,
}

/// Detect the local machine's hardware fingerprint and return its SHA-256 hex digest.
///
/// - macOS: reads `IOPlatformUUID` from `ioreg -rd1 -c IOPlatformExpertDevice`.
/// - Linux: reads `/etc/machine-id` (or `/var/lib/dbus/machine-id`).
/// - Override for deterministic tests: `SESDB_HARDWARE_FINGERPRINT_OVERRIDE`.
pub fn detect_hardware_fingerprint() -> String {
    if let Ok(override_fp) = std::env::var("SESDB_HARDWARE_FINGERPRINT_OVERRIDE") {
        if !override_fp.trim().is_empty() {
            return sha256_hex(override_fp.trim().as_bytes());
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = std::process::Command::new("ioreg")
            .args(["-rd1", "-c", "IOPlatformExpertDevice"])
            .output()
        {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                for line in text.lines() {
                    if line.contains("IOPlatformUUID") {
                        if let Some(uuid) = line.split('"').nth(3) {
                            if !uuid.is_empty() {
                                return sha256_hex(format!("macos:{uuid}").as_bytes());
                            }
                        }
                    }
                }
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        for path in ["/etc/machine-id", "/var/lib/dbus/machine-id"] {
            if let Ok(raw) = std::fs::read_to_string(path) {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    return sha256_hex(format!("linux:{trimmed}").as_bytes());
                }
            }
        }
    }
    // Portable fallback
    let host = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "unknown-host".into());
    sha256_hex(format!("fallback:{host}").as_bytes())
}

fn generate_machine_id() -> String {
    let mut bytes = [0u8; 8];
    rand::rng().fill_bytes(&mut bytes);
    format!("m-{}", hex::encode(bytes))
}

impl MachineIdentity {
    pub fn file_path(home: &Path) -> PathBuf {
        home.join("remote/machine.json")
    }

    pub fn load_or_create(home: &Path, label: &str) -> Result<(Self, bool), String> {
        let fp = detect_hardware_fingerprint();
        Self::load_or_create_with_fingerprint(home, label, &fp)
    }

    /// Load `machine.json` or initialize a new identity. If the persisted
    /// hardware fingerprint differs from `current_fp` (e.g., cloned VM or copied
    /// `~/.sesdb`), automatically rotates `machine_id`, clears all remote cursors,
    /// persists `machine.json` with `0600` permissions, and returns `(identity, true)`.
    pub fn load_or_create_with_fingerprint(
        home: &Path,
        label: &str,
        current_fp: &str,
    ) -> Result<(Self, bool), String> {
        let path = Self::file_path(home);
        if path.exists() {
            let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
            let mut existing: MachineIdentity =
                serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            if !constant_time_eq(
                existing.hardware_fingerprint_hash.as_bytes(),
                current_fp.as_bytes(),
            ) {
                existing.machine_id = generate_machine_id();
                existing.hardware_fingerprint_hash = current_fp.to_owned();
                existing.rotated_count = existing.rotated_count.saturating_add(1);
                existing.remote_cursors.clear();
                existing.pull_cursors.clear();
                existing.save(home)?;
                return Ok((existing, true));
            }
            return Ok((existing, false));
        }

        let created = MachineIdentity {
            machine_id: generate_machine_id(),
            label: label.to_owned(),
            hardware_fingerprint_hash: current_fp.to_owned(),
            created_at_ms: now_ms(),
            rotated_count: 0,
            remote_cursors: BTreeMap::new(),
            pull_cursors: BTreeMap::new(),
        };
        created.save(home)?;
        Ok((created, false))
    }

    /// Rotate `machine_id` and reset sync cursors after receiving `409 machine_id_conflict`.
    pub fn rotate_on_conflict(
        &mut self,
        home: &Path,
        remote_key: Option<&str>,
    ) -> Result<(), String> {
        self.machine_id = generate_machine_id();
        self.rotated_count = self.rotated_count.saturating_add(1);
        if let Some(key) = remote_key {
            self.remote_cursors.remove(key);
        } else {
            self.remote_cursors.clear();
        }
        self.save(home)
    }

    pub fn save(&self, home: &Path) -> Result<(), String> {
        write_json_atomic_private(&Self::file_path(home), self).map_err(|e| e.to_string())
    }
}

// ---------------------------------------------------------------------------
// Namespace Isolation Helpers
// ---------------------------------------------------------------------------

/// Isolate a remote session identifier under `<machine_id>@<session_id>`.
pub fn namespace_session_id(machine_id: &str, session_id: &str) -> String {
    let prefix = format!("{machine_id}@");
    if session_id.starts_with(&prefix) {
        session_id.to_owned()
    } else {
        format!("{prefix}{session_id}")
    }
}

// ---------------------------------------------------------------------------
// Wire Protocol Types & Zstd Framing
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncWireRecord {
    pub seq: u64,
    pub session_id: String,
    pub kind: u8,
    pub ts_ms: u64,
    pub body_base64: String,
}

impl SyncWireRecord {
    pub fn from_stored(rec: &StoredRecord) -> Self {
        Self {
            seq: rec.seq,
            session_id: rec.session_id.to_hex(),
            kind: rec.kind,
            ts_ms: rec.ts_ms,
            body_base64: base64::engine::general_purpose::STANDARD.encode(&rec.body),
        }
    }

    pub fn body_bytes(&self) -> Result<Vec<u8>, String> {
        base64::engine::general_purpose::STANDARD
            .decode(&self.body_base64)
            .map_err(|e| format!("invalid base64 body: {e}"))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeRequest {
    pub machine_id: String,
    pub hardware_fingerprint_hash: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub protocol_version: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeResponse {
    pub ok: bool,
    pub protocol_version: String,
    pub server_machine_id: String,
    pub accepted_machine_id: String,
    pub server_next_seq: u64,
    pub last_acked_source_seq: u64,
    pub capabilities: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushBatchRequest {
    pub machine_id: String,
    pub hardware_fingerprint_hash: String,
    /// SHA-256 hex digest of the canonical uncompressed JSON records array.
    pub batch_sha256: String,
    /// `"zstd-base64"` or `"plain"`.
    #[serde(default = "default_zstd_encoding")]
    pub encoding: String,
    #[serde(default)]
    pub compressed_base64: Option<String>,
    #[serde(default)]
    pub records: Option<Vec<SyncWireRecord>>,
}

fn default_zstd_encoding() -> String {
    "zstd-base64".into()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushBatchResponse {
    pub ok: bool,
    pub deduplicated: bool,
    pub accepted_records: usize,
    pub skipped_records: usize,
    pub server_next_seq: u64,
    pub acked_source_seq: u64,
    pub batch_sha256: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    #[serde(default)]
    pub from_seq: u64,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub exclude_machine_id: Option<String>,
    #[serde(default = "default_true")]
    pub compress: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullResponse {
    pub ok: bool,
    pub server_machine_id: String,
    pub encoding: String,
    pub batch_sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compressed_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub records: Option<Vec<SyncWireRecord>>,
    pub record_count: usize,
    pub from_seq: u64,
    pub next_from_seq: u64,
    pub server_next_seq: u64,
    pub has_more: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RemoteQueryPayload {
    Sql {
        sql: String,
        #[serde(default)]
        params: Vec<Value>,
        #[serde(default)]
        max_rows: Option<usize>,
        #[serde(default)]
        timeout_ms: Option<u64>,
    },
    Sessionql {
        sessionql: String,
        #[serde(default)]
        parameters: BTreeMap<String, Value>,
        #[serde(default)]
        page_size: Option<usize>,
        #[serde(default)]
        include_explain: bool,
    },
    Overview {
        #[serde(default)]
        params: OverviewRequest,
    },
    FileHistory {
        params: FileHistoryRequest,
    },
    Failures {
        #[serde(default)]
        params: FailuresRequest,
    },
    Recap {
        #[serde(default)]
        params: RecapRequest,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteQueryRequest {
    pub query: RemoteQueryPayload,
    #[serde(default)]
    pub include_peers: bool,
}

/// Compress records with Zstd and return `(compressed_base64, uncompressed_sha256)`.
pub fn compress_wire_records(records: &[SyncWireRecord]) -> Result<(String, String), String> {
    let raw_json = serde_json::to_vec(records).map_err(|e| e.to_string())?;
    let batch_sha256 = sha256_hex(&raw_json);
    let compressed = zstd::bulk::compress(&raw_json, 3).map_err(|e| e.to_string())?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(compressed);
    Ok((encoded, batch_sha256))
}

/// Decompress Zstd-encoded records with strict decompression bomb limits and
/// verify the SHA-256 digest of the canonical payload.
pub fn decompress_wire_records(
    compressed_base64: &str,
    expected_sha256: &str,
) -> Result<Vec<SyncWireRecord>, String> {
    let compressed = base64::engine::general_purpose::STANDARD
        .decode(compressed_base64)
        .map_err(|e| format!("invalid base64 zstd batch: {e}"))?;
    if compressed.len() > MAX_SYNC_COMPRESSED_BYTES {
        return Err("compressed batch exceeds 16 MiB limit".into());
    }
    let decoder = zstd::stream::read::Decoder::new(&compressed[..])
        .map_err(|e| format!("zstd decode init failed: {e}"))?;
    let mut limited = decoder.take((MAX_SYNC_UNCOMPRESSED_BYTES + 1) as u64);
    let mut raw = Vec::new();
    limited
        .read_to_end(&mut raw)
        .map_err(|e| format!("zstd decompression failed: {e}"))?;
    if raw.len() > MAX_SYNC_UNCOMPRESSED_BYTES {
        return Err("decompressed batch exceeds 64 MiB limit".into());
    }
    let actual_sha256 = sha256_hex(&raw);
    if !constant_time_eq(actual_sha256.as_bytes(), expected_sha256.as_bytes()) {
        return Err(format!(
            "batch SHA-256 mismatch: expected {expected_sha256}, computed {actual_sha256}"
        ));
    }
    serde_json::from_slice(&raw).map_err(|e| format!("invalid wire records JSON: {e}"))
}

// ---------------------------------------------------------------------------
// Server-Side Peer Registry & Sync Node State
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerEntry {
    pub machine_id: String,
    pub hardware_fingerprint_hash: String,
    pub label: String,
    pub last_seen_ms: u64,
    pub last_acked_source_seq: u64,
    pub total_pushed_records: u64,
}

#[derive(Clone, Debug)]
pub enum RemoteSyncError {
    MachineIdConflict(String),
    BadRequest(String),
    Unauthorized(String),
    Internal(String),
}

impl RemoteSyncError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::MachineIdConflict(_) => "machine_id_conflict",
            Self::BadRequest(_) => "invalid_request",
            Self::Unauthorized(_) => "permission_denied",
            Self::Internal(_) => "storage_error",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::MachineIdConflict(m)
            | Self::BadRequest(m)
            | Self::Unauthorized(m)
            | Self::Internal(m) => m,
        }
    }
}

use crate::read_service::{ReadService, WriteHandle};
pub struct StorageSlot(Option<Mutex<SyncStorage>>);
impl StorageSlot {
    pub fn lock(&self) -> Result<std::sync::MutexGuard<'_, SyncStorage>, String> {
        self.0
            .as_ref()
            .ok_or("daemon-owned storage")?
            .lock()
            .map_err(|_| "storage lock poisoned".into())
    }
}
pub struct SyncStorage {
    pub store: Store,
    pub sidecar: Sidecar,
}

/// Complete multi-machine sync server state for a SesDB node.
pub struct RemoteSyncNode {
    pub paths: Paths,
    pub storage: StorageSlot,
    daemon: Option<(ReadService, WriteHandle)>,
    pub read_pool: ReadPool,
    pub auth: Arc<Mutex<RemoteAuthStore>>,
    pub server_identity: MachineIdentity,
    peers: Arc<Mutex<BTreeMap<String, PeerEntry>>>,
    applied_batches: Arc<Mutex<HashSet<String>>>,
}

impl RemoteSyncNode {
    pub fn from_daemon(
        reads: ReadService,
        writes: WriteHandle,
        label: &str,
    ) -> Result<Self, String> {
        let paths = reads.paths.clone();
        let auth = RemoteAuthStore::load_or_create(&paths.home)?;
        let (server_identity, _) = MachineIdentity::load_or_create(&paths.home, label)?;
        let peers = load_json_or_default(&paths.home.join("remote/peers.json"));
        let applied_batches = load_json_or_default(&paths.home.join("remote/applied_batches.json"));
        Ok(Self {
            paths,
            storage: StorageSlot(None),
            read_pool: ReadPool::live(reads.clone()),
            daemon: Some((reads, writes)),
            auth: Arc::new(Mutex::new(auth)),
            server_identity,
            peers: Arc::new(Mutex::new(peers)),
            applied_batches: Arc::new(Mutex::new(applied_batches)),
        })
    }
    fn next_seq(&self) -> Result<u64, RemoteSyncError> {
        if let Some((r, _)) = &self.daemon {
            return Ok(r.snapshot().log.next_seq);
        }
        Ok(self
            .storage
            .lock()
            .map_err(RemoteSyncError::Internal)?
            .store
            .next_seq())
    }
    fn scan(&self, from: u64, limit: usize) -> Result<(Vec<StoredRecord>, u64), String> {
        if let Some((r, _)) = &self.daemon {
            let p = r.snapshot();
            return Ok((
                p.log
                    .scan_frames_from(from, limit)
                    .map_err(|e| e.to_string())?,
                p.log.next_seq,
            ));
        }
        let storage = self.storage.lock()?;
        Ok((
            storage
                .store
                .scan_all_limited(from, limit)
                .map_err(|e| e.to_string())?,
            storage.store.next_seq(),
        ))
    }

    pub fn open(paths: Paths, label: &str) -> Result<Self, String> {
        std::fs::create_dir_all(&paths.home).map_err(|e| e.to_string())?;
        set_dir_private(&paths.home).map_err(|e| e.to_string())?;
        let store = if paths.log.exists() {
            Store::open(&paths.log, StoreOpts::default())
        } else {
            Store::create(&paths.log, StoreOpts::default())
        }
        .map_err(|e| e.to_string())?;
        let sidecar = Sidecar::open_or_rebuild(&paths.sqlite, &store)?;
        let read_pool = ReadPool::from_sidecar(&sidecar)?;
        let auth = RemoteAuthStore::load_or_create(&paths.home)?;
        let (server_identity, _) = MachineIdentity::load_or_create(&paths.home, label)?;
        let peers = load_json_or_default(&paths.home.join("remote/peers.json"));
        let applied_batches = load_json_or_default(&paths.home.join("remote/applied_batches.json"));

        Ok(Self {
            paths,
            storage: StorageSlot(Some(Mutex::new(SyncStorage { store, sidecar }))),
            daemon: None,
            read_pool,
            auth: Arc::new(Mutex::new(auth)),
            server_identity,
            peers: Arc::new(Mutex::new(peers)),
            applied_batches: Arc::new(Mutex::new(applied_batches)),
        })
    }

    pub fn open_with_fingerprint(
        paths: Paths,
        label: &str,
        hardware_fp: &str,
    ) -> Result<Self, String> {
        std::fs::create_dir_all(&paths.home).map_err(|e| e.to_string())?;
        set_dir_private(&paths.home).map_err(|e| e.to_string())?;
        let store = if paths.log.exists() {
            Store::open(&paths.log, StoreOpts::default())
        } else {
            Store::create(&paths.log, StoreOpts::default())
        }
        .map_err(|e| e.to_string())?;
        let sidecar = Sidecar::open_or_rebuild(&paths.sqlite, &store)?;
        let read_pool = ReadPool::from_sidecar(&sidecar)?;
        let auth = RemoteAuthStore::load_or_create(&paths.home)?;
        let (server_identity, _) =
            MachineIdentity::load_or_create_with_fingerprint(&paths.home, label, hardware_fp)?;
        let peers = load_json_or_default(&paths.home.join("remote/peers.json"));
        let applied_batches = load_json_or_default(&paths.home.join("remote/applied_batches.json"));

        Ok(Self {
            paths,
            storage: StorageSlot(Some(Mutex::new(SyncStorage { store, sidecar }))),
            daemon: None,
            read_pool,
            auth: Arc::new(Mutex::new(auth)),
            server_identity,
            peers: Arc::new(Mutex::new(peers)),
            applied_batches: Arc::new(Mutex::new(applied_batches)),
        })
    }

    pub fn issue_bearer_token(&self) -> Result<String, String> {
        self.auth
            .lock()
            .map_err(|_| "auth lock poisoned".to_string())?
            .issue_token()
    }

    pub fn register_bearer_token(&self, token: &str) -> Result<String, String> {
        self.auth
            .lock()
            .map_err(|_| "auth lock poisoned".to_string())?
            .register_token(token)
    }

    pub fn verify_bearer_token(&self, token: &str) -> bool {
        self.auth
            .lock()
            .map(|store| store.verify_token(token))
            .unwrap_or(false)
    }

    /// Append local records directly on this node and keep `Sidecar` + `ReadPool` fresh.
    pub fn append_local_records(&self, records: Vec<Record>) -> Result<Vec<u64>, String> {
        if records.is_empty() {
            return Ok(Vec::new());
        }
        if let Some((_, w)) = &self.daemon {
            return w.call(move |writer| {
                writer.ensure_projection()?;
                let start = writer.store.next_seq();
                writer.append_project(records)?;
                Ok((start..writer.store.next_seq()).collect())
            });
        }
        let mut storage = self
            .storage
            .lock()
            .map_err(|_| "storage lock poisoned".to_string())?;
        let seqs = storage
            .store
            .append_batch(&records)
            .map_err(|e| e.to_string())?;
        storage.store.flush().map_err(|e| e.to_string())?;
        let stored: Vec<StoredRecord> = records
            .iter()
            .zip(seqs.iter().copied())
            .map(|(r, seq)| StoredRecord::from_record(seq, r))
            .collect();
        storage.sidecar.project(&stored)?;
        self.read_pool.refresh_from_sidecar(&storage.sidecar)?;
        Ok(seqs)
    }

    pub fn status_snapshot(&self) -> Value {
        let next_seq = self.next_seq().unwrap_or(0);
        let peer_count = self.peers.lock().map(|p| p.len()).unwrap_or(0);
        let batch_count = self.applied_batches.lock().map(|b| b.len()).unwrap_or(0);
        json!({
            "ok": true,
            "protocolVersion": SYNC_PROTOCOL_VERSION,
            "serverMachineId": self.server_identity.machine_id,
            "label": self.server_identity.label,
            "serverNextSeq": next_seq,
            "registeredPeers": peer_count,
            "appliedBatches": batch_count,
            "poolStats": self.read_pool.stats(),
        })
    }

    fn verify_or_register_peer(
        &self,
        machine_id: &str,
        hardware_fp: &str,
        label: Option<&str>,
    ) -> Result<u64, RemoteSyncError> {
        if machine_id.trim().is_empty() || hardware_fp.trim().is_empty() {
            return Err(RemoteSyncError::BadRequest(
                "machineId and hardwareFingerprintHash are required".into(),
            ));
        }
        let mut peers = self
            .peers
            .lock()
            .map_err(|_| RemoteSyncError::Internal("peers lock poisoned".into()))?;
        let now = now_ms();
        if let Some(existing) = peers.get_mut(machine_id) {
            if !constant_time_eq(
                existing.hardware_fingerprint_hash.as_bytes(),
                hardware_fp.as_bytes(),
            ) {
                return Err(RemoteSyncError::MachineIdConflict(format!(
                    "machine_id '{machine_id}' is already bound to a different hardware fingerprint"
                )));
            }
            existing.last_seen_ms = now;
            if let Some(lbl) = label {
                existing.label = lbl.to_owned();
            }
            let acked = existing.last_acked_source_seq;
            let _ = write_json_atomic_private(&self.paths.home.join("remote/peers.json"), &*peers);
            return Ok(acked);
        }

        peers.insert(
            machine_id.to_owned(),
            PeerEntry {
                machine_id: machine_id.to_owned(),
                hardware_fingerprint_hash: hardware_fp.to_owned(),
                label: label.unwrap_or(machine_id).to_owned(),
                last_seen_ms: now,
                last_acked_source_seq: 0,
                total_pushed_records: 0,
            },
        );
        let _ = write_json_atomic_private(&self.paths.home.join("remote/peers.json"), &*peers);
        Ok(0)
    }

    pub fn handshake(&self, req: &HandshakeRequest) -> Result<HandshakeResponse, RemoteSyncError> {
        let last_acked = self.verify_or_register_peer(
            &req.machine_id,
            &req.hardware_fingerprint_hash,
            req.label.as_deref(),
        )?;
        let server_next_seq = self.next_seq()?;
        Ok(HandshakeResponse {
            ok: true,
            protocol_version: SYNC_PROTOCOL_VERSION.into(),
            server_machine_id: self.server_identity.machine_id.clone(),
            accepted_machine_id: req.machine_id.clone(),
            server_next_seq,
            last_acked_source_seq: last_acked,
            capabilities: vec![
                "zstd".into(),
                "sha256-dedup".into(),
                "delta-push".into(),
                "delta-pull".into(),
                "federated-query".into(),
            ],
        })
    }

    pub fn apply_push(&self, req: &PushBatchRequest) -> Result<PushBatchResponse, RemoteSyncError> {
        let prior_acked =
            self.verify_or_register_peer(&req.machine_id, &req.hardware_fingerprint_hash, None)?;

        if req.batch_sha256.len() != 64 || !req.batch_sha256.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(RemoteSyncError::BadRequest(
                "batchSha256 must be a 64-char hex SHA-256 digest".into(),
            ));
        }

        // Two peers can send byte-identical memory batches, each of which
        // must reach its own namespace. Still honor pre-upgrade receipts.
        let receipt = event_id(&[
            b"remote-batch",
            req.machine_id.as_bytes(),
            req.batch_sha256.as_bytes(),
        ]);
        {
            let applied = self
                .applied_batches
                .lock()
                .map_err(|_| RemoteSyncError::Internal("batch lock poisoned".into()))?;
            if applied.contains(&receipt) || applied.contains(&req.batch_sha256) {
                let server_next_seq = self.next_seq()?;
                return Ok(PushBatchResponse {
                    ok: true,
                    deduplicated: true,
                    accepted_records: 0,
                    skipped_records: 0,
                    server_next_seq,
                    acked_source_seq: prior_acked,
                    batch_sha256: req.batch_sha256.clone(),
                });
            }
        }

        let wire_records = match req.encoding.as_str() {
            "zstd-base64" => {
                let b64 = req.compressed_base64.as_deref().ok_or_else(|| {
                    RemoteSyncError::BadRequest(
                        "compressedBase64 is required for zstd-base64".into(),
                    )
                })?;
                decompress_wire_records(b64, &req.batch_sha256)
                    .map_err(RemoteSyncError::BadRequest)?
            }
            "plain" => {
                let recs = req.records.clone().ok_or_else(|| {
                    RemoteSyncError::BadRequest(
                        "records array is required for plain encoding".into(),
                    )
                })?;
                let raw = serde_json::to_vec(&recs)
                    .map_err(|e| RemoteSyncError::BadRequest(e.to_string()))?;
                let digest = sha256_hex(&raw);
                if !constant_time_eq(digest.as_bytes(), req.batch_sha256.as_bytes()) {
                    return Err(RemoteSyncError::BadRequest(
                        "batch SHA-256 mismatch for plain batch".into(),
                    ));
                }
                recs
            }
            other => {
                return Err(RemoteSyncError::BadRequest(format!(
                    "unsupported push encoding: {other}"
                )))
            }
        };

        let machine_id = req.machine_id.clone();
        let prepare = move |sidecar: &Sidecar, base_local_seq: u64| -> Result<_, RemoteSyncError> {
            let mut max_source_seq = prior_acked;
            let mut accepted = 0usize;
            let mut skipped = 0usize;
            let mut seq_remap: HashMap<u64, u64> = HashMap::new();
            let mut to_append: Vec<Record> = Vec::with_capacity(wire_records.len());

            for wire in &wire_records {
                max_source_seq = max_source_seq.max(wire.seq + 1);
                let raw_body = wire.body_bytes().map_err(RemoteSyncError::BadRequest)?;
                let target_local_seq = base_local_seq + to_append.len() as u64;

                match transform_remote_record(&machine_id, wire, &raw_body, &seq_remap, sidecar) {
                    Ok(Some(rec)) => {
                        seq_remap.insert(wire.seq, target_local_seq);
                        to_append.push(rec);
                        accepted += 1;
                    }
                    Ok(None) => {
                        skipped += 1;
                    }
                    Err(e) => return Err(RemoteSyncError::BadRequest(e)),
                }
            }

            Ok((to_append, accepted, skipped, max_source_seq))
        };
        let (server_next_seq, accepted, skipped, max_source_seq) = if let Some((_, w)) =
            &self.daemon
        {
            w.call(move |writer| {
                writer.ensure_projection()?;
                let (records, a, s, m) = match prepare(&writer.sidecar, writer.store.next_seq()) {
                    Ok(v) => v,
                    Err(e) => return Ok(Err(e)),
                };
                writer.append_project(records)?;
                Ok(Ok((writer.store.next_seq(), a, s, m)))
            })
            .map_err(RemoteSyncError::Internal)??
        } else {
            let mut storage = self.storage.lock().map_err(RemoteSyncError::Internal)?;
            let (to_append, accepted, skipped, max_source_seq) =
                prepare(&storage.sidecar, storage.store.next_seq())?;
            if !to_append.is_empty() {
                let seqs = storage
                    .store
                    .append_batch(&to_append)
                    .map_err(|e| RemoteSyncError::Internal(e.to_string()))?;
                storage
                    .store
                    .flush()
                    .map_err(|e| RemoteSyncError::Internal(e.to_string()))?;
                let stored: Vec<StoredRecord> = to_append
                    .iter()
                    .zip(seqs)
                    .map(|(rec, seq)| StoredRecord::from_record(seq, rec))
                    .collect();
                storage
                    .sidecar
                    .project(&stored)
                    .map_err(RemoteSyncError::Internal)?;
                self.read_pool
                    .refresh_from_sidecar(&storage.sidecar)
                    .map_err(RemoteSyncError::Internal)?;
            }
            (storage.store.next_seq(), accepted, skipped, max_source_seq)
        };

        {
            let mut applied = self
                .applied_batches
                .lock()
                .map_err(|_| RemoteSyncError::Internal("batch lock poisoned".into()))?;
            applied.insert(receipt);
            let _ = write_json_atomic_private(
                &self.paths.home.join("remote/applied_batches.json"),
                &*applied,
            );
        }
        {
            let mut peers = self
                .peers
                .lock()
                .map_err(|_| RemoteSyncError::Internal("peers lock poisoned".into()))?;
            if let Some(entry) = peers.get_mut(&req.machine_id) {
                entry.last_acked_source_seq = entry.last_acked_source_seq.max(max_source_seq);
                entry.total_pushed_records =
                    entry.total_pushed_records.saturating_add(accepted as u64);
                entry.last_seen_ms = now_ms();
                let _ =
                    write_json_atomic_private(&self.paths.home.join("remote/peers.json"), &*peers);
            }
        }

        Ok(PushBatchResponse {
            ok: true,
            deduplicated: false,
            accepted_records: accepted,
            skipped_records: skipped,
            server_next_seq,
            acked_source_seq: max_source_seq,
            batch_sha256: req.batch_sha256.clone(),
        })
    }

    pub fn pull(&self, req: &PullRequest) -> Result<PullResponse, RemoteSyncError> {
        let limit = req.limit.unwrap_or(500).clamp(1, MAX_PULL_LIMIT);
        let (scanned, server_next_seq) = self
            .scan(req.from_seq, limit + 1)
            .map_err(RemoteSyncError::Internal)?;
        let has_more = scanned.len() > limit;
        let page: Vec<StoredRecord> = scanned.into_iter().take(limit).collect();
        let next_from_seq = page.last().map(|r| r.seq + 1).unwrap_or(req.from_seq);

        let mut wire_records = Vec::with_capacity(page.len());
        for rec in &page {
            if let Some(ref exclude_mid) = req.exclude_machine_id {
                if record_origin_matches(rec, exclude_mid) {
                    continue;
                }
            }
            wire_records.push(SyncWireRecord::from_stored(rec));
        }

        let record_count = wire_records.len();
        if req.compress {
            let (compressed_base64, batch_sha256) =
                compress_wire_records(&wire_records).map_err(RemoteSyncError::Internal)?;
            Ok(PullResponse {
                ok: true,
                server_machine_id: self.server_identity.machine_id.clone(),
                encoding: "zstd-base64".into(),
                batch_sha256,
                compressed_base64: Some(compressed_base64),
                records: None,
                record_count,
                from_seq: req.from_seq,
                next_from_seq,
                server_next_seq,
                has_more,
            })
        } else {
            let raw = serde_json::to_vec(&wire_records)
                .map_err(|e| RemoteSyncError::Internal(e.to_string()))?;
            let batch_sha256 = sha256_hex(&raw);
            Ok(PullResponse {
                ok: true,
                server_machine_id: self.server_identity.machine_id.clone(),
                encoding: "plain".into(),
                batch_sha256,
                compressed_base64: None,
                records: Some(wire_records),
                record_count,
                from_seq: req.from_seq,
                next_from_seq,
                server_next_seq,
                has_more,
            })
        }
    }

    pub fn execute_remote_query(&self, req: &RemoteQueryRequest) -> Result<Value, RemoteSyncError> {
        let mut pool = self
            .daemon
            .as_ref()
            .map(|(r, _)| r.snapshot().pool.clone())
            .unwrap_or_else(|| self.read_pool.clone());
        let (generation, built_through_seq) = pool.meta().map_err(RemoteSyncError::Internal)?;
        pool.expected = Some((generation, built_through_seq));
        let data = match &req.query {
            RemoteQueryPayload::Sql {
                sql,
                params,
                max_rows,
                timeout_ms,
            } => {
                let res = execute_sandboxed_sql(
                    &pool,
                    &SqlSandboxRequest {
                        sql: sql.clone(),
                        params: params.clone(),
                        max_rows: *max_rows,
                        timeout_ms: *timeout_ms,
                        max_bytes: None,
                    },
                )
                .map_err(|e| {
                    RemoteSyncError::BadRequest(serde_json::to_string(&e).unwrap_or(e.message))
                })?;
                serde_json::to_value(res).map_err(|e| RemoteSyncError::Internal(e.to_string()))?
            }
            RemoteQueryPayload::Sessionql {
                sessionql,
                parameters,
                page_size,
                include_explain,
            } => {
                let query_req: QueryRequest = serde_json::from_value(json!({
                    "apiVersion": "query.usl.dev/v1",
                    "query": { "sessionql": sessionql },
                    "parameters": parameters,
                    "page": { "size": page_size.unwrap_or(100) },
                    "freshness": { "kind": "indexed" },
                    "includeExplain": include_explain,
                }))
                .map_err(|e| RemoteSyncError::BadRequest(e.to_string()))?;
                execute_with_pool(
                    query_req,
                    &pool,
                    ExecutionContext {
                        secret: self.server_identity.machine_id.as_bytes(),
                        authorization_hash: "remote-federated-readonly",
                        generation,
                        built_through_seq,
                        committed_seq: built_through_seq,
                        now_ms: now_ms(),
                    },
                    false,
                )
                .map_err(|e| RemoteSyncError::BadRequest(e.to_string()))?
            }
            RemoteQueryPayload::Overview { params } => {
                overview(&pool, params).map_err(RemoteSyncError::BadRequest)?
            }
            RemoteQueryPayload::FileHistory { params } => {
                file_history(&pool, params).map_err(RemoteSyncError::BadRequest)?
            }
            RemoteQueryPayload::Failures { params } => {
                failures(&pool, params).map_err(RemoteSyncError::BadRequest)?
            }
            RemoteQueryPayload::Recap { params } => {
                recap(&pool, params).map_err(RemoteSyncError::BadRequest)?
            }
        };

        Ok(json!({
            "ok": true,
            "machineId": self.server_identity.machine_id,
            "label": self.server_identity.label,
            "generation": generation.to_string(),
            "asOfSeq": built_through_seq,
            "data": data,
        }))
    }
}

fn transform_remote_record(
    machine_id: &str,
    wire: &SyncWireRecord,
    raw_body: &[u8],
    seq_remap: &HashMap<u64, u64>,
    sidecar: &Sidecar,
) -> Result<Option<Record>, String> {
    match wire.kind {
        KIND_EVIDENCE => {
            let mut ev: NativeEvidence =
                serde_json::from_slice(raw_body).map_err(|e| format!("bad evidence body: {e}"))?;
            ev.source_path = namespace_session_id(machine_id, &ev.source_path);
            let namespaced_sid = namespace_session_id(machine_id, &wire.session_id);
            let sid = parse_session_id(&canonical_session_id(
                &format!("remote:{machine_id}:{}", ev.provider),
                &namespaced_sid,
            ))?;
            Ok(Some(Record::new(
                sid,
                KIND_EVIDENCE,
                wire.ts_ms,
                serde_json::to_vec(&ev).map_err(|e| e.to_string())?,
            )))
        }
        KIND_CANONICAL_EVENT => {
            let mut body: CanonicalEventBody =
                serde_json::from_slice(raw_body).map_err(|e| format!("bad event body: {e}"))?;
            let namespaced_native = namespace_session_id(machine_id, &body.native_session_id);
            let canonical_sid_hex = canonical_session_id(
                &format!("remote:{machine_id}:{}", body.provider),
                &namespaced_native,
            );
            let remote_event_id = event_id(&[
                b"remote-event",
                machine_id.as_bytes(),
                body.event_id.as_bytes(),
            ]);
            if sidecar.contains_event(&remote_event_id)? {
                return Ok(None);
            }
            body.native_session_id = namespaced_native.clone();
            body.source_path = namespace_session_id(machine_id, &body.source_path);
            body.event_id = remote_event_id.clone();
            body.evidence_seqs = body
                .evidence_seqs
                .iter()
                .map(|old| seq_remap.get(old).copied().unwrap_or(*old))
                .collect();
            if let Some(obj) = body.event.as_object_mut() {
                obj.insert("eventId".into(), json!(remote_event_id));
                obj.insert("sessionId".into(), json!(canonical_sid_hex));
                obj.insert("originMachineId".into(), json!(machine_id));
                obj.insert("remoteSessionId".into(), json!(namespaced_native));
            }
            let sid = parse_session_id(&canonical_sid_hex)?;
            Ok(Some(Record::new(
                sid,
                KIND_CANONICAL_EVENT,
                wire.ts_ms,
                serde_json::to_vec(&body).map_err(|e| e.to_string())?,
            )))
        }
        KIND_MEMORY => {
            let mut mem: MemoryRecord =
                serde_json::from_slice(raw_body).map_err(|e| format!("bad memory body: {e}"))?;
            mem.evidence_seqs = mem
                .evidence_seqs
                .iter()
                .map(|old| seq_remap.get(old).copied().unwrap_or(*old))
                .collect();
            if let Some(obj) = mem.scope.as_object_mut() {
                obj.insert("originMachineId".into(), json!(machine_id));
            }
            // Scope the projected key and its L1 stream together. Revisions from
            // one peer share a key even when the source ID contains separators.
            mem.memory_id = event_id(&[
                b"remote-memory",
                machine_id.as_bytes(),
                mem.memory_id.as_bytes(),
            ]);
            let sid = parse_session_id(&canonical_session_id("memory", &mem.memory_id))?;
            Ok(Some(Record::new(
                sid,
                KIND_MEMORY,
                wire.ts_ms,
                serde_json::to_vec(&mem).map_err(|e| e.to_string())?,
            )))
        }
        _ => {
            let namespaced = namespace_session_id(machine_id, &wire.session_id);
            let sid = parse_session_id(&canonical_session_id("remote-raw", &namespaced))?;
            Ok(Some(Record::new(
                sid,
                wire.kind,
                wire.ts_ms,
                raw_body.to_vec(),
            )))
        }
    }
}

fn record_origin_matches(rec: &StoredRecord, machine_id: &str) -> bool {
    if rec.kind == KIND_CANONICAL_EVENT {
        if let Ok(body) = serde_json::from_slice::<CanonicalEventBody>(&rec.body) {
            if body.event.get("originMachineId").and_then(Value::as_str) == Some(machine_id)
                || body
                    .native_session_id
                    .starts_with(&format!("{machine_id}@"))
            {
                return true;
            }
        }
    } else if rec.kind == KIND_EVIDENCE {
        if let Ok(ev) = serde_json::from_slice::<NativeEvidence>(&rec.body) {
            if ev.source_path.starts_with(&format!("{machine_id}@")) {
                return true;
            }
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Zero-Dependency Async HTTP/1.1 Remote Sync Client
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct RemoteSyncClient {
    addr: SocketAddr,
    bearer_token: String,
    remote_key: String,
}

fn read_sync_response(stream: impl Read) -> Result<Vec<u8>, String> {
    let mut raw = Vec::new();
    let limit = (MAX_SYNC_COMPRESSED_BYTES * 2) as u64 + 65_536;
    stream
        .take(limit)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    if raw.len() as u64 == limit {
        return Err("remote response exceeds size limit".into());
    }
    Ok(raw)
}

impl RemoteSyncClient {
    /// Construct a client targeting `addr`, enforcing fail-closed network policy.
    pub fn new(
        addr: SocketAddr,
        bearer_token: impl Into<String>,
    ) -> Result<Self, NetworkPolicyError> {
        validate_network_ip(addr.ip())?;
        Ok(Self {
            addr,
            bearer_token: bearer_token.into(),
            remote_key: format!("http://{addr}"),
        })
    }

    pub fn remote_key(&self) -> &str {
        &self.remote_key
    }

    pub async fn handshake(
        &self,
        home: &Path,
        identity: &mut MachineIdentity,
    ) -> Result<HandshakeResponse, String> {
        for attempt in 0..2 {
            let body = HandshakeRequest {
                machine_id: identity.machine_id.clone(),
                hardware_fingerprint_hash: identity.hardware_fingerprint_hash.clone(),
                label: Some(identity.label.clone()),
                protocol_version: Some(SYNC_PROTOCOL_VERSION.into()),
            };
            let (status, payload) = self.post_json("/v1/remote/handshake", &body).await?;
            if status == 409
                && payload.get("code").and_then(Value::as_str) == Some("machine_id_conflict")
                && attempt == 0
            {
                identity.rotate_on_conflict(home, Some(&self.remote_key))?;
                continue;
            }
            if status != 200 {
                return Err(format!("handshake failed ({status}): {payload}"));
            }
            return serde_json::from_value(payload).map_err(|e| e.to_string());
        }
        Err("handshake failed after machine_id rotation retry".into())
    }

    /// Push incremental delta records from `node`'s L1 store to this remote server.
    /// Automatically handles `409 machine_id_conflict` by rotating `machine_id`,
    /// resetting the push cursor to `0`, and retrying.
    pub async fn push_delta(
        &self,
        home: &Path,
        identity: &mut MachineIdentity,
        source_node: &RemoteSyncNode,
        batch_limit: usize,
    ) -> Result<PushBatchResponse, String> {
        for attempt in 0..2 {
            let from_seq = identity
                .remote_cursors
                .get(&self.remote_key)
                .copied()
                .unwrap_or(0);
            let scanned = source_node.scan(from_seq, batch_limit)?.0;
            let wire_records: Vec<SyncWireRecord> =
                scanned.iter().map(SyncWireRecord::from_stored).collect();
            let (compressed_base64, batch_sha256) = compress_wire_records(&wire_records)?;
            let req = PushBatchRequest {
                machine_id: identity.machine_id.clone(),
                hardware_fingerprint_hash: identity.hardware_fingerprint_hash.clone(),
                batch_sha256,
                encoding: "zstd-base64".into(),
                compressed_base64: Some(compressed_base64),
                records: None,
            };
            let (status, payload) = self.post_json("/v1/remote/push", &req).await?;
            if status == 409
                && payload.get("code").and_then(Value::as_str) == Some("machine_id_conflict")
                && attempt == 0
            {
                identity.rotate_on_conflict(home, Some(&self.remote_key))?;
                continue;
            }
            if status != 200 {
                return Err(format!("remote push failed ({status}): {payload}"));
            }
            let resp: PushBatchResponse =
                serde_json::from_value(payload).map_err(|e| e.to_string())?;
            if let Some(last) = scanned.last() {
                identity
                    .remote_cursors
                    .insert(self.remote_key.clone(), last.seq + 1);
                identity.save(home)?;
            }
            return Ok(resp);
        }
        Err("remote push failed after machine_id conflict rotation".into())
    }

    pub async fn pull_delta(
        &self,
        from_seq: u64,
        limit: usize,
        exclude_machine_id: Option<String>,
    ) -> Result<(PullResponse, Vec<SyncWireRecord>), String> {
        let req = PullRequest {
            from_seq,
            limit: Some(limit),
            exclude_machine_id,
            compress: true,
        };
        let (status, payload) = self.post_json("/v1/remote/pull", &req).await?;
        if status != 200 {
            return Err(format!("remote pull failed ({status}): {payload}"));
        }
        let resp: PullResponse = serde_json::from_value(payload).map_err(|e| e.to_string())?;
        let records = if let Some(ref b64) = resp.compressed_base64 {
            decompress_wire_records(b64, &resp.batch_sha256)?
        } else {
            resp.records.clone().unwrap_or_default()
        };
        Ok((resp, records))
    }

    pub async fn remote_query(&self, req: &RemoteQueryRequest) -> Result<Value, String> {
        let (status, payload) = self.post_json("/v1/remote/query", req).await?;
        if status != 200 {
            return Err(format!("remote query failed ({status}): {payload}"));
        }
        Ok(payload)
    }

    async fn post_json<T: Serialize>(&self, path: &str, body: &T) -> Result<(u16, Value), String> {
        let body_bytes = serde_json::to_vec(body).map_err(|e| e.to_string())?;
        let addr = self.addr;
        let bearer = self.bearer_token.clone();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
                .map_err(|e| format!("connect {addr} failed: {e}"))?;
            let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
            let host_header = match addr.ip() {
                IpAddr::V6(_) => format!("[{}]:{}", addr.ip(), addr.port()),
                IpAddr::V4(_) => addr.to_string(),
            };
            let request_head = format!(
                "POST {path} HTTP/1.1\r\n\
                 Host: {host_header}\r\n\
                 Authorization: Bearer {bearer}\r\n\
                 Content-Type: application/json\r\n\
                 Content-Length: {}\r\n\
                 Connection: close\r\n\r\n",
                body_bytes.len()
            );
            stream
                .write_all(request_head.as_bytes())
                .map_err(|e| e.to_string())?;
            stream.write_all(&body_bytes).map_err(|e| e.to_string())?;
            stream.flush().map_err(|e| e.to_string())?;

            let raw = read_sync_response(stream)?;
            let header_end = raw
                .windows(4)
                .position(|w| w == b"\r\n\r\n")
                .ok_or_else(|| "malformed HTTP response".to_string())?;
            let head = std::str::from_utf8(&raw[..header_end]).map_err(|e| e.to_string())?;
            let status: u16 = head
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .and_then(|code| code.parse().ok())
                .ok_or_else(|| "missing HTTP status code".to_string())?;
            let resp_body = &raw[header_end + 4..];
            let parsed = serde_json::from_slice::<Value>(resp_body)
                .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(resp_body) }));
            Ok((status, parsed))
        })
        .await
        .map_err(|e| format!("http task join failed: {e}"))?
    }
}

// ---------------------------------------------------------------------------
// Internal Utilities
// ---------------------------------------------------------------------------

fn parse_session_id(hex_str: &str) -> Result<SessionId, String> {
    let bytes = hex::decode(hex_str).map_err(|e| e.to_string())?;
    let arr: [u8; 32] = bytes.try_into().map_err(|_| "invalid session id length")?;
    Ok(SessionId(arr))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn load_json_or_default<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn write_json_atomic_private(path: &Path, value: &impl Serialize) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
        set_dir_private(parent)?;
    }
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    {
        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        let file = opts.open(&tmp)?;
        serde_json::to_writer_pretty(&file, value)?;
        file.sync_all()?;
    }
    set_file_private(&tmp)?;
    std::fs::rename(tmp, path)?;
    set_file_private(path)
}

#[cfg(unix)]
fn set_file_private(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}
#[cfg(not(unix))]
fn set_file_private(_: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn set_dir_private(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}
#[cfg(not(unix))]
fn set_dir_private(_: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn sync_response_stops_reading_at_the_wire_limit() {
        assert!(read_sync_response(std::io::repeat(0))
            .unwrap_err()
            .contains("size limit"));
        assert_eq!(read_sync_response(&b"short"[..]).unwrap(), b"short");
    }

    #[test]
    fn fail_closed_network_policy_allows_only_loopback_tailscale_and_rfc1918() {
        // Allowed
        assert_eq!(
            validate_network_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))).unwrap(),
            NetworkClass::Loopback
        );
        assert_eq!(
            validate_network_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)).unwrap(),
            NetworkClass::Loopback
        );
        assert_eq!(
            validate_network_ip(IpAddr::V4(Ipv4Addr::new(100, 64, 1, 2))).unwrap(),
            NetworkClass::Tailscale
        );
        assert_eq!(
            validate_network_ip(IpAddr::V4(Ipv4Addr::new(100, 127, 255, 254))).unwrap(),
            NetworkClass::Tailscale
        );
        assert_eq!(
            validate_network_ip(IpAddr::V6("fd7a:115c:a1e0::1234".parse().unwrap())).unwrap(),
            NetworkClass::Tailscale
        );
        assert_eq!(
            validate_network_ip(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))).unwrap(),
            NetworkClass::Rfc1918Lan
        );
        assert_eq!(
            validate_network_ip(IpAddr::V4(Ipv4Addr::new(172, 16, 5, 1))).unwrap(),
            NetworkClass::Rfc1918Lan
        );
        assert_eq!(
            validate_network_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10))).unwrap(),
            NetworkClass::Rfc1918Lan
        );

        // Rejected
        assert!(validate_network_ip(IpAddr::V4(Ipv4Addr::UNSPECIFIED)).is_err());
        assert!(validate_network_ip(IpAddr::V6(Ipv6Addr::UNSPECIFIED)).is_err());
        assert!(validate_network_ip(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))).is_err());
        assert!(validate_network_ip(IpAddr::V4(Ipv4Addr::new(100, 63, 255, 255))).is_err());
        assert!(validate_network_ip(IpAddr::V4(Ipv4Addr::new(100, 128, 0, 1))).is_err());
        assert!(validate_network_ip(IpAddr::V4(Ipv4Addr::new(172, 32, 0, 1))).is_err());
        // IPv4-mapped IPv6 bypass attempts MUST be rejected
        assert!(validate_network_ip("::ffff:127.0.0.1".parse().unwrap()).is_err());
        assert!(validate_network_ip("::ffff:100.64.0.1".parse().unwrap()).is_err());
        assert!(validate_network_ip("::ffff:192.168.1.1".parse().unwrap()).is_err());
    }
}
