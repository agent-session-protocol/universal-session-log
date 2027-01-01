# SESDB v0.4 alpha

SesDB is a local, evidence-backed session database. The USL append log is the
only durable authority; the bundled SQLite FTS5 database and Console are
rebuildable projections.

## Quick start

```bash
sesdb daemon start
sesdb provider discover
sesdb provider enable claude       # or: codex/pi/kimi/deepseek
sesdb index reconcile
sesdb search "literal phrase"
sesdb sessions
sesdb console                      # returns a one-use browser URL
```

All five providers are disabled by default. Discovery reads only path
metadata. Enabling permits SesDB to read configured roots and persist exact
source bytes as evidence. Disabling stops collection without deleting facts.

Default files are `~/.sesdb/sesdb.usl`, `sesdb.sqlite`, `config.json`, and
`run/daemon.json`. The daemon binds only `127.0.0.1` on an ephemeral port and
uses a 256-bit bearer. The Console receives an HttpOnly, SameSite=Strict,
read-only cookie; management routes continue to require the bearer.

## SDK

```ts
import { connectSesdb } from "@agent-session-protocol/sesdb";

const db = await connectSesdb();
const page = await db.searchPage("tool failure", { provider: "codex", fromMs: Date.now() - 86_400_000 });
await db.reconcile("codex");
await db.rebuildIndex();
```

`createSesdb(engine)` and the authenticated NDJSON `sesdb-engine` remain
compatible. Set `SESDB_TRANSPORT=stdio` for that development transport.

This alpha covers five-provider incremental indexing, bounded CJK-aware FTS5,
filtered sessions/timeline/evidence APIs, rebuild, the localhost-only SESDB
Skill, and evidence-linked memory that remains invisible until explicitly
approved. It also exposes the versioned SessionQL Query IR and authenticated
structured query/explain routes with bounded, signed cursors. The daemon
executes `where`, text `search`, `project`, `sort`, `limit`, `group`, and
`summarize`; the TypeScript in-memory reference executor mirrors these stages
for `events` in differential tests.

An owner-only SQLite endpoint is available for alpha inspection with parser,
authorizer, time, row-count, and response-size bounds; it does not yet use the
roadmap's DuckDB snapshot engine. Analytics, semantic/vector search, subscriptions, Desktop,
and automatic Skill discovery remain unavailable. The frozen five-provider I0
gate is passed; this does not claim complete product parity with Obelisk.
