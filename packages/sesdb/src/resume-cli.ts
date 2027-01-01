/**
 * `sesdb resume` dual-mode (online daemon + offline standalone) CLI module.
 *
 * Online primary path (frozen daemon contract):
 *   - GET  /v1/harnesses/targets
 *   - POST /v1/harnesses/writeback
 *
 * Offline standalone path:
 *   - Triggered by `--from-file <trace_or_bundle>` (zero daemon needed) or when
 *     an older daemon returns `404` / `unsupported_capability`.
 *   - Uses `@agent-session-protocol/usl-convert` to convert any ASP Bundle v2,
 *     USF v1 JSON/JSONL, ATIF 1.8, HF STS, or any of the 18 built-in native
 *     harness formats and materialize directly to disk (including `node:sqlite`).
 *
 * Security invariants:
 *   - Rejects path traversal (`..`) and NUL bytes before any network or disk I/O.
 *   - Never overwrites existing files or SQLite session rows unless `--overwrite`
 *     is explicitly passed (auto-forks `nativeSessionId` for directories/SQLite,
 *     fails closed for explicit fixed `--out <existing-file>`).
 *   - Returns structured JSON results with standard `cli-registry.ts` exit codes `0..6`.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXIT_CODE, type ExitCode, type NextAction } from "./cli-registry.js";
import { SesdbRpcError, type EngineClient } from "./engine.js";
import { exportSessionTrace } from "./trace-cli.js";

export interface ResumeDaemonTransport {
  local<T>(path: string, init?: RequestInit): Promise<T>;
}

export interface ResumeConnectedLike {
  readonly engine?: EngineClient & Partial<ResumeDaemonTransport>;
  local?<T>(path: string, init?: RequestInit): Promise<T>;
}

export type ResumeTransportOrDaemon = ResumeDaemonTransport | ResumeConnectedLike | undefined;

export interface ResumeTargetInfo {
  readonly provider: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly storageKind: string;
  readonly supportsSqliteMode: boolean;
  readonly supportsZstdMode: boolean;
  readonly supportsInactiveBranches: boolean;
  readonly supportsOpaqueContinuation: boolean;
  readonly opaqueFields: readonly string[];
  readonly defaultInstallRoot: string;
  readonly defaultArtifactPattern: string;
  readonly resumeCommandTemplate: string;
  readonly resumeArgvTemplate: readonly string[];
  readonly notes?: string;
}

export interface ListResumeTargetsResult {
  readonly ok: true;
  readonly exitCode: ExitCode;
  readonly transport: "daemon" | "offline-fallback" | "offline";
  readonly totalTargets: number;
  readonly targets: readonly ResumeTargetInfo[];
}

export interface ResumeWritebackRequest {
  readonly sessionId: string;
  readonly targetProvider: string;
  readonly outPath?: string;
  readonly targetRoot?: string;
  readonly installInPlace?: boolean;
  readonly forkSessionId?: string;
  readonly includeInactive?: boolean;
  readonly overwrite?: boolean;
  readonly dryRun?: boolean;
}

export interface ResumeSuccessResult {
  readonly ok: true;
  readonly exitCode: ExitCode;
  readonly mode: "targets" | "writeback";
  readonly transport: "daemon" | "offline" | "offline-fallback";
  readonly targetProvider?: string;
  readonly sessionId?: string;
  readonly nativeSessionId?: string;
  readonly primaryPath?: string;
  readonly writtenPaths?: readonly string[];
  readonly resumeCommand?: string;
  readonly resumeArgv?: readonly string[];
  readonly printCmd?: boolean;
  readonly printedCommand?: string;
  readonly dryRun?: boolean;
  readonly overwritten?: boolean;
  readonly autoForkedSessionId?: string;
  readonly loss?: readonly string[];
  readonly warnings?: readonly string[];
  readonly stats?: Record<string, unknown>;
  readonly targets?: readonly ResumeTargetInfo[];
  readonly totalTargets?: number;
}

export interface ResumeErrorResult {
  readonly ok: false;
  readonly exitCode: ExitCode;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
    readonly details: Record<string, unknown>;
    readonly nextActions: NextAction[];
  };
}

export type ResumeCommandResult = ResumeSuccessResult | ResumeErrorResult;

export interface ResumeCommandOptions {
  /** Override home directory when `--install` is used in offline mode. */
  readonly homeDir?: string;
  /** Optional custom session loader for daemon fallback when `/v1/harnesses/writeback` is 404. */
  readonly loadSessionBundle?: (sessionId: string) => Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Dynamic loader for @agent-session-protocol/usl-convert (compiled + tsx safe)
