import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { renderStaticViewerHtml } from "../src/static-viewer.js";

const html = readFileSync(new URL("../console/index.html", import.meta.url), "utf8");
function script(id: string) {
  const block = new RegExp(`<script id="${id}">([\\s\\S]+?)</script>`).exec(html);
  assert.ok(block, id);
  return block;
}

// Exercise the exact code distributed in /console and every offline HTML.
// The UI must not fetch, require a DOM or install global listeners in this VM.
const world: Record<string, any> = { TextEncoder };
world.window = world;
vm.createContext(world);
for (const id of ["usl-interop-engine", "sesdb-viewer-kit", "sesdb-viewer-ui"]) {
  vm.runInContext(script(id)[1]!, world, { filename: id, timeout: 2000 });
}
const { USLInterop: I, SesdbViewerKit: K } = world;
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test("the original interop block is byte-identical and the workbench is self-contained", () => {
  assert.equal(createHash("sha256").update(script("usl-interop-engine")[0]).digest("hex"),
    "88288047515a420613a176fc31d5a315494408593374f0110594934edd0864db");
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.equal(html.match(/<script\b/gi)?.length, 3);
  assert.equal((html.match(/<!--SESDB_STATIC_DATA_SLOT-->/g) || []).length, 1);
  assert.equal(K.harnesses.length, 18);
  assert.equal(new Set(K.harnesses).size, 18);
  assert.match(html, /connect-src 'self'/);
});

test("CLI and browser exports preserve replacement tokens, own __proto__ data and an inert title", () => {
  const title = "$& $' $\x60 $$ </title><svg onload=alert(1)> &";
  const probe = "</script><script>window.bad=true</script>\u2028\u2029" + title;
  const session = JSON.parse('{"__proto__":{"evil":"no"},"id":"one"}');
  session.probe = probe;
  const data = { title, sessions: [session], memories: [{ content: probe }] };
  for (const rendered of [renderStaticViewerHtml(data), K.standaloneHtml(html, data)]) {
    assert.match(rendered, /connect-src 'none'/);
    assert.doesNotMatch(rendered, /<svg onload=|<script>window.bad|<!--SESDB_STATIC_DATA_SLOT-->/);
    assert.equal(rendered.match(/<script\b/g)?.length, 4);
    const payload = /<script>(window\.__SESDB_STATIC_PAYLOAD__=[\s\S]+?)<\/script>/.exec(rendered);
    assert.ok(payload);
    assert.doesNotMatch(payload[1]!, /[<>&\u2028\u2029]/);
    const scope = { window: {} as Record<string, any> };
    vm.runInNewContext(payload[1]!, scope);
    const parsed = scope.window.__SESDB_STATIC_PAYLOAD__;
    assert.equal(parsed.title, title);
    assert.equal(parsed.sessions[0].probe, probe);
    assert.equal(parsed.memories[0].content, probe);
    assert.equal(parsed.sessions[0].evil, undefined);
    assert.ok(Object.hasOwn(parsed.sessions[0], "__proto__"));
    assert.equal(scope.window.bad, undefined);
  }
});

test("Spotlight uses UTF-16 offsets, preserves surrogate pairs and never matches inside an escaped entity", () => {
  assert.equal(K.esc("&<>\"'\x60"), "&amp;&lt;&gt;&quot;&#39;&#96;");
  assert.equal(K.highlightHtml("<>&", ["lt", "gt", "amp"]), "&lt;&gt;&amp;");
  assert.equal(K.highlightHtml("ＡＢＣ & 锁定", K.queryTerms("abc 锁定")), "<mark>ＡＢＣ</mark> &amp; <mark>锁定</mark>");
  assert.equal(K.highlightSpans("🦀锁定<&", [
    { start: 2, end: 4 }, { start: 0, end: 1 }, { start: -1, end: 6 }, { start: 2, end: 3 },
  ]), "<mark>🦀</mark><mark>锁定</mark>&lt;&amp;");
  assert.equal(K.highlightSpans("A🦀B", [{ start: 2, end: 3 }]), "A<mark>🦀</mark>B");
  assert.equal(K.highlightSpans("<img>", [{ start: 0, end: 5 }]), "<mark>&lt;img&gt;</mark>");
});

