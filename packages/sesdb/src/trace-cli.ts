/**
 * `sesdb trace <export | convert | verify | view>` & exchange-format `0xF0+0xF1` import toolchain.
 *
 * Bridges online SESDB durable logs with the 4-format clean-room MIT interop
 * engine (ASP Bundle v2 <-> USF v1 JSON/JSONL <-> Harbor ATIF-v1.8 <-> HF STS)
 * and the zero-backend static HTML Viewer.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectSesdb, createSesdb, type ConnectedSesdb, type Sesdb } from "./index.js";
import { DaemonEngine, SesdbRpcError, type EngineClient, type StoredRecord } from "./engine.js";
import { exportStaticViewer, type StaticViewerMemoryItem } from "./static-viewer.js";

export const KIND_EVIDENCE = 0xf0;
export const KIND_CANONICAL_EVENT = 0xf1;

export type TraceFormat = "asp" | "usf" | "usf-jsonl" | "atif" | "sts";
export type TraceProfile = "local" | "published";

export interface TraceConversionReport {
  readonly from: string;
  readonly to: string;
  readonly lossless: boolean;
  readonly droppedFields: readonly string[];
  readonly strippedOpaquePayloads: readonly string[];
  readonly warnings: readonly string[];
}

export interface TraceVerificationResult {
  readonly ok: boolean;
  readonly format: TraceFormat;
  readonly summary: Record<string, unknown>;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

interface UslConvertModule {
  detectTraceFormat(input: string | unknown): TraceFormat;
  convertTrace(
    input: string | unknown,
    options: { from?: TraceFormat | "auto"; to: TraceFormat; profile?: TraceProfile; pretty?: boolean; singleJson?: boolean },
  ): { from: TraceFormat; to: TraceFormat; output: unknown; text: string; usf: unknown; report: TraceConversionReport };
  verifyTraceIntegrity(input: string | unknown, format?: TraceFormat | "auto"): TraceVerificationResult;
  isInteropFormat(value: string): boolean;
  adapterFor?: (name: string) => {
    importFile(path: string, options?: { sessionId?: string }): unknown;
    exportBundle(bundle: unknown): { kind: "text" | "json"; value: unknown; loss: readonly string[] };
  };
}

let cachedModule: Promise<UslConvertModule> | undefined;

/**
 * Resolve `@agent-session-protocol/usl-convert` cleanly in both packed plain-Node
 * installs (installed package -> dist) and monorepo TypeScript test runs (tsx).
 * Compiled `dist/*.js` NEVER loads sibling `src/*.ts`.
 */
async function loadInterop(): Promise<UslConvertModule> {
  if (!cachedModule) {
    cachedModule = (async () => {
      const here = dirname(fileURLToPath(import.meta.url));
      const runningCompiled = import.meta.url.endsWith(".js");
      const pkgName = "@agent-session-protocol/usl-convert";
      if (runningCompiled) {
        try {
          return (await import(pkgName)) as UslConvertModule;
        } catch {
          // Monorepo fallback: compiled sibling dist only (never src/*.ts or tsx).
        }
        const distCandidates = [
          resolve(here, "../../usl-convert/dist/index.js"),
          resolve(here, "../../usl-convert/dist/interop.js"),
        ];
        for (const candidate of distCandidates) {
          if (existsSync(candidate)) {
            return (await import(pathToFileURL(candidate).href)) as UslConvertModule;
          }
        }
        return (await import(pkgName)) as UslConvertModule;
      }

      const srcCandidates = [
        resolve(here, "../../usl-convert/src/index.ts"),
        resolve(here, "../../usl-convert/src/interop.ts"),
        resolve(here, "../../usl-convert/dist/index.js"),
      ];
      for (const candidate of srcCandidates) {
        if (existsSync(candidate)) {
          return (await import(pathToFileURL(candidate).href)) as UslConvertModule;
        }
      }
      return (await import(pkgName)) as UslConvertModule;
    })();
  }
  return cachedModule;
}

const TRACE_FORMATS: readonly TraceFormat[] = ["asp", "usf", "usf-jsonl", "atif", "sts"];
const TRACE_PROFILES: readonly TraceProfile[] = ["local", "published"];
const BINARY_EXTENSIONS = new Set([".sqlite", ".sqlite3", ".db", ".zst", ".zstd", ".gz"]);

/** Runtime-validate a `--format` / `--to` / `--from` value (no silent TypeScript casts). */
export function parseTraceFormat(value: string, flag: string): TraceFormat {
  if ((TRACE_FORMATS as readonly string[]).includes(value)) return value as TraceFormat;
  throw new Error(`invalid ${flag} "${value}" (expected one of: ${TRACE_FORMATS.join(", ")})`);
}

