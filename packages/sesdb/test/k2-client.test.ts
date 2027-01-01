import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqlSandboxClient, SqlSandboxError } from "../src/sql-client.js";
import { AnalyticsClient } from "../src/analytics-client.js";
import {
  MachineIdentityManager,
  NetworkPolicyError,
  RemoteSyncClient,
  namespaceSessionId,
  validateNetworkHost,
  validateRemoteUrl,
} from "../src/remote-client.js";
import { executeCli } from "../src/cli.js";

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function withMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    handler(req, res, body);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test("SqlSandboxClient executes read-only SQL, propagates schemaHint, and runs /v1/batch", async () => {
  await withMockServer((req, res, body) => {
    const parsed = JSON.parse(body);
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/sql/sandbox") {
      if (parsed.sql.includes("bad_col")) {
        res.statusCode = 400;
        res.end(
          JSON.stringify({
            code: "sql_schema_error",
            message: "no such column: bad_col",
            layer: "c_authorizer",
            schemaHint: {
              tables: { sessions: ["session_id", "provider", "project"] },
              notes: ["Only SELECT/WITH/EXPLAIN QUERY PLAN allowed"],
              examples: ["SELECT * FROM sessions LIMIT 10"],
            },
            retryable: false,
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          columns: ["cnt"],
          rows: [[42]],
          rowCount: 1,
          truncated: false,
          returnedBytes: 4,
          elapsedMs: 0.35,
          asOfSeq: 100,
          generation: "1",
        }),
      );
      return;
    }
    if (req.url === "/v1/batch") {
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          results: {
            q1: { ok: true, data: { rowCount: 1 }, elapsedMs: 0.2 },
            q2: { ok: true, data: { totalSessions: 10 }, elapsedMs: 0.4 },
          },
          queryCount: 2,
          totalElapsedMs: 0.5,
          asOfSeq: 100,
          generation: "1",
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async baseUrl => {
    const client = new SqlSandboxClient({ baseUrl, token: "test-token" });
    const res = await client.query("SELECT count(*) AS cnt FROM sessions");
    assert.equal(res.rowCount, 1);
    assert.deepEqual(res.rows, [[42]]);

    await assert.rejects(
      client.query("SELECT bad_col FROM sessions"),
      (err: unknown) => {
        assert.ok(err instanceof SqlSandboxError);
        assert.equal(err.code, "sql_schema_error");
        assert.ok(err.schemaHint?.tables.sessions.includes("provider"));
        return true;
      },
    );

    const batch = await client.batch([
      { kind: "sql", name: "q1", sql: "SELECT count(*) FROM sessions" },
      { kind: "overview", name: "q2" },
    ]);
    assert.equal(batch.queryCount, 2);
    assert.equal(batch.results.q1.ok, true);
    assert.equal(batch.results.q2.ok, true);
  });
});

test("AnalyticsClient sends self-filter options and handles bilingual memory export", async () => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  await withMockServer((req, res, body) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    seen.push({ url: req.url ?? "", body: parsed });
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/memory/export-markdown") {
      res.end(
        JSON.stringify({
          exportedCount: 1,
          skippedNonApproved: 2,
          lang: "bilingual",
          asOfSeq: 50,
          generation: "3",
          combinedMarkdown: "# SesDB Durable Memory Projection / 持久化记忆投影\n",
          documents: [],
        }),
      );
      return;
    }
    res.end(JSON.stringify({ ok: true, excludedSelfSessions: 1 }));
  }, async baseUrl => {
    const analytics = new AnalyticsClient({ baseUrl, token: "tok" });
    await analytics.overview({
      provider: "claude",
      excludeSelf: true,
      invokingNonce: "NONCE_ABC",
    });
    await analytics.fileHistory({ path: "src/auth.rs", excludeSelf: true });
    await analytics.failures({ toolName: "bash", contextWindow: 2 });
    await analytics.recap({ days: 7 });
    const exported = await analytics.exportMemoriesMarkdown({ lang: "bilingual" });

    assert.equal(seen[0].url, "/v1/analytics/overview");
    assert.equal(seen[0].body.invokingNonce, "NONCE_ABC");
    assert.equal(seen[0].body.excludeSelf, true);
    assert.equal(seen[1].url, "/v1/analytics/file-history");
    assert.equal(seen[2].url, "/v1/analytics/failures");
    assert.equal(seen[3].url, "/v1/analytics/recap");
    assert.equal(exported.exportedCount, 1);
    assert.ok(exported.combinedMarkdown.includes("持久化记忆投影"));
  });
});

