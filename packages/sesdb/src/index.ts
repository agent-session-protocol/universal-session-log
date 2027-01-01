import { createHash } from "node:crypto";
import type { EngineClient, ScanResult, StoredRecord } from "./engine.js";
import { DaemonEngine, NdjsonEngine, SesdbRpcError, type DaemonOptions } from "./engine.js";
import type { QueryResultV1 } from "./contracts.js";
import {
  parseSessionQL,
  type Expression,
  type Stage,
  type ValueNode,
} from "./query.js";
import type { HarnessProviderId } from "./cli-init.js";
import { lexicalMatchSpans, rankLocalDocuments, type HybridDocument, type LocalRankingDiagnostics, type LocalSearchMode } from "./hybrid-search.js";

export * from "./engine.js";
export * from "./query.js";
export * from "./contracts.js";
export * from "./cli-init.js";
export * from "./sql-client.js";
export * from "./analytics-client.js";
export * from "./remote-client.js";
export * from "./static-viewer.js";
export * from "./trace-cli.js";
export * from "./cli-registry.js";
export * from "./tui-format.js";
export * from "./tui-picker.js";
export * from "./hybrid-search.js";
export * from "./service-manager.js";
export * from "./fast-lane-sync.js";
export * from "./memory-editor.js";

export interface EvidencePointer {
  sessionId: string;
  eventId: string;
  sourcePath: string;
  sourceDigest: string;
  byteStart: number;
  byteEnd: number;
  parserVersion: string;
}

export interface SearchHit {
  sessionId: string;
  eventId: string;
  text: string;
  score: number;
  evidence: EvidencePointer[];
}

export interface QueryRequest {
  sessionql: string;
  parameters?: Record<string, unknown>;
  includeExplain?: boolean;
  page?: { size: number; cursor?: string };
  freshness?: { kind: "indexed" } | { kind: "wait"; timeoutMs: number };
}

export type QueryResult<Row = Record<string, unknown>> = QueryResultV1<Row>;

export type EmptyReason = "no_providers_enabled" | "index_empty" | "no_match" | "stale_index";

export interface SearchDiagnosticTerm {
  text: string;
  mode: "trigram" | "boundedSubstring" | "exact" | "substring";
}

export interface SearchDiagnostics {
  matchMode?: string;
  terms?: SearchDiagnosticTerm[];
  partial?: boolean;
  indexTruncated?: boolean;
  eligible?: number;
  scanned?: number;
  omitted?: number;
  bounded?: boolean;
  activeOnly?: boolean;
  limit?: number;
  filters?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SearchNextAction {
  command: string;
  reason: string;
}

export interface AsOfSnapshot {
  generation: string;
  builtThroughSeq: number;
  committedSeq?: number;
}

export interface SessionPage {
  items: Array<Record<string, unknown>>;
  generation: number | string;
  builtThroughSeq: number;
  asOf?: number | AsOfSnapshot;
  partial?: boolean;
  emptyReason?: EmptyReason;
  diagnostics?: SearchDiagnostics;
  nextActions?: SearchNextAction[];
  nextCursor?: string;
}

export interface SearchPage {
  items: Array<Record<string, unknown>>;
  generation: number | string;
  builtThroughSeq: number;
  asOf?: number | AsOfSnapshot;
  partial?: boolean;
  emptyReason?: EmptyReason;
  diagnostics?: SearchDiagnostics;
  nextActions?: SearchNextAction[];
  nextCursor?: string;
}

export interface LocalQueryFilters {
  provider?: HarnessProviderId;
  project?: string;
  sessionId?: string;
  fromMs?: number;
  toMs?: number;
  excludeSessionId?: string;
}

export interface LocalPageOptions extends LocalQueryFilters {
  limit?: number;
  cursor?: string;
  history?: boolean;
  exact?: boolean;
  freshness?: "indexed" | "wait";
  timeoutMs?: number;
  mode?: LocalSearchMode;
}

export interface RecallOptions extends LocalQueryFilters {
  exact?: boolean;
  invokingNonce?: string;
  limit?: number;
  maxHitsPerSession?: number;
  maxSnippetChars?: number;
  freshness?: "indexed" | "wait";
  timeoutMs?: number;
  mode?: LocalSearchMode;
  cursor?: string;
  /** Optional local approved/candidate memories override used by unit tests on MemoryEngine. */
  memories?: Array<Record<string, unknown>>;
}

export interface RecallSpan {
  start: number;
  end: number;
}

export interface RecallHitV1 {
  eventId: string;
  seq: number;
  fieldPath?: string;
  snippet: string;
  spans: RecallSpan[];
  evidenceSeqs: number[];
  timestampMs?: number;
  score?: number;
  lexicalScore?: number;
  semanticScore?: number;
}

export interface RecallSessionV1 {
  sessionId: string;
  provider?: string;
  project?: string | null;
  title?: string | null;
  lastUpdatedAtMs?: number;
  hits: RecallHitV1[];
}

export interface RecallMemoryV1 {
  id: string;
  revision: number;
  state: "approved";
  content: string;
  scope?: unknown;
  evidenceSeqs: number[];
}

export interface RecallResponseV1 {
  ok: true;
  apiVersion: "sesdb.recall/v1";
  query: {
    text: string;
    mode: "all" | "exact";
    provider?: string;
    project?: string;
    sessionId?: string;
    excludeSessionId?: string;
  };
  asOf: AsOfSnapshot;
  partial: boolean;
  truncated?: boolean;
  omitted?: number;
  emptyReason?: EmptyReason;
  sessions: RecallSessionV1[];
  memories: RecallMemoryV1[];
  diagnostics: SearchDiagnostics;
  nextActions: SearchNextAction[];
  nextCursor?: string;
}

export interface Sesdb {
  search(text: string): Promise<SearchHit[]>;
  recall(text: string, options?: RecallOptions): Promise<RecallResponseV1>;
  query(request: string | QueryRequest): Promise<QueryResult>;
  recent(limit?: number): Promise<StoredRecord[]>;
  raw(sessionId: string, fromSeq?: number): Promise<StoredRecord[]>;
  capabilities(): Promise<unknown>;
}

export interface ConnectedSesdb extends Sesdb {
  readonly engine: EngineClient;
  searchPage(text: string, options?: LocalPageOptions): Promise<SearchPage>;
  sessions(options?: number | LocalPageOptions): Promise<SessionPage>;
  timeline(sessionId: string, options?: Omit<LocalPageOptions, "provider" | "project" | "sessionId">): Promise<SearchPage>;
  providerHealth(): Promise<unknown>;
  reconcile(provider?: HarnessProviderId): Promise<unknown>;
  rebuildIndex(): Promise<unknown>;
}

interface CanonicalEvent {
  schemaVersion: "1.0";
  eventId: string;
  sessionId: string;
  type: string;
  timestamp: string;
  correlation?: Record<string, string>;
  payload: unknown;
  [key: string]: unknown;
}

interface IndexedEvent {
  record: StoredRecord;
  event: CanonicalEvent;
  evidence?: EvidencePointer;
  evidenceSeqs?: number[];
  provider?: string;
  project?: string;
  searchText?: string;
}

export class SesdbQueryError extends Error {
  readonly code: string;
  readonly retryable = false;
  readonly details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "SesdbQueryError";
    this.code = code;
    this.details = details;
  }
}

export function normalizeSearchText(input: string): string {
  return input.normalize("NFKC").toLowerCase();
}

export function tokenizeQueryTerms(input: string, exact = false): string[] {
  const normalized = normalizeSearchText(input);
  if (exact) {
    return normalized.length > 0 ? [normalized] : [];
  }
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of normalized.split(/\s+/)) {
    if (part && !seen.has(part)) {
      seen.add(part);
      terms.push(part);
    }
  }
  return terms;
}

export function classifyTermMode(term: string, exact = false): SearchDiagnosticTerm["mode"] {
  if (exact) return "exact";
  return [...term].length >= 3 ? "trigram" : "boundedSubstring";
}

export function aggregateMatchMode(terms: readonly SearchDiagnosticTerm[], exact = false): string {
  if (exact) return "exact";
  const modes = new Set(terms.map(t => t.mode));
  if (modes.size === 0) return "trigram";
  if (modes.size === 1) return [...modes][0]!;
  return "mixed";
}

