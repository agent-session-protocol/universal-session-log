//! Parallel source reading, 64 KiB chunk SHA-256 fingerprinting, provider parsing,
//! and single-writer Group Commit pipeline for USL L1 + Sidecar L2.
//!
//! Uses `std::thread::scope` with concurrency `min(num_cpus, 8)` (zero external
//! dependencies) to parallelize CPU- and read-bound ingest work, then funnels
//! validated records into a single-writer Group Commit (`Store::append_batch` ->
//! `Store::flush` -> `Sidecar::project_batch`), collapsing thousands of fsyncs
//! and SQLite transactions into a handful of batch commits.

use crate::canonical_session_id;
use crate::index::{
    decoded_canonical_event, decoded_checkpoint, decoded_evidence, decoded_visibility,
    pack_decoded_event_blocks, DecodedRecord, Sidecar,
};
use crate::model::{
    CanonicalEventBody, SourceCheckpoint, VisibilityAction, VisibilityControl,
    KIND_CANONICAL_EVENT, KIND_EVIDENCE, KIND_SOURCE_CHECKPOINT, KIND_VISIBILITY,
};
use crate::provider::{
    adapter, complete_offset, event_digest, fingerprints, is_append, session_id, EvidenceSpan,
    ProviderKind, SourceArtifact, SourceUnit, WatchTarget, MAX_SOURCE_BYTES,
};
use serde_json::json;
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use usl_core::{Record, SessionId, Store, StoredRecord};

/// Default upper bound on worker threads for parallel ingest.
pub const MAX_INGEST_WORKERS: usize = 8;
/// Default maximum logical records per Group Commit batch.
pub const DEFAULT_MAX_RECORDS_PER_COMMIT: usize = 65_536;

/// Returns `min(available_parallelism, 8)` (at least 1).
pub fn default_worker_count() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, MAX_INGEST_WORKERS)
}

#[derive(Clone, Debug)]
pub struct BatchIngestConfig {
    /// Maximum worker threads used during parallel read/fingerprint/parse.
    pub max_workers: usize,
    /// Maximum logical L1 records per Group Commit (`append_batch` + `flush` + `project_batch`).
    pub max_records_per_commit: usize,
}

impl Default for BatchIngestConfig {
    fn default() -> Self {
        Self {
            max_workers: default_worker_count(),
            max_records_per_commit: DEFAULT_MAX_RECORDS_PER_COMMIT,
        }
    }
}

/// Previously committed checkpoint state for a source unit.
#[derive(Clone, Debug)]
pub struct ExistingSourceState {
    pub generation: u64,
    pub committed_offset: u64,
    pub snapshot_length: u64,
    pub chunks: Vec<String>,
}

/// Input task describing one discovered source unit to inspect and parse.
#[derive(Clone, Debug)]
pub struct IngestTask {
    pub provider: ProviderKind,
    pub source: SourceUnit,
    pub previous: Option<ExistingSourceState>,
    pub force_replacement: bool,
}

#[derive(Clone, Debug)]
pub struct IngestSourceError {
    pub provider: &'static str,
    pub path: String,
    pub error: String,
}

/// One parsed event ready for single-writer sequence assignment and commit.
#[derive(Clone, Debug)]
pub struct PreparedEvent {
    pub session_id: SessionId,
    pub event_id: String,
    pub timestamp_ms: u64,
    pub evidence_path: String,
    pub byte_start: u64,
    pub byte_end: u64,
    pub raw_digest: String,
    pub evidence_bytes: Vec<u8>,
    pub canonical_body: CanonicalEventBody,
}

/// Parallel worker output for a single changed source unit.
#[derive(Clone, Debug)]
pub struct PreparedSource {
    pub provider: ProviderKind,
    pub source_path: String,
    pub generation: u64,
    pub checkpoint_session_id: SessionId,
    pub visibility_control: Option<VisibilityControl>,
    pub visibility_bytes: Option<Vec<u8>>,
    pub events: Vec<PreparedEvent>,
    pub checkpoint: SourceCheckpoint,
    pub checkpoint_bytes: Vec<u8>,
}

/// Summary returned by [`ingest_sources_group_commit`] and
/// [`ingest_provider_roots_group_commit`].
#[derive(Clone, Debug, Default)]
pub struct BatchIngestReport {
    pub sources_scanned: usize,
    pub sources_ingested: usize,
    pub events_ingested: usize,
    pub records_committed: usize,
    pub commit_batches: usize,
    pub errors: Vec<IngestSourceError>,
    pub checkpoints: Vec<SourceCheckpoint>,
}

