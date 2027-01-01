/**
 * Clean-room MIT implementation of Universal Session Format v1 (USF v1)
 * supporting both `.usf.json` and streaming `.usf.jsonl`, dual `local` (`lt1_`)
 * and `published` (`pt1_`) profiles, sparse parent links, recursive `runs`,
 * `raw: true` injective malformed tool arguments, and lossless ASP <-> USF(local)
 * round-trip via optional `x_asp_opaque`.
 *
 * Strictly zero `node:*` imports — fully isomorphic across Node.js and browsers.
 */

import type {
  AgentCapability,
  AgentEventEnvelope,
  AgentMessage,
  AgentRun,
  AgentSessionEventType,
  AgentSessionSnapshot,
  AgentTool,
  AgentTurn,
  ContentBlock,
  EntityState,
  ProvenanceSummary,
} from "./asp-schema/agent-session-contracts.js";
import type { FidelityAxis, Harness, SessionBundle, SourceArtifact, SourceProvenance } from "./bundle.js";
import { compareUtf16CodeUnits, computeUsfTurnId, jcsCanonicalize, jcsSha256, sha256Hex, utf8Encode } from "./jcs.js";

export const USF_VERSION = 1 as const;
export type UsfProfile = "local" | "published";
export type UsfTurnState = "active" | "inactive" | "hidden";
export type UsfSystemCategory = "instruction" | "environment" | "policy" | "lifecycle" | "notice";

export interface ConversionReport {
  readonly from: string;
  readonly to: string;
  readonly lossless: boolean;
  readonly droppedFields: readonly string[];
  readonly strippedOpaquePayloads: readonly string[];
  readonly warnings: readonly string[];
}

export interface UsfOrigin {
  readonly host?: string;
  readonly user?: string;
  readonly source_path?: string;
  readonly source_sha256?: string;
  readonly harness_session_id?: string;
  readonly captured_at?: string;
}

export interface UsfWorkspace {
  readonly cwd?: string;
  readonly repo?: string;
  readonly branch?: string;
  readonly commit?: string;
}

export interface UsfHarness {
  readonly name: string;
  readonly version?: string;
}

export interface UsfUsage {
  readonly input_tokens?: number;
  readonly cached_input_tokens?: number;
  readonly cache_write_tokens?: number;
  readonly output_tokens?: number;
  readonly reasoning_tokens?: number;
  readonly total_tokens?: number;
}

export type UsfContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mime_type: string; readonly data?: string; readonly uri?: string; readonly alt?: string }
  | { readonly type: "reference"; readonly uri: string; readonly title?: string; readonly media_type?: string };

export interface UsfTextPart {
  readonly type: "text";
  readonly text: string;
}

export interface UsfReasoningPart {
  readonly type: "reasoning";
  readonly text: string;
  /** Local-only native Anthropic resume signature. Stripped in published profile. */
  readonly signature?: string;
  /** Local-only native Codex encrypted reasoning blob. Stripped in published profile. */
  readonly encrypted_content?: string;
}

export interface UsfToolResultPayload {
  readonly content: unknown;
  readonly is_error?: boolean;
  readonly tool_result_id?: string;
  readonly timestamp?: string;
}

export interface UsfToolCallPart {
  readonly type: "tool_call";
  readonly id: string;
  readonly name: string;
  /** Parsed JSON value, or raw string verbatim when `raw: true`. */
  readonly arguments: unknown;
  /** Set to `true` when `arguments` is a raw / partial / malformed JSON string (injective fidelity). */
  readonly raw?: true;
  /** Inline tool result paired with this call. */
  readonly result?: UsfToolResultPayload;
  /** Recursive subagent or workflow runs launched by this tool call. */
  readonly runs?: readonly UsfRun[];
}

export type UsfAssistantPart = UsfTextPart | UsfReasoningPart | UsfToolCallPart;

export interface UsfUserItem {
  readonly type: "user";
  readonly id?: string;
  readonly content: string | readonly UsfContentPart[];
  readonly timestamp?: string;
  readonly meta?: Record<string, unknown>;
}

export interface UsfAssistantItem {
  readonly type: "assistant";
  readonly id?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly stop_reason?: string;
  readonly usage?: UsfUsage;
  readonly timestamp?: string;
  readonly parts: readonly UsfAssistantPart[];
}

export interface UsfSystemItem {
  readonly type: "system";
  readonly category: UsfSystemCategory;
  readonly text: string;
  readonly timestamp?: string;
  readonly data?: Record<string, unknown>;
}

export interface UsfSummaryItem {
  readonly type: "summary";
  readonly text: string;
  readonly scope?: "compaction" | "branch" | "session";
  readonly covers_turn_ids?: readonly string[];
  readonly timestamp?: string;
}

export interface UsfRun {
  readonly id: string;
  readonly kind: "subagent" | "workflow" | "tool_agent" | "background";
  readonly name?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly status?: "pending" | "running" | "completed" | "failed" | "cancelled";
  readonly started_at?: string;
  readonly completed_at?: string;
  readonly duration_ms?: number;
  readonly parent_tool_call_id?: string;
  readonly turns: readonly UsfTurn[];
}

export interface UsfRunItem {
  readonly type: "run";
  readonly run: UsfRun;
  readonly timestamp?: string;
}

export interface UsfToolResultItem {
  readonly type: "tool_result";
  readonly tool_call_id: string;
  readonly tool_name?: string;
  readonly content: unknown;
  readonly is_error?: boolean;
  readonly timestamp?: string;
}

export type UsfItem =
  | UsfUserItem
  | UsfAssistantItem
  | UsfSystemItem
  | UsfSummaryItem
  | UsfRunItem
  | UsfToolResultItem;

export interface UsfTurn {
  /** Deterministic RFC 8785 JCS SHA-256 ID: `lt1_<64hex>` (local) or `pt1_<64hex>` (published). */
  readonly id: string;
  /** Sparse parent: `null` for root, omitted when parent is the immediately preceding turn, explicit ID on branch. */
  readonly parent?: string | null;
  /** Local-only working directory; stripped in published profile. */
  readonly cwd?: string;
  /** Local-only turn visibility state (`inactive` / `hidden` preserved in local, pruned in published). */
  readonly state?: UsfTurnState;
  readonly timestamp?: string;
  readonly duration_ms?: number;
  readonly items: readonly UsfItem[];
}

export interface UsfSession {
  readonly usf: typeof USF_VERSION;
  readonly id: string;
  readonly harness: UsfHarness;
  readonly title?: string;
  readonly started_by?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly turns: readonly UsfTurn[];
}

export interface UsfAspOpaqueEnvelope {
  readonly schema: "asp-opaque/v1";
  readonly bundleVersion: 1 | 2;
  readonly native: {
    readonly harness: Harness;
    readonly sessionId: string;
    readonly sourceSha256?: string;
  };
  readonly createdAt: string;
  readonly provenance?: SourceProvenance;
  readonly thinkingSignatures?: ReadonlyArray<{
    readonly messageId: string;
    readonly blockIndex: number;
    readonly signature: string;
  }>;
  readonly encryptedReasonings?: ReadonlyArray<{
    readonly messageId: string;
    readonly blockIndex: number;
    readonly nativeType: string;
    readonly value: unknown;
  }>;
  readonly evidence?: readonly AgentEventEnvelope[];
  readonly fidelity?: readonly FidelityAxis[];
  readonly loss?: readonly string[];
  readonly pivotMeta?: {
    readonly id: string;
    readonly epoch: string;
    readonly status: AgentSessionSnapshot["status"];
    readonly degradedReasons: readonly string[];
    readonly capabilities: readonly AgentCapability[];
  };
}

export interface UsfEnvelope {
  readonly origin?: UsfOrigin;
  readonly workspace?: UsfWorkspace;
  readonly session: UsfSession;
  /** Local-only lossless ASP extension envelope. Stripped automatically in `published` profile. */
  readonly x_asp_opaque?: UsfAspOpaqueEnvelope;
}

export interface UsfJsonlHeader {
  readonly type: "header";
  readonly usf: typeof USF_VERSION;
  readonly origin?: UsfOrigin;
  readonly workspace?: UsfWorkspace;
  readonly session: Omit<UsfSession, "turns">;
  readonly x_asp_opaque?: UsfAspOpaqueEnvelope;
}

export interface UsfJsonlTurnLine {
  readonly type: "turn";
  readonly turn: UsfTurn;
}

export interface UsfJsonlFooter {
  readonly type: "footer";
  readonly turn_count: number;
  readonly digest: string;
}

