import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { MemoryEngine, DaemonEngine, type StoredRecord } from "../src/engine.js";
import { createSesdb, type RecallMemoryV1 } from "../src/index.js";
import { parseSessionQL, printSessionQL } from "../src/query.js";
import { rankLocalDocuments, tokenizeLocalFeatures } from "../src/hybrid-search.js";

const root = "a".repeat(64);
const child = "b".repeat(64);
const sourceDigest = "c".repeat(64);

function record(sessionId: string, eventId: string, tsMs: number, options: {
  type?: string;
  text?: string;
  tool?: Record<string, unknown>;
  correlation?: Record<string, string>;
  payload?: Record<string, unknown>;
} = { }): StoredRecord {
  const event = {
    schemaVersion: "1.0",
    eventId,
    sessionId,
    type: options.type ?? "message.completed",
    timestamp: new Date(tsMs).toISOString(),
    timestampMs: tsMs,
    ...(options.correlation ? { correlation: options.correlation } : {}),
    payload: {
      ...(options.text !== undefined ? { message: { content: options.text } } : {}),
      ...(options.tool ? { tool: options.tool } : {}),
      ...options.payload,
    },
  };
  const wrapped = {
    event,
    provider: "claude",
    evidence: { sessionId, eventId, sourcePath: "/fixture.jsonl", sourceDigest, byteStart: 0, byteEnd: 10, parserVersion: "fixture@1" },
    evidenceSeqs: [tsMs],
  };
  return { sessionId, kind: 0xf1, tsMs, seq: 0, body: [...new TextEncoder().encode(JSON.stringify(wrapped))] };
}

async function fixtureEngine(): Promise<MemoryEngine> {
  const engine = new MemoryEngine();
  await engine.request("appendBatch", { records: [
    record(root, "edit", 1000, { type: "tool.completed", text: "修改 auth.ts 数据库", tool: { name: "edit", status: "success", path: "auth.ts" } }),
    record(root, "noop", 2000, { text: "thinking" }),
    record(root, "failure", 3000, { type: "tool.completed", text: "SQLite 死锁 error", tool: { name: "bash", status: "error", command: "npm test" } }),
    record(root, "spawn", 4000, { type: "subagent.started", correlation: { agentSessionId: child }, payload: { subagentSessionId: child } }),
    record(child, "child-message", 5000, { text: "认证 token refresh" }),
  ] });
  return engine;
}

test("arrow match locates ordered event patterns within an event-count budget", async () => {
  const db = createSesdb(await fixtureEngine());
  const query = 'from events | match (edit where tool.name = "edit") -> (failure where tool.status = "error") within 3';
  const plan = parseSessionQL(query);
  assert.equal(plan.stages[0].op, "match");
  assert.equal(parseSessionQL(printSessionQL(plan)).stages[0].op, "match");
  const result = await db.query(query);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].sessionId, root);
  assert.deepEqual(result.rows[0].matchedEventIds, ["edit", "failure"]);
  const miss = await db.query('from events | match (edit where tool.name = "edit") -> (failure where tool.status = "error") within 1');
  assert.equal(miss.rows.length, 0);
});

test("named traversal reconstructs subagent lineage with depth and path", async () => {
  const db = createSesdb(await fixtureEngine());
  const query = "from sessions | traverse subagents depth 1..2";
  const plan = parseSessionQL(query);
  assert.deepEqual(parseSessionQL(printSessionQL(plan)), plan);
  const result = await db.query(query);
  const edge = result.rows.find(row => row.targetSessionId === child);
  assert.ok(edge);
  assert.equal(edge.sourceSessionId, root);
  assert.equal(edge.lineageDepth, 1);
  assert.deepEqual(edge.path, [root, child]);
  assert.equal(parseSessionQL("from sessions | traverse lineage depth 1..5").stages[0].op, "traverse");
  assert.equal(parseSessionQL("from sessions | traverse workflows").stages[0].op, "traverse");
});