/// Parallel stage: read source files, compute 64 KiB chunk SHA-256 fingerprints,
/// parse native events via `ProviderAdapter`, and pre-serialize evidence &
/// checkpoint payloads across up to `min(num_cpus, 8)` scoped worker threads.
///
/// Output preserves exact deterministic input ordering.
pub fn prepare_sources_parallel(
    tasks: &[IngestTask],
    max_workers: usize,
) -> Vec<Result<Option<PreparedSource>, IngestSourceError>> {
    if tasks.is_empty() {
        return Vec::new();
    }
    let workers = max_workers.clamp(1, MAX_INGEST_WORKERS).min(tasks.len());
    if workers <= 1 {
        let mut scratch = vec![0u8; 64 * 1024];
        return tasks
            .iter()
            .map(|t| prepare_single_source(t, &mut scratch))
            .collect();
    }

    let chunk_size = tasks.len().div_ceil(workers);
    let mut results: Vec<Option<Result<Option<PreparedSource>, IngestSourceError>>> =
        (0..tasks.len()).map(|_| None).collect();

    std::thread::scope(|scope| {
        let mut out_chunks = results.chunks_mut(chunk_size);
        for task_chunk in tasks.chunks(chunk_size) {
            let out_slot = out_chunks.next().unwrap();
            scope.spawn(move || {
                let mut scratch = vec![0u8; 64 * 1024];
                for (task, slot) in task_chunk.iter().zip(out_slot.iter_mut()) {
                    *slot = Some(prepare_single_source(task, &mut scratch));
                }
            });
        }
    });

    results.into_iter().map(|slot| slot.unwrap()).collect()
}

// A few hundred large rollouts can expand to many GiB of parsed JSON and
// evidence. Limit each preparation window by source bytes as well as count.
// Always admit one complete source, even when it exceeds the target.
const SOURCE_WINDOW_BYTES: u64 = 96 * 1024 * 1024;

fn source_windows(mut tasks: &[IngestTask]) -> impl Iterator<Item = &[IngestTask]> {
    std::iter::from_fn(move || {
        if tasks.is_empty() {
            return None;
        }
        let mut bytes = 0u64;
        let mut count = 0;
        for task in tasks.iter().take(512) {
            bytes = bytes.saturating_add(task.source.size);
            if count > 0 && bytes > SOURCE_WINDOW_BYTES {
                break;
            }
            count += 1;
        }
        let (window, rest) = tasks.split_at(count);
        tasks = rest;
        Some(window)
    })
}

