//! The store: single-writer, append-only, crash-recoverable.

use std::fs::{File, OpenOptions};
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use crate::error::Error;
use crate::format::{
    decode_batch_payload, encode_batch_frame_from_records, encode_frame, Header, DATA_START,
    DEFAULT_PAGE_SIZE, FRAME_FLAG_ZSTD_BATCH, MAX_FRAME_PAYLOAD,
};
use crate::identity::SessionId;
use crate::index::{FrameMeta, Index};
use crate::record::{Record, StoredRecord};
use crate::recover;

/// Single-record batches at or above this body size are also stored inside a
/// Zstd-compressed batch frame when written through [`Store::append_batch`].
const BATCH_SINGLE_COMPRESS_THRESHOLD: usize = 4096;
/// Target uncompressed byte budget per physical Zstd batch container frame.
/// Keeps point lookups sub-millisecond while giving Zstd a large window.
const BATCH_TARGET_UNCOMPRESSED_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
/// Maximum logical records packed into a single physical Zstd batch frame.
const BATCH_MAX_RECORDS: usize = 4096;

#[derive(Clone, Copy, Debug)]
pub struct StoreOpts {
    pub page_size: u32,
    pub flags: u32,
}

impl Default for StoreOpts {
    fn default() -> Self {
        StoreOpts {
            page_size: DEFAULT_PAGE_SIZE,
            flags: 0,
        }
    }
}

/// Read-only integrity report produced by `Store::verify`.
#[derive(Debug, Clone, PartialEq)]
pub struct Verification {
    pub data_end: u64,
    pub next_seq: u64,
    pub session_count: u64,
    pub frame_count: u64,
    pub truncation_offset: Option<u64>,
}

pub struct Store {
    file: File,
    path: PathBuf,
    data_end: u64,
    next_seq: u64,
    session_count: u64,
    index: Index,
    opts: StoreOpts,
}

impl Store {
    /// Create a brand-new store. Fails if the path already exists.
    pub fn create(path: impl AsRef<Path>, opts: StoreOpts) -> Result<Store, Error> {
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(path.as_ref())?;
        let header = Header {
            page_size: opts.page_size,
            flags: opts.flags,
            data_end: DATA_START,
            next_seq: 0,
            session_count: 0,
        };
        file.write_all(&header.encode())?;
        file.sync_all()?;
        Ok(Store {
            file,
            path: path.as_ref().to_path_buf(),
            data_end: DATA_START,
            next_seq: 0,
            session_count: 0,
            index: Index::default(),
            opts,
        })
    }

    /// Open an existing store. The header is read as a hint/cross-check only;
    /// correctness always comes from scanning the data region. A torn tail is
    /// physically truncated to the last complete frame.
    pub fn open(path: impl AsRef<Path>, opts: StoreOpts) -> Result<Store, Error> {
        let path = path.as_ref().to_path_buf();
        let mut file = OpenOptions::new().read(true).write(true).open(&path)?;

        // Header is redundant; only try to read it so callers can inspect a
        // corrupted one via recover(). We never depend on its fields.
        file.seek(SeekFrom::Start(DATA_START))?;
        let rec = {
            let mut buffered = BufReader::with_capacity(256 * 1024, &mut file);
            recover::recover_from(&mut buffered)?
        };

        if rec.truncation_offset.is_some() {
            // Physical cleanup: drop the torn tail so later full scans agree
            // and the file doesn't grow garbage.
            file.set_len(rec.data_end)?;
        }
        file.seek(SeekFrom::Start(rec.data_end))?;

        Ok(Store {
            file,
            path,
            data_end: rec.data_end,
            next_seq: rec.next_seq,
            session_count: rec.session_count,
            index: rec.index,
            opts,
        })
    }

    /// Append a record, returning its assigned monotonic `seq`. The record's
    /// payload is framed + CRC'd and written at the current end. No fsync is
    /// performed here (group-commit is the caller's choice via [`flush`]).
    pub fn append(&mut self, rec: &Record) -> Result<u64, Error> {
        let seq = self.next_seq;
        let stored = StoredRecord {
            seq,
            session_id: rec.session_id,
            kind: rec.kind,
            ts_ms: rec.ts_ms,
            body: rec.body.clone(),
        };
        let payload = postcard::to_allocvec(&stored).map_err(|e| Error::Schema(e.to_string()))?;
        let frame = encode_frame(&payload)?;

        self.file.write_all(&frame)?;
        let offset = self.data_end;
        self.data_end += frame.len() as u64;
        self.next_seq += 1;
        let is_new = self.index.push(
            rec.session_id,
            FrameMeta {
                seq,
                offset,
                payload_len: payload.len() as u32,
                batch_index: None,
            },
        );
        if is_new {
            self.session_count += 1;
        }
        Ok(seq)
    }