export function buildSnippetWithSpans(
  rawText: string,
  terms: readonly string[],
  maxChars = 240,
): { snippet: string; spans: RecallSpan[] } {
  const clean = rawText.replace(/\s+/g, " ").trim();
  if (!clean) return { snippet: "", spans: [] };

  const foldedClean = normalizeSearchText(clean);
  let firstMatch = -1;
  for (const term of terms) {
    if (!term) continue;
    const idx = foldedClean.indexOf(term);
    if (idx >= 0 && (firstMatch < 0 || idx < firstMatch)) firstMatch = idx;
  }

  let windowStart = 0;
  let windowEnd = clean.length;
  let prefixEllipsis = false;
  let suffixEllipsis = false;

  if (clean.length > maxChars) {
    const budget = Math.max(16, maxChars - 2);
    if (firstMatch > Math.floor(budget / 3)) {
      windowStart = Math.max(0, firstMatch - Math.floor(budget / 3));
      prefixEllipsis = windowStart > 0;
    }
    windowEnd = Math.min(clean.length, windowStart + budget);
    suffixEllipsis = windowEnd < clean.length;
  }

  const slice = clean.slice(windowStart, windowEnd);
  const snippet = `${prefixEllipsis ? "…" : ""}${slice}${suffixEllipsis ? "…" : ""}`;
  const foldedSnippet = normalizeSearchText(snippet);
  const spans: RecallSpan[] = [];
  for (const term of terms) {
    if (!term) continue;
    let at = 0;
    while ((at = foldedSnippet.indexOf(term, at)) >= 0) {
      spans.push({ start: at, end: at + term.length });
      at += Math.max(1, term.length);
      if (spans.length >= 16) break;
    }
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  return { snippet, spans };
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function completeEvidence(value: unknown, event: CanonicalEvent): EvidencePointer | undefined {
  if (!isObject(value)) return undefined;
  const pointer = value as Partial<EvidencePointer>;
  if (
    pointer.sessionId !== event.sessionId ||
    pointer.eventId !== event.eventId ||
    typeof pointer.sourcePath !== "string" || !pointer.sourcePath ||
    typeof pointer.sourceDigest !== "string" || !pointer.sourceDigest.match(/^[0-9a-f]{64}$/) ||
    !Number.isSafeInteger(pointer.byteStart) || pointer.byteStart! < 0 ||
    !Number.isSafeInteger(pointer.byteEnd) || pointer.byteEnd! < pointer.byteStart! ||
    typeof pointer.parserVersion !== "string" || !pointer.parserVersion
  ) return undefined;
  return pointer as EvidencePointer;
}

function safeSearchText(event: CanonicalEvent): string {
  if (!isObject(event.payload)) return "";
  const payload = event.payload;
  const values: string[] = [event.type];
  // Native Claude user turns retain entry.message, while assistant and
  // portable turns use message. Only inspect visible text blocks.
  const entry = isObject(payload.entry) ? payload.entry : undefined;
  const message = isObject(payload.message) ? payload.message :
    isObject(entry?.message) ? entry.message : undefined;
  if (message) {
    if (typeof message.content === "string") values.push(message.content);
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (isObject(block) && block.type === "text" && typeof block.text === "string") values.push(block.text);
      }
    }
  }
  const tool = isObject(payload.tool) ? payload.tool : undefined;
  for (const key of ["name", "status", "summary"] as const) {
    if (tool && typeof tool[key] === "string") values.push(tool[key] as string);
  }
  if (typeof payload.toolName === "string") values.push(payload.toolName);
  if (typeof payload.result === "string") values.push(payload.result);
  const artifact = isObject(payload.artifact) ? payload.artifact : payload;
  if (isObject(artifact) && typeof artifact.uri === "string") values.push(artifact.uri);
  return values.join("\n");
}

function decodeRecord(record: StoredRecord): IndexedEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(record.body)));
  } catch {
    return undefined;
  }
  const wrapper = isObject(value) && isObject(value.event) ? value : undefined;
  const eventValue = wrapper?.event ?? value;
  if (!isObject(eventValue)) return undefined;
  if (
    eventValue.schemaVersion !== "1.0" ||
    typeof eventValue.eventId !== "string" ||
    typeof eventValue.sessionId !== "string" ||
    typeof eventValue.type !== "string" ||
    typeof eventValue.timestamp !== "string" ||
    !Object.hasOwn(eventValue, "payload")
  ) return undefined;
  const event = eventValue as CanonicalEvent;
  if (event.sessionId !== record.sessionId) return undefined;
  const evidence = completeEvidence(wrapper?.evidence, event);
  const evidenceSeqs = Array.isArray(wrapper?.evidenceSeqs)
    ? wrapper.evidenceSeqs.filter((n): n is number => typeof n === "number")
    : undefined;
  const provider =
    typeof wrapper?.provider === "string"
      ? wrapper.provider
      : typeof event.provider === "string"
        ? event.provider
        : undefined;
  const project = typeof event.project === "string" ? event.project : undefined;
  return {
    record,
    event,
    ...(evidence ? { evidence, searchText: safeSearchText(event) } : {}),
    ...(evidenceSeqs ? { evidenceSeqs } : {}),
    ...(provider ? { provider } : {}),
    ...(project ? { project } : {}),
  };
}

type ReferenceRow = IndexedEvent | Record<string, unknown>;
function indexed(row: ReferenceRow): row is IndexedEvent { return Object.hasOwn(row, "record") && Object.hasOwn(row, "event"); }
function field(row: ReferenceRow, path: string): unknown {
  if (!indexed(row)) {
    if (Object.hasOwn(row, path)) return row[path];
    const lookup = (target: unknown): unknown => {
      let value = target;
      for (const segment of path.split(".")) { if (!isObject(value)) return undefined; value = value[segment]; }
      return value;
    };
    const value = lookup(row);
    if (value !== undefined) return value;
    const retained = row.__sesdbFields;
    return lookup(retained);
  }
  if (path === "globalSeq" || path === "seq") return row.record.seq;
  if (path === "sessionId") return row.event.sessionId;
  if (path === "eventId") return row.event.eventId;
  if (path === "provider") return row.provider ?? row.event.provider;
  if (path === "project") return row.project ?? row.event.project;
  const normalized = path.startsWith("event.") ? path.slice(6) : path;
  const lookup = (target: unknown): unknown => {
    let value: unknown = target;
    for (const segment of normalized.split(".")) {
      if (!isObject(value)) return undefined;
      value = value[segment];
    }
    return value;
  };
  const direct = lookup(row.event);
  // Canonical message/tool/approval/artifact fields live under payload in the
  // event envelope; accepting their published SessionQL paths keeps pattern
  // matching consistent with the daemon query plane.
  return direct ?? lookup(row.event.payload);
}

function boundValue(node: ValueNode, row: ReferenceRow, parameters: Record<string, unknown>): unknown {
  if (node.kind === "field") return field(row, node.path);
  if (node.kind === "parameter") {
    if (!Object.hasOwn(parameters, node.name)) throw new SesdbQueryError("invalid_parameter", `missing parameter: $${node.name}`);
    return parameters[node.name];
  }
  return node.value;
}

function evaluate(expression: Expression, row: ReferenceRow, parameters: Record<string, unknown>): boolean {
  if (expression.kind === "and" || expression.kind === "or") {
    return expression.kind === "and"
      ? expression.items.every(item => evaluate(item, row, parameters))
      : expression.items.some(item => evaluate(item, row, parameters));
  }
  if (expression.kind === "not") return !evaluate(expression.item, row, parameters);
  if (expression.kind === "null") return (boundValue(expression.value, row, parameters) == null) !== Boolean(expression.negated);
  if (expression.kind === "in") {
    const right = boundValue(expression.right, row, parameters);
    if (!Array.isArray(right)) throw new SesdbQueryError("type_error", "right side of in must be an array");
    return right.includes(boundValue(expression.left, row, parameters)) !== Boolean(expression.negated);
  }
  if (expression.kind === "matches") {
    const value = boundValue(expression.value, row, parameters);
    const pattern = boundValue(expression.pattern, row, parameters);
    if (typeof value !== "string" || typeof pattern !== "string") throw new SesdbQueryError("type_error", "matches requires string operands");
    if (pattern.includes("(?") || /\\[1-9]/.test(pattern)) throw new SesdbQueryError("type_error", "pattern is not RE2-compatible");
    try { return new RegExp(pattern, "u").test(value); } catch { throw new SesdbQueryError("invalid_parameter", "invalid regular expression"); }
  }
  if (expression.kind === "between") {
    const value = boundValue(expression.value, row, parameters);
    const start = boundValue(expression.start, row, parameters);
    const end = boundValue(expression.end, row, parameters);
    return compare(value, start) >= 0 && compare(value, end) < 0;
  }
  if (expression.kind !== "compare") {
    throw new SesdbQueryError("unsupported_capability", `${expression.kind} expression execution is not available in the foundation engine`);
  }
  const left = boundValue(expression.left, row, parameters) as string | number | boolean | null;
  const right = boundValue(expression.right, row, parameters) as string | number | boolean | null;
  if (expression.operator === "=") return left === right;
  if (expression.operator === "!=") return left !== right;
  if (typeof left !== typeof right || left === null || right === null) {
    throw new SesdbQueryError(
      "type_error",
      "ordered comparison requires matching non-null scalar types",
    );
  }
  const comparison = typeof left === "number"
    ? left - (right as number)
    : typeof left === "boolean"
      ? Number(left) - Number(right)
      : String(left).localeCompare(String(right));
  if (expression.operator === "<") return comparison < 0;
  if (expression.operator === "<=") return comparison <= 0;
  if (expression.operator === ">") return comparison > 0;
  return comparison >= 0;
}

function compare(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (left === undefined || left === null) return -1;
  if (right === undefined || right === null) return 1;
  if (typeof left === "number" && typeof right === "number") return left - right;
  if (typeof left === "boolean" && typeof right === "boolean") return Number(left) - Number(right);
  if (typeof left !== typeof right) return typeof left < typeof right ? -1 : 1;
  return String(left).localeCompare(String(right));
}

async function scanSnapshot(engine: EngineClient, asOfSeq: number): Promise<IndexedEvent[]> {
  const output: IndexedEvent[] = [];
  let fromSeq = 0;
  let scannedRecords = 0;
  do {
    const page = await engine.request<ScanResult>("scan", { fromSeq, limit: 10_000 });
    for (const record of page.records) {
      if (record.seq >= asOfSeq) return output;
      if (++scannedRecords > 100_000) throw new SesdbQueryError("resource_limit", "query snapshot exceeds 100000 records");
      const decoded = decodeRecord(record);
      if (decoded) output.push(decoded);
    }
    if (!page.hasMore || page.nextFromSeq <= fromSeq) break;
    fromSeq = page.nextFromSeq;
  } while (fromSeq < asOfSeq);
  return output;
}