/// End-to-end parallel parse/fingerprint + single-writer Group Commit pipeline:
///
/// 1. Parallel read + 64 KiB SHA-256 fingerprint + `ProviderAdapter::parse_snapshot`
///    across `config.max_workers` threads (`std::thread::scope`).
/// 2. Deterministic single-writer dedup (`existing_event_ids`), sequence assignment,
///    and parallel `CanonicalEventBody` JSON serialization.
/// 3. Cold builds stage all chunks with one final flush. Active projections
///    group deltas near the configured record target.
pub fn ingest_sources_group_commit(
    store: &mut Store,
    sidecar: &mut Sidecar,
    existing_event_ids: &mut HashSet<String>,
    tasks: &[IngestTask],
    config: &BatchIngestConfig,
) -> Result<BatchIngestReport, String> {
    let mut report = BatchIngestReport {
        sources_scanned: tasks.len(),
        ..Default::default()
    };
    if tasks.is_empty() {
        return Ok(report);
    }

    let now = now_ms();
    let batch_size = config.max_records_per_commit.max(1);
    let mut new_ids = HashSet::new();
    let mut pending = Vec::new();
    let mut batch_base_seq = store.next_seq();
    let cold = batch_base_seq == 0;
    let workers = config.max_workers;
    let mut stage_sources = |chunk: &[IngestTask],
                             batch_base_seq: u64,
                             pending: &mut Vec<MaterializeSlot>,
                             report: &mut BatchIngestReport| {
        let prepared = prepare_sources_parallel(chunk, workers);
        for item in prepared {
            match item {
                Err(err) => {
                    report.errors.push(err);
                }
                Ok(None) => {
                    // Source unchanged since last checkpoint.
                }
                Ok(Some(source)) => {
                    if let (Some(vis_ctrl), Some(vis_bytes)) =
                        (source.visibility_control, source.visibility_bytes)
                    {
                        pending.push(MaterializeSlot::Visibility {
                            record: Record::new(
                                source.checkpoint_session_id,
                                KIND_VISIBILITY,
                                now,
                                vis_bytes,
                            ),
                            control: vis_ctrl,
                        });
                    }

                    for mut ev in source.events {
                        if existing_event_ids.contains(&ev.event_id) || !new_ids.insert(ev.event_id)
                        {
                            continue;
                        }
                        let evidence_seq = batch_base_seq + pending.len() as u64;
                        pending.push(MaterializeSlot::Evidence {
                            record: Record::new(
                                ev.session_id,
                                KIND_EVIDENCE,
                                ev.timestamp_ms,
                                ev.evidence_bytes,
                            ),
                            provider: source.provider.name().to_owned(),
                            source_path: ev.evidence_path,
                            source_generation: source.generation,
                            byte_start: ev.byte_start,
                            byte_end: ev.byte_end,
                            sha256: ev.raw_digest,
                        });
                        ev.canonical_body.evidence_seqs = vec![evidence_seq];
                        pending.push(MaterializeSlot::Canonical {
                            session_id: ev.session_id,
                            ts_ms: ev.timestamp_ms,
                            body: ev.canonical_body,
                        });
                        report.events_ingested += 1;
                    }

                    pending.push(MaterializeSlot::Checkpoint {
                        record: Record::new(
                            source.checkpoint_session_id,
                            KIND_SOURCE_CHECKPOINT,
                            now,
                            source.checkpoint_bytes,
                        ),
                        checkpoint: source.checkpoint.clone(),
                    });
                    report.sources_ingested += 1;
                    report.checkpoints.push(source.checkpoint);
                }
            }
        }
    };

    // Bound source AST lifetime independently of the L1 durability group.
    // A source, its evidence references and checkpoint never straddle slots.
    if cold {
        let mut bulk = sidecar.cold_builder()?;
        store.append_group(|append| {
            for chunk in source_windows(tasks) {
                stage_sources(chunk, batch_base_seq, &mut pending, &mut report);
                if pending.is_empty() {
                    continue;
                }
                let (records, mut decoded) = materialize_with_decoded_parallel(
                    batch_base_seq,
                    std::mem::take(&mut pending),
                    workers,
                )?;
                let block_id = bulk.next_block;
                let blocks = std::thread::scope(|scope| {
                    let pack = scope.spawn(|| pack_decoded_event_blocks(&mut decoded, block_id));
                    append(&records).map_err(|e| e.to_string())?;
                    pack.join()
                        .map_err(|_| "packing thread panicked".to_owned())
                })?;
                let count = records.len();
                drop(records);
                bulk.push(batch_base_seq, &decoded, &blocks)?;
                batch_base_seq += count as u64;
                report.records_committed += count;
            }
            if report.records_committed != 0 {
                bulk.seal()?;
            }
            Ok(())
        })?;
        if report.records_committed != 0 {
            *sidecar = bulk.publish()?;
            report.commit_batches = 1;
        }
    } else {
        let initial_generation = sidecar.generation();
        let mut pending_bytes = 0u64;
        let mut chunks = source_windows(tasks).peekable();
        while let Some(chunk) = chunks.next() {
            stage_sources(chunk, batch_base_seq, &mut pending, &mut report);
            if pending.is_empty() {
                continue;
            }
            let window_bytes =
                |tasks: &[IngestTask]| tasks.iter().map(|t| t.source.size).sum::<u64>();
            pending_bytes = pending_bytes.saturating_add(window_bytes(chunk));
            if pending.len() < batch_size
                && chunks.peek().is_some_and(|next| {
                    pending_bytes.saturating_add(window_bytes(next)) <= SOURCE_WINDOW_BYTES
                })
            {
                continue;
            }
            pending_bytes = 0;
            let records = materialize_records_parallel(std::mem::take(&mut pending), workers)?;
            let seqs = store.append_batch(&records).map_err(|e| e.to_string())?;
            store.flush().map_err(|e| e.to_string())?;
            let stored: Vec<_> = records
                .into_iter()
                .zip(seqs)
                .map(|(rec, seq)| StoredRecord {
                    seq,
                    session_id: rec.session_id,
                    kind: rec.kind,
                    ts_ms: rec.ts_ms,
                    body: rec.body,
                })
                .collect();
            sidecar.project_ingest_chunk(&stored, initial_generation)?;
            batch_base_seq = store.next_seq();
            report.records_committed += stored.len();
            report.commit_batches += 1;
        }
    }
    if existing_event_ids.is_empty() {
        *existing_event_ids = new_ids;
    } else {
        existing_event_ids.extend(new_ids);
    }
    Ok(report)
}