    /// Append a validated logical batch. When `records.len() >= 2` or a single
    /// record carries a large payload (`>= 4 KiB`), records are packed into
    /// CRC32-protected Zstd-compressed batch frames. If encoding or writing
    /// any frame fails, the file and derived in-memory index are restored to
    /// their pre-batch state. Durability is still controlled separately by
    /// [`flush`], allowing callers to group commit explicitly.
    pub fn append_batch(&mut self, records: &[Record]) -> Result<Vec<u64>, Error> {
        if records.is_empty() {
            return Ok(Vec::new());
        }
        if records.len() == 1 && records[0].body.len() < BATCH_SINGLE_COMPRESS_THRESHOLD {
            let seq = self.append(&records[0])?;
            return Ok(vec![seq]);
        }

        let data_end = self.data_end;
        let next_seq = self.next_seq;

        // Partition into index ranges sized for high Zstd ratio + fast random access,
        // avoiding any cloning of `Record.body` before compression.
        let mut ranges: Vec<(usize, usize)> = Vec::new();
        let mut chunk_start = 0usize;
        let mut current_bytes = 0usize;

        for (i, rec) in records.iter().enumerate() {
            let approx_size = rec.body.len() + 64;
            if approx_size > MAX_FRAME_PAYLOAD as usize {
                let probe = StoredRecord::from_record(next_seq + i as u64, rec);
                let encoded =
                    postcard::to_allocvec(&probe).map_err(|e| Error::Schema(e.to_string()))?;
                if encoded.len() > MAX_FRAME_PAYLOAD as usize {
                    return Err(Error::Corrupt(format!(
                        "frame payload {} bytes exceeds MAX_FRAME_PAYLOAD ({MAX_FRAME_PAYLOAD})",
                        encoded.len()
                    )));
                }
            }
            if i > chunk_start
                && ((i - chunk_start) >= BATCH_MAX_RECORDS
                    || current_bytes + approx_size > BATCH_TARGET_UNCOMPRESSED_BYTES)
            {
                ranges.push((chunk_start, i));
                chunk_start = i;
                current_bytes = 0;
            }
            current_bytes += approx_size;
        }
        if chunk_start < records.len() {
            ranges.push((chunk_start, records.len()));
        }

        // Encode & Zstd-compress chunks directly from `&records[start..end]` (in parallel when >= 2 chunks).
        let encoded_chunks: Result<Vec<(Vec<u8>, u32)>, Error> = if ranges.len() >= 2 {
            let workers = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4)
                .clamp(1, 8)
                .min(ranges.len());
            let mut results: Vec<Option<Result<(Vec<u8>, u32), Error>>> =
                (0..ranges.len()).map(|_| None).collect();
            let step = ranges.len().div_ceil(workers);
            std::thread::scope(|scope| {
                let mut result_slices = results.chunks_mut(step);
                for range_group in ranges.chunks(step) {
                    let out_slice = result_slices.next().unwrap();
                    scope.spawn(move || {
                        for (&(start, end), dst) in range_group.iter().zip(out_slice.iter_mut()) {
                            *dst = Some(encode_batch_frame_from_records(
                                next_seq + start as u64,
                                &records[start..end],
                            ));
                        }
                    });
                }
            });
            results.into_iter().map(|r| r.unwrap()).collect()
        } else {
            ranges
                .iter()
                .map(|&(start, end)| {
                    encode_batch_frame_from_records(next_seq + start as u64, &records[start..end])
                })
                .collect()
        };

        let encoded_chunks = encoded_chunks?;

