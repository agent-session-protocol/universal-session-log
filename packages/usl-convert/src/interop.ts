/**
 * Unified 4-format bidirectional interop router for:
 *   ASP (`asp-bundle/v2`) <-> USF v1 (`.usf.json` / `.usf.jsonl`) <-> Harbor ATIF-v1.8 <-> Hugging Face STS
 *
 * Strictly zero `node:*` imports — fully isomorphic across Node.js and browsers.
 */

import type { SessionBundle } from "./bundle.js";
import { atifToUsf, parseAtifJson, serializeAtifJson, usfToAtif, verifyAtifTrajectory, type AtifTrajectory } from "./atif.js";
import { parseSts, serializeStsJsonl, serializeStsSingleJson, stsToUsf, usfToSts, verifyStsDocument, type StsDocument } from "./hf-sts.js";
import { compareUtf16CodeUnits, sha256Hex } from "./jcs.js";
import {
  aspBundleToUsf,
  canonicalBundleJson,
  parseUsfJson,
  parseUsfJsonl,
  publishUsfEnvelope,
  serializeUsfJson,
  serializeUsfJsonl,
  usfToAspBundle,
  verifyUsfEnvelope,
  type ConversionReport,
  type UsfEnvelope,
  type UsfProfile,
} from "./usf.js";

export const INTEROP_FORMATS = ["asp", "usf", "usf-jsonl", "atif", "sts"] as const;
export type InteropFormat = (typeof INTEROP_FORMATS)[number];

export function isInteropFormat(value: string): value is InteropFormat {
  return (INTEROP_FORMATS as readonly string[]).includes(value);
}

export interface ConvertTraceOptions {
  readonly from?: InteropFormat | "auto";
  readonly to: InteropFormat;
  readonly profile?: UsfProfile;
  readonly pretty?: boolean;
  /** When `to === "sts"`, emit the single-line JSON dataset variant instead of streaming JSONL. */
  readonly singleJson?: boolean;
}

export interface ConvertTraceResult {
  readonly from: InteropFormat;
  readonly to: InteropFormat;
  readonly output: SessionBundle | UsfEnvelope | AtifTrajectory | StsDocument;
  readonly text: string;
  readonly usf: UsfEnvelope;
  readonly report: ConversionReport;
}

