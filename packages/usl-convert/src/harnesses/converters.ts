/**
 * Unified 18-harness bidirectional native converter registry:
 * - `exportBundleToHarness(bundle, targetProvider, options)`
 * - `parseHarnessArtifactToBundle(provider, input, options)`
 *
 * Covers all 18 built-in USL harnesses (13 file/JSON/JSONL/Zstd/multi-artifact
 * + 5 SQLite + 2 hybrid SQLite modes). Zero external community harnesses.
 */

import { sha256Hex } from "../jcs.js";
import type { SessionBundle } from "../bundle.js";
import { exportClaudeSession, importClaudeSession } from "../claude.js";
import { exportCodexSession, importCodexSession } from "../codex.js";
import { exportPiSession, importPiSession } from "../pi.js";
import { buildHarnessBundle, type ParsedHarnessMessage, type ParsedHarnessUnknown } from "./bundle-builder.js";
import {
  asRecord,
  blocksToPlainText,
  extractSessionFromBundle,
  nonEmptyString,
  nativeForkId,
  parseNativeBlocks,
  pureStableId,
  sanitizeSessionIdForFile,
  serializeBlocksNative,
  toEpochMs,
  toIsoTimestamp,
  type ExtractedSession,
  type JsonRecord,
} from "./common.js";
import { buildSqlitePlanForHarness } from "./sqlite-plans.js";
import { buildHarnessResumeCommand, getHarnessTarget, resolveBuiltinHarness } from "./targets.js";
import type {
  BuiltinHarnessId,
  HarnessArtifactFile,
  HarnessArtifactInput,
  HarnessExportOptions,
  HarnessExportResult,
  HarnessParseOptions,
} from "./types.js";
import { decodeZstdBytes, encodeZstdMultiFrame, encodeZstdRawFrame, isZstdBytes } from "./zstd-raw.js";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8");

function bytesOfInput(item: HarnessArtifactInput): Uint8Array {
  if (item.bytes) return item.bytes;
  return TEXT_ENCODER.encode(item.text ?? "");
}

function textOfInput(item: HarnessArtifactInput): string {
  if (item.bytes) {
    const raw = isZstdBytes(item.bytes) ? decodeZstdBytes(item.bytes) : item.bytes;
    return TEXT_DECODER.decode(raw);
  }
  return item.text ?? "";
}

function normalizeArtifactsInput(
  input: string | Uint8Array | HarnessArtifactInput | readonly HarnessArtifactInput[],
  defaultLogicalPath: string,
): HarnessArtifactInput[] {
  if (typeof input === "string") {
    return [{ logicalPath: defaultLogicalPath, text: input, role: "primary" }];
  }
  if (input instanceof Uint8Array) {
    return [{ logicalPath: defaultLogicalPath, bytes: input, role: "primary" }];
  }
  if (Array.isArray(input)) {
    return [...input];
  }
  return [input as HarnessArtifactInput];
}