export interface UsfVerificationResult {
  readonly ok: boolean;
  readonly profile: UsfProfile;
  readonly turnCount: number;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

const KNOWN_HARNESSES = new Set<string>(["pi", "dimagent", "claude", "codex", "kimi", "deepseek", "usf", "atif", "sts"]);
const CODEX_REASONING_TYPE = "codex.encrypted_reasoning";

type JsonRecord = Record<string, unknown>;
function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
function nonNegInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}
function isoOrUndefined(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return undefined;
}
function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Define an own enumerable data property (safe for hostile keys such as `__proto__`). */
function defineOwn(target: JsonRecord, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

// ---------------------------------------------------------------------------
// Published-profile privacy scrubbing: home-directory usernames + opaque blobs
// ---------------------------------------------------------------------------

/** Unix home roots (`/Users/<name>`, `/home/<name>`); excludes URL path segments and `/Users/Shared`. */
const UNIX_HOME_RE = /(?<![A-Za-z0-9_.~%+\-])\/(?:Users|home)\/(?!Shared(?=[\/\\]|$))[^\/\\\s"'`<>|:;,(){}[\]]+/g;
/**
 * Windows profile roots (`C:\Users\<name>`, `C:/Users/<name>`, JSON-escaped `C:\\Users\\<name>`,
 * legacy `Documents and Settings`). Multi-word names are consumed only when followed by a separator.
 */
const WINDOWS_HOME_RE =
  /(?<![A-Za-z0-9])[A-Za-z]:(?:\\{1,2}|\/)(?:Users|Documents and Settings)(?:\\{1,2}|\/)(?!(?:Public|Default|Default User|All Users)(?=[\\\/]|$))(?:[^\\\/\s"'`<>|:*?]+(?: [^\\\/\s"'`<>|:*?]+)*(?=[\\\/])|[^\\\/\s"'`<>|:*?]+)/gi;
const HOME_HINT_RE = /users|home|documents and settings/i;

/** Keys that always carry provider-opaque, non-portable payloads. */
const OPAQUE_ALWAYS_KEYS = new Set<string>([
  "encrypted_content",
  "encryptedContent",
  "thinkingSignature",
  "thinking_signature",
  "thoughtSignature",
  "thought_signature",
  "textSignature",
]);
const REASONING_BLOCK_TYPES = new Set<string>(["reasoning", "thinking", "redacted_thinking"]);

/**
 * Replace user-identifying home-directory prefixes with `~`:
 * `/Users/alice/x` → `~/x`, `/home/bob` → `~`, `C:\Users\Carol Smith\x` → `~\x`.
 */
export function redactHomePaths(text: string): string {
  if (!HOME_HINT_RE.test(text)) return text;
  return text.replace(WINDOWS_HOME_RE, "~").replace(UNIX_HOME_RE, "~");
}

interface PublishScrubContext {
  readonly droppedFields: Set<string>;
  readonly strippedOpaque: Set<string>;
}

function opaqueLabel(key: string): string {
  if (key === "encrypted_content" || key === "encryptedContent") return "codex.encrypted_reasoning";
  if (key === "thinkingSignature" || key === "thinking_signature") return "thinking.signature";
  return `opaque.${key}`;
}

/** Deep-scrub a JSON value for the published profile (returns a fresh tree; never mutates input). */
function scrubPublishedValue(value: unknown, ctx: PublishScrubContext): unknown {
  if (typeof value === "string") {
    const redacted = redactHomePaths(value);
    if (redacted !== value) ctx.droppedFields.add("path.home");
    return redacted;
  }
  if (Array.isArray(value)) return value.map(v => scrubPublishedValue(v, ctx));
  if (value === null || typeof value !== "object") return value;
  const rec = value as JsonRecord;
  const blockType = typeof rec.type === "string" ? rec.type : undefined;
  const reasoningLike = blockType !== undefined && REASONING_BLOCK_TYPES.has(blockType);
  const isTurnLike = Array.isArray(rec.items) && typeof rec.id === "string";
  const out: JsonRecord = {};
  for (const key of Object.keys(rec)) {
    const item = rec[key];
    if (OPAQUE_ALWAYS_KEYS.has(key)) {
      ctx.strippedOpaque.add(opaqueLabel(key));
      continue;
    }
    if (reasoningLike && (key === "signature" || (blockType === "redacted_thinking" && key === "data"))) {
      ctx.strippedOpaque.add("thinking.signature");
      continue;
    }
    if (isTurnLike && key === "cwd") {
      // Turn-level cwd is dropped structurally (reported as `turn.cwd`).
      defineOwn(out, key, item);
      continue;
    }
    const safeKey = redactHomePaths(key);
    if (safeKey !== key) ctx.droppedFields.add("path.home");
    defineOwn(out, safeKey, scrubPublishedValue(item, ctx));
  }
  return out;
}

/** Locate opaque payload / home-path residue in a published value (bounded list of JSON pointers). */
function findPublishedResidue(value: unknown, path: string, out: { opaque: string[]; paths: string[] }): void {
  if (out.opaque.length + out.paths.length >= 16) return;
  if (typeof value === "string") {
    if (redactHomePaths(value) !== value) out.paths.push(path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => findPublishedResidue(v, `${path}/${i}`, out));
    return;
  }
  if (value === null || typeof value !== "object") return;
  const rec = value as JsonRecord;
  const reasoningLike = typeof rec.type === "string" && REASONING_BLOCK_TYPES.has(rec.type);
  for (const key of Object.keys(rec)) {
    if (redactHomePaths(key) !== key) out.paths.push(`${path}/<key>`);
    if (OPAQUE_ALWAYS_KEYS.has(key) || (reasoningLike && key === "signature")
        || (rec.type === "redacted_thinking" && key === "data")) {
      out.opaque.push(`${path}/${key}`);
      continue;
    }
    findPublishedResidue(rec[key], `${path}/${key}`, out);
  }
}

/**
 * Normalize provider-specific usage objects to USF symmetric usage invariants:
 *   - `cached_input_tokens <= input_tokens`
 *   - `reasoning_tokens <= output_tokens`
 */
export function normalizeUsage(raw: unknown, warnings?: string[]): UsfUsage | undefined {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as JsonRecord;
  const promptDetails = asRecord(r.prompt_tokens_details ?? r.input_tokens_details);
  const completionDetails = asRecord(r.completion_tokens_details ?? r.output_tokens_details);

  const hasAnthropicCacheSplit =
    (r.cache_read_input_tokens !== undefined || r.cache_creation_input_tokens !== undefined) &&
    r.prompt_tokens === undefined &&
    r.cached_input_tokens === undefined;

  const rawInput = nonNegInt(r.input_tokens ?? r.prompt_tokens ?? r.input);
  const cached = nonNegInt(
    r.cached_input_tokens ??
      r.cached_tokens ??
      r.cache_read_input_tokens ??
      r.cacheRead ??
      promptDetails.cached_tokens,
  );
  const cacheWrite = nonNegInt(
    r.cache_write_tokens ?? r.cache_creation_input_tokens ?? r.cacheWrite,
  );
  const rawOutput = nonNegInt(r.output_tokens ?? r.completion_tokens ?? r.output);
  const reasoning = nonNegInt(
    r.reasoning_tokens ?? r.reasoning ?? completionDetails.reasoning_tokens,
  );

  let input = rawInput;
  if (hasAnthropicCacheSplit) {
    input = (rawInput ?? 0) + (cached ?? 0) + (cacheWrite ?? 0);
  } else if (cached !== undefined && input !== undefined && cached > input) {
    warnings?.push(`usage normalized: cached_input_tokens (${cached}) exceeded input_tokens (${input}); adjusted input_tokens to ${input + cached}`);
    input = input + cached;
  } else if (cached !== undefined && input === undefined) {
    input = cached;
  }

  let output = rawOutput;
  if (reasoning !== undefined && output !== undefined && reasoning > output) {
    warnings?.push(`usage normalized: reasoning_tokens (${reasoning}) exceeded output_tokens (${output}); adjusted output_tokens to ${output + reasoning}`);
    output = output + reasoning;
  } else if (reasoning !== undefined && output === undefined) {
    output = reasoning;
  }

  const totalRaw = nonNegInt(r.total_tokens ?? r.totalTokens ?? r.total);
  const computedTotal = (input ?? 0) + (output ?? 0);
  const total = totalRaw !== undefined && totalRaw >= computedTotal ? totalRaw : computedTotal > 0 ? computedTotal : totalRaw;

  if (
    input === undefined &&
    cached === undefined &&
    cacheWrite === undefined &&
    output === undefined &&
    reasoning === undefined &&
    total === undefined
  ) {
    return undefined;
  }

  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(cached !== undefined ? { cached_input_tokens: cached } : {}),
    ...(cacheWrite !== undefined ? { cache_write_tokens: cacheWrite } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(reasoning !== undefined ? { reasoning_tokens: reasoning } : {}),
    ...(total !== undefined ? { total_tokens: total } : {}),
  };
}

/**
 * Injective tool argument normalization:
 * - If arguments is a string that fails `JSON.parse`, keep verbatim with `raw: true`.
 * - If arguments is a string that IS valid JSON (e.g. from OpenAI/Codex stringified JSON args),
 *   keep as raw if explicitly requested or parse if `parseJsonStrings` is true.
 */
export function encodeUsfToolArguments(value: unknown, forceRaw = false): { arguments: unknown; raw?: true } {
  if (forceRaw) {
    return { arguments: typeof value === "string" ? value : JSON.stringify(value ?? ""), raw: true };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return { arguments: value, raw: true };
    try {
      const parsed = JSON.parse(value);
      if (parsed !== null && typeof parsed === "object") {
        return { arguments: parsed };
      }
      // Primitive JSON string passed verbatim as a string argument
      return { arguments: value };
    } catch {
      // Partial / malformed JSON string -> injective raw: true!
      return { arguments: value, raw: true };
    }
  }
  return { arguments: value === undefined ? {} : deepClone(value) };
}

/** Resolve sparse `parent` references for an array of turns. */
export function resolveTurnParents(turns: readonly UsfTurn[]): Array<string | null> {
  const resolved: Array<string | null> = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i] as UsfTurn | null | undefined;
    const prev = i > 0 ? (turns[i - 1] as UsfTurn | null | undefined) : undefined;
    if (turn && turn.parent === null) {
      resolved.push(null);
    } else if (turn && typeof turn.parent === "string") {
      resolved.push(turn.parent);
    } else {
      resolved.push(i === 0 || !prev || typeof prev.id !== "string" ? null : prev.id);
    }
  }
  return resolved;
}

/** Build the canonical JCS basis used to compute `lt1_` or `pt1_` turn IDs. */
function buildTurnHashBasis(
  profile: UsfProfile,
  resolvedParent: string | null,
  turn: Omit<UsfTurn, "id" | "parent">,
): Record<string, unknown> {
  const basis: Record<string, unknown> = {
    profile,
    parent: resolvedParent,
    items: turn.items,
  };
  if (turn.timestamp !== undefined) basis.timestamp = turn.timestamp;
  if (turn.duration_ms !== undefined) basis.duration_ms = turn.duration_ms;
  if (profile === "local") {
    if (turn.cwd !== undefined) basis.cwd = turn.cwd;
    if (turn.state !== undefined) basis.state = turn.state;
  }
  return basis;
}

/** Re-encode sparse `parent` field and recompute deterministic JCS turn IDs for a list of turns. */
export function finalizeTurns(
  rawTurns: ReadonlyArray<{
    readonly originalId?: string;
    readonly parentOriginalId: string | null;
    readonly cwd?: string;
    readonly state?: UsfTurnState;
    readonly timestamp?: string;
    readonly duration_ms?: number;
    readonly items: readonly UsfItem[];
  }>,
  profile: UsfProfile,
): { readonly turns: readonly UsfTurn[]; readonly idMap: ReadonlyMap<string, string> } {
  const idMap = new Map<string, string>();
  const turns: UsfTurn[] = [];

  for (let i = 0; i < rawTurns.length; i++) {
    const draft = rawTurns[i]!;
    const mappedParent =
      draft.parentOriginalId === null
        ? null
        : idMap.get(draft.parentOriginalId) ?? (turns.length > 0 ? turns[turns.length - 1]!.id : null);

    const body: Omit<UsfTurn, "id" | "parent"> = {
      ...(profile === "local" && draft.cwd ? { cwd: draft.cwd } : {}),
      ...(profile === "local" && draft.state && draft.state !== "active" ? { state: draft.state } : {}),
      ...(draft.timestamp !== undefined ? { timestamp: draft.timestamp } : {}),
      ...(draft.duration_ms !== undefined ? { duration_ms: draft.duration_ms } : {}),
      items: draft.items,
    };

    const id = computeUsfTurnId(profile, buildTurnHashBasis(profile, mappedParent, body));
    if (draft.originalId) idMap.set(draft.originalId, id);

    const prevId = i > 0 ? turns[i - 1]!.id : undefined;
    let sparseParent: { parent?: string | null };
    if (mappedParent === null) {
      sparseParent = { parent: null };
    } else if (mappedParent === prevId) {
      sparseParent = {};
    } else {
      sparseParent = { parent: mappedParent };
    }

    turns.push({
      id,
      ...sparseParent,
      ...body,
    });
  }

  return { turns, idMap };
}

/**
 * Recursively recompute turn IDs (and nested run turn IDs) of a turn list under `profile`,
 * preserving branch topology. Used when re-hydrating USF runs from foreign containers.
 */
export function rehashTurns(turns: readonly UsfTurn[], profile: UsfProfile): readonly UsfTurn[] {
  const valid = (Array.isArray(turns) ? turns : []).filter(
    (t): t is UsfTurn => t !== null && typeof t === "object" && Array.isArray(t.items),
  );
  const parents = resolveTurnParents(valid);
  const drafts = valid.map((t, i) => ({
    ...(typeof t.id === "string" ? { originalId: t.id } : {}),
    parentOriginalId: parents[i]!,
    ...(typeof t.cwd === "string" ? { cwd: t.cwd } : {}),
    ...(t.state ? { state: t.state } : {}),
    ...(t.timestamp !== undefined ? { timestamp: t.timestamp } : {}),
    ...(t.duration_ms !== undefined ? { duration_ms: t.duration_ms } : {}),
    items: t.items.map(item => rehashItemRuns(item, profile)),
  }));
  return finalizeTurns(drafts, profile).turns;
}

/** Recursively recompute nested turn IDs inside a USF run. */
export function rehashRun(run: UsfRun, profile: UsfProfile): UsfRun {
  return { ...run, turns: rehashTurns(run.turns, profile) };
}

function rehashItemRuns(item: UsfItem, profile: UsfProfile): UsfItem {
  if (item.type === "run" && item.run && typeof item.run === "object") {
    return { ...item, run: rehashRun(item.run, profile) };
  }
  if (item.type === "assistant" && Array.isArray(item.parts)) {
    return {
      ...item,
      parts: item.parts.map((part): UsfAssistantPart =>
        part.type === "tool_call" && Array.isArray(part.runs)
          ? { ...part, runs: (part.runs as readonly UsfRun[]).map((r: UsfRun) => rehashRun(r, profile)) }
          : part,
      ),
    };
  }
  return item;
}

function sanitizeRunForPublished(
  run: UsfRun,
  droppedFields: Set<string>,
  strippedOpaque: Set<string>,
): UsfRun {
  const { turns } = sanitizeTurnsForPublished(run.turns, droppedFields, strippedOpaque);
  return {
    id: run.id,
    kind: run.kind,
    ...(run.name ? { name: run.name } : {}),
    ...(run.agent ? { agent: run.agent } : {}),
    ...(run.model ? { model: run.model } : {}),
    ...(run.status ? { status: run.status } : {}),
    ...(run.started_at ? { started_at: run.started_at } : {}),
    ...(run.completed_at ? { completed_at: run.completed_at } : {}),
    ...(run.duration_ms !== undefined ? { duration_ms: run.duration_ms } : {}),
    ...(run.parent_tool_call_id ? { parent_tool_call_id: run.parent_tool_call_id } : {}),
    turns,
  };
}

function sanitizeItemForPublished(
  item: UsfItem,
  droppedFields: Set<string>,
  strippedOpaque: Set<string>,
): UsfItem {
  if (item.type === "assistant") {
    const parts: UsfAssistantPart[] = item.parts.map((part): UsfAssistantPart => {
      if (part.type === "reasoning") {
        if (part.signature !== undefined) strippedOpaque.add("thinking.signature");
        if (part.encrypted_content !== undefined) strippedOpaque.add("codex.encrypted_reasoning");
        return { type: "reasoning", text: part.text };
      }
      if (part.type === "tool_call") {
        return {
          type: "tool_call",
          id: part.id,
          name: part.name,
          arguments: part.arguments,
          ...(part.raw ? { raw: true } : {}),
          ...(part.result ? { result: part.result } : {}),
          ...(part.runs && part.runs.length > 0
            ? { runs: part.runs.map(r => sanitizeRunForPublished(r, droppedFields, strippedOpaque)) }
            : {}),
        };
      }
      return part;
    });
    return {
      ...item,
      parts,
    };
  }
  if (item.type === "run") {
    return {
      type: "run",
      ...(item.timestamp ? { timestamp: item.timestamp } : {}),
      run: sanitizeRunForPublished(item.run, droppedFields, strippedOpaque),
    };
  }
  if (item.type === "summary" && item.covers_turn_ids !== undefined) {
    // Local `lt1_` references cannot resolve once turns are re-hashed to `pt1_`.
    const kept = item.covers_turn_ids.filter(id => typeof id === "string" && id.startsWith("pt1_"));
    if (kept.length !== item.covers_turn_ids.length) droppedFields.add("summary.covers_turn_ids");
    const { covers_turn_ids: _covers, ...rest } = item;
    return kept.length > 0 ? { ...rest, covers_turn_ids: kept } : rest;
  }
  return item;
}

function sanitizeTurnsForPublished(
  turns: readonly UsfTurn[],
  droppedFields: Set<string>,
  strippedOpaque: Set<string>,
): { readonly turns: readonly UsfTurn[]; readonly prunedCount: number } {
  const parents = resolveTurnParents(turns);
  const byId = new Map<string, { turn: UsfTurn; parent: string | null }>();
  for (let i = 0; i < turns.length; i++) {
    byId.set(turns[i]!.id, { turn: turns[i]!, parent: parents[i]! });
  }

  let prunedCount = 0;
  const activeDrafts: Array<{
    originalId: string;
    parentOriginalId: string | null;
    timestamp?: string;
    duration_ms?: number;
    items: readonly UsfItem[];
  }> = [];

  const isActive = (t: UsfTurn): boolean => t.state !== "inactive" && t.state !== "hidden";

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (turn.cwd !== undefined) droppedFields.add("turn.cwd");
    if (!isActive(turn)) {
      prunedCount += 1;
      droppedFields.add(`turn.state:${turn.state}`);
      continue;
    }
    // Walk up ancestor chain until we find a surviving active ancestor or null.
    let ancestor: string | null = parents[i]!;
    const visited = new Set<string>();
    while (ancestor !== null && !visited.has(ancestor)) {
      visited.add(ancestor);
      const entry = byId.get(ancestor);
      if (!entry) {
        ancestor = null;
        break;
      }
      if (isActive(entry.turn)) break;
      ancestor = entry.parent;
    }
    const items = turn.items.map(it => sanitizeItemForPublished(it, droppedFields, strippedOpaque));
    activeDrafts.push({
      originalId: turn.id,
      parentOriginalId: ancestor,
      ...(turn.timestamp !== undefined ? { timestamp: turn.timestamp } : {}),
      ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
      items,
    });
  }

  const { turns: finalized } = finalizeTurns(activeDrafts, "published");
  return { turns: finalized, prunedCount };
}

/**
 * Convert any USF v1 envelope to the `published` (`pt1_`) profile:
 * strips `origin`, `cwd`, `x_asp_opaque`, opaque signatures/encrypted payloads,
 * prunes `inactive`/`hidden` turns, recomputes sparse `parent`, and rehashes IDs to `pt1_`.
 */
export function publishUsfEnvelope(envelope: UsfEnvelope): { readonly envelope: UsfEnvelope; readonly report: ConversionReport } {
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

  const scrubCtx: PublishScrubContext = { droppedFields, strippedOpaque };
  const scrubbedTurns = envelope.session.turns.map(turn => ({
    ...turn,
    items: scrubPublishedValue(turn.items, scrubCtx) as readonly UsfItem[],
  }));
  const { turns, prunedCount } = sanitizeTurnsForPublished(scrubbedTurns, droppedFields, strippedOpaque);
  if (prunedCount > 0) {
    warnings.push(`pruned ${prunedCount} inactive/hidden branch turn(s) and recomputed sparse parent pointers`);
  }

  const cleanWorkspace: UsfWorkspace | undefined = envelope.workspace
    ? (() => {
        const { cwd: _cwd, ...rest } = envelope.workspace;
        const scrubbed = scrubPublishedValue(rest, scrubCtx) as UsfWorkspace;
        return Object.keys(scrubbed).length > 0 ? scrubbed : undefined;
      })()
    : undefined;
  // Only carry public metadata. Scrub all of it without touching the rehashed turn graph.
  const { id, harness, title, started_by, created_at, updated_at } = envelope.session;
  const metadata = scrubPublishedValue({
    id, harness,
    ...(title !== undefined ? { title } : {}),
    ...(started_by !== undefined ? { started_by } : {}),
    ...(created_at !== undefined ? { created_at } : {}),
    ...(updated_at !== undefined ? { updated_at } : {}),
  }, scrubCtx) as Omit<UsfSession, "turns" | "usf">;
  const published: UsfEnvelope = {
    ...(cleanWorkspace ? { workspace: cleanWorkspace } : {}),
    session: { usf: USF_VERSION, ...metadata, turns },
  };

  const dropped = [...droppedFields].sort(compareUtf16CodeUnits);
  const stripped = [...strippedOpaque].sort(compareUtf16CodeUnits);
  return {
    envelope: published,
    report: {
      from: "usf(local)",
      to: "usf(published)",
      lossless: dropped.length === 0 && stripped.length === 0,
      droppedFields: dropped,
      strippedOpaquePayloads: stripped,
      warnings,
    },
  };
}

/** Verify USF v1 envelope integrity, deterministic JCS turn IDs, parent links, and profile purity. */
export function verifyUsfEnvelope(envelope: UsfEnvelope): UsfVerificationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!envelope || typeof envelope !== "object" || !envelope.session || !Array.isArray(envelope.session.turns)) {
    return { ok: false, profile: "local", turnCount: 0, errors: ["missing USF session object"], warnings };
  }
  if (envelope.session.usf !== USF_VERSION) {
    errors.push(`unsupported USF version: ${String((envelope.session as unknown as JsonRecord).usf)}`);
  }

  const firstId = typeof envelope.session.turns[0]?.id === "string" ? envelope.session.turns[0].id : "";
  const profile: UsfProfile = firstId.startsWith("pt1_") ? "published" : "local";

  if (profile === "published") {
    if (envelope.origin !== undefined) errors.push("published USF envelope must not include origin");
    if (envelope.workspace?.cwd !== undefined) errors.push("published USF envelope must not include workspace.cwd");
    if (envelope.x_asp_opaque !== undefined) errors.push("published USF envelope must not include x_asp_opaque");
    const residue = { opaque: [] as string[], paths: [] as string[] };
    findPublishedResidue(envelope, "", residue);
    for (const p of residue.opaque) errors.push(`published USF envelope carries opaque payload residue at ${p}`);
    for (const p of residue.paths) errors.push(`published USF envelope carries a home-directory path at ${p}`);
  }

  let totalTurns = 0;
  const verifyTurns = (turns: readonly UsfTurn[], scope: string): void => {
    if (!Array.isArray(turns)) {
      errors.push(`${scope}: turns must be an array`);
      return;
    }
    const seenIds = new Set<string>();
    const resolvedParents = resolveTurnParents(turns);
    for (let i = 0; i < turns.length; i++) {
      totalTurns += 1;
      const turn = turns[i]!;
      if (!turn || typeof turn !== "object" || typeof turn.id !== "string" || !Array.isArray(turn.items)) {
        errors.push(`${scope}[${i}]: malformed turn (expected { id: string, items: [] })`);
        continue;
      }
      const expectedPrefix = profile === "published" ? "pt1_" : "lt1_";
      if (!turn.id.startsWith(expectedPrefix) || !/^(lt1|pt1)_[0-9a-f]{64}$/.test(turn.id)) {
        errors.push(`${scope}[${i}]: invalid turn id format ${turn.id} (expected ${expectedPrefix}<64hex>)`);
      }
      if (seenIds.has(turn.id)) {
        errors.push(`${scope}[${i}]: duplicate turn id ${turn.id}`);
      }
      const parentId = resolvedParents[i]!;
      if (i === 0 && turn.parent !== null) {
        errors.push(`${scope}[0]: root turn must explicitly declare parent: null`);
      }
      if (parentId !== null && !seenIds.has(parentId)) {
        errors.push(`${scope}[${i}]: parent ${parentId} not found in preceding turns`);
      }
      if (profile === "published") {
        if (turn.cwd !== undefined) errors.push(`${scope}[${i}]: published turn must not carry cwd`);
        if (turn.state === "inactive" || turn.state === "hidden") {
          errors.push(`${scope}[${i}]: published turn must not have state=${turn.state}`);
        }
      }

      const body: Omit<UsfTurn, "id" | "parent"> = {
        ...(turn.cwd !== undefined ? { cwd: turn.cwd } : {}),
        ...(turn.state !== undefined ? { state: turn.state } : {}),
        ...(turn.timestamp !== undefined ? { timestamp: turn.timestamp } : {}),
        ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
        items: turn.items,
      };
      const recomputed = computeUsfTurnId(profile, buildTurnHashBasis(profile, parentId, body));
      if (turn.id !== recomputed) {
        errors.push(`${scope}[${i}]: turn id mismatch (got ${turn.id}, expected ${recomputed})`);
      }

      for (const item of turn.items) {
        if (item.type === "assistant") {
          if (item.usage) {
            if (
              item.usage.cached_input_tokens !== undefined &&
              item.usage.input_tokens !== undefined &&
              item.usage.cached_input_tokens > item.usage.input_tokens
            ) {
              errors.push(`${scope}[${i}]: usage invariant violated (cached_input_tokens > input_tokens)`);
            }
            if (
              item.usage.reasoning_tokens !== undefined &&
              item.usage.output_tokens !== undefined &&
              item.usage.reasoning_tokens > item.usage.output_tokens
            ) {
              errors.push(`${scope}[${i}]: usage invariant violated (reasoning_tokens > output_tokens)`);
            }
          }
          for (const part of item.parts) {
            if (profile === "published" && part.type === "reasoning") {
              if (part.signature !== undefined) errors.push(`${scope}[${i}]: published reasoning must not carry signature`);
              if (part.encrypted_content !== undefined) errors.push(`${scope}[${i}]: published reasoning must not carry encrypted_content`);
            }
            if (part.type === "tool_call" && Array.isArray(part.runs)) {
              for (const run of part.runs) verifyTurns(run?.turns, `${scope}[${i}].run(${String(run?.id)})`);
            }
          }
        } else if (item.type === "run") {
          verifyTurns(item.run?.turns, `${scope}[${i}].run(${String(item.run?.id)})`);
        }
      }

      seenIds.add(turn.id);
    }
  };

  verifyTurns(envelope.session.turns, "turns");
  return { ok: errors.length === 0, profile, turnCount: totalTurns, errors, warnings };
}

/** Serialize a USF v1 envelope as canonical pretty JSON (`.usf.json`). */
export function serializeUsfJson(envelope: UsfEnvelope, pretty = true): string {
  return pretty ? `${JSON.stringify(envelope, null, 2)}\n` : `${jcsCanonicalize(envelope, { loneSurrogates: "escape" })}\n`;
}

/** Parse a `.usf.json` string into a validated `UsfEnvelope`. */
export function parseUsfJson(text: string): UsfEnvelope {
  const parsed = JSON.parse(text) as unknown;
  const rec = asRecord(parsed);
  const session = asRecord(rec.session);
  if (session.usf !== USF_VERSION || !Array.isArray(session.turns)) {
    throw new Error("invalid USF v1 JSON: expected { session: { usf: 1, turns: [...] } }");
  }
  return parsed as UsfEnvelope;
}

/** Serialize a USF v1 envelope as streaming `.usf.jsonl`. */
export function serializeUsfJsonl(envelope: UsfEnvelope): string {
  const { turns, ...sessionMeta } = envelope.session;
  const header: UsfJsonlHeader = {
    type: "header",
    usf: USF_VERSION,
    ...(envelope.origin ? { origin: envelope.origin } : {}),
    ...(envelope.workspace ? { workspace: envelope.workspace } : {}),
    session: sessionMeta,
    ...(envelope.x_asp_opaque ? { x_asp_opaque: envelope.x_asp_opaque } : {}),
  };
  // Lines are RFC 8785 canonical; lone surrogates are escaped (`\udXXX`) so that
  // truncated real-world text survives losslessly (digests hash them as U+FFFD).
  const jsonl = { loneSurrogates: "escape" } as const;
  const lines: string[] = [jcsCanonicalize(header, jsonl)];
  for (const turn of turns) {
    const row: UsfJsonlTurnLine = { type: "turn", turn };
    lines.push(jcsCanonicalize(row, jsonl));
  }
  const footer: UsfJsonlFooter = {
    type: "footer",
    turn_count: turns.length,
    digest: `sha256:${jcsSha256(envelope)}`,
  };
  lines.push(jcsCanonicalize(footer, jsonl));
  return `${lines.join("\n")}\n`;
}

/** Parse streaming `.usf.jsonl` text back into a `UsfEnvelope` and verify footer digest if present. */
export function parseUsfJsonl(text: string): UsfEnvelope {
  const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (lines.length === 0) throw new Error("empty USF JSONL input");
  let header: UsfJsonlHeader | undefined;
  const turns: UsfTurn[] = [];
  let footer: UsfJsonlFooter | undefined;

  for (let i = 0; i < lines.length; i++) {
    let parsed: JsonRecord;
    try {
      parsed = asRecord(JSON.parse(lines[i]!));
    } catch (error) {
      throw new Error(`malformed USF JSONL line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const kind = parsed.type;
    if (kind === "header") {
      if (header) throw new Error(`duplicate USF JSONL header at line ${i + 1}`);
      header = parsed as unknown as UsfJsonlHeader;
    } else if (kind === "turn") {
      if (!parsed.turn || typeof parsed.turn !== "object") throw new Error(`invalid USF JSONL turn at line ${i + 1}`);
      turns.push(parsed.turn as UsfTurn);
    } else if (kind === "footer") {
      footer = parsed as unknown as UsfJsonlFooter;
    } else {
      throw new Error(`unknown USF JSONL line type "${String(kind)}" at line ${i + 1}`);
    }
  }

  if (!header || header.usf !== USF_VERSION || !header.session) {
    throw new Error("USF JSONL missing valid header with usf: 1");
  }

  const envelope: UsfEnvelope = {
    ...(header.origin ? { origin: header.origin } : {}),
    ...(header.workspace ? { workspace: header.workspace } : {}),
    session: {
      ...header.session,
      usf: USF_VERSION,
      turns,
    },
    ...(header.x_asp_opaque ? { x_asp_opaque: header.x_asp_opaque } : {}),
  };

  if (footer) {
    if (footer.turn_count !== turns.length) {
      throw new Error(`USF JSONL footer turn_count mismatch: expected ${footer.turn_count}, got ${turns.length}`);
    }
    const expected = `sha256:${jcsSha256(envelope)}`;
    if (footer.digest && footer.digest !== expected) {
      throw new Error(`USF JSONL footer digest mismatch: expected ${footer.digest}, computed ${expected}`);
    }
  }

  return envelope;
}

// ---------------------------------------------------------------------------
// ASP Bundle <-> USF v1 bidirectional converter (zero node:* imports)
// ---------------------------------------------------------------------------

export interface AspToUsfOptions {
  readonly profile?: UsfProfile;
  /** Whether to embed `x_asp_opaque` in local mode (default: true). Ignored in published mode. */
  readonly includeOpaque?: boolean;
  readonly title?: string;
}

function extractTitleFromBundle(bundle: SessionBundle): string | undefined {
  for (const ev of bundle.evidence) {
    if (ev.type === "unknown.observed") {
      const p = asRecord(ev.payload);
      const val = asRecord(p.value);
      if (p.nativeType === "entry:custom-title" || p.nativeType === "entry:ai-title") {
        const t = nonEmptyString(val.customTitle ?? val.aiTitle ?? val.title);
        if (t) return t;
      }
      if (p.nativeType === "dimagent.session" && nonEmptyString(val.title)) {
        return nonEmptyString(val.title);
      }
    }
  }
  const firstUser = [...bundle.pivot.messages]
    .sort((a, b) => a.order - b.order)
    .find(m => m.role === "user");
  if (firstUser) {
    const text = firstUser.blocks
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map(b => b.text)
      .join(" ")
      .trim();
    if (text) return text.length > 96 ? `${text.slice(0, 93)}...` : text;
  }
  return undefined;
}

function extractUserContent(blocks: readonly ContentBlock[]): string | readonly UsfContentPart[] {
  if (blocks.length === 1 && blocks[0]!.type === "text") {
    return blocks[0]!.text;
  }
  const parts: UsfContentPart[] = [];
  for (const b of blocks) {
    if (b.type === "text") parts.push({ type: "text", text: b.text });
    else if (b.type === "image") {
      parts.push({
        type: "image",
        mime_type: b.mimeType,
        ...(b.data !== undefined ? { data: b.data } : {}),
        ...(b.uri !== undefined ? { uri: b.uri } : {}),
        ...(b.alt !== undefined ? { alt: b.alt } : {}),
      });
    } else if (b.type === "reference") {
      parts.push({
        type: "reference",
        uri: b.uri,
        ...(b.title !== undefined ? { title: b.title } : {}),
        ...(b.mediaType !== undefined ? { media_type: b.mediaType } : {}),
      });
    } else if (b.type === "error") {
      parts.push({ type: "text", text: `[error] ${b.message}` });
    }
  }
  if (parts.length === 1 && parts[0]!.type === "text") return parts[0]!.text;
  return parts.length > 0 ? parts : "";
}

function modelNameOf(value: unknown): { model?: string; provider?: string } {
  if (typeof value === "string" && value.length > 0) return { model: value };
  const rec = asRecord(value);
  const model = nonEmptyString(rec.modelId ?? rec.id ?? rec.model ?? rec.name);
  const provider = nonEmptyString(rec.provider ?? rec.providerId);
  return { ...(model ? { model } : {}), ...(provider ? { provider } : {}) };
}

/**
 * Convert an ASP `SessionBundle` (`asp-bundle/v1` or `asp-bundle/v2`) to USF v1.
 *
 * - `local` profile (`lt1_`): preserves full `origin`, `cwd`, `thinking.signature`,
 *   `codex.encrypted_reasoning`, inactive/sidechain branches, and `x_asp_opaque` for
 *   100% lossless `ASP -> USF(local) -> ASP` round-trip.
 * - `published` profile (`pt1_`): strips `origin`, `cwd`, `x_asp_opaque`, opaque
 *   signatures/encrypted payloads, and inactive/hidden branches, recomputing sparse parents.
 */
export function aspBundleToUsf(
  bundle: SessionBundle,
  options: AspToUsfOptions = {},
): { readonly envelope: UsfEnvelope; readonly report: ConversionReport } {
  const profile: UsfProfile = options.profile ?? "local";
  const includeOpaque = profile === "local" && (options.includeOpaque ?? true);
  const warnings: string[] = [];

  const sortedMessages = [...bundle.pivot.messages].sort(
    (a, b) => a.order - b.order || compareUtf16CodeUnits(a.id, b.id),
  );
  const toolById = new Map<string, AgentTool>();
  for (const t of bundle.pivot.tools) toolById.set(t.id, t);

  // Extract per-message evidence details (provider, isSidechain, codexItem, etc.)
  const detailsByMessageId = new Map<string, JsonRecord>();
  for (const ev of bundle.evidence) {
    if (ev.type === "message.completed" && ev.correlation?.messageId) {
      const msg = asRecord(asRecord(ev.payload).message);
      detailsByMessageId.set(ev.correlation.messageId, msg);
    }
  }

  // Collect opaque payloads for x_asp_opaque index
  const thinkingSignatures: Array<{ messageId: string; blockIndex: number; signature: string }> = [];
  const encryptedReasonings: Array<{ messageId: string; blockIndex: number; nativeType: string; value: unknown }> = [];
  for (const msg of sortedMessages) {
    msg.blocks.forEach((block, blockIndex) => {
      if (block.type === "thinking" && typeof block.signature === "string" && block.signature.length > 0) {
        thinkingSignatures.push({ messageId: msg.id, blockIndex, signature: block.signature });
      }
      if (block.type === "unknown" && block.nativeType === CODEX_REASONING_TYPE) {
        encryptedReasonings.push({ messageId: msg.id, blockIndex, nativeType: block.nativeType, value: deepClone(block.value) });
      }
    });
  }

  // Extract codex turn_context models/cwds per run
  const runContextByRunId = new Map<string, { cwd?: string; model?: string }>();
  for (const ev of bundle.evidence) {
    if (ev.type === "unknown.observed" && ev.correlation?.runId) {
      const p = asRecord(ev.payload);
      if (p.nativeType === "codex.turn_context") {
        const val = asRecord(p.value);
        runContextByRunId.set(ev.correlation.runId, {
          ...(nonEmptyString(val.cwd) ? { cwd: nonEmptyString(val.cwd) } : {}),
          ...(nonEmptyString(val.model) ? { model: nonEmptyString(val.model) } : {}),
        });
      }
    }
  }

  // Pair tool results by toolCallId from both tool messages and pivot.tools
  const toolResultByCallId = new Map<string, UsfToolResultPayload>();
  for (const msg of sortedMessages) {
    if (msg.role === "tool") {
      const block = msg.blocks.find((b): b is Extract<ContentBlock, { type: "tool-result" }> => b.type === "tool-result");
      const callId = msg.toolCallId ?? block?.toolCallId;
      if (callId) {
        const tool = toolById.get(callId);
        toolResultByCallId.set(callId, {
          content: deepClone(block ? block.content : tool?.result ?? null),
          ...(block?.isError || tool?.isError ? { is_error: true } : {}),
          ...(msg.toolResultId ?? block?.toolResultId ? { tool_result_id: msg.toolResultId ?? block?.toolResultId } : {}),
          ...(msg.createdAt ? { timestamp: msg.createdAt } : {}),
        });
      }
    }
  }
  for (const tool of bundle.pivot.tools) {
    if (!toolResultByCallId.has(tool.id) && tool.result !== undefined) {
      toolResultByCallId.set(tool.id, {
        content: deepClone(tool.result),
        ...(tool.isError ? { is_error: true } : {}),
        ...(tool.toolResultId ? { tool_result_id: tool.toolResultId } : {}),
        ...(tool.updatedAt ? { timestamp: tool.updatedAt } : {}),
      });
    }
  }

  // Group messages by runId in timeline order
  const runOrder: string[] = [];
  const messagesByRun = new Map<string, AgentMessage[]>();
  for (const msg of sortedMessages) {
    const key = msg.runId || "run:default";
    if (!messagesByRun.has(key)) {
      messagesByRun.set(key, []);
      runOrder.push(key);
    }
    messagesByRun.get(key)!.push(msg);
  }

  // Restore USF-native structures (recursive runs / summaries) that a previous
  // `usfToAspBundle` projected into `unknown.observed` evidence (`usf.run`, `usf.summary`).
  const restoredByRun = new Map<string, Array<{ evIndex: number; item: UsfItem; toolCallId?: string }>>();
  const firstEvidenceIndexByRun = new Map<string, number>();
  const firstEvidenceTsByRun = new Map<string, string>();
  const messageEvidenceIndex = new Map<string, number>();
  bundle.evidence.forEach((ev, evIndex) => {
    const corr = ev.correlation;
    if (ev.type === "message.completed" && corr?.messageId && !messageEvidenceIndex.has(corr.messageId)) {
      messageEvidenceIndex.set(corr.messageId, evIndex);
    }
    const runId = corr?.runId;
    if (!runId) return;
    if (!firstEvidenceIndexByRun.has(runId)) {
      firstEvidenceIndexByRun.set(runId, evIndex);
      firstEvidenceTsByRun.set(runId, ev.timestamp);
    }
    if (ev.type !== "unknown.observed") return;
    const p = asRecord(ev.payload);
    const value = asRecord(p.value);
    let restored: UsfItem | undefined;
    if (p.nativeType === "usf.run" && nonEmptyString(value.id) && Array.isArray(value.turns)) {
      const run = rehashRun(deepClone(value) as unknown as UsfRun, "local");
      restored = { type: "run", run, ...(nonEmptyString(ev.timestamp) ? { timestamp: ev.timestamp } : {}) };
    } else if (p.nativeType === "usf.summary" && typeof value.text === "string") {
      restored = deepClone(value) as unknown as UsfSummaryItem;
    } else if (p.nativeType === "usf.run" || p.nativeType === "usf.summary") {
      warnings.push(`ignored malformed ${String(p.nativeType)} evidence ${ev.eventId}`);
    }
    if (!restored) return;
    const list = restoredByRun.get(runId) ?? [];
    list.push({ evIndex, item: restored, ...(nonEmptyString(corr?.toolCallId) ? { toolCallId: corr!.toolCallId! } : {}) });
    restoredByRun.set(runId, list);
  });
  if (restoredByRun.size > 0) {
    for (const runId of restoredByRun.keys()) {
      if (!messagesByRun.has(runId)) {
        messagesByRun.set(runId, []);
        runOrder.push(runId);
      }
    }
    const rank = (runId: string): number => firstEvidenceIndexByRun.get(runId) ?? Number.MAX_SAFE_INTEGER;
    runOrder.sort((a, b) => rank(a) - rank(b));
  }
  const turnDrafts: Array<{
    originalId: string;
    parentOriginalId: string | null;
    cwd?: string;
    state?: UsfTurnState;
    timestamp?: string;
    duration_ms?: number;
    items: readonly UsfItem[];
  }> = [];

  const inlinedResultCallIds = new Set<string>();
  let previousRunId: string | null = null;

  for (const runId of runOrder) {
    const msgs = messagesByRun.get(runId)!;
    const runCtx = runContextByRunId.get(runId);
    const items: UsfItem[] = [];
    const sidechainMsgs: AgentMessage[] = [];
    const mainMsgs: AgentMessage[] = [];

    for (const m of msgs) {
      const evMsg = detailsByMessageId.get(m.id);
      const details = asRecord(evMsg?.details);
      if (details.isSidechain === true) sidechainMsgs.push(m);
      else mainMsgs.push(m);
    }

    const convertMessageListToItems = (list: readonly AgentMessage[]): UsfItem[] => {
      const out: UsfItem[] = [];
      let i = 0;
      while (i < list.length) {
        const msg = list[i]!;
        if (msg.role === "system") {
          const text = msg.blocks
            .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
            .map(b => b.text)
            .join("\n");
          out.push({
            type: "system",
            category: "instruction",
            text,
            ...(msg.createdAt ? { timestamp: msg.createdAt } : {}),
          });
          i += 1;
          continue;
        }
        if (msg.role === "user") {
          out.push({
            type: "user",
            id: msg.id,
            content: extractUserContent(msg.blocks),
            ...(msg.createdAt ? { timestamp: msg.createdAt } : {}),
          });
          i += 1;
          continue;
        }
        if (msg.role === "tool") {
          const callId = msg.toolCallId ?? msg.blocks.find(b => b.type === "tool-result")?.toolCallId;
          // If this tool result was already inlined into a preceding assistant tool_call, skip duplicating it.
          if (callId && inlinedResultCallIds.has(callId)) {
            i += 1;
            continue;
          }
          const block = msg.blocks.find((b): b is Extract<ContentBlock, { type: "tool-result" }> => b.type === "tool-result");
          const tool = callId ? toolById.get(callId) : undefined;
          out.push({
            type: "tool_result",
            tool_call_id: callId ?? msg.id,
            ...(tool?.name && tool.name !== "unknown" ? { tool_name: tool.name } : {}),
            content: deepClone(block ? block.content : tool?.result ?? null),
            ...(block?.isError || tool?.isError ? { is_error: true } : {}),
            ...(msg.createdAt ? { timestamp: msg.createdAt } : {}),
          });
          i += 1;
          continue;
        }
        if (msg.role === "assistant") {
          // Aggregate consecutive split assistant messages (e.g. Codex reasoning + text + function_call)
          // into a single USF assistant item representing one LLM call.
          const group: AgentMessage[] = [msg];
          while (i + 1 < list.length && list[i + 1]!.role === "assistant") {
            const next = list[i + 1]!;
            const curEv = detailsByMessageId.get(group[group.length - 1]!.id);
            const nextEv = detailsByMessageId.get(next.id);
            const curCodex = asRecord(curEv?.details).codexItem;
            const nextCodex = asRecord(nextEv?.details).codexItem;
            const isCodexSplit = curCodex !== undefined || nextCodex !== undefined;
            if (!isCodexSplit) break;
            group.push(next);
            i += 1;
          }
          const parts: UsfAssistantPart[] = [];
          let model: string | undefined = runCtx?.model;
          let provider: string | undefined;
          let stopReason: string | undefined;
          let usage: UsfUsage | undefined;

          for (const gm of group) {
            const mInfo = modelNameOf(gm.model);
            if (mInfo.model) model = mInfo.model;
            if (mInfo.provider) provider = mInfo.provider;
            const evMsg = detailsByMessageId.get(gm.id);
            if (!provider && nonEmptyString(evMsg?.provider)) provider = nonEmptyString(evMsg?.provider);
            if (nonEmptyString(gm.stopReason)) stopReason = nonEmptyString(gm.stopReason);
            if (gm.usage !== undefined) usage = normalizeUsage(gm.usage, warnings) ?? usage;

            const encryptedBlock = gm.blocks.find(
              (b): b is Extract<ContentBlock, { type: "unknown" }> =>
                b.type === "unknown" && b.nativeType === CODEX_REASONING_TYPE,
            );
            const encryptedPayload = encryptedBlock ? asRecord(encryptedBlock.value) : undefined;
            const encryptedStr = nonEmptyString(encryptedPayload?.encrypted_content);
            let attachedEncrypted = false;

            for (const block of gm.blocks) {
              if (block.type === "text") {
                parts.push({ type: "text", text: block.text });
              } else if (block.type === "thinking") {
                parts.push({
                  type: "reasoning",
                  text: block.text,
                  ...(block.signature ? { signature: block.signature } : {}),
                  ...(encryptedStr && !attachedEncrypted ? { encrypted_content: encryptedStr } : {}),
                });
                if (encryptedStr) attachedEncrypted = true;
              } else if (block.type === "tool-call") {
                const encodedArgs = encodeUsfToolArguments(block.arguments);
                const paired = toolResultByCallId.get(block.toolCallId);
                if (paired) inlinedResultCallIds.add(block.toolCallId);
                parts.push({
                  type: "tool_call",
                  id: block.toolCallId,
                  name: block.name,
                  arguments: encodedArgs.arguments,
                  ...(encodedArgs.raw ? { raw: true } : {}),
                  ...(paired ? { result: paired } : {}),
                });
              } else if (block.type === "unknown" && block.nativeType === CODEX_REASONING_TYPE) {
                if (!attachedEncrypted && encryptedStr) {
                  parts.push({
                    type: "reasoning",
                    text: "",
                    encrypted_content: encryptedStr,
                  });
                  attachedEncrypted = true;
                }
              }
            }
          }

          out.push({
            type: "assistant",
            id: group[0]!.id,
            ...(model ? { model } : {}),
            ...(provider ? { provider } : {}),
            ...(stopReason ? { stop_reason: stopReason } : {}),
            ...(usage ? { usage } : {}),
            ...(group[0]!.createdAt ? { timestamp: group[0]!.createdAt } : {}),
            parts,
          });
          i += 1;
          continue;
        }

        // Unknown/custom role -> preserve as system notice
        const rawText = msg.blocks
          .map(b => (b.type === "text" ? b.text : JSON.stringify(b)))
          .join("\n");
        out.push({
          type: "system",
          category: "notice",
          text: rawText,
          ...(msg.createdAt ? { timestamp: msg.createdAt } : {}),
          data: { originalRole: msg.role, messageId: msg.id },
        });
        i += 1;
      }
      return out;
    };

    const restored = restoredByRun.get(runId) ?? [];
    if (restored.length === 0) {
      items.push(...convertMessageListToItems(mainMsgs));
    } else {
      // Interleave positional run/summary items at their original evidence position.
      let cursor = 0;
      for (const entry of restored) {
        if (entry.toolCallId) continue;
        let end = cursor;
        while (end < mainMsgs.length && (messageEvidenceIndex.get(mainMsgs[end]!.id) ?? -1) < entry.evIndex) end += 1;
        items.push(...convertMessageListToItems(mainMsgs.slice(cursor, end)));
        cursor = end;
        items.push(entry.item);
      }
      items.push(...convertMessageListToItems(mainMsgs.slice(cursor)));
      // Re-attach tool-call scoped runs onto their originating tool_call part.
      for (const entry of restored) {
        if (!entry.toolCallId || entry.item.type !== "run") continue;
        const run = entry.item.run;
        let attachedToCall = false;
        for (let idx = 0; idx < items.length && !attachedToCall; idx++) {
          const it = items[idx]!;
          if (it.type !== "assistant") continue;
          const partIdx = it.parts.findIndex(p => p.type === "tool_call" && p.id === entry.toolCallId);
          if (partIdx < 0) continue;
          const target = it.parts[partIdx] as UsfToolCallPart;
          const newParts = [...it.parts];
          newParts[partIdx] = { ...target, runs: [...(target.runs ?? []), run] };
          items[idx] = { ...it, parts: newParts };
          attachedToCall = true;
        }
        if (!attachedToCall) items.push(entry.item);
      }
    }

    if (sidechainMsgs.length > 0) {
      const subItems = convertMessageListToItems(sidechainMsgs);
      const subStart = sidechainMsgs[0]!.createdAt;
      const subEnd = sidechainMsgs[sidechainMsgs.length - 1]!.updatedAt;
      const subDuration = Math.max(0, Date.parse(subEnd) - Date.parse(subStart));
      const { turns: subTurns } = finalizeTurns(
        [
          {
            originalId: `${runId}:sidechain:0`,
            parentOriginalId: null,
            cwd: runCtx?.cwd ?? bundle.pivot.cwd,
            timestamp: subStart,
            ...(Number.isFinite(subDuration) ? { duration_ms: subDuration } : {}),
            items: subItems,
          },
        ],
        "local",
      );
      const subRun: UsfRun = {
        id: `subrun:${runId}`,
        kind: "subagent",
        name: "sidechain",
        status: "completed",
        started_at: subStart,
        completed_at: subEnd,
        ...(Number.isFinite(subDuration) ? { duration_ms: subDuration } : {}),
        turns: subTurns,
      };
      // Attach subagent run to last tool_call if present, otherwise emit UsfRunItem
      let attached = false;
      for (let idx = items.length - 1; idx >= 0; idx--) {
        const it = items[idx]!;
        if (it.type === "assistant") {
          const lastToolIdx = [...it.parts].map((p, k) => (p.type === "tool_call" ? k : -1)).filter(k => k >= 0).at(-1);
          if (lastToolIdx !== undefined) {
            const target = it.parts[lastToolIdx] as UsfToolCallPart;
            const updatedPart: UsfToolCallPart = {
              ...target,
              runs: [...(target.runs ?? []), { ...subRun, parent_tool_call_id: target.id }],
            };
            const newParts = [...it.parts];
            newParts[lastToolIdx] = updatedPart;
            items[idx] = { ...it, parts: newParts };
            attached = true;
            break;
          }
        }
      }
      if (!attached) {
        items.push({ type: "run", run: subRun, timestamp: subStart });
      }
    }

    const turnStartTs = msgs[0]?.createdAt ?? firstEvidenceTsByRun.get(runId) ?? bundle.createdAt;
    const startMs = Date.parse(turnStartTs);
    const endMs = Date.parse(msgs.length > 0 ? msgs[msgs.length - 1]!.updatedAt : turnStartTs);
    const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : undefined;

    turnDrafts.push({
      originalId: runId,
      parentOriginalId: previousRunId,
      cwd: runCtx?.cwd ?? bundle.pivot.cwd,
      timestamp: turnStartTs,
      ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      items,
    });
    previousRunId = runId;
  }

  // Fallback when bundle has tools without message entities (e.g. Kimi/DeepSeek archive-only)
  if (turnDrafts.length === 0 && bundle.pivot.tools.length > 0) {
    const parts: UsfAssistantPart[] = bundle.pivot.tools.map(t => {
      const encoded = encodeUsfToolArguments(t.arguments);
      return {
        type: "tool_call",
        id: t.id,
        name: t.name,
        arguments: encoded.arguments,
        ...(encoded.raw ? { raw: true } : {}),
        ...(t.result !== undefined
          ? { result: { content: deepClone(t.result), ...(t.isError ? { is_error: true } : {}), timestamp: t.updatedAt } }
          : {}),
      };
    });
    turnDrafts.push({
      originalId: "run:tools-only",
      parentOriginalId: null,
      cwd: bundle.pivot.cwd,
      timestamp: bundle.createdAt,
      items: [{ type: "assistant", timestamp: bundle.createdAt, parts }],
    });
  }

  const { turns: localTurns } = finalizeTurns(turnDrafts, "local");
  const lastTimestamp =
    bundle.evidence.length > 0 ? bundle.evidence[bundle.evidence.length - 1]!.timestamp : bundle.createdAt;
  const title = options.title ?? extractTitleFromBundle(bundle);

  const localEnvelope: UsfEnvelope = {
    origin: {
      ...(bundle.native.sourceSha256 ? { source_sha256: bundle.native.sourceSha256 } : {}),
      harness_session_id: bundle.native.sessionId,
      captured_at: bundle.createdAt,
    },
    ...(bundle.pivot.cwd ? { workspace: { cwd: bundle.pivot.cwd } } : {}),
    session: {
      usf: USF_VERSION,
      id: bundle.pivot.nativeSessionId,
      harness: {
        name: bundle.native.harness,
        ...(bundle.provenance?.adapter.version ? { version: bundle.provenance.adapter.version } : {}),
      },
      ...(title ? { title } : {}),
      created_at: bundle.createdAt,
      updated_at: lastTimestamp,
      turns: localTurns,
    },
    ...(includeOpaque
      ? {
          x_asp_opaque: {
            schema: "asp-opaque/v1",
            bundleVersion: bundle.version,
            native: {
              harness: bundle.native.harness,
              sessionId: bundle.native.sessionId,
              ...(bundle.native.sourceSha256 ? { sourceSha256: bundle.native.sourceSha256 } : {}),
            },
            createdAt: bundle.createdAt,
            ...(bundle.provenance ? { provenance: deepClone(bundle.provenance) } : {}),
            ...(thinkingSignatures.length > 0 ? { thinkingSignatures } : {}),
            ...(encryptedReasonings.length > 0 ? { encryptedReasonings } : {}),
            evidence: deepClone(bundle.evidence),
            fidelity: deepClone(bundle.fidelity),
            loss: [...bundle.loss],
            pivotMeta: {
              id: bundle.pivot.id,
              epoch: bundle.pivot.epoch,
              status: bundle.pivot.status,
              degradedReasons: [...bundle.pivot.degradedReasons],
              capabilities: deepClone(bundle.pivot.capabilities),
            },
          },
        }
      : {}),
  };

  if (profile === "published") {
    const pub = publishUsfEnvelope(localEnvelope);
    return {
      envelope: pub.envelope,
      report: {
        ...pub.report,
        from: "asp",
        to: "usf(published)",
        warnings: [...warnings, ...pub.report.warnings],
      },
    };
  }

  return {
    envelope: localEnvelope,
    report: {
      from: "asp",
      to: "usf(local)",
      lossless: includeOpaque,
      droppedFields: includeOpaque ? [] : ["evidence", "provenance"],
      strippedOpaquePayloads: [],
      warnings,
    },
  };
}

// ---------------------------------------------------------------------------
// Browser-safe ASP bundle builder (mirrors bundle.ts canonicalJson + sha256)
// ---------------------------------------------------------------------------

function canonicalBundleValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalBundleValue);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as JsonRecord)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => compareUtf16CodeUnits(a, b))
      .map(([k, v]) => [k, canonicalBundleValue(v)]);
    return Object.fromEntries(entries);
  }
  return value;
}

