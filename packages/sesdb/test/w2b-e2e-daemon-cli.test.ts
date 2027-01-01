import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import vm from "node:vm";

const pkg = resolve(import.meta.dirname, "..");
const cli = join(pkg, "dist/cli.js");
const daemon = resolve(process.env.CARGO_TARGET_DIR ?? join(pkg, "../../target"), "release",
  process.platform === "win32" ? "sesdbd.exe" : "sesdbd");
const corpus = {
  E1: "锁",
  E2: "死锁：SQLite 在 WAL checkpoint 时阻塞",
  E3: "鉴权失败：auth token 刷新后仍 401",
  E4: "修复 auth token 刷新与内存泄漏",
  E5: "内存 泄漏；SQLite  死锁",
  E6: "ＳＱＬｉｔｅ 死锁，ＡＵＴＨ 已修复",
  E7: "鉴权 与 锁",
  E9: '<auth>&"锁"',
  E10: "sesdb recall 鉴权",
};

type Row = { sessionId: string; eventId: string };
const eventIds = (rows: Row[]) => rows.map(r => r.eventId).sort();
const sessionIds = (rows: Row[]) => [...new Set(rows.map(r => r.sessionId))].sort();

test("W2B real release sesdbd and compiled CLI", {
  skip: existsSync(daemon) ? false : "Build sesdbd with cargo build --release --bin sesdbd first",
  timeout: 180_000,
}, async t => {
  for (const dir of [resolve(pkg, "../usl-convert"), pkg]) {
    if (!existsSync(join(dir, "dist/index.js"))) execFileSync("npm", ["run", "build"], { cwd: dir });
  }
  const home = mkdtempSync(join(tmpdir(), "sesdb-w2b-"));
  const db = join(home, ".sesdb");
  const descriptor = join(db, "run/daemon.json");
  const env = { PATH: process.env.PATH, HOME: home, SESDB_HOME: db, SESDB_DAEMON: daemon };
  const invoke = (args: string[], input = "") => spawnSync(process.execPath, [cli, ...args], {
    cwd: home, env, encoding: "utf8", timeout: 30_000, maxBuffer: 8 << 20, input,
  });
  function run(args: string[], input = "") {
    const r = invoke(args, input);
    assert.equal(r.status, 0, args.join(" ") + ": " + (r.error ?? r.stderr));
    return JSON.parse(r.stdout);
  }
  const command = (...args: string[]) => run(args);
  const read = (file: string) => readFileSync(file, "utf8");
  const config = () => existsSync(join(db, "config.json")) ? read(join(db, "config.json")) : null;
  async function http(path: string, body?: unknown) {
    const d = JSON.parse(read(descriptor));
    const res = await fetch(d.baseUrl + path, {
      method: body ? "POST" : "GET",
      headers: { authorization: "Bearer " + d.token, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const raw = await res.text();
    assert.ok(res.ok, path + ": " + raw.slice(0, 300));
    return JSON.parse(raw);
  }
  async function stop() {
    if (!existsSync(descriptor)) return;
    const { pid } = JSON.parse(read(descriptor));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const result = invoke(["daemon", "stop"]);
    for (let i = 0; i < 100 && alive(); ++i) await delay(30);
    if (alive()) process.kill(pid, "SIGTERM");
    for (let i = 0; i < 100 && alive(); ++i) await delay(30);
    if (alive()) process.kill(pid, "SIGKILL");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(alive(), false, "test daemon should have exited cleanly");
  }
  t.after(async () => {
    try { await stop(); } finally { rmSync(home, { recursive: true, force: true }); }
  });
  const root = join(home, ".claude/projects/demo");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "native.jsonl"), JSON.stringify({
    type: "user", uuid: "u1", parentUuid: null, sessionId: "native", cwd: "/demo",
    timestamp: "2026-09-04T08:00:00.000Z", message: { role: "user", content: "w2bready" },
  }) + "\n");

  await t.test("DX-01/03/04/05/06/11 auto-start, opt-in and immediate read", async () => {
    assert.equal(command("daemon", "status").state, "stopped");
    const started = invoke(["search", "登录鉴权"]);
    assert.equal(started.status, 0, started.stderr);
    assert.match(started.stderr, /auto-started.*sesdbd/);
    for (const r of [JSON.parse(started.stdout), command("recall", "登录鉴权")]) {
      assert.equal(r.emptyReason, "no_providers_enabled");
      assert.ok(r.nextActions.some((a: { command: string }) => a.command === "sesdb init --detected"));
    }
    assert.equal(command("daemon", "status").state, "running");
    const before = config();
    const check = command("init");
    assert.equal(check.detection.contentRead, false);
    assert.equal(check.detection.providers.length, 18);
    assert.deepEqual(check.enabled, []);
    assert.equal(config(), before);
    const dry = command("init", "--detected", "--dry-run");
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.enabled, ["claude"]);
    assert.equal(config(), before);
    assert.equal((await http("/search?q=w2bready")).builtThroughSeq, 0);
    const enabled = command("init", "--detected");
    assert.deepEqual(enabled.enabled, ["claude"]);
    assert.equal(enabled.reconciled, true);
    assert.equal(command("recall", "w2bready").sessions.length, 1);
    assert.equal(command("search", "w2bready").items.length, 1);
  });

  const ids: Record<string, string> = {};
  const files: string[] = [];
  const evidence: Record<string, number> = {};
  const sid = (...labels: string[]) => labels.map(k => ids[k]).sort();
  const search = (text: string, ...args: string[]) => command("search", text, ...args);
  const sql = (statement: string) => command("sql", statement);
  const query = (text: string) => command("query", "from events | search text " + JSON.stringify(text));
  await t.test("USF, ATIF, STS via CLI import, paired L1 records and four read paths", async () => {
    for (const [label, message] of Object.entries(corpus)) {
      const timestamp = "2026-09-04T08:00:" + label.slice(1).padStart(2, "0") + ".000Z";
      const atif = join(home, label + ".atif.json");
      writeFileSync(atif, JSON.stringify({
        schema_version: "ATIF-v1.8", session_id: "golden-" + label,
        agent: { name: "claude", version: "1", model_name: "claude-sonnet-4-5" },
        steps: [{ step_id: 1, timestamp, source: "user", message }],
      }));
      const format = label === "E3" ? "sts" : label === "E5" || label === "E7" ? "usf" : "atif";
      const path = join(home, label + "." + format + ".json");
      if (format !== "atif") command("trace", "convert", atif, "--to", format, "--out", path);
      if (label === "E7") {
        const envelope = JSON.parse(read(path));
        delete envelope.session.title;
        envelope.session.turns[0].items = [{ type: "tool_result", tool_call_id: "c0", content: message }];
        writeFileSync(path, JSON.stringify(envelope));
      }
      files.push(path);
      const imported = command("import", path);
      assert.equal(imported.transport, "import-events");
      assert.equal(imported.format, format);
      assert.ok(imported.importedEvents > 0);
      ids[label] = imported.sessionId;
      evidence[label] = imported.evidenceSeq;
      const { records } = await http("/rpc", { method: "scan", params: { sessionId: imported.sessionId } });
      assert.deepEqual(records.map((r: { kind: number }) => r.kind),
        Array.from({ length: imported.importedEvents }, () => [0xf0, 0xf1]).flat());
      assert.equal(records[0].seq, imported.evidenceSeq);
      if (["E2", "E3", "E5"].includes(label)) {
        const needle = label === "E3" ? "鉴权" : "死锁";
        assert.ok(sessionIds(search(needle).items).includes(ids[label]));
        assert.ok(sessionIds(command("recall", needle).sessions).includes(ids[label]));
        assert.ok(sessionIds(query(needle).rows).includes(ids[label]));
        assert.ok(sql("SELECT session_id FROM events WHERE session_id='" + ids[label] + "' AND instr(search_text,'" + needle + "')>0").rowCount);
        const duplicate = command("import", path);
        assert.equal(duplicate.importedEvents, 0);
        assert.equal(duplicate.skippedDuplicates, imported.importedEvents);
      }
    }
    assert.equal(new Set(Object.values(ids)).size, files.length);
  });

  await t.test("CJK-1..6/9/12/14 short tokens, AND, exact, normalization and misses", async () => {
    for (const [text, ...labels] of [
      ["锁", "E1", "E2", "E5", "E6", "E7", "E9"], ["死锁", "E2", "E5", "E6"],
      ["鉴权", "E3", "E7", "E10"], ["内存泄漏", "E4"], ["SQLite 死锁", "E2", "E5", "E6"],
    ]) {
      const r = search(text);
      assert.deepEqual(sessionIds(r.items), sid(...labels), text);
      assert.equal(r.diagnostics.partial, false);
      assert.equal(r.diagnostics.matchMode, "all");
      if (text.length <= 2) assert.equal(r.diagnostics.ftsStrategy, "events_fts_cjk2");
      const direct = await http("/search?q=" + encodeURIComponent(text));
      assert.deepEqual(eventIds(r.items), eventIds(direct.items));
      assert.deepEqual(eventIds(r.items), eventIds(query(text).rows));
    }
    const exact = search("SQLite 死锁", "--exact");
    assert.deepEqual(sessionIds(exact.items), sid("E6"));
    assert.equal(exact.diagnostics.matchMode, "exact");
    const wide = search("ＳＱＬｉｔｅ");
    assert.deepEqual(eventIds(wide.items), eventIds(search("sqlite").items));
    assert.match(JSON.stringify(wide.items), /ＳＱＬｉｔｅ/);
    for (const text of ["查无此词", "no_such_w2b_term"]) {
      const miss = search(text);
      assert.deepEqual(miss.items, []);
      assert.equal(miss.emptyReason, "no_match");
    }
  });

  await t.test("CJK-7/8 approved active evidence, memory states and self exclusion", () => {
    const propose = (text: string) => command("memory", "propose", "--content", text, "--scope",
      JSON.stringify({ project: "demo" }), "--evidence", String(evidence.E4));
    const m1 = propose("项目约定：修复 auth token 刷新时验证 refresh token rotation");
    const m2 = propose("候选鉴权记忆 UNIQUE_CANDIDATE 不得默认召回");
    const m3 = propose("撤销鉴权记忆 UNIQUE_REVOKED 不得默认召回");
    for (const m of [m1, m3]) command("memory", "approve", m.id, "--revision", "1");
    command("memory", "revoke", m3.id, "--revision", "2");
    const r = command("recall", "修复 auth token 刷新");
    assert.deepEqual(sessionIds(r.sessions), sid("E4")); // E3 lacks 修复, a required AND term.
    assert.deepEqual(sessionIds(command("recall", "auth token 刷新").sessions), sid("E3", "E4"));
    assert.equal(r.apiVersion, "sesdb.recall/v1");
    assert.deepEqual(r.memories.map((m: { id: string }) => m.id), [m1.id]);
    assert.equal(r.memories[0].state, "approved");
    assert.ok(Buffer.byteLength(JSON.stringify(r)) < 64 * 1024);
    const excluded = command("recall", "鉴权", "--exclude-session", ids.E10);
    assert.deepEqual(sessionIds(excluded.sessions), sid("E3", "E7"));
    assert.deepEqual(excluded.memories, []);
    for (const m of [m2, m3]) assert.ok(!JSON.stringify(excluded).includes(m.id));
    for (const { hits } of excluded.sessions) {
      assert.ok(hits.some((hit: { snippet: string; spans: { start: number; end: number }[] }) =>
        hit.spans.some(s => hit.snippet.slice(s.start, s.end) === "鉴权")));
    }
  });

  await t.test("DX-12/13 SQL public views, denials and stdin batch", () => {
    for (const view of ["sessions", "events", "insights"]) {
      const r = sql("SELECT * FROM " + view + " LIMIT 1");
      assert.equal(r.rowCount, 1);
      assert.ok(r.asOfSeq > 0 && r.generation);
    }
    for (const statement of ["DELETE FROM events", "PRAGMA user_version", "ATTACH ':memory:' AS aux", "SELECT 1; SELECT 2"]) {
      const r = invoke(["sql", statement]);
      assert.ok(r.status === 2 || r.status === 5);
      assert.ok(JSON.parse(r.stderr).error.details.schemaHint, statement);
    }
    const batch = run(["batch", "--file", "-"], JSON.stringify([
      { id: "hits", kind: "sessionql", sessionql: 'from events | search text "鉴权"' },
      { id: "sessions", kind: "sql", sql: "SELECT session_id FROM sessions" },
      { id: "memory", kind: "sql", sql: "SELECT content FROM insights" },
      { id: "missing", kind: "sql", sql: "SELECT * FROM no_such_view" },
    ]));
    for (const id of ["hits", "sessions", "memory"]) assert.equal(batch.results[id].ok, true, id);
    assert.equal(batch.results.missing.ok, false);
    assert.equal(batch.queryCount, 4);
  });

  await t.test("DX-15/CJK-10..12 compact exports, entity-safe highlights and Viewer parity", () => {
    for (const profile of ["local", "published"]) {
      const out = join(home, profile + ".usf.json");
      const meta = command("trace", "export", ids.E2, "--format", "usf", "--profile", profile, "--out", out);
      assert.equal(meta.bytes, statSync(out).size);
      assert.ok(!("text" in meta || "output" in meta || JSON.stringify(meta).includes(corpus.E2)));
      const exported = JSON.parse(read(out));
      assert.ok(JSON.stringify(exported.session.turns).includes(corpus.E2));
      assert.match(exported.session.turns[0].id, profile === "published" ? /^pt1_/ : /^lt1_/);
    }
    const out = join(home, "view.html");
    const view = command("trace", "view", ...files, "--out", out);
    assert.ok(!JSON.stringify(view).includes(corpus.E2));
    assert.ok(JSON.stringify(view).length < 4096);
    const html = read(out);
    // Use the scripts and payload actually shipped in the exported offline page.
    const realm: Record<string, any> = { TextEncoder };
    realm.window = realm;
    vm.createContext(realm);
    for (const id of ["usl-interop-engine", "sesdb-viewer-kit"]) {
      const js = html.split('<script id="' + id + '">')[1].split("</script>")[0];
      vm.runInContext(js, realm);
    }
    // Run the actual escaped JSON.parse assignment in the same viewer realm.
    const payload = /<script>(window\.__SESDB_STATIC_PAYLOAD__=JSON\.parse\([\s\S]+?\);)<\/script>/.exec(html);
    assert.ok(payload);
    vm.runInContext(payload[1], realm);
    const sessions = realm.__SESDB_STATIC_PAYLOAD__.sessions;
    assert.equal(sessions.length, files.length);
    const entries = sessions.map((s: string) => realm.USLInterop.parseAnyTrace(s));
    const kit = realm.SesdbViewerKit;
    const highlight = (q: string) => kit.highlightHtml(corpus.E9, kit.queryTerms(q));
    assert.equal(highlight("lt"), "&lt;auth&gt;&amp;&quot;锁&quot;");
    assert.equal(highlight("锁"), "&lt;auth&gt;&amp;&quot;<mark>锁</mark>&quot;");
    assert.equal(highlight("&"), "&lt;auth&gt;<mark>&amp;</mark>&quot;锁&quot;");
    assert.equal(highlight("<auth>"), "<mark>&lt;auth&gt;</mark>&amp;&quot;锁&quot;");
    const e7 = entries[Object.keys(corpus).indexOf("E7")];
    assert.equal(e7.usf.session.turns[0].items[0].type, "tool_result");
    assert.match(kit.highlightHtml(e7.usf.session.turns[0].items[0].content, kit.queryTerms("鉴权")), /<mark>鉴权<\/mark>/);
    for (const term of ["SQLite 死锁", "鉴权", "锁"]) {
      const matches = Object.keys(corpus).filter((_, i) =>
        kit.matchesTerms(kit.fold(kit.sessionSearchCorpus(entries[i])), kit.queryTerms(term)));
      assert.deepEqual(sid(...matches), sessionIds(search(term).items), term);
    }
    const online = join(home, "from-db.html");
    const meta = command("trace", "view", "--session", ids.E2, "--out", online);
    assert.ok(read(online).includes(corpus.E2));
    assert.ok(!JSON.stringify(meta).includes(corpus.E2));
  });

  await t.test("W3B recall enforces each declared memory scope alongside matching live evidence", async () => {
    const project = "/repo/A", provider = "claude", sessionId = "4".repeat(64);
    const marker = "scopeW3B";
    const imported = await http("/v1/import/events", {
      format: "asp", provider, project, sessionId, sourcePath: "scope-assertions",
      events: [{ type: "message.created", timestampMs: 12345, payload: { text: marker } }],
    });
    const approve = (label: string, scope: object) => {
      const m = command("memory", "propose", "--content", marker + " " + label,
        "--scope", JSON.stringify(scope), "--evidence", String(imported.evidenceSeq));
      command("memory", "approve", m.id, "--revision", "1");
      return m.id;
    };
    const global = approve("global", {});
    const same = approve("matching", { project, provider, sessionId });
    const snake = approve("snake", { session_id: sessionId });
    const wrongProject = approve("other project", { project: "/repo/B" });
    const wrongProvider = approve("other provider", { provider: "codex" });
    const wrongSession = approve("other session", { sessionId: ids.E4 });
    const wrongAlias = approve("conflicting alias", { sessionId, session_id: ids.E4 });
    const all = [global, same, snake, wrongProject, wrongProvider, wrongSession, wrongAlias];
    const expectIds = (args: string[], expected: string[]) => {
      const response = command("recall", marker, ...args);
      assert.deepEqual(response.memories.map((m: { id: string }) => m.id).sort(), expected.sort(), args.join(" "));
    };
    expectIds([], [...all]);
    expectIds(["--project", project], all.filter(id => id !== wrongProject));
    expectIds(["--provider", provider], all.filter(id => id !== wrongProvider));
    expectIds(["--session", sessionId], all.filter(id => id !== wrongSession && id !== wrongAlias));
    expectIds(["--project", project, "--provider", provider, "--session", sessionId], [global, same, snake]);
    const direct = await http("/v1/recall", { query: marker, project, provider, sessionId });
    assert.deepEqual(direct.memories.map((m: { id: string }) => m.id).sort(), [global, same, snake].sort());
    expectIds(["--project", "/repo/B"], []); // Even matching declarations need matching evidence.
  });

  await t.test("W3B recall returns original text with UTF-16 offsets after NFKC and case folding", async () => {
    const sessionId = "5".repeat(64);
    const text = "🧭 ＳＱＬｉｔｅ 死锁 MiXeD Straße ﬁle Cafe\u0301 🔐";
    await http("/v1/import/events", {
      format: "asp", provider: "claude", project: "/repo/A", sessionId, sourcePath: "snippet-source",
      events: [{ type: "message.created", timestampMs: 12346,
        payload: { message: { role: "user", content: [{ type: "text", text }] } } }],
    });
    const hit = command("recall", "sqlite 死锁 mixed strasse file café 🔐", "--session", sessionId).sessions[0].hits[0];
    assert.equal(hit.fieldPath, "payload.message.content");
    assert.equal(hit.snippet, text);
    assert.doesNotMatch(hit.snippet, /\/repo\/a/i);
    assert.deepEqual(hit.spans.map((s: { start: number; end: number }) => hit.snippet.slice(s.start, s.end)),
      ["ＳＱＬｉｔｅ", "死锁", "MiXeD", "Straße", "ﬁle", "Cafe\u0301", "🔐"]);
    assert.deepEqual(hit.spans[0], { start: 3, end: 9 });
    const clipped = command("recall", "café 🔐", "--session", sessionId, "--max-snippet-chars", "32", "--exact")
      .sessions[0].hits[0];
    assert.ok(clipped.snippet.length <= 32 && clipped.snippet.isWellFormed());
    assert.equal(clipped.snippet.slice(clipped.spans[0].start, clipped.spans[0].end), "Cafe\u0301 🔐");
  });

  await t.test("W3B published trace convert/export scrub metadata and trace verify rejects residue", () => {
    for (const sub of ["convert", "export", "view"]) {
      const help = invoke(["trace", sub, "--help"]);
      assert.equal(help.status, 0);
      assert.match(help.stdout, /--out +[^\n]*overwrites/i);
    }
    const input = join(home, "started.usf.json");
    const output = join(home, "clean.usf.json");
    const path = "/Users/alice/private-start";
    const local = JSON.parse(read(join(home, "local.usf.json")));
    delete local.x_asp_opaque;
    local.session.id = "w3b-started-by";
    local.session.started_by = path;
    local.session.title = path;
    writeFileSync(input, JSON.stringify(local));
    command("trace", "convert", input, "--to", "usf", "--profile", "published", "--out", output);
    const published = JSON.parse(read(output));
    assert.equal(published.session.started_by, "~/private-start");
    assert.doesNotMatch(read(output), /\/Users\/alice/);
    assert.equal(command("trace", "verify", output).ok, true);
    published.session.started_by = path;
    writeFileSync(output, JSON.stringify(published));
    const dirty = invoke(["trace", "verify", output]);
    assert.equal(dirty.status, 1);
    const verification = JSON.parse(dirty.stdout);
    assert.equal(verification.ok, false);
    assert.ok(verification.errors.some((s: string) => s.includes("/session/started_by")));
    const imported = command("import", input);
    command("trace", "export", imported.sessionId, "--format", "usf", "--profile", "published", "--out", output);
    assert.doesNotMatch(read(output), /\/Users\/alice/);
    assert.equal(command("trace", "verify", output).summary.profile, "published");
  });

  await t.test("CJK-13 older match survives over 10,000 newer events; CJK-4 suffix coverage", async () => {
    const noise = Array.from({ length: 10_000 }, (_, i) => ({
      type: "message.created", timestampMs: 1_800_000_000_000 + i, payload: { text: "padding " + i },
    }));
    const add = (label: string, events: unknown[]) => http("/v1/import/events", {
      format: "asp", provider: "claude", nativeSessionId: label, sourcePath: label, events,
    });
    assert.equal((await add("noise", noise)).importedEvents, noise.length);
    const r = search("锁");
    assert.ok(sessionIds(r.items).includes(ids.E1));
    assert.equal(r.diagnostics.ftsStrategy, "events_fts_cjk2");
    assert.equal(r.partial, false);
    const long = await add("E8", [{ type: "message.created", payload: { text: "x".repeat(65536) + "内存泄漏" } }]);
    const suffix = search("内存泄漏");
    assert.ok(sessionIds(suffix.items).includes(ids.E4));
    if (!sessionIds(suffix.items).includes(long.sessionIds[0])) {
      assert.equal(suffix.diagnostics.indexTruncated, true);
      assert.equal(suffix.partial, true);
    }
  });
  await stop();
  assert.equal(command("daemon", "status").state, "stopped");
});