function parseJsonlRecords(text: string, label: string): JsonRecord[] {
  const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
  return lines.map((line, index) => {
    try {
      return asRecord(JSON.parse(line));
    } catch (error) {
      throw new Error(
        `malformed ${label} JSONL line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
}

function computeActiveTree(
  nodes: ReadonlyArray<{ id: string; parentId?: string }>,
  explicitLeaf?: string,
): { hasTree: boolean; activeIds: Set<string> } {
  const parentMap = new Map<string, string | undefined>();
  let lastId: string | undefined;
  let hasParent = false;
  for (const n of nodes) {
    parentMap.set(n.id, n.parentId);
    if (n.parentId) hasParent = true;
    lastId = n.id;
  }
  if (!hasParent && !explicitLeaf) {
    return { hasTree: false, activeIds: new Set(nodes.map(n => n.id)) };
  }
  const leaf = explicitLeaf && parentMap.has(explicitLeaf) ? explicitLeaf : lastId;
  const active = new Set<string>();
  let cursor = leaf;
  let guard = 0;
  while (cursor && guard <= nodes.length + 1) {
    if (active.has(cursor)) break;
    active.add(cursor);
    cursor = parentMap.get(cursor);
    guard++;
  }
  return { hasTree: true, activeIds: active };
}

function normalizeRole(raw: unknown): ParsedHarnessMessage["role"] {
  const r = String(raw ?? "unknown").toLowerCase();
  if (r === "user" || r === "human") return "user";
  if (r === "assistant" || r === "model" || r === "bot") return "assistant";
  if (r === "system") return "system";
  if (r === "tool" || r === "toolresult" || r === "tool_result") return "tool";
  return "unknown";
}

function datePathSegments(iso: string): string {
  const d = new Date(toEpochMs(iso));
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}/${m}/${day}`;
}

function filterBundleForInactive(bundle: SessionBundle, includeInactive: boolean): SessionBundle {
  if (includeInactive) return bundle;
  const inactiveMsgIds = new Set<string>();
  for (const ev of bundle.evidence) {
    if (ev.type === "message.completed" && ev.correlation?.messageId) {
      const details = asRecord(asRecord(asRecord(ev.payload).message).details);
      if (
        details.visibility === "inactive" ||
        details.inactive === true ||
        details.reverted === true ||
        details.rewound === true ||
        details.compacted === true
      ) {
        inactiveMsgIds.add(ev.correlation.messageId);
      }
    }
  }
  if (inactiveMsgIds.size === 0) return bundle;
  return {
    ...bundle,
    pivot: {
      ...bundle.pivot,
      messages: bundle.pivot.messages.filter(m => !inactiveMsgIds.has(m.id)),
    },
    evidence: bundle.evidence.filter(
      ev => !(ev.correlation?.messageId && inactiveMsgIds.has(ev.correlation.messageId)),
    ),
  };
}

// ---------------------------------------------------------------------------
// Exporters for non-SQLite harnesses (13 harnesses) + SQLite delegation (5+2)
// ---------------------------------------------------------------------------

function exportOmp(session: ExtractedSession): {
  artifacts: HarnessArtifactFile[];
  primaryLogicalPath: string;
  loss: string[];
} {
  const sid = session.nativeSessionId;
  const lines: string[] = [];
  let lastActiveId: string | null = null;
  const entryRecords: JsonRecord[] = [];

  for (let i = 0; i < session.messages.length; i++) {
    const m = session.messages[i]!;
    const entryId = `omp_${pureStableId([sid, m.id, i]).slice(0, 12)}`;
    const parentId = lastActiveId;
    const role = m.role === "tool" ? "toolResult" : m.role;
    entryRecords.push({
      type: "message",
      id: entryId,
      parentId,
      timestamp: m.createdAt,
      message: {
        role,
        content: serializeBlocksNative(m.blocks),
        ...(m.model ? { model: m.model } : {}),
        ...(m.usage !== undefined ? { usage: m.usage } : {}),
        ...(m.stopReason ? { stopReason: m.stopReason } : {}),
        ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
        ...(m.toolName ? { toolName: m.toolName } : {}),
        ...(m.inactive ? { details: { visibility: "inactive", inactive: true, inactiveReason: m.inactiveReason ?? "inactive" } } : {}),
      },
    });
    if (!m.inactive) {
      lastActiveId = entryId;
    }
  }

  lines.push(
    JSON.stringify({
      type: "session",
      harness: "omp",
      version: 3,
      id: sid,
      cwd: session.cwd,
      title: session.title,
      timestamp: session.createdAt,
      ...(lastActiveId ? { activeLeafId: lastActiveId } : {}),
    }),
  );
  for (const rec of entryRecords) lines.push(JSON.stringify(rec));

  const safeId = sanitizeSessionIdForFile(sid);
  const primaryLogicalPath = `${safeId}.omp.jsonl`;
  return {
    primaryLogicalPath,
    artifacts: [
      {
        logicalPath: primaryLogicalPath,
        role: "omp-tree-log",
        encoding: "utf8",
        text: `${lines.join("\n")}\n`,
        contentType: "application/x-ndjson",
      },
    ],
    loss: [],
  };
}

function exportKimi(session: ExtractedSession): {
  artifacts: HarnessArtifactFile[];
  primaryLogicalPath: string;
  loss: string[];
} {
  const sid = session.nativeSessionId;
  const safeId = sanitizeSessionIdForFile(sid);
  const name = session.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? "";
  const slug = Array.from(name, c => /[A-Za-z0-9_-]/.test(c) ? c : "_").slice(0, 64).join("");
  const folder = `wd_${slug}_${sha256Hex(session.cwd).slice(0, 12)}/${safeId}`;
  const header = JSON.stringify({ type: "metadata", protocol_version: "1.5", min_protocol_version: "1.5", created_at: session.createdAtMs });
  const mainLines: string[] = [header];
  const subagentLines = new Map<string, string[]>();
  const agents: Record<string, { id: string; parentAgentId?: string }> = { main: { id: "main" } };

  session.messages.forEach((m, idx) => {
    const entryId = `k_${pureStableId([sid, m.id, idx]).slice(0, 12)}`;
    const bucketKey = m.isSidechain ? (m.agentId ?? "agent-0") : "main";
    if (bucketKey !== "main" && !agents[bucketKey]) {
      agents[bucketKey] = { id: bucketKey, parentAgentId: "main" };
    }
    let rec: JsonRecord;
    if (m.role === "tool") {
      const tr = m.blocks.find(b => b.type === "tool-result");
      rec = {
        type: "tool.result",
        id: entryId,
        callId: m.toolCallId ?? (tr && tr.type === "tool-result" ? tr.toolCallId : ""),
        toolName: m.toolName ?? "unknown",
        timestamp: m.createdAt,
        result: tr && tr.type === "tool-result" ? tr.content : m.toolResult ?? null,
        isError: m.toolIsError === true,
        ...(m.inactive ? { visibility: "inactive" } : {}),
      };
    } else {
      rec = {
        type: "context.append_message", agentId: bucketKey, time: m.createdAtMs,
        id: entryId,
        timestamp: m.createdAt,
        ...(m.inactive ? { visibility: "inactive" } : {}),
        message: {
          id: entryId, role: m.role, toolCalls: [],
          content: serializeBlocksNative(m.blocks),
          ...(m.model ? { model: m.model } : {}),
          ...(m.usage !== undefined ? { usage: m.usage } : {}),
        },
      };
    }
    const line = JSON.stringify(rec);
    if (bucketKey === "main") mainLines.push(line);
    else {
      const arr = subagentLines.get(bucketKey) ?? [header];
      arr.push(line);
      subagentLines.set(bucketKey, arr);
    }
  });

  for (const comp of session.compactionSummaries) {
    mainLines.push(
      JSON.stringify({
        type: "context.summary",
        id: comp.id,
        timestamp: toIsoTimestamp(comp.timestampMs),
        summary: comp.summary,
      }),
    );
  }

  const stateJson =
    JSON.stringify(
      {
        version: 2, id: sid, archived: false, clientKind: "cli", visibility: ["cli"], custom: {},
        sessionId: sid,
        cwd: session.cwd,
        title: session.title,
        createdAt: session.createdAtMs,
        updatedAt: session.updatedAtMs,
        agents: { ...agents, main: { id: "main", type: "main" } },
      },
      null,
      2,
    ) + "\n";

  const statePath = `${folder}/state.json`;
  const mainWirePath = `${folder}/agents/main/wire.jsonl`;
  const artifacts: HarnessArtifactFile[] = [
    {
      logicalPath: statePath,
      role: "state",
      encoding: "utf8",
      text: stateJson,
      contentType: "application/json",
    },
    {
      logicalPath: mainWirePath,
      role: "wire",
      encoding: "utf8",
      text: `${mainLines.join("\n")}\n`,
      contentType: "application/x-ndjson",
    },
  ];
  for (const [agentId, lines] of [...subagentLines.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    artifacts.push({
      logicalPath: `${folder}/agents/${sanitizeSessionIdForFile(agentId)}/wire.jsonl`,
      role: "wire",
      encoding: "utf8",
      text: `${lines.join("\n")}\n`,
      contentType: "application/x-ndjson",
    });
  }

  return { primaryLogicalPath: statePath, artifacts, loss: [] };
}

function exportOpenCodeJson(session: ExtractedSession) {
  const id = session.nativeSessionId;
  const folder = sanitizeSessionIdForFile(id);
  const suffix = sha256Hex(id).slice(0, 18);
  const artifacts: HarnessArtifactFile[] = [];
  const add = (logicalPath: string, role: string, doc: JsonRecord) =>
    artifacts.push({ logicalPath, role, encoding: "utf8", text: JSON.stringify(doc), contentType: "application/json" });
  let parentID: string | undefined;
  session.messages.forEach((m, idx) => {
    if (m.inactive) return;
    const key = idx.toString(16).padStart(8, "0") + suffix;
    const mid = `msg_${key}`;
    const pid = `prt_${key}`;
    const user = m.role === "user";
    const info = {
      id: mid, sessionID: id, role: user ? "user" : "assistant", agent: "build",
      time: { created: m.createdAtMs },
      ...(user ? {} : {
        parentID, mode: "build", modelID: m.model ?? session.model ?? "unknown",
        providerID: "unknown", path: { cwd: session.cwd, root: session.cwd }, cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish: "stop",
      }),
    };
    if (user) parentID = mid;
    add(`storage/message/${folder}/${mid}.json`, "message", info);
    const text = m.blocks.map(b => b.type === "text" ? b.text : JSON.stringify(b)).join("\n");
    add(`storage/part/${mid}/${pid}.json`, "part", { id: pid, messageID: mid, sessionID: id, type: "text", text });
  });
  const primaryLogicalPath = `storage/session/global/${folder}.json`;
  add(primaryLogicalPath, "session", {
    id, slug: "usl", projectID: "global", directory: session.cwd, title: session.title,
    version: "1.1.53", time: { created: session.createdAtMs, updated: session.updatedAtMs },
  });
  return { artifacts, primaryLogicalPath };
}

// DSH 0.3 uses UTF-16 code unit escapes and a separate header frame followed
// by appendable event frames. DS Bot has its own earlier envelope.
function exportDshV4(session: ExtractedSession, compressed: boolean) {
  const escape = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, c =>
    "~" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
  const project = escape(session.cwd.replace(/[\\/:]+/g, "-")).replace(/^-+/, "").slice(0, 251) || "root";
  const sid = session.nativeSessionId;
  const primaryLogicalPath = `--${project}--/${escape(sid)}/session.v4.jsonl${compressed ? ".zstd" : ""}`;
  const lines = [JSON.stringify({
    type: "session", version: 4, id: sid, cwd: session.cwd, createdAt: session.createdAtMs,
    isSeeded: false, delegationDepth: 0,
  })];
  const event = (type: string, time: number, data: JsonRecord, inactive = false) => {
    lines.push(JSON.stringify({
      type, seq: lines.length - 1, time, data, ...(inactive ? { visibility: "inactive" } : {}),
      ...(["user/message", "assistant/message", "tool/result"].includes(type) ? { surfaceOp: "append" } : {}),
    }));
  };
  const step = { turn: 1, step: 1 };
  event("turn/start", session.createdAtMs, { turn: 1 });
  event("step/start", session.createdAtMs, step);
  session.messages.forEach((m, i) => {
    const id = pureStableId([sid, m.id, i]);
    const content = serializeBlocksNative(m.blocks);
    if (m.role === "user") {
      event("user/message", m.createdAtMs, { id, role: "user", content, source: { kind: "user" } }, m.inactive);
    } else if (m.role === "tool") {
      const result = m.blocks.find(b => b.type === "tool-result");
      const callId = m.toolCallId ?? (result?.type === "tool-result" ? result.toolCallId : "");
      event("tool/result", m.createdAtMs, {
        ...step, callId, toolName: m.toolName, isError: m.toolIsError,
        message: { id, role: "tool", toolCallId: callId, source: { kind: "tool", callId }, content },
      }, m.inactive);
    } else {
      event("assistant/message", m.createdAtMs, {
        ...step, stream: [], message: {
          id, role: "assistant", content, source: { kind: "model", provider: "unknown", model: m.model ?? session.model ?? "unknown" },
          usage: m.usage,
        },
      }, m.inactive);
      for (const b of m.blocks) {
        if (b.type === "tool-call") event("tool/call", m.createdAtMs, {
          ...step, callId: b.toolCallId, name: b.name, arguments: b.arguments,
        }, m.inactive);
      }
    }
  });
  event("step/end", session.updatedAtMs, step);
  event("turn/end", session.updatedAtMs, { turn: 1, reason: { kind: "completed" } });
  const artifact: HarnessArtifactFile = compressed
    ? { logicalPath: primaryLogicalPath, role: "deepseek-zstd-log", encoding: "binary", contentType: "application/zstd",
        bytes: encodeZstdMultiFrame(lines.map(line => TEXT_ENCODER.encode(line + "\n"))) }
    : { logicalPath: primaryLogicalPath, role: "deepseek-log", encoding: "utf8", contentType: "application/x-ndjson",
        text: lines.join("\n") + "\n" };
  return { primaryLogicalPath, artifacts: [artifact], loss: [] };
}

function exportDsBot(
  session: ExtractedSession,
  useZstd: boolean,
): {
  artifacts: HarnessArtifactFile[];
  primaryLogicalPath: string;
  loss: string[];
} {
  const sid = session.nativeSessionId;
  const safeId = sanitizeSessionIdForFile(sid);
  const channelFields = { channel: "ds-bot", bot: true };
  const lines: string[] = [];
  let seq = 0;

  lines.push(
    JSON.stringify({
      type: "session",
      version: 0,
      id: sid,
      cwd: session.cwd,
      title: session.title,
      createdAt: session.createdAt,
      delegationDepth: 0,
      ...channelFields,
    }),
  );
  lines.push(
    JSON.stringify({
      type: "turn/start",
      seq: seq++,
      timestamp: session.createdAt,
      ...channelFields,
      data: { turnId: "turn-1" },
    }),
  );

  session.messages.forEach((m, idx) => {
    const mid = `ds_${pureStableId([sid, m.id, idx]).slice(0, 12)}`;
    const vis = m.inactive ? { visibility: "inactive", inactiveReason: m.inactiveReason ?? "inactive" } : {};
    if (m.role === "user") {
      lines.push(
        JSON.stringify({
          type: "user/message",
          seq: seq++,
          timestamp: m.createdAt,
          ...channelFields,
          ...vis,
          data: {
            message: {
              id: mid,
              role: "user",
              content: serializeBlocksNative(m.blocks),
              source: { kind: "user" },
            },
          },
        }),
      );
    } else if (m.role === "tool") {
      const tr = m.blocks.find(b => b.type === "tool-result");
      const callId = m.toolCallId ?? (tr && tr.type === "tool-result" ? tr.toolCallId : "");
      lines.push(
        JSON.stringify({
          type: "tool/result",
          seq: seq++,
          timestamp: m.createdAt,
          ...channelFields,
          ...vis,
          data: {
            callId,
            toolName: m.toolName ?? "unknown",
            isError: m.toolIsError === true,
            message: {
              id: mid,
              role: "user",
              source: { kind: "tool", callId },
              content: serializeBlocksNative(m.blocks),
            },
          },
        }),
      );
    } else {
      const msgSeq = seq++;
      lines.push(
        JSON.stringify({
          type: "bot/message",
          seq: msgSeq,
          timestamp: m.createdAt,
          ...channelFields,
          ...vis,
          data: {
            message: {
              id: mid,
              role: m.role,
              content: serializeBlocksNative(m.blocks),
              ...(m.model ? { model: m.model } : {}),
              ...(m.usage !== undefined ? { usage: m.usage } : {}),
              source: { kind: "model", ...(m.model ? { model: m.model } : {}) },
            },
          },
        }),
      );
      for (const b of m.blocks) {
        if (b.type === "tool-call") {
          lines.push(
            JSON.stringify({
              type: "tool/call",
              seq: seq++,
              timestamp: m.createdAt,
              ...channelFields,
              ...vis,
              data: {
                callId: b.toolCallId,
                name: b.name,
                arguments: typeof b.arguments === "string" ? b.arguments : JSON.stringify(b.arguments ?? {}),
              },
              sourceEventSeqs: [msgSeq],
            }),
          );
        }
      }
    }
  });

  for (const comp of session.compactionSummaries) {
    lines.push(
      JSON.stringify({
        type: "compaction/summary",
        seq: seq++,
        timestamp: toIsoTimestamp(comp.timestampMs),
        ...channelFields,
        data: { summary: comp.summary },
      }),
    );
  }

  lines.push(
    JSON.stringify({
      type: "turn/end",
      seq: seq++,
      timestamp: session.updatedAt,
      ...channelFields,
      data: { turnId: "turn-1" },
    }),
  );

  if (useZstd) {
    // Emit concatenated multi-frame Zstd stream (at least 2 frames when > 1 line).
    const splitAt = Math.max(1, Math.floor(lines.length / 2));
    const frameChunks: Uint8Array[] =
      lines.length > 1
        ? [
            TEXT_ENCODER.encode(`${lines.slice(0, splitAt).join("\n")}\n`),
            TEXT_ENCODER.encode(`${lines.slice(splitAt).join("\n")}\n`),
          ]
        : [TEXT_ENCODER.encode(`${lines.join("\n")}\n`)];
    const zstdBytes = encodeZstdMultiFrame(frameChunks);
    const primaryLogicalPath = `${safeId}.jsonl.zstd`;
    return {
      primaryLogicalPath,
      artifacts: [
        {
          logicalPath: primaryLogicalPath,
          role: "ds-bot-zstd-log",
          encoding: "binary",
          bytes: zstdBytes,
          contentType: "application/zstd",
        },
      ],
      loss: [],
    };
  }

  const primaryLogicalPath = `${safeId}.jsonl`;
  return {
    primaryLogicalPath,
    artifacts: [
      {
        logicalPath: primaryLogicalPath,
        role: "ds-bot-log",
        encoding: "utf8",
        text: `${lines.join("\n")}\n`,
        contentType: "application/x-ndjson",
      },
    ],
    loss: [],
  };
}

function exportCopilotJsonOrJsonl(
  session: ExtractedSession,
  asJsonl: boolean,
): {
  artifacts: HarnessArtifactFile[];
  primaryLogicalPath: string;
  loss: string[];
} {
  const sid = session.nativeSessionId;
  const safeId = sanitizeSessionIdForFile(sid);

  // Pair user/assistant messages into VS Code Copilot `requests[]` while also preserving lossless `messages[]`
  // so tool chains, thinking signatures, and inactive branches survive round-trip.
  const requests: JsonRecord[] = [];
  let reqIdx = 0;
  let currentReq: JsonRecord | undefined;

  for (const m of session.activeMessages) {
    if (m.role === "user") {
      currentReq = {
        requestId: `req-${reqIdx++}`,
        timestamp: m.createdAtMs,
        message: { text: blocksToPlainText(m.blocks) },
        response: [] as JsonRecord[],
      };
      requests.push(currentReq);
    } else if (m.role === "assistant") {
      if (!currentReq) {
        currentReq = {
          requestId: `req-${reqIdx++}`,
          timestamp: m.createdAtMs,
          message: { text: "" },
          response: [] as JsonRecord[],
        };
        requests.push(currentReq);
      }
      const resp = currentReq.response as JsonRecord[];
      const text = blocksToPlainText(m.blocks);
      if (text) resp.push({ value: text });
    }
  }

  const losslessMessages = session.messages.map((m, idx) => ({
    id: `cpm_${pureStableId([sid, m.id, idx]).slice(0, 12)}`,
    role: m.role,
    content: serializeBlocksNative(m.blocks),
    timestamp: m.createdAtMs,
    visibility: m.inactive ? "inactive" : "active",
    ...(m.model ? { model: m.model } : {}),
    ...(m.usage !== undefined ? { usage: m.usage } : {}),
    ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
    ...(m.toolName ? { toolName: m.toolName } : {}),
  }));

  if (asJsonl) {
    const lines: string[] = [
      JSON.stringify({
        kind: 0,
        v: {
          sessionId: sid,
          customTitle: session.title,
          requesterUsername: "user",
          responderUsername: "GitHub Copilot",
          workspace: { uri: session.cwd },
          creationDate: session.createdAtMs,
        },
      }),
      ...losslessMessages.map((msg, i) =>
        JSON.stringify({
          kind: 1,
          requestId: `req-${i}`,
          sessionId: sid,
          timestamp: msg.timestamp,
          message: msg,
        }),
      ),
    ];
    const primaryLogicalPath = `chatSessions/${safeId}.jsonl`;
    return {
      primaryLogicalPath,
      artifacts: [
        {
          logicalPath: primaryLogicalPath,
          role: "copilot-chat-session",
          encoding: "utf8",
          text: `${lines.join("\n")}\n`,
          contentType: "application/x-ndjson",
        },
      ],
      loss: [],
    };
  }

  const doc = {
    version: 3,
    sessionId: sid,
    customTitle: session.title,
    requesterUsername: "user",
    responderUsername: "GitHub Copilot",
    workspace: { uri: session.cwd },
    cwd: session.cwd,
    creationDate: session.createdAtMs,
    requests,
    messages: losslessMessages,
  };
  const primaryLogicalPath = `chatSessions/${safeId}.json`;
  return {
    primaryLogicalPath,
    artifacts: [
      {
        logicalPath: primaryLogicalPath,
        role: "copilot-chat-session",
        encoding: "utf8",
        text: `${JSON.stringify(doc, null, 2)}\n`,
        contentType: "application/json",
      },
    ],
    loss: [],
  };
}

function exportKiroJsonOrJsonl(
  session: ExtractedSession,
  asJsonl: boolean,
): {
  artifacts: HarnessArtifactFile[];
  primaryLogicalPath: string;
  loss: string[];
} {
  const sid = session.nativeSessionId;
  const safeId = sanitizeSessionIdForFile(sid);
  const items = session.messages.map((m, idx) => ({
    id: `km_${pureStableId([sid, m.id, idx]).slice(0, 12)}`,
    role: m.role,
    content: serializeBlocksNative(m.blocks),
    timestamp: m.createdAtMs,
    visibility: m.inactive ? "inactive" : "active",
    ...(m.model ? { model: m.model } : {}),
    ...(m.usage !== undefined ? { usage: m.usage } : {}),
    ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
    ...(m.toolName ? { toolName: m.toolName } : {}),
  }));

  if (asJsonl) {
    const lines = [
      JSON.stringify({
        type: "session",
        conversation_id: sid,
        cwd: session.cwd,
        title: session.title,
        timestamp: session.createdAtMs,
      }),
      ...items.map(item => JSON.stringify({ conversation_id: sid, ...item })),
    ];
    const primaryLogicalPath = `${safeId}.jsonl`;
    return {
      primaryLogicalPath,
      artifacts: [
        {
          logicalPath: primaryLogicalPath,
          role: "kiro-session",
          encoding: "utf8",
          text: `${lines.join("\n")}\n`,
          contentType: "application/x-ndjson",
        },
      ],
      loss: [],
    };
  }

  const doc = {
    conversation_id: sid,
    cwd: session.cwd,
    title: session.title,
    createdAt: session.createdAt,
    messages: items,
  };
  const primaryLogicalPath = `${safeId}.json`;
  return {
    primaryLogicalPath,
    artifacts: [
      {
        logicalPath: primaryLogicalPath,
        role: "kiro-session",
        encoding: "utf8",
        text: `${JSON.stringify(doc, null, 2)}\n`,
        contentType: "application/json",
      },
    ],
    loss: [],
  };
}

function exportMinimax(session: ExtractedSession): {
  artifacts: HarnessArtifactFile[];
  primaryLogicalPath: string;
  loss: string[];
} {
  const sid = session.nativeSessionId;
  const safeId = sanitizeSessionIdForFile(sid);
  const activeLines = session.activeMessages.map((m, idx) =>
    JSON.stringify({
      sessionId: sid,
      id: `mm_${pureStableId([sid, m.id, idx]).slice(0, 12)}`,
      role: m.role,
      timestamp: m.createdAtMs,
      cwd: session.cwd,
      title: session.title,
      content: serializeBlocksNative(m.blocks),
      ...(m.model ? { model: m.model } : {}),
      ...(m.usage !== undefined ? { usage: m.usage } : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
      ...(m.toolName ? { toolName: m.toolName } : {}),
    }),
  );

  const metadataJson =
    JSON.stringify(
      {
        sessionId: sid,
        cwd: session.cwd,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        model: session.model ?? null,
      },
      null,
      2,
    ) + "\n";

  // Store inactive messages (or pre-compaction snapshot record) in Zstd-compressed snapshots/s0.json.zst.
  const snapshotDoc = {
    sessionId: sid,
    cwd: session.cwd,
    title: session.title,
    snapshotCreatedAt: session.updatedAt,
    messages: session.inactiveMessages.map((m, idx) => ({
      id: `mmsnap_${pureStableId([sid, m.id, idx]).slice(0, 12)}`,
      role: m.role,
      timestamp: m.createdAtMs,
      visibility: "inactive",
      content: serializeBlocksNative(m.blocks),
      ...(m.model ? { model: m.model } : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
      ...(m.toolName ? { toolName: m.toolName } : {}),
    })),
  };
  const snapBytes = encodeZstdRawFrame(TEXT_ENCODER.encode(JSON.stringify(snapshotDoc)));

  const sessionPath = `${safeId}/session.jsonl`;
  const metadataPath = `${safeId}/metadata.json`;
  const snapshotPath = `${safeId}/snapshots/s0.json.zst`;

  return {
    primaryLogicalPath: sessionPath,
    artifacts: [
      {
        logicalPath: sessionPath,
        role: "session-log",
        encoding: "utf8",
        text: activeLines.length > 0 ? `${activeLines.join("\n")}\n` : "",
        contentType: "application/x-ndjson",
      },
      {
        logicalPath: metadataPath,
        role: "metadata",
        encoding: "utf8",
        text: metadataJson,
        contentType: "application/json",
      },
      {
        logicalPath: snapshotPath,
        role: "compressed-snapshot",
        encoding: "binary",
        bytes: snapBytes,
        contentType: "application/zstd",
      },
    ],
    loss: [],
  };
}

function exportAntigravityFamily(
  provider: "antigravity" | "antigravity-cli" | "codexhost-antigravity",
  session: ExtractedSession,
  useZstd: boolean,
): {
  artifacts: HarnessArtifactFile[];
  primaryLogicalPath: string;
  loss: string[];
} {
  const sid = session.nativeSessionId;
  const safeId = sanitizeSessionIdForFile(sid);
  const lines = session.messages.map((m, idx) => {
    const id = `ag_${pureStableId([sid, m.id, idx]).slice(0, 12)}`;
    const base: JsonRecord =
      provider === "antigravity"
        ? {
            conversationId: sid,
            stepId: id,
            role: m.role,
            timestamp: m.createdAt,
            cwd: session.cwd,
            title: session.title,
            content: serializeBlocksNative(m.blocks),
            visibility: m.inactive ? "inactive" : "active",
            ...(m.model ? { model: m.model } : {}),
            ...(m.usage !== undefined ? { usage: m.usage } : {}),
            ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
            ...(m.toolName ? { toolName: m.toolName } : {}),
          }
        : {
            harness: provider,
            ...(provider === "codexhost-antigravity" ? { codexhost: true } : {}),
            sessionId: sid,
            id,
            role: m.role,
            timestamp: m.createdAt,
            cwd: session.cwd,
            title: session.title,
            text: blocksToPlainText(m.blocks),
            content: serializeBlocksNative(m.blocks),
            visibility: m.inactive ? "inactive" : "active",
            ...(m.model ? { model: m.model } : {}),
            ...(m.usage !== undefined ? { usage: m.usage } : {}),
            ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
            ...(m.toolName ? { toolName: m.toolName } : {}),
          };
    return JSON.stringify(base);
  });

  if (lines.length === 0) {
    lines.push(
      JSON.stringify(
        provider === "antigravity"
          ? { conversationId: sid, stepId: "init", type: "session", cwd: session.cwd, timestamp: session.createdAt }
          : {
              harness: provider,
              ...(provider === "codexhost-antigravity" ? { codexhost: true } : {}),
              sessionId: sid,
              id: "init",
              type: "session",
              cwd: session.cwd,
              timestamp: session.createdAt,
            },
      ),
    );
  }

  const payloadText = `${lines.join("\n")}\n`;
  if (provider === "antigravity") {
    const primaryLogicalPath = `brain/${safeId}/.system_generated/logs/transcript.jsonl`;
    return {
      primaryLogicalPath,
      artifacts: [
        {
          logicalPath: primaryLogicalPath,
          role: "antigravity-transcript",
          encoding: "utf8",
          text: payloadText,
          contentType: "application/x-ndjson",
        },
      ],
      loss: [],
    };
  }

  if (useZstd) {
    const primaryLogicalPath = `${safeId}.jsonl.zst`;
    return {
      primaryLogicalPath,
      artifacts: [
        {
          logicalPath: primaryLogicalPath,
          role: `${provider}-log`,
          encoding: "binary",
          bytes: encodeZstdRawFrame(TEXT_ENCODER.encode(payloadText)),
          contentType: "application/zstd",
        },
      ],
      loss: [],
    };
  }

  const primaryLogicalPath = `${safeId}.jsonl`;
  return {
    primaryLogicalPath,
    artifacts: [
      {
        logicalPath: primaryLogicalPath,
        role: `${provider}-log`,
        encoding: "utf8",
        text: payloadText,
        contentType: "application/x-ndjson",
      },
    ],
    loss: [],
  };
}

/**
 * Export an ASP `SessionBundle` to any of the 18 built-in USL harness native formats.
 */
export function exportBundleToHarness(
  bundle: SessionBundle,
  targetProvider: string,
  options: HarnessExportOptions = {},
): HarnessExportResult {
  const provider = resolveBuiltinHarness(targetProvider);
  if (!provider) {
    throw new Error(
      `unsupported target harness "${targetProvider}" (expected one of the 18 built-in USL harnesses)`,
    );
  }
  const spec = getHarnessTarget(provider);
  const includeInactive = options.includeInactive ?? true;
  const nativeSessionId = options.forkSessionId ?? options.nativeSessionId ?? nativeForkId(provider, bundle.pivot.nativeSessionId);
  const cwd = options.cwd ?? bundle.pivot.cwd;
  const variant = options.formatVariant ?? "default";
  const session = extractSessionFromBundle(bundle, {
    nativeSessionId,
    cwd,
    title: options.title,
    includeInactive,
  });

  const stats = {
    messageCount: session.messages.length,
    toolCount: session.tools.length,
    activeMessageCount: session.activeMessages.length,
    inactiveMessageCount: session.inactiveMessages.length,
  };
  const warnings: string[] = [];

  if (!spec.supportsInactiveBranches && stats.inactiveMessageCount > 0) {
    warnings.push("Native format flattens inactive branches into the conversation");
  }

  // 1. Claude Code (upgraded bidirectional)
  if (provider === "claude") {
    const exported = exportClaudeSession(bundle, {
      sessionId: nativeSessionId,
      cwd,
      includeInactive,
      includeSidechainArtifacts: true,
    });
    const artifacts: HarnessArtifactFile[] = [
      {
        logicalPath: exported.suggestedPath,
        role: "session-log",
        encoding: "utf8",
        text: exported.jsonl,
        contentType: "application/x-ndjson",
      },
      ...exported.sidechains.map(sc => ({
        logicalPath: `${exported.suggestedPath.slice(0, -".jsonl".length)}/subagents/${sc.logicalPath}`,
        role: "sidechain-log",
        encoding: "utf8" as const,
        text: sc.jsonl,
        contentType: "application/x-ndjson",
      })),
    ];
    return {
      provider,
      nativeSessionId: exported.sessionId,
      storageKind: spec.storageKind,
      primaryLogicalPath: exported.suggestedPath,
      artifacts,
      resume: buildHarnessResumeCommand(provider, {
        nativeSessionId: exported.sessionId,
        targetPath: exported.suggestedPath,
        cwd,
      }),
      loss: [...exported.loss, ...warnings],
      warnings,
      stats,
    };
  }

  // 2. Codex CLI (.jsonl or .jsonl.zst)
  if (provider === "codex") {
    const filtered = filterBundleForInactive(bundle, includeInactive);
    const adjusted: SessionBundle =
      nativeSessionId !== filtered.pivot.nativeSessionId || (cwd && cwd !== filtered.pivot.cwd)
        ? {
            ...filtered,
            pivot: { ...filtered.pivot, nativeSessionId, ...(cwd ? { cwd } : {}) },
          }
        : filtered;
    const exported = exportCodexSession(adjusted);
    const dateDir = datePathSegments(session.createdAt);
    const tsSlug = session.createdAt.slice(0, 19).replace(/:/g, "-");
    const safeId = sanitizeSessionIdForFile(nativeSessionId);
    const useZstd = variant === "zstd";
    const primaryLogicalPath = `${dateDir}/rollout-${tsSlug}-${safeId}.${useZstd ? "jsonl.zst" : "jsonl"}`;
    const artifacts: HarnessArtifactFile[] = useZstd
      ? [
          {
            logicalPath: primaryLogicalPath,
            role: "rollout-log-zst",
            encoding: "binary",
            bytes: encodeZstdRawFrame(TEXT_ENCODER.encode(exported.jsonl)),
            contentType: "application/zstd",
          },
        ]
      : [
          {
            logicalPath: primaryLogicalPath,
            role: "rollout-log",
            encoding: "utf8",
            text: exported.jsonl,
            contentType: "application/x-ndjson",
          },
        ];
    return {
      provider,
      nativeSessionId,
      storageKind: useZstd ? "zstd-jsonl" : spec.storageKind,
      primaryLogicalPath,
      artifacts,
      resume: buildHarnessResumeCommand(provider, {
        nativeSessionId,
        targetPath: primaryLogicalPath,
        cwd,
      }),
      loss: [...exported.loss, ...warnings],
      warnings,
      stats,
    };
  }

  // 3. Pi Coding Agent
  if (provider === "pi") {
    const filtered = filterBundleForInactive(bundle, includeInactive);
    const adjusted: SessionBundle =
      nativeSessionId !== filtered.pivot.nativeSessionId || (cwd && cwd !== filtered.pivot.cwd)
        ? {
            ...filtered,
            pivot: { ...filtered.pivot, nativeSessionId, ...(cwd ? { cwd } : {}) },
          }
        : filtered;
    const exported = exportPiSession(adjusted);
    const primaryLogicalPath =
      exported.suggestedPath ?? `${session.createdAt.replace(/[:.]/g, "-")}_${sanitizeSessionIdForFile(nativeSessionId)}.jsonl`;
    return {
      provider,
      nativeSessionId,
      storageKind: spec.storageKind,
      primaryLogicalPath,
      artifacts: [
        {
          logicalPath: primaryLogicalPath,
          role: "session-log",
          encoding: "utf8",
          text: exported.jsonl,
          contentType: "application/x-ndjson",
        },
      ],
      resume: buildHarnessResumeCommand(provider, {
        nativeSessionId,
        targetPath: primaryLogicalPath,
        cwd,
      }),
      loss: exported.loss,
      warnings,
      stats,
    };
  }

  if (provider === "kimi") {
    warnings.push("Kimi may require --model <configured-alias> on the first prompt after import.");
  }
  if (provider === "antigravity-cli") {
    warnings.push("agy 1.6.5 cannot resume a JSONL transcript by ID without a native conversation. The command requires a separately registered conversation.");
  }
  if (provider === "opencode" && variant === "json") {
    const { artifacts, primaryLogicalPath } = exportOpenCodeJson(session);
    warnings.push("OpenCode 1.1 JSON store: global project, active history only, tools rendered as text");
    return {
      provider, nativeSessionId, storageKind: "multi-artifact", primaryLogicalPath, artifacts,
      resume: buildHarnessResumeCommand(provider, { nativeSessionId, targetPath: primaryLogicalPath, cwd }),
      stats, warnings, loss: [...warnings],
    };
  }

  // 4. SQLite harnesses (5 pure SQLite + 2 hybrid SQLite modes)
  const isSqliteMode =
    provider === "dimagent" ||
    provider === "opencode" ||
    provider === "devin" ||
    provider === "hermes" ||
    provider === "zcode" ||
    ((provider === "copilot" || provider === "kiro") && variant === "sqlite");

  if (isSqliteMode) {
    const { plan, loss } = buildSqlitePlanForHarness(provider, session);
    return {
      provider,
      nativeSessionId,
      storageKind: "sqlite",
      primaryLogicalPath: plan.logicalPath,
      artifacts: [
        {
          logicalPath: plan.logicalPath,
          role: "sqlite-db",
          encoding: "sqlite-plan",
          sqlitePlan: plan,
          contentType: "application/vnd.sqlite3",
        },
      ],
      resume: buildHarnessResumeCommand(provider, {
        nativeSessionId,
        targetPath: plan.logicalPath,
        cwd,
      }),
      loss,
      warnings,
      stats,
    };
  }

  // 5. Remaining File / JSON / JSONL / Zstd / Multi-Artifact Harnesses
  let built: { artifacts: HarnessArtifactFile[]; primaryLogicalPath: string; loss: string[] };
  switch (provider) {
    case "omp":
      built = exportOmp(session);
      break;
    case "kimi":
      built = exportKimi(session);
      break;
    case "deepseek":
      built = exportDshV4(session, variant !== "jsonl");
      break;
    case "ds-bot":
      built = exportDsBot(session, variant === "zstd");
      break;
    case "copilot":
      built = exportCopilotJsonOrJsonl(session, variant === "jsonl");
      break;
    case "kiro":
      built = exportKiroJsonOrJsonl(session, variant === "jsonl");
      break;
    case "minimax":
      built = exportMinimax(session);
      break;
    case "antigravity":
      built = exportAntigravityFamily("antigravity", session, false);
      break;
    case "antigravity-cli":
      built = exportAntigravityFamily("antigravity-cli", session, variant === "zstd");
      break;
    case "codexhost-antigravity":
      built = exportAntigravityFamily("codexhost-antigravity", session, variant === "zstd");
      break;
    default:
      throw new Error(`unhandled harness export provider: ${String(provider)}`);
  }

  return {
    provider,
    nativeSessionId,
    storageKind: variant === "zstd" ? "zstd-jsonl" : spec.storageKind,
    primaryLogicalPath: built.primaryLogicalPath,
    artifacts: built.artifacts,
    resume: buildHarnessResumeCommand(provider, {
      nativeSessionId,
      targetPath: built.primaryLogicalPath,
      cwd,
    }),
    loss: built.loss,
    warnings,
    stats,
  };
}

// ---------------------------------------------------------------------------
// Parsers: Native harness artifacts -> ASP SessionBundle (non-SQLite)
// ---------------------------------------------------------------------------

function parseOmpArtifacts(artifacts: readonly HarnessArtifactInput[], options: HarnessParseOptions): SessionBundle {
  const primary = artifacts[0]!;
  const text = textOfInput(primary);
  const recs = parseJsonlRecords(text, "omp");
  const header = recs.find(r => r.type === "session");
  const sid = options.sessionId ?? nonEmptyString(header?.id) ?? "omp-session";
  const cwd = nonEmptyString(header?.cwd);
  const explicitLeaf = nonEmptyString(header?.activeLeafId) ?? nonEmptyString(header?.leafId);

  const treeNodes: Array<{ id: string; parentId?: string }> = [];
  for (const r of recs) {
    if (r.type === "session") continue;
    const id = nonEmptyString(r.id);
    if (id) treeNodes.push({ id, parentId: nonEmptyString(r.parentId) });
  }
  const { hasTree, activeIds } = computeActiveTree(treeNodes, explicitLeaf);

  const messages: ParsedHarnessMessage[] = [];
  const unknowns: ParsedHarnessUnknown[] = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]!;
    if (r.type === "session") continue;
    const id = nonEmptyString(r.id) ?? `omp:${i}`;
    if (r.type !== "message") {
      unknowns.push({ nativeType: `omp:${String(r.type ?? "unknown")}`, value: r, nativeEventId: id, timestamp: r.timestamp as string | number | undefined });
      continue;
    }
    const m = asRecord(r.message);
    const details = asRecord(m.details);
    const isInactive = (hasTree && !activeIds.has(id)) || details.visibility === "inactive" || details.inactive === true;
    const role = normalizeRole(m.role);
    messages.push({
      nativeId: id,
      parentNativeId: nonEmptyString(r.parentId),
      role,
      blocks: parseNativeBlocks(m.content),
      timestamp: (r.timestamp ?? m.timestamp) as string | number | undefined,
      model: nonEmptyString(m.model),
      usage: m.usage,
      stopReason: nonEmptyString(m.stopReason),
      toolCallId: nonEmptyString(m.toolCallId),
      toolName: nonEmptyString(m.toolName),
      inactive: isInactive,
      inactiveReason: isInactive ? (nonEmptyString(details.inactiveReason) ?? "inactive") : undefined,
      details,
    });
  }

  return buildHarnessBundle({
    provider: "omp",
    nativeSessionId: sid,
    cwd,
    createdAt: header?.timestamp as string | number | undefined,
    messages,
    unknowns,
    sourceArtifacts: artifacts.map(a => ({ bytes: bytesOfInput(a), logicalPath: a.logicalPath, role: a.role ?? "omp-tree-log" })),
  });
}

function parseKimiArtifacts(artifacts: readonly HarnessArtifactInput[], options: HarnessParseOptions): SessionBundle {
  const stateArt = artifacts.find(a => a.role === "state" || a.logicalPath.endsWith("state.json"));
  const state = stateArt ? asRecord(JSON.parse(textOfInput(stateArt))) : {};
  const sid = options.sessionId ?? nonEmptyString(state.sessionId) ?? nonEmptyString(state.id) ?? "kimi-session";
  const cwd = nonEmptyString(state.cwd);
  const agents = asRecord(state.agents);

  const wireArts = artifacts
    .filter(a => a.role === "wire" || a.logicalPath.endsWith("wire.jsonl"))
    .sort((a, b) => a.logicalPath.localeCompare(b.logicalPath));

  const messages: ParsedHarnessMessage[] = [];
  const unknowns: ParsedHarnessUnknown[] = [];

  for (const art of wireArts) {
    const parts = art.logicalPath.split("/");
    const agentId = parts.at(-3) === "agents" ? parts.at(-2)! : "main";
    const isSidechain = agentId !== "main";
    const parentAgentId = nonEmptyString(asRecord(agents[agentId]).parentAgentId);
    const recs = parseJsonlRecords(textOfInput(art), `kimi ${art.logicalPath}`);
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i]!;
      const kind = String(r.type ?? "unknown").replace("_", ".");
      const id = nonEmptyString(r.id) ?? `${agentId}:${i}`;
      const inactive = r.visibility === "inactive";
      if (kind === "context.append.message" || kind === "user.message" || kind === "assistant.message" || kind === "system.message") {
        const msgObj = asRecord(r.message ?? r);
        messages.push({
          nativeId: id,
          role: normalizeRole(msgObj.role ?? kind.split(".")[0]),
          blocks: parseNativeBlocks(msgObj.content ?? msgObj.text),
          timestamp: (r.timestamp ?? r.time) as string | number | undefined,
          model: nonEmptyString(msgObj.model),
          usage: msgObj.usage,
          inactive,
          inactiveReason: inactive ? "inactive" : undefined,
          isSidechain,
          agentId: isSidechain ? agentId : undefined,
          details: parentAgentId ? { parentAgentId } : undefined,
        });
      } else if (kind === "tool.call") {
        messages.push({
          nativeId: id, role: "assistant",
          blocks: parseNativeBlocks([{ ...r, type: "tool_call", id: r.callId ?? r.call_id ?? r.toolCallId ?? id }]),
          timestamp: r.timestamp as string | number | undefined, inactive, isSidechain,
          agentId: isSidechain ? agentId : undefined,
        });
      } else if (kind === "tool.result") {
        const callId = nonEmptyString(r.callId) ?? nonEmptyString(r.call_id) ?? nonEmptyString(r.toolCallId) ?? `call:${i}`;
        messages.push({
          nativeId: id,
          role: "tool",
          blocks: [
            {
              type: "tool-result",
              toolCallId: callId,
              toolResultId: `result:${callId}`,
              content: r.output ?? r.result ?? null,
              isError: r.isError === true || r.is_error === true,
            },
          ],
          timestamp: r.timestamp as string | number | undefined,
          toolCallId: callId,
          toolName: nonEmptyString(r.toolName),
          inactive,
          inactiveReason: inactive ? "inactive" : undefined,
          isSidechain,
          agentId: isSidechain ? agentId : undefined,
        });
      } else {
        unknowns.push({
          nativeType: `kimi:${kind}`,
          value: r,
          nativeEventId: id,
          timestamp: r.timestamp as string | number | undefined,
          parentId: parentAgentId,
        });
      }
    }
  }

  return buildHarnessBundle({
    provider: "kimi",
    nativeSessionId: sid,
    cwd,
    createdAt: state.createdAt as string | number | undefined,
    messages,
    unknowns,
    sourceArtifacts: artifacts.map(a => ({ bytes: bytesOfInput(a), logicalPath: a.logicalPath, role: a.role ?? "wire" })),
  });
}

function parseDeepseekOrDsBotArtifacts(
  provider: "deepseek" | "ds-bot",
  artifacts: readonly HarnessArtifactInput[],
  options: HarnessParseOptions,
): SessionBundle {
  const primary = artifacts[0]!;
  const text = textOfInput(primary);
  const recs = parseJsonlRecords(text, provider);
  const header = recs.find(r => r.type === "session");
  const sid =
    options.sessionId ??
    nonEmptyString(header?.id) ??
    nonEmptyString(header?.sessionId) ??
    nonEmptyString(recs[0]?.sessionId) ??
    `${provider}-session`;
  const cwd = nonEmptyString(header?.cwd);

  const messages: ParsedHarnessMessage[] = [];
  const unknowns: ParsedHarnessUnknown[] = [];

  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]!;
    const kind = String(r.type ?? "unknown");
    const data = asRecord(r.data ?? r.body ?? r.payload ?? r);
    const id = nonEmptyString(r.id) ?? (typeof r.seq === "number" ? `seq:${r.seq}` : `${provider}:${i}`);
    const inactive = (r.visibility ?? data.visibility) === "inactive";
    if (kind === "session" || kind === "turn/start" || kind === "turn/end" || kind === "assistant/chunk") {
      unknowns.push({ nativeType: `${provider}:${kind}`, value: r, nativeEventId: id, timestamp: (r.timestamp ?? r.time) as string | number | undefined });
      continue;
    }
    if (kind === "user/message" || kind === "assistant/message" || kind === "bot/message" || kind === "message") {
      const msgObj = asRecord(data.message ?? r.message ?? data);
      const role = normalizeRole(msgObj.role ?? (kind.startsWith("user") ? "user" : "assistant"));
      messages.push({
        nativeId: nonEmptyString(msgObj.id) ?? id,
        role,
        blocks: parseNativeBlocks(msgObj.content ?? msgObj.text),
        timestamp: (r.timestamp ?? r.time) as string | number | undefined,
        model: nonEmptyString(msgObj.model) ?? nonEmptyString(asRecord(msgObj.source).model),
        usage: msgObj.usage,
        inactive,
        inactiveReason: inactive ? (nonEmptyString(r.inactiveReason) ?? "inactive") : undefined,
      });
    } else if (kind === "tool/call") {
      const callId = String(data.callId ?? data.call_id ?? data.id ?? id);
      // Some DSH logs also carry the call in the preceding assistant content.
      if (!messages.at(-1)?.blocks.some(b => b.type === "tool-call" && b.toolCallId === callId)) {
        messages.push({
          nativeId: id, role: "assistant",
          blocks: parseNativeBlocks([{ ...data, type: "tool_call", id: callId }]),
          timestamp: (r.timestamp ?? r.time) as string | number | undefined, inactive,
        });
      }
    } else if (kind === "tool/result") {
      const msgObj = asRecord(data.message);
      const blocks = parseNativeBlocks(msgObj.content);
      const callId =
        nonEmptyString(data.callId) ?? nonEmptyString(data.call_id) ??
        nonEmptyString(asRecord(msgObj.source).callId) ?? nonEmptyString(asRecord(msgObj.source).call_id) ??
        (blocks.find(b => b.type === "tool-result") as { toolCallId?: string } | undefined)?.toolCallId ??
        `call:${i}`;
      messages.push({
        nativeId: nonEmptyString(msgObj.id) ?? id,
        role: "tool",
        blocks:
          blocks.length > 0
            ? blocks
            : [
                {
                  type: "tool-result",
                  toolCallId: callId,
                  toolResultId: `result:${callId}`,
                  content: data.output ?? data.result ?? null,
                  isError: data.isError === true || data.is_error === true,
                },
              ],
        timestamp: (r.timestamp ?? r.time) as string | number | undefined,
        toolCallId: callId,
        toolName: nonEmptyString(data.toolName),
        inactive,
        inactiveReason: inactive ? "inactive" : undefined,
      });
    } else {
      unknowns.push({ nativeType: `${provider}:${kind}`, value: r, nativeEventId: id, timestamp: (r.timestamp ?? r.time) as string | number | undefined });
    }
  }

  return buildHarnessBundle({
    provider,
    nativeSessionId: sid,
    cwd,
    createdAt: header?.createdAt as string | number | undefined,
    messages,
    unknowns,
    sourceArtifacts: artifacts.map(a => ({ bytes: bytesOfInput(a), logicalPath: a.logicalPath, role: a.role ?? `${provider}-log` })),
  });
}

function parseCopilotArtifacts(artifacts: readonly HarnessArtifactInput[], options: HarnessParseOptions): SessionBundle {
  const primary = artifacts[0]!;
  const text = textOfInput(primary);
  const trimmed = text.trim();

  // JSONL format vs single JSON document
  if (primary.logicalPath.toLowerCase().endsWith(".jsonl") || (!trimmed.startsWith("{") ? false : trimmed.includes("\n{"))) {
    try {
      const parsedSingle = JSON.parse(trimmed) as unknown;
      if (parsedSingle && typeof parsedSingle === "object" && !Array.isArray(parsedSingle)) {
        return parseCopilotJsonDoc(asRecord(parsedSingle), artifacts, options);
      }
    } catch {
      // fall through to JSONL parsing
    }
    const recs = parseJsonlRecords(text, "copilot");
    const firstV = asRecord(recs[0]?.v);
    const sid = options.sessionId ?? nonEmptyString(firstV.sessionId) ?? nonEmptyString(recs[0]?.sessionId) ?? "copilot-session";
    const cwd = nonEmptyString(asRecord(firstV.workspace).uri) ?? nonEmptyString(recs[0]?.cwd);
    const messages: ParsedHarnessMessage[] = [];
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i]!;
      const msg = asRecord(r.message);
      if (msg.role !== undefined || msg.content !== undefined) {
        messages.push({
          nativeId: nonEmptyString(msg.id) ?? nonEmptyString(r.requestId) ?? `cp:${i}`,
          role: normalizeRole(msg.role),
          blocks: parseNativeBlocks(msg.content),
          timestamp: (msg.timestamp ?? r.timestamp) as string | number | undefined,
          model: nonEmptyString(msg.model),
          usage: msg.usage,
          toolCallId: nonEmptyString(msg.toolCallId),
          toolName: nonEmptyString(msg.toolName),
          inactive: msg.visibility === "inactive",
          inactiveReason: msg.visibility === "inactive" ? "inactive" : undefined,
        });
      }
    }
    return buildHarnessBundle({
      provider: "copilot",
      nativeSessionId: sid,
      cwd,
      createdAt: (firstV.creationDate ?? recs[0]?.timestamp) as string | number | undefined,
      messages,
      sourceArtifacts: artifacts.map(a => ({ bytes: bytesOfInput(a), logicalPath: a.logicalPath, role: a.role ?? "copilot-chat-session" })),
    });
  }

  return parseCopilotJsonDoc(asRecord(JSON.parse(trimmed)), artifacts, options);
}