// ---------------------------------------------------------------------------

interface UslConvertHarnessApi {
  readonly HARNESS_RESUME_TARGETS: readonly ResumeTargetInfo[];
  resolveBuiltinHarness(name: string): string | undefined;
  buildHarnessResumeCommand(
    provider: string,
    params: { nativeSessionId: string; targetPath?: string; cwd?: string },
  ): { provider: string; nativeSessionId: string; command: string; argv: readonly string[]; cwd?: string; targetPath?: string };
  writebackBundleToHarness(
    bundle: unknown,
    targetProvider: string,
    options?: Record<string, unknown>,
  ): {
    ok: true;
    provider: string;
    nativeSessionId: string;
    dryRun: boolean;
    primaryPath: string;
    writtenPaths: readonly string[];
    resume: { command: string; argv: readonly string[] };
    overwritten: boolean;
    autoForkedSessionId?: string;
    loss: readonly string[];
    warnings: readonly string[];
    stats: Record<string, unknown>;
  };
  parseHarnessPathToBundle(
    inputPath: string,
    options?: { provider?: string; sessionId?: string },
  ): unknown;
  detectTraceFormat(input: string | unknown): string;
  convertTrace(
    input: string | unknown,
    options: { from?: string; to: string; profile?: string },
  ): { from: string; to: string; output: unknown; text: string };
  validateBundle(value: unknown): void;
  readonly HarnessPathSecurityError?: new (...args: never[]) => Error & { code: string; path: string };
  readonly HarnessCollisionError?: new (...args: never[]) => Error & { code: string; targetPath: string };
}

let cachedConvertApi: Promise<UslConvertHarnessApi> | undefined;

async function loadConvertApi(): Promise<UslConvertHarnessApi> {
  if (!cachedConvertApi) {
    cachedConvertApi = (async () => {
      const here = dirname(fileURLToPath(import.meta.url));
      const runningCompiled = import.meta.url.endsWith(".js");
      const pkgName = "@agent-session-protocol/usl-convert";
      if (runningCompiled) {
        try {
          return (await import(pkgName)) as unknown as UslConvertHarnessApi;
        } catch {
          // Monorepo fallback: compiled sibling dist only (never src/*.ts).
        }
        const distCandidate = resolve(here, "../../usl-convert/dist/index.js");
        if (existsSync(distCandidate)) {
          return (await import(pathToFileURL(distCandidate).href)) as unknown as UslConvertHarnessApi;
        }
        return (await import(pkgName)) as unknown as UslConvertHarnessApi;
      }

      const candidates = [
        resolve(here, "../../usl-convert/src/index.ts"),
        resolve(here, "../../usl-convert/dist/index.js"),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return (await import(pathToFileURL(candidate).href)) as unknown as UslConvertHarnessApi;
        }
      }
      return (await import(pkgName)) as unknown as UslConvertHarnessApi;
    })();
  }
  return cachedConvertApi;
}

// ---------------------------------------------------------------------------
// Helpers: transport extraction, fallback checks, path security, error mapping
// ---------------------------------------------------------------------------

function extractTransport(input: ResumeTransportOrDaemon): ResumeDaemonTransport | undefined {
  if (!input) return undefined;
  if (typeof input.local === "function") {
    return input as ResumeDaemonTransport;
  }
  if ("engine" in input && input.engine && typeof input.engine.local === "function") {
    return input.engine as ResumeDaemonTransport;
  }
  return undefined;
}

function isRouteFallbackError(error: unknown): boolean {
  if (error instanceof SesdbRpcError) {
    return (
      error.status === 404 ||
      error.code === "not_found" ||
      error.code === "unsupported_capability"
    );
  }
  if (error && typeof error === "object") {
    const rec = error as { status?: unknown; code?: unknown; message?: unknown };
    if (rec.status === 404 || rec.code === "not_found" || rec.code === "unsupported_capability") {
      return true;
    }
    if (typeof rec.message === "string" && /\bHTTP 404\b/i.test(rec.message)) {
      return true;
    }
  }
  return false;
}