export interface TraceIntegrityResult {
  readonly ok: boolean;
  readonly format: InteropFormat;
  readonly summary: Record<string, unknown>;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

type JsonRecord = Record<string, unknown>;
function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function mergeReports(from: string, to: string, reports: readonly ConversionReport[]): ConversionReport {
  const dropped = new Set<string>();
  const stripped = new Set<string>();
  const warnings: string[] = [];
  for (const r of reports) {
    for (const d of r.droppedFields) dropped.add(d);
    for (const s of r.strippedOpaquePayloads) stripped.add(s);
    for (const w of r.warnings) if (!warnings.includes(w)) warnings.push(w);
  }
  const droppedFields = [...dropped].sort(compareUtf16CodeUnits);
  const strippedOpaquePayloads = [...stripped].sort(compareUtf16CodeUnits);
  const lossless = reports.every(r => r.lossless) && droppedFields.length === 0 && strippedOpaquePayloads.length === 0;
  return { from, to, lossless, droppedFields, strippedOpaquePayloads, warnings };
}

/** Detect a streaming JSONL format from its first (header) record. */
function detectJsonlHead(head: JsonRecord): InteropFormat | undefined {
  if (head.type === "header" && head.usf === 1) return "usf-jsonl";
  if (head.type === "session" && (head.session_id || head.harness)) return "sts";
  return undefined;
}

/** Auto-detect one of the 4 standard trace formats from text or a parsed JS object. */
export function detectTraceFormat(input: string | unknown): InteropFormat {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) throw new Error("cannot detect format of empty trace input");
    let parsed: unknown;
    let parsedOk = false;
    try {
      parsed = JSON.parse(trimmed) as unknown;
      parsedOk = true;
    } catch {
      parsedOk = false;
    }
    if (parsedOk) {
      try {
        return detectTraceFormat(parsed);
      } catch (error) {
        // A single-line JSONL document (header-only USF JSONL / STS session line).
        const head = detectJsonlHead(asRecord(parsed));
        if (head) return head;
        throw error;
      }
    }
    const firstLine = trimmed.split(/\r?\n/).find(l => l.trim().length > 0)!;
    let head: JsonRecord;
    try {
      head = asRecord(JSON.parse(firstLine));
    } catch (error) {
      throw new Error(`trace input is neither JSON nor JSONL (line 1: ${error instanceof Error ? error.message : String(error)})`);
    }
    const fmt = detectJsonlHead(head);
    if (fmt) return fmt;
    throw new Error(`unrecognized JSONL trace header: type=${String(head.type)}`);
  }

  const rec = asRecord(input);
  if (rec.format === "asp-bundle") return "asp";
  const session = asRecord(rec.session);
  if (session.usf === 1 && Array.isArray(session.turns)) return "usf";
  if (typeof rec.schema_version === "string" && rec.schema_version.startsWith("ATIF") && Array.isArray(rec.steps)) {
    return "atif";
  }
  if ((rec.type === "session" || (rec.session_id && rec.harness)) && Array.isArray(rec.messages)) {
    return "sts";
  }
  if (rec.session && asRecord(rec.session).type === "session" && Array.isArray(rec.messages)) {
    return "sts";
  }
  if (rec.type === "session" && (rec.session_id || rec.harness)) {
    return "sts";
  }
  throw new Error("unable to auto-detect trace format (expected asp-bundle, usf, usf-jsonl, atif, or sts)");
}

/** Parse any of the 4 standard formats into the canonical USF v1 pivot envelope. */
export function parseToUsf(
  input: string | unknown,
  options: { readonly from?: InteropFormat | "auto"; readonly profile?: UsfProfile } = {},
): { readonly format: InteropFormat; readonly envelope: UsfEnvelope; readonly report: ConversionReport } {
  const format: InteropFormat = !options.from || options.from === "auto" ? detectTraceFormat(input) : options.from;
  const profile: UsfProfile = options.profile ?? "local";

  if (format === "asp") {
    const bundle = (typeof input === "string" ? JSON.parse(input) : input) as SessionBundle;
    const res = aspBundleToUsf(bundle, { profile });
    return { format, envelope: res.envelope, report: res.report };
  }

  if (format === "usf") {
    const raw = typeof input === "string" ? parseUsfJson(input) : (input as UsfEnvelope);
    if (profile === "published") {
      const pub = publishUsfEnvelope(raw);
      return { format, envelope: pub.envelope, report: pub.report };
    }
    return {
      format,
      envelope: raw,
      report: { from: "usf", to: "usf(local)", lossless: true, droppedFields: [], strippedOpaquePayloads: [], warnings: [] },
    };
  }

  if (format === "usf-jsonl") {
    const raw = typeof input === "string" ? parseUsfJsonl(input) : (input as UsfEnvelope);
    if (profile === "published") {
      const pub = publishUsfEnvelope(raw);
      return { format, envelope: pub.envelope, report: { ...pub.report, from: "usf-jsonl" } };
    }
    return {
      format,
      envelope: raw,
      report: { from: "usf-jsonl", to: "usf(local)", lossless: true, droppedFields: [], strippedOpaquePayloads: [], warnings: [] },
    };
  }

  if (format === "atif") {
    const traj = typeof input === "string" ? parseAtifJson(input) : (input as AtifTrajectory);
    const res = atifToUsf(traj, { profile });
    return { format, envelope: res.envelope, report: res.report };
  }

  if (format === "sts") {
    // Always normalize (harness strings, nested subtrace shapes, missing content) via parseSts.
    const doc: StsDocument = parseSts(typeof input === "string" ? input : JSON.stringify(input));
    const res = stsToUsf(doc, { profile });
    return { format, envelope: res.envelope, report: res.report };
  }

  throw new Error(`unsupported interop format: ${String(format)}`);
}

