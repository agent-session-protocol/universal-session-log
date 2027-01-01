/**
 * Clean-room MIT implementation of Hugging Face STS-Format (`.sts.jsonl`
 * streaming format + single-line JSON dataset variant) bidirectional interop
 * with USF v1 (and ASP via USF).
 *
 * Structure:
 * - Streaming `.sts.jsonl`:
 *     Line 1: `{ type: "session", session_id, harness, title?, subtraces?: [...], ... }`
 *     Lines 2..N: `{ type: "message", role: "system"|"user"|"assistant"|"tool", ... }`
 * - Single-line JSON dataset variant:
 *     `{ type: "session", session_id, harness, messages: [...], subtraces?: [...] }`
 *
 * Strictly zero `node:*` imports — fully isomorphic across Node.js and browsers.
 */

import { compareUtf16CodeUnits } from "./jcs.js";
import {
  encodeUsfToolArguments,
  finalizeTurns,
  normalizeUsage,
  publishUsfEnvelope,
  USF_VERSION,
  type ConversionReport,
  type UsfAssistantItem,
  type UsfAssistantPart,
  type UsfEnvelope,
  type UsfItem,
  type UsfProfile,
  type UsfRun,
  type UsfToolCallPart,
  type UsfToolResultPayload,
  type UsfTurn,
  type UsfUsage,
} from "./usf.js";

export const STS_SCHEMA_VERSION = "sts/v1" as const;

export interface StsToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string | Record<string, unknown>;
    /** Preserves injective fidelity when original tool args were partial/malformed JSON. */
    readonly raw?: true;
  };
}