test("ANSI SGR allows only safe numeric color and style tokens after escaping", () => {
  const text = K.ansiHtml("\x1b[31;1m<svg/onload='bad'>\x1b[0m&\x1b[38;5;196mred\x1b[48;2;1;2;3mRGB\x1b[0mok");
  assert.match(text, /color:#ff7975;font-weight:700/);
  assert.match(text, /&lt;svg\/onload=&#39;bad&#39;&gt;<\/span>&amp;/);
  assert.match(text, /color:rgb\(255,0,0\)/);
  assert.match(text, /background-color:rgb\(1,2,3\)/);
  assert.match(text, /<\/span>ok$/);
  assert.doesNotMatch(text, /<svg|\x1b/);
  assert.equal(K.ansiHtml("\x1b]8;;javascript:bad\x07literal\x1b]8;;\x07\x1b[2K"), "literal");
  assert.equal(K.ansiHtml("\x1b[38;2;1000;0;0m<x>"), "&lt;x&gt;");
  assert.equal(K.paletteColor(255), "rgb(238,238,238)");
  assert.equal(K.paletteColor(-1), "");
  assert.equal(K.paletteColor(256), "");
});

test("diff hunk coordinates, paired edits, missing cells and inline Unicode changes", () => {
  const patch = "--- old\n+++ new\n@@ -9,2 +17,3 @@\n context\n-🦀foo<\n+🦀bar<\n+<img>\n";
  const rows = K.parseDiff(patch);
  assert.deepEqual(plain(rows.slice(-4)), [
    { kind: "same", old: 9, current: 17, text: "context" },
    { kind: "del", old: 10, text: "🦀foo<" },
    { kind: "add", current: 18, text: "🦀bar<" },
    { kind: "add", current: 19, text: "<img>" },
  ]);
  assert.equal(K.diffPairs(rows).at(-1).left, undefined);
  for (const mode of ["unified", "side-by-side"]) {
    const view = K.diffHtml(patch, mode);
    assert.match(view, /🦀<b>foo<\/b>&lt;/);
    assert.match(view, /🦀<b>bar<\/b>&lt;/);
    assert.doesNotMatch(view, /<img>/);
    assert.match(view, mode === "unified" ? /diff unified/ : /line absent/);
  }
});

test("syntax highlighting is local and encodes literals, comments and unknown languages", () => {
  for (const [lang, source] of Object.entries({
    ts: "const name", js: "let name", rust: "fn main", python: "def run", sql: "SELECT 1",
    json: '{"a":true}', bash: "echo ok", sessionql: "from sessions",
  })) {
    const rendered = K.syntaxHtml(source + " '<img>' // <script>", lang);
    assert.match(rendered, /s-keyword/);
    assert.doesNotMatch(rendered, /<img>|<script>/);
    assert.match(rendered, /&lt;img&gt;/);
  }
  assert.match(K.syntaxHtml("-deleted\n+fresh", "diff"), /diff unified/);
  assert.equal(K.syntaxHtml("<svg>", "__proto__"), "&lt;svg&gt;");
});

test("VirtualTurnList bounds 5,000 and 10,000 rows and updates prefix heights after expansion", () => {
  for (const count of [5000, 10000]) {
    const v = new K.VirtualTurnList(count, 100, 3);
    assert.deepEqual(plain(v.window(200000, 500)), {
      start: 1997, end: 2009, before: 199700, after: (count - 2009) * 100,
    });
    assert.equal(v.measure(6, 620.5), 520.5);
    assert.equal(v.measure(2001, 40), -60);
    assert.equal(v.measure(2.5, 200), 0);
    assert.equal(v.offset(2000), 200520.5);
    assert.equal(v.offset(count), count * 100 + 460.5);
    assert.equal(v.indexAt(1200), 6);
    assert.equal(v.indexAt(v.offset(2002)), 2002);
    assert.equal(v.indexAt(v.offset(count) + 10), count - 1);
    assert.equal(v.window(v.offset(count) - 430, 430).end, count);
    for (let i = 0; i < count; i += 37) v.measure(i, 25 + (i * 17) % 500);
    const total = v.offset(count);
    for (let i = 0; i < count; i += 23) {
      const top = v.offset(i);
      assert.equal(v.indexAt(top), i);
      const { start, end, before, after } = v.window(top, 780);
      assert.ok(start <= i && end > i && end - start <= 40);
      assert.equal(before + v.offset(end) - v.offset(start) + after, total);
    }
  }
  assert.deepEqual(plain(new K.VirtualTurnList(0).window(0, 500)), { start: 0, end: 0, before: 0, after: 0 });
});

test("nested subagents, concurrent workflow lifecycles and token bars share a time axis", () => {
  const root = { id: "root", name: "parent", startedAt: 10, durationMs: 100,
    turns: [{ items: [{ run: { id: "a", name: "child", startedAt: 20, durationMs: 40, usage: { total_tokens: 20 } } }] }] };
  const lifecycle = (type: string, timestampMs: number, payload: unknown) => ({ event: { type, timestampMs, payload } });
  const rows = K.ganttLayout([
    { items: [{ parts: [{ runs: [root] }] }] },
    lifecycle("workflow.started", 10, { workflowId: "w" }),
    lifecycle("subagent.started", 20, { agentId: "b", parentRunId: "w" }),
    lifecycle("subagent.started", 40, { agentId: "c", parentRunId: "b" }),
    lifecycle("subagent.completed", 50, { agentId: "c", usage: { inputTokens: 30, outputTokens: 10 } }),
    lifecycle("subagent.completed", 80, { agentId: "b" }),
    lifecycle("workflow.completed", 100, { workflowId: "w" }),
  ]);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].width, 100);
  assert.equal(rows[1].parent, "root");
  assert.equal(rows[1].depth, 1);
  assert.equal(rows[1].tokenWidth, 50);
  assert.equal(rows[3].width, 60);
  assert.equal(rows[4].depth, 2);
  assert.equal(rows[4].left, 30);
  assert.equal(rows[4].tokenWidth, 100);
});

