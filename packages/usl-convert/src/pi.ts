import { readFileSync } from "node:fs";
import {
  jsonValue,
  stableId,
  type AgentEventEnvelope,
  type AgentSessionEventType,
  type ContentBlock,
} from "./asp-schema/agent-session-contracts.js";
import { HARNESSES, makeBundle, makeSourceArtifact, makeSourceProvenance, sha256Of, type FidelityAxis, type SessionBundle, type SourceArtifact } from "./bundle.js";
import { EvidenceBuilder, importSourceFor, type EmitOptions } from "./evidence.js";
import { buildSnapshot } from "./materialize.js";

/**
 * pi session file <-> asp-bundle.
 *
 * pi stores sessions as JSONL under
 *   ~/.pi/agent/sessions/<cwd-with-dashes>/<ISO-ts>_<uuid>.jsonl
 * Entry types observed in the wild: session, model_change,
 * thinking_level_change, custom, custom_message, message.
 * message roles: user | assistant | toolResult | system | bashExecution;
 * content blocks: text, thinking, toolCall, toolResult, image.
 *
 * Robustness rules (pinned by test/pi-regression.test.ts):
 * - Roles outside the ASP canonical set (e.g. bashExecution, future roles)
 *   never crash import: the message is projected with role "unknown" while
 *   every native field is preserved in message details under "usl.pi".
 * - Payload strings over EXTERNAL_STRING_LIMIT bytes are externalized to
 *   generated source artifacts; inline values become sha256 markers, so one
 *   oversized toolResult image can no longer reject a whole session file.
 */

type Record = { [key: string]: unknown };
const record = (value: unknown): Record => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record : {});
const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
const iso = (value: unknown): string => (typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : new Date(0).toISOString());

/** Nested-message keys that pass validateMessage's exact-key check. */
const MESSAGE_KEYS = new Set(["role", "content", "toolCallId", "toolResultId", "toolName", "details", "isError", "timestamp", "api", "provider", "model", "usage", "stopReason", "error", "thinking", "contentTypes", "markers", "modelPresent", "usageKeys", "byteLength", "responseId", "responseModel", "rawStopReason", "errorMessage"]);
/** Roles validateMessage accepts without a downgrade. */
const KNOWN_MESSAGE_ROLES = new Set(["system", "user", "assistant", "tool", "toolResult", "unknown"]);
/** Adapter-private annotations inside message details; stripped on export. */
const ANNOTATION_KEY = "usl.pi";
/** String-length ceilings mirroring validateMessage's bounded() checks. */
const BOUNDED_MESSAGE_STRING_LIMITS: ReadonlyArray<readonly [string, number]> = [["toolCallId", 1024], ["toolResultId", 1024], ["toolName", 1024], ["api", 1024], ["provider", 1024], ["stopReason", 1024], ["responseId", 1024], ["responseModel", 1024], ["rawStopReason", 1024], ["errorMessage", 8192]];

// ---------------------------------------------------------------------------
// Oversized payload strings: the event schema rejects strings over 2 MB and
// payloads over 4 MB. Externalize them to generated source artifacts so one
// giant toolResult image cannot reject a whole session file.
// ---------------------------------------------------------------------------
const EXTERNAL_STRING_LIMIT = 1_000_000; // bytes, comfortably under the 2 MB schema bound
const EXTERNAL_TOTAL_LIMIT = 3_500_000; // bytes, comfortably under the 4 MB schema bound
const EXTERNALIZED_URI_PREFIX = "usl-source:externalized/";