export function canonicalBundleJson(value: unknown): string {
  return JSON.stringify(canonicalBundleValue(value));
}

function stableAspId(parts: unknown[]): string {
  const stableStr = (val: unknown): string => {
    if (Array.isArray(val)) return `[${val.map(stableStr).join(",")}]`;
    if (val && typeof val === "object") {
      return `{${Object.entries(val as JsonRecord)
        .sort(([a], [b]) => compareUtf16CodeUnits(a, b))
        .map(([k, v]) => `${JSON.stringify(k)}:${stableStr(v)}`)
        .join(",")}}`;
    }
    if (val === undefined) return "undefined";
    return JSON.stringify(val);
  };
  return sha256Hex(stableStr(parts)).slice(0, 32);
}

function normalizeContentBlock(item: unknown): ContentBlock {
  if (typeof item === "string") return { type: "text", text: item };
  const b = asRecord(item);
  const type = typeof b.type === "string" ? b.type : "unknown";
  if (type === "text" && typeof b.text === "string") return { type: "text", text: b.text };
  if ((type === "thinking" || type === "reasoning") && typeof (b.thinking ?? b.text) === "string") {
    return {
      type: "thinking",
      text: String(b.thinking ?? b.text),
      ...(typeof b.signature === "string" ? { signature: b.signature } : {}),
    };
  }
  if (["toolCall", "tool-call", "tool_use"].includes(type) && typeof (b.id ?? b.toolCallId) === "string") {
    return {
      type: "tool-call",
      toolCallId: String(b.id ?? b.toolCallId),
      name: String(b.name ?? b.toolName ?? "unknown"),
      arguments: b.arguments ?? b.args ?? b.input ?? null,
    };
  }
  if (["toolResult", "tool-result", "tool_result"].includes(type) && typeof (b.toolCallId ?? b.tool_use_id) === "string") {
    const cid = String(b.toolCallId ?? b.tool_use_id);
    return {
      type: "tool-result",
      toolCallId: cid,
      toolResultId: String(b.toolResultId ?? b.id ?? `result:${cid}`),
      content: b.content ?? b.result ?? null,
      isError: Boolean(b.isError),
    };
  }
  if (type === "image" || type === "image_url") {
    return {
      type: "image",
      mimeType: String(b.mimeType ?? b.media_type ?? "application/octet-stream"),
      ...(typeof b.data === "string" ? { data: b.data } : {}),
      ...(typeof (b.uri ?? b.url) === "string" ? { uri: String(b.uri ?? b.url) } : {}),
      ...(typeof b.alt === "string" ? { alt: b.alt } : {}),
    };
  }
  if (type === "reference" && typeof (b.uri ?? b.url) === "string") {
    return {
      type: "reference",
      uri: String(b.uri ?? b.url),
      ...(typeof b.title === "string" ? { title: b.title } : {}),
    };
  }
  if (type === "error") return { type: "error", message: String(b.message ?? "unknown error"), detail: item };
  if (type === "unknown" && typeof b.nativeType === "string" && Object.prototype.hasOwnProperty.call(b, "value")) {
    return item as ContentBlock;
  }
  return { type: "unknown", nativeType: type, value: item };
}