        // Write all encoded batch frames sequentially; roll back cleanly on I/O error.
        let write_result: Result<(), Error> = (|| {
            for (&(start, end), (frame_bytes, payload_len)) in
                ranges.iter().zip(encoded_chunks.iter())
            {
                let offset = self.data_end;
                self.file.write_all(frame_bytes)?;
                self.data_end += frame_bytes.len() as u64;
                for (idx, rec) in records[start..end].iter().enumerate() {
                    let seq = next_seq + (start + idx) as u64;
                    self.next_seq = seq + 1;
                    let is_new = self.index.push(
                        rec.session_id,
                        FrameMeta {
                            seq,
                            offset,
                            payload_len: *payload_len,
                            batch_index: Some(idx as u32),
                        },
                    );
                    if is_new {
                        self.session_count += 1;
                    }
                }
            }
            Ok(())
        })();

        if let Err(error) = write_result {
            self.file.set_len(data_end)?;
            self.file.seek(SeekFrom::Start(data_end))?;
            self.data_end = data_end;
            self.next_seq = next_seq;
            self.index.truncate_from_seq(next_seq);
            self.session_count = self.index.session_count();
            return Err(error);
        }

        Ok((next_seq..next_seq + records.len() as u64).collect())
    }

    /// Stage bounded batches with one durability barrier. The callback cannot
    /// flush or publish a partial prefix. On staging error restore the cursor
    /// and the derived index to the original boundary.
    pub fn append_group<T>(
        &mut self,
        stage: impl FnOnce(&mut dyn FnMut(&[Record]) -> Result<(), Error>) -> Result<T, String>,
    ) -> Result<T, String> {
        let (end, seq) = (self.data_end, self.next_seq);
        let output = stage(&mut |batch| self.append_batch(batch).map(|_| ()));
        if output.is_err() {
            self.file
                .set_len(end)
                .and_then(|_| self.file.seek(SeekFrom::Start(end)))
                .map_err(|e| format!("group rollback failed: {e}"))?;
            self.data_end = end;
            self.next_seq = seq;
            self.index.truncate_from_seq(seq);
            self.session_count = self.index.session_count();
        } else if self.next_seq != seq {
            self.flush().map_err(|e| e.to_string())?;
        }
        output
    }

    /// Durability ordering: sync data first, then rewrite the header, then
    /// sync metadata. This is the "handoff export full-fsync" path.
    pub fn flush(&mut self) -> Result<(), Error> {
        self.file.sync_data()?;
        let header = Header {
            page_size: self.opts.page_size,
            flags: self.opts.flags,
            data_end: self.data_end,
            next_seq: self.next_seq,
            session_count: self.session_count,
        };
        self.file.seek(SeekFrom::Start(0))?;
        self.file.write_all(&header.encode())?;
        self.file.sync_all()?;
        self.file.seek(SeekFrom::Start(self.data_end))?;
        Ok(())
    }

    /// All records for a session with `seq >= from_seq`, in ascending seq.
    pub fn scan(&self, session: &SessionId, from_seq: u64) -> Result<Vec<StoredRecord>, Error> {
        self.scan_limited(session, from_seq, usize::MAX)
    }

    /// At most `limit` records for one session, preserving global sequence
    /// order without materializing the rest of the session.
    pub fn scan_limited(
        &self,
        session: &SessionId,
        from_seq: u64,
        limit: usize,
    ) -> Result<Vec<StoredRecord>, Error> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let Some(metas) = self.index.frames(session) else {
            return Ok(Vec::new());
        };
        let start = metas.partition_point(|m| m.seq < from_seq);
        if start >= metas.len() {
            return Ok(Vec::new());
        }
        let mut reader = OpenOptions::new().read(true).open(&self.path)?;
        let mut batch_cache: Option<(u64, Vec<StoredRecord>)> = None;
        let mut out = Vec::with_capacity((metas.len() - start).min(limit).min(1024));
        for m in &metas[start..] {
            if out.len() == limit {
                break;
            }
            out.push(read_record_cached(&mut reader, *m, &mut batch_cache)?);
        }
        Ok(out)
    }

    pub fn get(&self, session: &SessionId, seq: u64) -> Result<Option<StoredRecord>, Error> {
        let Some(metas) = self.index.frames(session) else {
            return Ok(None);
        };
        let Ok(pos) = metas.binary_search_by_key(&seq, |m| m.seq) else {
            return Ok(None);
        };
        let mut reader = OpenOptions::new().read(true).open(&self.path)?;
        let mut batch_cache: Option<(u64, Vec<StoredRecord>)> = None;
        Ok(Some(read_record_cached(
            &mut reader,
            metas[pos],
            &mut batch_cache,
        )?))
    }

    pub fn next_seq(&self) -> u64 {
        self.next_seq
    }

    pub fn data_end(&self) -> u64 {
        self.data_end
    }

    pub fn session_count(&self) -> u64 {
        self.session_count
    }

    /// All known session ids in deterministic hexadecimal order. The index is
    /// derived from the append log, so this never reads untrusted header state.
    pub fn session_ids(&self) -> Vec<SessionId> {
        let mut ids: Vec<_> = self.index.sessions().copied().collect();
        ids.sort_by_key(SessionId::to_hex);
        ids
    }

    /// Scan the complete valid log prefix in global sequence order.
    ///
    /// This is intentionally a management/query primitive rather than an
    /// append-path optimization. Future checkpoint indexes can replace the
    /// current replay-backed implementation without changing callers.
    pub fn scan_all(&self, from_seq: u64) -> Result<Vec<StoredRecord>, Error> {
        self.scan_frames_from(from_seq, usize::MAX)
    }

    /// At most `limit` records in global sequence order. The global frame
    /// index is derived entirely from replay and contains metadata only, so a
    /// bounded query never materializes unrelated record bodies.
    pub fn scan_all_limited(
        &self,
        from_seq: u64,
        limit: usize,
    ) -> Result<Vec<StoredRecord>, Error> {
        self.scan_frames_from(from_seq, limit)
    }

    /// Incrementally stream up to `max_records` records starting from
    /// `seq >= from_seq` in ascending global sequence order.
    ///
    /// Seeks in O(log N) via the derived frame index and decompresses each
    /// physical Zstd batch frame at most once, moving records directly into
    /// the output buffer without redundant cloning.
    pub fn scan_frames_from(
        &self,
        from_seq: u64,
        max_records: usize,
    ) -> Result<Vec<StoredRecord>, Error> {
        if max_records == 0 {
            return Ok(Vec::new());
        }
        Self::read_prefix(
            &self.path,
            self.index.global_frames(),
            from_seq,
            max_records,
        )
    }

    /// Create only after flush. No file is opened for recovery or mutation.
    pub fn committed_view(&self) -> CommittedLogView {
        CommittedLogView {
            path: self.path.clone(),
            frames: self.index.global_frames().to_vec(),
            data_end: self.data_end,
            next_seq: self.next_seq,
            session_count: self.session_count,
        }
    }

    fn read_prefix(
        path: &Path,
        global: &[(SessionId, FrameMeta)],
        from_seq: u64,
        max_records: usize,
    ) -> Result<Vec<StoredRecord>, Error> {
        if max_records == 0 {
            return Ok(vec![]);
        }

        let start = global.partition_point(|(_, m)| m.seq < from_seq);
        if start >= global.len() {
            return Ok(Vec::new());
        }
        let take_count = (global.len() - start).min(max_records);
        let slice = &global[start..start + take_count];

        let file = OpenOptions::new().read(true).open(path)?;
        let mut reader = BufReader::with_capacity(256 * 1024, file);

        // Group consecutive slice entries into physical frame read descriptors.
        enum FrameReadPlan {
            Single {
                meta: FrameMeta,
            },
            Batch {
                offset: u64,
                payload_len: u32,
                start_idx: usize,
                end_idx: usize,
            },
        }

        let mut plans: Vec<FrameReadPlan> = Vec::new();
        let mut batch_count = 0usize;
        let mut i = 0;
        while i < slice.len() {
            let meta = slice[i].1;
            match meta.batch_index {
                None => {
                    plans.push(FrameReadPlan::Single { meta });
                    i += 1;
                }
                Some(first_idx) => {
                    let offset = meta.offset;
                    let mut run_end = i + 1;
                    while run_end < slice.len() && slice[run_end].1.offset == offset {
                        run_end += 1;
                    }
                    let start_idx = first_idx as usize;
                    let end_idx = start_idx + (run_end - i);
                    plans.push(FrameReadPlan::Batch {
                        offset,
                        payload_len: meta.payload_len,
                        start_idx,
                        end_idx,
                    });
                    batch_count += 1;
                    i = run_end;
                }
            }
        }

        // Fast sequential read + parallel CRC/Zstd-decompress/postcard-decode when
        // multiple physical Zstd batch frames are scanned (e.g. L2 rebuild / full sync).
        if batch_count >= 2 {
            enum RawPlan {
                Single {
                    offset: u64,
                    raw: Vec<u8>,
                },
                Batch {
                    offset: u64,
                    payload_len: u32,
                    start_idx: usize,
                    end_idx: usize,
                    raw: Vec<u8>,
                },
            }

            let mut raw_plans = Vec::with_capacity(plans.len());
            for plan in plans {
                match plan {
                    FrameReadPlan::Single { meta } => {
                        reader.seek(SeekFrom::Start(meta.offset))?;
                        let mut raw = vec![0u8; 8 + meta.payload_len as usize];
                        reader.read_exact(&mut raw)?;
                        raw_plans.push(RawPlan::Single {
                            offset: meta.offset,
                            raw,
                        });
                    }
                    FrameReadPlan::Batch {
                        offset,
                        payload_len,
                        start_idx,
                        end_idx,
                    } => {
                        reader.seek(SeekFrom::Start(offset))?;
                        let mut raw = vec![0u8; 8 + payload_len as usize];
                        reader.read_exact(&mut raw)?;
                        raw_plans.push(RawPlan::Batch {
                            offset,
                            payload_len,
                            start_idx,
                            end_idx,
                            raw,
                        });
                    }
                }
            }

            let workers = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4)
                .clamp(1, 8)
                .min(raw_plans.len());
            let step = raw_plans.len().div_ceil(workers);
            let mut decoded_parts: Vec<Option<Result<Vec<StoredRecord>, Error>>> =
                (0..raw_plans.len()).map(|_| None).collect();

            std::thread::scope(|scope| {
                let mut out_chunks = decoded_parts.chunks_mut(step);
                for raw_chunk in raw_plans.chunks(step) {
                    let out_slice = out_chunks.next().unwrap();
                    scope.spawn(move || {
                        for (item, dst) in raw_chunk.iter().zip(out_slice.iter_mut()) {
                            let res = match item {
                                RawPlan::Single { offset, raw } => {
                                    decode_single_raw(*offset, raw).map(|r| vec![r])
                                }
                                RawPlan::Batch {
                                    offset,
                                    payload_len,
                                    start_idx,
                                    end_idx,
                                    raw,
                                } => decode_batch_raw(*offset, *payload_len, raw).and_then(
                                    |mut batch| {
                                        if *end_idx > batch.len() {
                                            return Err(Error::Corrupt(format!(
                                                "batch frame at offset {offset} has {} records, need index {end_idx}",
                                                batch.len()
                                            )));
                                        }
                                        if *start_idx == 0 && *end_idx == batch.len() {
                                            Ok(batch)
                                        } else {
                                            Ok(batch.drain(*start_idx..*end_idx).collect())
                                        }
                                    },
                                ),
                            };
                            *dst = Some(res);
                        }
                    });
                }
            });

            let mut out = Vec::with_capacity(take_count);
            for part in decoded_parts {
                out.append(&mut part.unwrap()?);
            }
            return Ok(out);
        }

        let mut out = Vec::with_capacity(take_count);
        for plan in plans {
            match plan {
                FrameReadPlan::Single { meta } => {
                    out.push(read_single_frame_at(&mut reader, meta)?);
                }
                FrameReadPlan::Batch {
                    offset,
                    payload_len,
                    start_idx,
                    end_idx,
                } => {
                    let mut batch = read_batch_frame_at(&mut reader, offset, payload_len)?;
                    if end_idx > batch.len() {
                        return Err(Error::Corrupt(format!(
                            "batch frame at offset {offset} has {} records, need index {end_idx}",
                            batch.len()
                        )));
                    }
                    if start_idx == 0 && end_idx == batch.len() {
                        out.append(&mut batch);
                    } else {
                        out.extend(batch.drain(start_idx..end_idx));
                    }
                }
            }
        }
        Ok(out)
    }

    /// Read-only integrity check of a store file without opening it for write.
    pub fn verify(path: impl AsRef<Path>) -> Result<Verification, Error> {
        let mut file = OpenOptions::new().read(true).open(path)?;
        file.seek(SeekFrom::Start(DATA_START))?;
        let mut buffered = BufReader::with_capacity(256 * 1024, &mut file);
        let rec = recover::recover_from(&mut buffered)?;
        Ok(Verification {
            data_end: rec.data_end,
            next_seq: rec.next_seq,
            session_count: rec.session_count,
            frame_count: rec.index.total_frames(),
            truncation_offset: rec.truncation_offset,
        })
    }
}