function parseCopilotJsonDoc(
  doc: JsonRecord,
  artifacts: readonly HarnessArtifactInput[],
  options: HarnessParseOptions,
): SessionBundle {
  const sid = options.sessionId ?? nonEmptyString(doc.sessionId) ?? nonEmptyString(doc.id) ?? "copilot-session";
  const cwd = nonEmptyString(doc.cwd) ?? nonEmptyString(asRecord(doc.workspace).uri);
  const messages: ParsedHarnessMessage[] = [];

  if (Array.isArray(doc.messages) && doc.messages.length > 0) {
    doc.messages.forEach((raw, idx) => {
      const m = asRecord(raw);
      messages.push({
        nativeId: nonEmptyString(m.id) ?? `cpm:${idx}`,
        role: normalizeRole(m.role),
        blocks: parseNativeBlocks(m.content),
        timestamp: m.timestamp as string | number | undefined,
        model: nonEmptyString(m.model),
        usage: m.usage,
        toolCallId: nonEmptyString(m.toolCallId),
        toolName: nonEmptyString(m.toolName),
        inactive: m.visibility === "inactive",
        inactiveReason: m.visibility === "inactive" ? "inactive" : undefined,
      });
    });
  } else if (Array.isArray(doc.requests)) {
    doc.requests.forEach((raw, idx) => {
      const req = asRecord(raw);
      const reqId = nonEmptyString(req.requestId) ?? `req-${idx}`;
      const ts = req.timestamp as string | number | undefined;
      const userText = nonEmptyString(asRecord(req.message).text) ?? nonEmptyString(req.message) ?? "";
      if (userText) {
        messages.push({ nativeId: `${reqId}:user`, role: "user", blocks: [{ type: "text", text: userText }], timestamp: ts });
      }
      if (Array.isArray(req.response)) {
        const respText = req.response
          .map(c => (typeof c === "string" ? c : nonEmptyString(asRecord(c).value) ?? ""))
          .join("");
        if (respText) {
          messages.push({ nativeId: `${reqId}:assistant`, role: "assistant", blocks: [{ type: "text", text: respText }], timestamp: ts });
        }
      }
    });
  }

  return buildHarnessBundle({
    provider: "copilot",
    nativeSessionId: sid,
    cwd,
    createdAt: (doc.creationDate ?? doc.createdAt) as string | number | undefined,
    messages,
    sourceArtifacts: artifacts.map(a => ({ bytes: bytesOfInput(a), logicalPath: a.logicalPath, role: a.role ?? "copilot-chat-session" })),
  });
}