async function scanRawRecords(
  engine: EngineClient,
  parameters: { sessionId?: string; fromSeq: number },
): Promise<StoredRecord[]> {
  const records: StoredRecord[] = [];
  let fromSeq = parameters.fromSeq;
  do {
    const page = await engine.request<ScanResult>("scan", { ...parameters, fromSeq, limit: 10_000 });
    records.push(...page.records);
    if (!page.hasMore || page.nextFromSeq <= fromSeq) break;
    fromSeq = page.nextFromSeq;
    if (records.length >= 100_000) throw new SesdbQueryError("resource_limit", "raw result exceeds 100000 records");
  } while (true);
  return records;
}

export function nextActionsForEmptyReason(reason: EmptyReason | undefined): SearchNextAction[] {
  if (reason === "no_providers_enabled") {
    return [
      { command: "sesdb init", reason: "Inspect detected harnesses without enabling ingestion." },
      { command: "sesdb init --detected", reason: "Opt in and build the index." },
    ];
  }
  if (reason === "index_empty") {
    return [
      { command: "sesdb index reconcile", reason: "Ingest and index enabled harness sessions." },
      { command: "sesdb import <file>", reason: "Import a standalone session or exchange trace file." },
    ];
  }
  if (reason === "stale_index") {
    return [
      { command: 'sesdb recall "<query>" --freshness wait', reason: "Wait for pending index updates to finish." },
    ];
  }
  return [];
}

function countEnabledProvidersFromPayload(payload: unknown): number | undefined {
  if (Array.isArray(payload)) {
    return payload.filter(item => isObject(item) && Boolean(item.enabled)).length;
  }
  if (isObject(payload) && Array.isArray(payload.providers)) {
    return payload.providers.filter(item => isObject(item) && Boolean(item.enabled)).length;
  }
  if (isObject(payload)) {
    const entries = Object.values(payload).filter(isObject);
    if (entries.length > 0 && entries.some(v => "enabled" in v)) {
      return entries.filter(v => Boolean(v.enabled)).length;
    }
  }
  return undefined;
}

async function inferEmptyReasonFromDaemon(
  daemon: DaemonEngine,
  asOf?: AsOfSnapshot,
): Promise<{ emptyReason: EmptyReason; nextActions: SearchNextAction[] }> {
  try {
    let providersPayload: unknown;
    try {
      providersPayload = await daemon.local("/v1/providers/all");
    } catch {
      providersPayload = await daemon.local("/providers");
    }
    const enabledCount = countEnabledProvidersFromPayload(providersPayload);
    if (enabledCount === 0) {
      return {
        emptyReason: "no_providers_enabled",
        nextActions: nextActionsForEmptyReason("no_providers_enabled"),
      };
    }
  } catch {
    // ignore provider status error when inferring empty reason
  }
  if (asOf && asOf.committedSeq !== undefined && asOf.committedSeq > asOf.builtThroughSeq) {
    return {
      emptyReason: "stale_index",
      nextActions: nextActionsForEmptyReason("stale_index"),
    };
  }
  if (asOf && asOf.builtThroughSeq === 0) {
    return {
      emptyReason: "index_empty",
      nextActions: nextActionsForEmptyReason("index_empty"),
    };
  }
  return { emptyReason: "no_match", nextActions: [] };
}

function normalizeApprovedMemory(raw: unknown): RecallMemoryV1 | undefined {
  if (!isObject(raw)) return undefined;
  const state = String(raw.state ?? raw.status ?? "").toLowerCase();
  // Security boundary: ONLY approved active memories enter recall; candidate/revoked are excluded.
  if (state !== "approved") return undefined;
  const id = String(raw.id ?? raw.memoryId ?? raw.memory_id ?? "");
  const content = String(raw.content ?? "");
  if (!id || !content) return undefined;
  const revision = Number(raw.revision ?? 1);
  const evidenceSeqs = Array.isArray(raw.evidenceSeqs)
    ? raw.evidenceSeqs.filter((n): n is number => typeof n === "number")
    : Array.isArray(raw.evidence_seqs)
      ? raw.evidence_seqs.filter((n): n is number => typeof n === "number")
      : [];
  let scope = raw.scope;
  if (scope === undefined && typeof raw.scopeJson === "string") {
    try { scope = JSON.parse(raw.scopeJson); } catch { scope = raw.scopeJson; }
  }
  return {
    id,
    revision: Number.isFinite(revision) ? revision : 1,
    state: "approved",
    content,
    ...(scope !== undefined ? { scope } : {}),
    evidenceSeqs,
  };
}

function memoryScopeMatches(mem: RecallMemoryV1, options: RecallOptions, excludeSessionId?: string): boolean {
  const scope = mem.scope;
  if (!isObject(scope)) return true;
  const matches = (value: unknown, filter?: string) => filter === undefined || value === undefined || value === filter;
  return matches(scope.project, options.project)
    && matches(scope.provider, options.provider)
    && [scope.sessionId, scope.session_id].every(id =>
      matches(id, options.sessionId) && (!excludeSessionId || id !== excludeSessionId));
}

function memoryMatchesFilters(
  mem: RecallMemoryV1,
  terms: readonly string[],
  exact: boolean,
  options: RecallOptions,
  matchedSessionIds: ReadonlySet<string>,
): boolean {
  if (!memoryScopeMatches(mem, options, options.excludeSessionId)) return false;
  const scope = isObject(mem.scope) ? mem.scope : undefined;
  const folded = normalizeSearchText(`${mem.content} ${scope ? JSON.stringify(scope) : ""}`);
  if (terms.length > 0) {
    const matched = exact
      ? folded.includes(terms[0]!)
      : terms.every(t => folded.includes(t));
    if (matched) return true;
  }
  if (scope && typeof scope.sessionId === "string" && matchedSessionIds.has(scope.sessionId)) {
    return true;
  }
  return false;
}

function isRecallFallbackError(error: unknown): boolean {
  if (error instanceof SesdbRpcError) {
    return error.status === 404 || error.code === "not_found" || error.code === "unsupported_capability";
  }
  return false;
}

function normalizeAsOf(raw: unknown, fallbackGeneration: string | number = "0", fallbackSeq = 0): AsOfSnapshot {
  if (isObject(raw)) {
    const generation = String(raw.generation ?? fallbackGeneration);
    const builtThroughSeq = Number(raw.builtThroughSeq ?? raw.built_through_seq ?? fallbackSeq);
    const committedSeq = raw.committedSeq !== undefined
      ? Number(raw.committedSeq)
      : raw.committed_seq !== undefined
        ? Number(raw.committed_seq)
        : undefined;
    return {
      generation,
      builtThroughSeq: Number.isFinite(builtThroughSeq) ? builtThroughSeq : 0,
      ...(committedSeq !== undefined && Number.isFinite(committedSeq) ? { committedSeq } : {}),
    };
  }
  const seq = typeof raw === "number" ? raw : fallbackSeq;
  return {
    generation: String(fallbackGeneration),
    builtThroughSeq: Number.isFinite(seq) ? seq : 0,
    committedSeq: Number.isFinite(seq) ? seq : 0,
  };
}

function durationMilliseconds(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = value.match(/^(\d+)(ms|s|m|h|d)$/);
  if (!match) return undefined;
  const multiplier = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "ms" | "s" | "m" | "h" | "d"];
  return Number(match[1]) * multiplier;
}

function eventSequence(row: ReferenceRow): number {
  return indexed(row) ? row.record.seq : Number(row.globalSeq ?? row.seq ?? 0);
}

function eventTimestamp(row: ReferenceRow): number {
  const value = field(row, "timestampMs") ?? field(row, "timestamp");
  return typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) || 0 : 0;
}

function executeArrowMatch(
  rows: ReferenceRow[],
  stage: Extract<Stage, { op: "match" }>,
  parameters: Record<string, unknown>,
): ReferenceRow[] {
  if (stage.pattern.syntax !== "arrow") {
    throw new SesdbQueryError("unsupported_capability", "legacy match syntax remains unsupported; use (step where ...) -> (step where ...)");
  }
  const groups = new Map<string, ReferenceRow[]>();
  for (const row of rows) {
    const key = stable(stage.pattern.partitionBy.map(path => field(row, path)));
    const members = groups.get(key);
    if (members) members.push(row);
    else groups.set(key, [row]);
  }
  const output: ReferenceRow[] = [];
  const withinMs = durationMilliseconds(stage.pattern.within);
  for (const members of groups.values()) {
    const ordered = [...members].sort((a, b) => eventTimestamp(a) - eventTimestamp(b) || eventSequence(a) - eventSequence(b));
    for (let start = 0; start < ordered.length; start++) {
      const first = ordered[start]!;
      const firstTerm = stage.pattern.terms[0]!;
      if (firstTerm.kind !== "event" || !evaluate(firstTerm.predicate, first, parameters)) continue;
      const matched = [first];
      let cursor = start;
      for (const term of stage.pattern.terms.slice(1)) {
        if (term.kind !== "event") break;
        let found = -1;
        for (let index = cursor + 1; index < ordered.length; index++) {
          const candidate = ordered[index]!;
          if (stage.pattern.withinEvents !== undefined && index - start > stage.pattern.withinEvents) break;
          if (withinMs !== undefined && eventTimestamp(candidate) - eventTimestamp(first) > withinMs) break;
          if (evaluate(term.predicate, candidate, parameters)) { found = index; break; }
        }
        if (found < 0) break;
        cursor = found;
        matched.push(ordered[cursor]!);
      }
      if (matched.length !== stage.pattern.terms.length) continue;
      const last = matched.at(-1)!;
      const base: Record<string, unknown> = {
        matchStartSeq: eventSequence(first),
        matchEndSeq: eventSequence(last),
        matchedEventIds: matched.map(row => String(field(row, "eventId") ?? "")),
        matchedEvents: matched.map(row => indexed(row) ? { ...row.event, globalSeq: row.record.seq } : row),
        eventCountWithin: eventSequence(last) - eventSequence(first) + 1,
      };
      for (const path of stage.pattern.partitionBy) base[path] = field(first, path);
      output.push(base);
      if (output.length >= 1000) return output;
    }
  }
  return output;
}