export interface StsMessageLine {
  readonly type: "message";
  readonly id?: string;
  readonly turn_id?: string;
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | readonly unknown[] | null;
  readonly reasoning?: string;
  readonly model?: string;
  readonly stop_reason?: string;
  readonly tool_calls?: readonly StsToolCall[];
  readonly tool_call_id?: string;
  readonly tool_name?: string;
  readonly is_error?: boolean;
  readonly usage?: UsfUsage;
  readonly timestamp?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface StsSessionHeader {
  readonly type: "session";
  readonly schema_version: string;
  readonly session_id: string;
  readonly harness: { readonly name: string; readonly version?: string };
  readonly title?: string;
  readonly model?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly parent_tool_call_id?: string;
  readonly run_kind?: UsfRun["kind"];
  readonly status?: UsfRun["status"];
  readonly subtraces?: readonly StsDocument[];
  readonly metadata?: Record<string, unknown>;
}

export interface StsDocument {
  readonly session: StsSessionHeader;
  readonly messages: readonly StsMessageLine[];
}

export interface StsVerificationResult {
  readonly ok: boolean;
  readonly messageCount: number;
  readonly subtraceCount: number;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

type JsonRecord = Record<string, unknown>;
function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function normalizeHarness(raw: unknown): { readonly name: string; readonly version?: string } {
  if (typeof raw === "string" && raw.length > 0) return { name: raw };
  const rec = asRecord(raw);
  const name = nonEmptyString(rec.name) ?? "sts";
  const version = nonEmptyString(rec.version);
  return { name, ...(version ? { version } : {}) };
}

function turnsToStsDocument(input: {
  readonly sessionId: string;
  readonly harness: { readonly name: string; readonly version?: string };
  readonly title?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly parentToolCallId?: string;
  readonly runKind?: UsfRun["kind"];
  readonly status?: UsfRun["status"];
  readonly turns: readonly UsfTurn[];
  readonly droppedFields: Set<string>;
  readonly strippedOpaque: Set<string>;
  readonly warnings: string[];
}): StsDocument {
  const messages: StsMessageLine[] = [];
  const subtraces: StsDocument[] = [];
  let primaryModel: string | undefined;

  const pushRun = (run: UsfRun, parentCallId?: string, asItem = false): void => {
    const sub = turnsToStsDocument({
      sessionId: run.id,
      harness: { name: run.agent ?? run.name ?? input.harness.name },
      title: run.name,
      createdAt: run.started_at,
      updatedAt: run.completed_at,
      parentToolCallId: parentCallId ?? run.parent_tool_call_id,
      runKind: run.kind,
      status: run.status,
      turns: run.turns,
      droppedFields: input.droppedFields,
      strippedOpaque: input.strippedOpaque,
      warnings: input.warnings,
    });
    // Standalone USF `run` items are tagged so importers keep them as run items rather than
    // folding them into the tool call named by `parent_tool_call_id`.
    subtraces.push(asItem ? { ...sub, session: { ...sub.session, metadata: { ...(sub.session.metadata ?? {}), usf_item_type: "run" } } } : sub);
  };

  for (const turn of input.turns) {
    if (turn.cwd !== undefined) input.droppedFields.add("turn.cwd");
    if (turn.state === "inactive" || turn.state === "hidden") {
      input.droppedFields.add(`turn.state:${turn.state}`);
      input.warnings.push(`STS export omitted ${turn.state} branch turn ${turn.id}`);
      continue;
    }

    for (const item of turn.items) {
      if (item.type === "system") {
        messages.push({
          type: "message",
          turn_id: turn.id,
          role: "system",
          content: item.text,
          ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
          metadata: { category: item.category, ...(item.data ? { data: deepClone(item.data) } : {}) },
        });
        continue;
      }

      if (item.type === "summary") {
        messages.push({
          type: "message",
          turn_id: turn.id,
          role: "system",
          content: item.text,
          ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
          metadata: { usf_item_type: "summary", ...(item.scope ? { scope: item.scope } : {}) },
        });
        continue;
      }

      if (item.type === "user") {
        messages.push({
          type: "message",
          ...(item.id ? { id: item.id } : {}),
          turn_id: turn.id,
          role: "user",
          content: typeof item.content === "string" ? item.content : deepClone(item.content),
          ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
        });
        continue;
      }

      if (item.type === "run") {
        pushRun(item.run, undefined, true);
        continue;
      }

      if (item.type === "tool_result") {
        messages.push({
          type: "message",
          turn_id: turn.id,
          role: "tool",
          tool_call_id: item.tool_call_id,
          ...(item.tool_name ? { tool_name: item.tool_name } : {}),
          content:
            typeof item.content === "string" || Array.isArray(item.content) || item.content === null
              ? deepClone(item.content as string | readonly unknown[] | null)
              : JSON.stringify(item.content),
          ...(item.is_error ? { is_error: true } : {}),
          ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
        });
        continue;
      }

      if (item.type === "assistant") {
        if (item.model && !primaryModel) primaryModel = item.model;
        const textSegments: string[] = [];
        const reasoningSegments: string[] = [];
        const toolCalls: StsToolCall[] = [];
        const inlineResults: StsMessageLine[] = [];

        for (const part of item.parts) {
          if (part.type === "text") {
            textSegments.push(part.text);
          } else if (part.type === "reasoning") {
            if (part.text) reasoningSegments.push(part.text);
            if (part.signature !== undefined) input.strippedOpaque.add("thinking.signature");
            if (part.encrypted_content !== undefined) input.strippedOpaque.add("codex.encrypted_reasoning");
          } else if (part.type === "tool_call") {
            const argsValue: string | Record<string, unknown> =
              part.raw === true
                ? typeof part.arguments === "string"
                  ? part.arguments
                  : JSON.stringify(part.arguments)
                : part.arguments !== null && typeof part.arguments === "object" && !Array.isArray(part.arguments)
                  ? deepClone(part.arguments as Record<string, unknown>)
                  : typeof part.arguments === "string"
                    ? part.arguments
                    : JSON.stringify(part.arguments ?? {});

            toolCalls.push({
              id: part.id,
              type: "function",
              function: {
                name: part.name,
                arguments: argsValue,
                ...(part.raw ? { raw: true } : {}),
              },
            });

            if (part.runs && part.runs.length > 0) {
              for (const sub of part.runs) pushRun(sub, part.id);
            }

            if (part.result) {
              inlineResults.push({
                type: "message",
                turn_id: turn.id,
                role: "tool",
                tool_call_id: part.id,
                tool_name: part.name,
                content:
                  typeof part.result.content === "string" ||
                  Array.isArray(part.result.content) ||
                  part.result.content === null
                    ? deepClone(part.result.content as string | readonly unknown[] | null)
                    : JSON.stringify(part.result.content),
                ...(part.result.is_error ? { is_error: true } : {}),
                ...(part.result.timestamp ?? item.timestamp ?? turn.timestamp
                  ? { timestamp: part.result.timestamp ?? item.timestamp ?? turn.timestamp }
                  : {}),
              });
            }
          }
        }

        const usage = normalizeUsage(item.usage, input.warnings);
        messages.push({
          type: "message",
          ...(item.id ? { id: item.id } : {}),
          turn_id: turn.id,
          role: "assistant",
          content: textSegments.length > 0 ? textSegments.join("\n") : null,
          ...(reasoningSegments.length > 0 ? { reasoning: reasoningSegments.join("\n") } : {}),
          ...(item.model ? { model: item.model } : {}),
          ...(item.stop_reason ? { stop_reason: item.stop_reason } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          ...(usage ? { usage } : {}),
          ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
        });
        messages.push(...inlineResults);
      }
    }
  }

  return {
    session: {
      type: "session",
      schema_version: STS_SCHEMA_VERSION,
      session_id: input.sessionId,
      harness: input.harness,
      ...(input.title ? { title: input.title } : {}),
      ...(primaryModel ? { model: primaryModel } : {}),
      ...(input.createdAt ? { created_at: input.createdAt } : {}),
      ...(input.updatedAt ? { updated_at: input.updatedAt } : {}),
      ...(input.parentToolCallId ? { parent_tool_call_id: input.parentToolCallId } : {}),
      ...(input.runKind ? { run_kind: input.runKind } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(subtraces.length > 0 ? { subtraces } : {}),
    },
    messages,
  };
}

/** Convert a USF v1 envelope into a Hugging Face STS document with explicit `ConversionReport`. */
export function usfToSts(envelope: UsfEnvelope): { readonly document: StsDocument; readonly report: ConversionReport } {
  const droppedFields = new Set<string>();
  const strippedOpaque = new Set<string>();
  const warnings: string[] = [];

  if (envelope.origin !== undefined) droppedFields.add("origin");
  if (envelope.workspace?.cwd !== undefined) droppedFields.add("workspace.cwd");
  if (envelope.x_asp_opaque !== undefined) {
    strippedOpaque.add("x_asp_opaque");
    if (envelope.x_asp_opaque.thinkingSignatures?.length) strippedOpaque.add("thinking.signature");
    if (envelope.x_asp_opaque.encryptedReasonings?.length) strippedOpaque.add("codex.encrypted_reasoning");
  }

  const document = turnsToStsDocument({
    sessionId: envelope.session.id,
    harness: envelope.session.harness,
    title: envelope.session.title,
    createdAt: envelope.session.created_at,
    updatedAt: envelope.session.updated_at,
    turns: envelope.session.turns,
    droppedFields,
    strippedOpaque,
    warnings,
  });

  const dropped = [...droppedFields].sort(compareUtf16CodeUnits);
  const stripped = [...strippedOpaque].sort(compareUtf16CodeUnits);
  return {
    document,
    report: {
      from: "usf",
      to: "sts",
      lossless: dropped.length === 0 && stripped.length === 0,
      droppedFields: dropped,
      strippedOpaquePayloads: stripped,
      warnings,
    },
  };
}

/** Convert a Hugging Face STS document into a USF v1 envelope (`local` or `published`). */
export function stsToUsf(
  doc: StsDocument,
  options: { readonly profile?: UsfProfile } = {},
): { readonly envelope: UsfEnvelope; readonly report: ConversionReport } {
  const profile: UsfProfile = options.profile ?? "local";
  if (profile === "published") {
    // Route through the single published sanitizer (home-path redaction, opaque scrub, pt1_ IDs).
    const local = stsToUsf(doc, { profile: "local" });
    const { origin: _origin, ...withoutOrigin } = local.envelope;
    const pub = publishUsfEnvelope(withoutOrigin);
    return {
      envelope: pub.envelope,
      report: { ...pub.report, from: "sts", to: "usf(published)", warnings: [...local.report.warnings, ...pub.report.warnings] },
    };
  }
  const warnings: string[] = [];

  const convertDocTurns = (current: StsDocument): readonly UsfTurn[] => {
    const messages = Array.isArray(current.messages) ? current.messages : [];
    // Index tool results by tool_call_id so they can be paired inline onto assistant tool_calls.
    // Only the FIRST result per call id is inlined; duplicates stay standalone tool_result items.
    const toolResultByCallId = new Map<string, UsfToolResultPayload>();
    const inlinedMessageIndex = new Map<string, number>();
    const declaredCallIds = new Set<string>();
    // Pre-compute each message's turn key (same grouping rule as the loop below) so results
    // are only inlined onto tool calls of the SAME turn; cross-turn results stay standalone.
    const turnKeyOf: string[] = [];
    let currentKey: string | undefined;
    messages.forEach((msg, idx) => {
      const tid = nonEmptyString(msg.turn_id);
      if (tid) currentKey = tid;
      else if (msg.role === "user" || currentKey === undefined) currentKey = `msg:${idx}`;
      turnKeyOf.push(currentKey);
    });
    const callTurnKey = new Map<string, string>();
    messages.forEach((msg, idx) => {
      for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
        declaredCallIds.add(tc.id);
        if (!callTurnKey.has(tc.id)) callTurnKey.set(tc.id, turnKeyOf[idx]!);
      }
    });
    messages.forEach((msg, idx) => {
      const cid = nonEmptyString(msg.tool_call_id);
      if (msg.role === "tool" && cid && declaredCallIds.has(cid) && !toolResultByCallId.has(cid) && callTurnKey.get(cid) === turnKeyOf[idx]) {
        toolResultByCallId.set(cid, {
          content: deepClone(msg.content),
          ...(msg.is_error ? { is_error: true } : {}),
          ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
        });
        inlinedMessageIndex.set(cid, idx);
      }
    });

    // Index subtraces by parent_tool_call_id
    const subByCallId = new Map<string, StsDocument[]>();
    const unlinkedSubs: StsDocument[] = [];
    for (const sub of current.session.subtraces ?? []) {
      const parentCall = nonEmptyString(sub.session.parent_tool_call_id);
      if (parentCall && declaredCallIds.has(parentCall) && asRecord(sub.session.metadata).usf_item_type !== "run") {
        const list = subByCallId.get(parentCall) ?? [];
        list.push(sub);
        subByCallId.set(parentCall, list);
      } else {
        unlinkedSubs.push(sub);
      }
    }

    const toUsfRun = (sub: StsDocument): UsfRun => ({
      id: sub.session.session_id,
      kind: sub.session.run_kind ?? "subagent",
      ...(sub.session.title ? { name: sub.session.title } : {}),
      agent: sub.session.harness.name,
      ...(sub.session.model ? { model: sub.session.model } : {}),
      status: sub.session.status ?? "completed",
      ...(sub.session.created_at ? { started_at: sub.session.created_at } : {}),
      ...(sub.session.updated_at ? { completed_at: sub.session.updated_at } : {}),
      ...(sub.session.parent_tool_call_id ? { parent_tool_call_id: sub.session.parent_tool_call_id } : {}),
      turns: convertDocTurns(sub),
    });

    const rawTurns: Array<{
      originalId: string;
      parentOriginalId: string | null;
      timestamp?: string;
      items: UsfItem[];
    }> = [];

    const ensureTurn = (seed: string, ts?: string) => {
      if (rawTurns.length === 0) {
        const created = { originalId: seed, parentOriginalId: null, ...(ts ? { timestamp: ts } : {}), items: [] as UsfItem[] };
        rawTurns.push(created);
        return created;
      }
      return rawTurns[rawTurns.length - 1]!;
    };

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      const meta = asRecord(msg.metadata);
      const turnId = nonEmptyString(msg.turn_id);
      const last = rawTurns[rawTurns.length - 1];
      const openTurn = (seed: string) => {
        const nextTurn = {
          originalId: seed,
          parentOriginalId: last ? last.originalId : null,
          ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
          items: [] as UsfItem[],
        };
        rawTurns.push(nextTurn);
        return nextTurn;
      };
      // Explicit `turn_id` is authoritative for grouping (preserves assistant-only continuation
      // turns); without it, a user message opens a new turn.
      const turn = turnId
        ? last && last.originalId === turnId
          ? last
          : openTurn(turnId)
        : msg.role === "user"
          ? openTurn(`msg:${i}`)
          : ensureTurn(`msg:${i}`, msg.timestamp);

      if (msg.role === "user") {
        turn.items.push({
          type: "user",
          ...(msg.id ? { id: msg.id } : {}),
          content: msg.content === null ? "" : (deepClone(msg.content) as never),
          ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
        });
        continue;
      }

      if (msg.role === "system") {
        const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
        if (meta.usf_item_type === "summary") {
          turn.items.push({
            type: "summary",
            text,
            ...(typeof meta.scope === "string" ? { scope: meta.scope as "compaction" | "branch" | "session" } : {}),
            ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
          });
        } else {
          const cat = (["instruction", "environment", "policy", "lifecycle", "notice"].includes(String(meta.category))
            ? String(meta.category)
            : "instruction") as "instruction" | "environment" | "policy" | "lifecycle" | "notice";
          turn.items.push({
            type: "system",
            category: cat,
            text,
            ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
          });
        }
        continue;
      }

      if (msg.role === "tool") {
        const cid = nonEmptyString(msg.tool_call_id);
        if (cid && inlinedMessageIndex.get(cid) === i) continue; // already inlined onto tool_call
        turn.items.push({
          type: "tool_result",
          tool_call_id: cid ?? `tool:${i}`,
          ...(msg.tool_name ? { tool_name: msg.tool_name } : {}),
          content: deepClone(msg.content),
          ...(msg.is_error ? { is_error: true } : {}),
          ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
        });
        continue;
      }

      if (msg.role === "assistant") {
        const parts: UsfAssistantPart[] = [];
        if (nonEmptyString(msg.reasoning)) {
          parts.push({ type: "reasoning", text: msg.reasoning! });
        }
        if (typeof msg.content === "string" && msg.content.length > 0) {
          parts.push({ type: "text", text: msg.content });
        } else if (Array.isArray(msg.content) && msg.content.length > 0) {
          parts.push({ type: "text", text: JSON.stringify(msg.content) });
        }
        for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
          const encoded = encodeUsfToolArguments(tc.function.arguments, tc.function.raw === true);
          const paired = toolResultByCallId.get(tc.id);
          const linkedSubs = subByCallId.get(tc.id) ?? [];
          const callPart: UsfToolCallPart = {
            type: "tool_call",
            id: tc.id,
            name: tc.function.name,
            arguments: encoded.arguments,
            ...(encoded.raw ? { raw: true } : {}),
            ...(paired ? { result: paired } : {}),
            ...(linkedSubs.length > 0 ? { runs: linkedSubs.map(toUsfRun) } : {}),
          };
          parts.push(callPart);
        }
        const usage = normalizeUsage(msg.usage, warnings);
        const assistantItem: UsfAssistantItem = {
          type: "assistant",
          ...(msg.id ? { id: msg.id } : {}),
          ...(msg.model ?? current.session.model ? { model: msg.model ?? current.session.model } : {}),
          ...(msg.stop_reason ? { stop_reason: msg.stop_reason } : {}),
          ...(usage ? { usage } : {}),
          ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
          parts,
        };
        turn.items.push(assistantItem);
      }
    }

    for (const sub of unlinkedSubs) {
      const turn = ensureTurn("subtraces");
      turn.items.push({ type: "run", run: toUsfRun(sub) });
    }

    return finalizeTurns(rawTurns, profile).turns;
  };