/** Runtime-validate a `--profile` value. */
export function parseTraceProfile(value: string): TraceProfile {
  if ((TRACE_PROFILES as readonly string[]).includes(value)) return value as TraceProfile;
  throw new Error(`invalid --profile "${value}" (expected one of: ${TRACE_PROFILES.join(", ")})`);
}

/**
 * Return the detected exchange format (`asp`, `usf`, `usf-jsonl`, `atif`, `sts`) if the file
 * is a standard interop trace, or `undefined` if it is a binary/native 18-harness file.
 */
export async function tryDetectExchangeFormat(inputPath: string): Promise<TraceFormat | undefined> {
  const resolved = resolve(inputPath);
  const ext = extname(resolved).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return undefined;
  const rawBytes = readFileSync(resolved);
  // Reject SQLite magic ("SQLite format 3\0") and Zstd frame magic (28 B5 2F FD)
  if (rawBytes.byteLength >= 4) {
    if (rawBytes[0] === 0x28 && rawBytes[1] === 0xb5 && rawBytes[2] === 0x2f && rawBytes[3] === 0xfd) return undefined;
    if (rawBytes.subarray(0, 15).toString("ascii") === "SQLite format 3") return undefined;
  }
  const text = rawBytes.toString("utf8");
  if (!text.trim()) return undefined;
  const interop = await loadInterop();
  try {
    return interop.detectTraceFormat(text);
  } catch {
    return undefined;
  }
}

function assertMaxPositionals(command: string, positionals: readonly string[], max: number): void {
  if (positionals.length > max) {
    throw new Error(`trace ${command}: unexpected extra argument(s): ${positionals.slice(max).join(" ")}`);
  }
}

/** Compact CLI result when `--out` is given: never echo multi-megabyte trace text to stdout. */
export function compactOutResult(result: { outPath?: string; text: string; report: unknown } & Record<string, unknown>): Record<string, unknown> {
  const { text, output: _output, ...rest } = result;
  return { ...rest, ok: true, bytes: Buffer.byteLength(text, "utf8") };
}

type JsonRecord = Record<string, unknown>;
function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}
function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
function canonicalJson(value: unknown): string {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as JsonRecord)
          .filter(([, item]) => item !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, item]) => [k, canon(item)]),
      );
    }
    return v;
  };
  return JSON.stringify(canon(value));
}

function decodeStoredEvent(record: StoredRecord): { event: JsonRecord; evidence?: JsonRecord } | undefined {
  if (record.kind === KIND_EVIDENCE) return undefined;
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(record.body))) as unknown;
    const rec = asRecord(parsed);
    const ev = asRecord(rec.event ?? rec);
    if (ev.schemaVersion !== "1.0" || typeof ev.eventId !== "string" || typeof ev.type !== "string") return undefined;
    return { event: ev, ...(rec.evidence && typeof rec.evidence === "object" ? { evidence: asRecord(rec.evidence) } : {}) };
  } catch {
    return undefined;
  }
}