/// High-level one-line helper for discovering all sources under `roots` for a
/// given `provider`, reading existing checkpoint metadata from `sidecar`, and
/// running the full parallel parse/fingerprint + Group Commit pipeline.
pub fn ingest_provider_roots_group_commit(
    store: &mut Store,
    sidecar: &mut Sidecar,
    provider: ProviderKind,
    roots: &[PathBuf],
    config: &BatchIngestConfig,
) -> Result<BatchIngestReport, String> {
    let profile = std::env::var_os("SESDB_PROFILE").is_some();
    let t_disc = Instant::now();
    let discovered = discover_sources_fast(provider, roots)?;
    let disc_ms = t_disc.elapsed().as_secs_f64() * 1000.0;
    let t_src = Instant::now();
    let mut existing_sources = sidecar.sources_for_provider(provider.name())?;
    let src_ms = t_src.elapsed().as_secs_f64() * 1000.0;
    if profile {
        eprintln!(
            "[profile-ingest] discover({} files)={:.1}ms existing_sources={:.1}ms",
            discovered.len(),
            disc_ms,
            src_ms
        );
    }
    let mut tasks = Vec::with_capacity(discovered.len());
    for source in discovered {
        let previous = existing_sources.remove(&source.path).map(
            |(generation, committed_offset, snapshot_length, chunks)| ExistingSourceState {
                generation,
                committed_offset,
                snapshot_length,
                chunks,
            },
        );
        tasks.push(IngestTask {
            provider,
            source,
            previous,
            force_replacement: false,
        });
    }
    let mut existing_event_ids = HashSet::with_capacity(tasks.len().saturating_mul(2));
    ingest_sources_group_commit(store, sidecar, &mut existing_event_ids, &tasks, config)
}

/// Fast zero-`stat` directory discovery for single-file providers (`Pi`, `Claude`,
/// `Codex`, `Deepseek`), falling back to `ProviderAdapter::discover` for multi-artifact
/// providers (`Kimi`). Uses `DirEntry::file_type()` (from `readdir` `d_type`) so 10,000
/// files are discovered without 10,000 sequential `stat()` syscalls.
fn discover_sources_fast(
    provider: ProviderKind,
    roots: &[PathBuf],
) -> Result<Vec<SourceUnit>, String> {
    if !matches!(provider, ProviderKind::Pi | ProviderKind::Claude) {
        return adapter(provider).discover(roots);
    }
    let role = match provider {
        ProviderKind::Claude | ProviderKind::Pi => "session-log",
        ProviderKind::Codex => "rollout-log",
        ProviderKind::Deepseek => "compressed-session-log",
        _ => "wire",
    };
    let mut output = Vec::new();
    let mut stack: Vec<PathBuf> = roots.iter().filter(|r| r.exists()).cloned().collect();
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if ft.is_dir() {
                stack.push(path);
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            let matches = match provider {
                ProviderKind::Deepseek => {
                    name_str.ends_with(".jsonl.zstd") || name_str.ends_with(".jsonl")
                }
                ProviderKind::Claude | ProviderKind::Codex | ProviderKind::Pi => {
                    name_str.ends_with(".jsonl")
                }
                _ => false,
            };
            if !matches {
                continue;
            }
            let path_text = path.to_string_lossy().into_owned();
            let artifact = SourceArtifact {
                logical_path: name_str.to_owned(),
                path: path.clone(),
                role: role.into(),
                size: 0,
                modified_ms: 0,
            };
            output.push(SourceUnit {
                provider: provider.name(),
                id: path_text.clone(),
                path: path_text,
                size: 0,
                modified_ms: 0,
                artifacts: vec![artifact],
                watch_targets: vec![WatchTarget::ExactFile { path }],
            });
        }
    }
    output.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(output)
}