function isUnsafePath(raw: string): boolean {
  if (!raw || raw.includes("\0")) return true;
  return raw.split(/[\\/]/).includes("..");
}

function errorResult(
  code: string,
  message: string,
  exitCode: ExitCode,
  details: Record<string, unknown> = {},
  nextActions: NextAction[] = [],
  retryable = false,
): ResumeErrorResult {
  return {
    ok: false,
    exitCode,
    error: {
      code,
      message,
      retryable,
      details,
      nextActions,
    },
  };
}

function classifyError(error: unknown): ResumeErrorResult {
  if (error && typeof error === "object") {
    const rec = error as { code?: unknown; status?: unknown; message?: unknown; path?: unknown; targetPath?: unknown; retryable?: unknown };
    const message = error instanceof Error ? error.message : String(error);
    if (rec.code === "path_traversal_denied") {
      return errorResult("path_traversal_denied", message, EXIT_CODE.PERMISSION, {
        ...(rec.path ? { path: rec.path } : {}),
      });
    }
    if (rec.code === "target_exists" || rec.code === "already_exists") {
      return errorResult(
        "target_exists",
        message,
        EXIT_CODE.PERMISSION,
        { ...(rec.targetPath ? { targetPath: rec.targetPath } : {}) },
        [{ command: "sesdb resume ... --overwrite", reason: "Pass --overwrite to replace the existing file or SQLite session." }],
      );
    }
    if (rec.code === "ENOENT" || rec.code === "not_found" || rec.status === 404) {
      return errorResult("not_found", message, EXIT_CODE.NOT_FOUND);
    }
    if (rec.code === "EACCES" || rec.code === "EPERM" || rec.code === "permission_denied" || rec.status === 403 || rec.status === 401) {
      return errorResult("permission_denied", message, EXIT_CODE.PERMISSION);
    }
    if (rec.code === "unsupported_capability" || rec.status === 501) {
      return errorResult("unsupported_capability", message, EXIT_CODE.UNSUPPORTED);
    }
    if (rec.code === "engine_unavailable" || rec.code === "ECONNREFUSED") {
      return errorResult("engine_unavailable", message, EXIT_CODE.UNAVAILABLE, {}, [], true);
    }
    return errorResult(
      typeof rec.code === "string" ? rec.code : "runtime_error",
      message,
      EXIT_CODE.RUNTIME,
      {},
      [],
      Boolean(rec.retryable),
    );
  }
  return errorResult("runtime_error", String(error), EXIT_CODE.RUNTIME);
}

const BINARY_EXTS = new Set([".sqlite", ".sqlite3", ".db", ".zst", ".zstd"]);

function isBinaryMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 4 && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd) {
    return true;
  }
  if (bytes.byteLength >= 15 && Buffer.from(bytes.subarray(0, 15)).toString("ascii") === "SQLite format 3") {
    return true;
  }
  return false;
}

/**
 * Load any supported offline file or directory (ASP Bundle v2, USF v1 JSON/JSONL,
 * ATIF 1.8, HF STS, or any of the 18 built-in native harness formats) into a
 * validated ASP `SessionBundle`.
 */