function recordExternalized(value: string, sink: Map<string, SourceArtifact>): SourceArtifact {
  const sha256 = sha256Of(value);
  const existing = sink.get(sha256);
  if (existing) return existing;
  const artifact = makeSourceArtifact({ bytes: value, logicalPath: `externalized/${sha256}.txt`, role: "externalized-payload", captureMode: "generated-snapshot" });
  sink.set(sha256, artifact);
  return artifact;
}
function externalMarker(artifact: SourceArtifact): string {
  return `[usl-convert: oversized string externalized; ${artifact.size} bytes; sha256:${artifact.sha256}; artifact: ${artifact.logicalPath}]`;
}
function externalizeOversizedStrings(value: unknown, threshold: number, sink: Map<string, SourceArtifact>): unknown {
  if (typeof value === "string") {
    if (Buffer.byteLength(value) <= threshold) return value;
    return externalMarker(recordExternalized(value, sink));
  }
  if (Array.isArray(value)) return value.map(item => externalizeOversizedStrings(item, threshold, sink));
  if (value !== null && typeof value === "object") {
    const source = value as Record;
    // Image blocks stay schema-valid when their inline data moves to a uri reference.
    if (typeof source.data === "string" && Buffer.byteLength(source.data) > threshold && (source.type === "image" || source.type === "image_url" || typeof source.mimeType === "string")) {
      const artifact = recordExternalized(source.data, sink);
      const output: Record = {};
      for (const [key, item] of Object.entries(source)) if (key !== "data") output[key] = externalizeOversizedStrings(item, threshold, sink);
      output.uri = `${EXTERNALIZED_URI_PREFIX}${artifact.logicalPath}`;
      return output;
    }
    const output: Record = {};
    for (const [key, item] of Object.entries(source)) output[key] = externalizeOversizedStrings(item, threshold, sink);
    return output;
  }
  return value;
}
/** Bring one event payload inside the schema bounds; no-op for ordinary payloads. */
function boundEventPayload(value: unknown, sink: Map<string, SourceArtifact>): unknown {
  let sawLargeString = false;
  let totalStringBytes = 0;
  const scan = (item: unknown): void => {
    if (typeof item === "string") { const bytes = Buffer.byteLength(item); totalStringBytes += bytes; if (bytes > 65_536) sawLargeString = true; return; }
    if (Array.isArray(item)) { for (const entry of item) scan(entry); return; }
    if (item !== null && typeof item === "object") for (const entry of Object.values(item as Record)) scan(entry);
  };
  scan(value);
  if (!sawLargeString && totalStringBytes <= EXTERNAL_TOTAL_LIMIT) return value;
  let threshold = EXTERNAL_STRING_LIMIT;
  let result = externalizeOversizedStrings(value, threshold, sink);
  // Many mid-size strings can sum over the total bound; lower the threshold
  // deterministically until the payload fits (restarting from the original).
  for (let iteration = 0; Buffer.byteLength(JSON.stringify(result)) > EXTERNAL_TOTAL_LIMIT && iteration < 6; iteration += 1) {
    threshold = Math.floor(threshold / 4);
    if (threshold < 16_000) break;
    result = externalizeOversizedStrings(value, threshold, sink);
  }
  return result;
}

function piBlocksToCanonical(content: unknown): ContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.map((item): ContentBlock => {
    if (typeof item === "string") return { type: "text", text: item };
    const block = record(item);
    const type = String(block.type ?? "unknown");
    if (type === "text") return { type: "text", text: String(block.text ?? "") };
    if (type === "thinking" || type === "reasoning") return { type: "thinking", text: String(block.thinking ?? block.text ?? ""), ...(typeof (block.signature ?? block.thinkingSignature) === "string" ? { signature: String(block.signature ?? block.thinkingSignature) } : {}) };
    if (type === "toolCall") return { type: "tool-call", toolCallId: String(block.id ?? block.toolCallId ?? ""), name: String(block.name ?? block.toolName ?? "unknown"), arguments: jsonValue(block.arguments ?? block.args ?? block.input ?? {}) };
    if (type === "toolResult") return { type: "tool-result", toolCallId: String(block.toolCallId ?? block.tool_use_id ?? ""), toolResultId: String(block.toolResultId ?? block.id ?? `result:${block.toolCallId ?? block.tool_use_id ?? ""}`), content: jsonValue(block.content ?? block.result ?? null), isError: block.isError === true };
    if (type === "image" || type === "image_url") return { type: "image", mimeType: String(block.mimeType ?? block.media_type ?? "application/octet-stream"), ...(typeof block.data === "string" ? { data: block.data } : {}), ...(typeof (block.uri ?? block.url) === "string" ? { uri: String(block.uri ?? block.url) } : {}), ...(typeof block.alt === "string" ? { alt: block.alt } : {}) };
    // Idempotency: an already-canonical unknown block must not be double-
    // wrapped, or its nativeType (e.g. codex.encrypted_reasoning) is lost.
    if (type === "unknown" && typeof block.nativeType === "string" && Object.prototype.hasOwnProperty.call(block, "value")) return { type: "unknown", nativeType: String(block.nativeType), value: jsonValue(block.value) };
    return { type: "unknown", nativeType: type, value: jsonValue(item) };
  });
}

