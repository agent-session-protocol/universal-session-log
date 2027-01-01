# USL — Universal Session Log

> **USL is the storage-first reference implementation of the [Agent Session Protocol (ASP)](https://github.com/agent-session-protocol/asp).** ACP handles the live present (editor↔agent interaction); ASP handles the durable past and cross-runtime migration; **USL is the storage engine behind ASP.**
>
> [English](README.md) · [中文](README.zh-CN.md)

USL answers one question: **how to collect agent-runtime session logs into a unified, recoverable, inter-convertible, and queryable storage layer** — making resume / fork / handoff (cross-harness continuation), unified history rendering, and bounded local analysis possible.

## SesDB Console

Browse sessions and native events, compare runtime usage, and inspect storage and integrity from one management console. The hosted interactive demo uses safe sample data and requires no setup.

[Open the interactive demo](https://agent-session-protocol.github.io/universal-session-log/console?lang=en)

[![SesDB Console overview](site/public/screenshots/admin/overview-en.png)](https://agent-session-protocol.github.io/universal-session-log/console?lang=en)

## Three core properties

1. **Recovery.** USL appends CRC-protected records, including Zstd-compressed `USLB` v2 batches. SQLite indexes and usage projections can be rebuilt from the log.
2. **Evidence.** The converter records source digests and byte ranges. Compatible targets carry Claude `thinking.signature` and Codex `encrypted_content`. Writeback reports format losses, including flattened inactive branches for Claude and Codex.
3. **Handoff.** Rust and TypeScript produce native artifacts and resume commands for 18 built-in harnesses, including Kimi Code and DeepSeek Harness. Both directions of the cross-engine readback test cover 18/18 targets.

## Working with local history

The live workbench connects to `sesdbd` for timelines, usage, subagents and workflows. Its offline Viewer opens exported traces without a daemon. The Tauri 2 desktop build has been tested locally on macOS arm64 with an ad hoc signature. It is not notarized.

Preview detected sources with `sesdb init`. Run `sesdb init --detected` to opt in to copying local session data into the index. Writeback defaults to the SESDB export directory. Installing into a client directory requires an explicit opt-in.

## Repository layout

```
crates/
├── usl-core/       # Rust storage engine: append-only, crash-recoverable, schema-agnostic
├── usl-capture/    # Rust capture layer: file-boundary live ingest + framing + conversion
├── usl-query/      # Rust SessionQL contract: typed IR, parser, validation, printer
├── sesdb-engine/   # Compatible stdio engine + single-writer sesdbd/FTS5/provider service
├── sesdb-desktop/ # Tauri 2 · macOS arm64
└── usl-fuse/       # Rust FUSE mount layer (paused: no usable FUSE on macOS 26)
packages/
├── usl-convert/    # TS cross-harness conversion layer (ASP reference)
└── sesdb/          # Alpha daemon/stdio SDK, CLI, and dual-mode workbench
docs/
├── research/       # research background (ASP/ACP/FUSE analyses)
└── architecture/   # architecture wiki (verifiable source provenance)
```

## Quick start

Run these commands at the repository root with Node.js 24 and stable Rust. Linux workspace tests require FUSE development headers.

```bash
cargo test --workspace
cargo build --release -p sesdb-engine --bin sesdbd
(cd packages/usl-convert && npm ci && npm run browser-engine:check && npm run check && npm run build)
(cd packages/sesdb && npm ci && npm run check && npm run build)
npm run lint:architecture
npm run lint:baseline
npm run lint:release
```

## Protocol spec

This repository contains only the implementation; the protocol layer (canonical schema, event semantics, fidelity matrix, opaque-passthrough conventions) lives in the [ASP spec](https://github.com/agent-session-protocol/asp).

## Status

**v0.4.0-alpha.0** supports structured SessionQL and text search in the daemon, plus bounded read-only SQLite inspection. The CLI computes semantic similarity locally from hashed features. Hybrid search combines lexical and semantic rankings with reciprocal rank fusion (RRF). Physical projections include `subagents`, `workflows`, `workflow_agents` and `session_usage`.

Live account recovery has not been tested with all 18 vendors. Kimi Code and Pi recalled a marker from a synthetic conversation in live model tests. Antigravity CLI 1.6.5 did not discover a session from the exported files alone. The frozen five-provider I0 gate passed. Obelisk Product Parity remains **in-progress** on its separate baseline. See the [clean-room comparison](docs/research/2026-09-obelisk-vs-sesdb.md) and [roadmap](docs/research/2026-09-sesdb-product-query-roadmap.md).

## Star History

![Star History Chart](docs/star-history.svg)
