import { readFileSync } from "node:fs";
import {
  jsonValue,
  stableId,
  type AgentMessage,
  type AgentSessionEventType,
  type AgentTool,
  type ContentBlock,
} from "./asp-schema/agent-session-contracts.js";
import { makeBundle, makeSourceArtifact, makeSourceProvenance, sha256Of, type FidelityAxis, type SessionBundle } from "./bundle.js";
import { EvidenceBuilder, importSourceFor, type EmitOptions } from "./evidence.js";
import { buildSnapshot } from "./materialize.js";

/**
 * Claude Code session file -> asp-bundle.
 *
 * Claude Code stores sessions as JSONL under
 *   ~/.claude/projects/<cwd-with-dashes>/<session-uuid>.jsonl
 * Entries form a single chain via uuid/parentUuid. Observed entry types:
 *   assistant, user, attachment, queue-operation, custom-title, ai-title,
 *   last-prompt, mode (plus system/summary in other corpora).
 *
 * Key format semantics discovered on real logs (2026-08, see research doc):
 * - Assistant API messages are journaled at BLOCK granularity: multiple
 *   entries share one `message.id`, each appending one new content block.
 *   The logical message = concatenation of the group's blocks in file order;
 *   `usage` is repeated identically on every entry of the group.
 * - `thinking` blocks carry `signature` (required by the Anthropic API when
 *   the conversation is resumed); we preserve it into the canonical thinking
 *   block, which is the whole point of the spike.
 * - `tool_result` blocks arrive inside *user* entries; the entry level may
 *   also carry a redundant structured `toolUseResult`.
 * - `isSidechain: true` marks sub-agent (Task tool) messages interleaved in
 *   the same file. We keep them in the timeline and preserve the branch via
 *   parentId linkage; the flag itself is declared evidence-only.
 */

type Record = { [key: string]: unknown };
const record = (value: unknown): Record => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record : {});
const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
const iso = (value: unknown): string => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : new Date(0).toISOString());

interface ParsedEntry {
  readonly index: number;
  readonly entry: Record;
}

/** Timeline item: a plain entry, or a merged assistant block-append group. */
type TimelineItem =
  | { readonly kind: "entry"; readonly entry: Record; readonly index: number }
  | { readonly kind: "assistant-group"; readonly entries: readonly Record[]; readonly index: number };

function claudeBlocksToCanonical(content: unknown): ContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.map((item): ContentBlock => {
    if (typeof item === "string") return { type: "text", text: item };
    const block = record(item);
    const type = String(block.type ?? "unknown");
    if (type === "text") return { type: "text", text: String(block.text ?? "") };
    if (type === "thinking") return { type: "thinking", text: String(block.thinking ?? block.text ?? ""), ...(typeof block.signature === "string" ? { signature: block.signature } : {}) };
    if (type === "redacted_thinking") return { type: "unknown", nativeType: "redacted_thinking", value: jsonValue({ type: "redacted_thinking", data: String(block.data ?? "") }) };
    if (type === "tool_use") return { type: "tool-call", toolCallId: String(block.id ?? ""), name: String(block.name ?? "unknown"), arguments: jsonValue(block.input ?? {}) };
    if (type === "tool_result") return { type: "tool-result", toolCallId: String(block.tool_use_id ?? ""), toolResultId: String(block.id ?? `result:${String(block.tool_use_id ?? "")}`), content: jsonValue(block.content ?? null), isError: block.is_error === true };
    if (type === "image") {
      const source = record(block.source);
      return { type: "image", mimeType: String(source.media_type ?? block.mimeType ?? "application/octet-stream"), ...(typeof source.data === "string" ? { data: source.data } : {}), ...(typeof block.uri === "string" ? { uri: block.uri } : {}) };
    }
    return { type: "unknown", nativeType: type, value: jsonValue(item) };
  });
}

export interface ClaudeImportOptions {
  readonly sourcePath?: string;
}

export interface ClaudeImportResult {
  readonly bundle: SessionBundle;
}

