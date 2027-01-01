import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { decompress as fzstdDecompress } from "fzstd";
import {
  BUILTIN_HARNESS_IDS,
  HARNESS_RESUME_TARGETS,
  HarnessCollisionError,
  HarnessPathSecurityError,
  buildHarnessResumeCommand,
  convertTrace,
  countZstdMagicHeaders,
  decodeZstdBytes,
  encodeZstdMultiFrame,
  encodeZstdRawFrame,
  exportBundleToHarness,
  exportClaudeSession,
  importClaudeSession,
  isZstdBytes,
  makeBundle,
  makeSourceArtifact,
  makeSourceProvenance,
  materializeHarnessArtifacts,
  parseHarnessArtifactToBundle,
  parseHarnessPathToBundle,
  parseSqliteFileToBundle,
  resolveBuiltinHarness,
  sha256Of,
  splitZstdFrames,
  validateBundle,
  writebackBundleToHarness,
  type BuiltinHarnessId,
  type SessionBundle,
} from "../src/index.js";
import { EvidenceBuilder, importSourceFor } from "../src/evidence.js";
import { buildSnapshot } from "../src/materialize.js";

const EXPECTED_18_HARNESSES: readonly BuiltinHarnessId[] = [
  "claude",
  "codex",
  "pi",
  "kimi",
  "deepseek",
  "dimagent",
  "opencode",
  "copilot",
  "devin",
  "hermes",
  "kiro",
  "zcode",
  "minimax",
  "antigravity",
  "antigravity-cli",
  "codexhost-antigravity",
  "omp",
  "ds-bot",
];

/**
 * Rich canonical SessionBundle containing:
 * - Chinese CJK text ("排查 SQLite 死锁与会话写回")
 * - Claude `thinking` block with `signature`
 * - Claude `redacted_thinking` block
 * - Codex `codex.encrypted_reasoning` opaque blob
 * - Tool call + paired tool result
 * - An `inactive` (reverted/rewound) branch message
 * - A sidechain sub-agent message (`isSidechain: true`)
 */
