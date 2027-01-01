import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import vm from "node:vm";
import { buildHarnessBundle } from "../../usl-convert/src/harnesses/bundle-builder.js";
import {
  HARNESS_RESUME_TARGETS, HarnessCollisionError, HarnessPathSecurityError,
  buildHarnessResumeCommand, decodeZstdBytes, parseHarnessPathToBundle, writebackBundleToHarness,
} from "../../usl-convert/src/harnesses/index.js";
import { buildLaunchAgentPlist, buildSystemdUnit, manageService } from "../src/service-manager.js";
import { formatPretty } from "../src/tui-format.js";
import { PickerController, PickerInput } from "../src/tui-picker.js";
import { RemoteSyncClient } from "../src/remote-client.js";
import { loadAutoSyncConfiguration, runFastLaneSync } from "../src/fast-lane-sync.js";

const repo = resolve(import.meta.dirname, "../../..");
const targetDir = resolve(process.env.CARGO_TARGET_DIR ?? join(repo, "target"));
const binary = process.platform === "win32" ? "sesdbd.exe" : "sesdbd";
// CI builds the release daemon. Local integration tests can also use a debug build.
const release = join(targetDir, "release", binary);
const daemon = existsSync(release) ? release : join(targetDir, "debug", binary);
const read = (file: string) => readFileSync(file, "utf8");
function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "sesdb-w6b-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const first = "请排查数据库死锁问题并修复索引配置🧭🔐ＡＢＣ全角";
const last = "已补充全量回归测试，所有断言通过。";
const inactive = "已回滚分支上的草稿方案记录";
const result = "SEARCH subagents USING INDEX idx_subagents_session_active 结果🧭Ａ";
const call = "tc-bash-1";
const signature = "sig_opaque_claude_thinking_v4_998877";
const encrypted = "enc_opaque_codex_reasoning_v4_112233";
const bundle = buildHarnessBundle({
  provider: "claude", nativeSessionId: "rich-w6b", cwd: "/workspace/demo", createdAt: 1760000000000,
  sourceArtifacts: [{ bytes: "fixture", logicalPath: "test.jsonl", role: "session-log" }],
  messages: [
    { role: "user", timestamp: 1760000001000, blocks: [{ type: "text", text: first }] },
    { role: "assistant", timestamp: 1760000002000, blocks: [
      { type: "thinking", text: "分析", signature },
      { type: "unknown", nativeType: "codex.encrypted_reasoning", value: { encrypted_content: encrypted } },
      { type: "text", text: "已定位并发写入导致的锁争用" },
      { type: "tool-call", name: "bash", toolCallId: call, arguments: { command: "EXPLAIN QUERY PLAN SELECT 1" } },
    ] },
    { role: "tool", timestamp: 1760000003000, toolCallId: call, toolName: "bash", blocks: [
      { type: "tool-result", toolCallId: call, toolResultId: "result:" + call, content: result, isError: false },
    ] },
    { role: "assistant", timestamp: 1760000004000, inactive: true, blocks: [{ type: "text", text: inactive }] },
    { role: "assistant", timestamp: 1760000005000, blocks: [{ type: "text", text: last }] },
  ],
});

function privateMode(file: string) {
  if (process.platform === "win32") return;
  assert.equal(statSync(file).mode & 0o777, 0o600, file);
  assert.equal(statSync(dirname(file)).mode & 0o777, 0o700, dirname(file));
}