export function importClaudeSession(text: string, options: ClaudeImportOptions = {}): ClaudeImportResult {
  const digest = sha256Of(text);
  const lines = text.split("\n").filter(line => line.trim().length > 0);
  const parsed: ParsedEntry[] = lines.map((line, index) => {
    try { return { index, entry: record(JSON.parse(line)) }; }
    catch (error) { throw new Error(`malformed claude session line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`); }
  });
  if (parsed.length === 0) throw new Error("claude session file is empty");

  const sessionId = parsed.map(p => str(p.entry.sessionId)).find(Boolean);
  if (!sessionId) throw new Error("claude session file has no entry with a sessionId");
  const source = importSourceFor(sessionId, digest);
  const builder = new EvidenceBuilder(source);
  const cwd = parsed.map(p => str(p.entry.cwd)).find(Boolean);

  const firstTimestamp = iso(parsed[0]!.entry.timestamp);
  builder.emit("session.started", { reason: "import", ...(cwd ? { cwd } : {}) }, { nativeEventId: sessionId, timestamp: firstTimestamp, correlation: { agentSessionId: source.agentSessionId } });

  // --- Preprocess: merge assistant block-append groups (same message.id). ---
  const groups = new Map<string, Record[]>(); // message.id -> entries in file order
  const timeline: TimelineItem[] = [];
  for (const { entry } of parsed) {
    if (String(entry.type) === "assistant") {
      const message = record(entry.message);
      const key = str(message.id) ?? str(entry.uuid) ?? `line:${parsed.indexOf({ index: -1, entry })}`;
      const list = groups.get(key);
      if (list) list.push(entry);
      else {
        groups.set(key, [entry]);
        timeline.push({ kind: "assistant-group", entries: groups.get(key)!, index: -1 });
      }
      continue;
    }
    timeline.push({ kind: "entry", entry, index: 0 });
  }
  // Resolve timeline positions: assistant groups sit at their LAST entry's index
  // (the completion point); plain entries at their own index.
  const indexOfEntry = new Map<Record, number>(parsed.map(p => [p.entry, p.index]));
  const positioned: TimelineItem[] = timeline.map(item => {
    if (item.kind === "entry") return { ...item, index: indexOfEntry.get(item.entry)! };
    return { ...item, index: indexOfEntry.get(item.entries[item.entries.length - 1]!)! };
  }).sort((a, b) => a.index - b.index);

  const loss: string[] = [];
  let messageIndex = 0;
  let toolIndex = 0;
  let currentRun: { runId: string; turnId: string } | undefined;
  const declaredTools = new Map<string, { name: string; arguments: unknown }>();
  const messageIdByUuid = new Map<string, string>();
  let supersededBlocks = 0;

  const closeRun = (): void => {
    if (!currentRun) return;
    const last = builder.events[builder.events.length - 1];
    builder.emit("turn.completed", { turnIndex: 0, state: "completed" }, { timestamp: last?.timestamp, correlation: { runId: currentRun.runId, turnId: currentRun.turnId }, entityRevision: 2 });
    builder.emit("run.settled", { state: "completed", idle: true }, { timestamp: last?.timestamp, correlation: { runId: currentRun.runId }, entityRevision: 2 });
  };
  const openRun = (seed: string, startedAt: string): void => {
    const runId = `run:import:${sessionId}:${seed}`;
    const turnId = `turn:${runId}:0`;
    currentRun = { runId, turnId };
    builder.emit("run.started", { state: "running" }, { nativeEventId: `import:${seed}:run:start`, timestamp: startedAt, correlation: { runId }, entityRevision: 1 });
    builder.emit("turn.started", { turnIndex: 0, state: "running" }, { nativeEventId: `import:${seed}:turn:start`, timestamp: startedAt, correlation: { runId, turnId }, entityRevision: 1 });
  };
  const ensureRun = (seed: string, startedAt: string): void => { if (!currentRun) openRun(seed, startedAt); };

  const emit = (type: AgentSessionEventType, payload: unknown, options: EmitOptions) => builder.emit(type, payload, options);

  const parentMessageId = (entry: Record): string | undefined => {
    const parentUuid = str(entry.parentUuid);
    return parentUuid ? messageIdByUuid.get(parentUuid) : undefined;
  };

  const emitToolResult = (block: Record, entry: Record, timestamp: string): void => {
    const toolCallId = str(block.tool_use_id);
    if (!toolCallId) { loss.push("tool_result block without tool_use_id dropped from canonical projection"); return; }
    ensureRun(str(entry.uuid) ?? `line:${indexOfEntry.get(entry) ?? 0}`, timestamp);
    const toolResultId = str(block.id) ?? `result:${toolCallId}`;
    const messageId = `message:${sessionId}:${str(entry.uuid) ?? `line:${indexOfEntry.get(entry) ?? 0}`}:${toolCallId}`;
    const declared = declaredTools.get(toolCallId);
    const entryFallback = record(entry.toolUseResult);
    const resultContent = block.content !== undefined ? jsonValue(block.content) : Object.keys(entryFallback).length > 0 ? jsonValue(entry.toolUseResult) : null;
    const isError = block.is_error === true;
    const correlation = { runId: currentRun!.runId, turnId: currentRun!.turnId, messageId, toolCallId, toolResultId };
    const nestedMessage = {
      role: "tool",
      content: [{ type: "tool-result", toolCallId, toolResultId, content: resultContent, isError }],
      toolCallId, toolResultId, toolName: declared?.name ?? "unknown",
      timestamp,
    };
    emit("message.completed", { message: nestedMessage, messageIndex: messageIndex++, state: "completed" }, { nativeEventId: str(entry.uuid), timestamp, correlation, entityRevision: 1 });
    if (str(entry.uuid)) messageIdByUuid.set(str(entry.uuid)!, messageId);
    emit("tool.completed", {
      toolName: declared?.name ?? "unknown", args: declared?.arguments ?? {}, result: resultContent, isError,
      state: isError ? "failed" : "completed", toolIndex: toolIndex++,
    }, { nativeEventId: str(entry.uuid), timestamp, correlation, entityRevision: 1 });
  };

  for (const item of positioned) {
    if (item.kind === "assistant-group") {
      const entries = item.entries;
      const first = entries[0]!;
      const last = entries[entries.length - 1]!;
      if (entries.length > 1) supersededBlocks += entries.length - 1;
      const timestamp = iso(last.timestamp ?? first.timestamp);
      ensureRun(str(first.uuid) ?? `group:${item.index}`, timestamp);
      const message = record(last.message);
      const blocks = entries.flatMap(e => claudeBlocksToCanonical(record(e.message).content));
      const messageId = `message:${sessionId}:${str(message.id) ?? str(last.uuid) ?? `group:${item.index}`}`;
      const nativeEventId = str(last.uuid) ?? str(first.uuid);
      // tool_use declarations for later tool.completed arg/name resolution.
      for (const e of entries) {
        for (const block of claudeBlocksToCanonical(record(e.message).content)) {
          if (block.type === "tool-call") declaredTools.set(block.toolCallId, { name: block.name, arguments: block.arguments });
        }
      }
      const parentId = parentMessageId(first) ?? parentMessageId(last);
      emit("message.completed", {
        message: {
          role: "assistant",
          content: blocks,
          ...(str(message.model) ? { model: str(message.model) } : {}),
          ...(message.usage !== undefined ? { usage: jsonValue(message.usage) } : {}),
          ...(str(message.stop_reason) ? { stopReason: str(message.stop_reason) } : {}),
          details: { claudeMessageId: str(message.id) ?? null, isSidechain: first.isSidechain === true },
          timestamp,
        },
        messageIndex: messageIndex++, state: "completed",
      }, { nativeEventId, timestamp, correlation: { runId: currentRun!.runId, turnId: currentRun!.turnId, messageId, ...(parentId ? { parentId } : {}) }, entityRevision: 1 });
      for (const e of entries) if (str(e.uuid)) messageIdByUuid.set(str(e.uuid)!, messageId);
      continue;
    }

    const entry = item.entry;
    const type = String(entry.type ?? "unknown");
    const timestamp = iso(entry.timestamp);
    const uuid = str(entry.uuid);

    if (type !== "user") {
      // queue-operation / attachment / custom-title / ai-title / last-prompt /
      // mode / system / anything else: evidence-only.
      emit("unknown.observed", { nativeType: `entry:${type}`, value: jsonValue(entry) }, { nativeEventId: uuid, timestamp });
      continue;
    }

    const message = record(entry.message);
    const content = message.content;
    const blocks = claudeBlocksToCanonical(content);
    const toolResults = Array.isArray(content) ? (content as unknown[]).map(v => record(v)).filter(b => String(b.type) === "tool_result") : [];
    const textBlocks = blocks.filter(b => b.type === "text" || b.type === "image" || b.type === "unknown" || b.type === "reference" || b.type === "error");
    const isMeta = entry.isMeta === true;
    const isPrompt = toolResults.length === 0 && textBlocks.length > 0 && !isMeta && entry.isSidechain !== true;

    if (isPrompt) {
      closeRun();
      openRun(uuid ?? `line:${item.index}`, timestamp);
    }
    ensureRun(uuid ?? `line:${item.index}`, timestamp);

    if (toolResults.length > 0) {
      for (const block of toolResults) emitToolResult(block, entry, timestamp);
      // A user entry that ALSO carries text (rare) emits the text as a user message.
      if (textBlocks.length === 0) continue;
    }

    if (textBlocks.length > 0) {
      const messageId = `message:${sessionId}:${uuid ?? `line:${item.index}`}`;
      emit("message.completed", {
        message: { role: "user", content: textBlocks, details: { isMeta, isSidechain: entry.isSidechain === true, promptId: str(entry.promptId) ?? null }, timestamp },
        messageIndex: messageIndex++, state: "completed",
      }, { nativeEventId: uuid, timestamp, correlation: { runId: currentRun!.runId, turnId: currentRun!.turnId, messageId, ...(parentMessageId(entry) ? { parentId: parentMessageId(entry) } : {}) }, entityRevision: 1 });
      if (uuid) messageIdByUuid.set(uuid, messageId);
      continue;
    }
  }
  closeRun();
  const lastEvent = builder.events[builder.events.length - 1];
  builder.emit("session.ended", { reason: "import complete", state: "exited" }, { timestamp: lastEvent?.timestamp });

  if (supersededBlocks > 0) loss.push(`${supersededBlocks} assistant block-append entries merged into their logical messages (streaming granularity not projected)`);
  const unresolvedTools = [...declaredTools.keys()].filter(id => !builder.events.some(e => e.type === "tool.completed" && e.correlation?.toolCallId === id));
  if (unresolvedTools.length > 0) loss.push(`${unresolvedTools.length} tool call(s) without a matching tool_result remain without a tool.completed event`);

  const snapshot = buildSnapshot({ agentSessionId: source.agentSessionId, nativeSessionId: sessionId, ...(cwd ? { cwd } : {}), evidence: builder.events });
  const fidelity: FidelityAxis[] = [
    { axis: "messages", level: "preserved", detail: "user/assistant/tool messages in chain order; assistant block-append journal merged per message.id" },
    { axis: "content-blocks", level: "preserved", detail: "text/thinking/tool_use/tool_result/image; unmapped blocks kept as typed unknown" },
    { axis: "tool-chain", level: "preserved", detail: "tool_use id ↔ tool_result tool_use_id pairing; args from declaration, result from block (entry toolUseResult as fallback)" },
    { axis: "thinking", level: "preserved", detail: "thinking text AND signature (required for Anthropic-side resume verification)" },
    { axis: "streaming-granularity", level: "partial", detail: "block-append journal merged into complete messages; per-append timestamps not projected" },
    { axis: "run-boundaries", level: "partial", detail: "runs inferred from user prompt entries; claude logs do not record run lifecycle" },
    { axis: "turn-boundaries", level: "partial", detail: "one synthesized turn per inferred run" },
    { axis: "sidechain-structure", level: "partial", detail: "sub-agent branches preserved via parentId linkage; the isSidechain flag itself is message details only" },
    { axis: "model/usage", level: "preserved", detail: "per-message model + full usage object (cache_creation/cache_read/service_tier…) projected into pivot" },
    { axis: "attachments", level: "evidence-only", detail: "attachment entries kept as unknown.observed" },
    { axis: "meta-entries", level: "evidence-only", detail: "queue-operation/custom-title/ai-title/last-prompt/mode kept as unknown.observed" },
    { axis: "compaction", level: "not-in-source", detail: "no compaction boundary observed in the sampled corpus" },
    { axis: "approvals", level: "not-in-source", detail: "permission decisions are not recorded in the session log" },
  ];
  const bundle = makeBundle({
    native: { harness: "claude", sessionId, ...(options.sourcePath ? { sourcePath: options.sourcePath } : {}), sourceSha256: digest },
    provenance: makeSourceProvenance("claude", [makeSourceArtifact({ bytes: text, logicalPath: options.sourcePath, role: "session-log" })]),
    pivot: snapshot,
    evidence: builder.events,
    fidelity,
    loss,
  });
  return { bundle };
}