/** Project a pi message into the nested-message payload shape the ASP schema validates.
 * Nothing may throw here and nothing native may silently vanish:
 * - roles outside the canonical set are downgraded to "unknown"; the native role
 *   and every native field are kept in details under ANNOTATION_KEY.
 * - opaque text textSignature values are collected into details annotations
 *   (canonical text blocks cannot carry them).
 * - strings longer than validateMessage's bounded() ceilings overflow intact
 *   into details annotations instead of crashing the whole import. */
function projectPiMessage(value: unknown): Record {
  const source = record(value);
  const output: Record = {};
  for (const key of MESSAGE_KEYS) if (source[key] !== undefined && key !== "content") output[key] = jsonValue(source[key]);
  if (source.content !== undefined) output.content = piBlocksToCanonical(source.content);
  const annotations: Record = {};
  // Values validateMessage's bounded() would reject (empty, over-long, or not
  // a string at all — real sessions carry e.g. responseId:"" on errors) move
  // intact into annotations instead of crashing the whole import.
  for (const [key, limit] of BOUNDED_MESSAGE_STRING_LIMITS) {
    const item = output[key];
    if (item !== undefined && (typeof item !== "string" || item.length === 0 || item.length > limit)) {
      const overflow = record(annotations.overflow);
      overflow[key] = item;
      annotations.overflow = overflow;
      delete output[key];
    }
  }
  if (Array.isArray(source.content)) {
    const textSignatures: Record[] = [];
    for (const [index, item] of source.content.entries()) {
      const block = record(item);
      if (String(block.type ?? "") === "text" && typeof block.textSignature === "string") textSignatures.push({ index, textSignature: block.textSignature });
    }
    if (textSignatures.length > 0) annotations.textSignatures = textSignatures;
  }
  const rawRole = str(source.role) ?? "unknown";
  if (!KNOWN_MESSAGE_ROLES.has(rawRole)) {
    annotations.nativeRole = rawRole;
    const nativeFields: Record = {};
    for (const [key, item] of Object.entries(source)) if (key !== "role" && key !== "content" && key !== "details") nativeFields[key] = jsonValue(item);
    output.role = "unknown";
    output.details = { ...nativeFields, ...record(output.details), [ANNOTATION_KEY]: annotations };
  } else if (Object.keys(annotations).length > 0) {
    output.details = { ...record(output.details), [ANNOTATION_KEY]: annotations };
  }
  return output;
}

export interface PiImportOptions {
  /** Optional source path for provenance; sha256 is computed from the raw text. */
  readonly sourcePath?: string;
}

export interface PiImportResult {
  readonly bundle: SessionBundle;
}