function sessionRowsFromEvents(events: IndexedEvent[]): ReferenceRow[] {
  const sessions = new Map<string, Record<string, unknown>>();
  for (const item of events) {
    const id = item.event.sessionId;
    const current = sessions.get(id) ?? {
      sessionId: id,
      eventCount: 0,
      firstSeenAtMs: item.record.tsMs,
      lastUpdatedAtMs: item.record.tsMs,
      firstSeenAt: item.event.timestamp,
      lastUpdatedAt: item.event.timestamp,
      ...(item.provider ? { provider: item.provider } : {}),
      ...(item.project ? { project: item.project } : {}),
      ...(typeof item.event.title === "string" ? { title: item.event.title } : {}),
    };
    current.eventCount = Number(current.eventCount) + 1;
    current.firstSeenAtMs = Math.min(Number(current.firstSeenAtMs), item.record.tsMs);
    current.lastUpdatedAtMs = Math.max(Number(current.lastUpdatedAtMs), item.record.tsMs);
    if (item.record.tsMs >= Number(current.lastUpdatedAtMs)) current.lastUpdatedAt = item.event.timestamp;
    sessions.set(id, current);
  }
  return [...sessions.values()].sort((a, b) => String(a.sessionId).localeCompare(String(b.sessionId)));
}

interface TraversalEdge { source: string; target: string; type: string; seq: number }

function deriveTraversalEdges(events: IndexedEvent[]): TraversalEdge[] {
  const edges: TraversalEdge[] = [];
  for (const item of events) {
    const event = item.event;
    const correlation = isObject(event.correlation) ? event.correlation : {};
    const payload = isObject(event.payload) ? event.payload : {};
    const source = String(payload.sourceSessionId ?? payload.parentSessionId ?? correlation.parentSessionId ?? event.sessionId);
    const target = String(payload.targetSessionId ?? payload.subagentSessionId ?? correlation.agentSessionId ?? "");
    const typeText = `${event.type} ${String(payload.edgeType ?? payload.relation ?? "")}`.toLowerCase();
    const edgeType = typeText.includes("subagent") ? "subagent" : typeText.includes("resume") ? "resume" : typeText.includes("handoff") ? "handoff" : typeText.includes("fork") ? "fork" : "";
    if (target && target !== source && edgeType) edges.push({ source, target, type: edgeType, seq: item.record.seq });
    const parent = String(correlation.parentId ?? payload.parentId ?? "");
    if (parent && parent !== event.sessionId && edgeType) edges.push({ source: parent, target: event.sessionId, type: edgeType, seq: item.record.seq });
  }
  return edges;
}

function executeTraverse(rows: ReferenceRow[], stage: Extract<Stage, { op: "traverse" }>, events: IndexedEvent[]): ReferenceRow[] {
  const edges = deriveTraversalEdges(events).filter(edge => stage.edges.includes(edge.type as "fork" | "resume" | "handoff" | "subagent"));
  const roots = new Set(rows.map(row => String(field(row, "sessionId") ?? "")).filter(Boolean));
  if (!roots.size) for (const event of events) roots.add(event.event.sessionId);
  const output: ReferenceRow[] = [];
  const seen = new Set<string>();
  for (const root of [...roots].sort()) {
    let frontier = [{ id: root, path: [root] }];
    const visited = new Set([root]);
    for (let depth = 1; depth <= stage.maxDepth && frontier.length; depth++) {
      const next: Array<{ id: string; path: string[]; edge?: TraversalEdge }> = [];
      for (const node of frontier) {
        for (const edge of edges) {
          const target = edge.source === node.id && stage.direction !== "in" ? edge.target : edge.target === node.id && stage.direction !== "out" ? edge.source : undefined;
          if (!target || visited.has(target)) continue;
          visited.add(target);
          const path = [...node.path, target];
          next.push({ id: target, path, edge });
          if (depth >= stage.minDepth) {
            const key = `${root}:${target}:${depth}`;
            if (!seen.has(key)) {
              seen.add(key);
              output.push({
                sessionId: target,
                sourceSessionId: root,
                targetSessionId: target,
                depth,
                lineageDepth: depth,
                path,
                "lineage.path": path,
                "lineage.depth": depth,
                "edge.type": edge.type,
                "edge.globalSeq": edge.seq,
                relation: stage.relation ?? "lineage",
              });
            }
          }
        }
      }
      frontier = next;
    }
  }
  return output.sort((a, b) => String(field(a, "sourceSessionId")).localeCompare(String(field(b, "sourceSessionId"))) || Number(field(a, "depth")) - Number(field(b, "depth")) || String(field(a, "sessionId")).localeCompare(String(field(b, "sessionId"))));
}

function isAdvancedPlan(plan: ReturnType<typeof parseSessionQL>): boolean {
  return plan.source === "sessions" || plan.stages.some(stage =>
    stage.op === "match" || stage.op === "traverse" || (stage.op === "search" && stage.localOnly === true),
  );
}

function sqlRowsToQueryResult(payload: unknown, plan: ReturnType<typeof parseSessionQL>): QueryResult | undefined {
  if (!isObject(payload) || !Array.isArray(payload.rows)) return undefined;
  const columns = Array.isArray(payload.columns) ? payload.columns.map(String) : [];
  const rows = payload.rows.map(row => Array.isArray(row) ? Object.fromEntries(columns.map((column, index) => [column, row[index]])) : row) as Array<Record<string, unknown>>;
  return {
    apiVersion: "query.usl.dev/v1",
    queryHash: createHash("sha256").update(stable({ plan, source: "sql-view" })).digest("hex"),
    asOfSeq: Number(payload.asOfSeq ?? 0),
    watermarks: [{ index: "structured", generation: String(payload.generation ?? 0), builtThroughSeq: Number(payload.builtThroughSeq ?? payload.asOfSeq ?? 0), used: true }],
    rows,
    warnings: [],
  };
}

async function tryDaemonAdvancedQuery(engine: DaemonEngine, input: QueryRequest, plan: ReturnType<typeof parseSessionQL>): Promise<QueryResult | undefined> {
  const traverse = plan.stages.find((stage): stage is Extract<Stage, { op: "traverse" }> => stage.op === "traverse");
  if (plan.source === "sessions" && plan.stages.length === 1 && traverse &&
      (traverse.relation === "workflows" || traverse.relation === "subagents")) {
    const tables = traverse.relation === "workflows" ? ["workflow_agents", "workflows"] : ["subagents"];
    for (const table of tables) {
      try {
        // The projection records the depth relative to its owning session.
        // Apply the range before the row cap, including for a non-root slice.
        const query = table === "subagents" ? {
          sql: "SELECT *, session_id AS sourceSessionId, subagent_id AS targetSessionId, depth AS lineageDepth " +
            "FROM subagents WHERE depth BETWEEN ?1 AND ?2 ORDER BY session_id, depth, subagent_id LIMIT 1000",
          params: [traverse.minDepth, traverse.maxDepth],
        } : { sql: `SELECT * FROM ${table} LIMIT 1000` };
        const payload = await engine.local("/v1/sql/sandbox", {
          method: "POST",
          body: JSON.stringify({ ...query, maxRows: 1000, timeoutMs: 10000 }),
        });
        const result = sqlRowsToQueryResult(payload, plan);
        if (result) return result;
      } catch (error) {
        if (error instanceof SesdbRpcError && (error.status === 401 || error.status === 403)) throw error;
        // Older sidecars have no graph views (404/501) or reject the table in
        // the C-authorizer (400); try the next native/fallback path.
      }
    }
  }
  try {
    return await engine.local<QueryResult>("/v1/query/execute", {
      method: "POST",
      body: JSON.stringify({
        apiVersion: "query.usl.dev/v1",
        query: { sessionql: input.sessionql },
        parameters: input.parameters ?? {},
        ...(input.page ? { page: input.page } : {}),
        freshness: input.freshness ?? { kind: "indexed" },
        ...(input.includeExplain ? { includeExplain: true } : {}),
      }),
    });
  } catch (error) {
    // Older daemons reject arrow syntax during parsing, before capability
    // dispatch. Only fall back for a locally parsed advanced operator.
    const arrow = plan.stages.some(stage => stage.op === "match" && stage.pattern.syntax === "arrow");
    if (isRecallFallbackError(error) || (error instanceof SesdbRpcError &&
        (error.status === 501 || (arrow && error.code === "parse_error")))) return undefined;
    throw error;
  }
}