function loadBundleFromPath(
  api: UslConvertHarnessApi,
  inputPath: string,
  options: { readonly fromProvider?: string; readonly sourceSessionId?: string } = {},
): unknown {
  const resolved = resolve(inputPath);
  if (!existsSync(resolved)) {
    const err = new Error(`input file not found: ${resolved}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }

  const st = statSync(resolved);
  if (st.isDirectory()) {
    return api.parseHarnessPathToBundle(resolved, {
      ...(options.fromProvider ? { provider: options.fromProvider } : {}),
      ...(options.sourceSessionId ? { sessionId: options.sourceSessionId } : {}),
    });
  }

  const ext = extname(resolved).toLowerCase();
  const rawBytes = readFileSync(resolved);

  if (!options.fromProvider && !BINARY_EXTS.has(ext) && !isBinaryMagic(rawBytes)) {
    const rawText = rawBytes.toString("utf8");
    try {
      const format = api.detectTraceFormat(rawText);
      const converted = api.convertTrace(rawText, { from: format, to: "asp", profile: "local" });
      api.validateBundle(converted.output);
      return converted.output;
    } catch {
      // Not a 4-format exchange trace — fall through to native 18-harness parser.
    }
  }

  return api.parseHarnessPathToBundle(resolved, {
    ...(options.fromProvider ? { provider: options.fromProvider } : {}),
    ...(options.sourceSessionId ? { sessionId: options.sourceSessionId } : {}),
  });
}

// ---------------------------------------------------------------------------
// Public API 1: listResumeTargets
// ---------------------------------------------------------------------------

/**
 * List all 18 built-in resume targets.
 *
 * Uses `GET /v1/harnesses/targets` on the online daemon when available;
 * transparently falls back to offline `HARNESS_RESUME_TARGETS` from
 * `@agent-session-protocol/usl-convert` when offline or when an older daemon
 * returns `404` / `unsupported_capability`.
 */
export async function listResumeTargets(
  transportOrDaemon?: ResumeTransportOrDaemon,
): Promise<ListResumeTargetsResult> {
  const transport = extractTransport(transportOrDaemon);
  if (transport) {
    try {
      const raw = await transport.local<unknown>("/v1/harnesses/targets");
      const rawObj = raw !== null && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as { targets?: readonly ResumeTargetInfo[]; items?: readonly ResumeTargetInfo[] })
        : undefined;
      const targets: readonly ResumeTargetInfo[] = Array.isArray(raw)
        ? (raw as readonly ResumeTargetInfo[])
        : Array.isArray(rawObj?.targets)
          ? rawObj.targets
          : Array.isArray(rawObj?.items)
            ? rawObj.items
            : [];
      return {
        ok: true,
        exitCode: EXIT_CODE.OK,
        transport: "daemon",
        totalTargets: targets.length,
        targets,
      };
    } catch (error) {
      if (!isRouteFallbackError(error)) {
        throw error;
      }
      const api = await loadConvertApi();
      return {
        ok: true,
        exitCode: EXIT_CODE.OK,
        transport: "offline-fallback",
        totalTargets: api.HARNESS_RESUME_TARGETS.length,
        targets: api.HARNESS_RESUME_TARGETS,
      };
    }
  }

  const api = await loadConvertApi();
  return {
    ok: true,
    exitCode: EXIT_CODE.OK,
    transport: "offline",
    totalTargets: api.HARNESS_RESUME_TARGETS.length,
    targets: api.HARNESS_RESUME_TARGETS,
  };
}

// ---------------------------------------------------------------------------
// CLI argument parser for `sesdb resume`
// ---------------------------------------------------------------------------

interface ParsedResumeArgs {
  readonly sessionId?: string;
  readonly to?: string;
  readonly fromFile?: string;
  readonly fromProvider?: string;
  readonly sourceSessionId?: string;
  readonly outPath?: string;
  readonly targetRoot?: string;
  readonly installInPlace: boolean;
  readonly forkSessionId?: string;
  readonly includeInactive: boolean;
  readonly overwrite: boolean;
  readonly dryRun: boolean;
  readonly listTargets: boolean;
  readonly printCmd: boolean;
  readonly variant?: "default" | "zstd" | "jsonl" | "json" | "sqlite";
  readonly homeDir?: string;
}

const VALID_VARIANTS = new Set(["default", "zstd", "jsonl", "json", "sqlite"]);

function parseResumeArgs(args: readonly string[]): ParsedResumeArgs | ResumeErrorResult {
  let to: string | undefined;
  let fromFile: string | undefined;
  let fromProvider: string | undefined;
  let sourceSessionId: string | undefined;
  let outPath: string | undefined;
  let targetRoot: string | undefined;
  let installInPlace = false;
  let forkSessionId: string | undefined;
  let includeInactive = true;
  let explicitIncludeInactive = false;
  let explicitNoInactive = false;
  let overwrite = false;
  let dryRun = false;
  let listTargets = false;
  let printCmd = false;
  let variant: ParsedResumeArgs["variant"];
  let homeDir: string | undefined;
  const positionals: string[] = [];

  const takeValue = (idx: number, flag: string): string | ResumeErrorResult => {
    const val = args[idx + 1];
    if (val === undefined || (val.startsWith("--") && val.length > 2)) {
      return errorResult("invalid_usage", `${flag} requires a value`, EXIT_CODE.USAGE);
    }
    return val;
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token === "--targets") {
      listTargets = true;
      continue;
    }
    if (token === "--install") {
      installInPlace = true;
      continue;
    }
    if (token === "--include-inactive") {
      includeInactive = true;
      explicitIncludeInactive = true;
      continue;
    }
    if (token === "--no-inactive") {
      includeInactive = false;
      explicitNoInactive = true;
      continue;
    }
    if (token === "--overwrite") {
      overwrite = true;
      continue;
    }
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (token === "--print-cmd") {
      printCmd = true;
      continue;
    }
    if (token === "--to") {
      const v = takeValue(i, "--to");
      if (typeof v !== "string") return v;
      to = v;
      i++;
      continue;
    }
    if (token === "--from-file") {
      const v = takeValue(i, "--from-file");
      if (typeof v !== "string") return v;
      fromFile = v;
      i++;
      continue;
    }
    if (token === "--from-provider") {
      const v = takeValue(i, "--from-provider");
      if (typeof v !== "string") return v;
      fromProvider = v;
      i++;
      continue;
    }
    if (token === "--source-session") {
      const v = takeValue(i, "--source-session");
      if (typeof v !== "string") return v;
      sourceSessionId = v;
      i++;
      continue;
    }
    if (token === "--out" || token === "-o") {
      const v = takeValue(i, token);
      if (typeof v !== "string") return v;
      outPath = v;
      i++;
      continue;
    }
    if (token === "--target-root") {
      const v = takeValue(i, "--target-root");
      if (typeof v !== "string") return v;
      targetRoot = v;
      i++;
      continue;
    }
    if (token === "--fork-id") {
      const v = takeValue(i, "--fork-id");
      if (typeof v !== "string") return v;
      forkSessionId = v;
      i++;
      continue;
    }
    if (token === "--variant") {
      const v = takeValue(i, "--variant");
      if (typeof v !== "string") return v;
      if (!VALID_VARIANTS.has(v)) {
        return errorResult(
          "invalid_usage",
          `invalid --variant "${v}" (expected one of: default, zstd, jsonl, json, sqlite)`,
          EXIT_CODE.USAGE,
        );
      }
      variant = v as ParsedResumeArgs["variant"];
      i++;
      continue;
    }
    if (token === "--home") {
      const v = takeValue(i, "--home");
      if (typeof v !== "string") return v;
      homeDir = v;
      i++;
      continue;
    }
    if (token.startsWith("--")) {
      return errorResult("invalid_usage", `unknown resume flag: ${token}`, EXIT_CODE.USAGE);
    }
    positionals.push(token);
  }

  if (explicitIncludeInactive && explicitNoInactive) {
    return errorResult(
      "invalid_usage",
      "cannot specify both --include-inactive and --no-inactive",
      EXIT_CODE.USAGE,
    );
  }

  if (positionals.length > 1) {
    return errorResult(
      "invalid_usage",
      `unexpected extra positional argument(s): ${positionals.slice(1).join(" ")}`,
      EXIT_CODE.USAGE,
    );
  }

  return {
    sessionId: positionals[0],
    to,
    fromFile,
    fromProvider,
    sourceSessionId,
    outPath,
    targetRoot,
    installInPlace,
    forkSessionId,
    includeInactive,
    overwrite,
    dryRun,
    listTargets,
    printCmd,
    variant,
    homeDir,
  };
}

function isErrorResult(value: ParsedResumeArgs | ResumeErrorResult): value is ResumeErrorResult {
  return "ok" in value && value.ok === false;
}

// ---------------------------------------------------------------------------
// Public API 2: executeResumeCommand
// ---------------------------------------------------------------------------

/**
 * Execute `sesdb resume` in online (daemon `/v1/harnesses/*`) or offline
 * (`--from-file` / fallback) mode and return a structured JSON result with
 * standard exit code `0..6`.
 */
export async function executeResumeCommand(
  args: readonly string[],
  transportOrDaemon?: ResumeTransportOrDaemon,
  options: ResumeCommandOptions = {},
): Promise<ResumeCommandResult> {
  const parsed = parseResumeArgs(args);
  if (isErrorResult(parsed)) {
    return parsed;
  }

  try {
    // 1. `--targets`: list all 18 built-in harness targets
    if (parsed.listTargets) {
      const listRes = await listResumeTargets(transportOrDaemon);
      return {
        ok: true,
        exitCode: EXIT_CODE.OK,
        mode: "targets",
        transport: listRes.transport,
        totalTargets: listRes.totalTargets,
        targets: listRes.targets,
      };
    }

    // 2. Pre-validate security invariants (path traversal check BEFORE any I/O or RPC)
    const pathChecks: ReadonlyArray<readonly [string, string | undefined]> = [
      ["--out", parsed.outPath],
      ["--target-root", parsed.targetRoot],
      ["--from-file", parsed.fromFile],
      ["--home", parsed.homeDir ?? options.homeDir],
    ];
    for (const [flag, raw] of pathChecks) {
      if (raw !== undefined && isUnsafePath(raw)) {
        return errorResult(
          "path_traversal_denied",
          `Unsafe ${flag} path rejected (path traversal '..' or NUL byte is forbidden): ${raw}`,
          EXIT_CODE.PERMISSION,
          { flag, path: raw },
        );
      }
    }

    // 3. Validate `--to <provider>` against the 18 built-in USL harnesses
    if (!parsed.to) {
      return errorResult(
        "invalid_usage",
        "resume requires --to <provider> (or --targets to list all 18 built-in targets)",
        EXIT_CODE.USAGE,
        {},
        [{ command: "sesdb resume --targets", reason: "List all 18 built-in resume targets." }],
      );
    }

    const api = await loadConvertApi();
    const targetProvider = api.resolveBuiltinHarness(parsed.to);
    if (!targetProvider) {
      return errorResult(
        "invalid_usage",
        `unknown or unsupported harness target "${parsed.to}" (only the 18 built-in USL harnesses are supported)`,
        EXIT_CODE.USAGE,
        {
          targetProvider: parsed.to,
          supportedProviders: api.HARNESS_RESUME_TARGETS.map(t => t.provider),
        },
        [{ command: "sesdb resume --targets", reason: "List all 18 built-in resume targets." }],
      );
    }

    // Validate mutually conflicting placement flags
    if (parsed.outPath && parsed.installInPlace) {
      return errorResult(
        "invalid_usage",
        "cannot specify both --out and --install",
        EXIT_CODE.USAGE,
      );
    }

    const effectiveHomeDir = parsed.homeDir ?? options.homeDir;

    // 4. Offline standalone path when `--from-file` is provided (zero daemon required!)
    if (parsed.fromFile) {
      const bundle = loadBundleFromPath(api, parsed.fromFile, {
        ...(parsed.fromProvider ? { fromProvider: parsed.fromProvider } : {}),
        ...(parsed.sourceSessionId ? { sourceSessionId: parsed.sourceSessionId } : {}),
      });
      const materialized = api.writebackBundleToHarness(bundle, targetProvider, {
        ...(parsed.outPath ? { outPath: parsed.outPath } : {}),
        ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
        ...(parsed.installInPlace ? { installInPlace: true } : {}),
        ...(effectiveHomeDir ? { homeDir: effectiveHomeDir } : {}),
        ...(parsed.forkSessionId ? { forkSessionId: parsed.forkSessionId } : {}),
        includeInactive: parsed.includeInactive,
        overwrite: parsed.overwrite,
        dryRun: parsed.dryRun,
        ...(parsed.variant ? { formatVariant: parsed.variant } : {}),
      });
      return {
        ok: true,
        exitCode: EXIT_CODE.OK,
        mode: "writeback",
        transport: "offline",
        targetProvider,
        sessionId: parsed.sessionId ?? materialized.nativeSessionId,
        nativeSessionId: materialized.nativeSessionId,
        primaryPath: materialized.primaryPath,
        writtenPaths: materialized.writtenPaths,
        resumeCommand: materialized.resume.command,
        resumeArgv: materialized.resume.argv,
        ...(parsed.printCmd ? { printCmd: true, printedCommand: materialized.resume.command } : {}),
        dryRun: materialized.dryRun,
        overwritten: materialized.overwritten,
        ...(materialized.autoForkedSessionId ? { autoForkedSessionId: materialized.autoForkedSessionId } : {}),
        loss: materialized.loss,
        warnings: materialized.warnings,
        stats: materialized.stats,
      };
    }

    // 5. Online primary path (`POST /v1/harnesses/writeback`)
    if (!parsed.sessionId) {
      return errorResult(
        "invalid_usage",
        "resume requires <session-id> (for online daemon writeback) or --from-file <path> (for offline writeback)",
        EXIT_CODE.USAGE,
        {},
        [
          { command: "sesdb resume <session-id> --to claude --dry-run", reason: "Preview online writeback from SESDB." },
          { command: "sesdb resume --from-file trace.usf.json --to codex --out ./out", reason: "Run offline standalone writeback without a daemon." },
        ],
      );
    }

    const transport = extractTransport(transportOrDaemon);
    if (!transport) {
      return errorResult(
        "engine_unavailable",
        "online resume writeback requires a running SESDB daemon transport (or pass --from-file <path> for offline mode)",
        EXIT_CODE.UNAVAILABLE,
        { sessionId: parsed.sessionId, targetProvider },
        [
          { command: "sesdb daemon start", reason: "Start the local SESDB daemon." },
          { command: `sesdb resume --from-file <trace> --to ${targetProvider}`, reason: "Convert an offline trace file without starting the daemon." },
        ],
        true,
      );
    }

    const requestBody: ResumeWritebackRequest = {
      sessionId: parsed.sessionId,
      targetProvider,
      ...(parsed.outPath ? { outPath: resolve(parsed.outPath) } : {}),
      ...(parsed.targetRoot ? { targetRoot: resolve(parsed.targetRoot) } : {}),
      ...(parsed.installInPlace ? { installInPlace: true } : {}),
      ...(parsed.forkSessionId ? { forkSessionId: parsed.forkSessionId } : {}),
      includeInactive: parsed.includeInactive,
      overwrite: parsed.overwrite,
      dryRun: parsed.dryRun,
    };

    try {
      const response = await transport.local<Record<string, unknown>>("/v1/harnesses/writeback", {
        method: "POST",
        body: JSON.stringify(requestBody),
      });

      const nativeSessionId =
        typeof response.nativeSessionId === "string"
          ? response.nativeSessionId
          : typeof response.forkSessionId === "string"
            ? response.forkSessionId
            : parsed.forkSessionId ?? parsed.sessionId;
      const writtenPaths = Array.isArray(response.writtenPaths)
        ? (response.writtenPaths as string[])
        : typeof response.primaryPath === "string"
          ? [response.primaryPath]
          : typeof response.outPath === "string"
            ? [response.outPath]
            : [];
      const primaryPath =
        typeof response.primaryPath === "string"
          ? response.primaryPath
          : writtenPaths[0];
      const fallbackResume = api.buildHarnessResumeCommand(targetProvider, {
        nativeSessionId,
        ...(primaryPath ? { targetPath: primaryPath } : {}),
      });
      const resumeCommand =
        typeof response.resumeCommand === "string"
          ? response.resumeCommand
          : fallbackResume.command;
      const resumeArgv = Array.isArray(response.resumeArgv)
        ? (response.resumeArgv as string[])
        : fallbackResume.argv;

      return {
        ok: true,
        exitCode: EXIT_CODE.OK,
        mode: "writeback",
        transport: "daemon",
        targetProvider,
        sessionId: typeof response.sessionId === "string" ? response.sessionId : parsed.sessionId,
        nativeSessionId,
        ...(primaryPath ? { primaryPath } : {}),
        writtenPaths,
        resumeCommand,
        resumeArgv,
        ...(parsed.printCmd ? { printCmd: true, printedCommand: resumeCommand } : {}),
        dryRun: typeof response.dryRun === "boolean" ? response.dryRun : parsed.dryRun,
        ...(typeof response.overwritten === "boolean" ? { overwritten: response.overwritten } : {}),
        ...(typeof response.autoForkedSessionId === "string"
          ? { autoForkedSessionId: response.autoForkedSessionId }
          : {}),
        loss: Array.isArray(response.loss) ? (response.loss as string[]) :
          Array.isArray(response.droppedOpaqueFields) ? (response.droppedOpaqueFields as string[]) : [],
        warnings: Array.isArray(response.warnings) ? (response.warnings as string[]) : [],
        ...(response.stats && typeof response.stats === "object"
          ? { stats: response.stats as Record<string, unknown> }
          : typeof response.eventCount === "number"
            ? { stats: { eventCount: response.eventCount, turnCount: response.turnCount } } : {}),
      };
    } catch (error) {
      // An installed daemon returns a structured session miss. Only route
      // absence warrants an offline export attempt.
      if (!isRouteFallbackError(error) || (error instanceof SesdbRpcError && error.code === "not_found" && /session/i.test(error.message))) {
        return classifyError(error);
      }

      // Daemon lacks `/v1/harnesses/writeback` (404 / unsupported_capability):
      // Attempt offline fallback via `options.loadSessionBundle` or daemon `/rpc` `exportSessionTrace`.
      let fallbackBundle: unknown;
      if (options.loadSessionBundle) {
        fallbackBundle = await options.loadSessionBundle(parsed.sessionId);
      } else {
        const engineCandidate: EngineClient | undefined =
          transportOrDaemon && "engine" in transportOrDaemon && transportOrDaemon.engine
            ? transportOrDaemon.engine
            : {
                request: <T>(method: string, params?: unknown) =>
                  transport.local<T>("/rpc", {
                    method: "POST",
                    body: JSON.stringify({ method, params }),
                  }),
                close: async () => {},
              };
        try {
          const exported = await exportSessionTrace({
            engine: engineCandidate,
            sessionId: parsed.sessionId,
            format: "asp",
            profile: "local",
          });
          fallbackBundle = exported.output;
        } catch {
          fallbackBundle = undefined;
        }
      }

      if (fallbackBundle !== undefined) {
        const materialized = api.writebackBundleToHarness(fallbackBundle, targetProvider, {
          ...(parsed.outPath ? { outPath: parsed.outPath } : {}),
          ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
          ...(parsed.installInPlace ? { installInPlace: true } : {}),
          ...(effectiveHomeDir ? { homeDir: effectiveHomeDir } : {}),
          ...(parsed.forkSessionId ? { forkSessionId: parsed.forkSessionId } : {}),
          includeInactive: parsed.includeInactive,
          overwrite: parsed.overwrite,
          dryRun: parsed.dryRun,
          ...(parsed.variant ? { formatVariant: parsed.variant } : {}),
        });
        return {
          ok: true,
          exitCode: EXIT_CODE.OK,
          mode: "writeback",
          transport: "offline-fallback",
          targetProvider,
          sessionId: parsed.sessionId,
          nativeSessionId: materialized.nativeSessionId,
          primaryPath: materialized.primaryPath,
          writtenPaths: materialized.writtenPaths,
          resumeCommand: materialized.resume.command,
          resumeArgv: materialized.resume.argv,
          ...(parsed.printCmd ? { printCmd: true, printedCommand: materialized.resume.command } : {}),
          dryRun: materialized.dryRun,
          overwritten: materialized.overwritten,
          ...(materialized.autoForkedSessionId ? { autoForkedSessionId: materialized.autoForkedSessionId } : {}),
          loss: materialized.loss,
          warnings: materialized.warnings,
          stats: materialized.stats,
        };
      }

      return errorResult(
        "unsupported_capability",
        `daemon does not expose POST /v1/harnesses/writeback; export the session or pass --from-file <trace_or_bundle> for offline writeback`,
        EXIT_CODE.UNSUPPORTED,
        { sessionId: parsed.sessionId, targetProvider },
        [
          {
            command: `sesdb trace export ${parsed.sessionId} --format asp --out session.asp-bundle.json`,
            reason: "Export the session to an ASP bundle first.",
          },
          {
            command: `sesdb resume --from-file session.asp-bundle.json --to ${targetProvider}`,
            reason: "Write back offline using @agent-session-protocol/usl-convert.",
          },
        ],
      );
    }
  } catch (error) {
    return classifyError(error);
  }
}
