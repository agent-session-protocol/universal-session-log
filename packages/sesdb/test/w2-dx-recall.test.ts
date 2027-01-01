import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALL_HARNESS_PROVIDERS,
  CLI_REGISTRY,
  DaemonEngine,
  EngineUnavailableError,
  EXIT_CODE,
  KIND_CANONICAL_EVENT,
  KIND_EVIDENCE,
  MemoryEngine,
  SesdbRpcError,
  allRegisteredCommandPaths,
  createSesdb,
  fetchDetection,
  importSessionTrace,
  runImportCommand,
  runInitCommand,
  type C1DaemonTransport,
} from "../src/index.js";
import { executeCli } from "../src/cli.js";

function runCliCaptured(argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  return executeCli(argv, {
    stdout: s => out.push(s),
    stderr: s => err.push(s),
  }).then(code => ({ code, stdout: out.join("\n"), stderr: err.join("\n") }));
}

async function readReqBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function withMockDaemonHome(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
  fn: (ctx: { home: string; baseUrl: string; token: string }) => Promise<void>,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "sesdb-w2-daemon-"));
  const token = "a".repeat(64);
  const server = createServer(async (req, res) => {
    const body = await readReqBody(req);
    handler(req, res, body);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  const descPath = join(home, "run", "daemon.json");
  writeFileSync(
    descPath,
    JSON.stringify({
      apiVersion: "sesdb.local/v1",
      baseUrl,
      token,
      pid: process.pid,
      startedAtMs: Date.now(),
    }),
    { mode: 0o600 },
  );
  if (process.platform !== "win32") chmodSync(descPath, 0o600);

  // --home points at daemon storage. Older daemons also trigger a provider
  // scan of os.homedir(), which must stay inside the fixture.
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    await fn({ home, baseUrl, token });
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}

function makeStoredCanonicalRecord(
  sessionId: string,
  eventId: string,
  text: string,
  tsMs: number,
  evidenceSeq = 0,
  provider = "codex",
  project = "/repo/app",
): { sessionId: string; kind: number; tsMs: number; body: number[] } {
  const body = {
    version: 1,
    provider,
    nativeSessionId: sessionId,
    sourcePath: "/fixture/session.jsonl",
    sourceGeneration: 1,
    eventId,
    nativeIdentity: eventId,
    entityRevision: 1,
    event: {
      schemaVersion: "1.0",
      eventId,
      sessionId,
      type: "message.completed",
      timestamp: new Date(tsMs).toISOString(),
      timestampMs: tsMs,
      provider,
      project,
      payload: { message: { role: "assistant", content: [{ type: "text", text }] } },
    },
    evidence: {
      sessionId,
      eventId,
      sourcePath: "/fixture/session.jsonl",
      sourceDigest: "b".repeat(64),
      byteStart: 0,
      byteEnd: 64,
      parserVersion: "fixture@1",
    },
    evidenceSeqs: [evidenceSeq],
  };
  return {
    sessionId,
    kind: KIND_CANONICAL_EVENT,
    tsMs,
    body: [...new TextEncoder().encode(JSON.stringify(body))],
  };
}

test("DX-09: --help and -h work at top-level and every command/subcommand with exit 0 and zero daemon startup", async () => {
  const prevDaemon = process.env.SESDB_DAEMON;
  const prevHome = process.env.SESDB_HOME;
  const isolatedHome = mkdtempSync(join(tmpdir(), "sesdb-dx09-"));
  process.env.SESDB_DAEMON = "/definitely/missing/sesdbd";
  process.env.SESDB_HOME = isolatedHome;
  try {
    const top = await runCliCaptured(["--help"]);
    assert.equal(top.code, EXIT_CODE.OK);
    assert.equal(top.stderr, "");
    assert.ok(top.stdout.includes("recall"));
    assert.ok(top.stdout.includes("overview"));

    const version = await runCliCaptured(["--version"]);
    assert.equal(version.code, EXIT_CODE.OK);
    assert.equal(JSON.parse(version.stdout).recallApiVersion, "sesdb.recall/v1");

    const paths = allRegisteredCommandPaths();
    assert.ok(paths.length >= CLI_REGISTRY.length);
    for (const cmdPath of paths) {
      for (const flag of ["--help", "-h"]) {
        const res = await runCliCaptured([...cmdPath, flag]);
        assert.equal(res.code, EXIT_CODE.OK, `expected exit 0 for ${cmdPath.join(" ")} ${flag}, stderr=${res.stderr}`);
        assert.equal(res.stderr, "", `expected empty stderr for ${cmdPath.join(" ")} ${flag}`);
        assert.ok(res.stdout.includes("Usage:"), `expected Usage: for ${cmdPath.join(" ")} ${flag}`);
      }
    }
  } finally {
    if (prevDaemon === undefined) delete process.env.SESDB_DAEMON;
    else process.env.SESDB_DAEMON = prevDaemon;
    if (prevHome === undefined) delete process.env.SESDB_HOME;
    else process.env.SESDB_HOME = prevHome;
    rmSync(isolatedHome, { recursive: true, force: true });
  }
});

test("DX-10: pre-daemon validation rejects bad flags/values/positionals/enums/SessionQL with exit 2 and structured JSON stderr", async () => {
  const prevDaemon = process.env.SESDB_DAEMON;
  const isolatedHome = mkdtempSync(join(tmpdir(), "sesdb-dx10-"));
  process.env.SESDB_DAEMON = "/definitely/missing/sesdbd";
  try {
    const cases: Array<{ argv: string[]; match: RegExp }> = [
      { argv: ["--home", isolatedHome, "search", "auth", "--nonce", "tok1"], match: /unknown option.*--nonce/i },
      { argv: ["--home", isolatedHome, "search", "auth", "--limit", "5", "--limit", "10"], match: /duplicate option.*--limit/i },
      { argv: ["--home", isolatedHome, "search", "auth", "--limit"], match: /requires a value/i },
      { argv: ["--home", isolatedHome, "init", "extra-pos"], match: /unexpected extra argument/i },
      { argv: ["--home", isolatedHome, "--output", "yaml", "init"], match: /invalid --output/i },
      { argv: ["--home", isolatedHome, "search", "auth", "--freshness", "instant"], match: /invalid --freshness/i },
      { argv: ["--home", isolatedHome, "search", "auth", "--provider", "not-a-harness"], match: /unknown provider/i },
      { argv: ["--home", isolatedHome, "trace", "convert", "a.json", "--to", "xml"], match: /invalid --to/i },
      { argv: ["--home", isolatedHome, "query", "from tools | where tool.isError = true"], match: /unknown tools field/i },
      { argv: ["--home", isolatedHome, "query", "from lineage | sort by timestampMs asc"], match: /unknown lineage field/i },
    ];

    for (const tc of cases) {
      const res = await runCliCaptured(tc.argv);
      assert.equal(res.code, EXIT_CODE.USAGE, `expected exit 2 for ${tc.argv.join(" ")}, got ${res.code} stderr=${res.stderr}`);
      assert.equal(res.stdout, "", `expected empty stdout for invalid args ${tc.argv.join(" ")}`);
      const errJson = JSON.parse(res.stderr) as { ok: boolean; error: { code: string; message: string; nextActions: unknown[] } };
      assert.equal(errJson.ok, false);
      assert.match(errJson.error.message, tc.match);
      assert.ok(Array.isArray(errJson.error.nextActions));
    }

    // Missing input file returns exit 4 (NOT_FOUND) before starting daemon
    const missing = await runCliCaptured(["--home", isolatedHome, "import", join(isolatedHome, "missing.usf.json")]);
    assert.equal(missing.code, EXIT_CODE.NOT_FOUND);
    assert.equal(JSON.parse(missing.stderr).error.code, "not_found");
  } finally {
    if (prevDaemon === undefined) delete process.env.SESDB_DAEMON;
    else process.env.SESDB_DAEMON = prevDaemon;
    rmSync(isolatedHome, { recursive: true, force: true });
  }
});

test("DX-02: EngineUnavailableError points to SESDB_DAEMON and exits with code 3", async () => {
  const err = new EngineUnavailableError("/missing/sesdbd");
  assert.match(err.message, /SESDB_DAEMON/);
  assert.match(err.message, /sesdb daemon status/);
  assert.ok(!err.message.includes("cargo build"), "daemon error must not instruct npm users to cargo build");
  assert.ok(!err.message.includes("SESDB_ENGINE"), "daemon error must not point to SESDB_ENGINE");

  const prevDaemon = process.env.SESDB_DAEMON;
  const isolatedHome = mkdtempSync(join(tmpdir(), "sesdb-dx02-"));
  process.env.SESDB_DAEMON = "/definitely/missing/sesdbd";
  try {
    const res = await runCliCaptured(["--home", isolatedHome, "capabilities"]);
    assert.equal(res.code, EXIT_CODE.UNAVAILABLE);
    assert.equal(res.stdout, "");
    const payload = JSON.parse(res.stderr) as { ok: boolean; error: { code: string; message: string; nextActions: Array<{ command: string }> } };
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "engine_unavailable");
    assert.match(payload.error.message, /SESDB_DAEMON/);
    assert.ok(payload.error.nextActions.some(a => a.command === "sesdb daemon status"));
  } finally {
    if (prevDaemon === undefined) delete process.env.SESDB_DAEMON;
    else process.env.SESDB_DAEMON = prevDaemon;
    rmSync(isolatedHome, { recursive: true, force: true });
  }
});