test("W6B 18 × 2 native cross-engine exchange and target parity", { timeout: 630_000 }, async t => {
  const root = scratch(t);
  const exports = new Map();
  assert.equal(HARNESS_RESUME_TARGETS.length, 18);
  for (const spec of HARNESS_RESUME_TARGETS) {
    const options = { forkSessionId: "fixed-" + spec.provider, targetRoot: join(root, "ts", spec.provider) };
    const materialized = writebackBundleToHarness(bundle, spec.provider, options);
    exports.set(spec.provider, materialized);
    materialized.writtenPaths.forEach(privateMode);
    assert.throws(() => writebackBundleToHarness(bundle, spec.provider, options), HarnessCollisionError);
  }
  // Only the engine integration test accepts this exchange directory. Keep FUSE out of the TS job.
  execFileSync("cargo", ["test", "-p", "sesdb-engine", "--test", "w4_harness_writeback_projections",
    "w6b_cross_engine_exchange", "--", "--exact"], {
    cwd: repo, stdio: "inherit", env: { ...process.env, SESDB_TEST_INTEROP_DIR: root }, timeout: 600_000,
  });
  const { targets, results } = JSON.parse(read(join(root, "receipts.json")));
  assert.equal(targets.length, 18);
  assert.equal(results.length, 18);
  for (const spec of HARNESS_RESUME_TARGETS) {
    const name = spec.provider;
    const { receipt, events } = results.find((r: any) => r.receipt.targetProvider === name);
    const target = targets.find((r: any) => r.provider === name);
    const offline = exports.get(name);
    await t.test("Rust → TS " + name, () => {
      for (const key of ["provider", "aliases", "storageKind", "resumeCommandTemplate", "resumeArgvTemplate",
        "supportsOpaqueContinuation", "opaqueFields", "supportsInactiveBranches"] as const) {
        assert.deepEqual(target[key], spec[key], name + " " + key);
      }
      const resume = buildHarnessResumeCommand(name, { nativeSessionId: receipt.nativeSessionId, targetPath: receipt.primaryPath });
      assert.deepEqual(receipt.resumeArgv, resume.argv);
      assert.equal(receipt.resumeCommand, resume.command);
      receipt.writtenPaths.forEach(privateMode);
      const path = spec.storageKind === "multi-artifact" ? dirname(receipt.primaryPath) : receipt.primaryPath;
      const parsed = parseHarnessPathToBundle(path, { provider: name, sessionId: receipt.nativeSessionId });
      const messages = parsed.pivot.messages;
      assert.ok(messages.length > 0);
      const blocks = messages.flatMap(m => m.blocks);
      const text = blocks.filter(b => b.type === "text").map(b => b.text).join("\n");
      for (const marker of [first, "已定位并发写入导致的锁争用", last]) assert.ok(text.includes(marker), name + " " + marker);
      if (name === "kimi") {
        assert.equal(messages.length, receipt.eventCount + 1); // separate tool.call
        assert.equal(messages[0]!.role, "user");
        assert.ok(text.startsWith(first) && text.endsWith(last));
      }
      assert.ok(blocks.some(b => b.type === "tool-call" && b.toolCallId === call && b.name === "bash"
        && JSON.stringify(b.arguments).includes("EXPLAIN QUERY PLAN SELECT 1")), name + " tool call");
      assert.ok(messages.some(m => (m.toolCallId === call || m.blocks.some(b => b.type === "tool-result" && b.toolCallId === call))
        && JSON.stringify(m.blocks).includes(result)), name + " paired output");
      if (spec.opaqueFields.includes("thinking.signature")) assert.ok(blocks.some(b => b.type === "thinking" && b.signature === signature), name + " signature");
      if (spec.opaqueFields.includes("encrypted_content")) assert.ok(blocks.some(b => b.type === "unknown" && (b.value as any)?.encrypted_content === encrypted), name + " encrypted");
      if (spec.supportsInactiveBranches) {
        assert.ok(parsed.evidence.some(e => {
          const m = (e.payload as any).message;
          return m?.details?.visibility === "inactive" && JSON.stringify(m.content).includes(inactive);
        }), name + " inactive");
      } else assert.match(receipt.loss.join(" "), /inactive/);
    });
    await t.test("TS → Rust " + name, () => {
      const messages = events.filter((e: any) => e.type?.startsWith("message.") || e.type?.startsWith("tool."));
      assert.ok(messages.length > 0, name + " no message events");
      const dump = JSON.stringify(events);
      const paired = (marker: string) => events.some((event: any) => {
        const row = JSON.stringify(event);
        return row.includes(call) && row.includes(marker);
      });
      assert.ok(paired("EXPLAIN QUERY PLAN SELECT 1") && paired(result), name + " paired tool events");
      for (const marker of [first, "已定位并发写入导致的锁争用", last, call, "EXPLAIN QUERY PLAN SELECT 1", result]) {
        assert.ok(dump.includes(marker), name + " " + marker);
      }
      if (spec.opaqueFields.includes("thinking.signature")) assert.ok(dump.includes(signature), name + " signature");
      if (spec.opaqueFields.includes("encrypted_content")) assert.ok(dump.includes(encrypted), name + " encrypted");
      if (spec.supportsInactiveBranches) {
        assert.ok(events.some((e: any) => e.visibility === "inactive" && JSON.stringify(e).includes(inactive)), name + " inactive");
      } else assert.match(offline.loss.join(" "), /inactive/);
    });
  }
});

