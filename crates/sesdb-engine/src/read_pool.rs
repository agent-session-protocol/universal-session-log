//! Concurrent-safe read-only `mmap` SQLite connection pool for SesDB sidecars.
//!
//! Opens every connection strictly read-only with `SQLITE_OPEN_READ_ONLY |
//! SQLITE_OPEN_NO_MUTEX`, `PRAGMA query_only = ON`, 256 MiB `mmap_size`,
//! in-memory temp store, and 16 MiB page cache. On drop, every pooled guard
//! resets any authorizer or progress handler before returning the connection
//! to the idle stack.

use crate::index::Sidecar;
use rusqlite::hooks::{AuthContext, Authorization};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};

pub const DEFAULT_MMAP_SIZE_BYTES: u64 = 268_435_456; // 256 MiB
pub const DEFAULT_CACHE_SIZE_KIB: i64 = -16_000; // ~16 MiB
pub const DEFAULT_POOL_MAX_SIZE: usize = 8;
pub const DEFAULT_BUSY_TIMEOUT_MS: u64 = 2_000;

#[derive(Clone, Debug)]
pub struct ReadPoolConfig {
    pub max_size: usize,
    pub mmap_size: u64,
    pub cache_size_kib: i64,
    pub busy_timeout_ms: u64,
}

