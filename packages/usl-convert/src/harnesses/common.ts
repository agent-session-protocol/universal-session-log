/**
 * Shared pure-TS extraction helpers for converting ASP `SessionBundle` entities
 * into normalized message records (with inactive branch metadata, thinking
 * signatures, encrypted reasoning, CJK text, and tool call/result pairing).
 *
 * Strictly zero `node:*` imports.
 */

import type { AgentMessage, AgentTool, ContentBlock } from "../asp-schema/agent-session-contracts.js";
import type { SessionBundle } from "../bundle.js";
import { sha256Hex } from "../jcs.js";

export type JsonRecord = { [key: string]: unknown };

export function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function toIsoTimestamp(value: unknown, fallback = "1970-01-01T00:00:00.000Z"): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 0 && value < 10_000_000_000 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      const ms = n > 0 && n < 10_000_000_000 ? n * 1000 : n;
      return new Date(ms).toISOString();
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallback;
}

export function toEpochMs(isoOrMs: unknown, fallback = 0): number {
  if (typeof isoOrMs === "number" && Number.isFinite(isoOrMs)) {
    return isoOrMs > 0 && isoOrMs < 10_000_000_000 ? Math.round(isoOrMs * 1000) : Math.round(isoOrMs);
  }
  if (typeof isoOrMs === "string" && isoOrMs.trim().length > 0) {
    const trimmed = isoOrMs.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n > 0 && n < 10_000_000_000 ? n * 1000 : n;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function pureStableId(parts: readonly unknown[]): string {
  return sha256Hex(JSON.stringify(parts)).slice(0, 32);
}

export function sanitizeSessionIdForFile(id: string): string {
  const clean = id.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return clean.length > 0 ? clean.slice(0, 96) : `sess_${pureStableId([id]).slice(0, 12)}`;
}

export interface ExtractedMessage {
  readonly id: string;
  readonly nativeId: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly parentId?: string;
  readonly order: number;
  readonly role: "system" | "user" | "assistant" | "tool" | "unknown";
  readonly blocks: readonly ContentBlock[];
  readonly createdAt: string;
  readonly createdAtMs: number;
  readonly updatedAt: string;
  readonly updatedAtMs: number;
  readonly model?: string;
  readonly usage?: unknown;
  readonly stopReason?: string;
  readonly toolCallId?: string;
  readonly toolResultId?: string;
  readonly toolName?: string;
  readonly toolResult?: unknown;
  readonly toolIsError?: boolean;
  readonly inactive: boolean;
  readonly inactiveReason?: "reverted" | "rewound" | "compacted" | "unreachable" | "inactive";
  readonly isSidechain: boolean;
  readonly agentId?: string;
  readonly details: JsonRecord;
}

export interface ExtractedSession {
  readonly nativeSessionId: string;
  readonly cwd: string;
  readonly title: string;
  readonly createdAt: string;
  readonly createdAtMs: number;
  readonly updatedAt: string;
  readonly updatedAtMs: number;
  readonly model?: string;
  readonly messages: readonly ExtractedMessage[];
  readonly activeMessages: readonly ExtractedMessage[];
  readonly inactiveMessages: readonly ExtractedMessage[];
  readonly tools: readonly AgentTool[];
  readonly compactionSummaries: readonly { readonly id: string; readonly summary: string; readonly timestampMs: number }[];
}

function detectInactive(details: JsonRecord, message: AgentMessage): { inactive: boolean; reason?: ExtractedMessage["inactiveReason"] } {
  if (details.reverted === true || details.isReverted === true) return { inactive: true, reason: "reverted" };
  if (details.rewound === true || details.isRewound === true) return { inactive: true, reason: "rewound" };
  if (details.compacted === true || details.isCompacted === true) return { inactive: true, reason: "compacted" };
  if (details.unreachable === true) return { inactive: true, reason: "unreachable" };
  if (details.visibility === "inactive" || details.inactive === true || details.active === false) {
    return { inactive: true, reason: "inactive" };
  }
  if (message.state === "cancelled" && details.visibility === "inactive") {
    return { inactive: true, reason: "inactive" };
  }
  return { inactive: false };
}

export function extractSessionFromBundle(
  bundle: SessionBundle,
  options: {
    readonly nativeSessionId?: string;
    readonly cwd?: string;
    readonly title?: string;
    readonly includeInactive?: boolean;
  } = {},
): ExtractedSession {
  const nativeSessionId = options.nativeSessionId ?? bundle.pivot.nativeSessionId;
  const cwd = options.cwd ?? bundle.pivot.cwd ?? "";
  const includeInactive = options.includeInactive ?? true;

  const evidenceDetailsByMsgId = new Map<string, { details: JsonRecord; nativeEventId?: string; toolName?: string }>();
  const compactionSummaries: { id: string; summary: string; timestampMs: number }[] = [];

  for (const ev of bundle.evidence) {
    if ((ev.type === "message.completed" || ev.type === "message.started") && ev.correlation?.messageId) {
      const msgObj = asRecord(asRecord(ev.payload).message);
      const existing = evidenceDetailsByMsgId.get(ev.correlation.messageId);
      const details = { ...(existing?.details ?? {}), ...asRecord(msgObj.details) };
      evidenceDetailsByMsgId.set(ev.correlation.messageId, {
        details,
        nativeEventId: ev.source.nativeEventId ?? existing?.nativeEventId,
        toolName: nonEmptyString(msgObj.toolName) ?? existing?.toolName,
      });
    } else if (ev.type === "unknown.observed") {
      const payload = asRecord(ev.payload);
      const nativeType = String(payload.nativeType ?? "").toLowerCase();
      const val = asRecord(payload.value);
      if (nativeType.includes("compaction") || nativeType.includes("summary")) {
        const summary = nonEmptyString(val.summary) ?? nonEmptyString(asRecord(val.record).summary);
        if (summary) {
          compactionSummaries.push({
            id: ev.source.nativeEventId ?? `cmp_${pureStableId([nativeSessionId, ev.eventId]).slice(0, 12)}`,
            summary,
            timestampMs: toEpochMs(ev.timestamp),
          });
        }
      }
    }
  }

  const toolByCallId = new Map<string, AgentTool>();
  for (const t of bundle.pivot.tools) toolByCallId.set(t.id, t);

  const ordered = [...bundle.pivot.messages].sort(
    (a, b) => a.order - b.order || toEpochMs(a.createdAt) - toEpochMs(b.createdAt) || (a.id < b.id ? -1 : 1),
  );

  const extractedAll: ExtractedMessage[] = [];
  let detectedModel: string | undefined;

  for (const msg of ordered) {
    const evMeta = evidenceDetailsByMsgId.get(msg.id);
    const details = evMeta?.details ?? {};
    const { inactive, reason } = detectInactive(details, msg);
    if (!includeInactive && inactive) continue;

    const modelStr = typeof msg.model === "string" ? msg.model : undefined;
    if (modelStr && !detectedModel) detectedModel = modelStr;

    const tool = msg.toolCallId ? toolByCallId.get(msg.toolCallId) : undefined;
    const toolResultBlock = msg.blocks.find(b => b.type === "tool-result");
    const toolResult =
      toolResultBlock && toolResultBlock.type === "tool-result"
        ? toolResultBlock.content
        : tool?.result;
    const toolIsError =
      toolResultBlock && toolResultBlock.type === "tool-result"
        ? toolResultBlock.isError
        : tool?.isError ?? false;

    const createdAt = toIsoTimestamp(msg.createdAt, bundle.createdAt);
    const updatedAt = toIsoTimestamp(msg.updatedAt, createdAt);
    const nativeId = evMeta?.nativeEventId ?? `m_${pureStableId([nativeSessionId, msg.id]).slice(0, 16)}`;

    extractedAll.push({
      id: msg.id,
      nativeId,
      runId: msg.runId,
      ...(msg.turnId ? { turnId: msg.turnId } : {}),
      ...(msg.parentId ? { parentId: msg.parentId } : {}),
      order: msg.order,
      role: msg.role,
      blocks: msg.blocks,
      createdAt,
      createdAtMs: toEpochMs(createdAt),
      updatedAt,
      updatedAtMs: toEpochMs(updatedAt),
      ...(modelStr ? { model: modelStr } : {}),
      ...(msg.usage !== undefined ? { usage: msg.usage } : {}),
      ...(typeof msg.stopReason === "string" ? { stopReason: msg.stopReason } : {}),
      ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
      ...(msg.toolResultId ? { toolResultId: msg.toolResultId } : {}),
      ...(evMeta?.toolName || tool?.name ? { toolName: evMeta?.toolName ?? tool?.name } : {}),
      ...(msg.role === "tool" ? { toolResult, toolIsError } : {}),
      inactive,
      ...(reason ? { inactiveReason: reason } : {}),
      isSidechain: details.isSidechain === true,
      ...(nonEmptyString(details.agentId) ? { agentId: nonEmptyString(details.agentId) } : {}),
      details,
    });
  }

  const firstUserText = extractedAll
    .find(m => m.role === "user")
    ?.blocks.find(b => b.type === "text");
  const defaultTitle =
    firstUserText && firstUserText.type === "text" && firstUserText.text.trim().length > 0
      ? firstUserText.text.trim().slice(0, 80)
      : nativeSessionId;
  const title = options.title ?? defaultTitle;

  const createdAt = extractedAll[0]?.createdAt ?? toIsoTimestamp(bundle.createdAt);
  const updatedAt = extractedAll[extractedAll.length - 1]?.updatedAt ?? createdAt;

  return {
    nativeSessionId,
    cwd,
    title,
    createdAt,
    createdAtMs: toEpochMs(createdAt),
    updatedAt,
    updatedAtMs: toEpochMs(updatedAt),
    ...(detectedModel ? { model: detectedModel } : {}),
    messages: extractedAll,
    activeMessages: extractedAll.filter(m => !m.inactive),
    inactiveMessages: extractedAll.filter(m => m.inactive),
    tools: bundle.pivot.tools,
    compactionSummaries,
  };
}

/** Extract plain readable text from a canonical block list (used for summaries/Copilot turns). */
export function blocksToPlainText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === "text") parts.push(b.text);
    else if (b.type === "thinking") parts.push(b.text);
    else if (b.type === "tool-result") {
      parts.push(typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? ""));
    } else if (b.type === "error") {
      parts.push(b.message);
    }
  }
  return parts.join("\n").trim();
}