fn decode_single_raw(offset: u64, raw: &[u8]) -> Result<StoredRecord, Error> {
    let stored_crc = u32::from_le_bytes(raw[4..8].try_into().unwrap());
    let payload = &raw[8..];
    // Defense in depth: re-verify CRC on every read.
    if crc32fast::hash(payload) != stored_crc {
        return Err(Error::Corrupt(format!(
            "frame at offset {offset} failed CRC on read"
        )));
    }
    postcard::from_bytes(payload).map_err(|e| Error::Schema(e.to_string()))
}

fn read_single_frame_at<R: Read + Seek>(
    reader: &mut R,
    m: FrameMeta,
) -> Result<StoredRecord, Error> {
    reader.seek(SeekFrom::Start(m.offset))?;
    let mut raw = vec![0u8; 8 + m.payload_len as usize];
    reader.read_exact(&mut raw)?;
    decode_single_raw(m.offset, &raw)
}

fn decode_batch_raw(offset: u64, payload_len: u32, raw: &[u8]) -> Result<Vec<StoredRecord>, Error> {
    let raw_len = u32::from_le_bytes(raw[0..4].try_into().unwrap());
    if (raw_len & FRAME_FLAG_ZSTD_BATCH) == 0 || (raw_len & !FRAME_FLAG_ZSTD_BATCH) != payload_len {
        return Err(Error::Corrupt(format!(
            "batch frame header mismatch at offset {offset}"
        )));
    }
    let stored_crc = u32::from_le_bytes(raw[4..8].try_into().unwrap());
    let payload = &raw[8..];
    if crc32fast::hash(payload) != stored_crc {
        return Err(Error::Corrupt(format!(
            "batch frame at offset {offset} failed CRC on read"
        )));
    }
    decode_batch_payload(payload)
}

