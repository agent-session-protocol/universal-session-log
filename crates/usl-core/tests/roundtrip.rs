//! append → flush → reopen → scan/get roundtrip across multiple sessions.

mod common;

use common::{record, sid, TempDir};
use usl_core::record::Record;
use usl_core::{Store, StoreOpts};

#[test]
fn append_scan_get_roundtrip_multisession() {
    let dir = TempDir::new("roundtrip");
    let mut s = Store::create(dir.db(), StoreOpts::default()).unwrap();

    let a = sid("pi", "sess-a");
    let b = sid("claude", "sess-a"); // same native id, different harness ⇒ distinct key
    s.append(&record("pi", "sess-a", "hello")).unwrap();
    s.append(&Record::new(b, 1, 101, b"world".to_vec()))
        .unwrap();
    s.append(&Record::new(a, 2, 102, b"again".to_vec()))
        .unwrap();
    s.flush().unwrap();
    drop(s);

    let s = Store::open(dir.db(), StoreOpts::default()).unwrap();
    assert_eq!(s.session_count(), 2);
    assert_eq!(s.next_seq(), 3);
    assert_eq!(s.data_end() > 64, true);
    assert_eq!(s.session_ids().len(), 2);

    let all = s.scan_all(1).unwrap();
    assert_eq!(
        all.iter().map(|record| record.seq).collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert_eq!(s.scan_all_limited(1, 1).unwrap()[0].seq, 1);

    let ra = s.scan(&a, 0).unwrap();
    assert_eq!(ra.len(), 2);
    assert_eq!(ra[0].seq, 0);
    assert_eq!(ra[0].body, b"hello");
    assert_eq!(ra[1].seq, 2);
    assert_eq!(ra[1].body, b"again");

    let rb = s.scan(&b, 0).unwrap();
    assert_eq!(rb.len(), 1);
    assert_eq!(rb[0].body, b"world");

    // get by seq ("again" is seq 2; seq 1 belongs to session b)
    assert_eq!(s.get(&a, 2).unwrap().unwrap().body, b"again");
    assert!(s.get(&a, 1).unwrap().is_none());
    assert!(s.get(&a, 99).unwrap().is_none());

    // from_seq filter
    assert_eq!(s.scan(&a, 1).unwrap().len(), 1);
}

#[test]
fn create_fails_if_exists_and_open_missing_fails() {
    let dir = TempDir::new("create");
    let path = dir.db();
    let _ = Store::create(&path, StoreOpts::default()).unwrap();
    assert!(Store::create(&path, StoreOpts::default()).is_err());

    let dir2 = TempDir::new("open-missing");
    assert!(Store::open(dir2.db(), StoreOpts::default()).is_err());
}

#[test]
fn append_batch_assigns_one_contiguous_sequence_range() {
    let dir = TempDir::new("append-batch");
    let mut store = Store::create(dir.db(), StoreOpts::default()).unwrap();
    let records = [
        record("pi", "session", "one"),
        record("pi", "session", "two"),
    ];

    assert_eq!(store.append_batch(&records).unwrap(), vec![0, 1]);
    assert_eq!(store.next_seq(), 2);
    assert_eq!(store.scan_all(0).unwrap().len(), 2);
}

#[test]
fn mixed_legacy_and_zstd_batch_frames_roundtrip_and_scan_frames_from() {
    let dir = TempDir::new("mixed-batch-sync");
    let a = sid("claude", "sess-a");
    let b = sid("codex", "sess-b");

    let mut store = Store::create(dir.db(), StoreOpts::default()).unwrap();
    // 1. Legacy single uncompressed frame (seq 0)
    assert_eq!(
        store
            .append(&Record::new(a, 0xF0, 100, b"raw-legacy-evidence".to_vec()))
            .unwrap(),
        0
    );
    // 2. Zstd compressed batch frame with evidence + opaque resume payload (seq 1..=5)
    let opaque_resume =
        br#"{"type":"reasoning","encrypted_content":"opaque-xyz","signature":"sig-abc"}"#.to_vec();
    let batch = vec![
        Record::new(a, 0xF0, 101, opaque_resume.clone()),
        Record::new(b, 0xF1, 102, b"batch-rec-2".to_vec()),
        Record::new(a, 0xF1, 103, b"batch-rec-3".to_vec()),
        Record::new(b, 0xF0, 104, vec![0x7E; 8192]),
        Record::new(a, 0xF2, 105, b"checkpoint-5".to_vec()),
    ];
    assert_eq!(store.append_batch(&batch).unwrap(), vec![1, 2, 3, 4, 5]);
    // 3. Another legacy frame (seq 6) + single large compressed batch frame (seq 7)
    assert_eq!(
        store
            .append(&Record::new(b, 0xF1, 106, b"legacy-6".to_vec()))
            .unwrap(),
        6
    );
    let large_single = vec![0x42u8; 16_384];
    assert_eq!(
        store
            .append_batch(&[Record::new(a, 0xF0, 107, large_single.clone())])
            .unwrap(),
        vec![7]
    );
    store.flush().unwrap();
    drop(store);

    // Reopen and verify every scan path
    let reopened = Store::open(dir.db(), StoreOpts::default()).unwrap();
    assert_eq!(reopened.next_seq(), 8);
    assert_eq!(reopened.session_count(), 2);

    let all = reopened.scan_all(0).unwrap();
    assert_eq!(all.len(), 8);
    assert_eq!(all[0].body, b"raw-legacy-evidence");
    assert_eq!(all[1].kind, 0xF0);
    assert_eq!(all[1].body, opaque_resume);
    assert_eq!(all[4].body, vec![0x7E; 8192]);
    assert_eq!(all[7].body, large_single);

    // Incremental cursor pagination via scan_frames_from across frame boundaries
    let page1 = reopened.scan_frames_from(0, 3).unwrap();
    assert_eq!(
        page1.iter().map(|r| r.seq).collect::<Vec<_>>(),
        vec![0, 1, 2]
    );
    let page2 = reopened.scan_frames_from(3, 3).unwrap();
    assert_eq!(
        page2.iter().map(|r| r.seq).collect::<Vec<_>>(),
        vec![3, 4, 5]
    );
    let page3 = reopened.scan_frames_from(6, 10).unwrap();
    assert_eq!(page3.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![6, 7]);
    assert!(reopened.scan_frames_from(8, 10).unwrap().is_empty());

    // Per-session scan & point get
    assert_eq!(
        reopened
            .scan(&a, 0)
            .unwrap()
            .iter()
            .map(|r| r.seq)
            .collect::<Vec<_>>(),
        vec![0, 1, 3, 5, 7]
    );
    assert_eq!(reopened.get(&b, 4).unwrap().unwrap().body, vec![0x7E; 8192]);
    assert!(reopened.get(&a, 4).unwrap().is_none());

    let verify = Store::verify(dir.db()).unwrap();
    assert_eq!(verify.frame_count, 8);
    assert_eq!(verify.next_seq, 8);
    assert_eq!(verify.truncation_offset, None);
}

#[test]
fn staged_group_failure_restores_committed_prefix_and_cursor() {
    let dir = TempDir::new("group-rollback");
    let mut store = Store::create(dir.db(), StoreOpts::default()).unwrap();
    let batch = [record("pi", "one", "first"), record("pi", "two", "second")];
    store.append_batch(&batch).unwrap();
    store.flush().unwrap();
    let before = (store.next_seq(), store.data_end(), store.session_count());
    let fail: Result<(), String> = store.append_group(|append| {
        append(&batch).unwrap();
        append(&[record("pi", "extra", "third")]).unwrap();
        Err("projection failed".into())
    });
    assert!(fail.is_err());
    assert_eq!(
        before,
        (store.next_seq(), store.data_end(), store.session_count())
    );
    assert_eq!(store.scan_all(0).unwrap().len(), 2);
    store
        .append_group(|append| append(&batch).map_err(|e| e.to_string()))
        .unwrap();
    drop(store);
    let reopened = Store::open(dir.db(), StoreOpts::default()).unwrap();
    assert_eq!(reopened.scan_all(0).unwrap().len(), 4);
}