function buildRichBundle(sessionId = "w4-rich-session-01"): SessionBundle {
  const sourcePayload = JSON.stringify({ sessionId, origin: "w4-test" });
  const digest = sha256Of(sourcePayload);
  const source = importSourceFor(sessionId, digest);
  const builder = new EvidenceBuilder(source);
  const runId = `run:${sessionId}:1`;
  const turnId = `turn:${runId}:0`;

  builder.emit(
    "session.started",
    { reason: "import", cwd: "/workspace/中文项目/usl" },
    {
      nativeEventId: sessionId,
      timestamp: "2026-09-10T08:00:00.000Z",
      correlation: { agentSessionId: source.agentSessionId },
    },
  );
  builder.emit(
    "run.started",
    { state: "running" },
    { nativeEventId: "r1", timestamp: "2026-09-10T08:00:01.000Z", correlation: { runId }, entityRevision: 1 },
  );
  builder.emit(
    "turn.started",
    { turnIndex: 0, state: "running" },
    { nativeEventId: "t1", timestamp: "2026-09-10T08:00:01.000Z", correlation: { runId, turnId }, entityRevision: 1 },
  );

  // 1. User message with Chinese CJK text
  const mUser = `message:${sessionId}:u1`;
  builder.emit(
    "message.completed",
    {
      message: {
        role: "user",
        content: [{ type: "text", text: "请帮我排查 SQLite 死锁与会话写回问题" }],
        details: { promptId: "prompt-zh-1" },
        timestamp: "2026-09-10T08:00:01.000Z",
      },
      messageIndex: 0,
      state: "completed",
    },
    {
      nativeEventId: "uuid-u1",
      timestamp: "2026-09-10T08:00:01.000Z",
      correlation: { runId, turnId, messageId: mUser },
      entityRevision: 1,
    },
  );

  // 2. Assistant message with thinking.signature, redacted_thinking, encrypted_reasoning, text, and tool-call
  const mAsst = `message:${sessionId}:a1`;
  builder.emit(
    "message.completed",
    {
      message: {
        role: "assistant",
        model: "claude-opus-4-6",
        stopReason: "tool_use",
        usage: { input_tokens: 320, output_tokens: 128, cache_read_input_tokens: 64 },
        content: [
          { type: "thinking", text: "分析 WAL 锁争用与写回路径", signature: "sig_anthropic_cjk_998877" },
          { type: "unknown", nativeType: "redacted_thinking", value: { type: "redacted_thinking", data: "REDACTED_OPAQUE_DATA_XYZ" } },
          {
            type: "unknown",
            nativeType: "codex.encrypted_reasoning",
            value: {
              summary: [{ type: "summary_text", text: "加密推理摘要" }],
              encrypted_content: "ENC_CODEX_BLOB_776655",
              content: null,
            },
          },
          { type: "text", text: "我先检查数据库 WAL 配置并运行诊断命令。" },
          { type: "tool-call", toolCallId: "call_wal_1", name: "bash", arguments: { command: "sqlite3 test.db 'PRAGMA journal_mode;'" } },
        ],
        details: { claudeMessageId: "msg_claude_rich_1", isSidechain: false },
        timestamp: "2026-09-10T08:00:02.000Z",
      },
      messageIndex: 1,
      state: "completed",
    },
    {
      nativeEventId: "uuid-a1",
      timestamp: "2026-09-10T08:00:02.000Z",
      correlation: { runId, turnId, messageId: mAsst, parentId: mUser },
      entityRevision: 1,
    },
  );

  // 3. Tool result paired with call_wal_1
  const mTool = `message:${sessionId}:tr1`;
  builder.emit(
    "message.completed",
    {
      message: {
        role: "tool",
        toolCallId: "call_wal_1",
        toolResultId: "result:call_wal_1",
        toolName: "bash",
        content: [{ type: "tool-result", toolCallId: "call_wal_1", toolResultId: "result:call_wal_1", content: "wal\n检查完成", isError: false }],
        timestamp: "2026-09-10T08:00:03.000Z",
      },
      messageIndex: 2,
      state: "completed",
    },
    {
      nativeEventId: "uuid-tr1",
      timestamp: "2026-09-10T08:00:03.000Z",
      correlation: { runId, turnId, messageId: mTool, parentId: mAsst, toolCallId: "call_wal_1", toolResultId: "result:call_wal_1" },
      entityRevision: 1,
    },
  );
  builder.emit(
    "tool.completed",
    {
      toolName: "bash",
      args: { command: "sqlite3 test.db 'PRAGMA journal_mode;'" },
      result: "wal\n检查完成",
      isError: false,
      state: "completed",
      toolIndex: 0,
    },
    {
      nativeEventId: "uuid-tr1-tool",
      timestamp: "2026-09-10T08:00:03.000Z",
      correlation: { runId, turnId, messageId: mTool, toolCallId: "call_wal_1", toolResultId: "result:call_wal_1" },
      entityRevision: 1,
    },
  );

  // 4. Inactive / reverted branch message (must survive when includeInactive=true)
  const mInactive = `message:${sessionId}:dead1`;
  builder.emit(
    "message.completed",
    {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "已回滚的旧分支回答：不应作为当前活跃结论" }],
        details: { visibility: "inactive", reverted: true, inactiveReason: "reverted" },
        timestamp: "2026-09-10T08:00:04.000Z",
      },
      messageIndex: 3,
      state: "completed",
    },
    {
      nativeEventId: "uuid-dead1",
      timestamp: "2026-09-10T08:00:04.000Z",
      correlation: { runId, turnId, messageId: mInactive, parentId: mTool },
      entityRevision: 1,
    },
  );

  // 5. Sidechain sub-agent message
  const mSide = `message:${sessionId}:side1`;
  builder.emit(
    "message.completed",
    {
      message: {
        role: "assistant",
        model: "claude-opus-4-6",
        content: [{ type: "text", text: "子代理验证：WAL 索引健康" }],
        details: { isSidechain: true, agentId: "sub1" },
        timestamp: "2026-09-10T08:00:05.000Z",
      },
      messageIndex: 4,
      state: "completed",
    },
    {
      nativeEventId: "uuid-side1",
      timestamp: "2026-09-10T08:00:05.000Z",
      correlation: { runId, turnId, messageId: mSide, parentId: mAsst },
      entityRevision: 1,
    },
  );

  // 6. Final active assistant reply
  const mFinal = `message:${sessionId}:a2`;
  builder.emit(
    "message.completed",
    {
      message: {
        role: "assistant",
        model: "claude-opus-4-6",
        stopReason: "end_turn",
        usage: { input_tokens: 450, output_tokens: 64 },
        content: [{ type: "text", text: "已确认 WAL 模式正常，问题定位完成。" }],
        timestamp: "2026-09-10T08:00:06.000Z",
      },
      messageIndex: 5,
      state: "completed",
    },
    {
      nativeEventId: "uuid-a2",
      timestamp: "2026-09-10T08:00:06.000Z",
      correlation: { runId, turnId, messageId: mFinal, parentId: mTool },
      entityRevision: 1,
    },
  );

  builder.emit(
    "turn.completed",
    { turnIndex: 0, state: "completed" },
    { timestamp: "2026-09-10T08:00:06.000Z", correlation: { runId, turnId }, entityRevision: 2 },
  );
  builder.emit(
    "run.settled",
    { state: "completed", idle: true },
    { timestamp: "2026-09-10T08:00:06.000Z", correlation: { runId }, entityRevision: 2 },
  );
  builder.emit("session.ended", { reason: "import complete", state: "exited" }, { timestamp: "2026-09-10T08:00:06.000Z" });

  return makeBundle({
    native: { harness: "claude", sessionId, sourceSha256: digest },
    provenance: makeSourceProvenance("claude", [
      makeSourceArtifact({ bytes: sourcePayload, logicalPath: "source.json", role: "session-log" }),
    ]),
    pivot: buildSnapshot({
      agentSessionId: source.agentSessionId,
      nativeSessionId: sessionId,
      cwd: "/workspace/中文项目/usl",
      evidence: builder.events,
    }),
    evidence: builder.events,
    fidelity: [{ axis: "messages", level: "preserved", detail: "synthetic rich fixture" }],
    loss: [],
  });
}