fn read_batch_frame_at<R: Read + Seek>(
    reader: &mut R,
    offset: u64,
    payload_len: u32,
) -> Result<Vec<StoredRecord>, Error> {
    reader.seek(SeekFrom::Start(offset))?;
    let mut raw = vec![0u8; 8 + payload_len as usize];
    reader.read_exact(&mut raw)?;
    decode_batch_raw(offset, payload_len, &raw)
}

fn read_record_cached<R: Read + Seek>(
    reader: &mut R,
    m: FrameMeta,
    batch_cache: &mut Option<(u64, Vec<StoredRecord>)>,
) -> Result<StoredRecord, Error> {
    match m.batch_index {
        None => read_single_frame_at(reader, m),
        Some(idx) => {
            let needs_load = match batch_cache {
                Some((cached_offset, _)) => *cached_offset != m.offset,
                None => true,
            };
            if needs_load {
                let batch = read_batch_frame_at(reader, m.offset, m.payload_len)?;
                *batch_cache = Some((m.offset, batch));
            }
            let records = &batch_cache.as_ref().unwrap().1;
            records.get(idx as usize).cloned().ok_or_else(|| {
                Error::Corrupt(format!(
                    "batch index {idx} out of bounds for frame at offset {}",
                    m.offset
                ))
            })
        }
    }
}

pub struct CommittedLogView {
    path: PathBuf,
    frames: Vec<(SessionId, FrameMeta)>,
    pub data_end: u64,
    pub next_seq: u64,
    pub session_count: u64,
}
impl CommittedLogView {
    pub fn scan_frames_from(&self, from: u64, limit: usize) -> Result<Vec<StoredRecord>, Error> {
        Store::read_prefix(&self.path, &self.frames, from, limit)
    }
    pub fn scan_session(
        &self,
        id: SessionId,
        from: u64,
        limit: usize,
    ) -> Result<Vec<StoredRecord>, Error> {
        let mut reader = File::open(&self.path)?;
        let mut cache = None;
        self.frames[self.frames.partition_point(|(_, m)| m.seq < from)..]
            .iter()
            .filter(|(sid, _)| *sid == id)
            .take(limit)
            .map(|(_, m)| read_record_cached(&mut reader, *m, &mut cache))
            .collect()
    }
}