test("Kimi wire layouts, DSH envelopes and CodexHost signature variants remain readable", t => {
  const root = scratch(t);
  const lines = (...events: object[]) => events.map(e => JSON.stringify(e)).join("\n") + "\n";
  for (const dotted of [true, false]) {
    const path = join(root, dotted ? "dots" : "underscores");
    const wire = join(path, dotted ? "agents/main" : ".", "wire.jsonl");
    mkdirSync(dirname(wire), { recursive: true });
    const event = (name: string) => dotted ? name : name.replace(".", "_");
    writeFileSync(wire, lines(
      { type: event("system.message"), text: "系统" },
      { type: event("user.message"), text: first },
      { type: event("assistant.message"), text: last },
      { type: event("tool.call"), call_id: call, name: "bash", arguments: { command: "test" } },
      { type: event("tool.result"), call_id: call, [dotted ? "result" : "output"]: result, is_error: true },
    ));
    const messages = parseHarnessPathToBundle(path).pivot.messages;
    assert.deepEqual(messages.map(m => m.role), ["system", "user", "assistant", "assistant", "tool"]);
    const reply = messages.at(-1)!.blocks[0]!;
    assert.ok(reply.type === "tool-result" && reply.content === result && reply.isError && reply.toolCallId === call);

    const file = join(root, dotted ? "data.jsonl" : "body.jsonl");
    const key = dotted ? "data" : "body";
    writeFileSync(file, lines(
      { type: "session", id: "test" },
      { type: "user/message", [key]: { text: first } },
      { type: "tool/call", [key]: { call_id: call, name: "bash" } },
      { type: "tool/result", [key]: { call_id: call, result, is_error: true } },
    ));
    const dsh = parseHarnessPathToBundle(file, { provider: "deepseek" }).pivot.messages;
    assert.deepEqual(dsh[0]!.blocks, [{ type: "text", text: first }]);
    const output = dsh.at(-1)!.blocks[0]!;
    assert.ok(output.type === "tool-result" && output.content === result && output.isError && output.toolCallId === call);

    writeFileSync(file, lines({
      role: "assistant", text: last, encrypted_content: encrypted,
      ...(dotted ? { thoughtSignature: signature } : { thinking: { signature } }),
    }));
    const blocks = parseHarnessPathToBundle(file, { provider: "codexhost" }).pivot.messages[0]!.blocks;
    assert.ok(blocks.some(b => b.type === "thinking" && b.signature === signature));
    assert.ok(blocks.some(b => b.type === "unknown" && (b.value as any)?.encrypted_content === encrypted));
  }
});

