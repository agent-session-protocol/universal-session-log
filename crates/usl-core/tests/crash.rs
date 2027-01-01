//! Crash injection: a torn frame at every byte offset must recover to the
//! last complete frame. This enumerates every write boundary (len field,
//! crc field, payload bytes) rather than asserting by hand.

mod common;

use common::{frame_for, sid, write_raw, TempDir};
use usl_core::format::DATA_START;
use usl_core::{Store, StoreOpts};

#[test]
fn torn_tail_at_every_cut_point_recovers_to_last_complete_frame() {
    let session = sid("pi", "crash");
    let complete = 3;
    let frames: Vec<Vec<u8>> = (0..complete).map(|s| frame_for(s, session)).collect();
    let next_frame = frame_for(complete as u64, session);
    let prefix_len: u64 = frames.iter().map(|f| f.len() as u64).sum();

    // cut in 0..next_frame.len(): the tail is always a *partial* next frame.
    for cut in 0..next_frame.len() {
        let dir = TempDir::new("crash");
        write_raw(&dir.db(), &frames, &next_frame[..cut]);

        let s = Store::open(dir.db(), StoreOpts::default()).unwrap();
        assert_eq!(s.next_seq(), complete as u64, "cut={cut} must recover seq up to {complete}");
        assert_eq!(s.data_end(), DATA_START + prefix_len, "cut={cut} must truncate at last complete frame");
        assert_eq!(s.session_count(), 1, "cut={cut}");
        assert_eq!(s.scan(&session, 0).unwrap().len(), complete as usize, "cut={cut}");
    }
}

#[test]
fn clean_append_of_all_frames_recovers_all() {
    let session = sid("pi", "crash-full");
    let frames: Vec<Vec<u8>> = (0..4).map(|s| frame_for(s, session)).collect();
    let dir = TempDir::new("crash-full");
    write_raw(&dir.db(), &frames, &[]);
    let s = Store::open(dir.db(), StoreOpts::default()).unwrap();
    assert_eq!(s.next_seq(), 4);
    assert_eq!(s.scan(&session, 0).unwrap().len(), 4);
}

#[test]
fn empty_file_recovers_to_empty_store() {
    let dir = TempDir::new("crash-empty");
    write_raw(&dir.db(), &[], &[]);
    let s = Store::open(dir.db(), StoreOpts::default()).unwrap();
    assert_eq!(s.next_seq(), 0);
    assert_eq!(s.session_count(), 0);
    assert_eq!(s.data_end(), DATA_START);
}

#[test]
fn torn_zstd_batch_frame_at_every_cut_point_recovers_previous_frames() {
    use usl_core::format::encode_batch_frame;
    use usl_core::record::StoredRecord;

    let session = sid("pi", "crash-batch");
    let prefix_frames: Vec<Vec<u8>> = (0..2).map(|s| frame_for(s, session)).collect();
    let batch_records: Vec<StoredRecord> = (2..6)
        .map(|seq| StoredRecord {
            seq,
            session_id: session,
            kind: 0xF0,
            ts_ms: 1000 + seq,
            body: format!("batch-payload-{seq}-with-extra-text-for-zstd").into_bytes(),
        })
        .collect();
    let (batch_frame, _) = encode_batch_frame(&batch_records).unwrap();
    let prefix_len: u64 = prefix_frames.iter().map(|f| f.len() as u64).sum();

    for cut in 0..batch_frame.len() {
        let dir = TempDir::new("crash-batch");
        write_raw(&dir.db(), &prefix_frames, &batch_frame[..cut]);

        let s = Store::open(dir.db(), StoreOpts::default()).unwrap();
        assert_eq!(s.next_seq(), 2, "cut={cut}");
        assert_eq!(s.data_end(), DATA_START + prefix_len, "cut={cut}");
        assert_eq!(s.scan(&session, 0).unwrap().len(), 2, "cut={cut}");
    }

    // Complete batch frame recovers all 6 records cleanly.
    let dir_full = TempDir::new("crash-batch-full");
    write_raw(&dir_full.db(), &prefix_frames, &batch_frame);
    let s = Store::open(dir_full.db(), StoreOpts::default()).unwrap();
    assert_eq!(s.next_seq(), 6);
    assert_eq!(s.scan(&session, 0).unwrap().len(), 6);

    // Bit flip inside the Zstd batch frame payload truncates to the prior frame.
    let mut bad_batch = batch_frame.clone();
    let last = bad_batch.len() - 1;
    bad_batch[last] ^= 0x55;
    let dir_corrupt = TempDir::new("crash-batch-corrupt");
    write_raw(&dir_corrupt.db(), &prefix_frames, &bad_batch);
    let v = Store::verify(dir_corrupt.db()).unwrap();
    assert_eq!(v.frame_count, 2);
    assert_eq!(v.next_seq, 2);
    assert_eq!(v.truncation_offset, Some(DATA_START + prefix_len));
}