function parseKiroArtifacts(artifacts: readonly HarnessArtifactInput[], options: HarnessParseOptions): SessionBundle {
  const primary = artifacts[0]!;
  const text = textOfInput(primary).trim();
  const isJsonl = primary.logicalPath.toLowerCase().endsWith(".jsonl");

  if (!isJsonl) {
    try {
      const doc = asRecord(JSON.parse(text));
      const sid = options.sessionId ?? nonEmptyString(doc.conversation_id) ?? nonEmptyString(doc.sessionId) ?? "kiro-session";
      const cwd = nonEmptyString(doc.cwd) ?? nonEmptyString(doc.workspace);
      const rawItems = Array.isArray(doc.messages) ? doc.messages : Array.isArray(doc.history) ? doc.history : [];
      const messages: ParsedHarnessMessage[] = rawItems.map((raw, idx) => {
        const m = asRecord(raw);
        return {
          nativeId: nonEmptyString(m.id) ?? `km:${idx}`,
          role: normalizeRole(m.role),
          blocks: parseNativeBlocks(m.content),
          timestamp: m.timestamp as string | number | undefined,
          model: nonEmptyString(m.model),
          usage: m.usage,
          toolCallId: nonEmptyString(m.toolCallId),
          toolName: nonEmptyString(m.toolName),
          inactive: m.visibility === "inactive",
          inactiveReason: m.visibility === "inactive" ? "inactive" : undefined,
        };
      });
      return buildHarnessBundle({
        provider: "kiro",
        nativeSessionId: sid,
        cwd,
        createdAt: doc.createdAt as string | number | undefined,
        messages,
        sourceArtifacts: artifacts.map(a => ({ bytes: bytesOfInput(a), logicalPath: a.logicalPath, role: a.role ?? "kiro-session" })),
      });
    } catch {
      // fall through to JSONL
    }
  }

  const recs = parseJsonlRecords(text, "kiro");
  const header = recs.find(r => r.type === "session");
  const sid = options.sessionId ?? nonEmptyString(header?.conversation_id) ?? nonEmptyString(recs[0]?.conversation_id) ?? "kiro-session";
  const cwd = nonEmptyString(header?.cwd);
  const messages: ParsedHarnessMessage[] = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]!;
    if (r.type === "session") continue;
    messages.push({
      nativeId: nonEmptyString(r.id) ?? `km:${i}`,
      role: normalizeRole(r.role),
      blocks: parseNativeBlocks(r.content),
      timestamp: r.timestamp as string | number | undefined,
      model: nonEmptyString(r.model),
      usage: r.usage,
      toolCallId: nonEmptyString(r.toolCallId),
      toolName: nonEmptyString(r.toolName),
      inactive: r.visibility === "inactive",
      inactiveReason: r.visibility === "inactive" ? "inactive" : undefined,
    });
  }
  return buildHarnessBundle({
    provider: "kiro",
    nativeSessionId: sid,
    cwd,
    createdAt: header?.timestamp as string | number | undefined,
    messages,
    sourceArtifacts: artifacts.map(a => ({ bytes: bytesOfInput(a), logicalPath: a.logicalPath, role: a.role ?? "kiro-session" })),
  });
}