test("writeback rejects traversal, links, explicit collisions and publishes private files", t => {
  const root = scratch(t);
  const outPath = join(root, "dest.jsonl");
  const dest = { targetRoot: root, outPath };
  assert.throws(() => writebackBundleToHarness(bundle, "pi", { targetRoot: root + "/../escape" }), HarnessPathSecurityError);
  assert.throws(() => writebackBundleToHarness(bundle, "pi", { targetRoot: join(root,"sub"), outPath }), HarnessPathSecurityError);
  if (process.platform !== "win32") {
    symlinkSync(tmpdir(), join(root, "link"));
    symlinkSync("missing", join(root, "dangling"));
    for (const name of ["pi", "opencode"]) {
      assert.throws(() => writebackBundleToHarness(bundle, name, { targetRoot: join(root, "link") }), HarnessPathSecurityError);
      assert.throws(() => writebackBundleToHarness(bundle, name, { outPath: join(root, "dangling"), overwrite: true }), HarnessPathSecurityError);
    }
  }
  writebackBundleToHarness(bundle, "pi", dest);
  privateMode(outPath);
  const initial = statSync(outPath).ino;
  assert.throws(() => writebackBundleToHarness(bundle, "pi", dest), HarnessCollisionError);
  writebackBundleToHarness(bundle, "pi", { ...dest, overwrite: true });
  assert.notEqual(statSync(outPath).ino, initial);
  privateMode(outPath);
  assert.ok(!readdirSync(root).some(n => n.startsWith(".usl-tmp-")));
  const options = { nativeSessionId: "explicit", targetRoot: root };
  writebackBundleToHarness(bundle, "claude", options);
  assert.throws(() => writebackBundleToHarness(bundle, "claude", options), HarnessCollisionError);
});

