import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { zstdDecompressSync } from "node:zlib";
import { decodeZstdBytes } from "../../usl-convert/src/harnesses/zstd-raw.js";

const pkg = resolve(import.meta.dirname, "..");
const cli = join(pkg, "dist/cli.js");
const daemon = resolve(process.env.CARGO_TARGET_DIR ?? join(pkg, "../../target"), "release",
  process.platform === "win32" ? "sesdbd.exe" : "sesdbd");
const read = (path: string) => readFileSync(path, "utf8");
const run = promisify(execFile);
const marker = "数据库死锁";
const native = "wave-five";
const harnesses = "claude codex pi kimi deepseek dimagent opencode copilot devin hermes kiro zcode minimax antigravity antigravity-cli codexhost-antigravity omp ds-bot".split(" ");

function fixture(home: string, id: string, text: string, sidechain = false) {
  const dir = join(home, ".claude/projects/demo");
  mkdirSync(dir, { recursive: true });
  function lines(file: string, records: object[]) {
    writeFileSync(join(dir, file + ".jsonl"), records.map((row, i) => JSON.stringify({
      sessionId: id, cwd: "/demo", uuid: file + i, parentUuid: i ? file + (i - 1) : null,
      timestamp: new Date(Date.UTC(2026, 9, 1, 10, 0, i + (file === id ? 0 : 5))).toISOString(), ...row,
    })).join("\n") + "\n");
  }
  const user = { type: "user", message: { role: "user", content: text } };
  if (!sidechain) return lines(id, [user]);
  lines(id, [
    user,
    { type: "assistant", message: {
      role: "assistant", model: "claude-opus-4-1", id: "msg-main",
      usage: { input_tokens: 500, output_tokens: 150, cache_read_input_tokens: 250 },
      content: [{ type: "tool_use", name: "Task", id: "task-77", input: { subagent_type: "Explore", description: "审计锁机制" } }],
    } },
    { type: "progress", hookEvent: "PostToolUse", data: { type: "hook_progress", hookName: "lint-check" } },
  ]);
  const sub = { isSidechain: true, parentToolUseId: "task-77", slug: "audit-locks" };
  lines("agent-sub77", [
    { ...sub, type: "user", message: { role: "user", content: "排查锁顺序" } },
    { ...sub, type: "assistant", message: {
      id: "msg-side", role: "assistant", model: "claude-haiku-4-5",
      usage: { input_tokens: 220, output_tokens: 80, cache_read_input_tokens: 70, cache_creation_input_tokens: 30 },
      content: [{ type: "text", text: "锁顺序已检查" }],
    } },
  ]);
}

async function start(t: TestContext, home: string, bind?: string) {
  const db = join(home, ".sesdb");
  const env = { PATH: process.env.PATH, HOME: home, SESDB_HOME: db, SESDB_DAEMON: daemon, TMPDIR: home,
    ...(bind ? { SESDB_REMOTE_BIND: bind } : {}) };
  const child = spawn(daemon, [], { cwd: home, env, stdio: "ignore" });
  const exited = once(child, "exit");
  const path = join(db, "run/daemon.json");
  async function stop() {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGINT");
    await exited;
    assert.equal(child.exitCode, 0);
  }
  t.after(stop);
  for (let i = 0; i < 300 && !existsSync(path) && child.exitCode === null; i++) await delay(30);
  const descriptor = JSON.parse(read(path));
  assert.equal(descriptor.pid, child.pid);
  const url = descriptor.baseUrl;
  const session = JSON.parse((await run(process.execPath, [cli, "console"], { cwd: home, env })).stdout);
  const auth = await fetch(session.url, { redirect: "manual" });
  assert.equal(auth.status, 303);
  const cookie = auth.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  const bootstrap = await (await fetch(url + "/v1/ui/bootstrap", { headers: { cookie } })).json();
  assert.equal(bootstrap.mode, "live");
  assert.equal(bootstrap.totalHarnesses, 18);
  assert.ok(bootstrap.csrfToken);
  async function ui(action: string, body?: object, status = 200) {
    const response = await fetch(url + "/v1/ui/" + action, {
      headers: { cookie, "X-Sesdb-Ui-Csrf": bootstrap.csrfToken, "content-type": "application/json", origin: url },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10_000),
    });
    const raw = await response.text();
    assert.equal(response.status, status, action + " " + raw.slice(0, 300));
    return JSON.parse(raw);
  }
  await ui("providers/enable-batch", { mode: "explicit", providers: ["claude"] });
  await ui("providers/reconcile", {});
  async function output(args: string[], extra: NodeJS.ProcessEnv = {}) {
    const result = await run(process.execPath, [cli, ...args], { cwd: home, env: { ...env, ...extra }, timeout: 15_000 });
    assert.equal(result.stderr, "");
    return result.stdout;
  }
  const json = async (...args: string[]) => JSON.parse(await output(args));
  return { db, ui, output, json, stop, url };
}