/** Reconstruct a valid `asp-bundle/v2` from stored SESDB event records for a session. */
function recordsToAspBundle(sessionId: string, records: readonly StoredRecord[]): JsonRecord {
  const decoded = records.map(decodeStoredEvent).filter((x): x is NonNullable<typeof x> => x !== undefined);
  if (decoded.length === 0) {
    throw new Error(`no canonical ASP events found for session: ${sessionId}`);
  }

  const events = decoded.map(d => d.event);
  const firstEvent = events[0]!;
  const agentSessionId =
    (typeof asRecord(firstEvent.correlation).agentSessionId === "string"
      ? String(asRecord(firstEvent.correlation).agentSessionId)
      : `as:${sha256(sessionId).slice(0, 32)}`);
  const startedPayload = events.find(e => e.type === "session.started")?.payload;
  const cwd = typeof asRecord(startedPayload).cwd === "string" ? String(asRecord(startedPayload).cwd) : undefined;
  const rawAdapter = String(asRecord(firstEvent.source).adapter ?? firstEvent.provider ?? "usf");
  const knownHarnesses = new Set(["pi", "dimagent", "claude", "codex", "kimi", "deepseek", "usf", "atif", "sts"]);
  const adapterSuffix = rawAdapter.split("/").at(-1) ?? rawAdapter;
  const harness = knownHarnesses.has(adapterSuffix) ? adapterSuffix : "usf";

  const messages: JsonRecord[] = [];
  const tools: JsonRecord[] = [];
  const runsMap = new Map<string, { id: string; startedAt: string; completedAt?: string; state: string }>();
  const turnsMap = new Map<string, { id: string; runId: string; startedAt: string; completedAt?: string; state: string }>();

  for (const ev of events) {
    const c = asRecord(ev.correlation);
    const p = asRecord(ev.payload);
    const ts = String(ev.timestamp);
    const src = asRecord(ev.source);
    const prov = {
      sourceEventIds: [String(ev.eventId)],
      layer: String(src.layer ?? "L1"),
      adapter: String(src.adapter ?? "sesdb"),
      authenticated: Boolean(src.authenticated),
      observationCount: 1,
    };

    if (ev.type === "run.started" && typeof c.runId === "string") {
      runsMap.set(c.runId, { id: c.runId, startedAt: ts, state: "running" });
    } else if (ev.type === "run.settled" && typeof c.runId === "string") {
      const r = runsMap.get(c.runId) ?? { id: c.runId, startedAt: ts, state: "completed" };
      r.state = String(p.state ?? "completed");
      r.completedAt = ts;
      runsMap.set(c.runId, r);
    } else if (ev.type === "turn.started" && typeof c.turnId === "string") {
      turnsMap.set(c.turnId, { id: c.turnId, runId: String(c.runId ?? ""), startedAt: ts, state: "running" });
    } else if (ev.type === "turn.completed" && typeof c.turnId === "string") {
      const t = turnsMap.get(c.turnId) ?? { id: c.turnId, runId: String(c.runId ?? ""), startedAt: ts, state: "completed" };
      t.state = String(p.state ?? "completed");
      t.completedAt = ts;
      turnsMap.set(c.turnId, t);
    } else if (String(ev.type).startsWith("message.") && typeof c.messageId === "string") {
      const m = asRecord(p.message);
      const rawContent = m.content;
      const blocks = Array.isArray(rawContent)
        ? rawContent
        : typeof rawContent === "string"
          ? [{ type: "text", text: rawContent }]
          : [];
      const role = m.role === "toolResult" ? "tool" : String(m.role ?? "unknown");
      messages.push({
        id: c.messageId,
        runId: String(c.runId ?? ""),
        ...(typeof c.turnId === "string" ? { turnId: c.turnId } : {}),
        ...(typeof c.parentId === "string" ? { parentId: c.parentId } : {}),
        ...(typeof c.toolCallId === "string" ? { toolCallId: c.toolCallId } : {}),
        ...(typeof c.toolResultId === "string" ? { toolResultId: c.toolResultId } : {}),
        order: typeof p.messageIndex === "number" ? p.messageIndex : messages.length,
        role,
        state: String(p.state ?? "completed"),
        revision: Number(ev.entityRevision ?? 1),
        blocks,
        createdAt: ts,
        updatedAt: ts,
        ...(m.model !== undefined ? { model: m.model } : {}),
        ...(m.usage !== undefined ? { usage: m.usage } : {}),
        ...(m.stopReason !== undefined ? { stopReason: m.stopReason } : {}),
        provenance: prov,
      });
    } else if (String(ev.type).startsWith("tool.") && typeof c.toolCallId === "string") {
      tools.push({
        id: c.toolCallId,
        runId: String(c.runId ?? ""),
        ...(typeof c.turnId === "string" ? { turnId: c.turnId } : {}),
        ...(typeof c.messageId === "string" ? { parentMessageId: c.messageId } : {}),
        ...(typeof c.toolResultId === "string" ? { toolResultId: c.toolResultId } : {}),
        order: typeof p.toolIndex === "number" ? p.toolIndex : tools.length,
        name: String(p.toolName ?? "unknown"),
        state: String(p.state ?? (p.isError ? "failed" : "completed")),
        revision: Number(ev.entityRevision ?? 1),
        arguments: p.args ?? null,
        ...(p.result !== undefined ? { result: p.result } : {}),
        ...(p.isError !== undefined ? { isError: Boolean(p.isError) } : {}),
        createdAt: ts,
        updatedAt: ts,
        provenance: prov,
      });
    }
  }

  const runs = [...runsMap.values()].map(r => ({
    ...r,
    revision: 1,
    turnIds: [...turnsMap.values()].filter(t => t.runId === r.id).map(t => t.id),
    messageIds: messages.filter(m => m.runId === r.id).map(m => String(m.id)),
    toolCallIds: tools.filter(t => t.runId === r.id).map(t => String(t.id)),
    provenance: { sourceEventIds: [String(firstEvent.eventId)], layer: "L1", adapter: "sesdb", authenticated: false, observationCount: 1 },
  }));
  const turns = [...turnsMap.values()].map(t => ({
    ...t,
    revision: 1,
    messageIds: messages.filter(m => m.turnId === t.id).map(m => String(m.id)),
    toolCallIds: tools.filter(x => x.turnId === t.id).map(x => String(x.id)),
    provenance: { sourceEventIds: [String(firstEvent.eventId)], layer: "L1", adapter: "sesdb", authenticated: false, observationCount: 1 },
  }));

  const timestamps = events.map(e => Date.parse(String(e.timestamp))).filter(Number.isFinite);
  const createdAt = new Date(timestamps.length ? Math.min(...timestamps) : 0).toISOString();
  const evidenceJson = canonicalJson(events);
  const evidenceBytes = Buffer.from(evidenceJson, "utf8");
  const sourceSha = sha256(evidenceBytes);

  const unsigned: JsonRecord = {
    format: "asp-bundle",
    version: 2,
    createdAt,
    native: {
      harness,
      sessionId,
      sourceSha256: sourceSha,
    },
    provenance: {
      nativeFormat: harness,
      sources: [
        {
          logicalPath: `sesdb-${sessionId.slice(0, 16)}.events.json`,
          role: "sesdb-export",
          size: evidenceBytes.byteLength,
          sha256: sourceSha,
          captureMode: "generated-snapshot",
        },
      ],
      adapter: { id: "sesdb/trace-export", version: "0.4.0-alpha.0", revision: "asp-bundle/v2" },
    },
    pivot: {
      schemaVersion: "1.0",
      id: agentSessionId,
      nativeSessionId: sessionId,
      ...(cwd ? { cwd } : {}),
      epoch: `sesdb:${sha256(`${sessionId}:${events.length}`).slice(0, 32)}`,
      revision: events.length,
      seq: events.length - 1,
      nextSeq: events.length,
      status: "exited",
      degradedReasons: ["exported from sesdb archive"],
      capabilities: [],
      runs,
      turns,
      messages,
      tools,
      pendingActions: [],
    },
    evidence: events,
    fidelity: [
      { axis: "events", level: "preserved", detail: "exported directly from SESDB append-only evidence log" },
    ],
    loss: [],
  };

  return {
    ...unsigned,
    integrity: {
      algorithm: "sha256",
      canonicalization: "canonical-json/v1",
      digest: sha256(canonicalJson(unsigned)),
    },
  };
}