test("Fork and Rewind preserve inactive branches, active ancestry and explicit roots", () => {
  const forks = K.forkLayout([
    { id: "a", parent: null }, { id: "old", parent: "a", visibility: "inactive" },
    { id: "old-2", parent: "old", state: "inactive" }, { id: "b", parentId: "a" },
    { id: "c" }, { id: "d", parent: null },
  ]);
  assert.deepEqual(plain(forks.map((r: any) => [r.parent, r.lane, r.inactive])),
    [[-1, 0, false], [0, 1, true], [1, 1, true], [0, 0, false], [3, 0, false], [-1, 0, false]]);
});

test("EXPLAIN handles out-of-order children and CSV protects spreadsheet formula cells", () => {
  const plan = K.planLayout([{ id: 4, parent: 1 }, { id: 1, parent: 0 }, { id: 9, parent: 0 }]);
  assert.deepEqual(plain(plan.map((n: any) => [n.id, n.depth])), [[1, 0], [4, 1], [9, 0]]);
  assert.equal(K.csv(["one", "two"], [[-4, "=1+1"], ['a"b', "x\ny"]]),
    '"one","two"\r\n"-4","\'=1+1"\r\n"a""b","x\ny"\r\n');
});

test("live events map to verifiable USF and all six trace exports are readable again", () => {
  const session = { sessionId: "e".repeat(64), title: "题目", provider: "codex" };
  const turns = [
    { type: "message.user", payload: { text: "测试 searchmarker" } },
    { type: "message.assistant", payload: { message: { role: "assistant", content: "checking", usage: { inputTokens: 7, outputTokens: 3 } } } },
    { type: "tool.completed", payload: { name: "bash", exitCode: 23, durationMs: 200, output: "error" }, visibility: "inactive" },
    { type: "message.assistant", parentEventId: "e1", payload: { text: "done" } },
  ].map((event, i) => K.fromEvent({ ...event, ...session, eventId: "e" + i, globalSeq: i + 10, timestampMs: 1700000000000 + i }));
  const entry = { ...session, turns };
  const envelope = K.liveEnvelope(entry, turns, I);
  assert.equal(I.verifyUsf(envelope).ok, true);
  assert.equal(envelope.session.turns[2].state, "inactive");
  assert.equal(envelope.session.turns[3].parent, envelope.session.turns[1].id);
  assert.equal(envelope.x_asp_opaque.sesdbEvents[2].globalSeq, 12);
  for (const format of ["usf-local", "usf-published", "usf-jsonl", "atif", "sts", "asp"]) {
    const result = K.portableTrace(entry, format, I);
    const parsed = I.parseAnyTrace(result.text, "trace." + result.ext);
    assert.ok(parsed.usf.session.turns.length > 0, format);
    assert.ok(result.text.includes("searchmarker"), format);
    if (format === "usf-published") {
      assert.equal(JSON.parse(result.text).x_asp_opaque, undefined);
      assert.equal(parsed.profile, "published");
      const local = K.portableTrace(parsed, "usf-local", I);
      const verification = I.verifyUsf(JSON.parse(local.text));
      assert.equal(verification.ok, true);
      assert.equal(verification.profile, "local");
      assert.equal(JSON.parse(local.text).x_asp_opaque, undefined);
    }
  }
});

