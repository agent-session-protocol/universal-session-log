//! On-disk byte layout: the header (superblock) and framed records.
//!
//! ```text
//! [0..64)   Header (redundant hint; correctness never depends on it)
//!   [0..6)   magic "USLDB\0"
//!   [6..8)   format_version u16 LE
//!   [8..12)  page_size u32 LE
//!   [12..16) flags u32 LE
//!   [16..24) data_end u64 LE
//!   [24..32) next_seq u64 LE
//!   [32..40) session_count u64 LE
//!   [40..48) reserved (zero)
//!   [48..52) header_crc u32 LE (covers [0..48))
//!   [52..64) reserved (zero)
//! [64..data_end)  framed records:
//!   [len u32 LE][crc32 u32 LE][payload(len bytes)]
//! ```

use crate::error::Error;
use crate::record::{Record, StoredRecord};

pub const MAGIC: &[u8; 6] = b"USLDB\0";
pub const FORMAT_VERSION: u16 = 0;
pub const DATA_START: u64 = 64;
pub const HEADER_SIZE: usize = 64;
pub const DEFAULT_PAGE_SIZE: u32 = 4096;
/// Upper bound on a single frame payload. Guards against a torn length field
/// causing an absurd allocation during recovery.
pub const MAX_FRAME_PAYLOAD: u32 = 64 * 1024 * 1024; // 64 MiB

/// High bit in the 32-bit frame length prefix indicating a Zstd-compressed
/// batch container frame. Safe because `MAX_FRAME_PAYLOAD` is 64 MiB (`0x0400_0000`),
/// so bit 31 is always 0 for legacy single-record frames.
pub const FRAME_FLAG_ZSTD_BATCH: u32 = 0x8000_0000;
pub const BATCH_MAGIC: &[u8; 4] = b"USLB";
pub const BATCH_VERSION_V1: u8 = 1;
pub const BATCH_VERSION: u8 = 2;
pub const BATCH_CODEC_ZSTD: u8 = 1;
pub const BATCH_HEADER_SIZE: usize = 24;
/// Default Zstd compression level for batch frames.
pub const BATCH_ZSTD_LEVEL: i32 = 3;
/// Upper bound on uncompressed payload inside a single batch container frame.
pub const MAX_BATCH_UNCOMPRESSED: u32 = 128 * 1024 * 1024; // 128 MiB

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Header {
    pub page_size: u32,
    pub flags: u32,
    pub data_end: u64,
    pub next_seq: u64,
    pub session_count: u64,
}

impl Header {
    pub fn encode(&self) -> [u8; HEADER_SIZE] {
        let mut b = [0u8; HEADER_SIZE];
        b[0..6].copy_from_slice(MAGIC);
        b[6..8].copy_from_slice(&FORMAT_VERSION.to_le_bytes());
        b[8..12].copy_from_slice(&self.page_size.to_le_bytes());
        b[12..16].copy_from_slice(&self.flags.to_le_bytes());
        b[16..24].copy_from_slice(&self.data_end.to_le_bytes());
        b[24..32].copy_from_slice(&self.next_seq.to_le_bytes());
        b[32..40].copy_from_slice(&self.session_count.to_le_bytes());
        // [40..48] reserved zero
        let crc = crc32fast::hash(&b[0..48]);
        b[48..52].copy_from_slice(&crc.to_le_bytes());
        // [52..64] reserved zero
        b
    }

    /// Decode and verify a 64-byte header. Fails on bad magic, wrong version,
    /// or CRC mismatch — any of which the caller treats as "header is just a
    /// hint, rebuild from the data region".
    pub fn decode(bytes: &[u8]) -> Result<Header, Error> {
        if bytes.len() < HEADER_SIZE {
            return Err(Error::Corrupt("header too short".into()));
        }
        let b = &bytes[..HEADER_SIZE];
        if &b[0..6] != MAGIC {
            return Err(Error::Corrupt("bad magic".into()));
        }
        let version = u16::from_le_bytes([b[6], b[7]]);
        if version != FORMAT_VERSION {
            return Err(Error::UnsupportedVersion(version));
        }
        let stored_crc = u32::from_le_bytes([b[48], b[49], b[50], b[51]]);
        if crc32fast::hash(&b[0..48]) != stored_crc {
            return Err(Error::Corrupt("header crc mismatch".into()));
        }
        Ok(Header {
            page_size: u32::from_le_bytes([b[8], b[9], b[10], b[11]]),
            flags: u32::from_le_bytes([b[12], b[13], b[14], b[15]]),
            data_end: u64::from_le_bytes(b[16..24].try_into().unwrap()),
            next_seq: u64::from_le_bytes(b[24..32].try_into().unwrap()),
            session_count: u64::from_le_bytes(b[32..40].try_into().unwrap()),
        })
    }
}