function parseMinimaxArtifacts(artifacts: readonly HarnessArtifactInput[], options: HarnessParseOptions): SessionBundle {
  const metaArt = artifacts.find(a => a.role === "metadata" || a.logicalPath.endsWith("metadata.json"));
  const meta = metaArt ? asRecord(JSON.parse(textOfInput(metaArt))) : {};
  let sid = options.sessionId ?? nonEmptyString(meta.sessionId) ?? "minimax-session";
  let cwd = nonEmptyString(meta.cwd);
  const messages: ParsedHarnessMessage[] = [];

  // Active messages from session.jsonl
  for (const art of artifacts) {
    if (art.role === "metadata" || art.logicalPath.endsWith("metadata.json")) continue;
    const isSnap = art.role === "compressed-snapshot" || art.logicalPath.includes("snapshots/");
    const decodedText = textOfInput(art).trim();
    if (!decodedText) continue;

    if (isSnap || decodedText.startsWith("{") && !decodedText.includes("\n{")) {
      try {
        const parsed = asRecord(JSON.parse(decodedText));
        const doc = parsed.snapshot ? asRecord(parsed.snapshot) : parsed;
        if (Array.isArray(doc.messages)) {
          sid = options.sessionId ?? nonEmptyString(doc.sessionId) ?? sid;
          cwd = cwd ?? nonEmptyString(doc.cwd);
          for (let i = 0; i < doc.messages.length; i++) {
            const m = asRecord(doc.messages[i]);
            messages.push({
              nativeId: nonEmptyString(m.id) ?? `mmsnap:${i}`,
              role: normalizeRole(m.role),
              blocks: parseNativeBlocks(m.content),
              timestamp: m.timestamp as string | number | undefined,
              model: nonEmptyString(m.model),
              toolCallId: nonEmptyString(m.toolCallId),
              toolName: nonEmptyString(m.toolName),
              inactive: isSnap || m.visibility === "inactive",
              inactiveReason: isSnap ? "compacted" : m.visibility === "inactive" ? "inactive" : undefined,
            });
          }
          continue;
        }
      } catch {
        // fall through to JSONL
      }
    }

    const recs = parseJsonlRecords(decodedText, `minimax ${art.logicalPath}`);
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i]!;
      sid = options.sessionId ?? nonEmptyString(r.sessionId) ?? sid;
      cwd = cwd ?? nonEmptyString(r.cwd);
      messages.push({
        nativeId: nonEmptyString(r.id) ?? `mm:${i}`,
        role: normalizeRole(r.role),
        blocks: parseNativeBlocks(r.content),
        timestamp: r.timestamp as string | number | undefined,
        model: nonEmptyString(r.model),
        usage: r.usage,
        toolCallId: nonEmptyString(r.toolCallId),
        toolName: nonEmptyString(r.toolName),
        inactive: isSnap || r.visibility === "inactive",
        inactiveReason: isSnap ? "compacted" : r.visibility === "inactive" ? "inactive" : undefined,
      });
    }
  }

  messages.sort((a, b) => toEpochMs(a.timestamp) - toEpochMs(b.timestamp));

  return buildHarnessBundle({
    provider: "minimax",
    nativeSessionId: sid,
    cwd,
    createdAt: meta.createdAt as string | number | undefined,
    messages,
    sourceArtifacts: artifacts.map(a => ({ bytes: bytesOfInput(a), logicalPath: a.logicalPath, role: a.role ?? "session-log" })),
  });
}