/** Universal 4-format bidirectional trace converter. */
export function convertTrace(input: string | unknown, options: ConvertTraceOptions): ConvertTraceResult {
  const profile: UsfProfile = options.profile ?? "local";
  const pretty = options.pretty ?? true;
  const parsed = parseToUsf(input, { from: options.from ?? "auto", profile });

  if (options.to === "usf") {
    const alreadyPublished =
      parsed.envelope.session.turns[0]?.id.startsWith("pt1_") === true ||
      (parsed.envelope.session.turns.length === 0 && parsed.envelope.origin === undefined && parsed.envelope.x_asp_opaque === undefined);
    const usf = profile === "published" && !alreadyPublished
      ? publishUsfEnvelope(parsed.envelope)
      : { envelope: parsed.envelope, report: parsed.report };
    const report = usf.report === parsed.report
      ? { ...parsed.report, from: parsed.format, to: `usf(${profile})` }
      : mergeReports(parsed.format, `usf(${profile})`, [parsed.report, usf.report]);
    return {
      from: parsed.format,
      to: "usf",
      output: usf.envelope,
      text: serializeUsfJson(usf.envelope, pretty),
      usf: usf.envelope,
      report,
    };
  }

  if (options.to === "usf-jsonl") {
    return {
      from: parsed.format,
      to: "usf-jsonl",
      output: parsed.envelope,
      text: serializeUsfJsonl(parsed.envelope),
      usf: parsed.envelope,
      report: { ...parsed.report, from: parsed.format, to: "usf-jsonl" },
    };
  }

  if (options.to === "asp") {
    const asp = usfToAspBundle(parsed.envelope);
    const report = mergeReports(parsed.format, "asp", [parsed.report, asp.report]);
    return {
      from: parsed.format,
      to: "asp",
      output: asp.bundle,
      text: `${canonicalBundleJson(asp.bundle)}\n`,
      usf: parsed.envelope,
      report,
    };
  }

  if (options.to === "atif") {
    const atif = usfToAtif(parsed.envelope);
    const report = mergeReports(parsed.format, "atif", [parsed.report, atif.report]);
    return {
      from: parsed.format,
      to: "atif",
      output: atif.trajectory,
      text: serializeAtifJson(atif.trajectory, pretty),
      usf: parsed.envelope,
      report,
    };
  }

  if (options.to === "sts") {
    const sts = usfToSts(parsed.envelope);
    const report = mergeReports(parsed.format, "sts", [parsed.report, sts.report]);
    return {
      from: parsed.format,
      to: "sts",
      output: sts.document,
      text: options.singleJson ? serializeStsSingleJson(sts.document, pretty) : serializeStsJsonl(sts.document),
      usf: parsed.envelope,
      report,
    };
  }

  throw new Error(`unsupported target interop format: ${String(options.to)}`);
}

