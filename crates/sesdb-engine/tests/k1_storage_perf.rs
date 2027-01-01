use sesdb_engine::index::Sidecar;
use sesdb_engine::ingest_batch::{ingest_provider_roots_group_commit, BatchIngestConfig};
use sesdb_engine::model::{NativeEvidence, KIND_EVIDENCE};
use sesdb_engine::provider::ProviderKind;
use sesdb_engine::Paths;
use sha2::Digest;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use usl_core::{Store, StoreOpts};

/// Strict, unconditional storage caps (old 10k: 101.5 MB, Obelisk 10k: 19.2 MB).
const MAX_1K_TOTAL_BYTES: u64 = 3 * 1024 * 1024; // 3.0 MiB
const MAX_10K_TOTAL_BYTES: u64 = 14_000_000; // 14.0 MB decimal (< 14 MiB & < 25 MiB)

/// Load-aware wall-clock & CPU thresholds.
const IDLE_LOAD1_THRESHOLD: f64 = 8.0;
const IDLE_10K_COLD_BUILD_SECS: f64 = 4.3;
const IDLE_10K_REBUILD_SECS: f64 = 5.0;
const CONTENDED_10K_CPU_SECS: f64 = 15.0;
const CONTENDED_10K_WALL_SECS: f64 = 35.0;

#[cfg(unix)]
fn process_cpu_secs() -> (f64, f64) {
    #[repr(C)]
    struct Timeval {
        tv_sec: i64,
        tv_usec: i32,
        #[cfg(target_os = "macos")]
        _pad: i32,
    }
    #[repr(C)]
    struct Rusage {
        ru_utime: Timeval,
        ru_stime: Timeval,
        _rest: [i64; 14],
    }
    extern "C" {
        fn getrusage(who: i32, usage: *mut Rusage) -> i32;
    }
    const RUSAGE_SELF: i32 = 0;
    let mut ru = std::mem::MaybeUninit::<Rusage>::zeroed();
    let rc = unsafe { getrusage(RUSAGE_SELF, ru.as_mut_ptr()) };
    if rc != 0 {
        return (0.0, 0.0);
    }
    let ru = unsafe { ru.assume_init() };
    let user = ru.ru_utime.tv_sec as f64 + (ru.ru_utime.tv_usec as f64 / 1_000_000.0);
    let sys = ru.ru_stime.tv_sec as f64 + (ru.ru_stime.tv_usec as f64 / 1_000_000.0);
    (user, sys)
}

#[cfg(not(unix))]
fn process_cpu_secs() -> (f64, f64) {
    (0.0, 0.0)
}