export interface TraceDaemonTransport {
  local<T>(path: string, init?: RequestInit): Promise<T>;
}

export interface TraceRuntimeContext {
  readonly db?: Sesdb | ConnectedSesdb;
  readonly engine?: EngineClient;
  readonly transport?: TraceDaemonTransport;
}

export interface ExportSessionTraceOptions extends TraceRuntimeContext {
  readonly sessionId: string;
  readonly format?: TraceFormat;
  readonly profile?: TraceProfile;
  readonly outPath?: string;
}

/** Export a session from SESDB as `asp` (`asp-bundle/v2`), `usf`, `usf-jsonl`, `atif`, or `sts`. */
export async function exportSessionTrace(options: ExportSessionTraceOptions) {
  const interop = await loadInterop();
  const format: TraceFormat = options.format ?? "usf";
  const profile: TraceProfile = options.profile ?? "local";

  let connected: ConnectedSesdb | undefined;
  const db: Sesdb = options.db ?? (options.engine ? createSesdb(options.engine) : (connected = await connectSesdb()));

  try {
    let records: StoredRecord[];
    if (/^[0-9a-f]{64}$/.test(options.sessionId)) {
      records = await db.raw(options.sessionId);
    } else {
      const hashedId = sha256(options.sessionId);
      records = await db.raw(hashedId);
    }
    const bundle = recordsToAspBundle(options.sessionId, records);
    const converted = interop.convertTrace(bundle, { from: "asp", to: format, profile });

    if (options.outPath) {
      const target = resolve(options.outPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, converted.text, "utf8");
    }

    return {
      ok: true as const,
      sessionId: options.sessionId,
      format,
      profile,
      ...(options.outPath ? { outPath: resolve(options.outPath) } : {}),
      text: converted.text,
      output: converted.output,
      report: converted.report,
    };
  } finally {
    if (connected) await connected.engine.close();
  }
}

export interface ConvertTraceFileOptions {
  readonly inputPath: string;
  readonly from?: string;
  readonly to: string;
  readonly profile?: TraceProfile;
  readonly outPath?: string;
  readonly singleJson?: boolean;
  readonly sessionId?: string;
}