export function importPiSession(text: string, options: PiImportOptions = {}): PiImportResult {
  const digest = sha256Of(text);
  const loss: string[] = [];
  const lines = text.split("\n").filter(line => line.trim().length > 0);

  const sessionEntry = lines.map(line => { try { return JSON.parse(line) as unknown; } catch { return null; } })
    .find(entry => entry !== null && record(entry).type === "session");
  const session = record(sessionEntry);
  const sessionId = str(session.id);
  if (!sessionId) throw new Error("pi session file has no session entry with an id");
  const source = importSourceFor(sessionId, digest);
  const builder = new EvidenceBuilder(source);
  const cwd = str(session.cwd);
  const parentSession = str(session.parentSession);
  if (parentSession && parentSession.length > 4096) loss.push("header parentSession exceeds 4096 bytes; dropped from the session.started payload");
  const externalized = new Map<string, SourceArtifact>();

  builder.emit("session.started", { reason: "import", ...(cwd ? { cwd } : {}), ...(parentSession && parentSession.length <= 4096 ? { previousSessionFile: parentSession } : {}) }, { nativeEventId: str(session.id), timestamp: iso(session.timestamp), correlation: { agentSessionId: source.agentSessionId } });

  let model: { provider?: string; modelId?: string } | undefined;
  let thinkingLevel: string | undefined;
  let currentRun: { runId: string; turnId: string; seed: string; startedAt: string } | undefined;
  let messageIndex = 0;
  let toolIndex = 0;
  const declaredTools = new Map<string, { name: string; arguments: unknown }>();

  const closeRun = (): void => {
    if (!currentRun) return;
    const { runId, turnId } = currentRun;
    const last = builder.events[builder.events.length - 1];
    builder.emit("turn.completed", { turnIndex: 0, state: "completed" }, { timestamp: last?.timestamp, correlation: { runId, turnId }, entityRevision: 2 });
    builder.emit("run.settled", { state: "completed", idle: true }, { timestamp: last?.timestamp, correlation: { runId }, entityRevision: 2 });
  };
  const openRun = (seed: string, startedAt: string): void => {
    const runId = `run:import:${stableId([sessionId, seed])}`;
    const turnId = `turn:${runId}:0`;
    currentRun = { runId, turnId, seed, startedAt };
    builder.emit("run.started", { state: "running", ...(model ? { modelPresent: true } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) }, { nativeEventId: `import:${seed}:run:start`, timestamp: startedAt, correlation: { runId }, entityRevision: 1 });
    builder.emit("turn.started", { turnIndex: 0, state: "running" }, { nativeEventId: `import:${seed}:turn:start`, timestamp: startedAt, correlation: { runId, turnId }, entityRevision: 1 });
  };

  // Every payload passes the size guard so an oversized string can never reject the file.
  const emitFor = (type: AgentSessionEventType, payload: unknown, options: EmitOptions) => builder.emit(type, boundEventPayload(payload, externalized), options);
  let systemPatchMessages = 0;
  const downgradedRoles = new Map<string, number>();

  for (const line of lines) {
    let entry: unknown;
    try { entry = JSON.parse(line); } catch (error) { throw new Error(`malformed pi session line: ${error instanceof Error ? error.message : String(error)}`); }
    const e = record(entry);
    const type = String(e.type ?? "unknown");
    const entryId = str(e.id);
    const timestamp = iso(e.timestamp);

    if (type === "session") continue; // already emitted
    if (type === "model_change") {
      model = { provider: str(e.provider), modelId: str(e.modelId) };
      emitFor("unknown.observed", { nativeType: "model_change", value: jsonValue({ provider: e.provider, modelId: e.modelId }) }, { nativeEventId: entryId, timestamp });
      continue;
    }
    if (type === "thinking_level_change") {
      thinkingLevel = str(e.thinkingLevel);
      emitFor("unknown.observed", { nativeType: "thinking_level_change", value: jsonValue({ thinkingLevel: e.thinkingLevel }) }, { nativeEventId: entryId, timestamp });
      continue;
    }
    if (type === "custom" || type === "custom_message") {
      const nativeType = `${type}:${String(e.customType ?? "unknown")}`;
      emitFor("unknown.observed", { nativeType, value: jsonValue(e) }, { nativeEventId: entryId, timestamp });
      continue;
    }
    if (type !== "message") {
      emitFor("unknown.observed", { nativeType: `entry:${type}`, value: jsonValue(e) }, { nativeEventId: entryId, timestamp });
      continue;
    }

    const message = record(e.message);
    const rawRole = str(message.role) ?? "unknown";
    if (rawRole === "user" || !currentRun) {
      closeRun();
      openRun(entryId ?? `entry:${builder.events.length}`, timestamp);
    }
    if (!entryId) throw new Error("pi message entry missing id");
    const runId = currentRun!.runId;
    const turnId = currentRun!.turnId;
    const messageId = `message:${stableId([sessionId, entryId])}`;
    const toolCallId = rawRole === "toolResult" ? str(message.toolCallId) : undefined;
    const toolIdentity = toolCallId ? { toolCallId, toolResultId: `result:${toolCallId}` } : undefined;

    if (rawRole === "system" && (message.sections !== undefined || message.toolsAdded !== undefined || message.toolsRemoved !== undefined || message.replace !== undefined)) systemPatchMessages += 1;

    if (rawRole === "assistant" && Array.isArray(message.content)) {
      for (const item of message.content) {
        const block = record(item);
        if (String(block.type) !== "toolCall") continue;
        const id = str(block.id ?? block.toolCallId);
        if (id) declaredTools.set(id, { name: String(block.name ?? block.toolName ?? "unknown"), arguments: jsonValue(block.arguments ?? block.args ?? block.input ?? {}) });
      }
    }

    const projected = projectPiMessage(message);
    const nativeRole = str(record(record(projected.details)[ANNOTATION_KEY]).nativeRole);
    if (nativeRole) downgradedRoles.set(nativeRole, (downgradedRoles.get(nativeRole) ?? 0) + 1);
    emitFor("message.completed", { message: projected, messageIndex: messageIndex++, state: "completed" }, { nativeEventId: entryId, timestamp, correlation: { runId, turnId, messageId, ...toolIdentity }, entityRevision: 1 });
    if (toolCallId) {
      const declared = declaredTools.get(toolCallId);
      const resultContent = jsonValue(message.content ?? null);
      const isError = message.isError === true;
      emitFor("tool.completed", { toolName: String(message.toolName ?? declared?.name ?? "unknown"), args: declared?.arguments ?? {}, result: resultContent, isError, state: isError ? "failed" : "completed", toolIndex: toolIndex++ }, { nativeEventId: entryId, timestamp, correlation: { runId, turnId, messageId, toolCallId, toolResultId: `result:${toolCallId}` }, entityRevision: 1 });
    }
  }
  closeRun();
  const last = builder.events[builder.events.length - 1];
  builder.emit("session.ended", { reason: "import complete", state: "exited" }, { timestamp: last?.timestamp });

  const declaredWithoutResult = [...declaredTools.keys()].filter(id => !builder.events.some(e => e.type === "tool.completed" && e.correlation?.toolCallId === id));
  if (declaredWithoutResult.length > 0) loss.push(`${declaredWithoutResult.length} tool call(s) without a matching toolResult entry remain in running state`);
  if (systemPatchMessages > 0) loss.push(`${systemPatchMessages} system message(s) carry prompt-patch fields (sections/toolsAdded/toolsRemoved/replace) that ASP does not model; dropped from the projection (bytes remain in the session-log source artifact)`);
  if (downgradedRoles.size > 0) {
    const kinds = [...downgradedRoles.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([role, count]) => `${role} x${count}`).join(", ");
    const total = [...downgradedRoles.values()].reduce((sum, count) => sum + count, 0);
    loss.push(`${total} message(s) with non-canonical native role(s) [${kinds}] downgraded to role "unknown"; native role and all fields preserved in message details under "${ANNOTATION_KEY}"`);
  }
  if (externalized.size > 0) {
    const totalBytes = [...externalized.values()].reduce((sum, artifact) => sum + artifact.size, 0);
    loss.push(`${externalized.size} oversized payload string(s) (${totalBytes} bytes) externalized to generated source artifacts (externalized/<sha256>.txt); inline values replaced with sha256 markers, bytes recoverable from the session-log source artifact`);
  }
  const snapshot = buildSnapshot({ agentSessionId: source.agentSessionId, nativeSessionId: sessionId, ...(cwd ? { cwd } : {}), evidence: builder.events });
  const fidelity: FidelityAxis[] = [
    { axis: "messages", level: "preserved", detail: "every message entry becomes a message.completed event; entries and their order are preserved" },
    { axis: "message-roles", level: "partial", detail: "user/assistant/system/toolResult map 1:1; other native roles (e.g. bashExecution) downgrade to role unknown with the native role and all native fields kept in message details (usl.pi.nativeRole)" },
    { axis: "content-blocks", level: "partial", detail: "text/thinking/toolCall/toolResult/image map to canonical blocks; unmapped blocks kept as typed unknown; opaque text textSignature values are kept in evidence details (usl.pi.textSignatures), not on canonical text blocks" },
    { axis: "tool-chain", level: "preserved", detail: "tool call declarations and results with stable native ids" },
    { axis: "thinking", level: "preserved", detail: "thinking text and signature" },
    { axis: "assistant-metadata", level: "partial", detail: "api/provider/model/usage/stopReason/responseId/responseModel/rawStopReason/errorMessage preserved in evidence; assistant thinkingLevel/providerThinkingLevel/diagnostics/deferred/endTurn are not modeled" },
    { axis: "system-prompt", level: "dropped", detail: "system message sections/toolsAdded/toolsRemoved/replace prompt-patch state is not modeled; bytes remain in the session-log source artifact" },
    { axis: "session-lineage", level: "preserved", detail: "header parentSession is preserved as session.started previousSessionFile and re-emitted on export" },
    { axis: "tree-entries", level: "evidence-only", detail: "compaction/branch_summary/context_edit/label/session_info/usage entries kept as unknown.observed; tree structure and compaction semantics are not modeled" },
    { axis: "run-boundaries", level: "partial", detail: "runs inferred from user messages; pi static logs do not record run lifecycle" },
    { axis: "turn-boundaries", level: "partial", detail: "one synthesized turn per inferred run" },
    { axis: "model-history", level: "evidence-only", detail: "model_change entries kept as unknown.observed" },
    { axis: "custom-entries", level: "evidence-only", detail: "custom/custom_message kept as unknown.observed" },
    { axis: "approvals", level: "not-in-source", detail: "pi session files do not record approval flows" },
    ...(externalized.size > 0 ? [{ axis: "large-payloads", level: "partial" as const, detail: `${externalized.size} oversized payload string(s) (>1 MB) externalized to generated source artifacts; inline values replaced with sha256 markers` }] : []),
  ];
  const bundle = makeBundle({
    native: { harness: "pi", sessionId, ...(options.sourcePath ? { sourcePath: options.sourcePath } : {}), sourceSha256: digest },
    provenance: makeSourceProvenance("pi", [makeSourceArtifact({ bytes: text, logicalPath: options.sourcePath, role: "session-log" }), ...externalized.values()]),
    pivot: snapshot,
    evidence: builder.events,
    fidelity,
    loss,
  });
  return { bundle };
}