test("daemon UI owner exchange, sandbox boundaries, atomic collisions and POSIX argv", async t => {
  const home = mkdtempSync(join(tmpdir(), "sesdb-w6b-owner-"));
  const env = { PATH: process.env.PATH, HOME: home, SESDB_HOME: home, TMPDIR: home };
  const child = spawn(daemon, [], { env, cwd: home, stdio: ["ignore", "ignore", "inherit"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGINT");
    await exited;
    rmSync(home, { recursive: true, force: true });
  });
  const descriptor = join(home, "run/daemon.json");
  for (let i = 0; i < 500 && child.exitCode === null && !existsSync(descriptor); i++) await delay(25);
  const { baseUrl, token } = JSON.parse(read(descriptor));
  if (process.platform !== "win32") assert.equal(statSync(descriptor).mode & 0o777, 0o600);
  const owner = { authorization: "Bearer " + token };
  const request = (path: string, headers: Record<string,string> = {}, body?: object) =>
    fetch(baseUrl + path, { headers: { "content-type": "application/json", ...headers }, redirect: "manual",
      ...(body ? { method:"POST", body:JSON.stringify(body) } : {}) });
  const bootstrap = "/v1/ui/bootstrap";
  for (const headers of [{}, { authorization:"Bearer invalid" }, { cookie:"sesdb_read=invalid" }] as Record<string,string>[]) {
    assert.ok([401,403].includes((await request(bootstrap, headers)).status));
  }
  assert.equal((await request(bootstrap, owner)).status, 200);
  const session = await (await request("/browser-session", owner, {})).json();
  const login = await fetch(session.url, { redirect: "manual" });
  assert.equal(login.status, 303);
  assert.equal((await fetch(session.url, { redirect: "manual" })).status, 401);
  assert.equal(login.headers.get("location"), "/console");
  assert.match(await (await request("/console")).text(), /id="usl-interop-engine"/);
  const set = login.headers.getSetCookie();
  const uiCookie = set.find(c => c.startsWith("sesdb_ui_"))!;
  assert.match(uiCookie, /HttpOnly; SameSite=Strict; Path=\/v1\/ui/);
  assert.equal((await request(bootstrap, {cookie:set.find(c => c.startsWith("sesdb_read="))!.split(";")[0]!})).status,403);
  const cookie = uiCookie.split(";")[0]!;
  const { csrfToken } = await (await request(bootstrap, {cookie})).json();
  assert.ok(csrfToken);
  const ui = (path: string, body?: object) => request("/v1/ui/"+path, {cookie,"X-Sesdb-Ui-Csrf":csrfToken},body);
  const { targets } = await (await ui("harnesses/targets")).json();
  assert.equal(targets.length, 18);
  for (const spec of HARNESS_RESUME_TARGETS) {
    const target = targets.find((r: any) => r.provider === spec.provider);
    for (const key of ["provider","aliases","storageKind","resumeCommandTemplate","resumeArgvTemplate","supportsOpaqueContinuation","opaqueFields","supportsInactiveBranches"] as const) {
      assert.deepEqual(target[key], spec[key], spec.provider + " " + key);
    }
  }
  for (const table of ["main.subagents","main.workflows","main.workflow_agents","session_usage","source_dirs","event_blocks","providers","event_types"]) {
    for (const columns of ["*", "count(*)"]) {
      const r = await ui("sql", { sql:"SELECT "+columns+" FROM "+table });
      assert.equal(r.status, 403, table);
      assert.equal((await r.json()).layer,"c_authorizer");
    }
  }
  for (const sql of ["SELECT count(*) FROM main.events WHERE active=1", "SELECT count(*) FROM sessions"]) {
    assert.equal((await ui("sql",{sql})).status,200);
    assert.equal((await ui("sql-explain",{sql:"-- plan\n /* keep */ EXPLAIN QUERY PLAN "+sql})).status,200);
  }
  const seed = await (await request("/v1/import/events", owner, {
    format:"asp",provider:"codex",project:"fixture",nativeSessionId:"w6b",
    events:[{type:"message.user",timestampMs:1700000000000,payload:{text:first}}],
  })).json();
  const args = {sessionId:seed.sessionIds[0],targetProvider:"pi",forkSessionId:"w6bfixed"};
  for (const key of ["targetRoot","outPath"]) {
    assert.equal((await ui("harnesses/writeback",{...args,[key]:join(home,"outside")})).status,403);
  }
  assert.equal((await ui("harnesses/writeback",{...args,installInPlace:true,dryRun:true})).status,200);
  const write = (body: object) => request("/v1/harnesses/writeback",owner,{...args,...body});
  for (const targetProvider of ["pi","dimagent"]) {
    // Each round creates a fresh target, including a new SQLite journal.
    for (let round = 0; round < 12; round++) {
      const forkSessionId = args.forkSessionId + round;
      const results = await Promise.all(Array.from({length:5}, () => write({targetProvider, forkSessionId})));
      assert.deepEqual(results.map(r=>r.status).sort(), [200,409,409,409,409], targetProvider + " round " + round);
      for (const r of results) if (r.status===409) assert.equal((await r.json()).code,"already_exists");
    }
  }
  if (process.platform === "win32") return;
  const outPath = join(home, "a>b<c `echo ignored`\n*? ' $ \\ 路径🧭");
  const online = await (await write({ outPath, dryRun:true })).json();
  const offline = writebackBundleToHarness(bundle,"pi",{outPath,dryRun:true});
  assert.deepEqual(online.resumeArgv, offline.resume.argv);
  assert.equal(online.resumeCommand, offline.resume.command);
  writeFileSync(join(home, "pi"), "#!/bin/sh\nprintf '%s\\0' \"$@\"\n", {mode:0o700});
  const stdout = execFileSync("/bin/sh",["-c",online.resumeCommand],{cwd:home,env:{PATH:home},encoding:"utf8"});
  assert.deepEqual(stdout.split("\0"),["--session",outPath,""]);
});

test("status and uninstall work without SESDB_DAEMON or a daemon on PATH", async t => {
  const home = scratch(t);
  const { SESDB_DAEMON, PATH } = process.env;
  t.after(() => {
    if (SESDB_DAEMON === undefined) delete process.env.SESDB_DAEMON;
    else process.env.SESDB_DAEMON = SESDB_DAEMON;
    if (PATH === undefined) delete process.env.PATH;
    else process.env.PATH = PATH;
  });
  delete process.env.SESDB_DAEMON;
  process.env.PATH = home;
  const runner = async () => ({ code: 0, stdout: "active", stderr: "" });
  for (const platform of ["linux", "darwin"] as const) {
    const options = { platform, home, serviceDir: home, runner };
    const missing = await manageService({ ...options, action: "status" });
    assert.equal(missing.state, "not_installed");
    writeFileSync(missing.serviceFile, "installed config");
    const status = await manageService({ ...options, action: "status" });
    assert.equal(status.state, "running");
    assert.equal(status.config, "installed config");
    assert.equal((await manageService({ ...options, action: "uninstall" })).changed, true);
    assert.ok(!existsSync(missing.serviceFile));
    assert.equal((await manageService({ ...options, action: "uninstall" })).changed, false);
    for (const action of ["status", "uninstall"] as const) {
      for (const key of ["serviceDir", "daemonHome", "logDir"]) {
        for (const value of ["./evil", "/tmp/\n"]) {
          await assert.rejects(manageService({ ...options, action, [key]: value, dryRun: true }), /Service paths/);
        }
      }
    }
  }
});

test("systemd and launchd service paths are absolute, escaped and single-line", async () => {
  const options = {daemonBinary:'/opt/path "x"\\%h',daemonHome:"/var/space %u",logDir:"/var/ses db"};
  const config = buildSystemdUnit(options);
  assert.ok(config.includes('Environment="SESDB_HOME=/var/space %%u"'));
  assert.ok(config.includes('ExecStart="/opt/path \\"x\\"\\\\%%h"'));
  assert.ok(config.includes('StandardOutput=append:"/var/ses db/sesdbd.stdout.log"'));
  assert.ok(buildLaunchAgentPlist({...options,daemonBinary:'/opt/<&"%h'}).includes('/opt/&lt;&amp;&quot;%h'));
  for (const value of ["relative","./evil","../evil","/tmp/\0","/tmp/\n","/tmp/\r","/tmp/\t","/tmp/\x7f"]) {
    for (const action of ["install", "print-config"] as const) {
      await assert.rejects(manageService({ ...options, action, daemonBinary: value, dryRun: true }), /Service paths/);
    }
    for (const key of Object.keys(options)) {
      assert.throws(() => buildSystemdUnit({...options,[key]:value}));
      assert.throws(() => buildLaunchAgentPlist({...options,[key]:value}));
    }
  }
});

test("Zstd caps frame content sizes, windows and aggregate RLE before inflation", () => {
  const magic = [0x28,0xb5,0x2f,0xfd];
  assert.throws(() => decodeZstdBytes(Uint8Array.from([...magic,0xa0,1,0,0,4,1,0,0])),/64 MiB/);
  const frame = [...magic,0xa0,1,0,0,2,1,0,0];
  assert.throws(() => decodeZstdBytes(Uint8Array.from([...frame,...frame])),/64 MiB/);
  const blocks = Array.from({length:513},(_,i)=>[i===512?3:2,0,16,65]).flat();
  assert.throws(() => decodeZstdBytes(Uint8Array.from([...magic,0,56,...blocks])),/64 MiB/);
  assert.throws(() => decodeZstdBytes(Uint8Array.from([...magic,0,144,1,0,0])),/64 MiB/);
});

test("offline recall and terminal spans preserve UTF-16 boundaries after folding and whitespace", () => {
  const html = read(join(repo,"packages/sesdb/console/index.html"));
  const world: any = { TextEncoder };
  world.window = world;
  vm.createContext(world);
  for (const id of ["usl-interop-engine","sesdb-viewer-kit"]) {
    vm.runInContext(html.split('<script id="'+id+'">')[1]!.split("</script>")[0]!,world);
  }
  world.K = world.SesdbViewerKit;
  const corpus = "ﬀ".repeat(40)+"🧭🔐"+"x".repeat(29)+"锁定"+"z".repeat(237)+"🧭";
  world.S = {entries:[{turns:[{_corpus:corpus}]}],memories:[]};
  const source = html.slice(html.indexOf("  function localRecall("),html.indexOf("  function spotlight("));
  const snippet = vm.runInContext(source + '\nlocalRecall("锁定",{})[0].text',world);
  assert.equal(snippet,corpus.slice(3));
  assert.doesNotMatch(snippet,/[\uD800-\uDFFF]/u);
  for (const text of ["A  🧭锁定"," \t A \n 🧭锁定   "]) {
    const start = text.indexOf("锁定");
    const pretty = formatPretty([{snippet:text,spans:[{start,end:start+2}]}],"search",{color:"always",env:{}});
    assert.ok(pretty.includes("A 🧭\x1b[7m锁定\x1b[0m"),pretty);
  }
});

test("picker parses pasted runs and split CSI, wraps without dropping characters and handles empty ranges", () => {
  const controller = new PickerController([{sessionId:"abc",title:"abc",snippet:"a".repeat(100)}],{width:76,height:24});
  const preview = controller.render().text.split("\n").map(l=>l.split("│ ")[1]).filter(s => s && /^a+…?$/.test(s)).join("").replaceAll("…","");
  assert.equal(preview,"a".repeat(100));
  const input = new PickerInput(controller);
  input.feed("abc\x1b[");
  input.feed("A🧭");
  assert.equal(controller.query,"abc🧭");
  assert.match(controller.render().text,/0\/1  0-0/);
  input.feed("\x7f");
  assert.equal(controller.query,"abc");
});

test("remote GET and POST disallow redirects and broad config permissions warn", async t => {
  const home = scratch(t);
  const redirects: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    redirects.push(init.redirect);
    return Response.json({ok:true, records:[], recordCount:0});
  });
  const client = new RemoteSyncClient({remoteUrl:"http://127.0.0.1:4599", token:"fixture", home});
  await client.status();
  await client.pull();
  assert.deepEqual(redirects, ["error","error"]);
  if (process.platform !== "win32") {
    const path = join(home,"config.json");
    writeFileSync(path, JSON.stringify({remote:{peers:[{url:"http://127.0.0.1",token:"fixture"}]}}));
    const {chmodSync} = await import("node:fs");
    chmodSync(path,0o644);
    const warnings: string[] = [];
    t.mock.method(process, "emitWarning", (warning: string) => warnings.push(warning));
    await loadAutoSyncConfiguration(home);
    chmodSync(path,0o600);
    await loadAutoSyncConfiguration(home);
    assert.equal(warnings.length,1);
    assert.match(warnings[0]!,/0600/);
    assert.doesNotMatch(warnings[0]!,/fixture/);
  }
});