impl Default for ReadPoolConfig {
    fn default() -> Self {
        Self {
            max_size: DEFAULT_POOL_MAX_SIZE,
            mmap_size: DEFAULT_MMAP_SIZE_BYTES,
            cache_size_kib: DEFAULT_CACHE_SIZE_KIB,
            busy_timeout_ms: DEFAULT_BUSY_TIMEOUT_MS,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPoolStats {
    pub max_size: usize,
    pub idle: usize,
    pub in_use: usize,
    pub total_acquisitions: u64,
    pub cache_hits: u64,
    pub generation: u64,
    pub mmap_size: u64,
    pub path: String,
}

struct PooledConn {
    conn: Connection,
    path: PathBuf,
}

struct PoolState {
    idle: Vec<PooledConn>,
    in_use: usize,
}

struct ReadPoolInner {
    config: ReadPoolConfig,
    current_path: RwLock<PathBuf>,
    generation: AtomicU64,
    total_acquisitions: AtomicU64,
    cache_hits: AtomicU64,
    state: Mutex<PoolState>,
    available: Condvar,
}

/// Thread-safe, generation-aware read-only SQLite connection pool.
#[derive(Clone)]
pub struct ReadPool {
    inner: Arc<ReadPoolInner>,
    service: Option<crate::read_service::ReadService>,
    pub(crate) lease: Option<Arc<crate::read_service::GenerationLease>>,
    pub(crate) expected: Option<(u64, u64)>,
}

impl ReadPool {
    pub(crate) fn live(service: crate::read_service::ReadService) -> Self {
        let inner = Arc::new(ReadPoolInner {
            config: ReadPoolConfig::default(),
            current_path: RwLock::new(PathBuf::new()),
            generation: AtomicU64::new(0),
            total_acquisitions: AtomicU64::new(0),
            cache_hits: AtomicU64::new(0),
            state: Mutex::new(PoolState {
                idle: Vec::new(),
                in_use: 0,
            }),
            available: Condvar::new(),
        });
        Self {
            inner,
            lease: None,
            service: Some(service),
            expected: None,
        }
    }

    /// Create a pool backed by a specific SQLite sidecar file.
    pub fn from_path(path: impl AsRef<Path>) -> Result<Self, String> {
        Self::from_path_with_config(path, ReadPoolConfig::default())
    }

    /// Create a pool backed by a specific SQLite sidecar file with custom settings.
    pub fn from_path_with_config(
        path: impl AsRef<Path>,
        config: ReadPoolConfig,
    ) -> Result<Self, String> {
        if config.max_size == 0 {
            return Err("read pool max_size must be at least 1".into());
        }
        let path_buf = path.as_ref().to_path_buf();
        let first = open_readonly_connection(&path_buf, &config)?;
        let generation = read_generation(&first).unwrap_or(0);
        let inner = Arc::new(ReadPoolInner {
            config,
            current_path: RwLock::new(path_buf.clone()),
            generation: AtomicU64::new(generation),
            total_acquisitions: AtomicU64::new(0),
            cache_hits: AtomicU64::new(0),
            state: Mutex::new(PoolState {
                idle: vec![PooledConn {
                    conn: first,
                    path: path_buf,
                }],
                in_use: 0,
            }),
            available: Condvar::new(),
        });
        Ok(Self {
            inner,
            service: None,
            lease: None,
            expected: None,
        })
    }

    /// Create a pool tracking the current file of a [`Sidecar`].
    pub fn from_sidecar(sidecar: &Sidecar) -> Result<Self, String> {
        Self::from_path(sidecar.path())
    }

    /// Update the pool to serve a newly published sidecar generation.
    /// Existing idle connections for older generations are discarded cleanly.
    pub fn refresh_path(&self, new_path: impl AsRef<Path>, generation: u64) -> Result<(), String> {
        let new_path = new_path.as_ref().to_path_buf();
        {
            let mut path_guard = self
                .inner
                .current_path
                .write()
                .map_err(|_| "read pool path lock poisoned".to_string())?;
            *path_guard = new_path.clone();
        }
        self.inner.generation.store(generation, Ordering::Release);
        if let Ok(mut state) = self.inner.state.lock() {
            state.idle.retain(|entry| entry.path == new_path);
        }
        Ok(())
    }

    /// Refresh the pool from a [`Sidecar`] after a projection or rebuild.
    pub fn refresh_from_sidecar(&self, sidecar: &Sidecar) -> Result<(), String> {
        let status = sidecar.status(0, false);
        self.refresh_path(sidecar.path(), status.generation)
    }

    /// Acquire a read-only `mmap` SQLite connection from the pool.
    pub fn acquire(&self) -> Result<PooledReadGuard, String> {
        if let Some(service) = &self.service {
            return service.snapshot().pool.acquire();
        }
        let target_path = self
            .inner
            .current_path
            .read()
            .map_err(|_| "read pool path lock poisoned".to_string())?
            .clone();

        let reused = {
            let mut state = self
                .inner
                .state
                .lock()
                .map_err(|_| "read pool state lock poisoned".to_string())?;
            while state.in_use >= self.inner.config.max_size {
                state = self
                    .inner
                    .available
                    .wait(state)
                    .map_err(|_| "read pool condvar poisoned".to_string())?;
            }
            state.in_use += 1;
            let mut found = None;
            while let Some(candidate) = state.idle.pop() {
                if candidate.path == target_path {
                    found = Some(candidate);
                    break;
                }
            }
            found
        };

        self.inner
            .total_acquisitions
            .fetch_add(1, Ordering::Relaxed);

        let pooled = match reused {
            Some(conn) => {
                self.inner.cache_hits.fetch_add(1, Ordering::Relaxed);
                conn
            }
            None => match open_readonly_connection(&target_path, &self.inner.config) {
                Ok(conn) => PooledConn {
                    conn,
                    path: target_path,
                },
                Err(error) => {
                    if let Ok(mut state) = self.inner.state.lock() {
                        state.in_use = state.in_use.saturating_sub(1);
                        self.inner.available.notify_one();
                    }
                    return Err(error);
                }
            },
        };

        let guard = PooledReadGuard {
            _lease: self.lease.clone(),
            pool: self.inner.clone(),
            entry: Some(pooled),
        };
        guard
            .execute_batch("BEGIN DEFERRED")
            .map_err(|e| e.to_string())?;
        if let Some(expected) = self.expected {
            let got = guard
                .query_row("SELECT generation,built_through_seq FROM meta", [], |r| {
                    Ok((r.get::<_, u64>(0)?, r.get::<_, u64>(1)?))
                })
                .map_err(|e| e.to_string())?;
            if expected != got {
                return Err("batch snapshot advanced, retry".into());
            }
        }
        Ok(guard)
    }

    /// Read `(generation, built_through_seq)` from the active sidecar `meta` table.
    pub fn meta(&self) -> Result<(u64, u64), String> {
        let guard = self.acquire()?;
        guard
            .query_row(
                "SELECT generation, built_through_seq FROM meta WHERE singleton = 1",
                [],
                |row| Ok((row.get::<_, u64>(0)?, row.get::<_, u64>(1)?)),
            )
            .map_err(|e| e.to_string())
    }

    pub fn current_path(&self) -> PathBuf {
        if let Some(service) = &self.service {
            return service.snapshot().pool.current_path();
        }
        self.inner
            .current_path
            .read()
            .map(|p| p.clone())
            .unwrap_or_default()
    }

    pub fn stats(&self) -> ReadPoolStats {
        if let Some(service) = &self.service {
            return service.snapshot().pool.stats();
        }
        let (idle, in_use) = self
            .inner
            .state
            .lock()
            .map(|s| (s.idle.len(), s.in_use))
            .unwrap_or((0, 0));
        ReadPoolStats {
            max_size: self.inner.config.max_size,
            idle,
            in_use,
            total_acquisitions: self.inner.total_acquisitions.load(Ordering::Relaxed),
            cache_hits: self.inner.cache_hits.load(Ordering::Relaxed),
            generation: self.inner.generation.load(Ordering::Acquire),
            mmap_size: self.inner.config.mmap_size,
            path: self.current_path().display().to_string(),
        }
    }
}

/// RAII guard for a pooled read-only connection.
///
/// Clears any SQLite authorizer and progress handler on drop so connections
/// returned to the pool are guaranteed to be clean.
pub struct PooledReadGuard {
    _lease: Option<Arc<crate::read_service::GenerationLease>>,
    pool: Arc<ReadPoolInner>,
    entry: Option<PooledConn>,
}

impl Deref for PooledReadGuard {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        &self.entry.as_ref().expect("guard holds connection").conn
    }
}

impl Drop for PooledReadGuard {
    fn drop(&mut self) {
        if let Some(entry) = self.entry.take() {
            // Reset hooks before returning to pool so sandbox hooks never leak.
            entry
                .conn
                .authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
            entry.conn.progress_handler(0, None::<fn() -> bool>);

            let clean = entry.conn.is_autocommit() || entry.conn.execute_batch("ROLLBACK").is_ok();
            let matches_current = clean
                && self
                    .pool
                    .current_path
                    .read()
                    .map(|p| *p == entry.path)
                    .unwrap_or(false);

            if let Ok(mut state) = self.pool.state.lock() {
                state.in_use = state.in_use.saturating_sub(1);
                if matches_current && state.idle.len() < self.pool.config.max_size {
                    state.idle.push(entry);
                }
                self.pool.available.notify_one();
            }
        }
    }
}

/// Open a single read-only `mmap` SQLite connection with the K2 performance PRAGMAs.
pub fn open_readonly_connection(
    path: &Path,
    config: &ReadPoolConfig,
) -> Result<Connection, String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags)
        .map_err(|e| format!("failed to open read-only sqlite at {}: {e}", path.display()))?;
    conn.execute_batch("PRAGMA temp_store=MEMORY;")
        .map_err(|e| e.to_string())?;
    if crate::v7::is_v7(&conn) {
        crate::v7::install(&conn).map_err(|e| e.to_string())?;
    }
    let pragmas = format!(
        "PRAGMA query_only = ON;\
         PRAGMA mmap_size = {};\
         PRAGMA cache_size = {};\
         PRAGMA busy_timeout = {};",
        config.mmap_size, config.cache_size_kib, config.busy_timeout_ms
    );
    conn.execute_batch(&pragmas)
        .map_err(|e| format!("failed to configure read-only pragmas: {e}"))?;
    Ok(conn)
}