export function importPiSessionFile(path: string): PiImportResult {
  return importPiSession(readFileSync(path, "utf8"), { sourcePath: path });
}

// ---------------------------------------------------------------------------
// Exporter: asp-bundle -> pi session JSONL
// ---------------------------------------------------------------------------

/** Images whose data was externalized at import cannot be re-inlined (the bundle
 * carries only artifact descriptors); emit a placeholder text block and declare it. */
function externalizedImagePlaceholder(uri: string, loss: string[]): Record {
  loss.push("image payload(s) externalized at import are not re-inlined on export; placeholder text block(s) written (bytes attested in the bundle source artifacts)");
  return { type: "text", text: `[usl-convert: image payload externalized at import; ${uri}]` };
}

function canonicalBlocksToPi(content: readonly ContentBlock[] | string, loss: string[]): unknown[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map(block => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "thinking") return { type: "thinking", thinking: block.text, ...(block.signature !== undefined ? { thinkingSignature: block.signature } : {}) };
    if (block.type === "tool-call") return { type: "toolCall", id: block.toolCallId, name: block.name, arguments: block.arguments };
    if (block.type === "image") {
      if (block.data === undefined && typeof block.uri === "string" && block.uri.startsWith(EXTERNALIZED_URI_PREFIX)) return externalizedImagePlaceholder(block.uri, loss);
      return { type: "image", ...(block.mimeType ? { mimeType: block.mimeType } : {}), ...(block.data !== undefined ? { data: block.data } : {}), ...(block.uri !== undefined ? { uri: block.uri } : {}), ...(block.alt !== undefined ? { alt: block.alt } : {}) };
    }
    if (block.type === "reference") return { type: "reference", uri: block.uri, ...(block.title !== undefined ? { title: block.title } : {}) };
    if (block.type === "unknown") return { type: "unknown", nativeType: block.nativeType, value: jsonValue(block.value) };
    return { type: "unknown", nativeType: block.type, value: jsonValue(block) };
  });
}