/** Offline trace format conversion (supports ASP, USF, USF-JSONL, ATIF 1.8, HF STS, plus native harnesses via usl-convert). */
export async function convertTraceFile(options: ConvertTraceFileOptions) {
  const interop = await loadInterop();
  const inputPath = resolve(options.inputPath);
  if (!existsSync(inputPath)) throw new Error(`input trace not found: ${inputPath}`);
  const rawText = readFileSync(inputPath, "utf8");

  const from = options.from ?? "auto";
  const profile: TraceProfile = options.profile ?? "local";

  let text: string;
  let output: unknown;
  let report: TraceConversionReport;
  let resolvedFrom: string;

  if (from === "auto" || interop.isInteropFormat(from)) {
    const res = interop.convertTrace(rawText, {
      from: from === "auto" ? "auto" : (from as TraceFormat),
      to: options.to as TraceFormat,
      profile,
      singleJson: options.singleJson,
    });
    text = res.text;
    output = res.output;
    report = res.report;
    resolvedFrom = res.from;
  } else if (interop.adapterFor) {
    const bundle = interop.adapterFor(from).importFile(inputPath, { ...(options.sessionId ? { sessionId: options.sessionId } : {}) });
    const res = interop.convertTrace(bundle, { from: "asp", to: options.to as TraceFormat, profile, singleJson: options.singleJson });
    text = res.text;
    output = res.output;
    report = res.report;
    resolvedFrom = from;
  } else {
    throw new Error(`unsupported source format: ${from}`);
  }

  if (options.outPath) {
    const target = resolve(options.outPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text, "utf8");
  }

  return {
    ok: true as const,
    from: resolvedFrom,
    to: options.to,
    profile,
    ...(options.outPath ? { outPath: resolve(options.outPath) } : {}),
    text,
    output,
    report,
  };
}

export interface ImportSessionTraceOptions extends TraceRuntimeContext {
  readonly inputPath: string;
  readonly from?: TraceFormat | "auto";
  /** Optional explicit 64-hex SESDB sessionId; derived deterministically from native session ID if omitted. */
  readonly sessionId?: string;
  /** Optional canonical provider override (defaults to bundle native harness or detected format). */
  readonly provider?: string;
  /** Optional project tag override (defaults to bundle pivot.cwd if present). */
  readonly project?: string;
  /** Preview without mutating the store. */
  readonly dryRun?: boolean;
}

function isImportEventsFallbackError(error: unknown): boolean {
  if (error instanceof SesdbRpcError) {
    return error.status === 404 || error.code === "not_found" || error.code === "unsupported_capability";
  }
  return false;
}

/**
 * Losslessly import an external ASP / USF / USF-JSONL / ATIF 1.8 / HF STS trace into SESDB.
 *
 * Strategy:
 * 1. Convert via `@agent-session-protocol/usl-convert` into canonical ASP events.
 * 2. On daemon transport, post to `POST /v1/import/events`.
 * 3. On older daemons (`404`/`unsupported_capability`) or `MemoryEngine`/`NdjsonEngine`,
 *    append paired `KIND_EVIDENCE (0xF0)` + `KIND_CANONICAL_EVENT (0xF1)` records via
 *    `appendBatch` (NEVER `kind: 1`) so imported traces are always indexed and searchable.
 */