test("DX-11: daemon status returns exit 0 for stopped, running, and stale_descriptor states", async () => {
  // 1. Stopped (no descriptor)
  const stoppedHome = mkdtempSync(join(tmpdir(), "sesdb-dx11-stopped-"));
  try {
    const res = await runCliCaptured(["--home", stoppedHome, "daemon", "status"]);
    assert.equal(res.code, EXIT_CODE.OK);
    const body = JSON.parse(res.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.state, "stopped");
    assert.equal(body.running, false);
  } finally {
    rmSync(stoppedHome, { recursive: true, force: true });
  }

  // 2. Stale descriptor (unreachable port)
  const staleHome = mkdtempSync(join(tmpdir(), "sesdb-dx11-stale-"));
  try {
    mkdirSync(join(staleHome, "run"), { recursive: true, mode: 0o700 });
    const descPath = join(staleHome, "run", "daemon.json");
    writeFileSync(
      descPath,
      JSON.stringify({
        apiVersion: "sesdb.local/v1",
        baseUrl: "http://127.0.0.1:1",
        token: "b".repeat(64),
        pid: 999999,
        startedAtMs: 1,
      }),
      { mode: 0o600 },
    );
    if (process.platform !== "win32") chmodSync(descPath, 0o600);
    const res = await runCliCaptured(["--home", staleHome, "daemon", "status"]);
    assert.equal(res.code, EXIT_CODE.OK);
    const body = JSON.parse(res.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.state, "stale_descriptor");
    assert.equal(body.running, false);
    assert.equal(body.staleDescriptor, true);
  } finally {
    rmSync(staleHome, { recursive: true, force: true });
  }

  // 3. Running (healthy mock daemon)
  await withMockDaemonHome((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true, status: "healthy" }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async ({ home }) => {
    const res = await runCliCaptured(["--home", home, "daemon", "status"]);
    assert.equal(res.code, EXIT_CODE.OK);
    const body = JSON.parse(res.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.state, "running");
    assert.equal(body.running, true);
    assert.equal(body.descriptor.token, "[redacted]");
  });
});