/** Tool-result content passthrough: pi toolResult messages embed content as pi
 * blocks; pass those through unchanged instead of re-encoding them. */
function toolResultContentToPi(content: unknown, loss: string[]): unknown[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (content === null || content === undefined) return [];
  if (Array.isArray(content)) {
    if (content.every(item => typeof item === "string")) return content.map(text => ({ type: "text", text }));
    return content.map(item => {
      const block = record(item);
      const type = String(block.type ?? "");
      if (type === "text") return { type: "text", text: String(block.text ?? ""), ...(typeof block.textSignature === "string" ? { textSignature: block.textSignature } : {}) };
      if (type === "thinking") return { type: "thinking", thinking: String(block.thinking ?? block.text ?? "") };
      if (type === "toolCall") return { type: "toolCall", id: String(block.id ?? block.toolCallId ?? ""), name: String(block.name ?? "unknown"), arguments: jsonValue(block.arguments ?? {}) };
      if (type === "toolResult") return { type: "toolResult", toolCallId: String(block.toolCallId ?? ""), content: jsonValue(block.content ?? null), isError: block.isError === true };
      // Images keep their native block shape instead of being stringified into JSON text.
      if (type === "image" || type === "image_url") {
        if (typeof block.data === "string") return { type: "image", mimeType: String(block.mimeType ?? block.media_type ?? "application/octet-stream"), data: block.data };
        const uri = str(block.uri ?? block.url);
        if (uri && uri.startsWith(EXTERNALIZED_URI_PREFIX)) return externalizedImagePlaceholder(uri, loss);
        return { type: "image", ...(str(block.mimeType ?? block.media_type) ? { mimeType: String(block.mimeType ?? block.media_type) } : {}), ...(uri ? { uri } : {}) };
      }
      return { type: "text", text: JSON.stringify(jsonValue(item)) };
    });
  }
  return [{ type: "text", text: JSON.stringify(jsonValue(content)) }];
}

/** Re-attach opaque textSignature values preserved in import annotations.
 * Indices line up because canonicalization maps content items 1:1. */