export function createSesdb(engine: EngineClient): Sesdb {
  const api: Sesdb = {
    async search(text) {
      if (!text) return [];
      const result = await this.query({
        sessionql: "from events | search text $query | limit 100",
        parameters: { query: text },
      });
      return result.rows.map(row => ({
        sessionId: String(row.sessionId),
        eventId: String(row.eventId),
        text: String(row.searchText),
        score: 1,
        evidence: row.evidence ? [row.evidence as unknown as EvidencePointer] : [],
      }));
    },

    async recall(text, options = {}) {
      const exact = Boolean(options.exact);
      const limit = options.limit ?? 8;
      const maxHitsPerSession = options.maxHitsPerSession ?? 3;
      const maxSnippetChars = options.maxSnippetChars ?? 240;
      const excludeSessionId =
        options.excludeSessionId ??
        (process.env.SESDB_CURRENT_SESSION_ID?.trim() || undefined);
      const terms = tokenizeQueryTerms(text, exact);
      const diagnosticTerms: SearchDiagnosticTerm[] = terms.map(t => ({
        text: t,
        mode: classifyTermMode(t, exact),
      }));

      if (options.mode && options.mode !== "lexical") {
        let queryResult = await this.query({ sessionql: "from events | limit 1000" });
        let rankingRows = queryResult.rows.map(row => {
          if (typeof row.searchText === "string" || !row.evidence || !isObject(row.payload)) return row;
          return { ...row, searchText: safeSearchText(row as CanonicalEvent) };
        });
        if (engine instanceof DaemonEngine && rankingRows.length && !rankingRows.some(row => typeof row.searchText === "string")) {
          // Some foundation daemons omit searchText/evidence from a bare events
          // projection. Use the fixed-watermark RPC scan rather than pretending
          // there are no semantic candidates.
          const stats = await engine.request<{ nextSeq: number; generation?: number; builtThroughSeq?: number }>("stats");
          const snapshot = await scanSnapshot(engine, stats.nextSeq);
          rankingRows = snapshot.filter(item => item.evidence && item.searchText).map(item => ({
            ...item.event,
            globalSeq: item.record.seq,
            seq: item.record.seq,
            provider: item.provider,
            project: item.project,
            searchText: item.searchText,
            evidence: item.evidence,
            evidenceSeqs: item.evidenceSeqs ?? [item.record.seq],
            timestampMs: item.record.tsMs,
          }));
          queryResult = {
            ...queryResult,
            asOfSeq: stats.nextSeq,
            watermarks: [{ index: "structured", generation: String(stats.generation ?? 0), builtThroughSeq: stats.builtThroughSeq ?? stats.nextSeq, used: true }],
          };
        }
        const exclude = excludeSessionId;
        const rows = rankingRows.filter(row => {
          if (typeof row.searchText !== "string" || !row.evidence) return false;
          if (exclude && row.sessionId === exclude) return false;
          if (options.sessionId && row.sessionId !== options.sessionId) return false;
          if (options.provider && row.provider && row.provider !== options.provider) return false;
          if (options.project && row.project && row.project !== options.project) return false;
          const timestamp = Number(row.timestampMs ?? 0);
          if (options.fromMs !== undefined && timestamp < options.fromMs) return false;
          if (options.toMs !== undefined && timestamp >= options.toMs) return false;
          return true;
        });
        let memoryValues: unknown[] = options.memories ?? [];
        if (!options.memories && engine instanceof DaemonEngine) {
          try {
            const response = await engine.local<unknown>("/memory");
            memoryValues = Array.isArray(response) ? response : isObject(response) && Array.isArray(response.items) ? response.items : [];
          } catch { memoryValues = []; }
        }
        const approved = memoryValues.map(normalizeApprovedMemory).filter((memory): memory is RecallMemoryV1 =>
          memory !== undefined && memoryScopeMatches(memory, options, exclude),
        );
        const documents: HybridDocument[] = [
          ...rows.map(row => ({ id: `event:${String(row.sessionId)}:${String(row.eventId)}`, text: String(row.searchText), sessionId: String(row.sessionId), kind: "event" as const, row })),
          ...approved.map(memory => ({ id: `memory:${memory.id}`, text: memory.content, kind: "memory" as const, memory })),
        ];
        const ranked = rankLocalDocuments(text, documents, options.mode, 1000);
        const sessionMap = new Map<string, RecallSessionV1>();
        const memories: RecallMemoryV1[] = [];
        let omitted = 0;
        for (const item of ranked.items) {
          if (item.document.kind === "memory") {
            if (memories.length < 12) memories.push(item.document.memory as RecallMemoryV1);
            else omitted++;
            continue;
          }
          const row = item.document.row as Record<string, unknown>;
          const sid = String(row.sessionId ?? "");
          if (!sid) continue;
          let bucket = sessionMap.get(sid);
          if (!bucket) {
            if (sessionMap.size >= limit) { omitted++; continue; }
            bucket = {
              sessionId: sid,
              ...(typeof row.provider === "string" ? { provider: row.provider } : {}),
              ...(row.project !== undefined ? { project: row.project as string | null } : {}),
              ...(row.title !== undefined ? { title: row.title as string | null } : {}),
              hits: [],
            };
            sessionMap.set(sid, bucket);
          }
          if (bucket.hits.length >= maxHitsPerSession) { omitted++; continue; }
          const source = String(row.searchText ?? "");
          const snippetData = buildSnippetWithSpans(source, terms, maxSnippetChars);
          const seq = Number(row.seq ?? row.globalSeq ?? 0);
          const timestampMs = typeof row.timestampMs === "number" ? row.timestampMs : undefined;
          bucket.lastUpdatedAtMs = Math.max(bucket.lastUpdatedAtMs ?? 0, timestampMs ?? 0);
          bucket.hits.push({
            eventId: String(row.eventId ?? `ev-${seq}`),
            seq,
            fieldPath: "payload.message.content",
            snippet: snippetData.snippet,
            spans: snippetData.spans,
            evidenceSeqs: Array.isArray(row.evidenceSeqs) ? row.evidenceSeqs.filter((value): value is number => typeof value === "number") : [seq],
            ...(timestampMs !== undefined ? { timestampMs } : {}),
            score: item.score,
            lexicalScore: item.lexicalScore,
            semanticScore: item.semanticScore,
          });
        }
        const sessions = [...sessionMap.values()];
        const asOf: AsOfSnapshot = { generation: String(queryResult.watermarks[0]?.generation ?? 0), builtThroughSeq: queryResult.watermarks[0]?.builtThroughSeq ?? queryResult.asOfSeq, committedSeq: queryResult.asOfSeq };
        let emptyReason: EmptyReason | undefined;
        let nextActions: SearchNextAction[] = [];
        if (!sessions.length && !memories.length) {
          if (engine instanceof DaemonEngine) {
            const inferred = await inferEmptyReasonFromDaemon(engine, asOf);
            emptyReason = inferred.emptyReason;
            nextActions = inferred.nextActions;
          } else {
            emptyReason = asOf.builtThroughSeq === 0 ? "index_empty" : "no_match";
            nextActions = nextActionsForEmptyReason(emptyReason);
          }
        }
        return {
          ok: true,
          apiVersion: "sesdb.recall/v1",
          query: {
            text,
            mode: exact ? "exact" : "all",
            ...(options.provider ? { provider: options.provider } : {}),
            ...(options.project ? { project: options.project } : {}),
            ...(options.sessionId ? { sessionId: options.sessionId } : {}),
            ...(exclude ? { excludeSessionId: exclude } : {}),
          },
          asOf,
          partial: false,
          truncated: omitted > 0,
          omitted,
          ...(emptyReason ? { emptyReason } : {}),
          sessions,
          memories,
          diagnostics: { matchMode: options.mode, terms: diagnosticTerms, indexTruncated: false, ...ranked.diagnostics },
          nextActions,
        };
      }

      // Primary path on DaemonEngine: POST /v1/recall
      if (engine instanceof DaemonEngine) {
        try {
          const payload = {
            query: text,
            exact,
            ...(options.provider ? { provider: options.provider } : {}),
            ...(options.project ? { project: options.project } : {}),
            ...(options.sessionId ? { sessionId: options.sessionId } : {}),
            ...(options.fromMs !== undefined ? { fromMs: options.fromMs } : {}),
            ...(options.toMs !== undefined ? { toMs: options.toMs } : {}),
            ...(excludeSessionId ? { excludeSessionId } : {}),
            ...(options.invokingNonce ? { invokingNonce: options.invokingNonce } : {}),
            limit,
            maxHitsPerSession,
            maxSnippetChars,
            freshness:
              options.freshness === "wait"
                ? { kind: "wait", timeoutMs: options.timeoutMs ?? 10_000 }
                : { kind: "indexed" },
            ...(options.cursor ? { cursor: options.cursor } : {}),
          };
          const raw = await engine.local<Record<string, unknown>>("/v1/recall", {
            method: "POST",
            body: JSON.stringify(payload),
          });
          const rawSessions = Array.isArray(raw.sessions) ? (raw.sessions as RecallSessionV1[]) : [];
          const filteredSessions = rawSessions
            .filter(s => !excludeSessionId || s.sessionId !== excludeSessionId)
            .slice(0, limit)
            .map(s => ({
              ...s,
              hits: (Array.isArray(s.hits) ? s.hits : []).slice(0, maxHitsPerSession).map(h => ({
                ...h,
                snippet: typeof h.snippet === "string" && h.snippet.length > maxSnippetChars
                  ? `${h.snippet.slice(0, maxSnippetChars - 1)}…`
                  : String(h.snippet ?? ""),
                spans: Array.isArray(h.spans) ? h.spans : [],
                evidenceSeqs: Array.isArray(h.evidenceSeqs) ? h.evidenceSeqs : [],
              })),
            }));
          const rawMemories = Array.isArray(raw.memories) ? raw.memories : [];
          const approvedMemories = rawMemories
            .map(normalizeApprovedMemory)
            .filter((m): m is RecallMemoryV1 => m !== undefined && memoryScopeMatches(m, options, excludeSessionId));

          const asOf = normalizeAsOf(raw.asOf, raw.generation as string | number | undefined, Number(raw.builtThroughSeq ?? 0));
          let emptyReason = raw.emptyReason as EmptyReason | undefined;
          let nextActions = Array.isArray(raw.nextActions) ? (raw.nextActions as SearchNextAction[]) : [];
          if (filteredSessions.length === 0 && approvedMemories.length === 0) {
            if (!emptyReason) {
              const inferred = await inferEmptyReasonFromDaemon(engine, asOf);
              emptyReason = inferred.emptyReason;
              if (nextActions.length === 0) nextActions = inferred.nextActions;
            } else if (nextActions.length === 0) {
              nextActions = nextActionsForEmptyReason(emptyReason);
            }
          }
          const rawDiag = isObject(raw.diagnostics) ? (raw.diagnostics as SearchDiagnostics) : {};
          return {
            ok: true,
            apiVersion: "sesdb.recall/v1",
            query: {
              text,
              mode: exact ? "exact" : "all",
              ...(options.provider ? { provider: options.provider } : {}),
              ...(options.project ? { project: options.project } : {}),
              ...(options.sessionId ? { sessionId: options.sessionId } : {}),
              ...(excludeSessionId ? { excludeSessionId } : {}),
            },
            asOf,
            partial: Boolean(raw.partial ?? rawDiag.partial),
            ...(raw.truncated !== undefined ? { truncated: Boolean(raw.truncated) } : {}),
            ...(typeof raw.omitted === "number" ? { omitted: raw.omitted } : {}),
            ...(emptyReason ? { emptyReason } : {}),
            sessions: filteredSessions,
            memories: approvedMemories,
            diagnostics: {
              matchMode: rawDiag.matchMode ?? aggregateMatchMode(diagnosticTerms, exact),
              terms: rawDiag.terms ?? diagnosticTerms,
              indexTruncated: Boolean(rawDiag.indexTruncated),
              ...rawDiag,
            },
            nextActions,
            ...(typeof raw.nextCursor === "string" ? { nextCursor: raw.nextCursor } : {}),
          };
        } catch (error) {
          if (!isRecallFallbackError(error)) {
            throw error;
          }
        }
      }

      // Fallback assembly (older daemon without /v1/recall, or MemoryEngine / NdjsonEngine)
      let eventRows: Array<Record<string, unknown>> = [];
      let asOf: AsOfSnapshot = { generation: "0", builtThroughSeq: 0, committedSeq: 0 };
      let partial = false;
      let indexTruncated = false;
      let rawMemories: unknown[] = options.memories ?? [];
      let nextCursor: string | undefined;

      if (engine instanceof DaemonEngine) {
        const qs = new URLSearchParams({ q: text, limit: String(Math.min(200, limit * maxHitsPerSession * 3)) });
        if (options.provider) qs.set("provider", options.provider);
        if (options.project) qs.set("project", options.project);
        if (options.sessionId) qs.set("sessionId", options.sessionId);
        if (options.fromMs !== undefined) qs.set("fromMs", String(options.fromMs));
        if (options.toMs !== undefined) qs.set("toMs", String(options.toMs));
        if (exact) qs.set("exact", "true");
        if (options.freshness) qs.set("freshness", options.freshness);
        if (options.timeoutMs !== undefined) qs.set("timeoutMs", String(options.timeoutMs));
        if (excludeSessionId) qs.set("excludeSessionId", excludeSessionId);
        if (options.cursor) qs.set("cursor", options.cursor);

        const page = await engine.local<SearchPage>(`/search?${qs.toString()}`);
        eventRows = Array.isArray(page.items) ? page.items : [];
        asOf = normalizeAsOf(page.asOf, page.generation, page.builtThroughSeq);
        partial = Boolean(page.partial ?? page.diagnostics?.partial);
        indexTruncated = Boolean(page.diagnostics?.indexTruncated);
        nextCursor = page.nextCursor;

        if (!options.memories) {
          try {
            const memResp = await engine.local<unknown>("/memory");
            rawMemories = Array.isArray(memResp)
              ? memResp
              : isObject(memResp) && Array.isArray(memResp.items)
                ? memResp.items
                : [];
          } catch {
            rawMemories = [];
          }
        }
      } else {
        const stats = await engine.request<{ nextSeq: number; generation?: number; builtThroughSeq?: number }>("stats");
        asOf = {
          generation: String(stats.generation ?? 0),
          builtThroughSeq: stats.builtThroughSeq ?? stats.nextSeq,
          committedSeq: stats.nextSeq,
        };
        const snapshot = await scanSnapshot(engine, stats.nextSeq);
        for (const item of snapshot) {
          if (!item.evidence || !item.searchText) continue;
          if (excludeSessionId && item.event.sessionId === excludeSessionId) continue;
          if (options.sessionId && item.event.sessionId !== options.sessionId) continue;
          if (options.provider && item.provider && item.provider !== options.provider) continue;
          if (options.project && item.project && item.project !== options.project) continue;
          const tsMs = typeof item.event.timestampMs === "number" ? item.event.timestampMs : item.record.tsMs;
          if (options.fromMs !== undefined && tsMs < options.fromMs) continue;
          if (options.toMs !== undefined && tsMs >= options.toMs) continue;
          const folded = normalizeSearchText(item.searchText);
          const matched = exact
            ? terms.length > 0 && folded.includes(terms[0]!)
            : terms.length > 0 && terms.every(t => folded.includes(t));
          if (!matched) continue;
          eventRows.push({
            ...item.event,
            globalSeq: item.record.seq,
            seq: item.record.seq,
            provider: item.provider,
            project: item.project,
            searchText: item.searchText,
            evidenceSeqs: item.evidenceSeqs ?? [item.record.seq],
          });
        }
      }

      // Group hits by sessionId with bounded budget (limit sessions x maxHitsPerSession hits x maxSnippetChars)
      const sessionMap = new Map<string, RecallSessionV1>();
      let omittedHits = 0;
      for (const row of eventRows) {
        const sid = String(row.sessionId ?? "");
        if (!sid || (excludeSessionId && sid === excludeSessionId)) continue;

        const textSource = String(row.searchText ?? row.text ?? row.snippet ?? safeSearchText(row as unknown as CanonicalEvent));
        // Enforce exact/AND term matching client-side too if server did broader matching
        if (terms.length > 0 && textSource) {
          const folded = normalizeSearchText(textSource);
          const ok = exact ? folded.includes(terms[0]!) : terms.every(t => folded.includes(t));
          if (!ok) continue;
        }

        let bucket = sessionMap.get(sid);
        if (!bucket) {
          if (sessionMap.size >= limit) {
            omittedHits++;
            continue;
          }
          bucket = {
            sessionId: sid,
            ...(typeof row.provider === "string" ? { provider: row.provider } : {}),
            ...(row.project !== undefined ? { project: row.project as string | null } : {}),
            ...(row.title !== undefined ? { title: row.title as string | null } : {}),
            ...(typeof row.timestampMs === "number" ? { lastUpdatedAtMs: row.timestampMs } : {}),
            hits: [],
          };
          sessionMap.set(sid, bucket);
        }

        if (bucket.hits.length >= maxHitsPerSession) {
          omittedHits++;
          continue;
        }

        const { snippet, spans } = buildSnippetWithSpans(textSource, terms, maxSnippetChars);
        const seq = Number(row.seq ?? row.globalSeq ?? 0);
        const evidenceSeqs = Array.isArray(row.evidenceSeqs)
          ? row.evidenceSeqs.filter((n): n is number => typeof n === "number")
          : [];
        const tsMs = typeof row.timestampMs === "number" ? row.timestampMs : undefined;
        if (tsMs !== undefined && (bucket.lastUpdatedAtMs === undefined || tsMs > bucket.lastUpdatedAtMs)) {
          bucket.lastUpdatedAtMs = tsMs;
        }
        bucket.hits.push({
          eventId: String(row.eventId ?? `ev-${seq}`),
          seq,
          fieldPath: typeof row.fieldPath === "string" ? row.fieldPath : "payload.message.content",
          snippet,
          spans,
          evidenceSeqs,
          ...(tsMs !== undefined ? { timestampMs: tsMs } : {}),
        });
      }

      const sessions = [...sessionMap.values()];
      const matchedSessionIds = new Set(sessions.map(s => s.sessionId));
      const allApproved = rawMemories
        .map(normalizeApprovedMemory)
        .filter((m): m is RecallMemoryV1 => m !== undefined)
        .filter(m => memoryMatchesFilters(m, terms, exact, options, matchedSessionIds));
      const memories = allApproved.slice(0, 12);
      const omittedMemories = Math.max(0, allApproved.length - memories.length);
      const totalOmitted = omittedHits + omittedMemories;

      let emptyReason: EmptyReason | undefined;
      let nextActions: SearchNextAction[] = [];
      if (sessions.length === 0 && memories.length === 0) {
        if (engine instanceof DaemonEngine) {
          const inferred = await inferEmptyReasonFromDaemon(engine, asOf);
          emptyReason = inferred.emptyReason;
          nextActions = inferred.nextActions;
        } else {
          emptyReason = asOf.builtThroughSeq === 0 ? "index_empty" : "no_match";
          nextActions = nextActionsForEmptyReason(emptyReason);
        }
      }

      return {
        ok: true,
        apiVersion: "sesdb.recall/v1",
        query: {
          text,
          mode: exact ? "exact" : "all",
          ...(options.provider ? { provider: options.provider } : {}),
          ...(options.project ? { project: options.project } : {}),
          ...(options.sessionId ? { sessionId: options.sessionId } : {}),
          ...(excludeSessionId ? { excludeSessionId } : {}),
        },
        asOf,
        partial,
        ...(totalOmitted > 0 ? { truncated: true, omitted: totalOmitted } : { truncated: false, omitted: 0 }),
        ...(emptyReason ? { emptyReason } : {}),
        sessions,
        memories,
        diagnostics: {
          matchMode: aggregateMatchMode(diagnosticTerms, exact),
          terms: diagnosticTerms,
          indexTruncated,
        },
        nextActions,
        ...(nextCursor ? { nextCursor } : {}),
      };
    },

    async query(request) {
      const input = typeof request === "string" ? { sessionql: request } : request;
      const parameters = input.parameters ?? {};
      const plan = parseSessionQL(input.sessionql);
      if (engine instanceof DaemonEngine) {
        if (isAdvancedPlan(plan)) {
          const advanced = await tryDaemonAdvancedQuery(engine, input, plan);
          if (advanced) return advanced;
          // Fall through to the deterministic local executor over the daemon's
          // fixed-watermark RPC scan when the old daemon lacks graph operators.
        } else {
          return engine.local<QueryResult>("/v1/query/execute", {
            method: "POST",
            body: JSON.stringify({
              apiVersion: "query.usl.dev/v1",
              query: { sessionql: input.sessionql },
              parameters,
              ...(input.page ? { page: input.page } : {}),
              freshness: input.freshness ?? { kind: "indexed" },
              ...(input.includeExplain ? { includeExplain: true } : {}),
            }),
          });
        }
      }
      for (const parameter of plan.parameters) {
        if (!Object.hasOwn(parameters, parameter.name)) throw new SesdbQueryError("invalid_parameter", `missing parameter: $${parameter.name}`);
        const value = parameters[parameter.name];
        const valid = parameter.type === "timestamp" || parameter.type === "duration" ? typeof value === "string"
          : parameter.type === "string[]" ? Array.isArray(value) && value.every(item => typeof item === "string")
          : parameter.type === "number[]" ? Array.isArray(value) && value.every(item => typeof item === "number")
          : typeof value === parameter.type;
        if (!valid) throw new SesdbQueryError("type_error", `$${parameter.name} must be a ${parameter.type}`);
      }
      for (const name of Object.keys(parameters)) if (!plan.parameters.some(parameter => parameter.name === name)) throw new SesdbQueryError("invalid_parameter", `undeclared parameter: $${name}`);
      if (plan.source !== "events" && !(plan.source === "sessions" && plan.stages.some(stage => stage.op === "traverse"))) throw new SesdbQueryError("unsupported_capability", "local advanced execution supports events and sessions traversal sources");
      const executableStages = new Set<Stage["op"]>(["where", "search", "project", "sort", "limit", "group", "summarize", "match", "traverse"]);
      const unsupportedStage = plan.stages.find(stage => !executableStages.has(stage.op));
      if (unsupportedStage) throw new SesdbQueryError("unsupported_capability", `${unsupportedStage.op} execution is not available in the foundation engine`);
      const unsupportedSearch = plan.stages.find(
        (stage): stage is Extract<Stage, { op: "search" }> => stage.op === "search" && stage.kind !== "text" && !stage.localOnly,
      );
      if (unsupportedSearch) throw new SesdbQueryError("unsupported_capability", `${unsupportedSearch.kind} search requires the explicit local ${unsupportedSearch.kind} stage`);

      const stats = await engine.request<{ nextSeq: number; generation?: number; builtThroughSeq?: number }>("stats");
      const asOfSeq = stats.nextSeq;
      let rows: ReferenceRow[] = await scanSnapshot(engine, asOfSeq);
      const snapshotEvents = rows.filter((row): row is IndexedEvent => indexed(row));
      if (plan.source === "sessions") rows = sessionRowsFromEvents(snapshotEvents);
      rows.sort((left, right) => indexed(left) && indexed(right) ? left.event.eventId.localeCompare(right.event.eventId) : 0);
      let rankingDiagnostics: LocalRankingDiagnostics | undefined;
      const explainStages: NonNullable<QueryResult["explain"]>["stages"] = [];
      let groupKeys: string[] = [];
      for (const [ordinal, stage] of plan.stages.entries()) {
        const inputRows = rows.length;
        if (stage.op === "where") rows = rows.filter(row => evaluate(stage.expression, row, parameters));
        else if (stage.op === "search") {
          const query = boundValue(stage.query, rows[0] ?? {}, parameters);
          if (typeof query !== "string") throw new SesdbQueryError("type_error", "search query must be a string");
          if (stage.localOnly) {
            const candidates: HybridDocument[] = rows.flatMap(row => {
              if (!indexed(row) || !row.evidence || !row.searchText) return [];
              return [{ id: `${row.event.sessionId}:${row.event.eventId}`, text: row.searchText, sessionId: row.event.sessionId, kind: "event" as const, row }];
            });
            const ranked = rankLocalDocuments(query, candidates, stage.kind as LocalSearchMode, stage.hitsPerSession);
            rankingDiagnostics = ranked.diagnostics;
            rows = ranked.items.map(item => {
              const original = item.document.row as IndexedEvent;
              return {
                ...original,
                event: { ...original.event, searchScore: item.score, lexicalScore: item.lexicalScore, semanticScore: item.semanticScore },
              };
            });
          } else {
            const terms = tokenizeQueryTerms(query, false);
            rows = rows.filter(row => {
              if (!indexed(row) || !row.evidence || !row.searchText) return false;
              const folded = normalizeSearchText(row.searchText);
              return terms.length > 0 && terms.every(t => folded.includes(t));
            });
          }
        } else if (stage.op === "match") rows = executeArrowMatch(rows, stage, parameters);
        else if (stage.op === "traverse") rows = executeTraverse(rows, stage, snapshotEvents);
        else if (stage.op === "sort") {
          rows = [...rows].sort((left, right) => {
            for (const key of stage.keys) {
              const result = compare(field(left, key.field), field(right, key.field));
              if (result) return key.direction === "asc" ? result : -result;
            }
            return (indexed(left) ? left.event.eventId : stable(left)).localeCompare(indexed(right) ? right.event.eventId : stable(right));
          });
        } else if (stage.op === "group") groupKeys = stage.keys;
        else if (stage.op === "summarize") {
          const groups = new Map<string, ReferenceRow[]>();
          for (const row of rows) { const key = stable(groupKeys.map(name => field(row, name))); const members = groups.get(key); if (members) members.push(row); else groups.set(key, [row]); }
          if (!rows.length && !groupKeys.length) groups.set("[]", []);
          rows = [...groups.values()].map(members => {
            const result: Record<string, unknown> = Object.fromEntries(groupKeys.map(key => [key, members[0] ? field(members[0], key) : null]));
            for (const aggregate of stage.values) {
              const values = aggregate.field ? members.map(row => field(row, aggregate.field!)).filter(value => value != null) : [];
              if (aggregate.function === "count") result[aggregate.as] = aggregate.field ? values.length : members.length;
              else if (aggregate.function === "count_distinct") result[aggregate.as] = new Set(values.map(stable)).size;
              else if (!values.length) result[aggregate.as] = null;
              else if (aggregate.function === "min") result[aggregate.as] = [...values].sort(compare)[0];
              else if (aggregate.function === "max") result[aggregate.as] = [...values].sort(compare).at(-1);
              else { const numbers = values.filter((value): value is number => typeof value === "number").sort((a, b) => a - b); if (numbers.length !== values.length) throw new SesdbQueryError("type_error", `${aggregate.function} requires numeric values`); if (aggregate.function === "sum") result[aggregate.as] = numbers.reduce((sum, value) => sum + value, 0); else if (aggregate.function === "avg") result[aggregate.as] = numbers.reduce((sum, value) => sum + value, 0) / numbers.length; else result[aggregate.as] = numbers[Math.round((numbers.length - 1) * (aggregate.function === "p50" ? 0.5 : 0.95))]; }
            }
            return result;
          });
        } else if (stage.op === "project") rows = rows.map(row => ({
          ...Object.fromEntries(stage.fields.map(item => item.kind === "field" ? [item.as ?? item.path, field(row, item.path)] : [item.as ?? item.name, field(row, item.name)])),
          __sesdbFields: indexed(row) ? { ...row.event, globalSeq: row.record.seq } : row.__sesdbFields ?? row,
        }));
        else if (stage.op === "limit") rows = rows.slice(0, stage.count);
        explainStages.push({
          ordinal,
          op: stage.op,
          inputType: "events",
          outputType: stage.op === "project" ? "projection" : "events",
          indexes: [],
          inputRows,
          outputRows: rows.length,
        });
      }
      const warnings: QueryResult["warnings"] = [];
      if (!plan.stages.some(stage => stage.op === "limit") && rows.length > 1_000) {
        rows = rows.slice(0, 1_000);
        warnings.push({ code: "implicit_limit", message: "foundation queries return at most 1000 rows unless an explicit lower limit is provided" });
      }
      const resultRows = rows.map(row => {
        if (!indexed(row)) { const { __sesdbFields: _, ...visible } = row; return visible; }
        return {
          ...row.event,
          globalSeq: row.record.seq,
          ...(row.evidence ? { evidence: row.evidence, searchText: row.searchText } : {}),
        };
      });
      const queryHash = createHash("sha256").update(stable({ plan, parameters, asp: plan.asp })).digest("hex");
      return {
        apiVersion: "query.usl.dev/v1",
        queryHash,
        asOfSeq,
        watermarks: [
          { index: "structured", generation: String(stats.generation ?? 0), builtThroughSeq: stats.builtThroughSeq ?? asOfSeq, used: true },
        ],
        rows: resultRows,
        warnings,
        ...(rankingDiagnostics ? { diagnostics: rankingDiagnostics } : {}),
        ...(input.includeExplain ? {
          explain: {
            normalizedPlan: plan,
            asOfDecision: { freshness: { kind: "indexed" }, committedSeqAtStart: asOfSeq, selectedAsOfSeq: asOfSeq },
            stages: explainStages,
            warnings,
          },
        } : {}),
      };
    },

    async recent(limit = 20) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw new SesdbQueryError("invalid_parameter", "recent limit must be between 1 and 1000");
      const stats = await engine.request<{ nextSeq: number }>("stats");
      const fromSeq = Math.max(0, stats.nextSeq - limit);
      return (await engine.request<ScanResult>("scan", { fromSeq, limit })).records;
    },

    async raw(sessionId, fromSeq = 0) {
      if (!sessionId.match(/^[0-9a-f]{64}$/)) throw new SesdbQueryError("invalid_parameter", "sessionId must be 64 lowercase hex characters");
      return scanRawRecords(engine, { sessionId, fromSeq });
    },

    capabilities() {
      return engine.request("capabilities");
    },
  };
  return api;
}