fn host_load_1m() -> f64 {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("sysctl")
            .args(["-n", "vm.loadavg"])
            .output()
        {
            if let Ok(text) = String::from_utf8(out.stdout) {
                // Format: "{ 12.34 15.67 18.90 }"
                if let Some(first) = text
                    .trim()
                    .trim_start_matches('{')
                    .trim_end_matches('}')
                    .split_whitespace()
                    .next()
                {
                    if let Ok(val) = first.parse::<f64>() {
                        return val;
                    }
                }
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(text) = fs::read_to_string("/proc/loadavg") {
            if let Some(first) = text.split_whitespace().next() {
                if let Ok(val) = first.parse::<f64>() {
                    return val;
                }
            }
        }
    }
    0.0
}

fn create_temp_root(tag: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "sesdb-k1-perf-{tag}-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir_all(&root).unwrap();
    root
}

/// Generate the exact Pi 2-record-per-session corpus used by `benchmarks/i0/lib.mjs`.
fn create_pi_corpus(root: &Path, sessions: usize) -> PathBuf {
    let fixture_path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/providers/pi/session.jsonl");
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

fn sidecar_disk_bytes(sidecar: &Sidecar) -> u64 {
    let db = sidecar.path();
    let wal = PathBuf::from(format!("{}-wal", db.display()));
    let shm = PathBuf::from(format!("{}-shm", db.display()));
    file_size_or_zero(db) + file_size_or_zero(&wal) + file_size_or_zero(&shm)
}

#[test]
fn k1_1k_sessions_storage_speed_and_query_fidelity() {
    let root = create_temp_root("1k");
    let corpus_dir = create_pi_corpus(&root, 1_000);
    let paths = Paths::under(root.join("home"));
    fs::create_dir_all(&paths.home).unwrap();

    let mut store = Store::create(&paths.log, StoreOpts::default()).unwrap();
    let mut sidecar = Sidecar::open_or_rebuild(&paths.sqlite, &store).unwrap();
    assert_eq!(sidecar.status(0, false).schema_version, 7);

    let config = BatchIngestConfig::default();
    let t0 = Instant::now();
    let report = ingest_provider_roots_group_commit(
        &mut store,
        &mut sidecar,
        ProviderKind::Pi,
        &[corpus_dir.clone()],
        &config,
    )
    .unwrap();
    let cold_elapsed = t0.elapsed();

    assert!(report.errors.is_empty(), "errors: {:?}", report.errors);
    assert_eq!(report.sources_ingested, 1_000);
    assert_eq!(report.events_ingested, 2_000);
    assert_eq!(report.records_committed, 5_000);
    assert_eq!(report.commit_batches, 1);
    assert_eq!(store.next_seq(), 5_000);

    // Verify mirrored index generations share the same hard-linked inode (1x physical SQLite bytes)
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let structured_ino = fs::metadata(sidecar.path()).unwrap().ino();
        let gen_str = sidecar.generation().to_string();
        for kind in ["fulltext", "lineage", "analytics"] {
            let mirror_db = paths
                .home
                .join("indexes")
                .join(kind)
                .join("generations")
                .join(&gen_str)
                .join("data.sqlite");
            assert_eq!(
                fs::metadata(&mirror_db).unwrap().ino(),
                structured_ino,
                "mirror {kind} should hard-link structured data.sqlite"
            );
        }
    }

    // Idempotent no-op re-ingest
    let noop = ingest_provider_roots_group_commit(
        &mut store,
        &mut sidecar,
        ProviderKind::Pi,
        &[corpus_dir],
        &config,
    )
    .unwrap();
    assert_eq!(noop.events_ingested, 0);
    assert_eq!(noop.records_committed, 0);
    assert_eq!(store.next_seq(), 5_000);

    // Verify search, sessions, events, incremental scan_frames_from, and L1 evidence integrity
    let sessions = sidecar.sessions(10, 0).unwrap();
    assert_eq!(sessions["items"].as_array().unwrap().len(), 10);
    assert_eq!(sessions["items"][0]["eventCount"], 2);
    assert_eq!(sessions["items"][0]["project"], "/tmp/fixture-project");

    let hit = sidecar.search("i0-pi-00000512", false, 10, 0).unwrap();
    assert_eq!(hit["matchMode"], "trigram");
    assert_eq!(hit["items"].as_array().unwrap().len(), 1);

    let short = sidecar.search("he", false, 10, 0).unwrap();
    assert_eq!(short["matchMode"], "boundedSubstring");
    assert_eq!(short["items"].as_array().unwrap().len(), 10);

    let sample_page = store.scan_frames_from(2_500, 100).unwrap();
    assert_eq!(sample_page.len(), 100);
    assert_eq!(sample_page[0].seq, 2_500);
    assert_eq!(sample_page[99].seq, 2_599);

    let evidence_rec = sample_page
        .iter()
        .find(|r| r.kind == KIND_EVIDENCE)
        .expect("evidence record present");
    let evidence: NativeEvidence = serde_json::from_slice(&evidence_rec.body).unwrap();
    assert_eq!(
        hex::encode(sha2::Sha256::digest(&evidence.raw)),
        evidence.sha256
    );

    let l1_bytes = file_size_or_zero(&paths.log);
    let sqlite_bytes = sidecar_disk_bytes(&sidecar);
    let total_bytes = l1_bytes + sqlite_bytes;
    assert!(
        total_bytes < MAX_1K_TOTAL_BYTES,
        "1k total disk {} bytes exceeded 3.0 MiB cap",
        total_bytes
    );

    let old_gen = sidecar.generation();
    let t_rebuild = Instant::now();
    let rebuilt = Sidecar::rebuild(&paths.sqlite, &store).unwrap();
    let rebuild_elapsed = t_rebuild.elapsed();
    let rebuilt_sqlite_bytes = sidecar_disk_bytes(&rebuilt);

    assert!(rebuilt.generation() > old_gen);
    assert_eq!(rebuilt.status(store.next_seq(), false).built_through_seq, 5_000);
    assert_eq!(
        rebuilt
            .search("i0-pi-00000999", false, 10, 0)
            .unwrap()["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // Prune superseded generations (retaining only active generation)
    drop(sidecar);
    let pruned = rebuilt.prune_generations(&[]).unwrap();
    assert!(
        pruned >= 8,
        "expected >= 8 superseded generation dirs pruned across 4 kinds, got {pruned}"
    );
    assert!(rebuilt.path().is_file());
    assert!(
        !paths
            .home
            .join("indexes/structured/generations")
            .join(old_gen.to_string())
            .exists(),
        "superseded generation {old_gen} should have been pruned"
    );

    eprintln!(
        "[K1-PERF 1k] cold_build={:.3}s rebuild={:.3}s l1={:.2} MiB ({} B) sqlite={:.2} MiB ({} B) rebuilt_sqlite={:.2} MiB ({} B) total={:.2} MiB ({} B) batches={} pruned_dirs={}",
        cold_elapsed.as_secs_f64(),
        rebuild_elapsed.as_secs_f64(),
        l1_bytes as f64 / (1024.0 * 1024.0),
        l1_bytes,
        sqlite_bytes as f64 / (1024.0 * 1024.0),
        sqlite_bytes,
        rebuilt_sqlite_bytes as f64 / (1024.0 * 1024.0),
        rebuilt_sqlite_bytes,
        total_bytes as f64 / (1024.0 * 1024.0),
        total_bytes,
        report.commit_batches,
        pruned
    );

    drop(rebuilt);
    drop(store);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn k1_10k_sessions_beats_obelisk_on_size_cold_build_and_rebuild() {
    let root = create_temp_root("10k");
    let corpus_dir = create_pi_corpus(&root, 10_000);
    let paths = Paths::under(root.join("home"));
    fs::create_dir_all(&paths.home).unwrap();

    let mut store = Store::create(&paths.log, StoreOpts::default()).unwrap();
    let mut sidecar = Sidecar::open_or_rebuild(&paths.sqlite, &store).unwrap();
    let config = BatchIngestConfig::default();

    let load1 = host_load_1m();
    let (cpu_u0, cpu_s0) = process_cpu_secs();

    let t_cold = Instant::now();
    let report = ingest_provider_roots_group_commit(
        &mut store,
        &mut sidecar,
        ProviderKind::Pi,
        &[corpus_dir],
        &config,
    )
    .unwrap();
    let cold_secs = t_cold.elapsed().as_secs_f64();

    assert!(report.errors.is_empty(), "errors: {:?}", report.errors);
    assert_eq!(report.sources_ingested, 10_000);
    assert_eq!(report.events_ingested, 20_000);
    assert_eq!(report.records_committed, 50_000);
    assert_eq!(report.commit_batches, 1);

    let l1_bytes = file_size_or_zero(&paths.log);
    let sqlite_bytes = sidecar_disk_bytes(&sidecar);
    let total_bytes = l1_bytes + sqlite_bytes;

    // Verify reopened L1 Store recovery + scan_frames_from
    drop(store);
    let t_reopen = Instant::now();
    let reopened_store = Store::open(&paths.log, StoreOpts::default()).unwrap();
    let reopen_secs = t_reopen.elapsed().as_secs_f64();
    assert_eq!(reopened_store.next_seq(), 50_000);
    assert_eq!(reopened_store.session_count(), 20_000);

    let t_rebuild = Instant::now();
    let rebuilt = Sidecar::rebuild(&paths.sqlite, &reopened_store).unwrap();
    let rebuild_secs = t_rebuild.elapsed().as_secs_f64();
    let rebuilt_sqlite_bytes = sidecar_disk_bytes(&rebuilt);

    let (cpu_u1, cpu_s1) = process_cpu_secs();
    let cpu_user = (cpu_u1 - cpu_u0).max(0.0);
    let cpu_sys = (cpu_s1 - cpu_s0).max(0.0);
    let cpu_total = cpu_user + cpu_sys;

    // This Pi corpus has only a session header and a user turn. The new
    // projections must not allocate placeholder rows for any of its sessions.
    let snapshot = rusqlite::Connection::open_with_flags(
        rebuilt.path(),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    for table in ["subagents", "workflows", "workflow_agents", "session_usage"] {
        let rows: i64 = snapshot
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0, "unexpected projection rows in {table}");
        eprintln!("[K1 sparse] {table} rows={rows}");
    }
    drop(snapshot);

    // Spot check search & query correctness across the 10k corpus
    let hit = rebuilt.search("i0-pi-00009876", false, 5, 0).unwrap();
    assert_eq!(hit["items"].as_array().unwrap().len(), 1);
    let sessions = rebuilt.sessions(5, 0).unwrap();
    assert_eq!(sessions["items"].as_array().unwrap().len(), 5);
    assert_eq!(sessions["items"][0]["eventCount"], 2);

    eprintln!(
        "[K1-PERF 10k] cold_build={:.3}s l1_reopen={:.3}s rebuild={:.3}s cpu_user={:.3}s cpu_sys={:.3}s load1={:.2} l1={:.2} MiB ({} B) sqlite={:.2} MiB ({} B) rebuilt_sqlite={:.2} MiB ({} B) total={:.2} MiB ({} B) batches={}",
        cold_secs,
        reopen_secs,
        rebuild_secs,
        cpu_user,
        cpu_sys,
        load1,
        l1_bytes as f64 / (1024.0 * 1024.0),
        l1_bytes,
        sqlite_bytes as f64 / (1024.0 * 1024.0),
        sqlite_bytes,
        rebuilt_sqlite_bytes as f64 / (1024.0 * 1024.0),
        rebuilt_sqlite_bytes,
        total_bytes as f64 / (1024.0 * 1024.0),
        total_bytes,
        report.commit_batches
    );

    if std::env::var_os("SESDB_PROFILE").is_some() {
        if let Ok(conn) = rusqlite::Connection::open(rebuilt.path()) {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC",
            ) {
                if let Ok(rows) =
                    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
                {
                    eprintln!("[K1-PERF 10k dbstat breakdown]");
                    for row in rows.flatten() {
                        eprintln!(
                            "  {:40} {:>10} B ({:.2} MiB)",
                            row.0,
                            row.1,
                            row.1 as f64 / (1024.0 * 1024.0)
                        );
                    }
                }
            }
        }
    }

    // Strict unconditional storage size assertions in both debug and release builds.
    assert!(
        total_bytes < MAX_10K_TOTAL_BYTES,
        "10k total disk {} bytes ({:.2} MiB) exceeded 14.0 MB limit (l1={}, sqlite={})",
        total_bytes,
        total_bytes as f64 / (1024.0 * 1024.0),
        l1_bytes,
        sqlite_bytes
    );
    assert!(
        l1_bytes + rebuilt_sqlite_bytes < MAX_10K_TOTAL_BYTES,
        "10k rebuilt total disk {} bytes exceeded 14.0 MB limit",
        l1_bytes + rebuilt_sqlite_bytes
    );

    // Load-aware timing assertions in optimized release builds.
    if !cfg!(debug_assertions) {
        let strict_wallclock = std::env::var("SESDB_STRICT_WALLCLOCK")
            .ok()
            .as_deref()
            == Some("1");
        if strict_wallclock || load1 < IDLE_LOAD1_THRESHOLD {
            assert!(
                cold_secs < IDLE_10K_COLD_BUILD_SECS,
                "10k cold build {:.3}s exceeded {:.2}s idle target (load1={:.2})",
                cold_secs,
                IDLE_10K_COLD_BUILD_SECS,
                load1
            );
            assert!(
                rebuild_secs < IDLE_10K_REBUILD_SECS,
                "10k rebuild {:.3}s exceeded {:.2}s idle target (load1={:.2})",
                rebuild_secs,
                IDLE_10K_REBUILD_SECS,
                load1
            );
        } else {
            assert!(
                cpu_total < CONTENDED_10K_CPU_SECS,
                "10k process CPU {:.3}s (user={:.3}s sys={:.3}s) exceeded {:.1}s contended CPU budget (load1={:.2})",
                cpu_total,
                cpu_user,
                cpu_sys,
                CONTENDED_10K_CPU_SECS,
                load1
            );
            assert!(
                cold_secs < CONTENDED_10K_WALL_SECS && rebuild_secs < CONTENDED_10K_WALL_SECS,
                "10k contended wall-clock cold={:.3}s rebuild={:.3}s exceeded {:.1}s ceiling (load1={:.2})",
                cold_secs,
                rebuild_secs,
                CONTENDED_10K_WALL_SECS,
                load1
            );
        }
    }

    drop(rebuilt);
    drop(sidecar);
    drop(reopened_store);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn incremental_windows_reuse_one_new_generation_and_replay_all_pages() {
    use sesdb_engine::daemon::Writer;
    use sesdb_engine::ingest_batch::{ingest_sources_group_commit, IngestTask};
    use sesdb_engine::provider::adapter;

    let root = create_temp_root("windows");
    let corpus = create_pi_corpus(&root, 700);
    let paths = Paths::under(root.join("home"));
    let mut writer = Writer::open(paths.clone()).unwrap();
    let mut ids = std::collections::HashSet::new();
    let tasks: Vec<_> = adapter(ProviderKind::Pi)
        .discover(std::slice::from_ref(&corpus))
        .unwrap()
        .into_iter()
        .enumerate()
        .map(|(i, mut source)| {
            // Simulate large discovery sizes without allocating a large corpus.
            source.size = if i == 300 { 200 << 20 } else { 512 << 10 };
            IngestTask {
                provider: ProviderKind::Pi,
                source,
                previous: None,
                force_replacement: false,
            }
        })
        .collect();
    for chunk in [&tasks[..1], &tasks[1..]] {
        let report = ingest_sources_group_commit(
            &mut writer.store,
            &mut writer.sidecar,
            &mut ids,
            chunk,
            &BatchIngestConfig::default(),
        )
        .unwrap();
        assert!(report.errors.is_empty());
        assert_eq!(report.events_ingested, chunk.len() * 2);
        if chunk.len() > 1 {
            assert!(report.commit_batches >= 4);
        }
    }
    assert_eq!(writer.store.next_seq(), 3500);
    assert_eq!(ids.len(), 1400);
    let generation = writer.sidecar.generation();
    let generations = writer.sidecar.path().parent().unwrap().parent().unwrap();
    // Empty, cold and one incremental generation, regardless of window count.
    assert_eq!(fs::read_dir(generations).unwrap().count(), 3);
    drop(writer);
    let mut writer = Writer::open(paths).unwrap();
    assert_eq!(writer.sidecar.generation(), generation);
    writer.enable(ProviderKind::Pi, Some(corpus)).unwrap();
    let noop = writer.reconcile(Some(ProviderKind::Pi)).unwrap();
    assert_eq!(noop["events"], 0);
    assert_eq!(noop["asOfSeq"], 3500);
    drop(writer);
    fs::remove_dir_all(root).unwrap();
}