function reattachTextSignatures(content: unknown[], annotations: Record, loss: string[]): unknown[] {
  if (!Array.isArray(annotations.textSignatures)) return content;
  let unattached = 0;
  for (const item of annotations.textSignatures) {
    const entry = record(item);
    const index = typeof entry.index === "number" && Number.isSafeInteger(entry.index) ? entry.index : -1;
    const signature = str(entry.textSignature);
    const target = index >= 0 && index < content.length ? record(content[index]) : undefined;
    if (target && signature && String(target.type ?? "") === "text" && target.textSignature === undefined) content[index] = { ...target, textSignature: signature };
    else unattached += 1;
  }
  if (unattached > 0) loss.push(`${unattached} textSignature annotation(s) could not be re-attached to an exported text block; signature(s) remain in bundle evidence only`);
  return content;
}

function entryIdFor(bundle: SessionBundle, event: AgentEventEnvelope): string {
  const native = event.source.nativeEventId;
  if (native && /^[0-9a-f]{8,32}$/i.test(native)) return native.slice(0, 8);
  return stableId([bundle.native.sessionId, event.eventId]).slice(0, 8);
}

function uuidFrom(value: string): string {
  const hex = stableId(["uuid", value]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface PiExportResult {
  readonly jsonl: string;
  /** Suggested placement under ~/.pi/agent/sessions/<dir>/<file>.jsonl */
  readonly suggestedPath?: string;
  /** Declared losses of this export direction. */
  readonly loss: readonly string[];
}

export function exportPiSession(bundle: SessionBundle): PiExportResult {
  if (!(HARNESSES as readonly string[]).includes(bundle.native.harness)) throw new Error(`unsupported source harness: ${String(bundle.native.harness)}`);
  const loss: string[] = [];
  const lines: string[] = [];
  const sessionId = bundle.pivot.nativeSessionId;
  // pi allows custom session ids (--session-id); keep the native one when it is
  // filename-safe, otherwise fall back to a deterministic uuid and declare it.
  const sessionEntryId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId) ? sessionId : uuidFrom(sessionId);
  if (sessionEntryId !== sessionId) loss.push(`native session id "${sessionId}" is not filename-safe; exported under synthesized id ${sessionEntryId}`);
  let lastEntryId: string | undefined;
  const push = (value: Record): void => {
    lastEntryId = str(value.id);
    lines.push(JSON.stringify(value));
  };

  const sessionStarted = bundle.evidence.find(e => e.type === "session.started");
  const sessionPayload = record(sessionStarted?.payload);
  push({
    type: "session", version: 3, id: sessionEntryId,
    timestamp: sessionStarted?.timestamp ?? bundle.createdAt,
    cwd: str(sessionPayload.cwd) ?? bundle.pivot.cwd ?? "",
    // pi fork lineage travels as session.started previousSessionFile.
    ...(str(sessionPayload.previousSessionFile) ? { parentSession: str(sessionPayload.previousSessionFile) } : {}),
  });

  const messageById = new Map(bundle.pivot.messages.map(m => [m.id, m]));

  for (const event of bundle.evidence) {
    const entryId = entryIdFor(bundle, event);
    const timestamp = event.timestamp;
    if (event.type === "session.started" || event.type === "session.ended") continue;
    if (event.type === "unknown.observed") {
      const payload = record(event.payload);
      const nativeType = String(payload.nativeType ?? "");
      const value = record(payload.value);
      if (nativeType === "model_change") {
        push({ type: "model_change", id: entryId, parentId: lastEntryId ?? null, timestamp, provider: value.provider, modelId: value.modelId });
      } else if (nativeType === "thinking_level_change") {
        push({ type: "thinking_level_change", id: entryId, parentId: lastEntryId ?? null, timestamp, thinkingLevel: value.thinkingLevel });
      } else if (nativeType.startsWith("custom:")) {
        push({ type: "custom", customType: nativeType.slice("custom:".length), data: jsonValue(value.data ?? payload.value), id: entryId, parentId: lastEntryId ?? null, timestamp });
      } else if (nativeType.startsWith("custom_message:")) {
        push({ type: "custom_message", customType: nativeType.slice("custom_message:".length), ...value, id: entryId, parentId: lastEntryId ?? null, timestamp });
      } else {
        loss.push(`unknown.observed ${nativeType} has no pi representation; skipped`);
      }
      continue;
    }
    if (event.type === "message.completed") {
      const correlation = event.correlation ?? {};
      const message = messageById.get(correlation.messageId ?? "");
      if (!message) { loss.push(`message event without materialized message: ${event.eventId}`); continue; }
      // The evidence nested message is the most faithful record: the pivot
      // materializes only a subset of the native fields.
      const evidenceMessage = record(record(event.payload).message);
      const evidenceDetails = record(evidenceMessage.details);
      const annotations = record(evidenceDetails[ANNOTATION_KEY]);
      const overflow = record(annotations.overflow);
      const nativeRole = str(annotations.nativeRole);
      const piMessage: Record = {};
      if (nativeRole) {
        // Rebuild the native shape for roles ASP cannot canonically carry (e.g. bashExecution).
        piMessage.role = nativeRole;
        for (const [key, value] of Object.entries(evidenceDetails)) if (key !== ANNOTATION_KEY) piMessage[key] = jsonValue(value);
        for (const [key, value] of Object.entries(overflow)) if (piMessage[key] === undefined) piMessage[key] = jsonValue(value);
        if (message.blocks.length > 0) piMessage.content = reattachTextSignatures(canonicalBlocksToPi(message.blocks, loss), annotations, loss);
      } else {
        piMessage.role = message.role === "tool" ? "toolResult" : message.role;
        if (message.role === "tool") {
          if (message.toolCallId) piMessage.toolCallId = message.toolCallId;
          const result = message.blocks.find(b => b.type === "tool-result");
          piMessage.content = result && result.type === "tool-result" ? toolResultContentToPi(result.content, loss) : [];
          if (result && result.type === "tool-result" && result.isError) piMessage.isError = true;
        } else {
          piMessage.content = canonicalBlocksToPi(message.blocks, loss);
        }
        reattachTextSignatures(piMessage.content as unknown[], annotations, loss);
        for (const key of ["model", "usage", "stopReason", "error"] as const) {
          const value = message[key as keyof typeof message];
          if (value !== undefined) piMessage[key] = jsonValue(value);
        }
        // Native fields the pivot does not materialize survive in evidence; re-emit them.
        for (const key of ["toolName", "timestamp", "api", "provider", "responseId", "responseModel", "rawStopReason", "errorMessage"] as const) {
          const value = evidenceMessage[key] ?? overflow[key];
          if (value !== undefined && piMessage[key] === undefined) piMessage[key] = jsonValue(value);
        }
        if (message.role === "tool" && piMessage.toolName === undefined) {
          const tool = message.toolCallId ? bundle.pivot.tools.find(candidate => candidate.id === message.toolCallId) : undefined;
          if (tool) piMessage.toolName = tool.name;
        }
        const strippedDetails = Object.fromEntries(Object.entries(evidenceDetails).filter(([key]) => key !== ANNOTATION_KEY));
        if (Object.keys(strippedDetails).length > 0) piMessage.details = jsonValue(strippedDetails);
        if (message.role === "unknown") loss.push("message(s) with canonical role \"unknown\" have no native pi role; exported with role \"unknown\"");
      }
      const parent = lastEntryId;
      push({ type: "message", id: entryId, parentId: parent ?? null, timestamp, message: piMessage });
      if (evidenceDetails.visibility === "inactive" || evidenceDetails.inactive || evidenceDetails.reverted) {
        lastEntryId = parent;
      }
      continue;
    }
    // run./turn./tool. lifecycle events have no native pi file representation;
    // boundaries are re-inferred on re-import.
  }

  // Declared losses that cannot be attached to a single entry.
  if (bundle.pivot.messages.some(candidate => candidate.role === "system")) loss.push("system messages export with text content only; pi prompt-patch fields (sections/toolsAdded/toolsRemoved/replace) are not captured in the bundle and cannot be re-emitted");
  const externalizedSources = bundle.provenance?.sources.filter(source => source.role === "externalized-payload") ?? [];
  if (externalizedSources.length > 0) loss.push(`${externalizedSources.length} oversized payload string(s) were externalized at import and are not re-inlined; sha256 markers / usl-source image references remain in the output (bytes attested in the bundle source artifacts)`);

  const filename = `${bundle.createdAt.replace(/[:.]/g, "-")}_${sessionEntryId}.jsonl`;
  const cwd = bundle.pivot.cwd;
  const suggestedPath = cwd ? `--${cwd.replace(/^\//, "").replace(/\//g, "-")}--/${filename}` : undefined;
  return { jsonl: `${lines.join("\n")}\n`, ...(suggestedPath ? { suggestedPath } : {}), loss: [...new Set(loss)] };
}
