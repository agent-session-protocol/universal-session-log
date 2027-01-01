import assert from "node:assert/strict";
import { test } from "node:test";
import { importPiSession, exportPiSession } from "../src/pi.js";
import { serializeBundle, sha256Of, validateBundle, type SessionBundle } from "../src/bundle.js";

/**
 * Regression fixtures for the pi adapter's whole-file import crashes and the
 * silent-loss audit findings. Everything below is synthetic: structure follows
 * upstream packages/coding-agent/docs/session-format.md and message-types.md
 * (pin earendil-works/pi@200387122ca450d6387f033949423114a270b96c); all text,
 * commands, outputs and signatures are placeholders.
 */

const SESSION_ID = "019f0000-0000-7000-8000-0000000000aa";
const T0 = "2026-09-01T10:00:00.000Z";
const MS0 = 1_788_000_000_000; // placeholder message-level ms timestamps (per upstream docs)

type Entry = Record<string, unknown>;
type PayloadMessage = Record<string, unknown> & { details?: Entry; content?: Entry[] };

const USAGE = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function buildSession(entries: readonly Entry[], header: Entry = {}): string {
  const lines = [
    { type: "session", version: 3, id: SESSION_ID, timestamp: T0, cwd: "/tmp/pi-regression", ...header },
    ...entries,
  ];
  return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

function messageEntry(id: string, parentId: string | null, offsetSec: number, message: Entry): Entry {
  return { type: "message", id, parentId, timestamp: new Date(Date.parse(T0) + offsetSec * 1000).toISOString(), message };
}

/** The nested message of the message.completed event for one native entry id. */
function messageEvent(bundle: SessionBundle, entryId: string): PayloadMessage {
  const event = bundle.evidence.find(e => e.type === "message.completed" && e.source.nativeEventId === entryId);
  assert.ok(event, `message.completed evidence for entry ${entryId}`);
  return (event.payload as { message: PayloadMessage }).message;
}

function parseJsonl(jsonl: string): Array<Entry & { message: PayloadMessage }> {
  return jsonl.trim().split("\n").map(line => JSON.parse(line) as Entry & { message: PayloadMessage });
}

test("bashExecution messages import without crashing and round-trip natively", () => {
  const fixture = buildSession([
    messageEntry("aa000001", null, 1, { role: "user", content: [{ type: "text", text: "placeholder user request" }], timestamp: MS0 + 1000 }),
    messageEntry("aa000002", "aa000001", 2, { role: "bashExecution", command: "placeholder-command --flag", output: "placeholder output line", exitCode: 0, cancelled: false, truncated: false, timestamp: MS0 + 2000 }),
    messageEntry("aa000003", "aa000002", 3, { role: "assistant", content: [{ type: "text", text: "placeholder assistant reply" }], api: "placeholder-api", provider: "placeholder-provider", model: "placeholder-model", usage: USAGE, stopReason: "stop", timestamp: MS0 + 3000 }),
  ]);
  const { bundle } = importPiSession(fixture);
  validateBundle(bundle);
  const ordered = [...bundle.pivot.messages].sort((a, b) => a.order - b.order);
  assert.deepEqual(ordered.map(m => m.role), ["user", "unknown", "assistant"]);
  // native role and structured fields are preserved in evidence details
  const projected = messageEvent(bundle, "aa000002");
  assert.equal(projected.role, "unknown");
  const details = projected.details ?? {};
  const annotations = details["usl.pi"] as Entry;
  assert.equal(annotations.nativeRole, "bashExecution");
  assert.equal(details.command, "placeholder-command --flag");
  assert.equal(details.output, "placeholder output line");
  assert.equal(details.exitCode, 0);
  assert.equal(details.cancelled, false);
  assert.equal(details.truncated, false);
  // the downgrade is declared in loss and fidelity
  assert.ok(bundle.loss.some(l => l.includes("bashExecution")), JSON.stringify(bundle.loss));
  assert.ok(bundle.fidelity.some(f => f.axis === "message-roles" && f.level === "partial" && f.detail.includes("bashExecution")));
  // export rebuilds the native bashExecution message
  const { jsonl } = exportPiSession(bundle);
  assert.ok(!jsonl.includes("usl.pi"), "adapter annotations must not leak into pi output");
  const lines = parseJsonl(jsonl);
  const bash = lines.find(l => l.type === "message" && l.message.role === "bashExecution");
  assert.ok(bash, "exported bashExecution entry");
  assert.equal(bash.message.command, "placeholder-command --flag");
  assert.equal(bash.message.output, "placeholder output line");
  assert.equal(bash.message.exitCode, 0);
  assert.equal(bash.message.cancelled, false);
  assert.equal(bash.message.truncated, false);
  assert.equal(bash.message.timestamp, MS0 + 2000);
  // assistant provider fields survive the same round trip
  const assistant = lines.find(l => l.type === "message" && l.message.role === "assistant");
  assert.equal(assistant?.message.api, "placeholder-api");
  assert.equal(assistant?.message.provider, "placeholder-provider");
  // byte-level fixed point and stable event identity
  const second = importPiSession(jsonl).bundle;
  validateBundle(second);
  assert.deepEqual(second.evidence.map(e => e.eventId), bundle.evidence.map(e => e.eventId));
  assert.equal(exportPiSession(second).jsonl, jsonl);
});

test("a >2MB toolResult image is externalized instead of rejecting the file", () => {
  const bigData = "QUJD".repeat(600_000); // 2.4 MB of placeholder base64
  const fixture = buildSession([
    messageEntry("bb000001", null, 1, { role: "user", content: [{ type: "text", text: "placeholder label request" }], timestamp: MS0 + 1000 }),
    messageEntry("bb000002", "bb000001", 2, { role: "assistant", content: [{ type: "toolCall", id: "call_big1", name: "placeholder-vision", arguments: { path: "placeholder.png" } }], api: "placeholder-api", provider: "placeholder-provider", model: "placeholder-model", usage: USAGE, stopReason: "toolUse", timestamp: MS0 + 2000 }),
    messageEntry("bb000003", "bb000002", 3, { role: "toolResult", toolCallId: "call_big1", toolName: "placeholder-vision", content: [{ type: "text", text: "placeholder caption" }, { type: "image", mimeType: "image/png", data: bigData }], isError: false, timestamp: MS0 + 3000 }),
  ]);
  const first = importPiSession(fixture);
  validateBundle(first.bundle);
  // deterministic: re-import produces byte-identical bundles
  assert.equal(serializeBundle(importPiSession(fixture).bundle), serializeBundle(first.bundle));
  const { bundle } = first;
  // the original bytes are attested as a generated source artifact (deduped across events)
  const external = bundle.provenance?.sources.filter(s => s.role === "externalized-payload") ?? [];
  assert.equal(external.length, 1);
  assert.equal(external[0]!.size, Buffer.byteLength(bigData));
  assert.equal(external[0]!.sha256, sha256Of(bigData));
  assert.ok(external[0]!.logicalPath.startsWith("externalized/"));
  assert.equal(external[0]!.captureMode, "generated-snapshot");
  assert.ok(bundle.loss.some(l => l.includes("externalized")), JSON.stringify(bundle.loss));
  assert.ok(bundle.fidelity.some(f => f.axis === "large-payloads" && f.level === "partial"));
  // the inline image block keeps a valid shape with a uri reference, not the payload
  const projected = messageEvent(bundle, "bb000003");
  const image = (projected.content ?? []).find(b => b.type === "image");
  assert.ok(image, "projected image block");
  assert.equal(image.data, undefined);
  assert.ok(String(image.uri).startsWith("usl-source:externalized/"));
  // every event payload is inside the schema size bounds
  for (const event of bundle.evidence) assert.ok(Buffer.byteLength(JSON.stringify(event.payload)) < 4_000_000);
  // export stays inside pi-safe string bounds and declares the loss
  const { jsonl, loss } = exportPiSession(bundle);
  assert.ok(loss.some(l => l.includes("externalized")), JSON.stringify(loss));
  assert.ok(!jsonl.includes(bigData.slice(0, 4096)), "raw image bytes are not re-inlined");
  const walkStrings = (value: unknown): void => {
    if (typeof value === "string") { assert.ok(Buffer.byteLength(value) <= 2_000_000, "exported string within bounds"); return; }
    if (Array.isArray(value)) { value.forEach(walkStrings); return; }
    if (value !== null && typeof value === "object") Object.values(value).forEach(walkStrings);
  };
  for (const line of jsonl.trim().split("\n")) walkStrings(JSON.parse(line));
  // re-import is crash-free and keeps stable event identity
  const reimported = importPiSession(jsonl).bundle;
  validateBundle(reimported);
  assert.deepEqual(reimported.evidence.map(e => e.eventId), bundle.evidence.map(e => e.eventId));
});

test("system prompt-patch fields are dropped with explicit declarations", () => {
  const fixture = buildSession([
    messageEntry("cc000001", null, 1, { role: "system", content: "", sections: { preamble: "placeholder preamble text", tools: "placeholder tool list" }, toolsAdded: [{ name: "placeholder-read", description: "placeholder description", parameters: {} }], timestamp: MS0 + 1000 }),
    messageEntry("cc000002", "cc000001", 2, { role: "user", content: [{ type: "text", text: "placeholder question" }], timestamp: MS0 + 2000 }),
  ]);
  const { bundle } = importPiSession(fixture);
  validateBundle(bundle);
  // the system message itself survives; the patch state is declared lost
  const ordered = [...bundle.pivot.messages].sort((a, b) => a.order - b.order);
  assert.deepEqual(ordered.map(m => m.role), ["system", "user"]);
  assert.ok(bundle.loss.some(l => l.includes("sections/toolsAdded/toolsRemoved")), JSON.stringify(bundle.loss));
  assert.ok(bundle.fidelity.some(f => f.axis === "system-prompt" && f.level === "dropped"));
  const { jsonl, loss } = exportPiSession(bundle);
  assert.ok(loss.some(l => l.includes("prompt-patch")), JSON.stringify(loss));
  const lines = parseJsonl(jsonl);
  const system = lines.find(l => l.type === "message" && l.message.role === "system");
  assert.ok(system, "exported system entry");
  assert.equal(system.message.sections, undefined);
  assert.equal(system.message.toolsAdded, undefined);
  assert.deepEqual(system.message.content, [{ type: "text", text: "" }]);
  // fixed point
  const second = importPiSession(jsonl).bundle;
  assert.equal(exportPiSession(second).jsonl, jsonl);
});

test("header parentSession is preserved in both directions", () => {
  const parentPath = "/tmp/placeholder-parent/session.jsonl";
  const fixture = buildSession([
    messageEntry("dd000001", null, 1, { role: "user", content: [{ type: "text", text: "placeholder fork question" }], timestamp: MS0 + 1000 }),
  ], { parentSession: parentPath });
  const { bundle } = importPiSession(fixture);
  validateBundle(bundle);
  const started = bundle.evidence.find(e => e.type === "session.started");
  assert.equal((started?.payload as Entry | undefined)?.previousSessionFile, parentPath);
  assert.ok(bundle.fidelity.some(f => f.axis === "session-lineage" && f.level === "preserved"));
  const { jsonl } = exportPiSession(bundle);
  const header = JSON.parse(jsonl.trim().split("\n")[0]!) as Entry;
  assert.equal(header.parentSession, parentPath);
  const second = importPiSession(jsonl).bundle;
  assert.equal(exportPiSession(second).jsonl, jsonl);
});

test("toolResult details/toolName/timestamp, toolResult images, and assistant provider fields round-trip", () => {
  const fixture = buildSession([
    messageEntry("ee000001", null, 1, { role: "user", content: [{ type: "text", text: "placeholder lookup" }], timestamp: MS0 + 1000 }),
    messageEntry("ee000002", "ee000001", 2, { role: "assistant", content: [{ type: "toolCall", id: "call_det1", name: "placeholder-tool", arguments: { query: "placeholder" } }], api: "placeholder-api", provider: "placeholder-provider", model: "placeholder-model", responseId: "resp_placeholder_1", responseModel: "placeholder-model-001", usage: USAGE, stopReason: "error", rawStopReason: "provider_placeholder_reason", errorMessage: "placeholder transient error", timestamp: MS0 + 2000 }),
    messageEntry("ee000003", "ee000002", 3, { role: "toolResult", toolCallId: "call_det1", toolName: "placeholder-tool", content: [{ type: "text", text: "placeholder result row" }, { type: "image", mimeType: "image/png", data: "cGxhY2Vob2xkZXI=" }], details: { rows: 2, truncated: false }, isError: false, timestamp: MS0 + 3000 }),
  ]);
  const { bundle } = importPiSession(fixture);
  validateBundle(bundle);
  const { jsonl } = exportPiSession(bundle);
  assert.ok(!jsonl.includes("usl.pi"), "adapter annotations must not leak into pi output");
  const lines = parseJsonl(jsonl);
  const toolResult = lines.find(l => l.type === "message" && l.message.role === "toolResult");
  assert.ok(toolResult, "exported toolResult entry");
  assert.equal(toolResult.message.toolName, "placeholder-tool");
  assert.deepEqual(toolResult.message.details, { rows: 2, truncated: false });
  assert.equal(toolResult.message.timestamp, MS0 + 3000);
  // the image block passes through as an image, not stringified JSON text
  assert.deepEqual((toolResult.message.content ?? [])[1], { type: "image", mimeType: "image/png", data: "cGxhY2Vob2xkZXI=" });
  const assistant = lines.find(l => l.type === "message" && l.message.role === "assistant");
  assert.ok(assistant, "exported assistant entry");
  assert.equal(assistant.message.api, "placeholder-api");
  assert.equal(assistant.message.provider, "placeholder-provider");
  assert.equal(assistant.message.responseId, "resp_placeholder_1");
  assert.equal(assistant.message.responseModel, "placeholder-model-001");
  assert.equal(assistant.message.rawStopReason, "provider_placeholder_reason");
  assert.equal(assistant.message.errorMessage, "placeholder transient error");
  const second = importPiSession(jsonl).bundle;
  validateBundle(second);
  assert.deepEqual(second.evidence.map(e => e.eventId), bundle.evidence.map(e => e.eventId));
  assert.equal(exportPiSession(second).jsonl, jsonl);
});

test("text textSignature values survive via evidence and re-attach on export", () => {
  const fixture = buildSession([
    messageEntry("ff000001", null, 1, { role: "user", content: [{ type: "text", text: "placeholder signed user text", textSignature: "opaque-user-sig" }], timestamp: MS0 + 1000 }),
    messageEntry("ff000002", "ff000001", 2, { role: "assistant", content: [{ type: "thinking", thinking: "placeholder thinking", thinkingSignature: "opaque-thinking-sig" }, { type: "text", text: "placeholder signed reply", textSignature: "opaque-assistant-sig" }], api: "placeholder-api", provider: "placeholder-provider", model: "placeholder-model", usage: USAGE, stopReason: "stop", timestamp: MS0 + 2000 }),
  ]);
  const { bundle } = importPiSession(fixture);
  validateBundle(bundle);
  // canonical text blocks do not carry signatures...
  for (const message of bundle.pivot.messages) for (const block of message.blocks) assert.equal((block as Entry).textSignature, undefined);
  // ...but evidence annotations preserve them (upstream: treat as opaque)
  const userProjected = messageEvent(bundle, "ff000001");
  assert.deepEqual((userProjected.details?.["usl.pi"] as Entry).textSignatures, [{ index: 0, textSignature: "opaque-user-sig" }]);
  const assistantProjected = messageEvent(bundle, "ff000002");
  assert.deepEqual((assistantProjected.details?.["usl.pi"] as Entry).textSignatures, [{ index: 1, textSignature: "opaque-assistant-sig" }]);
  assert.ok(bundle.fidelity.some(f => f.axis === "content-blocks" && f.detail.includes("textSignature")));
  // export re-attaches them to the right blocks
  const { jsonl } = exportPiSession(bundle);
  assert.ok(!jsonl.includes("usl.pi"), "adapter annotations must not leak into pi output");
  const lines = parseJsonl(jsonl);
  const user = lines.find(l => l.type === "message" && l.message.role === "user");
  assert.equal((user?.message.content ?? [])[0]?.textSignature, "opaque-user-sig");
  const assistant = lines.find(l => l.type === "message" && l.message.role === "assistant");
  assert.equal((assistant?.message.content ?? [])[1]?.textSignature, "opaque-assistant-sig");
  assert.equal((assistant?.message.content ?? [])[0]?.thinkingSignature, "opaque-thinking-sig");
  const second = importPiSession(jsonl).bundle;
  assert.deepEqual(second.evidence.map(e => e.eventId), bundle.evidence.map(e => e.eventId));
  assert.equal(exportPiSession(second).jsonl, jsonl);
});

test("an unknown future role downgrades without crashing and is declared", () => {
  const fixture = buildSession([
    messageEntry("0a000001", null, 1, { role: "user", content: [{ type: "text", text: "placeholder prompt" }], timestamp: MS0 + 1000 }),
    messageEntry("0a000002", "0a000001", 2, { role: "futureRole", note: "placeholder future field", content: [{ type: "text", text: "placeholder future content" }], timestamp: MS0 + 2000 }),
  ]);
  const { bundle } = importPiSession(fixture);
  validateBundle(bundle);
  const ordered = [...bundle.pivot.messages].sort((a, b) => a.order - b.order);
  assert.deepEqual(ordered.map(m => m.role), ["user", "unknown"]);
  const projected = messageEvent(bundle, "0a000002");
  assert.equal((projected.details?.["usl.pi"] as Entry).nativeRole, "futureRole");
  assert.equal(projected.details?.note, "placeholder future field");
  assert.ok(bundle.loss.some(l => l.includes("futureRole")), JSON.stringify(bundle.loss));
  const { jsonl } = exportPiSession(bundle);
  const future = parseJsonl(jsonl).find(l => l.type === "message" && l.message.role === "futureRole");
  assert.ok(future, "unknown native role rebuilt on export");
  assert.equal(future.message.note, "placeholder future field");
  assert.deepEqual(future.message.content, [{ type: "text", text: "placeholder future content" }]);
  assert.equal(exportPiSession(importPiSession(jsonl).bundle).jsonl, jsonl);
});

test("schema-bounded fields that fail validation (e.g. empty responseId) overflow instead of crashing", () => {
  // Real sessions carry responseId:"" on aborted/error responses; the schema's
  // bounded() requires non-empty strings, so the value must overflow intact.
  const fixture = buildSession([
    messageEntry("0b000001", null, 1, { role: "user", content: [{ type: "text", text: "placeholder prompt" }], timestamp: MS0 + 1000 }),
    messageEntry("0b000002", "0b000001", 2, { role: "assistant", content: [{ type: "text", text: "placeholder partial reply" }], api: "placeholder-api", provider: "placeholder-provider", model: "placeholder-model", responseId: "", usage: USAGE, stopReason: "error", errorMessage: "placeholder provider failure", timestamp: MS0 + 2000 }),
  ]);
  const { bundle } = importPiSession(fixture);
  validateBundle(bundle);
  const projected = messageEvent(bundle, "0b000002");
  assert.equal(projected.responseId, undefined);
  const annotations = projected.details?.["usl.pi"] as Entry;
  assert.equal((annotations.overflow as Entry).responseId, "");
  const { jsonl } = exportPiSession(bundle);
  const assistant = parseJsonl(jsonl).find(l => l.type === "message" && l.message.role === "assistant");
  assert.equal(assistant?.message.responseId, "");
  assert.equal(assistant?.message.errorMessage, "placeholder provider failure");
  assert.equal(exportPiSession(importPiSession(jsonl).bundle).jsonl, jsonl);
});