test("local hybrid and semantic SessionQL stages rank with honest diagnostics", async () => {
  const db = createSesdb(await fixtureEngine());
  const hybrid = await db.query('from events | hybrid "数据库 死锁" top 5');
  assert.ok(hybrid.rows.length >= 1);
  assert.equal((hybrid as unknown as { diagnostics: { rankingMode: string } }).diagnostics.rankingMode, "hybrid_rrf_local");
  const semantic = await db.query('from events | semantic "database deadlock" top 5');
  assert.ok(semantic.rows.length >= 1);
  const diagnostics = (semantic as unknown as { diagnostics: Record<string, unknown> }).diagnostics;
  assert.equal(diagnostics.semanticBackend, "local_feature_hash_v1");
  assert.equal(diagnostics.networkRequests, 0);
});

test("recall semantic/hybrid ranks events and approved memories without any API", async () => {
  const memories: Array<Record<string, unknown>> = [{ id: "mem-1", revision: 1, state: "approved", content: "数据库死锁时使用 WAL 与重试", evidenceSeqs: [3000] }];
  const db = createSesdb(await fixtureEngine());
  const response = await db.recall("database deadlock", { mode: "hybrid", memories, limit: 4 });
  assert.equal(response.diagnostics.rankingMode, "hybrid_rrf_local");
  assert.equal(response.diagnostics.semanticBackend, "local_feature_hash_v1");
  assert.equal(response.diagnostics.networkRequests, 0);
  assert.ok(response.sessions.length + response.memories.length > 0);
  const semantic = await db.recall("数据库 锁", { mode: "semantic", memories });
  assert.equal(semantic.diagnostics.rankingMode, "semantic_local");
});

test("CJK grams, conservative stems, concepts and RRF are deterministic", () => {
  const features = tokenizeLocalFeatures("SQLite deadlocks 数据库死锁 retries");
  assert.ok(features.some(feature => feature.includes("死锁")));
  assert.ok(features.includes("concept:deadlock"));
  const documents = [
    { id: "a", text: "SQLite deadlock and lock retry" },
    { id: "b", text: "unrelated poetry" },
    { id: "c", text: "数据库死锁处理" },
  ];
  assert.deepEqual(rankLocalDocuments("deadlock 数据库", documents, "hybrid"), rankLocalDocuments("deadlock 数据库", documents, "hybrid"));
  assert.notEqual(rankLocalDocuments("deadlock", documents, "hybrid").items[0]?.document.id, "b");
});

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function withServer(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createServer(async (req, res) => handler(req, res, await body(req)));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

test("old daemon lacking graph views falls back to immutable event lineage", async () => {
  const engine = await fixtureEngine();
  let sqlAttempts = 0;
  await withServer(async (req, res, raw) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/sql/sandbox") { sqlAttempts++; res.statusCode = 404; res.end("{}"); return; }
    if (req.url === "/v1/query/execute") { res.statusCode = 501; res.end(JSON.stringify({ code: "unsupported_capability", message: "old" })); return; }
    if (req.url === "/rpc") {
      const request = JSON.parse(raw);
      const result = await engine.request(request.method, request.params);
      res.end(JSON.stringify(result));
      return;
    }
    res.statusCode = 404; res.end("{}");
  }, async baseUrl => {
    const daemon = new DaemonEngine({ apiVersion: "sesdb.local/v1", baseUrl, token: "a".repeat(64), pid: 1, startedAtMs: 0 });
    const result = await createSesdb(daemon).query("from sessions | traverse subagents depth 1..2");
    assert.equal(sqlAttempts, 1);
    assert.ok(result.rows.some(row => row.targetSessionId === child));
  });
});

test("new daemon graph views are preferred without an event rebuild", async () => {
  await withServer((req, res, raw) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/sql/sandbox") {
      assert.match(JSON.parse(raw).sql, /workflow_agents/);
      res.end(JSON.stringify({ columns: ["workflowId", "sessionId"], rows: [["wf-1", root]], asOfSeq: 7, generation: "2" }));
      return;
    }
    res.statusCode = 500; res.end(JSON.stringify({ message: "unexpected native fallback" }));
  }, async baseUrl => {
    const daemon = new DaemonEngine({ apiVersion: "sesdb.local/v1", baseUrl, token: "a".repeat(64), pid: 1, startedAtMs: 0 });
    const result = await createSesdb(daemon).query("from sessions | traverse workflows");
    assert.deepEqual(result.rows, [{ workflowId: "wf-1", sessionId: root }]);
    assert.equal(result.asOfSeq, 7);
  });
});
