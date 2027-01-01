import assert from "node:assert/strict";
import { test } from "node:test";
import { validateBundle } from "../src/bundle.js";
import { importClaudeSession } from "../src/claude.js";
import { importCodexSession } from "../src/codex.js";
import {
  aspBundleToUsf,
  encodeUsfToolArguments,
  finalizeTurns,
  parseUsfJson,
  parseUsfJsonl,
  publishUsfEnvelope,
  resolveTurnParents,
  serializeUsfJson,
  serializeUsfJsonl,
  usfToAspBundle,
  verifyUsfEnvelope,
  type UsfEnvelope,
} from "../src/usf.js";

const CLAUDE_SIG_FIXTURE = [
  { type: "user", uuid: "u1", parentUuid: null, sessionId: "claude-sig-1", cwd: "/Users/dev/secret-repo", timestamp: "2026-09-01T10:00:00.000Z", message: { role: "user", content: "Inspect auth middleware" } },
  { type: "assistant", uuid: "a1", parentUuid: "u1", sessionId: "claude-sig-1", cwd: "/Users/dev/secret-repo", timestamp: "2026-09-01T10:00:01.000Z", message: { id: "msg_1", role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 120, cache_read_input_tokens: 800, output_tokens: 45 }, content: [{ type: "thinking", thinking: "Check JWT validation", signature: "EqoBCkYIAxgCIkBAnthropicResumeSigXYZ123==" }] } },
  { type: "assistant", uuid: "a2", parentUuid: "a1", sessionId: "claude-sig-1", cwd: "/Users/dev/secret-repo", timestamp: "2026-09-01T10:00:02.000Z", message: { id: "msg_1", role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 120, cache_read_input_tokens: 800, output_tokens: 45 }, stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "src/auth.ts" } }] } },
  { type: "user", uuid: "u2", parentUuid: "a2", sessionId: "claude-sig-1", cwd: "/Users/dev/secret-repo", timestamp: "2026-09-01T10:00:03.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "export function verifyJwt() { return true; }" }] } },
  { type: "assistant", uuid: "a3", parentUuid: "u2", sessionId: "claude-sig-1", cwd: "/Users/dev/secret-repo", timestamp: "2026-09-01T10:00:04.000Z", message: { id: "msg_2", role: "assistant", model: "claude-sonnet-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "Auth middleware verified." }] } },
].map(e => JSON.stringify(e)).join("\n") + "\n";

const CODEX_ENCRYPTED_FIXTURE = [
  { timestamp: "2026-09-01T11:00:00.000Z", type: "session_meta", payload: { id: "codex-enc-1", cwd: "/Users/dev/private-codex", cli_version: "0.36.0", model_provider: "openai", timestamp: "2026-09-01T11:00:00.000Z" } },
  { timestamp: "2026-09-01T11:00:01.000Z", type: "turn_context", payload: { cwd: "/Users/dev/private-codex", model: "o4-mini", approval_policy: "never" } },
  { timestamp: "2026-09-01T11:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run build" }] } },
  { timestamp: "2026-09-01T11:00:03.000Z", type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Need to run npm test" }], content: null, encrypted_content: "gAAAAABoCodexEncryptedOpaqueBlob999==" } },
  { timestamp: "2026-09-01T11:00:04.000Z", type: "response_item", payload: { type: "function_call", call_id: "call_raw_1", name: "shell", arguments: '{"cmd":"npm test' } },
  { timestamp: "2026-09-01T11:00:05.000Z", type: "response_item", payload: { type: "function_call_output", call_id: "call_raw_1", output: "syntax error: partial args" } },
].map(e => JSON.stringify(e)).join("\n") + "\n";

test("ASP -> USF(local) -> ASP preserves Claude thinking.signature with 100% lossless round-trip", () => {
  const original = importClaudeSession(CLAUDE_SIG_FIXTURE).bundle;
  const { envelope, report: toUsfReport } = aspBundleToUsf(original, { profile: "local" });
  assert.equal(toUsfReport.lossless, true);
  assert.equal(envelope.session.usf, 1);
  assert.equal(envelope.workspace?.cwd, "/Users/dev/secret-repo");
  assert.ok(envelope.x_asp_opaque?.thinkingSignatures?.some(s => s.signature === "EqoBCkYIAxgCIkBAnthropicResumeSigXYZ123=="));

  const verified = verifyUsfEnvelope(envelope);
  assert.equal(verified.ok, true, verified.errors.join("; "));
  assert.equal(verified.profile, "local");
  assert.equal(envelope.session.turns[0]!.parent, null);

  // Anthropic cache_read_input_tokens normalized so cached <= input
  const firstAssistant = envelope.session.turns[0]!.items.find(i => i.type === "assistant");
  assert.ok(firstAssistant && firstAssistant.type === "assistant");
  assert.ok((firstAssistant.usage?.cached_input_tokens ?? 0) <= (firstAssistant.usage?.input_tokens ?? 0));

  // Round-trip back to ASP and validate integrity
  const { bundle: restored, report: toAspReport } = usfToAspBundle(envelope);
  assert.equal(toAspReport.lossless, true);
  validateBundle(restored);
  assert.equal(restored.integrity?.digest, original.integrity?.digest);
  const restoredThinking = restored.pivot.messages.flatMap(m => m.blocks).find(b => b.type === "thinking");
  assert.ok(restoredThinking && restoredThinking.type === "thinking");
  assert.equal(restoredThinking.signature, "EqoBCkYIAxgCIkBAnthropicResumeSigXYZ123==");
});

