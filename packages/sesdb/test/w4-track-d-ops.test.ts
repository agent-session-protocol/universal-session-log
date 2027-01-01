import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runFastLaneSync } from "../src/fast-lane-sync.js";
import { editMemory, parseMemoryMarkdown, serializeMemoryMarkdown } from "../src/memory-editor.js";
import { manageService } from "../src/service-manager.js";
import { daemonBinaryCandidates, desktopBinaryCandidates, resolveDaemonBinary, resolveDesktopBinary } from "../src/engine.js";
import { executeCli } from "../src/cli.js";

const root = resolve(import.meta.dirname, "../../..");

test("fast-lane sync enforces its hard budget and fails open on offline peers", async () => {
  const started = Date.now();
  const timed = await runFastLaneSync({
    home: "/tmp/unused-sesdb",
    budgetMs: 25,
    peers: [{ url: "http://127.0.0.1:1", token: "x" }],
    clientFactory: () => ({ pull: () => new Promise(() => {}) }),
  });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.peersReached, 0);
  assert.ok(Date.now() - started < 500);
  const offline = await runFastLaneSync({
    home: "/tmp/unused-sesdb",
    peers: [{ url: "http://127.0.0.1:1", token: "x" }],
    clientFactory: () => ({ pull: async () => { throw new Error("offline"); } }),
  });
  assert.equal(offline.attempted, true);
  assert.equal(offline.failedPeers, 1);
  assert.equal(offline.recordsPulled, 0);
  const success = await runFastLaneSync({
    home: "/tmp/unused-sesdb",
    peers: [{ url: "http://127.0.0.1:1", token: "x" }],
    clientFactory: () => ({ pull: async () => ({ ok: true, serverMachineId: "m", encoding: "plain", batchSha256: "x", recordCount: 3, fromSeq: 0, nextFromSeq: 3, serverNextSeq: 3, hasMore: false }) }),
  });
  assert.equal(success.recordsPulled, 3);
  assert.equal(success.peersReached, 1);
});

