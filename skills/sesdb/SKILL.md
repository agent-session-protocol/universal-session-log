---
name: sesdb
description: Retrieve, analyze, resume, and exchange local coding-agent sessions across 18 harnesses through the unified SESDB CLI using bounded recall, deterministic offline hybrid search, SessionQL graph/pattern operators, read-only SQL, evidence spans, human TUI, trace interop, and durable memory.
---

# SESDB — Local Evidence-Backed Session Database

## Safety boundaries

Use the `sesdb` CLI only. Never open `sesdb.sqlite`, `.usl` log files, host
SQLite WAL databases (`dimcode.sqlite`, `opencode.db`, `state.db`, `sessions.db`,
`data.sqlite3`, `db.sqlite`), provider transcripts, or daemon credentials directly.

- **Strict opt-in by default**: All 18 harness providers ship disabled until the
  user explicitly opts in. Never run `sesdb init --detected`, `sesdb init --all`,
  `sesdb init --providers`, `sesdb provider enable`, `sesdb import`,
  `sesdb index reconcile`/`rebuild`, `sesdb daemon start`/`stop`, or
  `sesdb service install`/`uninstall` unless the user explicitly asks.
- **Metadata-only discovery**: Bare `sesdb init` and `sesdb provider detect`
  perform metadata-only, bounded-depth filesystem probes (`contentRead: false`,
  reporting `elapsedMs`) without writing config or enabling ingestion.
- **Bounded & honest results**: Report `asOf`, `partial`, `emptyReason`, `sync`,
  and `diagnostics` faithfully. Never treat a `partial: true`,
  `indexTruncated: true`, or timed-out sync result as complete.
- **Approved memory only**: Only `approved` active memories enter `sesdb recall`
  and `sesdb memory list`. Never cite `candidate` or `revoked` entries as facts,
  and always obtain explicit user confirmation before `memory propose`, `edit`,
  `import-markdown`, `approve`, or `revoke`.
- **Evidence hygiene**: Summarize the relevant span from `sesdb evidence <seq>`
  rather than dumping raw private transcripts or secrets.
- **Human vs agent output**: Default and explicit `--output json` output remains
  compact JSON. Use `--output pretty` (or `--human` / `-H`) only for a human
  terminal. Respect `NO_COLOR`, `--color never`, and `--no-pager` in automation.

## Core Recipes

### 1. Check status & inspect local harnesses (read-only)

```sh
sesdb overview
sesdb init
sesdb provider detect
sesdb provider list --output pretty
```

If `overview`, `search`, or `recall` returns `emptyReason: "no_providers_enabled"`,
surface its `nextActions` and ask the user before opting in.

### 2. Opt in and index detected harnesses (user-initiated only)

Preview first with `--dry-run`, then enable and build the index in one command:

```sh
sesdb init --detected --dry-run
sesdb init --detected
```

For custom roots or standalone files (18 native harnesses or ASP / USF / ATIF / STS):

```sh
sesdb import /path/to/session.usf.json --dry-run
```

### 3. One-call historical recall (preferred for agents)

Use `sesdb recall` as the default retrieval entrypoint. Pass `--exclude-session`
(or set `SESDB_CURRENT_SESSION_ID`) so the active turn never pollutes historical
evidence:

```sh
sesdb recall "auth token refresh" \
  --project /path/to/repo \
  --exclude-session "$SESDB_CURRENT_SESSION_ID" \
  --limit 8 --output json
```

`recall` returns bounded context (`8 sessions × 3 hits × 240 chars`), matched
UTF-16 snippet spans, `evidenceSeqs`, and scope-matched approved memories in one
call. Queries default to NFKC-normalized AND terms (any order); pass `--exact`
for a contiguous phrase, or `--freshness wait --timeout-ms 5000` right after
importing.

Local `hybrid` and `semantic` modes are deterministic and offline: CJK 2/3-grams,
English stems/subwords, engineering concepts, 256-dimensional signed feature
hashing, BM25, and Reciprocal Rank Fusion. They make zero model/API/network
requests and report `rankingMode` plus `semanticBackend: local_feature_hash_v1`:

```sh
sesdb recall "数据库死锁 retry" --mode hybrid --limit 5
sesdb search "database deadlock" --mode semantic --limit 10
sesdb search "SQLite 死锁" --exact --limit 20
```

For an explicitly requested pre-query remote delta pull, `--sync` (or
`SESDB_AUTO_SYNC=1`) uses a fail-open 1500 ms total budget and appends `sync`
diagnostics. A timeout or offline peer never blocks the local query:

```sh
sesdb recall "deployment failure" --sync
sesdb overview --sync --output pretty
```

### 4. Human terminal review & interactive selection

```sh
sesdb sessions --output pretty --color auto
sesdb timeline "<session-id>" --limit 50 --human
sesdb search "鉴权 token" --output pretty --no-pager
sesdb pick
sesdb search "SQLite 死锁" --interactive
```

The zero-dependency picker supports `↑`/`↓`, `Ctrl+N`/`Ctrl+P`, `PgUp`/`PgDn`,
`/` filtering, `Enter` timeline, `r` resume command, `y` session ID copy/output,
and `Esc`/`q` exit. It requires a real TTY; agents should keep using JSON.

### 5. Drill down into immutable evidence & resume natively