test("ASP -> USF(local) -> ASP preserves Codex encrypted_reasoning AND malformed partial JSON args with raw:true", () => {
  const original = importCodexSession(CODEX_ENCRYPTED_FIXTURE).bundle;
  const { envelope } = aspBundleToUsf(original, { profile: "local" });
  assert.equal(verifyUsfEnvelope(envelope).ok, true);

  // Malformed partial tool call arguments get injective raw: true
  const assistant = envelope.session.turns[0]!.items.find(i => i.type === "assistant");
  assert.ok(assistant && assistant.type === "assistant");
  const callPart = assistant.parts.find(p => p.type === "tool_call");
  assert.ok(callPart && callPart.type === "tool_call");
  assert.equal(callPart.raw, true);
  assert.equal(callPart.arguments, '{"cmd":"npm test');

  const reasoningPart = assistant.parts.find(p => p.type === "reasoning");
  assert.ok(reasoningPart && reasoningPart.type === "reasoning");
  assert.equal(reasoningPart.encrypted_content, "gAAAAABoCodexEncryptedOpaqueBlob999==");

  // Lossless roundtrip back to ASP
  const { bundle: restored } = usfToAspBundle(envelope);
  validateBundle(restored);
  const encBlock = restored.pivot.messages.flatMap(m => m.blocks).find(b => b.type === "unknown" && b.nativeType === "codex.encrypted_reasoning");
  assert.ok(encBlock && encBlock.type === "unknown");
  assert.equal((encBlock.value as { encrypted_content: string }).encrypted_content, "gAAAAABoCodexEncryptedOpaqueBlob999==");
});

test("USF(local) -> USF(published) strips origin, cwd, x_asp_opaque, opaque signatures, prunes inactive/hidden branches, and recomputes sparse parent & pt1_ IDs", () => {
  const { turns } = finalizeTurns(
    [
      {
        originalId: "t0",
        parentOriginalId: null,
        cwd: "/Users/alice/secret",
        timestamp: "2026-09-01T12:00:00.000Z",
        items: [
          { type: "system", category: "instruction", text: "Be concise." },
          { type: "user", content: "Plan architecture" },
          {
            type: "assistant",
            model: "claude-sonnet-4-5",
            parts: [
              { type: "reasoning", text: "Draft 1", signature: "secret-sig-1", encrypted_content: "secret-enc-1" },
              { type: "text", text: "Initial plan" },
            ],
          },
        ],
      },
      {
        originalId: "t1_dead",
        parentOriginalId: "t0",
        cwd: "/Users/alice/secret",
        state: "inactive",
        timestamp: "2026-09-01T12:01:00.000Z",
        items: [{ type: "user", content: "Rewound branch that was abandoned" }],
      },
      {
        originalId: "t2_hidden",
        parentOriginalId: "t1_dead",
        state: "hidden",
        timestamp: "2026-09-01T12:01:30.000Z",
        items: [{ type: "system", category: "lifecycle", text: "internal compaction marker" }],
      },
      {
        originalId: "t3_active_branch",
        parentOriginalId: "t0", // explicit branch off t0!
        cwd: "/Users/alice/secret",
        timestamp: "2026-09-01T12:02:00.000Z",
        items: [{ type: "user", content: "Final chosen direction" }],
      },
    ],
    "local",
  );

  // In local mode, t3_active_branch has explicit parent pointing back to t0 (not adjacent t2_hidden)
  assert.equal(turns[0]!.parent, null);
  assert.equal("parent" in turns[1]!, false); // sparse linear continuation from t0
  assert.equal(turns[3]!.parent, turns[0]!.id); // explicit branch!
  assert.deepEqual(resolveTurnParents(turns), [null, turns[0]!.id, turns[1]!.id, turns[0]!.id]);

  const localEnv: UsfEnvelope = {
    origin: { host: "macbook.local", user: "alice", source_path: "/Users/alice/.claude/x.jsonl" },
    workspace: { cwd: "/Users/alice/secret", repo: "agent-session-protocol/universal-session-log" },
    session: { usf: 1, id: "branch-test-1", harness: { name: "claude" }, turns },
  };
  assert.equal(verifyUsfEnvelope(localEnv).ok, true);

  const { envelope: pub, report } = publishUsfEnvelope(localEnv);
  assert.equal(report.lossless, false);
  assert.ok(report.droppedFields.includes("origin"));
  assert.ok(report.droppedFields.includes("workspace.cwd"));
  assert.ok(report.droppedFields.includes("turn.state:inactive"));
  assert.ok(report.strippedOpaquePayloads.includes("thinking.signature"));
  assert.ok(report.strippedOpaquePayloads.includes("codex.encrypted_reasoning"));

  assert.equal(pub.origin, undefined);
  assert.equal(pub.workspace?.cwd, undefined);
  assert.equal(pub.workspace?.repo, "agent-session-protocol/universal-session-log");
  assert.equal(pub.x_asp_opaque, undefined);
  assert.equal(pub.session.turns.length, 2);
  assert.match(pub.session.turns[0]!.id, /^pt1_[0-9a-f]{64}$/);
  assert.match(pub.session.turns[1]!.id, /^pt1_[0-9a-f]{64}$/);
  // After pruning t1_dead & t2_hidden, t3_active_branch is now directly after t0 so sparse parent is omitted!
  assert.equal(pub.session.turns[0]!.parent, null);
  assert.equal("parent" in pub.session.turns[1]!, false);

  const pubCheck = verifyUsfEnvelope(pub);
  assert.equal(pubCheck.ok, true, pubCheck.errors.join("; "));
  assert.equal(pubCheck.profile, "published");

  // Re-importing published USF into ASP produces a valid asp-bundle/v2 without x_asp_opaque
  const { bundle: fromPub } = usfToAspBundle(pub);
  validateBundle(fromPub);
  assert.equal(fromPub.pivot.cwd, undefined);
});