test("RemoteSyncClient enforces fail-closed network policy and anti-clone machine_id rotation", async () => {
  // 1. Fail-closed IP checks
  assert.equal(validateNetworkHost("127.0.0.1"), "loopback");
  assert.equal(validateNetworkHost("::1"), "loopback");
  assert.equal(validateNetworkHost("100.64.10.20"), "tailscale");
  assert.equal(validateNetworkHost("fd7a:115c:a1e0::42"), "tailscale");
  assert.equal(validateNetworkHost("10.0.1.5"), "rfc1918");
  assert.equal(validateNetworkHost("172.16.0.10"), "rfc1918");
  assert.equal(validateNetworkHost("192.168.1.99"), "rfc1918");

  for (const bad of [
    "0.0.0.0",
    "::",
    "8.8.8.8",
    "100.63.255.255",
    "100.128.0.1",
    "::ffff:127.0.0.1",
    "::ffff:100.64.0.1",
    "example.com",
  ]) {
    assert.throws(() => validateNetworkHost(bad), NetworkPolicyError, `expected reject for ${bad}`);
  }
  assert.throws(() => validateRemoteUrl("http://0.0.0.0:9090"), NetworkPolicyError);
  assert.throws(() => validateRemoteUrl("http://8.8.8.8:9090"), NetworkPolicyError);
  assert.equal(namespaceSessionId("m-1234", "sess-1"), "m-1234@sess-1");
  assert.equal(namespaceSessionId("m-1234", "m-1234@sess-1"), "m-1234@sess-1");

  // 2. Hardware fingerprint drift auto-rotates machine_id & clears cursors (0600 permissions)
  const tempHome = await mkdtemp(join(tmpdir(), "sesdb-k2-ts-"));
  try {
    const mgr1 = new MachineIdentityManager(tempHome, "mac-a", "hw-fp-original");
    const first = await mgr1.loadOrCreate();
    assert.equal(first.rotated, false);
    first.identity.remoteCursors["http://127.0.0.1:9090"] = 42;
    await mgr1.save(first.identity);

    if (process.platform !== "win32") {
      const meta = await stat(mgr1.filePath);
      assert.equal(meta.mode & 0o777, 0o600);
    }

    const mgr2 = new MachineIdentityManager(tempHome, "mac-clone", "hw-fp-cloned");
    const second = await mgr2.loadOrCreate();
    assert.equal(second.rotated, true);
    assert.notEqual(second.identity.machineId, first.identity.machineId);
    assert.deepEqual(second.identity.remoteCursors, {});

    // 3. Server 409 machine_id_conflict triggers automatic client rotation and retry
    let handshakeAttempts = 0;
    let firstMachineId = "";
    await withMockServer((req, res, body) => {
      const parsed = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/remote/handshake") {
        handshakeAttempts++;
        if (handshakeAttempts === 1) {
          firstMachineId = parsed.machineId;
          res.statusCode = 409;
          res.end(
            JSON.stringify({
              code: "machine_id_conflict",
              message: "machine_id collision",
              retryable: true,
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            ok: true,
            protocolVersion: "sesdb.sync/v1",
            serverMachineId: "m-hub",
            acceptedMachineId: parsed.machineId,
            serverNextSeq: 10,
            lastAckedSourceSeq: 0,
            capabilities: ["zstd", "delta-push", "delta-pull", "federated-query"],
          }),
        );
        return;
      }
      if (req.url === "/v1/remote/push") {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            ok: true,
            deduplicated: false,
            acceptedRecords: parsed.records.length,
            skippedRecords: 0,
            serverNextSeq: 12,
            ackedSourceSeq: 1,
            batchSha256: parsed.batchSha256,
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    }, async baseUrl => {
      const remote = new RemoteSyncClient({
        remoteUrl: baseUrl,
        token: "0123456789abcdef0123456789abcdef",
        home: tempHome,
        label: "mac-clone",
        hardwareFingerprintOverride: "hw-fp-cloned",
      });
      const hs = await remote.handshake();
      assert.equal(handshakeAttempts, 2);
      assert.equal(hs.rotated, true);
      assert.notEqual(hs.identity.machineId, firstMachineId);
      assert.equal(hs.response.acceptedMachineId, hs.identity.machineId);

      const push = await remote.pushPlainBatch([
        { seq: 0, sessionId: "a".repeat(64), kind: 0xf1, tsMs: 1000, bodyBase64: "e30=" },
      ]);
      assert.equal(push.response.acceptedRecords, 1);
      assert.equal(push.identity.remoteCursors[baseUrl], 1);
    });
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("registry CLI dispatches SQL, overview, memory export and remote validation", async t => {
  const home = await mkdtemp(join(tmpdir(), "sesdb-k2-registry-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await withMockServer((req, res, body) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, path: req.url, received: body ? JSON.parse(body) : null }));
  }, async baseUrl => {
    await mkdir(join(home, "run"), { mode: 0o700 });
    await writeFile(join(home, "run", "daemon.json"), JSON.stringify({
      apiVersion: "sesdb.local/v1", baseUrl, token: "a".repeat(64), pid: process.pid, startedAtMs: Date.now(),
    }), { mode: 0o600 });
    const run = async (...args: string[]) => {
      let out = "", err = "";
      const code = await executeCli(["--home", home, ...args], { stdout: s => { out += s; }, stderr: s => { err += s; } });
      assert.equal(code, 0, err);
      return JSON.parse(out);
    };
    const sql = await run("sql", "SELECT count(*) FROM sessions", "--limit", "50", "--param", "p=42");
    assert.equal(sql.path, "/v1/sql/sandbox");
    assert.equal(sql.received.sql, "SELECT count(*) FROM sessions");
    assert.equal(sql.received.maxRows, 50);
    assert.deepEqual(sql.received.namedParams, { p: 42 });
    const overview = await run("overview", "--provider", "claude", "--exclude-self", "--invoking-nonce", "N123");
    assert.equal(overview.path, "/v1/analytics/overview");
    assert.equal(overview.received.excludeSelf, true);
    assert.equal(overview.received.invokingNonce, "N123");
    const memory = await run("memory", "export-markdown", "--lang", "zh", "--split", "--out", join(home, "mem"));
    assert.equal(memory.path, "/v1/memory/export-markdown");
    assert.equal(memory.received.lang, "zh");
    assert.equal(memory.received.splitFiles, true);
    assert.equal((await run("remote", "validate-bind", "127.0.0.1")).ok, true);
  });
});
