import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { EXIT_CODE } from "../src/cli-registry.js";
import { SesdbRpcError } from "../src/engine.js";
import {
  executeResumeCommand,
  listResumeTargets,
  type ResumeDaemonTransport,
} from "../src/resume-cli.js";

/** Build a rich Claude Code JSONL sample with thinking.signature, tool chain, CJK, and sidechain. */
function makeClaudeSample(sessionId = "w4-cli-sample-1"): string {
  return (
    [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        sessionId,
        cwd: "/workspace/中文测试",
        isSidechain: false,
        timestamp: "2026-09-11T10:00:00.000Z",
        message: { role: "user", content: "检查 sesdb resume 离线与在线写回" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        sessionId,
        cwd: "/workspace/中文测试",
        isSidechain: false,
        timestamp: "2026-09-11T10:00:01.000Z",
        message: {
          id: "msg_w4_1",
          role: "assistant",
          model: "claude-opus-4-6",
          stop_reason: "tool_use",
          usage: { input_tokens: 120, output_tokens: 45 },
          content: [
            { type: "thinking", thinking: "核对 18 家目标格式", signature: "sig_resume_cli_001" },
            { type: "text", text: "正在执行检查" },
            { type: "tool_use", id: "tool_1", name: "Bash", input: { command: "echo ok" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "tr1",
        parentUuid: "a1",
        sessionId,
        cwd: "/workspace/中文测试",
        isSidechain: false,
        timestamp: "2026-09-11T10:00:02.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool_1", content: "ok\n验证通过", is_error: false }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a2",
        parentUuid: "tr1",
        sessionId,
        cwd: "/workspace/中文测试",
        isSidechain: false,
        timestamp: "2026-09-11T10:00:03.000Z",
        message: {
          id: "msg_w4_2",
          role: "assistant",
          model: "claude-opus-4-6",
          stop_reason: "end_turn",
          usage: { input_tokens: 180, output_tokens: 30 },
          content: [{ type: "text", text: "写回检查全部通过。" }],
        },
      }),
    ].join("\n") + "\n"
  );
}

interface UslConvertTestApi {
  importClaudeSession(text: string): { bundle: unknown };
  convertTrace(input: unknown, opts: { from: string; to: string; profile: string }): { text: string };
  splitZstdFrames(bytes: Uint8Array): Uint8Array[];
  decodeZstdBytes(bytes: Uint8Array): Uint8Array;
}

async function loadUslConvert(): Promise<UslConvertTestApi> {
  const candidate = resolve(import.meta.dirname, "../../usl-convert/src/index.ts");
  return (await import(pathToFileURL(candidate).href)) as unknown as UslConvertTestApi;
}

/** Build a valid USF v1 JSON trace for offline `--from-file` testing. */
async function makeUsfTraceText(claudeSamplePath: string): Promise<string> {
  const usl = await loadUslConvert();
  const bundle = usl.importClaudeSession(readFileSync(claudeSamplePath, "utf8")).bundle;
  return usl.convertTrace(bundle, { from: "asp", to: "usf", profile: "local" }).text;
}

// ---------------------------------------------------------------------------
// 1. Online daemon frozen contract: GET /v1/harnesses/targets + POST /v1/harnesses/writeback
// ---------------------------------------------------------------------------

test("online contract: listResumeTargets calls GET /v1/harnesses/targets and falls back on 404/unsupported_capability", async () => {
  const seen: string[] = [];
  const onlineDaemon: ResumeDaemonTransport = {
    async local<T>(path: string): Promise<T> {
      seen.push(path);
      return {
        targets: [
          {
            provider: "claude",
            displayName: "Claude Code",
            aliases: ["claude-code"],
            storageKind: "jsonl",
            supportsSqliteMode: false,
            supportsZstdMode: false,
            supportsInactiveBranches: false,
            supportsOpaqueContinuation: true,
            opaqueFields: ["thinking.signature"],
            defaultInstallRoot: "~/.claude/projects",
            defaultArtifactPattern: "<cwd>/<sessionId>.jsonl",
            resumeCommandTemplate: "claude --resume {nativeSessionId}",
            resumeArgvTemplate: ["claude", "--resume", "{nativeSessionId}"],
          },
        ],
      } as T;
    },
  };

  const resOnline = await listResumeTargets(onlineDaemon);
  assert.equal(resOnline.ok, true);
  assert.equal(resOnline.exitCode, EXIT_CODE.OK);
  assert.equal(resOnline.transport, "daemon");
  assert.equal(resOnline.totalTargets, 1);
  assert.deepEqual(seen, ["/v1/harnesses/targets"]);

  // 404 fallback -> offline 18 targets
  const oldDaemon: ResumeDaemonTransport = {
    async local(): Promise<never> {
      throw new SesdbRpcError({
        code: "not_found",
        message: "HTTP 404",
        retryable: false,
        status: 404,
      });
    },
  };
  const resFallback = await listResumeTargets(oldDaemon);
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.transport, "offline-fallback");
  assert.equal(resFallback.totalTargets, 18);

  // Offline (no daemon) -> 18 targets
  const resOffline = await listResumeTargets();
  assert.equal(resOffline.transport, "offline");
  assert.equal(resOffline.totalTargets, 18);

  // 500 server error must NOT be silently swallowed
  const brokenDaemon: ResumeDaemonTransport = {
    async local(): Promise<never> {
      throw new SesdbRpcError({
        code: "internal_error",
        message: "HTTP 500",
        retryable: false,
        status: 500,
      });
    },
  };
  await assert.rejects(() => listResumeTargets(brokenDaemon), /HTTP 500/);
});

test("online contract: executeResumeCommand posts frozen body to POST /v1/harnesses/writeback and handles --print-cmd", async () => {
  const captured: Array<{ path: string; method?: string; body?: Record<string, unknown> }> = [];
  const mockDaemon: ResumeDaemonTransport = {
    async local<T>(path: string, init?: RequestInit): Promise<T> {
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      captured.push({ path, method: init?.method, body: parsedBody });
      return {
        ok: true,
        targetProvider: parsedBody?.targetProvider,
        nativeSessionId: parsedBody?.forkSessionId ?? "forked-99",
        primaryPath: "/tmp/out/forked-99.jsonl",
        writtenPaths: ["/tmp/out/forked-99.jsonl"],
        resumeCommand: "codex resume forked-99",
        resumeArgv: ["codex", "resume", "forked-99"],
        dryRun: Boolean(parsedBody?.dryRun),
        overwritten: Boolean(parsedBody?.overwrite),
        loss: [],
        warnings: [],
      } as T;
    },
  };

  const result = await executeResumeCommand(
    [
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "--to",
      "codex-cli",
      "--target-root",
      "/tmp/out",
      "--fork-id",
      "forked-99",
      "--no-inactive",
      "--overwrite",
      "--dry-run",
      "--print-cmd",
    ],
    mockDaemon,
  );

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, EXIT_CODE.OK);
  if (!result.ok) throw new Error("unexpected error");
  assert.equal(result.transport, "daemon");
  assert.equal(result.targetProvider, "codex");
  assert.equal(result.nativeSessionId, "forked-99");
  assert.equal(result.resumeCommand, "codex resume forked-99");
  assert.deepEqual(result.resumeArgv, ["codex", "resume", "forked-99"]);
  assert.equal(result.printCmd, true);
  assert.equal(result.printedCommand, "codex resume forked-99");
  assert.equal(result.dryRun, true);
  assert.equal(result.overwritten, true);

  // Verify exact frozen HTTP contract payload
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.path, "/v1/harnesses/writeback");
  assert.equal(captured[0]!.method, "POST");
  assert.deepEqual(captured[0]!.body, {
    sessionId: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    targetProvider: "codex",
    targetRoot: "/tmp/out",
    forkSessionId: "forked-99",
    includeInactive: false,
    overwrite: true,
    dryRun: true,
  });
});