test("W5 integrated release daemon, workbench, CLI and verified peer pull", {
  skip: existsSync(daemon) ? false : "Build the release sesdbd binary first",
  timeout: 120_000,
}, async t => {
  const home = mkdtempSync(join(tmpdir(), "sesdb-w5-"));
  fixture(home, native, "<command-name>/review</command-name> " + marker, true);
  const local = await start(t, home);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { ui, json, output } = local;
  const verified = await ui("storage/verify", { method: "scan" });
  assert.ok(verified.frameCount > 0);
  assert.equal(verified.truncationOffset, null);
  assert.equal(verified.records, undefined);
  const remote = join(home, "peer");
  mkdirSync(remote);
  const events = await ui("sql", { sql: "SELECT session_id, seq, event_type, evidence_seqs FROM events WHERE native_session_id = ?1 ORDER BY ts_ms", params: [native] });
  assert.equal(events.rows.length, 5);
  const sessionId: string = events.rows[0][0];
  const evidence = String(JSON.parse(events.rows[0][3])[0]);
  assert.match(sessionId, /^[a-f0-9]{64}$/);

  await t.test("all 18 targets write real artifacts through the CSRF bridge", async () => {
    const targets = await ui("harnesses/targets");
    assert.equal(targets.totalHarnesses, 18);
    assert.deepEqual(targets.targets.map((v: { provider: string }) => v.provider).sort(), [...harnesses].sort());
    for (const target of targets.targets) {
      assert.equal(target.supportsResumeWriteback, true);
      const name = target.provider;
      const root = join(local.db, "exports/resume", name);
      const fork = "copy-" + name;
      const body = { sessionId, targetProvider: name, targetRoot: root, forkSessionId: fork,
        includeInactive: false, installInPlace: false, overwrite: false, dryRun: false };
      const result = await ui("harnesses/writeback", body);
      assert.equal(result.targetProvider, name);
      assert.equal(result.nativeSessionId, fork);
      assert.ok(result.writtenPaths.length);
      assert.ok(result.writtenPaths.includes(result.primaryPath));
      for (const file of result.writtenPaths) {
        assert.ok(file.startsWith(root + "/"));
        assert.ok(statSync(file).size > 0);
      }
      assert.equal(result.resumeCommand, target.resumeCommandTemplate.replace("{nativeSessionId}", fork).replace("{primaryPath}", result.primaryPath));
      if (name === "claude") {
        assert.equal(result.resumeCommand, "claude --resume " + fork);
        assert.match(read(result.primaryPath), /数据库死锁/);
        assert.equal((await ui("harnesses/writeback", body, 409)).code, "already_exists");
        assert.ok((await ui("harnesses/writeback", { ...body, overwrite: true })).ok);
      } else if (name === "deepseek") {
        assert.equal(result.resumeCommand, "dsh headless --session-id " + fork);
        const bytes = readFileSync(result.primaryPath);
        assert.equal(bytes.subarray(0, 4).toString("hex"), "28b52ffd");
        assert.equal(JSON.parse(zstdDecompressSync(bytes).toString().split("\n")[0]!).version, 4);
        assert.match(Buffer.from(decodeZstdBytes(bytes)).toString(), /数据库死锁/);
      } else if (name === "kimi") {
        assert.equal(result.resumeCommand, "kimi --session " + fork);
        assert.ok(result.primaryPath.endsWith(`/${fork}/agents/main/wire.jsonl`));
        const state = JSON.parse(read(result.writtenPaths.find((p: string) => p.endsWith("/state.json"))));
        assert.equal(state.id, fork);
        assert.equal(state.version, 2);
        assert.match(read(result.primaryPath), /数据库死锁/);
      } else if (name === "opencode") {
        assert.equal(result.resumeCommand, "opencode --session " + fork);
        const sqlite = new DatabaseSync(result.primaryPath, { readOnly: true });
        try {
          assert.equal(sqlite.prepare("SELECT id FROM session WHERE id=?").get(fork)?.id, fork);
          assert.ok(sqlite.prepare("SELECT 1 FROM message WHERE session_id=?").get(fork));
        } finally { sqlite.close(); }
      }
    }
    const outPath = join(local.db, "exports/resume", "preview.jsonl");
    const plan = await ui("harnesses/writeback", { sessionId, target: "claude", outPath, dryRun: true });
    assert.equal(plan.primaryPath, outPath);
    assert.equal(existsSync(outPath), false);
    assert.equal((await ui("harnesses/writeback", { sessionId: "f".repeat(64), target: "claude" }, 404)).code, "not_found");
  });

  await t.test("native Claude sidechain, workflow, token columns and indexed plan", async () => {
    const sql = "SELECT s.model,s.input_tokens,s.output_tokens,s.cached_tokens,s.reasoning_tokens,s.duration_ms," +
      "sub.subagent_id,sub.parent_tool_call_id,sub.input_tokens,wf.kind,wa.agent_id FROM sessions s " +
      "JOIN subagents sub ON sub.session_id=s.session_id JOIN workflows wf ON wf.session_id=s.session_id " +
      "JOIN workflow_agents wa ON wa.session_id=wf.session_id AND wa.workflow_id=wf.workflow_id WHERE s.session_id=?1";
    const args = { sql, params: [sessionId] };
    const { rows } = await ui("sql", args);
    const sub = rows.find((r: unknown[]) => r[6] === "sub77" && r[9] === "slash_command");
    assert.ok(sub, JSON.stringify(rows));
    assert.ok(sub[0] && sub[1] >= 500 && sub[2] >= 150 && sub[3] >= 250 && sub[4] >= 0 && sub[5] >= 0);
    assert.equal(sub[7], "task-77");
    assert.equal(sub[8], 220);
    assert.ok(sub[10]);
    const plan = (await ui("sql-explain", args)).planNodes.map((n: { detail: string }) => n.detail).join("\n");
    assert.match(plan, /SEARCH sub USING .*idx_subagents_session_active/);
    assert.match(plan, /SEARCH wf USING .*INDEX/);
    assert.match(plan, /SEARCH wa USING .*INDEX/);
    assert.doesNotMatch(plan, /SCAN (subagents|workflows|workflow_agents|sub|wf|wa)\b/);
    t.diagnostic(plan);
  });

  await t.test("native resume, depth-bounded traversal, arrow match and CJK hybrid in both renderers", async () => {
    const result = await json("resume", sessionId, "--to", "codex");
    assert.equal(result.transport, "daemon");
    assert.equal(result.resumeCommand, "codex resume " + result.nativeSessionId);
    assert.match(read(result.primaryPath), /数据库死锁/);
    assert.equal((await json("resume", "--targets")).totalTargets, 18);
    const preview = await json("resume", sessionId.slice(0, 12), "--to", "codex", "--target-root", home,
      "--fork-id", "preview", "--no-inactive", "--overwrite", "--dry-run", "--print-cmd");
    assert.equal(preview.sessionId, sessionId);
    assert.equal(preview.printedCommand, "codex resume preview");
    assert.equal(existsSync(preview.primaryPath), false);
    assert.match(await output(["resume", sessionId, "--to", "codex", "--dry-run", "--human", "--color", "always"]), /\x1b\[.*codex resume/);
    const graph = await json("query", "from sessions | traverse subagents depth 1..3");
    assert.ok(graph.rows.some((r: { subagent_id: string }) => r.subagent_id === "sub77"));
    assert.equal((await json("query", "from sessions | traverse subagents depth 2..3")).rows.length, 0);
    const match = await json("query", 'from events | match (start where type = "message.created") -> (hook where type = "native.event") within 3');
    assert.ok(match.rows.some((r: { sessionId: string; matchedEventIds: string[] }) => r.sessionId === sessionId && r.matchedEventIds.length === 2));
    const args = ["recall", marker, "--mode", "hybrid"];
    const recall = await json(...args);
    assert.equal(recall.diagnostics.rankingMode, "hybrid_rrf_local");
    assert.ok(recall.sessions.some((s: { sessionId: string }) => s.sessionId === sessionId));
    for (const flags of [["--human"], ["--output", "pretty"]]) {
      const pretty = await output([...args, ...flags, "--color", "always"]);
      assert.match(pretty, /\x1b\[/);
      assert.match(pretty.replace(/\x1b\[[0-9;]*m/g, ""), /数据库死锁/);
    }
  });

  await t.test("EDITOR creates and revises an evidenced memory and service config stays dry", async () => {
    const editor = join(home, "editor.cjs");
    writeFileSync(editor, 'require("node:fs").appendFileSync(process.argv[2], "\\n编辑确认\\n");');
    const env = { EDITOR: '"' + process.execPath + '" "' + editor + '"' };
    const draft = JSON.parse(await output(["memory", "edit", "--new", "--evidence", evidence, "--content", "草稿"], env));
    assert.equal(draft.revision, 1);
    assert.match(draft.content, /编辑确认/);
    const revised = JSON.parse(await output(["memory", "edit", draft.id, "--approve"], env));
    assert.equal(revised.revision, 2);
    const approved = await json("memory", "get", draft.id);
    assert.equal(approved.revision, 3);
    assert.equal(approved.status, "approved");
    assert.equal(approved.content.match(/编辑确认/g).length, 2);
    const { token } = JSON.parse(read(join(local.db, "run/daemon.json")));
    const stale = await fetch(local.url + "/memory/" + draft.id + "/revisions", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: 1, content: "stale edit", scope: {}, evidenceSeqs: [Number(evidence)] }),
    });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "revision_conflict");
    assert.equal((await json("memory", "get", draft.id)).revision, 3);
    const config = await json("service", "print-config", "--dry-run");
    assert.match(config.config, /sesdbd/);
    assert.equal(existsSync(config.serviceFile), false);
  });

  await t.test("two daemons advance a verified cursor once per delta and fail open offline", async t => {
    const socket = createServer();
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const address = socket.address();
    assert.ok(address && typeof address === "object");
    const bind = "127.0.0.1:" + address.port;
    socket.close();
    await once(socket, "close");
    const token = randomBytes(32).toString("hex");
    const authDir = join(remote, ".sesdb/remote");
    mkdirSync(authDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({ tokenHashes: [createHash("sha256").update(token).digest("hex")] }), { mode: 0o600 });
    fixture(remote, "first", "firstwavepeer");
    const peer = await start(t, remote, bind);
    const url = "http://" + bind;
    const pull = async (term: string) => JSON.parse(await output(["recall", term, "--sync"], {
      SESDB_REMOTE_URL: url, SESDB_REMOTE_TOKEN: token,
    }));
    const first = await pull("firstwavepeer");
    assert.equal(first.sync.peersReached, 1, JSON.stringify(first.sync));
    assert.ok(first.sync.recordsPulled > 0 && first.sessions.length);
    const cursor = async () => (await ui("remote/status")).pullCursors[url];
    const before = await cursor();
    assert.equal((await pull("firstwavepeer")).sync.recordsPulled, 0);
    assert.equal(await cursor(), before);
    fixture(remote, "second", "secondwavepeer");
    await peer.ui("providers/reconcile", {});
    const next = await pull("secondwavepeer");
    const after = await cursor();
    assert.ok(next.sessions.length && next.sync.recordsPulled > 0 && after > before);
    assert.equal(next.sync.recordsPulled, after - before);
    await peer.stop();
    const started = performance.now();
    const offline = await pull("firstwavepeer");
    const elapsed = performance.now() - started;
    assert.equal(offline.sync.failedPeers, 1);
    assert.equal(offline.sync.recordsPulled, 0);
    assert.ok(offline.sessions.length);
    assert.ok(elapsed < 1500);
    assert.equal(await cursor(), after);
    t.diagnostic("cursor 0 -> " + before + " -> " + before + " -> " + after + ", offline CLI " + elapsed.toFixed(1) + " ms");
  });
});