test("live client enforces bootstrap, CSRF, endpoint scope and single-shot writes with structured failures", async () => {
  const calls: string[] = [];
  const csrfToken = "a".repeat(64);
  const client = K.createUiClient(async (url: string, init: any) => {
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.Authorization, undefined);
    calls.push(init.method + " " + url);
    const reply = (data: unknown, status = 200) => ({ ok: status === 200, status, text: async () => JSON.stringify(data) });
    if (url === "/v1/ui/bootstrap") {
      assert.equal(init.headers["X-Sesdb-Ui-Csrf"], undefined);
      return reply({ ok: true, mode: "live", csrfToken });
    }
    assert.ok(url.startsWith("/v1/ui/"));
    assert.equal(init.headers["X-Sesdb-Ui-Csrf"], csrfToken);
    if (init.method === "POST") assert.equal(init.headers["Content-Type"], "application/json");
    if (url.endsWith("/recall")) return reply({ sessions: [{ hits: [{ seq: 12 }] }] });
    if (url.endsWith("/approve")) {
      assert.deepEqual(JSON.parse(init.body), { id: "memo", expectedRevision: 1 });
      return reply({ revision: 2 });
    }
    if (url.endsWith("/revoke")) return reply({ ok: false, code: "revision_conflict" }, 409);
    if (url.endsWith("/writeback")) return reply({ ok: false, code: "unsupported_capability" }, 404);
    if (url.endsWith("/toggle")) return reply({ ok: false, code: "csrf_denied" }, 403);
    return reply({ ok: true });
  });
  await assert.rejects(client.post("remote/pull"), /daemon/);
  assert.equal(calls.length, 0);
  await client.connect();
  await assert.rejects(client.get("../owner"));
  assert.equal((await client.post("recall", { query: "中文" })).sessions[0].hits[0].seq, 12);
  for (const path of ["sessions?limit=250", "sessions/a1/timeline", "memories", "providers", "remote/status", "harnesses/targets"]) {
    await client.get(path);
  }
  for (const path of ["sql", "query", "sql-explain", "analytics/overview", "analytics/recap", "analytics/file-history",
    "analytics/failures", "memories/propose", "providers/detect", "providers/enable-batch", "providers/reconcile", "remote/pull"]) {
    await client.post(path, {});
  }
  assert.equal((await client.post("memories/approve", { id: "memo", expectedRevision: 1 })).revision, 2);
  await assert.rejects(client.post("memories/revoke"), { code: "revision_conflict", status: 409 });
  await assert.rejects(client.post("harnesses/writeback"), { code: "unsupported_capability", status: 404 });
  await assert.rejects(client.post("providers/toggle"), { code: "csrf_denied", status: 403 });
  assert.equal(calls.filter(path => path.endsWith("/toggle")).length, 1);
  assert.equal(new Set(calls).size, 24);
  client.disconnect();
  await assert.rejects(client.get("sessions"), /daemon/);
});