/** Verify integrity and format invariants for any of the 4 standard formats (browser & Node safe). */
export function verifyTraceIntegrity(input: string | unknown, explicitFormat: InteropFormat | "auto" = "auto"): TraceIntegrityResult {
  const format = explicitFormat === "auto" ? detectTraceFormat(input) : explicitFormat;

  if (format === "asp") {
    const bundle = (typeof input === "string" ? JSON.parse(input) : input) as SessionBundle;
    const errors: string[] = [];
    const warnings: string[] = [];
    if (bundle.format !== "asp-bundle") errors.push(`unexpected format: ${String(bundle.format)}`);
    if (bundle.version === 2) {
      const { integrity, ...unsigned } = bundle;
      const computed = sha256Hex(canonicalBundleJson(unsigned));
      if (!integrity || integrity.digest !== computed) {
        errors.push(`asp-bundle/v2 integrity digest mismatch: expected ${integrity?.digest ?? "missing"}, computed ${computed}`);
      }
    } else if (bundle.version === 1) {
      warnings.push("asp-bundle/v1 has no integrity digest");
    } else {
      errors.push(`unsupported asp-bundle version: ${String(bundle.version)}`);
    }
    if (bundle.pivot?.revision !== bundle.evidence?.length) {
      errors.push(`pivot revision (${bundle.pivot?.revision}) does not match evidence length (${bundle.evidence?.length})`);
    }
    return {
      ok: errors.length === 0,
      format,
      summary: {
        version: bundle.version,
        harness: bundle.native?.harness,
        sessionId: bundle.native?.sessionId,
        events: bundle.evidence?.length ?? 0,
        digest: bundle.integrity?.digest,
      },
      errors,
      warnings,
    };
  }

  if (format === "usf" || format === "usf-jsonl") {
    try {
      const env =
        format === "usf-jsonl"
          ? typeof input === "string"
            ? parseUsfJsonl(input)
            : (input as UsfEnvelope)
          : typeof input === "string"
            ? parseUsfJson(input)
            : (input as UsfEnvelope);
      const res = verifyUsfEnvelope(env);
      return {
        ok: res.ok,
        format,
        summary: {
          profile: res.profile,
          sessionId: env.session.id,
          harness: env.session.harness.name,
          turnCount: res.turnCount,
          hasOpaqueEnvelope: env.x_asp_opaque !== undefined,
        },
        errors: res.errors,
        warnings: res.warnings,
      };
    } catch (error) {
      return {
        ok: false,
        format,
        summary: {},
        errors: [error instanceof Error ? error.message : String(error)],
        warnings: [],
      };
    }
  }

  if (format === "atif") {
    const traj = typeof input === "string" ? parseAtifJson(input) : (input as AtifTrajectory);
    const res = verifyAtifTrajectory(traj);
    return {
      ok: res.ok,
      format,
      summary: {
        schemaVersion: res.schemaVersion,
        sessionId: traj.session_id,
        agent: traj.agent?.name,
        stepCount: res.stepCount,
        subagentCount: res.subagentCount,
      },
      errors: res.errors,
      warnings: res.warnings,
    };
  }

  if (format === "sts") {
    const doc = parseSts(typeof input === "string" ? input : JSON.stringify(input));
    const res = verifyStsDocument(doc);
    return {
      ok: res.ok,
      format,
      summary: {
        sessionId: doc.session.session_id,
        harness: doc.session.harness.name,
        messageCount: res.messageCount,
        subtraceCount: res.subtraceCount,
      },
      errors: res.errors,
      warnings: res.warnings,
    };
  }

  return { ok: false, format, summary: {}, errors: [`unsupported format: ${String(format)}`], warnings: [] };
}

export function aspToAtif(bundle: SessionBundle) {
  const { envelope, report: r1 } = aspBundleToUsf(bundle, { profile: "local" });
  const { trajectory, report: r2 } = usfToAtif(envelope);
  return { trajectory, report: mergeReports("asp", "atif", [r1, r2]) };
}

export function atifToAsp(trajectory: AtifTrajectory) {
  const { envelope, report: r1 } = atifToUsf(trajectory, { profile: "local" });
  const { bundle, report: r2 } = usfToAspBundle(envelope);
  return { bundle, report: mergeReports("atif", "asp", [r1, r2]) };
}

export function aspToSts(bundle: SessionBundle) {
  const { envelope, report: r1 } = aspBundleToUsf(bundle, { profile: "local" });
  const { document, report: r2 } = usfToSts(envelope);
  return { document, report: mergeReports("asp", "sts", [r1, r2]) };
}

export function stsToAsp(doc: StsDocument) {
  const { envelope, report: r1 } = stsToUsf(doc, { profile: "local" });
  const { bundle, report: r2 } = usfToAspBundle(envelope);
  return { bundle, report: mergeReports("sts", "asp", [r1, r2]) };
}