/// Encode a payload into a framed record: `[len u32 LE][crc32 u32 LE][payload]`.
/// CRC32 covers the payload only. Returns an error (never panics) if the
/// payload exceeds [`MAX_FRAME_PAYLOAD`].
pub fn encode_frame(payload: &[u8]) -> Result<Vec<u8>, Error> {
    if payload.len() > MAX_FRAME_PAYLOAD as usize {
        return Err(Error::Corrupt(format!(
            "frame payload {} bytes exceeds MAX_FRAME_PAYLOAD ({MAX_FRAME_PAYLOAD})",
            payload.len()
        )));
    }
    let len = payload.len() as u32;
    let crc = crc32fast::hash(payload);
    let mut out = Vec::with_capacity(8 + payload.len());
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(&crc.to_le_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

/// Columnar batch container (v2): deduplicates 32-byte `SessionId`s and isolates
/// binary hashes from payload bytes so Zstd achieves much higher compression
/// ratios and faster decompression on JSON/text session logs.
#[derive(serde::Serialize, serde::Deserialize)]
struct ColumnarBatchV2 {
    sessions: Vec<crate::identity::SessionId>,
    first_seq: u64,
    /// Empty when `records[i].seq == first_seq + i` (the common contiguous case).
    seq_deltas: Vec<u64>,
    session_indices: Vec<u32>,
    kinds: Vec<u8>,
    ts_ms: Vec<u64>,
    body_lens: Vec<u32>,
    bodies: Vec<u8>,
}

/// Encode a non-empty slice of `StoredRecord`s into a single CRC32-protected
/// Zstd-compressed batch container frame:
///
/// ```text
/// [raw_len u32 LE = payload_len | FRAME_FLAG_ZSTD_BATCH]
/// [crc32   u32 LE = crc32(payload)]
/// [payload]:
///   [0..4)   magic "USLB"
///   [4]      batch_version u8 = 2 (v1 legacy Vec<StoredRecord> also decoded)
///   [5]      codec u8 = 1 (zstd)
///   [6..8)   reserved u16 LE = 0
///   [8..16)  first_seq u64 LE
///   [16..20) record_count u32 LE
///   [20..24) uncompressed_len u32 LE
///   [24..)   zstd_compressed(postcard(ColumnarBatchV2))
/// ```
///
/// Returns `(encoded_frame_bytes, physical_payload_len)`.
pub fn encode_batch_frame(records: &[StoredRecord]) -> Result<(Vec<u8>, u32), Error> {
    if records.is_empty() {
        return Err(Error::Schema("cannot encode empty batch frame".into()));
    }
    let record_count = u32::try_from(records.len())
        .map_err(|_| Error::Schema("batch record count exceeds u32".into()))?;
    let first_seq = records[0].seq;

    let mut session_map: std::collections::HashMap<crate::identity::SessionId, u32> =
        std::collections::HashMap::new();
    let mut sessions = Vec::new();
    let mut contiguous = true;
    let mut total_body_bytes = 0usize;
    for (i, rec) in records.iter().enumerate() {
        if rec.seq != first_seq.wrapping_add(i as u64) {
            contiguous = false;
        }
        total_body_bytes = total_body_bytes.saturating_add(rec.body.len());
    }

    let mut seq_deltas = if contiguous {
        Vec::new()
    } else {
        Vec::with_capacity(records.len())
    };
    let mut session_indices = Vec::with_capacity(records.len());
    let mut kinds = Vec::with_capacity(records.len());
    let mut ts_ms = Vec::with_capacity(records.len());
    let mut body_lens = Vec::with_capacity(records.len());
    let mut bodies = Vec::with_capacity(total_body_bytes);

    let mut prev_seq = first_seq;
    for rec in records {
        if !contiguous {
            seq_deltas.push(rec.seq.wrapping_sub(prev_seq));
            prev_seq = rec.seq;
        }
        let sidx = match session_map.get(&rec.session_id) {
            Some(&idx) => idx,
            None => {
                let idx = sessions.len() as u32;
                sessions.push(rec.session_id);
                session_map.insert(rec.session_id, idx);
                idx
            }
        };
        session_indices.push(sidx);
        kinds.push(rec.kind);
        ts_ms.push(rec.ts_ms);
        let blen = u32::try_from(rec.body.len())
            .map_err(|_| Error::Corrupt("record body exceeds u32".into()))?;
        body_lens.push(blen);
        bodies.extend_from_slice(&rec.body);
    }

    let columnar = ColumnarBatchV2 {
        sessions,
        first_seq,
        seq_deltas,
        session_indices,
        kinds,
        ts_ms,
        body_lens,
        bodies,
    };
    let uncompressed =
        postcard::to_allocvec(&columnar).map_err(|e| Error::Schema(e.to_string()))?;
    if uncompressed.len() > MAX_BATCH_UNCOMPRESSED as usize {
        return Err(Error::Corrupt(format!(
            "uncompressed batch {} bytes exceeds MAX_BATCH_UNCOMPRESSED ({MAX_BATCH_UNCOMPRESSED})",
            uncompressed.len()
        )));
    }
    let uncompressed_len = uncompressed.len() as u32;
    let compressed = zstd::bulk::compress(&uncompressed, BATCH_ZSTD_LEVEL)
        .map_err(|e| Error::Schema(format!("zstd compress batch failed: {e}")))?;

    let payload_len = BATCH_HEADER_SIZE
        .checked_add(compressed.len())
        .ok_or_else(|| Error::Corrupt("batch frame length overflow".into()))?;
    if payload_len > MAX_FRAME_PAYLOAD as usize {
        return Err(Error::Corrupt(format!(
            "compressed batch payload {payload_len} bytes exceeds MAX_FRAME_PAYLOAD ({MAX_FRAME_PAYLOAD})"
        )));
    }

    let mut out = Vec::with_capacity(8 + payload_len);
    let raw_len = (payload_len as u32) | FRAME_FLAG_ZSTD_BATCH;
    out.extend_from_slice(&raw_len.to_le_bytes());
    // Reserve CRC slot at [4..8)
    out.extend_from_slice(&0u32.to_le_bytes());
    // Payload starts at byte 8
    out.extend_from_slice(BATCH_MAGIC);
    out.push(BATCH_VERSION);
    out.push(BATCH_CODEC_ZSTD);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&first_seq.to_le_bytes());
    out.extend_from_slice(&record_count.to_le_bytes());
    out.extend_from_slice(&uncompressed_len.to_le_bytes());
    out.extend_from_slice(&compressed);

    let crc = crc32fast::hash(&out[8..]);
    out[4..8].copy_from_slice(&crc.to_le_bytes());
    Ok((out, payload_len as u32))
}

/// Zero-clone variant of [`encode_batch_frame`] for contiguous `Record` slices
/// starting at `first_seq` (used by `Store::append_batch`).
pub fn encode_batch_frame_from_records(
    first_seq: u64,
    records: &[Record],
) -> Result<(Vec<u8>, u32), Error> {
    if records.is_empty() {
        return Err(Error::Schema("cannot encode empty batch frame".into()));
    }
    let record_count = u32::try_from(records.len())
        .map_err(|_| Error::Schema("batch record count exceeds u32".into()))?;

    let mut session_map: std::collections::HashMap<crate::identity::SessionId, u32> =
        std::collections::HashMap::with_capacity(records.len() / 2);
    let mut sessions = Vec::with_capacity(records.len() / 2);
    let total_body_bytes: usize = records.iter().map(|r| r.body.len()).sum();

    let mut session_indices = Vec::with_capacity(records.len());
    let mut kinds = Vec::with_capacity(records.len());
    let mut ts_ms = Vec::with_capacity(records.len());
    let mut body_lens = Vec::with_capacity(records.len());
    let mut bodies = Vec::with_capacity(total_body_bytes);

    for rec in records {
        let sidx = match session_map.get(&rec.session_id) {
            Some(&idx) => idx,
            None => {
                let idx = sessions.len() as u32;
                sessions.push(rec.session_id);
                session_map.insert(rec.session_id, idx);
                idx
            }
        };
        session_indices.push(sidx);
        kinds.push(rec.kind);
        ts_ms.push(rec.ts_ms);
        let blen = u32::try_from(rec.body.len())
            .map_err(|_| Error::Corrupt("record body exceeds u32".into()))?;
        body_lens.push(blen);
        bodies.extend_from_slice(&rec.body);
    }

    let columnar = ColumnarBatchV2 {
        sessions,
        first_seq,
        seq_deltas: Vec::new(),
        session_indices,
        kinds,
        ts_ms,
        body_lens,
        bodies,
    };
    let uncompressed =
        postcard::to_allocvec(&columnar).map_err(|e| Error::Schema(e.to_string()))?;
    if uncompressed.len() > MAX_BATCH_UNCOMPRESSED as usize {
        return Err(Error::Corrupt(format!(
            "uncompressed batch {} bytes exceeds MAX_BATCH_UNCOMPRESSED ({MAX_BATCH_UNCOMPRESSED})",
            uncompressed.len()
        )));
    }
    let uncompressed_len = uncompressed.len() as u32;
    let compressed = zstd::bulk::compress(&uncompressed, BATCH_ZSTD_LEVEL)
        .map_err(|e| Error::Schema(format!("zstd compress batch failed: {e}")))?;

    let payload_len = BATCH_HEADER_SIZE
        .checked_add(compressed.len())
        .ok_or_else(|| Error::Corrupt("batch frame length overflow".into()))?;
    if payload_len > MAX_FRAME_PAYLOAD as usize {
        return Err(Error::Corrupt(format!(
            "compressed batch payload {payload_len} bytes exceeds MAX_FRAME_PAYLOAD ({MAX_FRAME_PAYLOAD})"
        )));
    }

    let mut out = Vec::with_capacity(8 + payload_len);
    let raw_len = (payload_len as u32) | FRAME_FLAG_ZSTD_BATCH;
    out.extend_from_slice(&raw_len.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(BATCH_MAGIC);
    out.push(BATCH_VERSION);
    out.push(BATCH_CODEC_ZSTD);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&first_seq.to_le_bytes());
    out.extend_from_slice(&record_count.to_le_bytes());
    out.extend_from_slice(&uncompressed_len.to_le_bytes());
    out.extend_from_slice(&compressed);

    let crc = crc32fast::hash(&out[8..]);
    out[4..8].copy_from_slice(&crc.to_le_bytes());
    Ok((out, payload_len as u32))
}

/// Decode a CRC-verified batch frame payload back into its `Vec<StoredRecord>`.
pub fn decode_batch_payload(payload: &[u8]) -> Result<Vec<StoredRecord>, Error> {
    if payload.len() < BATCH_HEADER_SIZE {
        return Err(Error::Schema("batch payload shorter than header".into()));
    }
    if &payload[0..4] != BATCH_MAGIC {
        return Err(Error::Schema("invalid batch frame magic".into()));
    }
    let version = payload[4];
    if version != BATCH_VERSION_V1 && version != BATCH_VERSION {
        return Err(Error::Schema(format!(
            "unsupported batch frame version {version}"
        )));
    }
    let codec = payload[5];
    if codec != BATCH_CODEC_ZSTD {
        return Err(Error::Schema(format!("unsupported batch codec {codec}")));
    }
    let first_seq = u64::from_le_bytes(payload[8..16].try_into().unwrap());
    let record_count = u32::from_le_bytes(payload[16..20].try_into().unwrap());
    let uncompressed_len = u32::from_le_bytes(payload[20..24].try_into().unwrap());
    if record_count == 0 {
        return Err(Error::Schema("batch frame has zero record_count".into()));
    }
    if uncompressed_len > MAX_BATCH_UNCOMPRESSED {
        return Err(Error::Schema(format!(
            "batch uncompressed length {uncompressed_len} exceeds MAX_BATCH_UNCOMPRESSED ({MAX_BATCH_UNCOMPRESSED})"
        )));
    }

    let decompressed =
        zstd::bulk::decompress(&payload[BATCH_HEADER_SIZE..], uncompressed_len as usize)
            .map_err(|e| Error::Schema(format!("zstd decompress batch failed: {e}")))?;
    if decompressed.len() != uncompressed_len as usize {
        return Err(Error::Schema(format!(
            "batch decompressed length {} != declared {uncompressed_len}",
            decompressed.len()
        )));
    }

    if version == BATCH_VERSION_V1 {
        let records: Vec<StoredRecord> = postcard::from_bytes(&decompressed)
            .map_err(|e| Error::Schema(format!("batch v1 postcard decode failed: {e}")))?;
        if records.len() != record_count as usize {
            return Err(Error::Schema(format!(
                "batch record count {} != declared {record_count}",
                records.len()
            )));
        }
        if records[0].seq != first_seq {
            return Err(Error::Schema(format!(
                "batch first_seq {} != declared {first_seq}",
                records[0].seq
            )));
        }
        return Ok(records);
    }

    let col: ColumnarBatchV2 = postcard::from_bytes(&decompressed)
        .map_err(|e| Error::Schema(format!("batch v2 postcard decode failed: {e}")))?;
    let n = record_count as usize;
    if col.session_indices.len() != n
        || col.kinds.len() != n
        || col.ts_ms.len() != n
        || col.body_lens.len() != n
        || (!col.seq_deltas.is_empty() && col.seq_deltas.len() != n)
    {
        return Err(Error::Schema("batch v2 column length mismatch".into()));
    }
    if col.first_seq != first_seq {
        return Err(Error::Schema(format!(
            "batch v2 first_seq {} != declared {first_seq}",
            col.first_seq
        )));
    }

    let mut records = Vec::with_capacity(n);
    let mut body_pos = 0usize;
    let mut seq = first_seq;
    for i in 0..n {
        if col.seq_deltas.is_empty() {
            seq = first_seq.wrapping_add(i as u64);
        } else {
            seq = seq.wrapping_add(col.seq_deltas[i]);
        }
        let sidx = col.session_indices[i] as usize;
        let session_id = *col
            .sessions
            .get(sidx)
            .ok_or_else(|| Error::Schema(format!("batch v2 invalid session index {sidx}")))?;
        let blen = col.body_lens[i] as usize;
        let end = body_pos
            .checked_add(blen)
            .ok_or_else(|| Error::Schema("batch v2 body length overflow".into()))?;
        if end > col.bodies.len() {
            return Err(Error::Schema("batch v2 body slice out of bounds".into()));
        }
        records.push(StoredRecord {
            seq,
            session_id,
            kind: col.kinds[i],
            ts_ms: col.ts_ms[i],
            body: col.bodies[body_pos..end].to_vec(),
        });
        body_pos = end;
    }
    Ok(records)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::SessionId;

    #[test]
    fn header_roundtrip() {
        let h = Header { page_size: 4096, flags: 0, data_end: 64, next_seq: 7, session_count: 2 };
        let bytes = h.encode();
        assert_eq!(bytes.len(), HEADER_SIZE);
        assert_eq!(Header::decode(&bytes).unwrap(), h);
    }

    #[test]
    fn header_rejects_corruption() {
        let h = Header { page_size: 4096, flags: 0, data_end: 64, next_seq: 0, session_count: 0 };
        let mut bytes = h.encode();
        bytes[10] ^= 0xff; // flip a page_size byte (inside the CRC-covered region)
        assert!(Header::decode(&bytes).is_err());
    }

    #[test]
    fn frame_roundtrip_and_crc_detection() {
        let payload = b"hello usl";
        let frame = encode_frame(payload).unwrap();
        assert_eq!(frame.len(), 8 + payload.len());
        let len = u32::from_le_bytes(frame[0..4].try_into().unwrap());
        assert_eq!(len as usize, payload.len());
        let crc = u32::from_le_bytes(frame[4..8].try_into().unwrap());
        assert_eq!(crc, crc32fast::hash(payload));
    }

    #[test]
    fn batch_frame_roundtrip_and_flag_check() {
        let records = vec![
            StoredRecord {
                seq: 10,
                session_id: SessionId([0x11; 32]),
                kind: 0xF0,
                ts_ms: 1000,
                body: b"native evidence bytes with signature".to_vec(),
            },
            StoredRecord {
                seq: 11,
                session_id: SessionId([0x22; 32]),
                kind: 0xF1,
                ts_ms: 1001,
                body: b"canonical event payload".to_vec(),
            },
        ];
        let (frame, payload_len) = encode_batch_frame(&records).unwrap();
        assert_eq!(frame.len(), 8 + payload_len as usize);
        let raw_len = u32::from_le_bytes(frame[0..4].try_into().unwrap());
        assert_ne!(raw_len & FRAME_FLAG_ZSTD_BATCH, 0);
        assert_eq!(raw_len & !FRAME_FLAG_ZSTD_BATCH, payload_len);
        let crc = u32::from_le_bytes(frame[4..8].try_into().unwrap());
        assert_eq!(crc, crc32fast::hash(&frame[8..]));
        let decoded = decode_batch_payload(&frame[8..]).unwrap();
        assert_eq!(decoded, records);
    }
}