function buildBrowserSafeSnapshot(input: {
  readonly agentSessionId: string;
  readonly nativeSessionId: string;
  readonly cwd?: string;
  readonly evidence: readonly AgentEventEnvelope[];
  readonly pivotMeta?: UsfAspOpaqueEnvelope["pivotMeta"];
}): AgentSessionSnapshot {
  const { evidence } = input;
  const runMap = new Map<string, AgentEventEnvelope[]>();
  const turnMap = new Map<string, AgentEventEnvelope[]>();
  const msgMap = new Map<string, AgentEventEnvelope[]>();
  const toolMap = new Map<string, AgentEventEnvelope[]>();

  for (const ev of evidence) {
    const c = ev.correlation ?? {};
    if (ev.type.startsWith("run.") && c.runId) {
      const l = runMap.get(c.runId) ?? [];
      l.push(ev);
      runMap.set(c.runId, l);
    } else if (ev.type.startsWith("turn.") && c.turnId) {
      const l = turnMap.get(c.turnId) ?? [];
      l.push(ev);
      turnMap.set(c.turnId, l);
    } else if (ev.type.startsWith("message.") && c.messageId) {
      const l = msgMap.get(c.messageId) ?? [];
      l.push(ev);
      msgMap.set(c.messageId, l);
    } else if (ev.type.startsWith("tool.") && c.toolCallId) {
      const l = toolMap.get(c.toolCallId) ?? [];
      l.push(ev);
      toolMap.set(c.toolCallId, l);
    }
  }

  const makeProv = (events: readonly AgentEventEnvelope[]): ProvenanceSummary => {
    const last = events[events.length - 1]!;
    const ids = [...new Set(events.map(e => e.eventId))].sort(compareUtf16CodeUnits);
    return {
      sourceEventIds: ids,
      layer: last.source.layer,
      adapter: last.source.adapter,
      authenticated: last.source.authenticated,
      observationCount: ids.length,
    };
  };

  const messages: AgentMessage[] = [...msgMap.entries()].map(([id, events]) => {
    const sorted = [...events].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || compareUtf16CodeUnits(a.eventId, b.eventId));
    const latest = sorted[sorted.length - 1]!;
    const earliest = sorted[0]!;
    const p = asRecord(latest.payload);
    const m = asRecord(p.message);
    const rawRole = String(m.role ?? "unknown");
    const role: AgentMessage["role"] =
      rawRole === "toolResult"
        ? "tool"
        : rawRole === "system" || rawRole === "user" || rawRole === "assistant" || rawRole === "tool"
          ? rawRole
          : "unknown";
    const content = m.content;
    let blocks: ContentBlock[] = Array.isArray(content)
      ? content.map(normalizeContentBlock)
      : typeof content === "string"
        ? [{ type: "text", text: content }]
        : [];
    const toolCallId = nonEmptyString(latest.correlation?.toolCallId ?? m.toolCallId);
    const toolResultId = nonEmptyString(latest.correlation?.toolResultId ?? m.toolResultId) ?? (toolCallId ? `result:${toolCallId}` : undefined);
    if (role === "tool" && toolCallId && toolResultId && !blocks.some(b => b.type === "tool-result")) {
      blocks = [{ type: "tool-result", toolCallId, toolResultId, content: content ?? null, isError: Boolean(m.isError) }];
    }
    const order = typeof p.messageIndex === "number" ? p.messageIndex : Date.parse(latest.timestamp);
    return {
      id,
      runId: latest.correlation?.runId ?? "",
      ...(latest.correlation?.turnId ? { turnId: latest.correlation.turnId } : {}),
      ...(latest.correlation?.parentId ? { parentId: latest.correlation.parentId } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolResultId ? { toolResultId } : {}),
      order,
      role,
      state: (typeof p.state === "string" ? p.state : "completed") as EntityState,
      revision: Math.max(...events.map(e => e.entityRevision ?? 1)),
      blocks,
      createdAt: earliest.timestamp,
      updatedAt: latest.timestamp,
      ...(m.model !== undefined ? { model: m.model } : {}),
      ...(m.thinking !== undefined ? { thinking: m.thinking } : {}),
      ...(m.usage !== undefined ? { usage: m.usage } : {}),
      ...(m.stopReason !== undefined ? { stopReason: m.stopReason } : {}),
      ...(m.error !== undefined ? { error: m.error } : {}),
      provenance: makeProv(events),
    };
  });

  const tools: AgentTool[] = [...toolMap.entries()].map(([id, events]) => {
    const sorted = [...events].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || compareUtf16CodeUnits(a.eventId, b.eventId));
    const latest = sorted[sorted.length - 1]!;
    const earliest = sorted[0]!;
    const p = asRecord(latest.payload);
    return {
      id,
      runId: latest.correlation?.runId ?? "",
      ...(latest.correlation?.turnId ? { turnId: latest.correlation.turnId } : {}),
      ...(latest.correlation?.messageId ? { parentMessageId: latest.correlation.messageId } : {}),
      ...(latest.correlation?.toolResultId ? { toolResultId: latest.correlation.toolResultId } : {}),
      order: typeof p.toolIndex === "number" ? p.toolIndex : Date.parse(latest.timestamp),
      name: String(p.toolName ?? "unknown"),
      state: (typeof p.state === "string" ? p.state : p.isError ? "failed" : "completed") as EntityState,
      revision: Math.max(...events.map(e => e.entityRevision ?? 1)),
      arguments: p.args ?? null,
      ...(p.partialResult !== undefined ? { partialResult: p.partialResult } : {}),
      ...(p.result !== undefined ? { result: p.result } : {}),
      ...(p.isError !== undefined ? { isError: Boolean(p.isError) } : {}),
      createdAt: earliest.timestamp,
      updatedAt: latest.timestamp,
      provenance: makeProv(events),
    };
  });

  const turns: AgentTurn[] = [...turnMap.entries()].map(([id, events]) => {
    const sorted = [...events].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || compareUtf16CodeUnits(a.eventId, b.eventId));
    const first = sorted[0]!;
    const terminal = sorted.filter(e => e.type === "turn.completed").at(-1);
    const p = terminal ? asRecord(terminal.payload) : asRecord(first.payload);
    return {
      id,
      runId: first.correlation?.runId ?? "",
      ...(typeof p.turnIndex === "number" ? { index: p.turnIndex } : {}),
      state: (terminal ? String(p.state ?? "completed") : "running") as EntityState,
      revision: Math.max(...events.map(e => e.entityRevision ?? 1)),
      messageIds: messages.filter(m => m.turnId === id).sort((a, b) => a.order - b.order || compareUtf16CodeUnits(a.id, b.id)).map(m => m.id),
      toolCallIds: tools.filter(t => t.turnId === id).sort((a, b) => a.order - b.order || compareUtf16CodeUnits(a.id, b.id)).map(t => t.id),
      startedAt: first.timestamp,
      ...(terminal ? { completedAt: terminal.timestamp } : {}),
      provenance: makeProv(events),
    };
  });

  const runs: AgentRun[] = [...runMap.entries()].map(([id, events]) => {
    const sorted = [...events].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || compareUtf16CodeUnits(a.eventId, b.eventId));
    const first = sorted[0]!;
    const terminal = sorted.filter(e => e.type === "run.settled").at(-1);
    const p = terminal ? asRecord(terminal.payload) : {};
    return {
      id,
      state: (terminal ? String(p.state ?? "completed") : "running") as EntityState,
      revision: Math.max(...events.map(e => e.entityRevision ?? 1)),
      turnIds: turns.filter(t => t.runId === id).sort((a, b) => (a.index ?? 0) - (b.index ?? 0) || compareUtf16CodeUnits(a.id, b.id)).map(t => t.id),
      messageIds: messages.filter(m => m.runId === id).sort((a, b) => a.order - b.order || compareUtf16CodeUnits(a.id, b.id)).map(m => m.id),
      toolCallIds: tools.filter(t => t.runId === id).sort((a, b) => a.order - b.order || compareUtf16CodeUnits(a.id, b.id)).map(t => t.id),
      startedAt: first.timestamp,
      ...(terminal ? { completedAt: terminal.timestamp } : {}),
      provenance: makeProv(events),
    };
  });

  const readOnlyReason = "imported archive; control plane unavailable";
  const defaultCapabilities: AgentCapability[] = [
    ...(["read.messages", "read.tools", "read.status"] as const).map(name => ({
      name,
      available: true,
      authority: "advisory" as const,
      reason: readOnlyReason,
    })),
    ...(["send.user-message", "send.steer", "send.follow-up", "abort", "approval.resolve"] as const).map(name => ({
      name,
      available: false,
      authority: "unavailable" as const,
      reason: readOnlyReason,
    })),
  ];

  const epoch = input.pivotMeta?.epoch ?? `import:${stableAspId([input.nativeSessionId, evidence.map(e => e.eventId).join(",")])}`;

  return {
    schemaVersion: "1.0",
    id: input.pivotMeta?.id ?? input.agentSessionId,
    nativeSessionId: input.nativeSessionId,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    epoch,
    revision: evidence.length,
    seq: evidence.length - 1,
    nextSeq: evidence.length,
    status: input.pivotMeta?.status ?? "exited",
    degradedReasons: input.pivotMeta?.degradedReasons ?? [readOnlyReason],
    capabilities: input.pivotMeta?.capabilities ?? defaultCapabilities,
    runs,
    turns,
    messages,
    tools,
    pendingActions: [],
  };
}