test("USF streaming .usf.jsonl round-trip and tamper detection", () => {
  const original = importClaudeSession(CLAUDE_SIG_FIXTURE).bundle;
  const { envelope } = aspBundleToUsf(original, { profile: "local" });
  const jsonl = serializeUsfJsonl(envelope);
  const parsed = parseUsfJsonl(jsonl);
  assert.equal(serializeUsfJson(parsed, false), serializeUsfJson(envelope, false));

  // Mutating a turn line causes footer SHA-256 digest verification to reject
  const tampered = jsonl.replace("Auth middleware verified.", "Auth middleware tampered!");
  assert.throws(() => parseUsfJsonl(tampered), /digest mismatch/);

  // Direct JSON roundtrip
  const parsedJson = parseUsfJson(serializeUsfJson(envelope));
  assert.equal(verifyUsfEnvelope(parsedJson).ok, true);

  // encodeUsfToolArguments distinguishes valid JSON vs partial JSON
  assert.deepEqual(encodeUsfToolArguments('{"a":1}'), { arguments: { a: 1 } });
  assert.deepEqual(encodeUsfToolArguments('{"a":1'), { arguments: '{"a":1', raw: true });
});

test("published USF scrubs session metadata and rejects residue anywhere in the envelope", () => {
  const { envelope } = aspBundleToUsf(importClaudeSession(CLAUDE_SIG_FIXTURE).bundle, { profile: "local" });
  const path = "/Users/alice/private-start";
  const local = {
    ...envelope,
    session: {
      ...envelope.session, id: path, title: path, started_by: path, harness: { name: path, version: path },
      created_at: "2026-09-01T10:00:00Z",
    },
  };
  const { envelope: pub, report } = publishUsfEnvelope(local);
  assert.equal(local.session.started_by, path);
  assert.equal(pub.session.started_by, "~/private-start");
  assert.equal(pub.session.created_at, local.session.created_at);
  assert.doesNotMatch(JSON.stringify(pub), /\/Users\/alice/);
  assert.ok(report.droppedFields.includes("path.home"));
  assert.equal(verifyUsfEnvelope(pub).ok, true);
  const dirty = verifyUsfEnvelope({
    ...pub, workspace: { repo: path }, session: { ...pub.session, started_by: path, harness: { name: path } },
  });
  assert.equal(dirty.ok, false);
  for (const pointer of ["/session/started_by", "/session/harness/name", "/workspace/repo"]) {
    assert.ok(dirty.errors.some(e => e.includes(pointer)), pointer);
  }
});