test("native Claude, Pi, Codex and SQLite identities survive call/result and branch projection", () => {
  const history = new Map();
  const events = [
    { type: "message.created", entry: { uuid: "u", message: { role: "user", content: "logical root" } } },
    { type: "message.created", uuid: "a", parentUuid: "u", message: { role: "assistant", content: [
      { type: "tool_use", id: "c1", name: "Edit", input: { old_string: "before", new_string: "after" } },
    ] } },
    { type: "message.created", parentUuid: "a", entry: { uuid: "reply", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "c1", is_error: false, content: "saved" },
    ] } } },
    { type: "message.created", parentId: "u", visibility: "inactive", entry: { id: "pi-native", message: { role: "user", content: "discarded" } } },
    { type: "message.created", parentId: "pi-native", visibility: "inactive", message: { id: "sqlite-id", role: "assistant", content: "earlier response" } },
    { type: "tool.called", parentId: "reply", payload: { call_id: "c2", name: "exec_command", arguments: '{"cmd":"cargo test"}' } },
    { type: "tool.completed", payload: { call_id: "c2", output: "Wall time: 0.09 seconds\nProcess exited with code 3\nOutput:\nouch" } },
  ];
  const turns = events.map((e, i) => K.fromEvent({ ...e, eventId: "canonical-" + i }, history));
  assert.equal(turns[0].items[0].content, "logical root");
  assert.equal(turns[1].items[0].parts[0].arguments.old_string, "before");
  assert.equal(turns[2].items[0].tool_name, "Edit");
  assert.equal(turns[5].items[0].parts[0].arguments.cmd, "cargo test");
  assert.equal(turns[6].items[0].tool_name, "exec_command");
  assert.equal(turns[6].items[0].is_error, true);
  assert.equal(turns[6].duration_ms, 90);
  assert.equal(history.size, 0);
  const nodes = K.forkLayout(turns);
  assert.deepEqual(plain(nodes.map((n: any) => n.parent)), [-1, 0, 1, 0, 3, 2, 5]);
  assert.equal(nodes[4].inactive, true);
  const converted = K.liveEnvelope({ sessionId: "native-shapes", provider: "pi" }, turns, I);
  assert.equal(I.verifyUsf(JSON.parse(JSON.stringify(converted))).ok, true);
});

test("daemon-wrapped Codex output and Pi branches retain timing, native parents and source events", () => {
  const raw = { type: "tool.completed", globalSeq: 12, eventId: "e12", payload: {
    type: "tool.completed", nativeType: "function_call_output", timestampMs: 1700000000000,
    payload: { call_id: "c2", output: "Wall time: 0.09 seconds\nProcess exited with code 3\nOutput:\nresult" },
  } };
  const tool = K.fromEvent(raw);
  assert.equal(tool.items[0].tool_call_id, "c2");
  assert.equal(tool.items[0].tool_name, "terminal");
  assert.equal(tool.items[0].is_error, true);
  assert.equal(tool.duration_ms, 90);
  assert.equal(tool.event, raw);
  const sequence = ["root", "old", "new"].map((id, i) => K.fromEvent({
    type: "message.created", eventId: "canonical-" + i,
    payload: { type: "message.created", nativeType: "message", visibility: i === 1 ? "inactive" : "active",
      entry: { id, parentId: i ? "root" : null, message: { role: "user", content: id } } },
  }));
  const branches = K.forkLayout(sequence);
  assert.deepEqual(plain(branches.map((n: any) => n.parent)), [-1, 0, 0]);
  assert.equal(branches[1].inactive, true);
  assert.equal(sequence[2].items[0].content, "new");
});