test("DX-08: provider detect falls back strictly on 404/unsupported_capability and fails closed on 500/403", async () => {
  const home = mkdtempSync(join(tmpdir(), "sesdb-dx08-"));
  try {
    const transport404: C1DaemonTransport = {
      async local() {
        throw new SesdbRpcError({ code: "not_found", message: "route missing", retryable: false, status: 404 });
      },
    };
    const fallback = await fetchDetection(transport404, home);
    assert.equal(fallback.detectionTransport, "local-fallback");
    assert.equal(fallback.contentRead, false);
    assert.equal(fallback.totalHarnesses, ALL_HARNESS_PROVIDERS.length);

    const transportUnsupported: C1DaemonTransport = {
      async local() {
        throw new SesdbRpcError({ code: "unsupported_capability", message: "old daemon", retryable: false, status: 501 });
      },
    };
    const fallback2 = await fetchDetection(transportUnsupported, home);
    assert.equal(fallback2.detectionTransport, "local-fallback");

    const transport500: C1DaemonTransport = {
      async local() {
        throw new SesdbRpcError({ code: "internal_error", message: "daemon crash", retryable: true, status: 500 });
      },
    };
    await assert.rejects(fetchDetection(transport500, home), /daemon crash/);

    const transport403: C1DaemonTransport = {
      async local() {
        throw new SesdbRpcError({ code: "permission_denied", message: "forbidden", retryable: false, status: 403 });
      },
    };
    await assert.rejects(fetchDetection(transport403, home), /forbidden/);

    // Also verify end-to-end CLI exit code 5 on 403!
    await withMockDaemonHome((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") { res.end(JSON.stringify({ ok: true })); return; }
      if (req.url?.startsWith("/v1/providers/detect")) {
        res.statusCode = 403;
        res.end(JSON.stringify({ code: "permission_denied", message: "scope missing", retryable: false }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    }, async ({ home: dHome }) => {
      const res = await runCliCaptured(["--home", dHome, "provider", "detect"]);
      assert.equal(res.code, EXIT_CODE.PERMISSION);
      assert.equal(JSON.parse(res.stderr).error.code, "permission_denied");
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("DX-03, DX-04, DX-05, DX-06: bare init read-only, dry-run, one-shot init --detected, and no_providers_enabled emptyReason", async () => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  await withMockDaemonHome((req, res, body) => {
    calls.push({ method: req.method ?? "GET", url: req.url ?? "", body: body ? JSON.parse(body) : undefined });
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") { res.end(JSON.stringify({ ok: true })); return; }
    if (req.url?.startsWith("/v1/providers/all") || req.url === "/providers") {
      res.end(JSON.stringify({ providers: ALL_HARNESS_PROVIDERS.map(p => ({ provider: p, enabled: false })), totalHarnesses: 18 }));
      return;
    }
    if (req.url?.startsWith("/search")) {
      res.end(JSON.stringify({ items: [], generation: "1", builtThroughSeq: 0 }));
      return;
    }
    if (req.url === "/v1/recall") {
      res.statusCode = 404;
      res.end(JSON.stringify({ code: "not_found", message: "older daemon", retryable: false }));
      return;
    }
    if (req.url === "/memory") {
      res.end(JSON.stringify([]));
      return;
    }
    if (req.url === "/v1/providers/enable-batch") {
      res.end(JSON.stringify({ ok: true, mode: "detected", enabled: ["claude"], skipped: [], totalEnabled: 1, totalHarnesses: 18 }));
      return;
    }
    if (req.url === "/index/reconcile") {
      res.end(JSON.stringify({ ok: true, sources: 1, events: 4 }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async ({ home }) => {
    // DX-03: search & recall report no_providers_enabled + nextActions
    const searchRes = await runCliCaptured(["--home", home, "search", "登录鉴权"]);
    assert.equal(searchRes.code, EXIT_CODE.OK);
    const searchBody = JSON.parse(searchRes.stdout);
    assert.equal(searchBody.emptyReason, "no_providers_enabled");
    assert.ok(searchBody.nextActions.some((a: { command: string }) => a.command === "sesdb init"));
    assert.ok(searchBody.nextActions.some((a: { command: string }) => a.command === "sesdb init --detected"));
    // Default search limit must be 20 (NOT 1000!)
    assert.ok(calls.some(c => c.url.includes("/search?") && c.url.includes("limit=20")));

    const recallRes = await runCliCaptured(["--home", home, "recall", "登录鉴权"]);
    assert.equal(recallRes.code, EXIT_CODE.OK);
    const recallBody = JSON.parse(recallRes.stdout);
    assert.equal(recallBody.apiVersion, "sesdb.recall/v1");
    assert.equal(recallBody.emptyReason, "no_providers_enabled");
    assert.ok(recallBody.nextActions.some((a: { command: string }) => a.command === "sesdb init --detected"));

    // DX-04 & DX-05: bare init & --dry-run do not call enable-batch
    calls.length = 0;
    const bare = await runCliCaptured(["--home", home, "init"]);
    assert.equal(bare.code, EXIT_CODE.OK);
    const bareJson = JSON.parse(bare.stdout);
    assert.equal(bareJson.optInRequired, true);
    assert.equal(bareJson.detection.contentRead, false);
    assert.equal(calls.some(c => c.url === "/v1/providers/enable-batch"), false);

    const dry = await runCliCaptured(["--home", home, "init", "--detected", "--dry-run"]);
    assert.equal(dry.code, EXIT_CODE.OK);
    assert.equal(JSON.parse(dry.stdout).dryRun, true);
    assert.equal(calls.some(c => c.url === "/v1/providers/enable-batch"), false);

    // DX-06: init --detected sends reconcile: true AND falls back to /index/reconcile when not returned inline
    const enabled = await runCliCaptured(["--home", home, "init", "--detected"]);
    assert.equal(enabled.code, EXIT_CODE.OK, enabled.stderr);
    const enabledJson = JSON.parse(enabled.stdout);
    assert.deepEqual(enabledJson.enabled, ["claude"]);
    assert.ok(enabledJson.reconciled);
    const enableCall = calls.find(c => c.url === "/v1/providers/enable-batch");
    assert.equal((enableCall?.body as { reconcile?: boolean })?.reconcile, true);
    assert.ok(calls.some(c => c.url === "/index/reconcile"));
  });
});

test("CJK-7, CJK-8, DX-16: sesdb recall enforces approved-only memory, --exclude-session, compact budget & compact JSON default", async () => {
  const engine = new MemoryEngine();
  const s1 = "1".repeat(64);
  const sCurrent = "9".repeat(64);
  await engine.request("appendBatch", {
    records: [
      makeStoredCanonicalRecord(s1, "ev-1", "修复 auth token 刷新并验证 rotation ".repeat(15), 1000, 10),
      makeStoredCanonicalRecord(s1, "ev-2", "ＳＱＬｉｔｅ 死锁排查 auth token", 2000, 11),
      makeStoredCanonicalRecord(sCurrent, "ev-self", "sesdb recall 修复 auth token 刷新", 3000, 12),
    ],
  });

  const db = createSesdb(engine);
  const res = await db.recall("修复 auth token 刷新", {
    excludeSessionId: sCurrent,
    maxHitsPerSession: 1,
    maxSnippetChars: 120,
    memories: [
      { id: "m1", revision: 2, state: "approved", content: "项目约定：修复 auth token 刷新时必须校验 rotation", scope: { project: "/repo/app" }, evidenceSeqs: [10] },
      { id: "m2", revision: 1, state: "candidate", content: "候选记忆：修复 auth token 刷新 UNIQUE_CANDIDATE", scope: { project: "/repo/app" }, evidenceSeqs: [10] },
      { id: "m3", revision: 3, state: "revoked", content: "撤销记忆：修复 auth token 刷新 UNIQUE_REVOKED", scope: { project: "/repo/app" }, evidenceSeqs: [10] },
    ],
  });

  assert.equal(res.ok, true);
  assert.equal(res.apiVersion, "sesdb.recall/v1");
  assert.equal(typeof res.asOf.generation, "string");
  assert.equal(res.sessions.length, 1);
  assert.equal(res.sessions[0]!.sessionId, s1);
  assert.equal(res.sessions[0]!.hits.length, 1);
  assert.ok(res.sessions[0]!.hits[0]!.snippet.length <= 122);
  assert.ok(res.sessions[0]!.hits[0]!.spans.length >= 1);
  assert.deepEqual(res.sessions[0]!.hits[0]!.evidenceSeqs, [10]);
  // Candidate & revoked memories MUST NOT appear
  assert.equal(res.memories.length, 1);
  assert.equal(res.memories[0]!.id, "m1");
  assert.equal(res.memories[0]!.state, "approved");

  // NFKC + case-fold check
  const nfkc = await db.recall("sqlite 死锁", { excludeSessionId: sCurrent });
  assert.equal(nfkc.sessions.length, 1);
  assert.equal(nfkc.sessions[0]!.hits[0]!.eventId, "ev-2");

  // Compact JSON default vs --pretty on CLI
  await withMockDaemonHome((req, resMock) => {
    resMock.setHeader("content-type", "application/json");
    if (req.url === "/health") { resMock.end(JSON.stringify({ ok: true })); return; }
    if (req.url === "/v1/recall") {
      resMock.end(JSON.stringify({
        ok: true,
        apiVersion: "sesdb.recall/v1",
        asOf: { generation: 7, builtThroughSeq: 120, committedSeq: 120 },
        partial: false,
        sessions: [{ sessionId: s1, hits: [{ eventId: "ev-1", seq: 91, snippet: "修复 auth", spans: [], evidenceSeqs: [90] }] }],
        memories: [
          { id: "m1", revision: 1, state: "approved", content: "approved note", evidenceSeqs: [90] },
          { id: "m2", revision: 1, state: "candidate", content: "must be filtered", evidenceSeqs: [90] },
        ],
        diagnostics: { matchMode: "mixed", terms: [{ text: "修复", mode: "boundedSubstring" }] },
        nextActions: [],
      }));
      return;
    }
    resMock.statusCode = 404;
    resMock.end("{}");
  }, async ({ home }) => {
    const compact = await runCliCaptured(["--home", home, "recall", "修复 auth"]);
    assert.equal(compact.code, EXIT_CODE.OK);
    assert.equal(compact.stdout.includes("\n  "), false, "default json output must be compact");
    const parsed = JSON.parse(compact.stdout);
    assert.equal(parsed.asOf.generation, "7", "generation must serialize as decimal string");
    assert.equal(parsed.memories.length, 1, "only approved memories allowed even if server returns extra");

    const pretty = await runCliCaptured(["--home", home, "--pretty", "recall", "修复 auth"]);
    assert.equal(pretty.code, EXIT_CODE.OK);
    assert.equal(pretty.stdout.includes("\n  "), true, "--pretty must format JSON");
  });
});

test("Unified import posts 0xF0+0xF1 (never kind: 1) and supports /v1/import/events + trace import deprecated alias", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sesdb-w2-import-"));
  try {
    const atifPath = join(dir, "sample.atif.json");
    writeFileSync(
      atifPath,
      JSON.stringify({
        schema_version: "ATIF-v1.8",
        session_id: "w2-import-atif",
        agent: { name: "claude", version: "1.0.0" },
        steps: [
          { step_id: 1, timestamp: "2026-09-04T08:00:00.000Z", source: "user", message: "排查 SQLite 死锁问题" },
          { step_id: 2, timestamp: "2026-09-04T08:00:01.000Z", source: "agent", message: "已定位 WAL checkpoint 阻塞" },
        ],
      }),
      "utf8",
    );

    // 1. Fallback path on MemoryEngine: MUST emit KIND_EVIDENCE (0xF0) + KIND_CANONICAL_EVENT (0xF1), NEVER kind: 1!
    const engine = new MemoryEngine();
    const res = await importSessionTrace({ inputPath: atifPath, engine });
    assert.equal(res.ok, true);
    assert.equal(res.transport, "rpc-0xf0-0xf1");
    assert.ok(engine.records.length >= 3);
    assert.equal(engine.records[0]!.kind, KIND_EVIDENCE);
    assert.equal(engine.records.filter(r => r.kind === KIND_EVIDENCE).length, 1);
    assert.ok(engine.records.filter(r => r.kind === KIND_CANONICAL_EVENT).length >= 2);
    assert.equal(engine.records.some(r => r.kind === 1), false, "MUST NEVER write kind: 1");

    // Verify immediately searchable via createSesdb(engine)
    const db = createSesdb(engine);
    const hits = await db.search("SQLite 死锁");
    assert.ok(hits.length >= 1);

    // 2. Primary path via daemon POST /v1/import/events + deprecated `sesdb trace import` alias stderr notice
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    await withMockDaemonHome((req, resMock, body) => {
      resMock.setHeader("content-type", "application/json");
      if (req.url === "/health") { resMock.end(JSON.stringify({ ok: true })); return; }
      if (req.url === "/v1/import/events") {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        posted.push({ url: req.url, body: parsed });
        resMock.end(JSON.stringify({
          ok: true,
          importedEvents: Array.isArray(parsed.events) ? parsed.events.length : 0,
          skippedDuplicates: 0,
          sessionIds: [parsed.sessionId],
          asOfSeq: 12,
        }));
        return;
      }
      resMock.statusCode = 404;
      resMock.end("{}");
    }, async ({ home }) => {
      const imp = await runCliCaptured(["--home", home, "import", atifPath]);
      assert.equal(imp.code, EXIT_CODE.OK);
      assert.equal(imp.stderr, "");
      assert.equal(JSON.parse(imp.stdout).transport, "import-events");
      assert.equal(posted.length, 1);
      assert.equal(posted[0]!.body.format, "atif");
      assert.ok(Array.isArray(posted[0]!.body.events));

      const legacy = await runCliCaptured(["--home", home, "trace", "import", atifPath]);
      assert.equal(legacy.code, EXIT_CODE.OK);
      assert.match(legacy.stderr, /deprecated/i, "trace import must emit deprecation warning to stderr");
      assert.equal(JSON.parse(legacy.stdout).ok, true, "stdout must remain pure JSON");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DX-12 & DX-13: sesdb sql routes to /v1/sql/sandbox with exit 5 on write denial, and batch --file reads JSON", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sesdb-w2-sql-batch-"));
  try {
    await withMockDaemonHome((req, resMock, body) => {
      resMock.setHeader("content-type", "application/json");
      if (req.url === "/health") { resMock.end(JSON.stringify({ ok: true })); return; }
      if (req.url === "/v1/sql/sandbox") {
        const parsed = JSON.parse(body) as { sql: string };
        if (/DELETE|PRAGMA|ATTACH/i.test(parsed.sql)) {
          resMock.statusCode = 403;
          resMock.end(JSON.stringify({
            code: "sql_authorizer_denied",
            message: "Write statements are forbidden in read-only SQL sandbox",
            layer: "c_authorizer",
            schemaHint: { tables: { sessions: ["session_id", "provider"] }, notes: ["SELECT only"], examples: [] },
            retryable: false,
          }));
          return;
        }
        resMock.end(JSON.stringify({ columns: ["n"], rows: [[7]], rowCount: 1, truncated: false, returnedBytes: 4, elapsedMs: 0.4, asOfSeq: 10, generation: "1" }));
        return;
      }
      if (req.url === "/v1/batch") {
        resMock.end(JSON.stringify({
          results: {
            q1: { ok: true, data: { rowCount: 1 }, elapsedMs: 0.2 },
            q2: { ok: false, error: { code: "sql_syntax_error", message: "bad sql" }, elapsedMs: 0.1 },
          },
          queryCount: 2,
          totalElapsedMs: 0.3,
          asOfSeq: 10,
          generation: "1",
        }));
        return;
      }
      resMock.statusCode = 404;
      resMock.end("{}");
    }, async ({ home }) => {
      const okSql = await runCliCaptured(["--home", home, "sql", "SELECT count(*) AS n FROM sessions", "--limit", "10"]);
      assert.equal(okSql.code, EXIT_CODE.OK);
      assert.deepEqual(JSON.parse(okSql.stdout).rows, [[7]]);

      const badSql = await runCliCaptured(["--home", home, "sql", "DELETE FROM events"]);
      assert.equal(badSql.code, EXIT_CODE.PERMISSION);
      const badJson = JSON.parse(badSql.stderr);
      assert.equal(badJson.ok, false);
      assert.equal(badJson.error.code, "sql_authorizer_denied");
      assert.ok(badJson.error.details.schemaHint);

      const batchFile = join(dir, "batch.json");
      writeFileSync(batchFile, JSON.stringify([
        { id: "q1", kind: "sql", sql: "SELECT count(*) FROM sessions" },
        { id: "q2", kind: "sql", sql: "SELECT * FROM nope" },
      ]));
      const batchRes = await runCliCaptured(["--home", home, "batch", "--file", batchFile]);
      assert.equal(batchRes.code, EXIT_CODE.OK);
      const batchJson = JSON.parse(batchRes.stdout);
      assert.equal(batchJson.results.q1.ok, true);
      assert.equal(batchJson.results.q2.ok, false);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