export async function importSessionTrace(options: ImportSessionTraceOptions) {
  const interop = await loadInterop();
  const inputPath = resolve(options.inputPath);
  if (!existsSync(inputPath)) throw new Error(`input trace not found: ${inputPath}`);

  if (options.sessionId && !/^[0-9a-f]{64}$/.test(options.sessionId)) {
    throw new Error(`--as-session must be 64 lowercase hex characters, got "${options.sessionId}"`);
  }

  const rawBytes = readFileSync(inputPath);
  const rawText = rawBytes.toString("utf8");
  const sourceDigest = sha256(rawBytes);

  const converted = interop.convertTrace(rawText, {
    from: options.from ?? "auto",
    to: "asp",
    profile: "local",
  });
  const bundle = asRecord(converted.output);
  const native = asRecord(bundle.native);
  const pivot = asRecord(bundle.pivot);
  const nativeSessionId = String(native.sessionId ?? "imported");
  const provider = options.provider ?? (typeof native.harness === "string" && native.harness ? native.harness : converted.from);
  const project = options.project ?? (typeof pivot.cwd === "string" && pivot.cwd ? pivot.cwd : undefined);
  const evidenceEvents = Array.isArray(bundle.evidence) ? (bundle.evidence as JsonRecord[]) : [];
  if (evidenceEvents.length === 0) throw new Error("converted ASP bundle contains no evidence events");

  const sesdbSessionId =
    options.sessionId ??
    (/^[0-9a-f]{64}$/.test(nativeSessionId) ? nativeSessionId : sha256(nativeSessionId));

  const canonicalEvents: JsonRecord[] = evidenceEvents.map((ev, index) => {
    const tsParsed = Date.parse(String(ev.timestamp ?? ""));
    const tsMs = Number.isFinite(tsParsed) ? tsParsed : index;
    return {
      ...ev,
      sessionId: sesdbSessionId,
      timestampMs: typeof ev.timestampMs === "number" ? ev.timestampMs : tsMs,
      provider,
      ...(project ? { project } : {}),
    };
  });

  if (options.dryRun) {
    return {
      ok: true as const,
      dryRun: true,
      transport: "dry-run" as const,
      format: converted.from,
      provider,
      ...(project ? { project } : {}),
      sourcePath: inputPath,
      sessionId: sesdbSessionId,
      sessionIds: [sesdbSessionId],
      nativeSessionId,
      totalParsed: canonicalEvents.length,
      importedEvents: 0,
      appendedEvents: 0,
      skippedDuplicates: 0,
      report: converted.report,
    };
  }

  let connected: ConnectedSesdb | undefined;
  const engine: EngineClient | undefined =
    options.engine ??
    (options.db && "engine" in options.db ? options.db.engine : undefined);
  const daemonTransport: TraceDaemonTransport | undefined =
    options.transport ??
    (engine instanceof DaemonEngine ? engine : undefined);

  const ensureEngine = async (): Promise<{ engine: EngineClient; daemon?: TraceDaemonTransport }> => {
    if (engine) return { engine, daemon: daemonTransport };
    if (daemonTransport) {
      return {
        engine: {
          request: <T>(method: string, params?: unknown) =>
            daemonTransport.local<T>("/rpc", { method: "POST", body: JSON.stringify({ method, params }) }),
          close: async () => {},
        },
        daemon: daemonTransport,
      };
    }
    connected = await connectSesdb();
    return {
      engine: connected.engine,
      daemon: connected.engine instanceof DaemonEngine ? connected.engine : undefined,
    };
  };

  try {
    const resolved = await ensureEngine();

    // Primary path: POST /v1/import/events on W2-Rust daemon.
    if (resolved.daemon) {
      try {
        const response = await resolved.daemon.local<Record<string, unknown>>("/v1/import/events", {
          method: "POST",
          body: JSON.stringify({
            sourcePath: inputPath,
            format: converted.from,
            provider,
            ...(project ? { project } : {}),
            sessionId: sesdbSessionId,
            nativeSessionId,
            rawEvidence: {
              sha256: sourceDigest,
              byteLength: rawBytes.byteLength,
              text: rawText,
            },
            events: canonicalEvents,
            dryRun: false,
          }),
        });
        const importedCount =
          typeof response.importedEvents === "number"
            ? response.importedEvents
            : typeof response.appendedEvents === "number"
              ? response.appendedEvents
              : canonicalEvents.length;
        return {
          ok: true as const,
          dryRun: false,
          transport: "import-events" as const,
          format: converted.from,
          provider,
          ...(project ? { project } : {}),
          sourcePath: inputPath,
          sessionId: sesdbSessionId,
          sessionIds: Array.isArray(response.sessionIds) ? (response.sessionIds as string[]) : [sesdbSessionId],
          nativeSessionId,
          totalParsed: canonicalEvents.length,
          importedEvents: importedCount,
          appendedEvents: importedCount,
          skippedDuplicates: typeof response.skippedDuplicates === "number" ? response.skippedDuplicates : 0,
          ...(response.asOfSeq !== undefined ? { asOfSeq: response.asOfSeq } : {}),
          ...(response.evidenceSeq !== undefined ? { evidenceSeq: response.evidenceSeq } : {}),
          report: converted.report,
        };
      } catch (error) {
        if (!isImportEventsFallbackError(error)) {
          throw error;
        }
      }
    }

    // Fallback path: paired KIND_EVIDENCE (0xF0) + KIND_CANONICAL_EVENT (0xF1) via /rpc appendBatch.
    const encoder = new TextEncoder();
    const firstTsMs = typeof canonicalEvents[0]!.timestampMs === "number" ? canonicalEvents[0]!.timestampMs : Date.now();
    const evidenceRecordBody = {
      version: 1,
      provider,
      sourcePath: inputPath,
      sourceGeneration: 1,
      byteStart: 0,
      byteEnd: rawBytes.byteLength,
      sha256: sourceDigest,
      raw: [...rawBytes],
    };
    const evAppend = await resolved.engine.request<{ seqs: number[]; nextSeq: number }>("appendBatch", {
      records: [
        {
          sessionId: sesdbSessionId,
          kind: KIND_EVIDENCE,
          tsMs: firstTsMs,
          body: [...encoder.encode(JSON.stringify(evidenceRecordBody))],
        },
      ],
    });
    const evidenceSeq = evAppend.seqs[0]!;

    const canonicalRecords = canonicalEvents.map((ev, index) => {
      const eventId = String(ev.eventId ?? `imported-${index}`);
      const tsMs = typeof ev.timestampMs === "number" ? ev.timestampMs : index;
      const body = {
        version: 1,
        provider,
        nativeSessionId,
        sourcePath: inputPath,
        sourceGeneration: 1,
        eventId,
        nativeIdentity: eventId,
        entityRevision: typeof ev.entityRevision === "number" ? ev.entityRevision : 1,
        event: ev,
        evidence: {
          sessionId: sesdbSessionId,
          eventId,
          sourcePath: inputPath,
          sourceDigest,
          byteStart: 0,
          byteEnd: rawBytes.byteLength,
          parserVersion: `sesdb-trace-import/${converted.from}@0.4.0`,
        },
        evidenceSeqs: [evidenceSeq],
      };
      return {
        sessionId: sesdbSessionId,
        kind: KIND_CANONICAL_EVENT,
        tsMs,
        body: [...encoder.encode(JSON.stringify(body))],
      };
    });

    const appendResult = await resolved.engine.request<{ seqs: number[]; nextSeq: number }>("appendBatch", {
      records: canonicalRecords,
    });

    return {
      ok: true as const,
      dryRun: false,
      transport: "rpc-0xf0-0xf1" as const,
      format: converted.from,
      provider,
      ...(project ? { project } : {}),
      sourcePath: inputPath,
      sessionId: sesdbSessionId,
      sessionIds: [sesdbSessionId],
      nativeSessionId,
      evidenceSeq,
      totalParsed: canonicalRecords.length,
      importedEvents: canonicalRecords.length,
      appendedEvents: canonicalRecords.length,
      skippedDuplicates: 0,
      seqs: appendResult.seqs,
      nextSeq: appendResult.nextSeq,
      asOfSeq: appendResult.nextSeq,
      report: converted.report,
    };
  } finally {
    if (connected) await connected.engine.close();
  }
}