function allTextInBundle(bundle: SessionBundle): string {
  return JSON.stringify(bundle.pivot.messages);
}

function inactiveCountInBundle(bundle: SessionBundle): number {
  let count = 0;
  for (const ev of bundle.evidence) {
    if (ev.type === "message.completed") {
      const msg = (ev.payload as { message?: { details?: Record<string, unknown> } }).message;
      const d = msg?.details;
      if (d && (d.visibility === "inactive" || d.inactive === true || d.reverted === true || d.rewound === true || d.compacted === true || d.unreachable === true)) {
        count++;
      }
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// 1. Registry & pure-JS browser boundary checks
// ---------------------------------------------------------------------------

test("HARNESS_RESUME_TARGETS strictly covers the exact 18 built-in harnesses and rejects external community harnesses", () => {
  assert.equal(HARNESS_RESUME_TARGETS.length, 18);
  assert.deepEqual(
    HARNESS_RESUME_TARGETS.map(t => t.provider),
    EXPECTED_18_HARNESSES,
  );
  assert.deepEqual([...BUILTIN_HARNESS_IDS], EXPECTED_18_HARNESSES);

  // Every target produces a non-empty resume command and argv template
  for (const target of HARNESS_RESUME_TARGETS) {
    const cmd = buildHarnessResumeCommand(target.provider, {
      nativeSessionId: "sess-123",
      targetPath: "/tmp/demo/sess-123.jsonl",
      cwd: "/tmp/demo",
    });
    assert.ok(cmd.command.length > 0, `${target.provider} empty resume command`);
    assert.ok(cmd.argv.length >= 2, `${target.provider} argv too short`);
  }

  // External community harnesses are explicitly NOT built-in
  for (const external of ["cursor", "windsurf", "cline", "roo-code", "gemini", "gemini-cli", "aider", "goose"]) {
    assert.equal(resolveBuiltinHarness(external), undefined, `external harness ${external} must not be built-in`);
  }
});

test("pure-TS harness modules have strictly zero node:* imports", () => {
  const pureFiles = [
    "../src/harnesses/types.ts",
    "../src/harnesses/zstd-raw.ts",
    "../src/harnesses/targets.ts",
    "../src/harnesses/common.ts",
    "../src/harnesses/sqlite-plans.ts",
  ];
  for (const rel of pureFiles) {
    const content = readFileSync(join(import.meta.dirname, rel), "utf8");
    assert.doesNotMatch(content, /from\s+["']node:/, `${rel} must not import node:* modules`);
  }
});

// ---------------------------------------------------------------------------
// 2. Upgraded bidirectional claude.ts
// ---------------------------------------------------------------------------

test("claude.ts bidirectional round-trip preserves thinking.signature, redacted_thinking, parentUuid, isSidechain, usage, CJK, and sidechain descriptors", () => {
  const bundle = buildRichBundle("claude-bi-01");
  const exported = exportClaudeSession(bundle);
  assert.equal(exported.sessionId, "claude-bi-01");
  assert.ok(exported.suggestedPath.endsWith("/claude-bi-01.jsonl"));
  assert.equal(exported.sidechains.length, 1);
  assert.equal(exported.sidechains[0]!.logicalPath, "agent-sub1.jsonl");
  assert.equal(exported.sidechains[0]!.messageCount, 1);

  const reimported = importClaudeSession(exported.jsonl).bundle;
  validateBundle(reimported);
  assert.equal(reimported.pivot.nativeSessionId, "claude-bi-01");
  assert.equal(reimported.pivot.cwd, "/workspace/中文项目/usl");

  const serialized = allTextInBundle(reimported);
  assert.ok(serialized.includes("排查 SQLite 死锁与会话写回问题"), "CJK user prompt preserved");
  assert.ok(serialized.includes("sig_anthropic_cjk_998877"), "thinking.signature preserved");
  assert.ok(serialized.includes("REDACTED_OPAQUE_DATA_XYZ"), "redacted_thinking data preserved");
  assert.ok(serialized.includes("子代理验证：WAL 索引健康"), "sidechain message preserved");
  assert.equal(reimported.pivot.tools.length, 1);
  assert.equal(reimported.pivot.tools[0]!.name, "bash");
  assert.equal(reimported.pivot.tools[0]!.result, "wal\n检查完成");

  // Verify parentUuid & isSidechain & usage in raw exported JSONL
  const lines = exported.jsonl.trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>);
  const asstLine = lines.find(l => l.type === "assistant" && l.isSidechain === false)!;
  assert.ok(typeof asstLine.parentUuid === "string" && asstLine.parentUuid.length > 0);
  const asstMsg = asstLine.message as { usage?: { input_tokens?: number }; content: Array<{ type: string; signature?: string; data?: string }> };
  assert.equal(asstMsg.usage?.input_tokens, 320);
  assert.ok(asstMsg.content.some(b => b.type === "thinking" && b.signature === "sig_anthropic_cjk_998877"));
  assert.ok(asstMsg.content.some(b => b.type === "redacted_thinking" && b.data === "REDACTED_OPAQUE_DATA_XYZ"));
  assert.ok(lines.some(l => l.isSidechain === true));
});

// ---------------------------------------------------------------------------
// 3. RFC 8878 Zstd raw-block single-frame & multi-frame dual verification
// ---------------------------------------------------------------------------

function nodeZlibDecompressAllFrames(bytes: Uint8Array): Buffer {
  return Buffer.concat(splitZstdFrames(bytes).map(frame => zstdDecompressSync(frame)));
}

test("Zstd single-frame and multi-frame outputs decode identically under both fzstd and node:zlib", () => {
  const sample = Buffer.from("第一帧：中文会话记录\n第二帧：{\"ok\":true}\n".repeat(40), "utf8");
  const single = encodeZstdRawFrame(sample);
  assert.equal(isZstdBytes(single), true);
  assert.deepEqual(Buffer.from(fzstdDecompress(single)), sample);
  assert.deepEqual(Buffer.from(zstdDecompressSync(single)), sample);

  const part1 = Buffer.from('{"type":"session","id":"ds-1"}\n', "utf8");
  const part2 = Buffer.from('{"type":"user/message","text":"中文多帧"}\n', "utf8");
  const multi = encodeZstdMultiFrame([part1, part2]);
  assert.equal(countZstdMagicHeaders(multi), 2);
  const expected = Buffer.concat([part1, part2]);
  assert.deepEqual(Buffer.from(decodeZstdBytes(multi)), expected);
  assert.deepEqual(nodeZlibDecompressAllFrames(multi), expected);

  // Also verify real compressed output from node:zlib decodes cleanly via decodeZstdBytes (fzstd)
  const zlibCompressed = new Uint8Array(zstdCompressSync(sample));
  assert.equal(isZstdBytes(zlibCompressed), true);
  assert.deepEqual(Buffer.from(decodeZstdBytes(zlibCompressed)), sample);
});

// ---------------------------------------------------------------------------
// 4. ALL 18 built-in harnesses real disk / node:sqlite writeback + round-trip
// ---------------------------------------------------------------------------

test("all 18 built-in harnesses materialize to real disk / node:sqlite and round-trip back to validated SessionBundle", () => {
  const root = mkdtempSync(join(tmpdir(), "usl-w4-18-harnesses-"));
  const rich = buildRichBundle("sess-18-matrix");

  try {
    for (const provider of EXPECTED_18_HARNESSES) {
      const targetDir = join(root, provider);
      const exported = exportBundleToHarness(rich, provider, {
        nativeSessionId: `rt-${provider}-01`,
        includeInactive: true,
      });
      assert.equal(exported.provider, provider);
      assert.ok(exported.artifacts.length >= 1, `${provider}: expected >= 1 artifact`);

      const materialized = materializeHarnessArtifacts(exported, {
        targetRoot: targetDir,
      });
      assert.equal(materialized.ok, true, `${provider}: materialize ok`);
      assert.equal(materialized.dryRun, false);
      assert.ok(materialized.writtenPaths.length >= 1);
      for (const written of materialized.writtenPaths) {
        assert.ok(existsSync(written), `${provider}: missing materialized file ${written}`);
      }

      // Multi-artifact directories (kimi, minimax) parse from their session subdirectory
      const parseTarget =
        provider === "kimi" ? dirname(materialized.primaryPath) : provider === "minimax"
          ? join(targetDir, `rt-${provider}-01`)
          : materialized.primaryPath;

      const parsed = parseHarnessPathToBundle(parseTarget, {
        provider,
        sessionId: `rt-${provider}-01`,
      });
      validateBundle(parsed);
      assert.equal(parsed.native.harness, provider, `${provider}: harness tag mismatch`);
      assert.equal(parsed.pivot.nativeSessionId, `rt-${provider}-01`, `${provider}: sessionId mismatch`);
      assert.ok(parsed.pivot.messages.length >= 4, `${provider}: expected >= 4 messages, got ${parsed.pivot.messages.length}`);

      const dump = allTextInBundle(parsed);
      assert.ok(dump.includes("排查 SQLite 死锁与会话写回问题"), `${provider}: lost Chinese CJK user text`);
      assert.ok(dump.includes("已确认 WAL 模式正常"), `${provider}: lost Chinese CJK assistant text`);
      assert.ok(parsed.pivot.tools.length >= 1, `${provider}: lost paired tool execution`);

      // Check thinking.signature preservation on all harnesses that support block-level metadata
      if (provider !== "codex") {
        assert.ok(dump.includes("sig_anthropic_cjk_998877"), `${provider}: lost thinking.signature`);
      } else {
        // Codex preserves encrypted_content verbatim
        assert.ok(dump.includes("ENC_CODEX_BLOB_776655"), "codex: lost encrypted_content");
      }

      // Check inactive branch preservation on branch-aware harnesses
      if (HARNESS_RESUME_TARGETS.find(t => t.provider === provider)!.supportsInactiveBranches) {
        assert.ok(
          inactiveCountInBundle(parsed) >= 1,
          `${provider}: expected inactive branch message preserved in evidence`,
        );
      } else {
        assert.match(exported.loss.join(" "), /inactive/);
        assert.match(exported.warnings.join(" "), /inactive/);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Zstd variants (codex .jsonl.zst, deepseek multi-frame .jsonl.zstd, minimax snapshots/*.json.zst, antigravity-cli/codexhost/ds-bot .zst) verify with both fzstd and node:zlib", () => {
  const root = mkdtempSync(join(tmpdir(), "usl-w4-zstd-"));
  const rich = buildRichBundle("sess-zstd-01");

  try {
    // 1. Codex .jsonl.zst
    const codexRes = writebackBundleToHarness(rich, "codex", {
      targetRoot: join(root, "codex"),
      formatVariant: "zstd",
    });
    assert.ok(codexRes.primaryPath.endsWith(".jsonl.zst"));
    const codexRaw = readFileSync(codexRes.primaryPath);
    assert.equal(isZstdBytes(codexRaw), true);
    assert.deepEqual(Buffer.from(fzstdDecompress(codexRaw)), Buffer.from(zstdDecompressSync(codexRaw)));
    const codexBack = parseHarnessPathToBundle(codexRes.primaryPath);
    validateBundle(codexBack);
    assert.ok(allTextInBundle(codexBack).includes("ENC_CODEX_BLOB_776655"));

    // 2. DeepSeek multi-frame .jsonl.zstd
    const dsRes = writebackBundleToHarness(rich, "deepseek", {
      targetRoot: join(root, "deepseek"),
      formatVariant: "zstd",
    });
    assert.ok(dsRes.primaryPath.endsWith(".jsonl.zstd"));
    const dsRaw = readFileSync(dsRes.primaryPath);
    assert.ok(countZstdMagicHeaders(dsRaw) >= 2, "DeepSeek .jsonl.zstd should contain >= 2 concatenated Zstd frames");
    assert.deepEqual(Buffer.from(fzstdDecompress(dsRaw)), nodeZlibDecompressAllFrames(dsRaw));
    const dsBack = parseHarnessPathToBundle(dsRes.primaryPath);
    validateBundle(dsBack);
    assert.ok(allTextInBundle(dsBack).includes("sig_anthropic_cjk_998877"));

    // 3. MiniMax snapshots/s0.json.zst
    const mmRes = writebackBundleToHarness(rich, "minimax", {
      targetRoot: join(root, "minimax"),
    });
    const snapPath = mmRes.writtenPaths.find(p => p.endsWith(".json.zst"))!;
    assert.ok(snapPath, "minimax must write snapshots/*.json.zst");
    const snapRaw = readFileSync(snapPath);
    assert.equal(isZstdBytes(snapRaw), true);
    const snapJson = JSON.parse(Buffer.from(zstdDecompressSync(snapRaw)).toString("utf8")) as { messages: unknown[] };
    assert.ok(snapJson.messages.length >= 1, "inactive message captured in minimax compressed snapshot");

    // 4. antigravity-cli, codexhost-antigravity, ds-bot zstd variants
    for (const provider of ["antigravity-cli", "codexhost-antigravity", "ds-bot"] as const) {
      const res = writebackBundleToHarness(rich, provider, {
        targetRoot: join(root, provider),
        formatVariant: "zstd",
      });
      const raw = readFileSync(res.primaryPath);
      assert.equal(isZstdBytes(raw), true);
      assert.deepEqual(Buffer.from(fzstdDecompress(raw)), nodeZlibDecompressAllFrames(raw));
      const back = parseHarnessPathToBundle(res.primaryPath, { provider });
      validateBundle(back);
      assert.equal(back.native.harness, provider);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hybrid SQLite modes (copilot session-store.db & kiro data.sqlite3) + 5 pure SQLite harnesses verify exact tables via node:sqlite", () => {
  const root = mkdtempSync(join(tmpdir(), "usl-w4-sqlite-"));
  const rich = buildRichBundle("sess-sql-01");

  const sqliteCases: ReadonlyArray<{ provider: BuiltinHarnessId; variant?: "sqlite"; expectedTable: string }> = [
    { provider: "dimagent", expectedTable: "session_states" },
    { provider: "opencode", expectedTable: "part" },
    { provider: "devin", expectedTable: "sessions" },
    { provider: "hermes", expectedTable: "compactions" },
    { provider: "zcode", expectedTable: "messages" },
    { provider: "copilot", variant: "sqlite", expectedTable: "turns" },
    { provider: "kiro", variant: "sqlite", expectedTable: "conversations_v2" },
  ];

  try {
    for (const c of sqliteCases) {
      const res = writebackBundleToHarness(rich, c.provider, {
        targetRoot: join(root, c.provider),
        ...(c.variant ? { formatVariant: c.variant } : {}),
      });
      const db = new DatabaseSync(res.primaryPath, { readOnly: true });
      try {
        const table = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(c.expectedTable) as { name?: string } | undefined;
        assert.equal(table?.name, c.expectedTable, `${c.provider}: expected SQLite table ${c.expectedTable}`);
      } finally {
        db.close();
      }

      // Auto-detected SQLite readback (without passing explicit provider)
      const autoParsed = parseHarnessPathToBundle(res.primaryPath);
      validateBundle(autoParsed);
      assert.equal(autoParsed.native.harness, c.provider);
      assert.ok(allTextInBundle(autoParsed).includes("排查 SQLite 死锁与会话写回问题"));
      assert.ok(allTextInBundle(autoParsed).includes("sig_anthropic_cjk_998877"));
      assert.ok(inactiveCountInBundle(autoParsed) >= 1, `${c.provider} SQLite should retain inactive message`);

      // Direct SQLite readback
      const direct = parseSqliteFileToBundle(c.provider, res.primaryPath, { sessionId: "sess-sql-01" });
      validateBundle(direct);
      assert.equal(direct.pivot.nativeSessionId, "sess-sql-01");
    }

    // Also test Copilot JSONL mode
    const cpJsonl = writebackBundleToHarness(rich, "copilot", {
      targetRoot: join(root, "copilot-jsonl"),
      formatVariant: "jsonl",
    });
    assert.ok(cpJsonl.primaryPath.endsWith(".jsonl"));
    const cpBack = parseHarnessArtifactToBundle("copilot", readFileSync(cpJsonl.primaryPath, "utf8"), {
      logicalPath: "session.jsonl",
    });
    validateBundle(cpBack);
    assert.ok(allTextInBundle(cpBack).includes("排查 SQLite 死锁与会话写回问题"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("4-format interop compatibility: ASP -> USF v1 / ATIF 1.8 / HF STS -> ASP -> harness writeback", () => {
  const root = mkdtempSync(join(tmpdir(), "usl-w4-interop-"));
  const rich = buildRichBundle("sess-interop-01");

  try {
    for (const format of ["usf", "usf-jsonl", "atif", "sts"] as const) {
      const exported = convertTrace(rich, { from: "asp", to: format, profile: "local" });
      const backAsp = convertTrace(exported.text, { from: format, to: "asp", profile: "local" });
      const bundle = backAsp.output as SessionBundle;
      validateBundle(bundle);
      const res = writebackBundleToHarness(bundle, "opencode", {
        targetRoot: join(root, format),
      });
      assert.ok(existsSync(res.primaryPath));
      const parsed = parseSqliteFileToBundle("opencode", res.primaryPath);
      validateBundle(parsed);
      assert.ok(allTextInBundle(parsed).includes("排查 SQLite 死锁与会话写回问题"), `${format} -> opencode lost CJK`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("security invariants: path traversal rejection, non-overwrite auto-fork, explicit file refusal, and dry-run zero writes", () => {
  const root = mkdtempSync(join(tmpdir(), "usl-w4-sec-"));
  const rich = buildRichBundle("sess-sec-01");

  try {
    // 1. Path traversal rejected (pass literal '..' without path.join normalizing it away)
    assert.throws(
      () => writebackBundleToHarness(rich, "claude", { outPath: `${root}/../escape.jsonl` }),
      (err: unknown) => err instanceof HarnessPathSecurityError && err.code === "path_traversal_denied",
    );
    assert.throws(
      () => writebackBundleToHarness(rich, "opencode", { targetRoot: `${root}/../../tmp` }),
      (err: unknown) => err instanceof HarnessPathSecurityError && err.code === "path_traversal_denied",
    );

    // 2. Dry-run performs zero writes
    const dryDir = join(root, "dry-only");
    const dryRes = writebackBundleToHarness(rich, "opencode", { targetRoot: dryDir, dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(existsSync(dryDir), false, "dry-run must not create directories or files");

    // 3. Explicit single file collision without overwrite fails closed
    const fixedFile = join(root, "fixed.jsonl");
    writeFileSync(fixedFile, "ORIGINAL_CONTENT\n", "utf8");
    assert.throws(
      () => writebackBundleToHarness(rich, "claude", { outPath: fixedFile, overwrite: false }),
      (err: unknown) => err instanceof HarnessCollisionError && err.code === "target_exists",
    );
    assert.equal(readFileSync(fixedFile, "utf8"), "ORIGINAL_CONTENT\n");

    // With overwrite: true it replaces cleanly
    const replaced = writebackBundleToHarness(rich, "claude", { outPath: fixedFile, overwrite: true });
    assert.equal(replaced.overwritten, true);
    assert.notEqual(readFileSync(fixedFile, "utf8"), "ORIGINAL_CONTENT\n");

    // 4. SQLite collision without overwrite auto-forks nativeSessionId and preserves original row
    const sqlDir = join(root, "sql-collision");
    const firstSql = writebackBundleToHarness(rich, "opencode", { targetRoot: sqlDir });
    const secondSql = writebackBundleToHarness(rich, "opencode", { targetRoot: sqlDir });
    assert.ok(secondSql.autoForkedSessionId, "expected automatic forked sessionId on SQLite collision");
    assert.notEqual(secondSql.nativeSessionId, firstSql.nativeSessionId);
    assert.equal(secondSql.overwritten, false);

    const db = new DatabaseSync(firstSql.primaryPath, { readOnly: true });
    try {
      const count = db.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number };
      assert.equal(Number(count.n), 2, "both original and auto-forked sessions must coexist");
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native CLI discovery uses UUIDs, workspace paths and DSH v4 append frames", () => {
  const bundle = buildRichBundle("legacy-source");
  const root = mkdtempSync(join(tmpdir(), "usl-native-"));
  const cwd = "/tmp/test.a_b";
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  try {
    for (const provider of ["codex", "claude"] as const) {
      const options = { cwd, targetRoot: join(root, provider) };
      const first = writebackBundleToHarness(bundle, provider, options);
      const fork = writebackBundleToHarness(bundle, provider, options);
      assert.notEqual(first.nativeSessionId, fork.nativeSessionId);
      for (const receipt of [first, fork]) {
        assert.match(receipt.nativeSessionId, uuid);
        if (provider === "claude") {
          assert.ok(receipt.primaryPath.endsWith(`/-tmp-test-a-b/${receipt.nativeSessionId}.jsonl`));
        } else {
          assert.match(receipt.primaryPath, /\/\d{4}\/\d{2}\/\d{2}\/rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-[a-f0-9-]+\.jsonl$/);
          const meta = JSON.parse(readFileSync(receipt.primaryPath, "utf8").split("\n")[0]!);
          assert.equal(meta.payload.id, receipt.nativeSessionId);
          assert.equal(typeof meta.payload.cli_version, "string");
          const events = readFileSync(receipt.primaryPath, "utf8").trim().split("\n")
            .map(line => JSON.parse(line)).filter(row => row.type === "event_msg");
          assert.ok(events.some(e => e.payload.type === "user_message"));
          assert.ok(events.some(e => e.payload.type === "agent_message"));
          assert.equal(events[0]?.payload.type, "task_started");
          assert.equal(events.at(-1)?.payload.type, "task_complete");
        }
      }
    }
    const kimi = writebackBundleToHarness(bundle, "kimi", { cwd, targetRoot: join(root, "kimi") });
    assert.match(kimi.primaryPath, /\/wd_[^/]+_[a-f0-9]{12}\/session_[a-f0-9-]+\/state\.json$/);
    const wire = readFileSync(join(dirname(kimi.primaryPath), "agents/main/wire.jsonl"), "utf8");
    assert.equal(JSON.parse(wire.split("\n")[0]!).type, "metadata");
    assert.match(wire, /context\.append_message/);
    const dsh = writebackBundleToHarness(bundle, "deepseek", { cwd, targetRoot: join(root, "dsh") });
    assert.deepEqual(dsh.resume.argv, ["dsh", "headless", "--session-id", dsh.nativeSessionId]);
    assert.ok(dsh.primaryPath.endsWith(`/--tmp-test.a_b--/${dsh.nativeSessionId}/session.v4.jsonl.zstd`));
    const bytes = readFileSync(dsh.primaryPath);
    const rows = nodeZlibDecompressAllFrames(bytes).toString().trimEnd().split("\n").map(s => JSON.parse(s));
    assert.equal(rows[0].version, 4);
    assert.equal(countZstdMagicHeaders(bytes), rows.length);
    assert.equal(rows.find(r => r.type === "user/message").data.source.kind, "user");
    assert.ok(rows.find(r => r.type === "assistant/message").data.message.source.provider);
    const legacy = join(root, "legacy");
    mkdirSync(join(legacy, "storage"), { recursive: true });
    writeFileSync(join(legacy, "storage/migration"), "1");
    const op = writebackBundleToHarness(bundle, "opencode", { cwd, targetRoot: legacy });
    assert.ok(op.primaryPath.endsWith(`/storage/session/global/${op.nativeSessionId}.json`));
    assert.ok(op.writtenPaths.some(p => p.includes("/storage/part/") && readFileSync(p, "utf8").includes("排查 SQLite")));
    assert.equal(existsSync(join(legacy, "opencode.db")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