test("fast lane errors redact peer credentials and URL userinfo", async t => {
  const sync = await runFastLaneSync({home:scratch(t),peers:[{url:"http://127.0.0.1",token:"private-token"}],
    async pullPeer(){throw new Error("http://user:pass@localhost/a Bearer private-token token=other-secret");}});
  assert.doesNotMatch(JSON.stringify(sync.errors),/user:pass|private-token|other-secret/);
});

test("distribution checksums match install assets and daemon help exits immediately", t => {
  const root = scratch(t);
  for (const flag of ["--help","-h","--version","-V"]) {
    const r = spawnSync(daemon,[flag],{timeout:3000,env:{SESDB_HOME:root},encoding:"utf8"});
    assert.equal(r.status,0);
    assert.match(r.stdout,/sesdbd/);
  }
  assert.ok(!existsSync(join(root,"run/daemon.json")));
  const script = join(repo,"scripts/build-binary-packages.mjs");
  const out = join(root,"out");
  const plan = JSON.parse(execFileSync(process.execPath,[script,"--dry-run","--out-dir",out],{encoding:"utf8"}));
  for (const {target} of plan.platforms) {
    mkdirSync(join(root,target));
    writeFileSync(join(root,target,target.startsWith("win")?"sesdbd.exe":"sesdbd"),target);
  }
  execFileSync(process.execPath,[script,"--binary-dir",root,"--out-dir",out]);
  const sums = JSON.parse(read(join(out,"SHA256SUMS.json")));
  const lines = read(join(out,"SHA256SUMS")).trim().split("\n");
  assert.equal(lines.length,5);
  for (const line of lines) {
    const [digest,file] = line.split("  ");
    assert.equal(sums[file!],digest);
    assert.equal(createHash("sha256").update(readFileSync(join(out,file!))).digest("hex"),digest);
  }
  const install = read(join(repo,"scripts/install.sh"));
  assert.equal(install.match(/curl --proto '=https' --tlsv1\.2/g)?.length,2);
  assert.match(install,/\/SHA256SUMS"/);
});