fn read_source_bytes_fast(path: &Path, scratch: &mut [u8]) -> Result<Vec<u8>, String> {
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut total = 0usize;
    loop {
        let n = file
            .read(&mut scratch[total..])
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(scratch[..total].to_vec());
        }
        total += n;
        if total == scratch.len() {
            let mut buf = Vec::with_capacity(scratch.len() * 2);
            buf.extend_from_slice(&scratch[..total]);
            file.take(MAX_SOURCE_BYTES + 1 - total as u64)
                .read_to_end(&mut buf)
                .map_err(|e| e.to_string())?;
            if buf.len() as u64 > MAX_SOURCE_BYTES {
                return Err(format!("source exceeds {MAX_SOURCE_BYTES} bytes"));
            }
            return Ok(buf);
        }
    }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

enum MaterializeSlot {
    Evidence {
        record: Record,
        provider: String,
        source_path: String,
        source_generation: u64,
        byte_start: u64,
        byte_end: u64,
        sha256: String,
    },
    Canonical {
        session_id: SessionId,
        ts_ms: u64,
        body: CanonicalEventBody,
    },
    Checkpoint {
        record: Record,
        checkpoint: SourceCheckpoint,
    },
    Visibility {
        record: Record,
        control: VisibilityControl,
    },
}

fn materialize_with_decoded_parallel(
    first_seq: u64,
    slots: Vec<MaterializeSlot>,
    max_workers: usize,
) -> Result<(Vec<Record>, Vec<DecodedRecord>), String> {
    let workers = max_workers.clamp(1, MAX_INGEST_WORKERS);
    if slots.len() < 256 || workers <= 1 {
        let mut recs = Vec::with_capacity(slots.len());
        let mut decs = Vec::with_capacity(slots.len());
        for (i, slot) in slots.into_iter().enumerate() {
            let (r, d) = materialize_one_with_decoded(first_seq + i as u64, slot)?;
            recs.push(r);
            decs.push(d);
        }
        return Ok((recs, decs));
    }

    let chunk_size = slots.len().div_ceil(workers);
    let mut chunks: Vec<(u64, Vec<MaterializeSlot>)> = Vec::with_capacity(workers);
    let mut iter = slots.into_iter();
    let mut offset = 0usize;
    loop {
        let chunk: Vec<MaterializeSlot> = iter.by_ref().take(chunk_size).collect();
        if chunk.is_empty() {
            break;
        }
        let len = chunk.len();
        chunks.push((first_seq + offset as u64, chunk));
        offset += len;
    }

    let mut results: Vec<Option<Result<(Vec<Record>, Vec<DecodedRecord>), String>>> =
        (0..chunks.len()).map(|_| None).collect();
    std::thread::scope(|scope| {
        let mut out_iter = results.iter_mut();
        for (base_seq, chunk) in chunks {
            let slot = out_iter.next().unwrap();
            scope.spawn(move || {
                let mut local_recs = Vec::with_capacity(chunk.len());
                let mut local_decs = Vec::with_capacity(chunk.len());
                for (i, item) in chunk.into_iter().enumerate() {
                    match materialize_one_with_decoded(base_seq + i as u64, item) {
                        Ok((r, d)) => {
                            local_recs.push(r);
                            local_decs.push(d);
                        }
                        Err(err) => {
                            *slot = Some(Err(err));
                            return;
                        }
                    }
                }
                *slot = Some(Ok((local_recs, local_decs)));
            });
        }
    });

    let mut recs = Vec::with_capacity(offset);
    let mut decs = Vec::with_capacity(offset);
    for res in results {
        let (mut r, mut d) = res.unwrap()?;
        recs.append(&mut r);
        decs.append(&mut d);
    }
    Ok((recs, decs))
}

fn materialize_one_with_decoded(
    seq: u64,
    slot: MaterializeSlot,
) -> Result<(Record, DecodedRecord), String> {
    match slot {
        MaterializeSlot::Evidence {
            record,
            provider,
            source_path,
            source_generation,
            byte_start,
            byte_end,
            sha256,
        } => {
            let dec = decoded_evidence(
                seq,
                provider,
                source_path,
                source_generation,
                byte_start,
                byte_end,
                &sha256,
            );
            Ok((record, dec))
        }
        MaterializeSlot::Canonical {
            session_id,
            ts_ms,
            body,
        } => {
            let bytes = serde_json::to_vec(&body).map_err(|e| e.to_string())?;
            let dec = decoded_canonical_event(seq, session_id, ts_ms, body);
            Ok((
                Record::new(session_id, KIND_CANONICAL_EVENT, ts_ms, bytes),
                dec,
            ))
        }
        MaterializeSlot::Checkpoint { record, checkpoint } => {
            let dec = decoded_checkpoint(&checkpoint);
            Ok((record, dec))
        }
        MaterializeSlot::Visibility { record, control } => {
            let dec = decoded_visibility(control);
            Ok((record, dec))
        }
    }
}