fn read_generation(conn: &Connection) -> Option<u64> {
    conn.query_row(
        "SELECT generation FROM meta WHERE singleton = 1",
        [],
        |row| row.get::<_, u64>(0),
    )
    .ok()
}

/// Opt-in helper to create covering B-tree indexes on a writable sidecar database
/// so SessionQL pushdown scans (`provider`, `project`, `session_id`, `event_type`,
/// `ts_ms`) execute in sub-millisecond time at 10k+ sessions.
pub fn ensure_pushdown_indexes(db_path: &Path) -> Result<(), String> {
    let probe = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    if crate::v7::is_v7(&probe) {
        return Ok(());
    }
    drop(probe);
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_sessions_active_provider_updated
            ON sessions(active, provider, last_updated_at DESC, session_id ASC);
         CREATE INDEX IF NOT EXISTS idx_sessions_active_project_updated
            ON sessions(active, project, last_updated_at DESC, session_id ASC);
         CREATE INDEX IF NOT EXISTS idx_sessions_active_updated
            ON sessions(active, last_updated_at DESC, session_id ASC);
         CREATE INDEX IF NOT EXISTS idx_events_active_session_ts
            ON events(active, session_id, ts_ms DESC, event_id ASC);
         CREATE INDEX IF NOT EXISTS idx_events_active_provider_type_ts
            ON events(active, provider, event_type, ts_ms DESC, event_id ASC);
         CREATE INDEX IF NOT EXISTS idx_events_active_type_ts
            ON events(active, event_type, ts_ms DESC, event_id ASC);
         CREATE INDEX IF NOT EXISTS idx_events_active_ts
            ON events(active, ts_ms DESC, event_id ASC);
         CREATE INDEX IF NOT EXISTS idx_memories_status_updated
            ON memories(status, updated_at_ms DESC, memory_id ASC);
         ANALYZE;",
    )
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn opens_readonly_mmap_and_enforces_query_only() {
        let dir = std::env::temp_dir().join(format!(
            "sesdb-read-pool-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.sqlite");
        {
            let rw = Connection::open(&db_path).unwrap();
            rw.execute_batch(
                "CREATE TABLE meta(singleton INTEGER PRIMARY KEY, generation INTEGER, built_through_seq INTEGER);
                 INSERT INTO meta VALUES(1, 7, 42);
                 CREATE TABLE sessions(session_id TEXT PRIMARY KEY, provider TEXT);
                 INSERT INTO sessions VALUES('s1', 'claude');",
            )
            .unwrap();
        }
        let pool = ReadPool::from_path(&db_path).unwrap();
        assert_eq!(pool.meta().unwrap(), (7, 42));

        let guard = pool.acquire().unwrap();
        let query_only: i64 = guard
            .query_row("PRAGMA query_only", [], |r| r.get(0))
            .unwrap();
        assert_eq!(query_only, 1);
        let temp_store: i64 = guard
            .query_row("PRAGMA temp_store", [], |r| r.get(0))
            .unwrap();
        assert_eq!(temp_store, 2); // MEMORY
        assert!(guard
            .execute("INSERT INTO sessions VALUES('s2', 'codex')", [])
            .is_err());
        drop(guard);

        // Concurrent acquisition test across threads
        let mut handles = Vec::new();
        for _ in 0..16 {
            let p = pool.clone();
            handles.push(thread::spawn(move || {
                let conn = p.acquire().unwrap();
                let count: i64 = conn
                    .query_row("SELECT count(*) FROM sessions", [], |r| r.get(0))
                    .unwrap();
                assert_eq!(count, 1);
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let stats = pool.stats();
        assert!(stats.total_acquisitions >= 18);
        assert!(stats.cache_hits > 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