export async function connectSesdb(options: DaemonOptions = {}): Promise<ConnectedSesdb> {
  const engine: EngineClient = process.env.SESDB_TRANSPORT === "stdio" ? new NdjsonEngine(options) : await DaemonEngine.connect(options);
  const base = createSesdb(engine);
  const daemon = engine instanceof DaemonEngine ? engine : undefined;
  const required = () => { if (!daemon) throw new SesdbQueryError("unsupported_capability", "operation requires daemon transport"); return daemon; };

  const structuredPage = async (source: "sessions" | "events", text: string | undefined, settings: LocalPageOptions): Promise<SessionPage | SearchPage> => {
    const d = required();
    const limit = settings.limit ?? (source === "sessions" ? 100 : (text !== undefined ? 20 : 100));

    // For text search on daemon, use GET /search so we preserve W2-Rust Sidecar diagnostics,
    // exact mode, partial/indexTruncated, and emptyReason/nextActions.
    if (source === "events" && text !== undefined) {
      if (settings.mode && settings.mode !== "lexical") {
        const recalled = await base.recall(text, { ...settings, mode: settings.mode });
        const items = recalled.sessions.flatMap(session => session.hits.map(hit => ({
          sessionId: session.sessionId,
          ...(session.provider ? { provider: session.provider } : {}),
          ...(session.project !== undefined ? { project: session.project } : {}),
          eventId: hit.eventId,
          seq: hit.seq,
          globalSeq: hit.seq,
          snippet: hit.snippet,
          searchText: hit.snippet,
          spans: hit.spans,
          evidenceSeqs: hit.evidenceSeqs,
          ...(hit.timestampMs !== undefined ? { timestampMs: hit.timestampMs } : {}),
          score: hit.score,
          lexicalScore: hit.lexicalScore,
          semanticScore: hit.semanticScore,
        }))).slice(0, limit);
        return {
          items,
          generation: recalled.asOf.generation,
          builtThroughSeq: recalled.asOf.builtThroughSeq,
          asOf: recalled.asOf,
          partial: recalled.partial,
          ...(recalled.emptyReason ? { emptyReason: recalled.emptyReason } : {}),
          diagnostics: recalled.diagnostics,
          nextActions: recalled.nextActions,
        };
      }
      const qs = new URLSearchParams({ q: text, limit: String(limit) });
      if (settings.history) qs.set("history", "true");
      if (settings.cursor) qs.set("cursor", settings.cursor);
      if (settings.provider) qs.set("provider", settings.provider);
      if (settings.project) qs.set("project", settings.project);
      if (settings.sessionId) qs.set("sessionId", settings.sessionId);
      if (settings.fromMs !== undefined) qs.set("fromMs", String(settings.fromMs));
      if (settings.toMs !== undefined) qs.set("toMs", String(settings.toMs));
      if (settings.exact) qs.set("exact", "true");
      if (settings.freshness) qs.set("freshness", settings.freshness);
      if (settings.timeoutMs !== undefined) qs.set("timeoutMs", String(settings.timeoutMs));
      if (settings.excludeSessionId) qs.set("excludeSessionId", settings.excludeSessionId);

      const page = await d.local<SearchPage>(`/search?${qs.toString()}`);
      let items = Array.isArray(page.items) ? page.items : [];
      if (settings.excludeSessionId) {
        items = items.filter(item => item.sessionId !== settings.excludeSessionId);
      }
      const terms = tokenizeQueryTerms(text, Boolean(settings.exact));
      const diagTerms: SearchDiagnosticTerm[] = terms.map(t => ({
        text: t,
        mode: classifyTermMode(t, Boolean(settings.exact)),
      }));
      const asOf = normalizeAsOf(page.asOf, page.generation, page.builtThroughSeq);
      let emptyReason = page.emptyReason;
      let nextActions = page.nextActions ?? [];
      if (items.length === 0) {
        if (!emptyReason) {
          const inferred = await inferEmptyReasonFromDaemon(d, asOf);
          emptyReason = inferred.emptyReason;
          if (nextActions.length === 0) nextActions = inferred.nextActions;
        } else if (nextActions.length === 0) {
          nextActions = nextActionsForEmptyReason(emptyReason);
        }
      }
      const existingDiag = page.diagnostics ?? {};
      return {
        ...page,
        items,
        generation: String(asOf.generation),
        builtThroughSeq: asOf.builtThroughSeq,
        asOf,
        partial: Boolean(page.partial ?? existingDiag.partial),
        ...(emptyReason ? { emptyReason } : {}),
        diagnostics: {
          matchMode: existingDiag.matchMode ?? aggregateMatchMode(diagTerms, Boolean(settings.exact)),
          terms: existingDiag.terms ?? diagTerms,
          partial: Boolean(page.partial ?? existingDiag.partial),
          indexTruncated: Boolean(existingDiag.indexTruncated),
          ...existingDiag,
        },
        nextActions,
      };
    }

    const parameters: Record<string, unknown> = {};
    const predicates: string[] = [];
    const bind = (fieldName: string, name: string, value: unknown) => { parameters[name] = value; predicates.push(`${fieldName} = $${name}`); };
    if (settings.provider) bind("provider", "provider", settings.provider);
    if (settings.project) bind("project", "project", settings.project);
    if (settings.sessionId) bind("sessionId", "sessionId", settings.sessionId);
    if (settings.fromMs !== undefined) { parameters.fromMs = settings.fromMs; predicates.push(`${source === "sessions" ? "lastUpdatedAtMs" : "timestampMs"} >= $fromMs`); }
    if (settings.toMs !== undefined) { parameters.toMs = settings.toMs; predicates.push(`${source === "sessions" ? "lastUpdatedAtMs" : "timestampMs"} < $toMs`); }
    if (text !== undefined) parameters.query = text;
    const sessionql = [`from ${source}`, ...(predicates.length ? [`where ${predicates.join(" and ")}`] : []), ...(text === undefined ? [] : ["search text $query"]), `sort by ${source === "sessions" ? "lastUpdatedAt desc, sessionId asc" : "timestampMs asc, eventId asc"}`].join(" | ");
    const freshness = settings.freshness === "wait"
      ? { kind: "wait" as const, timeoutMs: settings.timeoutMs ?? 10_000 }
      : { kind: "indexed" as const };
    const result = await base.query({ sessionql, parameters, page: { size: limit, ...(settings.cursor ? { cursor: settings.cursor } : {}) }, freshness });
    const watermark = result.watermarks.find(item => item.index === "structured") ?? result.watermarks[0];
    const generation = String(watermark?.generation ?? 0);
    const builtThroughSeq = watermark?.builtThroughSeq ?? result.asOfSeq;
    const asOf: AsOfSnapshot = { generation, builtThroughSeq, committedSeq: result.asOfSeq };
    return {
      items: result.rows,
      generation,
      builtThroughSeq,
      asOf,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  };

  return Object.assign(base, {
    engine,
    searchPage(text: string, settings: LocalPageOptions = {}) { return structuredPage("events", text, settings) as Promise<SearchPage>; },
    sessions(options: number | LocalPageOptions = 100) { return structuredPage("sessions", undefined, typeof options === "number" ? { limit: options } : options) as Promise<SessionPage>; },
    timeline(sessionId: string, settings: Omit<LocalPageOptions, "provider" | "project" | "sessionId"> = {}) { return structuredPage("events", undefined, { ...settings, sessionId }) as Promise<SearchPage>; },
    providerHealth() { return required().local("/providers"); },
    reconcile(provider?: HarnessProviderId) { return required().local(provider ? `/providers/${provider}/reconcile` : "/index/reconcile", { method: "POST" }); },
    rebuildIndex() { return required().local("/index/rebuild", { method: "POST" }); },
  });
}