fn materialize_records_parallel(
    slots: Vec<MaterializeSlot>,
    max_workers: usize,
) -> Result<Vec<Record>, String> {
    let workers = max_workers.clamp(1, MAX_INGEST_WORKERS);
    if slots.len() < 256 || workers <= 1 {
        let mut out = Vec::with_capacity(slots.len());
        for slot in slots {
            out.push(materialize_one(slot)?);
        }
        return Ok(out);
    }

    let chunk_size = slots.len().div_ceil(workers);
    let mut chunks: Vec<Vec<MaterializeSlot>> = Vec::with_capacity(workers);
    let mut iter = slots.into_iter();
    loop {
        let chunk: Vec<MaterializeSlot> = iter.by_ref().take(chunk_size).collect();
        if chunk.is_empty() {
            break;
        }
        chunks.push(chunk);
    }

    let mut results: Vec<Option<Result<Vec<Record>, String>>> =
        (0..chunks.len()).map(|_| None).collect();
    std::thread::scope(|scope| {
        let mut out_iter = results.iter_mut();
        for chunk in chunks {
            let slot = out_iter.next().unwrap();
            scope.spawn(move || {
                let mut local = Vec::with_capacity(chunk.len());
                for item in chunk {
                    match materialize_one(item) {
                        Ok(rec) => local.push(rec),
                        Err(err) => {
                            *slot = Some(Err(err));
                            return;
                        }
                    }
                }
                *slot = Some(Ok(local));
            });
        }
    });

    let mut out = Vec::new();
    for res in results {
        out.extend(res.unwrap()?);
    }
    Ok(out)
}

fn materialize_one(slot: MaterializeSlot) -> Result<Record, String> {
    match slot {
        MaterializeSlot::Evidence { record, .. }
        | MaterializeSlot::Checkpoint { record, .. }
        | MaterializeSlot::Visibility { record, .. } => Ok(record),
        MaterializeSlot::Canonical {
            session_id,
            ts_ms,
            body,
        } => Ok(Record::new(
            session_id,
            KIND_CANONICAL_EVENT,
            ts_ms,
            serde_json::to_vec(&body).map_err(|e| e.to_string())?,
        )),
    }
}