/** Verify SHA-256 / RFC 8785 JCS integrity and structural invariants of any 4-format trace file. */
export async function verifyTraceFile(inputPath: string, from: TraceFormat | "auto" = "auto"): Promise<TraceVerificationResult> {
  const interop = await loadInterop();
  const resolved = resolve(inputPath);
  if (!existsSync(resolved)) throw new Error(`trace file not found: ${resolved}`);
  const text = readFileSync(resolved, "utf8");
  return interop.verifyTraceIntegrity(text, from);
}

export interface ViewTraceOptions extends TraceRuntimeContext {
  readonly inputPaths?: readonly string[];
  readonly sessionIds?: readonly string[];
  readonly exportStaticPath: string;
  readonly directoryMode?: boolean;
  readonly title?: string;
  readonly memories?: readonly StaticViewerMemoryItem[];
}

/** Export a zero-backend standalone HTML viewer preloaded with local files and/or online SESDB sessions. */
export async function viewTrace(options: ViewTraceOptions) {
  const sessions: string[] = [];

  for (const path of options.inputPaths ?? []) {
    const resolved = resolve(path);
    if (!existsSync(resolved)) throw new Error(`trace file not found: ${resolved}`);
    sessions.push(readFileSync(resolved, "utf8"));
  }

  for (const sessionId of options.sessionIds ?? []) {
    const exported = await exportSessionTrace({
      sessionId,
      format: "usf",
      profile: "local",
      db: options.db,
      engine: options.engine,
    });
    sessions.push(exported.text);
  }

  return exportStaticViewer({
    sessions,
    title: options.title ?? "SesDB Offline Trace Viewer",
    outPath: options.exportStaticPath,
    mode: options.directoryMode ? "directory" : "single-file",
    memories: options.memories,
  });
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== flag) continue;
    if (found !== undefined) throw new Error(`duplicate option: ${flag}`);
    const val = args[i + 1];
    if (val === undefined || val.startsWith("--")) throw new Error(`${flag} requires a value`);
    found = val;
    i++;
  }
  return found;
}

function positionalsOf(args: readonly string[], valuedFlags: ReadonlySet<string>, booleanFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (valuedFlags.has(a)) { i++; continue; }
    if (booleanFlags.has(a)) continue;
    if (a.startsWith("--")) throw new Error(`unknown option: ${a}`);
    out.push(a);
  }
  return out;
}

/**
 * Helper dispatcher for `sesdb trace <export | convert | import | verify | view>`.
 * Note: CLI execution routes through `cli.ts` + `cli-registry.ts` (no private direct-entry error envelope).
 */