```sh
sesdb timeline "<session-id>" --limit 50
sesdb context "<session-id>" --output pretty
sesdb evidence 42
sesdb resume --targets
sesdb resume "<session-id>" --to codex --dry-run
sesdb resume "<session-id>" --to claude
sesdb resume --from-file trace.usf.json --to claude --out session.jsonl
```

Pass `--history` to `timeline` or `search` only when the user explicitly asks
for superseded, retracted, reverted, or inactive branch history. Use `resume --targets`
to list the available harnesses. Preview with `--dry-run` before writing. Online
resume uses `/v1/harnesses/writeback`. File conversion runs offline. Only write
on explicit request, and confirm the destination before using `--install` or
`--overwrite`. Use `--no-inactive` to exclude inactive branches.

### 6. Parameterized SessionQL graph, pattern & local retrieval operators

Always bind user-supplied values via `--param name=<json>` in SessionQL:

```sh
sesdb query 'from tools | where provider = $p and tool.status = "error" | group by tool.name | summarize count(*) as failures, avg(tool.durationMs) as avgMs | sort by failures desc | limit 20' --param p='"codex"'
sesdb query 'from lineage | where sessionId = $sid | sort by edge.globalSeq asc | limit 50' --param sid='"<session-id>"'
sesdb query 'from sessions | traverse subagents depth 1..5'
sesdb query 'from sessions | traverse lineage depth 1..3'
sesdb query 'from sessions | traverse workflows'
sesdb query 'from events | match (edit where tool.name = "edit") -> (failure where tool.status = "error") within 3'
sesdb query 'from events | hybrid "数据库 死锁" top 10'
sesdb query 'from events | semantic "database deadlock" top 10'
```

`traverse` prefers daemon SQL graph views (`subagents`, `workflows`,
`workflow_agents`) and gracefully rebuilds lineage from immutable events on older
daemons. Arrow `match` finds ordered event patterns within an event-count or
duration bound. The explicit `hybrid` / `semantic` stages execute locally with
honest diagnostics.

### 7. Read-only SQL & 4-format trace interop

```sh
sesdb sql 'SELECT provider, COUNT(*) AS sessions, SUM(event_count) AS events FROM sessions WHERE active = 1 GROUP BY provider ORDER BY events DESC' --limit 20
sesdb sql 'SELECT session_id, provider FROM sessions LIMIT 5' --sync --output pretty
sesdb trace export "<session-id>" --format usf --profile published --out ./session.usf.json
sesdb trace convert ./session.usf.json --to atif --out ./session.atif.json
sesdb trace verify ./session.atif.json
sesdb trace view ./session.usf.json --out ./viewer.html --title "Offline Trace Review"
```

### 8. OS service & desktop (user-initiated only)

Always preview the generated unit and its exact service directory first:

```sh
sesdb service print-config --dry-run
sesdb service install --dry-run --service-dir /tmp/sesdb-service-preview
sesdb service status
sesdb service install
sesdb desktop --web-fallback
```

macOS uses `~/Library/LaunchAgents/dev.agent-session-protocol.sesdbd.plist`;
Linux uses `~/.config/systemd/user/sesdbd.service`. Logs use owner-only `0700`
permissions. Tests and previews should pass `--service-dir` to avoid touching
real user service directories. Platform packages are selected in this order:
`SESDB_DAEMON`, `@agent-session-protocol/sesdbd-<platform>-<arch>`, bundled
`bin/sesdbd`, `~/.sesdb/bin/sesdbd`, then `PATH`.

## Bilingual Durable Memory (中英双语记忆规范)

- List authoritative memories with `sesdb memory list`, or export approved
  memories to Markdown with `sesdb memory export-markdown --lang bilingual`.
- `memory edit` serializes `id`, `revision`, `state`, `scope`, `evidenceSeqs`, and
  a Markdown body, opens `$VISUAL` / `$EDITOR`, validates every evidence sequence,
  then proposes a candidate/new revision. `--approve` additionally approves it.
- `memory import-markdown` accepts one file or a directory tree and performs the
  same validation. Never import unreviewed private transcripts or secrets.
- When proposing memories for bilingual teams, pair concise Chinese decisions
  with stable English technical identifiers (e.g. `refresh token rotation`,
  `encrypted_content`) and structured scope JSON.

```sh
sesdb memory list --output pretty
sesdb memory edit mem-example --approve
sesdb memory edit --new --evidence 42,43 --scope '{"project":"/repo"}'
sesdb memory import-markdown ./reviewed-memory.md --approve
sesdb memory export-markdown --lang bilingual --out ./approved-memories.md
```

## Diagnostics & exit codes

- `recall`/`search` local retrieval reports `diagnostics.rankingMode`,
  `semanticBackend`, candidate counts, and `networkRequests: 0` accurately.
- `--sync` reports `attempted`, `peersReached`, `recordsPulled`, `elapsedMs`, and
  `timedOut`; remote failure is fail-open for local reads.
- Unified CLI exit codes: `0` ok (including empty hits, `--help`, and daemon status),
  `1` runtime error, `2` usage/SessionQL/SQL syntax error, `3` daemon unavailable,
  `4` not found, `5` permission/read-only denied, `6` unsupported capability.
- `sesdb --help`, `sesdb <command> --help`, and `sesdb --version` run without a daemon.
  `sesdb capabilities` connects to the local daemon and starts it if needed to list
  the 18 harnesses and query schemas.