fn prepare_single_source(
    task: &IngestTask,
    scratch: &mut [u8],
) -> Result<Option<PreparedSource>, IngestSourceError> {
    let provider = task.provider;
    let source = &task.source;
    let path_text = source.path.clone();
    let wrap_err = |error: String| IngestSourceError {
        provider: provider.name(),
        path: path_text.clone(),
        error,
    };

    let provider_adapter = adapter(provider);
    let is_single_plain_file = input_mode(source) == InputMode::CompleteJsonl;
    let (fingerprint_bytes, completed, append_capable, parsed_snapshot_opt) =
        if is_single_plain_file {
            let bytes =
                read_source_bytes_fast(&source.artifacts[0].path, scratch).map_err(wrap_err)?;
            if crate::providers::is_zstd_bytes(&bytes) || crate::providers::is_sqlite_bytes(&bytes)
            {
                let snapshot = crate::provider::SourceSnapshot {
                    unit: source.clone(),
                    artifacts: vec![crate::provider::SnapshotArtifact {
                        source: source.artifacts[0].clone(),
                        bytes: bytes.clone(),
                    }],
                };
                let len = bytes.len();
                (bytes, len, false, Some(snapshot))
            } else {
                let completed = complete_offset(&bytes);
                (bytes, completed, true, None)
            }
        } else {
            let snapshot = provider_adapter.snapshot(source).map_err(wrap_err)?;
            let mut composite = Vec::new();
            for artifact in &snapshot.artifacts {
                composite
                    .extend_from_slice(&(artifact.source.logical_path.len() as u64).to_le_bytes());
                composite.extend_from_slice(artifact.source.logical_path.as_bytes());
                composite.extend_from_slice(&(artifact.bytes.len() as u64).to_le_bytes());
                composite.extend_from_slice(&artifact.bytes);
            }
            let completed = composite.len();
            (composite, completed, false, Some(snapshot))
        };

    let previous = task.previous.as_ref();
    let (old_generation, old_offset, old_length, old_chunks) = previous
        .map(|value| {
            (
                value.generation,
                value.committed_offset,
                value.snapshot_length,
                value.chunks.as_slice(),
            )
        })
        .unwrap_or((0, 0, 0, &[]));

    let current_chunks = fingerprints(&fingerprint_bytes);
    if !task.force_replacement
        && previous.is_some()
        && old_length == fingerprint_bytes.len() as u64
        && old_chunks == current_chunks.as_slice()
    {
        return Ok(None);
    }

    let append = !task.force_replacement
        && append_capable
        && previous.is_some()
        && is_append(old_length, old_chunks, &fingerprint_bytes);
    if previous.is_some() && append && completed as u64 <= old_offset {
        return Ok(None);
    }

    let generation = if previous.is_none() {
        1
    } else if append {
        old_generation
    } else {
        old_generation + 1
    };
    let from = if append { old_offset } else { 0 };

    let parsed = if let Some(snapshot) = parsed_snapshot_opt {
        provider_adapter.parse(&snapshot, from).map_err(wrap_err)?
    } else {
        let artifact = &source.artifacts[0];
        let mut events = provider_adapter
            .parse_snapshot(&artifact.path, &fingerprint_bytes[..completed], from)
            .map_err(wrap_err)?;
        for event in &mut events {
            if event.evidence_spans.is_empty() {
                event.evidence_spans.push(EvidenceSpan {
                    logical_path: artifact.logical_path.clone(),
                    byte_start: event.byte_start,
                    byte_end: event.byte_end,
                    sha256: event_digest(event),
                });
            }
        }
        events
    };

    let (visibility_control, visibility_bytes) = if previous.is_some() && !append {
        let control = VisibilityControl {
            version: 1,
            action: VisibilityAction::Supersede,
            provider: provider.name().into(),
            source_path: path_text.clone(),
            source_generation: old_generation,
            reason: "source content changed".into(),
        };
        let bytes = serde_json::to_vec(&control).map_err(|e| wrap_err(e.to_string()))?;
        (Some(control), Some(bytes))
    } else {
        (None, None)
    };

    let mut events = Vec::with_capacity(parsed.len());
    let mut cached_sid: Option<(String, String, SessionId)> = None;
    for native in parsed {
        let raw_digest = native
            .evidence_spans
            .first()
            .map(|span| span.sha256.clone())
            .unwrap_or_else(|| event_digest(&native));
        let id = crate::event_id(&[
            provider.name().as_bytes(),
            native.native_session_id.as_bytes(),
            &generation.to_le_bytes(),
            native.native_identity.as_bytes(),
            native.event_type.as_bytes(),
            raw_digest.as_bytes(),
        ]);
        let (sid, sid_bytes) = match &cached_sid {
            Some((prev_native, prev_hex, prev_bytes))
                if prev_native == &native.native_session_id =>
            {
                (prev_hex.clone(), *prev_bytes)
            }
            _ => {
                let hex = session_id(provider, &native.native_session_id);
                let bytes = parse_session_id(&hex).map_err(wrap_err)?;
                cached_sid = Some((native.native_session_id.clone(), hex.clone(), bytes));
                (hex, bytes)
            }
        };
        let evidence_path = native
            .evidence_spans
            .first()
            .map(|span| span.logical_path.clone())
            .unwrap_or_else(|| path_text.clone());
        let evidence_spans = native.evidence_spans;
        let evidence_bytes = serialize_native_evidence_fast(
            provider.name(),
            &evidence_path,
            generation,
            native.byte_start,
            native.byte_end,
            &raw_digest,
            &native.raw,
        );
        let timestamp = chrono::DateTime::from_timestamp_millis(native.timestamp_ms as i64)
            .map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".into());
        let pointer = json!({
            "sessionId": sid,
            "eventId": id,
            "sourcePath": path_text,
            "sourceDigest": raw_digest,
            "byteStart": native.byte_start,
            "byteEnd": native.byte_end,
            "spans": evidence_spans,
            "parserVersion": format!("{}@2", provider.name())
        });
        let mut canonical_event = json!({
            "schemaVersion": "1.0",
            "eventId": id,
            "sessionId": sid,
            "type": native.event_type,
            "timestamp": timestamp,
            "timestampMs": native.timestamp_ms,
            "payload": native.event
        });
        for key in ["project", "title"] {
            if let Some(value) = canonical_event["payload"].get(key).cloned() {
                canonical_event[key] = value;
            }
        }
        let canonical_body = CanonicalEventBody {
            version: 1,
            provider: provider.name().into(),
            native_session_id: native.native_session_id,
            source_path: path_text.clone(),
            source_generation: generation,
            event_id: id.clone(),
            native_identity: native.native_identity,
            entity_revision: native.entity_revision,
            event: canonical_event,
            evidence: Some(pointer),
            evidence_seqs: Vec::new(),
        };
        events.push(PreparedEvent {
            session_id: sid_bytes,
            event_id: id,
            timestamp_ms: native.timestamp_ms,
            evidence_path,
            byte_start: native.byte_start,
            byte_end: native.byte_end,
            raw_digest,
            evidence_bytes,
            canonical_body,
        });
    }

    let checkpoint = SourceCheckpoint {
        tracking: None,
        version: 1,
        provider: provider.name().into(),
        source_path: path_text.clone(),
        generation,
        committed_offset: completed as u64,
        snapshot_length: fingerprint_bytes.len() as u64,
        chunks: current_chunks,
    };
    let checkpoint_bytes = serde_json::to_vec(&checkpoint).map_err(|e| wrap_err(e.to_string()))?;
    let checkpoint_session_id =
        parse_session_id(&canonical_session_id(provider.name(), &path_text)).map_err(wrap_err)?;

    Ok(Some(PreparedSource {
        provider,
        source_path: path_text,
        generation,
        checkpoint_session_id,
        visibility_control,
        visibility_bytes,
        events,
        checkpoint,
        checkpoint_bytes,
    }))
}