/**
 * Convert a USF v1 envelope (local or published) back into an integrity-verified `SessionBundle` (`asp-bundle/v2`).
 *
 * When `x_asp_opaque` (`asp-opaque/v1`) is present (local round-trip), reconstructs the exact
 * ASP bundle with 100% lossless preservation of `thinking.signature`, `codex.encrypted_reasoning`,
 * `evidence`, and `provenance`.
 */
export function usfToAspBundle(envelope: UsfEnvelope): { readonly bundle: SessionBundle; readonly report: ConversionReport } {
  const opaque = envelope.x_asp_opaque;
  if (opaque && opaque.schema === "asp-opaque/v1" && Array.isArray(opaque.evidence) && opaque.evidence.length > 0) {
    const evidence = deepClone(opaque.evidence);
    const agentSessionId =
      opaque.pivotMeta?.id ??
      evidence[0]?.correlation?.agentSessionId ??
      `as:${stableAspId([opaque.native.sessionId])}`;
    const pivot = buildBrowserSafeSnapshot({
      agentSessionId,
      nativeSessionId: opaque.native.sessionId,
      cwd: envelope.workspace?.cwd,
      evidence,
      pivotMeta: opaque.pivotMeta,
    });
    const sourceBytes = utf8Encode(jcsCanonicalize(envelope, { loneSurrogates: "replace" }));
    const provenance: SourceProvenance = opaque.provenance
      ? deepClone(opaque.provenance)
      : {
          nativeFormat: opaque.native.harness,
          sources: [
            {
              logicalPath: "session.usf.json",
              role: "usf-envelope",
              size: sourceBytes.byteLength,
              sha256: sha256Hex(sourceBytes),
              captureMode: "generated-snapshot",
            },
          ],
          adapter: { id: "usl-convert/usf", version: "0.3.0-alpha.0", revision: "asp-bundle/v2" },
        };
    const unsigned: SessionBundle = {
      format: "asp-bundle",
      version: 2,
      createdAt: opaque.createdAt,
      native: {
        harness: opaque.native.harness,
        sessionId: opaque.native.sessionId,
        ...(opaque.native.sourceSha256 ? { sourceSha256: opaque.native.sourceSha256 } : {}),
      },
      provenance,
      pivot,
      evidence,
      fidelity: opaque.fidelity ? deepClone(opaque.fidelity) : [],
      loss: opaque.loss ? [...opaque.loss] : [],
    };
    const bundle: SessionBundle = {
      ...unsigned,
      integrity: {
        algorithm: "sha256",
        canonicalization: "canonical-json/v1",
        digest: sha256Hex(canonicalBundleJson(unsigned)),
      },
    };
    return {
      bundle,
      report: {
        from: "usf(local)",
        to: "asp",
        lossless: true,
        droppedFields: [],
        strippedOpaquePayloads: [],
        warnings: [],
      },
    };
  }

  // Canonical reconstruction path (no x_asp_opaque: e.g. published USF or external USF v1)
  const session = envelope.session;
  const harnessName = KNOWN_HARNESSES.has(session.harness.name) ? (session.harness.name as Harness) : "usf";
  const sessionId = session.id || "usf-session";
  const agentSessionId = `as:${stableAspId([sessionId])}`;
  const rawCanonical = jcsCanonicalize(envelope, { loneSurrogates: "replace" });
  const rawBytes = utf8Encode(rawCanonical);
  const sourceDigest = sha256Hex(rawBytes);
  const generation = `import:${sourceDigest}`;

  const events: AgentEventEnvelope[] = [];
  const emit = (
    type: AgentSessionEventType,
    payload: unknown,
    opts: {
      timestamp?: string;
      nativeEventId?: string;
      correlation?: AgentEventEnvelope["correlation"];
      entityRevision?: number;
    } = {},
  ): void => {
    const nativeEventId = opts.nativeEventId ?? `${type}:${events.length}`;
    const eventId = `im:${stableAspId([sessionId, nativeEventId, type])}`;
    events.push({
      schemaVersion: "1.0",
      eventId,
      type,
      sessionId,
      timestamp: isoOrUndefined(opts.timestamp) ?? isoOrUndefined(session.created_at) ?? new Date(0).toISOString(),
      ...(opts.entityRevision !== undefined ? { entityRevision: opts.entityRevision } : {}),
      source: {
        layer: "L1",
        adapter: "usl-convert/usf",
        authenticated: false,
        generation,
        ...(opts.nativeEventId ? { nativeEventId: opts.nativeEventId } : {}),
      },
      authority: "authoritative",
      confidence: 1,
      ...(opts.correlation ? { correlation: opts.correlation } : {}),
      payload,
    });
  };

  const baseTs = isoOrUndefined(session.created_at) ?? isoOrUndefined(session.turns[0]?.timestamp) ?? new Date(0).toISOString();
  const cwd = envelope.workspace?.cwd ?? session.turns.find(t => t.cwd)?.cwd;
  emit(
    "session.started",
    { reason: "import", ...(cwd ? { cwd } : {}) },
    { nativeEventId: sessionId, timestamp: baseTs, correlation: { agentSessionId } },
  );

  let messageIndex = 0;
  let toolIndex = 0;

  const emitTurnList = (turns: readonly UsfTurn[], parentRunId?: string): void => {
    for (let tIdx = 0; tIdx < turns.length; tIdx++) {
      const turn = turns[tIdx]!;
      const runId = parentRunId ? `${parentRunId}:sub:${tIdx}` : `run:usf:${turn.id}`;
      const turnId = `turn:${runId}:0`;
      const turnTs = isoOrUndefined(turn.timestamp) ?? baseTs;

      emit("run.started", { state: "running" }, { nativeEventId: `${turn.id}:run:start`, timestamp: turnTs, correlation: { runId }, entityRevision: 1 });
      emit("turn.started", { turnIndex: tIdx, state: "running" }, { nativeEventId: `${turn.id}:turn:start`, timestamp: turnTs, correlation: { runId, turnId }, entityRevision: 1 });

      for (let iIdx = 0; iIdx < turn.items.length; iIdx++) {
        const item = turn.items[iIdx]!;
        const itemTs = isoOrUndefined("timestamp" in item ? item.timestamp : undefined) ?? turnTs;

        if (item.type === "system") {
          const messageId = `message:${sessionId}:${turn.id}:${iIdx}`;
          emit(
            "message.completed",
            { message: { role: "system", content: [{ type: "text", text: item.text }], details: { category: item.category, ...(item.data ? { data: item.data } : {}) }, timestamp: itemTs }, messageIndex: messageIndex++, state: "completed" },
            { nativeEventId: `${turn.id}:item:${iIdx}`, timestamp: itemTs, correlation: { runId, turnId, messageId }, entityRevision: 1 },
          );
          continue;
        }

        if (item.type === "user") {
          const messageId = item.id ?? `message:${sessionId}:${turn.id}:${iIdx}`;
          const contentBlocks =
            typeof item.content === "string"
              ? [{ type: "text", text: item.content }]
              : item.content.map(part => {
                  if (part.type === "text") return { type: "text", text: part.text };
                  if (part.type === "image") {
                    return {
                      type: "image",
                      mimeType: part.mime_type,
                      ...(part.data !== undefined ? { data: part.data } : {}),
                      ...(part.uri !== undefined ? { uri: part.uri } : {}),
                      ...(part.alt !== undefined ? { alt: part.alt } : {}),
                    };
                  }
                  return {
                    type: "reference",
                    uri: part.uri,
                    ...(part.title !== undefined ? { title: part.title } : {}),
                    ...(part.media_type !== undefined ? { mediaType: part.media_type } : {}),
                  };
                });
          emit(
            "message.completed",
            { message: { role: "user", content: contentBlocks, timestamp: itemTs }, messageIndex: messageIndex++, state: "completed" },
            { nativeEventId: `${turn.id}:item:${iIdx}`, timestamp: itemTs, correlation: { runId, turnId, messageId }, entityRevision: 1 },
          );
          continue;
        }

        if (item.type === "assistant") {
          const messageId = item.id ?? `message:${sessionId}:${turn.id}:${iIdx}`;
          const blocks: Record<string, unknown>[] = [];
          const inlineToolResults: Array<{ call: UsfToolCallPart; result: UsfToolResultPayload }> = [];
          const nestedRuns: Array<{ run: UsfRun; toolCallId: string }> = [];

          for (const part of item.parts) {
            if (part.type === "text") {
              blocks.push({ type: "text", text: part.text });
            } else if (part.type === "reasoning") {
              blocks.push({
                type: "thinking",
                text: part.text,
                ...(part.signature ? { signature: part.signature } : {}),
              });
              if (part.encrypted_content) {
                blocks.push({
                  type: "unknown",
                  nativeType: CODEX_REASONING_TYPE,
                  value: {
                    summary: part.text ? [{ type: "summary_text", text: part.text }] : [],
                    content: null,
                    encrypted_content: part.encrypted_content,
                  },
                });
              }
            } else if (part.type === "tool_call") {
              blocks.push({
                type: "tool-call",
                toolCallId: part.id,
                name: part.name,
                arguments: part.arguments,
              });
              if (part.result) inlineToolResults.push({ call: part, result: part.result });
              if (part.runs) nestedRuns.push(...part.runs.map(run => ({ run, toolCallId: part.id })));
            }
          }

          emit(
            "message.completed",
            {
              message: {
                role: "assistant",
                content: blocks,
                ...(item.model ? { model: item.model } : {}),
                ...(item.provider ? { provider: item.provider } : {}),
                ...(item.stop_reason ? { stopReason: item.stop_reason } : {}),
                ...(item.usage ? { usage: item.usage } : {}),
                timestamp: itemTs,
              },
              messageIndex: messageIndex++,
              state: "completed",
            },
            { nativeEventId: `${turn.id}:item:${iIdx}`, timestamp: itemTs, correlation: { runId, turnId, messageId }, entityRevision: 1 },
          );

          for (const { call, result } of inlineToolResults) {
            const trId = result.tool_result_id ?? `result:${call.id}`;
            const trMsgId = `message:${sessionId}:${turn.id}:tr:${call.id}`;
            const trTs = isoOrUndefined(result.timestamp) ?? itemTs;
            const isError = result.is_error === true;
            const corr = { runId, turnId, messageId: trMsgId, toolCallId: call.id, toolResultId: trId };
            emit(
              "message.completed",
              {
                message: {
                  role: "tool",
                  content: [{ type: "tool-result", toolCallId: call.id, toolResultId: trId, content: result.content, isError }],
                  toolCallId: call.id,
                  toolResultId: trId,
                  toolName: call.name,
                  timestamp: trTs,
                },
                messageIndex: messageIndex++,
                state: "completed",
              },
              { nativeEventId: `${turn.id}:tr:${call.id}`, timestamp: trTs, correlation: corr, entityRevision: 1 },
            );
            emit(
              "tool.completed",
              {
                toolName: call.name,
                args: call.arguments,
                result: result.content,
                isError,
                state: isError ? "failed" : "completed",
                toolIndex: toolIndex++,
              },
              { nativeEventId: `${turn.id}:tool:${call.id}`, timestamp: trTs, correlation: corr, entityRevision: 1 },
            );
          }

          for (const { run: nested, toolCallId } of nestedRuns) {
            emit(
              "unknown.observed",
              { nativeType: "usf.run", value: deepClone(nested) },
              {
                nativeEventId: `${turn.id}:subrun:${nested.id}`,
                timestamp: nested.started_at ?? itemTs,
                correlation: { runId, turnId, toolCallId },
              },
            );
          }
          continue;
        }

        if (item.type === "tool_result") {
          const trId = `result:${item.tool_call_id}`;
          const trMsgId = `message:${sessionId}:${turn.id}:tr:${iIdx}`;
          const isError = item.is_error === true;
          const corr = { runId, turnId, messageId: trMsgId, toolCallId: item.tool_call_id, toolResultId: trId };
          emit(
            "message.completed",
            {
              message: {
                role: "tool",
                content: [{ type: "tool-result", toolCallId: item.tool_call_id, toolResultId: trId, content: item.content, isError }],
                toolCallId: item.tool_call_id,
                toolResultId: trId,
                toolName: item.tool_name ?? "unknown",
                timestamp: itemTs,
              },
              messageIndex: messageIndex++,
              state: "completed",
            },
            { nativeEventId: `${turn.id}:item:${iIdx}`, timestamp: itemTs, correlation: corr, entityRevision: 1 },
          );
          emit(
            "tool.completed",
            {
              toolName: item.tool_name ?? "unknown",
              args: {},
              result: item.content,
              isError,
              state: isError ? "failed" : "completed",
              toolIndex: toolIndex++,
            },
            { nativeEventId: `${turn.id}:tool:${iIdx}`, timestamp: itemTs, correlation: corr, entityRevision: 1 },
          );
          continue;
        }

        if (item.type === "summary") {
          emit(
            "unknown.observed",
            { nativeType: "usf.summary", value: deepClone(item) },
            { nativeEventId: `${turn.id}:summary:${iIdx}`, timestamp: itemTs, correlation: { runId, turnId } },
          );
          continue;
        }

        if (item.type === "run") {
          emit(
            "unknown.observed",
            { nativeType: "usf.run", value: deepClone(item.run) },
            { nativeEventId: `${turn.id}:runitem:${item.run.id}`, timestamp: itemTs, correlation: { runId, turnId } },
          );
        }
      }

      const endTs = events[events.length - 1]?.timestamp ?? turnTs;
      emit("turn.completed", { turnIndex: tIdx, state: "completed" }, { timestamp: endTs, correlation: { runId, turnId }, entityRevision: 2 });
      emit("run.settled", { state: "completed", idle: true }, { timestamp: endTs, correlation: { runId }, entityRevision: 2 });
    }
  };

  emitTurnList(session.turns);
  const lastTs = events[events.length - 1]?.timestamp ?? baseTs;
  emit("session.ended", { reason: "import complete", state: "exited" }, { timestamp: lastTs });

  const pivot = buildBrowserSafeSnapshot({ agentSessionId, nativeSessionId: sessionId, cwd, evidence: events });
  const sourceArtifact: SourceArtifact = {
    logicalPath: "session.usf.json",
    role: "usf-envelope",
    size: rawBytes.byteLength,
    sha256: sourceDigest,
    captureMode: "generated-snapshot",
  };
  const provenance: SourceProvenance = {
    nativeFormat: harnessName,
    sources: [sourceArtifact],
    adapter: { id: "usl-convert/usf", version: "0.3.0-alpha.0", revision: "asp-bundle/v2" },
  };
  const timestamps = events.map(e => Date.parse(e.timestamp)).filter(Number.isFinite);
  const createdAt = new Date(timestamps.length > 0 ? Math.min(...timestamps) : 0).toISOString();

  const unsigned: SessionBundle = {
    format: "asp-bundle",
    version: 2,
    createdAt,
    native: {
      harness: harnessName,
      sessionId,
      sourceSha256: sourceDigest,
    },
    provenance,
    pivot,
    evidence: events,
    fidelity: [
      { axis: "messages", level: "preserved", detail: "USF v1 user/assistant/system/tool items projected to ASP canonical messages" },
      { axis: "tool-chain", level: "preserved", detail: "USF tool_call + inline/standalone results mapped to ASP tool-call/tool-result pairs" },
      { axis: "reasoning", level: "preserved", detail: "USF reasoning parts projected to ASP thinking blocks" },
      { axis: "subagent-runs", level: "evidence-only", detail: "USF recursive runs retained as unknown.observed (usf.run)" },
    ],
    loss: [],
  };

  const bundle: SessionBundle = {
    ...unsigned,
    integrity: {
      algorithm: "sha256",
      canonicalization: "canonical-json/v1",
      digest: sha256Hex(canonicalBundleJson(unsigned)),
    },
  };

  return {
    bundle,
    report: {
      from: session.turns[0]?.id.startsWith("pt1_") ? "usf(published)" : "usf(local)",
      to: "asp",
      lossless: true,
      droppedFields: [],
      strippedOpaquePayloads: [],
      warnings: [],
    },
  };
}