/** Serialize canonical ContentBlock[] into lossless JSON-friendly array preserving thinking.signature & encrypted_content. */
export function serializeBlocksNative(blocks: readonly ContentBlock[]): JsonRecord[] {
  return blocks.map(block => {
    if (block.type === "text") return { type: "text", text: block.text };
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
        input: block.arguments ?? {},
      };
    }
    if (block.type === "tool-result") {
      return {
        type: "tool_result",
        tool_use_id: block.toolCallId,
        tool_result_id: block.toolResultId,
        content: block.content ?? null,
        is_error: block.isError === true,
      };
    }
    if (block.type === "image") {
      return {
        type: "image",
        mimeType: block.mimeType,
        ...(block.data !== undefined ? { data: block.data } : {}),
        ...(block.uri !== undefined ? { uri: block.uri } : {}),
        ...(block.alt !== undefined ? { alt: block.alt } : {}),
      };
    }
    if (block.type === "reference") {
      return { type: "reference", uri: block.uri, ...(block.title ? { title: block.title } : {}) };
    }
    if (block.type === "error") {
      return { type: "error", message: block.message, ...(block.code ? { code: block.code } : {}) };
    }
    return { type: "unknown", nativeType: block.nativeType, value: block.value ?? null };
  });
}

/** Parse serialized blocks or plain strings back into canonical ASP `ContentBlock[]`. */
export function parseNativeBlocks(content: unknown): ContentBlock[] {
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text", text: content }] : [];
  }
  if (Array.isArray(content)) {
    const out: ContentBlock[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        out.push({ type: "text", text: item });
        continue;
      }
      const b = asRecord(item);
      const t = String(b.type ?? "unknown");
      if (t === "text" || t === "input_text" || t === "output_text") {
        out.push({ type: "text", text: String(b.text ?? b.value ?? "") });
      } else if (t === "thinking" || t === "reasoning") {
        const sig = nonEmptyString(b.signature) ?? nonEmptyString(b.thinkingSignature);
        out.push({
          type: "thinking",
          text: String(b.thinking ?? b.text ?? ""),
          ...(sig ? { signature: sig } : {}),
        });
        if (b.encrypted_content !== undefined) {
          out.push({
            type: "unknown",
            nativeType: "codex.encrypted_reasoning",
            value: {
              summary: [{ type: "summary_text", text: String(b.thinking ?? b.text ?? "") }],
              encrypted_content: b.encrypted_content,
              content: b.content ?? null,
            },
          });
        }
      } else if (t === "redacted_thinking") {
        out.push({
          type: "unknown",
          nativeType: "redacted_thinking",
          value: { type: "redacted_thinking", data: String(b.data ?? "") },
        });
      } else if (t === "tool" && b.callID !== undefined) {
        const state = asRecord(b.state);
        const id = String(b.callID);
        if (state.input !== undefined) out.push({ type: "tool-call", toolCallId: id, name: String(b.tool), arguments: state.input });
        if (state.output !== undefined) out.push({ type: "tool-result", toolCallId: id, toolResultId: "result:" + id, content: state.output, isError: state.status === "error" });
      } else if (t === "tool_use" || t === "tool-call" || t === "toolCall" || t === "tool_call") {
        let args: unknown = b.input ?? b.arguments ?? b.args ?? {};
        if (typeof args === "string") {
          try {
            args = JSON.parse(args);
          } catch {
            // keep raw string
          }
        }
        out.push({
          type: "tool-call",
          toolCallId: String(b.id ?? b.toolCallId ?? b.callId ?? b.call_id ?? ""),
          name: String(b.name ?? b.toolName ?? "unknown"),
          arguments: args,
        });
      } else if (t === "tool_result" || t === "tool-result" || t === "toolResult") {
        const callId = String(b.tool_use_id ?? b.toolCallId ?? b.callId ?? b.call_id ?? "");
        const resultId = String(b.tool_result_id ?? b.toolResultId ?? b.id ?? `result:${callId}`);
        const contentVal =
          b.structuredContent !== undefined && b.structuredContent !== null
            ? b.structuredContent
            : b.content ?? b.result ?? b.output ?? b.text ?? null;
        out.push({
          type: "tool-result",
          toolCallId: callId,
          toolResultId: resultId,
          content: contentVal,
          isError: b.is_error === true || b.isError === true,
        });
      } else if (t === "image" || t === "image_url" || t === "input_image") {
        const src = asRecord(b.source);
        out.push({
          type: "image",
          mimeType: String(b.mimeType ?? src.media_type ?? b.media_type ?? "application/octet-stream"),
          ...(typeof (b.data ?? src.data) === "string" ? { data: String(b.data ?? src.data) } : {}),
          ...(typeof (b.uri ?? b.url ?? src.url) === "string" ? { uri: String(b.uri ?? b.url ?? src.url) } : {}),
          ...(typeof b.alt === "string" ? { alt: b.alt } : {}),
        });
      } else if (t === "reference") {
        out.push({
          type: "reference",
          uri: String(b.uri ?? ""),
          ...(typeof b.title === "string" ? { title: b.title } : {}),
        });
      } else if (t === "error") {
        out.push({
          type: "error",
          message: String(b.message ?? ""),
          ...(typeof b.code === "string" ? { code: b.code } : {}),
        });
      } else if (t === "unknown" && typeof b.nativeType === "string" && Object.prototype.hasOwnProperty.call(b, "value")) {
        out.push({ type: "unknown", nativeType: b.nativeType, value: b.value });
      } else if (typeof b.value === "string" && Object.keys(b).length === 1) {
        out.push({ type: "text", text: b.value });
      } else {
        out.push({ type: "unknown", nativeType: t, value: item });
      }
    }
    return out;
  }
  if (content !== null && typeof content === "object") {
    const obj = asRecord(content);
    if (typeof obj.text === "string") return [{ type: "text", text: obj.text }];
    if (obj.content !== undefined) return parseNativeBlocks(obj.content);
    return [{ type: "text", text: JSON.stringify(obj) }];
  }
  return [];
}

// File exports can be produced in a browser. Stable IDs keep dry-run and
// materialization identical. Explicit caller IDs remain byte-for-byte intact.
export function nativeForkId(provider: string, source: string): string {
  const h = pureStableId([provider, source]);
  const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20)}`;
  switch (provider) {
    case "codex":
    case "claude":
    case "pi":
    case "antigravity-cli":
      return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(source) ? source : uuid;
    case "deepseek": return /^session-[a-f0-9-]{36}$/i.test(source) ? source : `session-${uuid}`;
    case "kimi": return /^session_[a-f0-9-]{36}$/i.test(source) ? source : `session_${uuid}`;
    default: return source;
  }
}