/// Fast byte-exact JSON serializer for `NativeEvidence`. Avoids `serde_json`'s
/// per-element integer formatting overhead on `raw: Vec<u8>` while producing
/// 100% identical camelCase JSON deserializable by `serde_json::from_slice::<NativeEvidence>`.
fn serialize_native_evidence_fast(
    provider: &str,
    source_path: &str,
    source_generation: u64,
    byte_start: u64,
    byte_end: u64,
    sha256: &str,
    raw: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(192 + source_path.len() + raw.len() * 4);
    out.extend_from_slice(b"{\"version\":1,\"provider\":");
    let _ = serde_json::to_writer(&mut out, provider);
    out.extend_from_slice(b",\"sourcePath\":");
    let _ = serde_json::to_writer(&mut out, source_path);
    out.extend_from_slice(b",\"sourceGeneration\":");
    push_u64(&mut out, source_generation);
    out.extend_from_slice(b",\"byteStart\":");
    push_u64(&mut out, byte_start);
    out.extend_from_slice(b",\"byteEnd\":");
    push_u64(&mut out, byte_end);
    out.extend_from_slice(b",\"sha256\":\"");
    out.extend_from_slice(sha256.as_bytes());
    out.extend_from_slice(b"\",\"raw\":[");
    for (i, &b) in raw.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        if b >= 100 {
            out.push(b'0' + (b / 100));
            out.push(b'0' + ((b / 10) % 10));
            out.push(b'0' + (b % 10));
        } else if b >= 10 {
            out.push(b'0' + (b / 10));
            out.push(b'0' + (b % 10));
        } else {
            out.push(b'0' + b);
        }
    }
    out.extend_from_slice(b"]}");
    out
}

#[inline]
fn push_u64(out: &mut Vec<u8>, mut n: u64) {
    if n == 0 {
        out.push(b'0');
        return;
    }
    let mut buf = [0u8; 20];
    let mut idx = 20;
    while n > 0 {
        idx -= 1;
        buf[idx] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    out.extend_from_slice(&buf[idx..]);
}

fn parse_session_id(value: &str) -> Result<SessionId, String> {
    let bytes = hex::decode(value).map_err(|e| e.to_string())?;
    let fixed: [u8; 32] = bytes
        .try_into()
        .map_err(|_| format!("invalid session id length for {value}"))?;
    Ok(SessionId(fixed))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(PartialEq, Eq, Debug)]
pub enum InputMode {
    CompleteJsonl,
    WholeSnapshot,
    Composite,
}
pub fn input_mode(source: &SourceUnit) -> InputMode {
    match source.artifacts.as_slice() {
        [a] if a
            .path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"))
            && !a.role.starts_with("sqlite") =>
        {
            InputMode::CompleteJsonl
        }
        [_] => InputMode::WholeSnapshot,
        _ => InputMode::Composite,
    }
}