test("mock editor round-trips YAML Markdown, validates evidence and optionally approves", async () => {
  const calls: Array<{ path: string; body?: unknown }> = [];
  const transport = {
    async local<T>(path: string, init: RequestInit = {}): Promise<T> {
      calls.push({ path, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (path.startsWith("/evidence/")) return { ok: true, seq: Number(path.split("/").at(-1)) } as T;
      if (path === "/memory/candidates") return { id: "mem-new", revision: 1 } as T;
      if (path.endsWith("/approve")) return { ok: true } as T;
      throw new Error(`unexpected ${path}`);
    },
  };
  const result = await editMemory({
    transport,
    isNew: true,
    evidence: [42, 7],
    scope: { project: "/repo" },
    content: "draft",
    approve: true,
    editFile: async path => {
      const original = parseMemoryMarkdown(await readFile(path, "utf8"));
      await writeFile(path, serializeMemoryMarkdown({ ...original, content: "数据库锁决策\nUse WAL retry." }));
    },
  });
  assert.deepEqual(result, { id: "mem-new", revision: 1 });
  assert.deepEqual(calls[0].path, "/evidence/7");
  const proposal = calls.find(call => call.path === "/memory/candidates");
  assert.deepEqual((proposal?.body as { evidenceSeqs: number[] }).evidenceSeqs, [7, 42]);
  assert.ok(calls.some(call => call.path === "/memory/mem-new/approve"));
  assert.throws(() => parseMemoryMarkdown("---\nevidenceSeqs: [x]\n---\nbody"), /evidenceSeqs/);
});

test("LaunchAgent/systemd dry runs never write, and install uses an isolated service directory", async t => {
  const home = await mkdtemp(join(tmpdir(), "sesdb-service-test-"));
  t.after(() => import("node:fs/promises").then(fs => fs.rm(home, { recursive: true, force: true })));
  const serviceDir = join(home, "launch-agents");
  const dry = await manageService({ action: "install", platform: "darwin", home, daemonHome: join(home, ".sesdb"), serviceDir, dryRun: true, daemonBinary: "/opt/sesdbd" });
  assert.match(dry.config, /KeepAlive/);
  assert.match(dry.config, /\/opt\/sesdbd/);
  assert.deepEqual(dry.commands[0].slice(0, 2), ["launchctl", "bootstrap"]);
  await assert.rejects(access(serviceDir));

  const commands: string[][] = [];
  const installed = await manageService({
    action: "install", platform: "linux", home, daemonHome: join(home, ".sesdb"), serviceDir: join(home, "systemd"), dryRun: false,
    daemonBinary: "/opt/sesdbd",
    runner: async (command, args) => { commands.push([command, ...args]); return { code: 0, stdout: "", stderr: "" }; },
  });
  assert.match(await readFile(installed.serviceFile, "utf8"), /Restart=on-failure/);
  assert.equal((await stat(installed.logDir)).mode & 0o777, 0o700);
  assert.deepEqual(commands[0], ["systemctl", "--user", "daemon-reload"]);
  const status = await manageService({ action: "status", platform: "linux", home, serviceDir: join(home, "systemd"), dryRun: true });
  assert.match(status.config, /\[Service\]/);
});

test("binary package dry-run covers five targets and install script is valid bash", () => {
  const outDir = join(tmpdir(), `sesdb-binpkg-${process.pid}`);
  const output = execFileSync(process.execPath, ["scripts/build-binary-packages.mjs", "--dry-run", "--out-dir", outDir], { cwd: root, encoding: "utf8" });
  const plan = JSON.parse(output);
  assert.deepEqual(plan.platforms.map((item: { target: string }) => item.target), ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64"]);
  assert.equal(plan.compileInvoked, false);
  assert.match(plan.homebrewFormula, /class Sesdb < Formula/);
  execFileSync("bash", ["-n", "scripts/install.sh"], { cwd: root });
});

test("daemon and desktop binary resolution honor explicit overrides and fallback order", t => {
  t.after(() => { delete process.env.SESDB_DAEMON; delete process.env.SESDB_DESKTOP; });
  process.env.SESDB_DAEMON = "/custom/sesdbd";
  process.env.SESDB_DESKTOP = "/custom/sesdb-desktop";
  assert.equal(resolveDaemonBinary(), "/custom/sesdbd");
  assert.equal(resolveDesktopBinary(), "/custom/sesdb-desktop");
  const candidates = daemonBinaryCandidates();
  assert.match(candidates.at(-1)!, /\.sesdb\/bin\/sesdbd(?:\.exe)?$/);
  assert.ok(desktopBinaryCandidates().length >= 1);
});

test("resume uses targets/writeback and service/pick/desktop are registered", async t => {
  const home = await mkdtemp(join(tmpdir(), "sesdb-resume-test-"));
  t.after(() => import("node:fs/promises").then(fs => fs.rm(home, { recursive: true, force: true })));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(home, "run"), { mode: 0o700 });
  const sessionId = "a".repeat(64);
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seen.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/v1/harnesses/targets")) { res.end(JSON.stringify({ items: [{ provider: "claude", command: "claude --resume" }] })); return; }
    if (req.url === "/v1/harnesses/writeback") {
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), { sessionId, targetProvider: "claude", includeInactive: true, overwrite: false, dryRun: false });
      res.end(JSON.stringify({ ok: true })); return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>(resolvePromise => server.listen(0, "127.0.0.1", resolvePromise));
  t.after(() => new Promise<void>(resolvePromise => server.close(() => resolvePromise())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await writeFile(join(home, "run", "daemon.json"), JSON.stringify({ apiVersion: "sesdb.local/v1", baseUrl: `http://127.0.0.1:${address.port}`, token: "a".repeat(64), pid: process.pid, startedAtMs: Date.now() }), { mode: 0o600 });
  let stdout = "";
  let stderr = "";
  const code = await executeCli(["--home", home, "resume", sessionId, "--provider", "claude"], { stdout: value => { stdout += value; }, stderr: value => { stderr += value; } });
  assert.equal(code, 0, stderr);
  assert.equal(JSON.parse(stdout).ok, true);
  const list = await executeCli(["--home", home, "resume", "--targets"], {
    stdout: value => assert.equal(JSON.parse(value).targets[0].provider, "claude"),
    stderr: value => assert.fail(value),
  });
  assert.equal(list, 0);
  assert.ok(seen.some(value => value.startsWith("GET /v1/harnesses/targets")));
  assert.ok(seen.includes("POST /v1/harnesses/writeback"));
  for (const args of [["service", "--help"], ["pick", "--help"], ["desktop", "--help"]]) {
    const result = await executeCli(args, { stdout: () => {}, stderr: () => {} });
    assert.equal(result, 0);
  }
});