export async function runTraceCli(args: readonly string[], context: TraceRuntimeContext = {}): Promise<unknown> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    return {
      usage: [
        "sesdb trace export <session-id> [--format asp|usf|usf-jsonl|atif|sts] [--profile local|published] [--out <file>]",
        "sesdb trace convert <input> --to <asp|usf|usf-jsonl|atif|sts> [--from auto|...] [--profile local|published] [--out <file>] [--single-json]",
        "sesdb trace verify <input> [--from auto|asp|usf|usf-jsonl|atif|sts]",
        "sesdb trace view [files...] [--session <id>]... --out <out.html|dir> [--dir] [--title <title>]",
      ],
    };
  }

  if (subcommand === "export") {
    const pos = positionalsOf(rest, new Set(["--format", "--to", "--profile", "--out"]), new Set());
    const sessionId = pos[0];
    if (!sessionId) throw new Error("trace export requires <session-id>");
    assertMaxPositionals("export", pos, 1);
    const fmtArg = flagValue(rest, "--format");
    const toArg = flagValue(rest, "--to");
    if (fmtArg !== undefined && toArg !== undefined) throw new Error("cannot specify both --format and --to");
    const formatFlag = fmtArg !== undefined ? "--format" : "--to";
    const format = parseTraceFormat(fmtArg ?? toArg ?? "usf", formatFlag);
    const profile = parseTraceProfile(flagValue(rest, "--profile") ?? "local");
    const outPath = flagValue(rest, "--out");
    const result = await exportSessionTrace({ ...context, sessionId, format, profile, outPath });
    return outPath ? compactOutResult(result) : result;
  }

  if (subcommand === "convert") {
    const pos = positionalsOf(rest, new Set(["--from", "--to", "--profile", "--out", "--session"]), new Set(["--single-json"]));
    const inputPath = pos[0];
    const to = flagValue(rest, "--to");
    if (!inputPath || !to) throw new Error("trace convert requires <input> and --to <format>");
    assertMaxPositionals("convert", pos, flagValue(rest, "--out") ? 1 : 2);
    const outPath = flagValue(rest, "--out") ?? pos[1];
    const result = await convertTraceFile({
      inputPath,
      from: flagValue(rest, "--from") ?? "auto",
      to: parseTraceFormat(to, "--to"),
      profile: parseTraceProfile(flagValue(rest, "--profile") ?? "local"),
      outPath,
      singleJson: rest.includes("--single-json"),
      sessionId: flagValue(rest, "--session"),
    });
    return outPath ? compactOutResult({ ...result, format: result.to }) : result;
  }

  if (subcommand === "import") {
    const pos = positionalsOf(rest, new Set(["--from", "--session-id", "--as-session", "--provider"]), new Set(["--dry-run"]));
    const inputPath = pos[0];
    if (!inputPath) throw new Error("trace import requires <input>");
    assertMaxPositionals("import", pos, 1);
    const from = flagValue(rest, "--from") ?? "auto";
    const asSession = flagValue(rest, "--as-session");
    const legacySession = flagValue(rest, "--session-id");
    if (asSession && legacySession) throw new Error("cannot specify both --as-session and --session-id");
    return importSessionTrace({
      ...context,
      inputPath,
      from: from === "auto" ? "auto" : parseTraceFormat(from, "--from"),
      sessionId: asSession ?? legacySession,
      provider: flagValue(rest, "--provider"),
      dryRun: rest.includes("--dry-run"),
    });
  }

  if (subcommand === "verify") {
    const pos = positionalsOf(rest, new Set(["--from"]), new Set());
    const inputPath = pos[0];
    if (!inputPath) throw new Error("trace verify requires <input>");
    assertMaxPositionals("verify", pos, 1);
    const from = flagValue(rest, "--from") ?? "auto";
    return verifyTraceFile(inputPath, from === "auto" ? "auto" : parseTraceFormat(from, "--from"));
  }

  if (subcommand === "view") {
    const sessionIds: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--session") {
        const next = rest[i + 1];
        if (!next || next.startsWith("--")) throw new Error("--session requires a value");
        sessionIds.push(next);
        i++;
      }
    }
    const pos = positionalsOf(rest, new Set(["--export-static", "--out", "--title", "--session"]), new Set(["--dir"]));
    const outArg = flagValue(rest, "--out");
    const exportStaticArg = flagValue(rest, "--export-static");
    if (outArg !== undefined && exportStaticArg !== undefined) throw new Error("cannot specify both --out and --export-static");
    const exportStaticPath = outArg ?? exportStaticArg;
    if (!exportStaticPath) throw new Error("trace view requires --out <path>");
    return viewTrace({
      ...context,
      inputPaths: pos,
      sessionIds,
      exportStaticPath,
      directoryMode: rest.includes("--dir"),
      title: flagValue(rest, "--title"),
    });
  }

  throw new Error(`unknown trace subcommand: ${subcommand}`);
}