export function importClaudeSessionFile(path: string): ClaudeImportResult {
  return importClaudeSession(readFileSync(path, "utf8"), { sourcePath: path });
}

// ---------------------------------------------------------------------------
// Exporter: asp-bundle -> Claude Code JSONL (+ sidechain agent-<id>.jsonl)
// ---------------------------------------------------------------------------

export interface ClaudeSidechainArtifact {
  readonly agentId: string;
  readonly logicalPath: string;
  readonly jsonl: string;
  readonly messageCount: number;
}

export interface ClaudeExportOptions {
  /** Override native sessionId in emitted JSONL entries. */
  readonly sessionId?: string;
  /** Override cwd in emitted JSONL entries. */
  readonly cwd?: string;
  /** Include messages marked inactive/reverted (default: true). */
  readonly includeInactive?: boolean;
  /** Also synthesize separate `agent-<id>.jsonl` sidechain artifact descriptors (default: true). */
  readonly includeSidechainArtifacts?: boolean;
}

export interface ClaudeExportResult {
  readonly sessionId: string;
  readonly jsonl: string;
  readonly suggestedPath: string;
  readonly sidechains: readonly ClaudeSidechainArtifact[];
  readonly loss: readonly string[];
}

function deterministicUuid(seed: string): string {
  const hex = stableId(["claude-uuid", seed]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function encodeClaudeProjectDir(cwd: string | undefined): string {
  if (!cwd || !cwd.trim()) return "-default";
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function isMessageInactive(details: Record): boolean {
  return details.visibility === "inactive" || details.inactive === true || details.reverted === true || details.rewound === true;
}

function canonicalBlockToClaude(block: ContentBlock, loss: string[]): Record | undefined {
  if (block.type === "text") {
    return { type: "text", text: block.text };
  }
  if (block.type === "thinking") {
    return {
      type: "thinking",
      thinking: block.text,
      ...(block.signature !== undefined ? { signature: block.signature } : {}),
    };
  }
  if (block.type === "tool-call") {
    return {
      type: "tool_use",
      id: block.toolCallId,
      name: block.name,
      input: block.arguments !== null && typeof block.arguments === "object" && !Array.isArray(block.arguments)
        ? jsonValue(block.arguments)
        : { value: jsonValue(block.arguments ?? {}) },
    };
  }
  if (block.type === "image") {
    if (block.data !== undefined) {
      return {
        type: "image",
        source: { type: "base64", media_type: block.mimeType || "image/png", data: block.data },
      };
    }
    return {
      type: "image",
      source: { type: "url", media_type: block.mimeType || "image/png", url: block.uri ?? "" },
    };
  }
  if (block.type === "unknown") {
    if (block.nativeType === "redacted_thinking") {
      const val = record(block.value);
      return { type: "redacted_thinking", data: String(val.data ?? "") };
    }
    if (block.nativeType === "codex.encrypted_reasoning") {
      loss.push("codex.encrypted_reasoning cannot be verified by Anthropic API; preserved as redacted_thinking metadata");
      const val = record(block.value);
      return {
        type: "redacted_thinking",
        data: typeof val.encrypted_content === "string" ? val.encrypted_content : JSON.stringify(val),
      };
    }
    const val = record(block.value);
    if (typeof val.type === "string") return val;
    return { type: "text", text: JSON.stringify(jsonValue(block.value)) };
  }
  if (block.type === "reference") {
    return { type: "text", text: block.title ? `[${block.title}](${block.uri})` : block.uri };
  }
  if (block.type === "error") {
    return { type: "text", text: `Error: ${block.message}` };
  }
  return undefined;
}

/**
 * Export an ASP `SessionBundle` to native Claude Code JSONL (`<sessionId>.jsonl`)
 * plus optional sidechain `agent-<id>.jsonl` artifact descriptors.
 *
 * Preserves `thinking.signature`, `redacted_thinking`, `parentUuid`, `isSidechain`,
 * `cwd`, `sessionId`, `model`, `usage`, `stop_reason`, and CJK text losslessly.
 */
export function exportClaudeSession(bundle: SessionBundle, options: ClaudeExportOptions = {}): ClaudeExportResult {
  const sessionId = options.sessionId ?? bundle.pivot.nativeSessionId;
  const cwd = options.cwd ?? bundle.pivot.cwd;
  const includeInactive = options.includeInactive ?? true;
  const includeSidechainArtifacts = options.includeSidechainArtifacts ?? true;
  const loss: string[] = [];

  // Map messageId -> evidence payload details & native uuid for faithful round-trip.
  const evidenceMetaByMsgId = new Map<string, { nativeUuid?: string; details: Record; claudeMessageId?: string }>();
  for (const ev of bundle.evidence) {
    if (ev.type === "message.completed" && ev.correlation?.messageId) {
      const msg = record(record(ev.payload).message);
      const details = record(msg.details);
      evidenceMetaByMsgId.set(ev.correlation.messageId, {
        nativeUuid: ev.source.nativeEventId,
        details,
        claudeMessageId: str(details.claudeMessageId),
      });
    }
  }

  const ordered = [...bundle.pivot.messages].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
  const toolByCallId = new Map<string, AgentTool>();
  for (const tool of bundle.pivot.tools) toolByCallId.set(tool.id, tool);

  const uuidByMessageId = new Map<string, string>();
  const usedUuids = new Set<string>();
  for (const msg of ordered) {
    const meta = evidenceMetaByMsgId.get(msg.id);
    let candidate = meta?.nativeUuid ?? deterministicUuid(`${sessionId}:${msg.id}`);
    if (usedUuids.has(candidate)) {
      candidate = deterministicUuid(`${sessionId}:${msg.id}:${msg.order}`);
    }
    usedUuids.add(candidate);
    uuidByMessageId.set(msg.id, candidate);
  }

  const mainLines: string[] = [];
  const sidechainEntriesByAgent = new Map<string, string[]>();
  let lastMainUuid: string | null = null;
  let lastTimestamp = bundle.createdAt;

  // Re-emit leading queue-operation if present in Claude evidence.
  for (const ev of bundle.evidence) {
    if (ev.type !== "unknown.observed") continue;
    const payload = record(ev.payload);
    if (payload.nativeType === "entry:queue-operation") {
      const entry = { ...record(payload.value), sessionId };
      mainLines.push(JSON.stringify(entry));
    }
  }

  for (const msg of ordered) {
    const meta = evidenceMetaByMsgId.get(msg.id);
    const details = meta?.details ?? {};
    if (!includeInactive && isMessageInactive(details)) {
      continue;
    }
    const uuid = uuidByMessageId.get(msg.id)!;
    const isSidechain = details.isSidechain === true;
    const parentUuid = (msg.parentId ? uuidByMessageId.get(msg.parentId) : undefined) ?? lastMainUuid;
    const timestamp = msg.createdAt || lastTimestamp;
    lastTimestamp = timestamp;

    let entryObj: Record;

    if (msg.role === "tool") {
      const toolResultBlocks: Record[] = [];
      for (const b of msg.blocks) {
        if (b.type === "tool-result") {
          toolResultBlocks.push({
            type: "tool_result",
            tool_use_id: b.toolCallId,
            content: b.content !== undefined ? jsonValue(b.content) : "",
            is_error: b.isError === true,
          });
        }
      }
      if (toolResultBlocks.length === 0 && msg.toolCallId) {
        const tool = toolByCallId.get(msg.toolCallId);
        toolResultBlocks.push({
          type: "tool_result",
          tool_use_id: msg.toolCallId,
          content: tool?.result !== undefined ? jsonValue(tool.result) : "",
          is_error: tool?.isError === true,
        });
      }
      entryObj = {
        type: "user",
        uuid,
        parentUuid,
        sessionId,
        ...(cwd ? { cwd } : {}),
        isSidechain,
        userType: "external",
        timestamp,
        message: {
          role: "user",
          content: toolResultBlocks,
        },
      };
    } else if (msg.role === "assistant") {
      const content = msg.blocks
        .map(b => canonicalBlockToClaude(b, loss))
        .filter((b): b is Record => b !== undefined);
      const claudeMessageId = meta?.claudeMessageId ?? `msg_${stableId([sessionId, msg.id]).slice(0, 16)}`;
      entryObj = {
        type: "assistant",
        uuid,
        parentUuid,
        sessionId,
        ...(cwd ? { cwd } : {}),
        isSidechain,
        userType: "external",
        timestamp,
        message: {
          id: claudeMessageId,
          role: "assistant",
          ...(msg.model !== undefined ? { model: jsonValue(msg.model) } : {}),
          ...(msg.stopReason !== undefined ? { stop_reason: jsonValue(msg.stopReason) } : { stop_reason: "end_turn" }),
          ...(msg.usage !== undefined ? { usage: jsonValue(msg.usage) } : {}),
          content,
        },
      };
    } else if (msg.role === "system") {
      const text = msg.blocks.filter(b => b.type === "text").map(b => b.text).join("\n");
      entryObj = {
        type: "user",
        uuid,
        parentUuid,
        sessionId,
        ...(cwd ? { cwd } : {}),
        isSidechain,
        isMeta: true,
        userType: "external",
        timestamp,
        message: {
          role: "user",
          content: text,
        },
      };
    } else {
      // user (or unknown downgraded to user with text blocks)
      const isMeta = details.isMeta === true;
      const promptId = str(details.promptId);
      const onlySingleText = msg.blocks.length === 1 && msg.blocks[0]!.type === "text";
      const content: unknown = onlySingleText
        ? (msg.blocks[0] as { type: "text"; text: string }).text
        : msg.blocks.map(b => canonicalBlockToClaude(b, loss)).filter((b): b is Record => b !== undefined);
      entryObj = {
        type: "user",
        uuid,
        parentUuid,
        sessionId,
        ...(cwd ? { cwd } : {}),
        isSidechain,
        ...(isMeta ? { isMeta: true } : {}),
        ...(promptId ? { promptId } : {}),
        userType: "external",
        timestamp,
        message: {
          role: "user",
          content,
        },
      };
    }

    const serialized = JSON.stringify(entryObj);
    mainLines.push(serialized);
    if (isSidechain) {
      const agentId = str(details.agentId) ?? str(details.subagentId) ?? stableId([sessionId, msg.parentId ?? msg.id]).slice(0, 8);
      const bucket = sidechainEntriesByAgent.get(agentId) ?? [];
      bucket.push(serialized);
      sidechainEntriesByAgent.set(agentId, bucket);
    } else {
      lastMainUuid = uuid;
    }
  }

  // Re-emit non-queue Claude meta entries (custom-title, ai-title, last-prompt, mode, attachment).
  for (const ev of bundle.evidence) {
    if (ev.type !== "unknown.observed") continue;
    const payload = record(ev.payload);
    const nativeType = String(payload.nativeType ?? "");
    if (nativeType.startsWith("entry:") && nativeType !== "entry:queue-operation") {
      const entry = { ...record(payload.value), sessionId };
      mainLines.push(JSON.stringify(entry));
    }
  }

  if (mainLines.length === 0) {
    // Emit a minimal valid anchor so an empty bundle still produces parseable Claude JSONL.
    mainLines.push(JSON.stringify({
      type: "queue-operation",
      operation: "enqueue",
      timestamp: bundle.createdAt,
      sessionId,
      ...(cwd ? { cwd } : {}),
      content: "",
    }));
  }

  const sidechains: ClaudeSidechainArtifact[] = includeSidechainArtifacts
    ? [...sidechainEntriesByAgent.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([agentId, lines]) => ({
          agentId,
          logicalPath: `agent-${agentId}.jsonl`,
          jsonl: `${lines.join("\n")}\n`,
          messageCount: lines.length,
        }))
    : [];

  const suggestedPath = `${encodeClaudeProjectDir(cwd)}/${sessionId}.jsonl`;
  return {
    sessionId,
    jsonl: `${mainLines.join("\n")}\n`,
    suggestedPath,
    sidechains,
    loss: [...new Set(loss)],
  };
}