  const turns = convertDocTurns(doc);
  const envelope: UsfEnvelope = {
    ...(profile === "local"
      ? {
          origin: {
            harness_session_id: doc.session.session_id,
            ...(doc.session.created_at ? { captured_at: doc.session.created_at } : {}),
          },
        }
      : {}),
    session: {
      usf: USF_VERSION,
      id: doc.session.session_id,
      harness: doc.session.harness,
      ...(doc.session.title ? { title: doc.session.title } : {}),
      ...(doc.session.created_at ? { created_at: doc.session.created_at } : {}),
      ...(doc.session.updated_at ? { updated_at: doc.session.updated_at } : {}),
      turns,
    },
  };

  return {
    envelope,
    report: {
      from: "sts",
      to: `usf(${profile})`,
      lossless: true,
      droppedFields: [],
      strippedOpaquePayloads: [],
      warnings,
    },
  };
}

/** Serialize an STS document as streaming `.sts.jsonl` (line 1 `type: "session"`, subsequent `type: "message"` lines). */
export function serializeStsJsonl(doc: StsDocument): string {
  const lines = [JSON.stringify(doc.session), ...doc.messages.map(m => JSON.stringify(m))];
  return `${lines.join("\n")}\n`;
}

/** Serialize an STS document as the single-line JSON Hugging Face Datasets row variant. */
export function serializeStsSingleJson(doc: StsDocument, pretty = false): string {
  const row = {
    ...doc.session,
    messages: doc.messages,
  };
  return pretty ? `${JSON.stringify(row, null, 2)}\n` : `${JSON.stringify(row)}\n`;
}

function normalizeStsDocumentFromSingleObject(raw: JsonRecord): StsDocument {
  const messagesRaw = Array.isArray(raw.messages) ? raw.messages : [];
  const subtracesRaw = Array.isArray(raw.subtraces) ? raw.subtraces : undefined;
  const subtraces = subtracesRaw
    ? subtracesRaw.map(item => {
        const rec = asRecord(item);
        if (rec.session && Array.isArray(rec.messages)) {
          return normalizeStsDocumentFromSingleObject({ ...asRecord(rec.session), messages: rec.messages });
        }
        return normalizeStsDocumentFromSingleObject(rec);
      })
    : undefined;

  const session: StsSessionHeader = {
    type: "session",
    schema_version: nonEmptyString(raw.schema_version) ?? STS_SCHEMA_VERSION,
    session_id: nonEmptyString(raw.session_id ?? raw.id) ?? "sts-session",
    harness: normalizeHarness(raw.harness),
    ...(nonEmptyString(raw.title) ? { title: nonEmptyString(raw.title) } : {}),
    ...(nonEmptyString(raw.model) ? { model: nonEmptyString(raw.model) } : {}),
    ...(nonEmptyString(raw.created_at) ? { created_at: nonEmptyString(raw.created_at) } : {}),
    ...(nonEmptyString(raw.updated_at) ? { updated_at: nonEmptyString(raw.updated_at) } : {}),
    ...(nonEmptyString(raw.parent_tool_call_id) ? { parent_tool_call_id: nonEmptyString(raw.parent_tool_call_id) } : {}),
    ...(nonEmptyString(raw.run_kind) ? { run_kind: nonEmptyString(raw.run_kind) as UsfRun["kind"] } : {}),
    ...(nonEmptyString(raw.status) ? { status: nonEmptyString(raw.status) as UsfRun["status"] } : {}),
    ...(subtraces && subtraces.length > 0 ? { subtraces } : {}),
    ...(raw.metadata !== null && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
      ? { metadata: raw.metadata as Record<string, unknown> }
      : {}),
  };

  const messages: StsMessageLine[] = messagesRaw.map(m => {
    const rec = asRecord(m);
    return {
      ...rec,
      type: "message",
      role: (["system", "user", "assistant", "tool"].includes(String(rec.role)) ? String(rec.role) : "assistant") as StsMessageLine["role"],
      content: (rec.content === undefined ? null : rec.content) as StsMessageLine["content"],
    };
  });

  return { session, messages };
}

/**
 * Parse either streaming `.sts.jsonl` OR the single-line JSON dataset variant into an `StsDocument`.
 */
export function parseSts(text: string): StsDocument {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("empty STS input");

  // Single-object JSON dataset variant (pretty or single-line JSON with `messages[]`)
  try {
    const single = JSON.parse(trimmed) as unknown;
    const rec = asRecord(single);
    if (Array.isArray(rec.messages) && (rec.type === "session" || rec.session_id || rec.harness)) {
      return normalizeStsDocumentFromSingleObject(rec);
    }
    if (rec.session && Array.isArray(rec.messages)) {
      return normalizeStsDocumentFromSingleObject({ ...asRecord(rec.session), messages: rec.messages });
    }
    // Single-line session header with 0 messages
    if (rec.type === "session" && (rec.session_id || rec.harness)) {
      return normalizeStsDocumentFromSingleObject({ ...rec, messages: [] });
    }
  } catch {
    // Fall through to streaming JSONL parsing
  }

  const lines = trimmed.split(/\r?\n/).filter(l => l.trim().length > 0);
  let header: StsSessionHeader | undefined;
  const messages: StsMessageLine[] = [];

  for (let i = 0; i < lines.length; i++) {
    let rec: JsonRecord;
    try {
      rec = asRecord(JSON.parse(lines[i]!));
    } catch (error) {
      throw new Error(`malformed STS JSONL line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (rec.type === "session") {
      if (header) throw new Error(`duplicate STS session header at line ${i + 1}`);
      const normalized = normalizeStsDocumentFromSingleObject(rec);
      header = normalized.session;
      messages.push(...normalized.messages);
    } else if (rec.type === "message" || ["system", "user", "assistant", "tool"].includes(String(rec.role))) {
      messages.push({
        ...rec,
        type: "message",
        role: (["system", "user", "assistant", "tool"].includes(String(rec.role)) ? String(rec.role) : "assistant") as StsMessageLine["role"],
        content: (rec.content === undefined ? null : rec.content) as StsMessageLine["content"],
      });
    } else {
      throw new Error(`unknown STS JSONL line type "${String(rec.type)}" at line ${i + 1}`);
    }
  }

  if (!header) throw new Error("STS JSONL missing leading type: 'session' header line");
  return { session: header, messages };
}

/** Validate an STS document and its recursive subtraces. */
export function verifyStsDocument(doc: StsDocument): StsVerificationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let messageCount = 0;
  let subtraceCount = 0;

  const check = (current: StsDocument, scope: string): void => {
    if (!current || !current.session || current.session.type !== "session") {
      errors.push(`${scope}: missing valid type:'session' header`);
      return;
    }
    if (!nonEmptyString(current.session.session_id)) {
      errors.push(`${scope}: missing session_id`);
    }
    if (!current.session.harness || !nonEmptyString(current.session.harness.name)) {
      errors.push(`${scope}: missing harness.name`);
    }
    const callIds = new Set<string>();
    const messages = Array.isArray(current.messages) ? current.messages : [];
    if (!Array.isArray(current.messages)) errors.push(`${scope}: messages must be an array`);
    for (let i = 0; i < messages.length; i++) {
      messageCount += 1;
      const msg = messages[i]!;
      if (!msg || typeof msg !== "object") {
        errors.push(`${scope}.messages[${i}]: message must be an object`);
        continue;
      }
      if (!["system", "user", "assistant", "tool"].includes(msg.role)) {
        errors.push(`${scope}.messages[${i}]: invalid role "${String(msg.role)}"`);
      }
      if (msg.tool_calls !== undefined && !Array.isArray(msg.tool_calls)) {
        errors.push(`${scope}.messages[${i}]: tool_calls must be an array`);
      }
      for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
        if (callIds.has(tc.id)) warnings.push(`${scope}.messages[${i}]: duplicate tool_call id "${tc.id}"`);
        callIds.add(tc.id);
      }
      if (msg.role === "tool" && msg.tool_call_id && !callIds.has(msg.tool_call_id)) {
        warnings.push(`${scope}.messages[${i}]: tool_call_id "${msg.tool_call_id}" has no preceding tool_call`);
      }
    }
    for (const sub of Array.isArray(current.session.subtraces) ? current.session.subtraces : []) {
      subtraceCount += 1;
      check(sub, `${scope}.subtrace(${String(sub?.session?.session_id)})`);
    }
  };

  check(doc, "root");
  return { ok: errors.length === 0, messageCount, subtraceCount, errors, warnings };
}