function parseAntigravityFamilyArtifacts(
  provider: "antigravity" | "antigravity-cli" | "codexhost-antigravity",
  artifacts: readonly HarnessArtifactInput[],
  options: HarnessParseOptions,
): SessionBundle {
  const primary = artifacts[0]!;
  const text = textOfInput(primary);
  const recs = parseJsonlRecords(text, provider);
  let sid =
    options.sessionId ??
    recs.map(r => nonEmptyString(r.conversationId) ?? nonEmptyString(r.sessionId)).find(Boolean) ??
    `${provider}-session`;
  if (sid === `${provider}-session`) {
    const match = primary.logicalPath.match(/brain\/([^/]+)\/\.system_generated/);
    if (match?.[1]) sid = match[1];
  }
  const cwd = recs.map(r => nonEmptyString(r.cwd) ?? nonEmptyString(r.workspace)).find(Boolean);
  const messages: ParsedHarnessMessage[] = [];

  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]!;
    if (r.type === "session" && r.content === undefined && r.text === undefined) continue;
    const inactive = r.visibility === "inactive";
    const blocks = parseNativeBlocks(r.content ?? r.text);
    if (Array.isArray(r.toolCalls)) blocks.push(...parseNativeBlocks(r.toolCalls));
    if (r.type === "tool_result" && !blocks.some(b => b.type === "tool-result")) {
      blocks.push(...parseNativeBlocks([r]));
    }
    const signature = nonEmptyString(r.thoughtSignature) ?? nonEmptyString(asRecord(r.thinking).signature);
    if (signature && !blocks.some(b => b.type === "thinking" && b.signature === signature)) {
      blocks.push({ type: "thinking", text: String(asRecord(r.thinking).text ?? ""), signature });
    }
    if (r.encrypted_content !== undefined) {
      blocks.push({ type: "unknown", nativeType: "codex.encrypted_reasoning",
        value: { encrypted_content: r.encrypted_content } });
    }
    messages.push({
      nativeId: nonEmptyString(r.stepId) ?? nonEmptyString(r.id) ?? `ag:${i}`,
      role: normalizeRole(r.role),
      blocks,
      timestamp: r.timestamp as string | number | undefined,
      model: nonEmptyString(r.model),
      usage: r.usage,
      toolCallId: nonEmptyString(r.toolCallId),
      toolName: nonEmptyString(r.toolName),
      inactive,
      inactiveReason: inactive ? "inactive" : undefined,
    });
  }

  return buildHarnessBundle({
    provider,
    nativeSessionId: sid,
    cwd,
    createdAt: recs[0]?.timestamp as string | number | undefined,
    messages,
    sourceArtifacts: artifacts.map(a => ({ bytes: bytesOfInput(a), logicalPath: a.logicalPath, role: a.role ?? `${provider}-log` })),
  });
}

