---
sources:
  - crates/usl-core/src/format.rs 5cbcdd14c13f Header encode_frame FORMAT_VERSION BATCH_MAGIC BATCH_VERSION ColumnarBatchV2
  - crates/usl-core/src/recover.rs a61eed938140 recover_from Recovered
  - crates/usl-core/src/store.rs e8e54553f81b Store append_batch append_group scan_frames_from flush verify
  - crates/usl-core/src/identity.rs c9e8baee2266 session_id source_sha256 SessionId
  - crates/usl-core/src/record.rs 7615544f8252 Record StoredRecord
  - crates/usl-core/src/index.rs d152a038f141 Index FrameMeta batch_index
  - crates/usl-core/src/error.rs dbab3d8b7001 Error
covers:
  - crates/usl-core/
---

# usl-core：存储引擎

## 职责

一个 schema 无关、append-only、崩溃可恢复的单文件 record 数据库。它只存不透明记录（`seq + session_id + kind + ts + body`），不解读内容——canonical 语义是上层转换层的事。核心命题：**正确性只来自 append log + CRC，不依赖 header/WAL/checkpoint**。

## 对外接口

- `Store::create / Store::open` — 建库/开库（开库时扫帧重建索引、截断撕裂尾），见 `store.rs` 的 `Store`。
- `Store::append(&Record) -> seq` — 追加并分配单调 seq；`Store::flush` — 满 fsync（handoff 导出路径）。
- `Store::scan(session, from_seq) / get(session, seq)` — 按 session 读取。
- `Store::verify(path)` — 只读完整性报告（截断位置）。
- `identity::session_id(harness, native_id, source_sha256)` — 内容寻址的定宽 key（`SessionId = [u8;32]`），见 `identity.rs`。

## 数据怎么流

单条记录保持原有长度、CRC 和载荷布局。批量写入遇到多条记录或至少 4 KiB 的单条正文时，将数据按约 2 MiB 或 4096 条切分。长度字段最高位标记批帧。`USLB` v2 的 24 字节批头记录版本、编码、首序号、数量和未压缩长度。正文按列去重会话标识，再用 Zstd 压缩。CRC 覆盖整个物理载荷。

读取兼容旧单帧和 v1 批帧。每条逻辑记录保留独立序号，索引记录物理偏移和批内位置。恢复时从 64 字节文件头之后重放，撕裂的物理帧整帧丢弃。批量追加与同步落盘分开，分组提交可共享一次同步。

## 改动指南

- 改字节布局先看 `format.rs`（`Header`、`encode_frame`、`MAX_FRAME_PAYLOAD`）。动了 header 字段要同步改 `Header::encode/decode`，否则 `store.rs` 的 `flush` 会写出不匹配的 header。
- 改恢复语义看 `recover.rs` 的 `recover_from`——三条截断判定（`len==0`、`len > MAX_FRAME_PAYLOAD`、CRC 不符）是崩溃一致性的命门，动了要跑 `tests/crash.rs`（逐字节切点枚举）和 `tests/determinism.rs`。
- 改 id 语义看 `identity.rs`：`session_id` 用长度前缀哈希身份元组，不是裸 id——这是防跨 harness 同 slug 撞 key 的关键。
- 坑：`read_frame_at` 里每次读都重验 CRC（防读取路径静默损坏）；`encode_frame` 对超长 payload 返回 `Err` 而不是 panic（数据库不能因单条大记录崩）。
- `cargo test -p usl-core` 应覆盖批帧回读、截断、损坏和边界。另跑 SESDB 的 10k 冷建与重建测试，核对逻辑记录计数。