test("online 404 / unsupported_capability falls back cleanly when loadSessionBundle is available, or returns exit code 6", async () => {
  const root = mkdtempSync(join(tmpdir(), "sesdb-w4-fallback-"));
  const oldDaemon: ResumeDaemonTransport = {
    async local(): Promise<never> {
      throw new SesdbRpcError({
        code: "unsupported_capability",
        message: "route not implemented",
        retryable: false,
        status: 404,
      });
    },
  };

  try {
    // Without fallback session loader -> exit code 6 (UNSUPPORTED)
    const unsupported = await executeResumeCommand(["sess-abc", "--to", "claude"], oldDaemon);
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.exitCode, EXIT_CODE.UNSUPPORTED);
    if (!unsupported.ok) assert.equal(unsupported.error.code, "unsupported_capability");

    // With fallback session loader -> writes offline seamlessly!
    const usl = await loadUslConvert();
    const sampleBundle = usl.importClaudeSession(makeClaudeSample("fallback-01")).bundle;
    const recovered = await executeResumeCommand(
      ["fallback-01", "--to", "opencode", "--target-root", join(root, "oc")],
      oldDaemon,
      { loadSessionBundle: async () => sampleBundle },
    );
    assert.equal(recovered.ok, true);
    assert.equal(recovered.exitCode, EXIT_CODE.OK);
    if (!recovered.ok) throw new Error("expected fallback success");
    assert.equal(recovered.transport, "offline-fallback");
    assert.ok(recovered.primaryPath && existsSync(recovered.primaryPath));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Offline --from-file covering JSONL, Zstd, multi-artifact, and SQLite targets
// ---------------------------------------------------------------------------

test("offline --from-file converts native/USF/ATIF/STS traces into JSONL, Zstd, multi-artifact, and node:sqlite targets without a daemon", async () => {
  const root = mkdtempSync(join(tmpdir(), "sesdb-w4-offline-"));
  try {
    const claudeFile = join(root, "input.claude.jsonl");
    writeFileSync(claudeFile, makeClaudeSample("offline-src-1"), "utf8");
    const usfFile = join(root, "input.usf.json");
    writeFileSync(usfFile, await makeUsfTraceText(claudeFile), "utf8");

    // 1. --targets offline
    const targetsRes = await executeResumeCommand(["--targets"]);
    assert.equal(targetsRes.ok, true);
    assert.equal(targetsRes.exitCode, EXIT_CODE.OK);
    if (targetsRes.ok) assert.equal(targetsRes.totalTargets, 18);

    // 2. JSONL target: USF -> Claude JSONL with --print-cmd
    const claudeRes = await executeResumeCommand([
      "--from-file",
      usfFile,
      "--to",
      "claude",
      "--target-root",
      join(root, "out-claude"),
      "--fork-id",
      "cl-fork-1",
      "--print-cmd",
    ]);
    assert.equal(claudeRes.ok, true);
    assert.equal(claudeRes.exitCode, EXIT_CODE.OK);
    if (!claudeRes.ok) throw new Error("claude offline failed");
    assert.equal(claudeRes.transport, "offline");
    assert.equal(claudeRes.printedCommand, "claude --resume cl-fork-1");
    assert.ok(claudeRes.primaryPath && existsSync(claudeRes.primaryPath));
    const claudeOut = readFileSync(claudeRes.primaryPath, "utf8");
    assert.ok(claudeOut.includes("sig_resume_cli_001"));
    assert.ok(claudeOut.includes("检查 sesdb resume 离线与在线写回"));

    // 3. Zstd target: USF -> DeepSeek multi-frame .jsonl.zstd
    const dsRes = await executeResumeCommand([
      "--from-file",
      usfFile,
      "--to",
      "deepseek",
      "--variant",
      "zstd",
      "--target-root",
      join(root, "out-ds"),
    ]);
    assert.equal(dsRes.ok, true);
    if (!dsRes.ok) throw new Error("deepseek zstd failed");
    assert.ok(dsRes.primaryPath?.endsWith(".jsonl.zstd"));
    const uslMod = await loadUslConvert();
    const dsRaw = readFileSync(dsRes.primaryPath!);
    const dsFrames = uslMod.splitZstdFrames(dsRaw);
    assert.ok(dsFrames.length >= 2, "expected multi-frame .jsonl.zstd");
    const dsDecompressed = Buffer.concat(dsFrames.map(f => zstdDecompressSync(f))).toString("utf8");
    assert.equal(dsDecompressed, Buffer.from(uslMod.decodeZstdBytes(dsRaw)).toString("utf8"));
    assert.ok(dsDecompressed.includes("写回检查全部通过"));

    // 4. Multi-artifact target: Claude JSONL -> MiniMax (session.jsonl + metadata.json + snapshots/s0.json.zst)
    const mmRes = await executeResumeCommand([
      "--from-file",
      claudeFile,
      "--to",
      "minimax",
      "--target-root",
      join(root, "out-mm"),
    ]);
    assert.equal(mmRes.ok, true);
    if (!mmRes.ok) throw new Error("minimax failed");
    assert.equal(mmRes.writtenPaths?.length, 3);
    assert.ok(mmRes.writtenPaths?.some(p => p.endsWith("session.jsonl")));
    assert.ok(mmRes.writtenPaths?.some(p => p.endsWith("metadata.json")));
    assert.ok(mmRes.writtenPaths?.some(p => p.endsWith(".json.zst")));

    // 5. SQLite target: USF -> OpenCode V2 opencode.db via node:sqlite
    const ocRes = await executeResumeCommand([
      "--from-file",
      usfFile,
      "--to",
      "opencode",
      "--target-root",
      join(root, "out-oc"),
    ]);
    assert.equal(ocRes.ok, true);
    if (!ocRes.ok) throw new Error("opencode failed");
    assert.ok(ocRes.primaryPath?.endsWith("opencode.db"));
    const db = new DatabaseSync(ocRes.primaryPath!, { readOnly: true });
    try {
      const row = db.prepare("SELECT id, directory FROM session").get() as { id: string; directory: string };
      assert.equal(row.id, "offline-src-1");
      assert.equal(row.directory, "/workspace/中文测试");
    } finally {
      db.close();
    }

    // 6. Hybrid SQLite target: OpenCode SQLite -> Kiro data.sqlite3
    const kiroRes = await executeResumeCommand([
      "--from-file",
      ocRes.primaryPath!,
      "--to",
      "kiro",
      "--variant",
      "sqlite",
      "--target-root",
      join(root, "out-kiro"),
    ]);
    assert.equal(kiroRes.ok, true);
    if (!kiroRes.ok) throw new Error("kiro sqlite failed");
    assert.ok(kiroRes.primaryPath?.endsWith("data.sqlite3"));

    // 7. --install with --home override places artifacts in harness default root under custom home
    const fakeHome = join(root, "fake-home");
    const installRes = await executeResumeCommand([
      "--from-file",
      claudeFile,
      "--to",
      "antigravity",
      "--install",
      "--home",
      fakeHome,
    ]);
    assert.equal(installRes.ok, true);
    if (!installRes.ok) throw new Error("install failed");
    assert.ok(
      installRes.primaryPath?.startsWith(join(fakeHome, ".gemini", "antigravity", "brain")),
      `unexpected install path: ${installRes.primaryPath}`,
    );
    assert.ok(existsSync(installRes.primaryPath!));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Security invariants: path traversal, non-overwrite protection, dry-run, exit codes 0..6
// ---------------------------------------------------------------------------

test("security invariants: path traversal rejected before daemon/disk I/O, non-overwrite protection, dry-run zero writes, and exit codes 0..6", async () => {
  const root = mkdtempSync(join(tmpdir(), "sesdb-w4-sec-"));
  let daemonCalls = 0;
  const spyDaemon: ResumeDaemonTransport = {
    async local(): Promise<never> {
      daemonCalls++;
      throw new Error("daemon should not be called on rejected paths");
    },
  };

  try {
    const claudeFile = join(root, "src.claude.jsonl");
    writeFileSync(claudeFile, makeClaudeSample("sec-src-1"), "utf8");

    // 1. Path traversal in --out / --target-root / --from-file -> exit code 5 (PERMISSION), zero daemon calls
    for (const badArgs of [
      ["sess-1", "--to", "claude", "--out", "../escape.jsonl"],
      ["sess-1", "--to", "opencode", "--target-root", `${root}/../../escape`],
      ["--from-file", "../secret.json", "--to", "codex"],
    ]) {
      const res = await executeResumeCommand(badArgs, spyDaemon);
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, EXIT_CODE.PERMISSION);
      if (!res.ok) assert.equal(res.error.code, "path_traversal_denied");
    }
    assert.equal(daemonCalls, 0, "path traversal must fail before calling daemon");

    // 2. Invalid/community target provider -> exit code 2 (USAGE)
    const badProvider = await executeResumeCommand(["--from-file", claudeFile, "--to", "cursor"]);
    assert.equal(badProvider.ok, false);
    assert.equal(badProvider.exitCode, EXIT_CODE.USAGE);

    // 3. Missing --from-file -> exit code 4 (NOT_FOUND)
    const missingFile = await executeResumeCommand(["--from-file", join(root, "does-not-exist.json"), "--to", "codex"]);
    assert.equal(missingFile.ok, false);
    assert.equal(missingFile.exitCode, EXIT_CODE.NOT_FOUND);

    // 4. Online mode without daemon transport -> exit code 3 (UNAVAILABLE)
    const noDaemon = await executeResumeCommand(["sess-online-1", "--to", "codex"]);
    assert.equal(noDaemon.ok, false);
    assert.equal(noDaemon.exitCode, EXIT_CODE.UNAVAILABLE);

    // 5. Explicit existing --out file without --overwrite -> exit code 5, existing bytes untouched
    const fixedOut = join(root, "existing.jsonl");
    writeFileSync(fixedOut, "DO_NOT_TOUCH\n", "utf8");
    const blocked = await executeResumeCommand([
      "--from-file",
      claudeFile,
      "--to",
      "claude",
      "--out",
      fixedOut,
    ]);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.exitCode, EXIT_CODE.PERMISSION);
    if (!blocked.ok) assert.equal(blocked.error.code, "target_exists");
    assert.equal(readFileSync(fixedOut, "utf8"), "DO_NOT_TOUCH\n");

    // Passing --overwrite allows replacing explicit --out
    const allowed = await executeResumeCommand([
      "--from-file",
      claudeFile,
      "--to",
      "claude",
      "--out",
      fixedOut,
      "--overwrite",
    ]);
    assert.equal(allowed.ok, true);
    assert.equal(allowed.exitCode, EXIT_CODE.OK);
    if (allowed.ok) assert.equal(allowed.overwritten, true);
    assert.ok(readFileSync(fixedOut, "utf8").includes("sig_resume_cli_001"));

    const fixedArgs = ["--from-file", claudeFile, "--to", "claude", "--target-root", root, "--fork-id", "stable-id"];
    assert.equal((await executeResumeCommand(fixedArgs)).ok, true);
    const conflict = await executeResumeCommand(fixedArgs);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.exitCode, 5);
    if (!conflict.ok) assert.equal(conflict.error.code, "target_exists");

    // 6. Existing SQLite session row without --overwrite auto-forks nativeSessionId
    const dbDir = join(root, "sqlite-nofork-loss");
    const first = await executeResumeCommand(["--from-file", claudeFile, "--to", "devin", "--target-root", dbDir]);
    assert.equal(first.ok, true);
    const second = await executeResumeCommand(["--from-file", claudeFile, "--to", "devin", "--target-root", dbDir]);
    assert.equal(second.ok, true);
    if (first.ok && second.ok) {
      assert.ok(second.autoForkedSessionId, "SQLite collision without --overwrite must auto-fork session ID");
      assert.notEqual(second.nativeSessionId, first.nativeSessionId);
      assert.equal(second.overwritten, false);
      const db = new DatabaseSync(first.primaryPath!, { readOnly: true });
      try {
        const rows = db.prepare("SELECT id FROM sessions ORDER BY id").all() as Array<{ id: string }>;
        assert.equal(rows.length, 2, "original SQLite row must remain intact alongside forked row");
      } finally {
        db.close();
      }
    }

    // 7. --dry-run performs zero writes and returns exit code 0
    const dryDir = join(root, "never-created-dir");
    const dryRes = await executeResumeCommand([
      "--from-file",
      claudeFile,
      "--to",
      "hermes",
      "--target-root",
      dryDir,
      "--dry-run",
      "--print-cmd",
    ]);
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.exitCode, EXIT_CODE.OK);
    if (dryRes.ok) {
      assert.equal(dryRes.dryRun, true);
      assert.ok(dryRes.printedCommand?.includes("hermes --resume"));
    }
    assert.equal(existsSync(dryDir), false, "--dry-run must perform zero filesystem writes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