/**
 * Parse native harness artifact(s) (text, bytes, Zstd, JSON, JSONL, or multi-artifact set)
 * back into a validated ASP `SessionBundle`.
 *
 * For SQLite databases on disk, use `parseSqliteFileToBundle` (in `sqlite-node.ts`)
 * or `parseHarnessPathToBundle` (in `materialize.ts`).
 */
export function parseHarnessArtifactToBundle(
  providerInput: string,
  input: string | Uint8Array | HarnessArtifactInput | readonly HarnessArtifactInput[],
  options: HarnessParseOptions = {},
): SessionBundle {
  const provider = resolveBuiltinHarness(providerInput);
  if (!provider) {
    throw new Error(`unsupported harness provider: ${providerInput}`);
  }
  const defaultPath = options.logicalPath ?? `${provider}.native`;
  const artifacts = normalizeArtifactsInput(input, defaultPath);
  if (artifacts.length === 0) {
    throw new Error(`no artifacts supplied for ${provider}`);
  }

  switch (provider) {
    case "claude":
      return importClaudeSession(textOfInput(artifacts[0]!), { sourcePath: artifacts[0]!.logicalPath }).bundle;
    case "codex":
      return importCodexSession(textOfInput(artifacts[0]!), { sourcePath: artifacts[0]!.logicalPath }).bundle;
    case "pi":
      return importPiSession(textOfInput(artifacts[0]!), { sourcePath: artifacts[0]!.logicalPath }).bundle;
    case "omp":
      return parseOmpArtifacts(artifacts, options);
    case "kimi":
      return parseKimiArtifacts(artifacts, options);
    case "deepseek":
      return parseDeepseekOrDsBotArtifacts("deepseek", artifacts, options);
    case "ds-bot":
      return parseDeepseekOrDsBotArtifacts("ds-bot", artifacts, options);
    case "copilot":
      return parseCopilotArtifacts(artifacts, options);
    case "kiro":
      return parseKiroArtifacts(artifacts, options);
    case "minimax":
      return parseMinimaxArtifacts(artifacts, options);
    case "antigravity":
      return parseAntigravityFamilyArtifacts("antigravity", artifacts, options);
    case "antigravity-cli":
      return parseAntigravityFamilyArtifacts("antigravity-cli", artifacts, options);
    case "codexhost-antigravity":
      return parseAntigravityFamilyArtifacts("codexhost-antigravity", artifacts, options);
    case "dimagent":
    case "opencode":
    case "devin":
    case "hermes":
    case "zcode":
      throw new Error(
        `harness "${provider}" uses SQLite storage; use parseSqliteFileToBundle or parseHarnessPathToBundle to parse SQLite files`,
      );
  }
}
