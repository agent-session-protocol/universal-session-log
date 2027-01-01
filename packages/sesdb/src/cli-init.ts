import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { SesdbRpcError, type EngineClient } from "./engine.js";
import { importSessionTrace, parseTraceFormat, tryDetectExchangeFormat, type TraceFormat } from "./trace-cli.js";

export const ALL_HARNESS_PROVIDERS = [
  "claude",
  "codex",
  "pi",
  "kimi",
  "deepseek",
  "dimagent",
  "opencode",
  "copilot",
  "devin",
  "hermes",
  "kiro",
  "zcode",
  "minimax",
  "antigravity",
  "antigravity-cli",
  "codexhost-antigravity",
  "omp",
  "ds-bot",
] as const;

export type HarnessProviderId = (typeof ALL_HARNESS_PROVIDERS)[number];

export type HarnessStorageKind = "jsonl" | "multi-artifact" | "sqlite-wal" | "hybrid";

export interface HarnessSpec {
  readonly id: HarnessProviderId;
  readonly storageKind: HarnessStorageKind;
  readonly aliases: readonly string[];
  readonly defaultRoots: (home: string) => string[];
}

export const HARNESS_SPECS: readonly HarnessSpec[] = Object.freeze([
  {
    id: "claude",
    storageKind: "jsonl",
    aliases: ["claude-code"],
    defaultRoots: (h) => [join(h, ".claude", "projects"), join(h, ".config", "claude", "projects")],
  },
  {
    id: "codex",
    storageKind: "jsonl",
    aliases: ["codex-cli"],
    defaultRoots: (h) => [join(h, ".codex", "sessions"), join(h, ".codex", "archived_sessions")],
  },
  {
    id: "pi",
    storageKind: "jsonl",
    aliases: ["pi-agent"],
    defaultRoots: (h) => [join(h, ".pi", "agent", "sessions")],
  },
  {
    id: "kimi",
    storageKind: "multi-artifact",
    aliases: ["kimi-code"],
    defaultRoots: (h) => [join(h, ".kimi-code", "sessions"), join(h, ".kimi", "sessions")],
  },
  {
    id: "deepseek",
    storageKind: "jsonl",
    aliases: ["dsh", "deepseek-harness"],
    defaultRoots: (h) => [join(h, ".dsh", "sessions"), join(h, ".deepseek", "sessions")],
  },
  {
    id: "dimagent",
    storageKind: "sqlite-wal",
    aliases: ["dimcode"],
    defaultRoots: (h) => [join(h, ".dimcode", "v2"), join(h, ".dimcode")],
  },
  {
    id: "opencode",
    storageKind: "sqlite-wal",
    aliases: [],
    defaultRoots: (h) => [
      join(h, ".local", "share", "opencode"),
      join(h, "Library", "Application Support", "opencode"),
    ],
  },
  {
    id: "copilot",
    storageKind: "hybrid",
    aliases: ["github-copilot", "copilot-chat"],
    defaultRoots: (h) => [
      join(h, "Library", "Application Support", "Code", "User", "workspaceStorage"),
      join(h, ".config", "Code", "User", "workspaceStorage"),
      join(h, ".copilot"),
      join(h, ".config", "github-copilot"),
    ],
  },
  {
    id: "devin",
    storageKind: "sqlite-wal",
    aliases: ["devin-cli"],
    defaultRoots: (h) => [
      join(h, ".devin"),
      join(h, ".local", "share", "devin"),
      join(h, "Library", "Application Support", "devin"),
    ],
  },
  {
    id: "hermes",
    storageKind: "sqlite-wal",
    aliases: ["hermes-agent"],
    defaultRoots: (h) => [join(h, ".hermes"), join(h, ".local", "share", "hermes")],
  },
  {
    id: "kiro",
    storageKind: "hybrid",
    aliases: ["kiro-cli"],
    defaultRoots: (h) => [
      join(h, ".kiro", "sessions"),
      join(h, ".local", "share", "kiro-cli"),
      join(h, "Library", "Application Support", "kiro-cli"),
      join(h, "Library", "Application Support", "Kiro"),
    ],
  },
  {
    id: "zcode",
    storageKind: "sqlite-wal",
    aliases: [],
    defaultRoots: (h) => [join(h, ".zcode"), join(h, ".local", "share", "zcode")],
  },
  {
    id: "minimax",
    storageKind: "multi-artifact",
    aliases: ["minimax-code"],
    defaultRoots: (h) => [join(h, ".minimax", "sessions"), join(h, ".minimax-code", "sessions")],
  },
  {
    id: "antigravity",
    storageKind: "jsonl",
    aliases: ["agy", "antigravity-ide"],
    defaultRoots: (h) => [
      join(h, ".gemini", "antigravity", "brain"),
      join(h, "Library", "Application Support", "orca", "agy-sessions"),
    ],
  },
  {
    id: "antigravity-cli",
    storageKind: "jsonl",
    aliases: ["agy-cli"],
    defaultRoots: (h) => [
      join(h, ".antigravity", "sessions"),
      join(h, ".config", "antigravity-cli", "sessions"),
      join(h, ".gemini", "antigravity-cli", "sessions"),
    ],
  },
  {
    id: "codexhost-antigravity",
    storageKind: "jsonl",
    aliases: ["codexhost"],
    defaultRoots: (h) => [
      join(h, ".codexhost-antigravity", "sessions"),
      join(h, ".codexhost", "antigravity", "sessions"),
    ],
  },
  {
    id: "omp",
    storageKind: "jsonl",
    aliases: ["oh-my-pi"],
    defaultRoots: (h) => [join(h, ".omp", "agent", "sessions"), join(h, ".omp", "sessions")],
  },
  {
    id: "ds-bot",
    storageKind: "jsonl",
    aliases: ["dsbot", "deepseek-bot"],
    defaultRoots: (h) => [join(h, ".ds-bot", "sessions"), join(h, ".dsh-bot", "sessions")],
  },
]);

const ALIAS_MAP = new Map<string, HarnessProviderId>();
for (const spec of HARNESS_SPECS) {
  ALIAS_MAP.set(spec.id, spec.id);
  for (const alias of spec.aliases) {
    ALIAS_MAP.set(alias, spec.id);
  }
}

export function resolveHarnessProvider(value: string): HarnessProviderId | undefined {
  return ALIAS_MAP.get(value.trim().toLowerCase());
}

export interface DetectedProviderInfo {
  provider: HarnessProviderId;
  detected: boolean;
  storageKind: HarnessStorageKind;
  roots: string[];
  existingRoots: string[];
  candidateUnits: number;
  totalBytes: number;
  watchMode: string;
}

export interface DetectProvidersReport {
  providers: DetectedProviderInfo[];
  detected: HarnessProviderId[];
  totalHarnesses: number;
  totalCandidateUnits: number;
  totalBytes: number;
  elapsedMs: number;
  contentRead: false;
  detectionTransport?: "daemon" | "local-fallback";
}

export interface EnableBatchResponse {
  ok: boolean;
  mode: string;
  enabled: string[];
  skipped: string[];
  totalEnabled: number;
  totalHarnesses: number;
  reconciled?: unknown;
}

export interface ImportFileResponse {
  ok: boolean;
  dryRun: boolean;
  provider: string;
  format: string;
  reason?: string;
  sourcePath: string;
  sessionIds: string[];
  sessionId?: string;
  totalParsed: number;
  importedEvents: number;
  skippedDuplicates: number;
  asOfSeq?: number;
  transport?: string;
  evidenceSeq?: number;
  report?: unknown;
}

export interface C1DaemonTransport {
  local<T>(path: string, init?: RequestInit): Promise<T>;
}

export interface C1CliOptions {
  home?: string;
  engine?: EngineClient;
}

function normalizePathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function matchesProviderFile(id: HarnessProviderId, fullPath: string, fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower.endsWith("-wal") || lower.endsWith("-shm") || lower.endsWith("-journal")) {
    return false;
  }
  switch (id) {
    case "claude":
    case "pi":
    case "omp":
      return lower.endsWith(".jsonl");
    case "codex":
    case "deepseek":
    case "antigravity-cli":
    case "codexhost-antigravity":
    case "ds-bot":
      return lower.endsWith(".jsonl") || lower.endsWith(".jsonl.zst") || lower.endsWith(".jsonl.zstd");
    case "kimi":
      return lower === "state.json" || lower === "wire.jsonl";
    case "dimagent":
    case "opencode":
    case "devin":
    case "hermes":
    case "zcode":
      return lower.endsWith(".sqlite") || lower.endsWith(".sqlite3") || lower.endsWith(".db");
    case "copilot": {
      const normalized = fullPath.replaceAll("\\", "/");
      return (
        lower.endsWith(".sqlite") ||
        lower.endsWith(".db") ||
        ((normalized.includes("/chatSessions/") || normalized.includes("copilot")) &&
          (lower.endsWith(".json") || lower.endsWith(".jsonl")))
      );
    }
    case "kiro":
      return (
        lower.endsWith(".sqlite3") ||
        lower.endsWith(".sqlite") ||
        lower.endsWith(".db") ||
        lower.endsWith(".json") ||
        lower.endsWith(".jsonl")
      );
    case "minimax":
      return (
        lower.endsWith(".jsonl") ||
        lower.endsWith(".jsonl.zst") ||
        lower.endsWith(".json") ||
        lower.endsWith(".json.zst") ||
        lower.endsWith(".zst") ||
        lower.endsWith(".sqlite") ||
        lower.endsWith(".db")
      );
    case "antigravity": {
      const normalized = fullPath.replaceAll("\\", "/");
      return (
        lower.startsWith("transcript") &&
        lower.endsWith(".jsonl") &&
        normalized.includes("/.system_generated/logs/")
      );
    }
  }
}

function statWalkCandidates(
  id: HarnessProviderId,
  roots: string[],
  maxDepth = 5,
): { units: number; bytes: number } {
  let units = 0;
  let bytes = 0;
  const seen = new Set<string>();
  const kimiDirs = new Set<string>();

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && matchesProviderFile(id, full, entry.name)) {
        const canonical = normalizePathSafe(full);
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        try {
          const st = statSync(full);
          bytes += st.size;
          if (id === "kimi") {
            const groupKey = entry.name === "state.json" ? dir : resolve(dir, "..", "..");
            if (!kimiDirs.has(groupKey)) {
              kimiDirs.add(groupKey);
              units += 1;
            }
          } else {
            units += 1;
          }
        } catch {
          // ignore racing files
        }
      }
    }
  };

  for (const root of roots) {
    if (existsSync(root)) {
      walk(root, 0);
    }
  }
  return { units, bytes };
}

/**
 * Metadata-only local probe across all 18 harnesses (bounded depth, never opens session files).
 */
export function detectLocalProviders(homeDir = homedir()): DetectProvidersReport {
  const started = performance.now();
  const deepseekRoots = HARNESS_SPECS.find((s) => s.id === "deepseek")!
    .defaultRoots(homeDir)
    .map(normalizePathSafe);

  const providers: DetectedProviderInfo[] = [];
  const detected: HarnessProviderId[] = [];
  let totalCandidateUnits = 0;
  let totalBytes = 0;

  for (const spec of HARNESS_SPECS) {
    let roots = spec.defaultRoots(homeDir);
    if (spec.id === "ds-bot") {
      roots = roots.filter((r) => {
        const norm = normalizePathSafe(r);
        return !deepseekRoots.some(
          (ds) => norm === ds || norm.startsWith(`${ds}/`) || ds.startsWith(`${norm}/`),
        );
      });
    }
    const existingRoots = roots.filter((r) => existsSync(r));
    const { units, bytes } =
      existingRoots.length > 0 ? statWalkCandidates(spec.id, existingRoots) : { units: 0, bytes: 0 };
    const isDetected = existingRoots.length > 0 && units > 0;
    if (isDetected) detected.push(spec.id);
    totalCandidateUnits += units;
    totalBytes += bytes;

    providers.push({
      provider: spec.id,
      detected: isDetected,
      storageKind: spec.storageKind,
      roots,
      existingRoots,
      candidateUnits: units,
      totalBytes: bytes,
      watchMode: "typed",
    });
  }

  return {
    providers,
    detected,
    totalHarnesses: HARNESS_SPECS.length,
    totalCandidateUnits,
    totalBytes,
    elapsedMs: Math.round(performance.now() - started),
    contentRead: false,
    detectionTransport: "local-fallback",
  };
}

export interface InitCommandResult {
  ok: true;
  optInRequired: boolean;
  mode: "inspect" | "detected" | "all" | "explicit";
  dryRun: boolean;
  detection: DetectProvidersReport;
  enabled: string[];
  skipped: string[];
  reconciled?: unknown;
  hint?: string;
  nextActions: Array<{ command: string; reason: string }>;
}

/**
 * Only allow local detection fallback when the daemon explicitly lacks `/v1/providers/detect`
 * (`404` or `unsupported_capability`). Never swallow `500`, `403`, or permission errors.
 */
function shouldFallbackDetection(error: unknown): boolean {
  if (error instanceof SesdbRpcError) {
    return (
      error.status === 404 ||
      error.code === "not_found" ||
      error.code === "unsupported_capability"
    );
  }
  if (error && typeof error === "object") {
    const rec = error as { status?: unknown; code?: unknown };
    if (rec.status === 404 || rec.code === "unsupported_capability" || rec.code === "not_found") {
      return true;
    }
  }
  return false;
}

export async function fetchDetection(
  transport: C1DaemonTransport | undefined,
  homeOverride?: string,
): Promise<DetectProvidersReport> {
  if (transport) {
    try {
      const qs = homeOverride ? `?home=${encodeURIComponent(homeOverride)}` : "";
      const report = await transport.local<DetectProvidersReport>(`/v1/providers/detect${qs}`);
      return {
        ...report,
        contentRead: false,
        detectionTransport: report.detectionTransport ?? "daemon",
      };
    } catch (error) {
      if (!shouldFallbackDetection(error)) {
        throw error;
      }
      return detectLocalProviders(homeOverride ?? homedir());
    }
  }
  return detectLocalProviders(homeOverride ?? homedir());
}

export async function runInitCommand(
  args: string[],
  transport?: C1DaemonTransport,
  options: C1CliOptions = {},
): Promise<InitCommandResult> {
  let detectedFlag = false;
  let allFlag = false;
  let dryRun = false;
  let homeOverride = options.home;
  const explicitRaw: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--detected") detectedFlag = true;
    else if (arg === "--all") allFlag = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--reconcile") continue; // compatible no-op: enable modes reconcile by default
    else if (arg === "--providers") {
      const next = args[++i];
      if (!next || next.startsWith("--")) {
        throw new Error("--providers requires a comma-separated provider list");
      }
      explicitRaw.push(...next.split(",").map((v) => v.trim()).filter(Boolean));
    } else if (arg === "--home") {
      const next = args[++i];
      if (!next || next.startsWith("--")) throw new Error("--home requires a directory path");
      homeOverride = next;
    } else {
      throw new Error(`unknown init option: ${arg}`);
    }
  }

  const modeCount = Number(detectedFlag) + Number(allFlag) + Number(explicitRaw.length > 0);
  if (modeCount > 1) {
    throw new Error("--detected, --all, and --providers are mutually exclusive");
  }

  const resolvedExplicit: HarnessProviderId[] = [];
  for (const name of explicitRaw) {
    const resolved = resolveHarnessProvider(name);
    if (!resolved) {
      throw new Error(`unknown provider: ${name}`);
    }
    if (!resolvedExplicit.includes(resolved)) resolvedExplicit.push(resolved);
  }

  const detection = await fetchDetection(transport, homeOverride);

  // Strict opt-in baseline: bare `sesdb init` NEVER writes config or enables any provider.
  if (modeCount === 0) {
    const nextActions =
      detection.detected.length > 0
        ? [
            { command: "sesdb init --detected --dry-run", reason: "Preview detected harnesses before enabling." },
            { command: "sesdb init --detected", reason: "Opt in and build the index in one command." },
          ]
        : [
            { command: "sesdb provider enable <provider> --root <path>", reason: "Enable a harness at a custom directory." },
            { command: "sesdb import <file>", reason: "Import a standalone session or exchange trace file." },
          ];
    return {
      ok: true,
      optInRequired: true,
      mode: "inspect",
      dryRun,
      detection,
      enabled: [],
      skipped: detection.providers.map((p) => p.provider),
      hint:
        detection.detected.length > 0
          ? `Detected ${detection.detected.length} harness(es): ${detection.detected.join(", ")}. Run \`sesdb init --detected\` to opt in.`
          : "No local harnesses detected yet. Use `sesdb provider enable <name> --root <path>` or `sesdb import <file>`.",
      nextActions,
    };
  }

  const mode: "detected" | "all" | "explicit" = detectedFlag
    ? "detected"
    : allFlag
      ? "all"
      : "explicit";
  const planned =
    mode === "detected"
      ? detection.detected
      : mode === "all"
        ? [...ALL_HARNESS_PROVIDERS]
        : resolvedExplicit;

  if (dryRun) {
    const plannedSet = new Set<string>(planned);
    return {
      ok: true,
      optInRequired: false,
      mode,
      dryRun: true,
      detection,
      enabled: planned,
      skipped: ALL_HARNESS_PROVIDERS.filter((p) => !plannedSet.has(p)),
      nextActions: [
        {
          command:
            mode === "detected"
              ? "sesdb init --detected"
              : mode === "all"
                ? "sesdb init --all"
                : `sesdb init --providers ${resolvedExplicit.join(",")}`,
          reason: "Apply this plan, enable providers, and build the index.",
        },
      ],
    };
  }

  if (!transport) {
    throw new Error("enabling providers requires a running SESDB daemon transport");
  }

  // One-shot enable + reconcile + ready
  const batch = await transport.local<EnableBatchResponse>("/v1/providers/enable-batch", {
    method: "POST",
    body: JSON.stringify({
      mode,
      providers: mode === "explicit" ? resolvedExplicit : [],
      reconcile: true,
      ...(homeOverride ? { home: homeOverride } : {}),
    }),
  });

  // Fallback to explicit `/index/reconcile` if daemon did not perform inline reconcile.
  let reconciled: unknown = batch.reconciled;
  if (reconciled === undefined) {
    reconciled = await transport.local("/index/reconcile", { method: "POST" });
  }

  return {
    ok: true,
    optInRequired: false,
    mode,
    dryRun: false,
    detection,
    enabled: batch.enabled,
    skipped: batch.skipped,
    reconciled,
    nextActions:
      batch.enabled.length > 0
        ? [{ command: 'sesdb recall "<query>"', reason: "Search indexed sessions and approved memories immediately." }]
        : [{ command: "sesdb import <file>", reason: "Import a standalone session or exchange trace file." }],
  };
}

export async function runProviderDetectCommand(
  args: string[],
  transport?: C1DaemonTransport,
  options: C1CliOptions = {},
): Promise<DetectProvidersReport> {
  let homeOverride = options.home;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") continue;
    if (arg === "--home") {
      const next = args[++i];
      if (!next || next.startsWith("--")) throw new Error("--home requires a directory path");
      homeOverride = next;
    } else {
      throw new Error(`unknown provider detect option: ${arg}`);
    }
  }
  return fetchDetection(transport, homeOverride);
}

export async function runProviderEnableCommand(
  args: string[],
  transport: C1DaemonTransport,
  options: C1CliOptions = {},
): Promise<EnableBatchResponse | { ok: true; provider: HarnessProviderId; root?: string }> {
  if (args.length === 0) {
    throw new Error("provider enable requires --detected, --all, or <provider> [--root <path>]");
  }
  let detectedFlag = false;
  let allFlag = false;
  let root: string | undefined;
  let homeOverride = options.home;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--detected") detectedFlag = true;
    else if (arg === "--all") allFlag = true;
    else if (arg === "--root") {
      const next = args[++i];
      if (!next || next.startsWith("--")) throw new Error("--root requires a path");
      root = next;
    } else if (arg === "--home") {
      const next = args[++i];
      if (!next || next.startsWith("--")) throw new Error("--home requires a directory path");
      homeOverride = next;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown provider enable option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (detectedFlag && allFlag) {
    throw new Error("--detected and --all are mutually exclusive");
  }
  if (detectedFlag || allFlag) {
    if (positionals.length > 0 || root !== undefined) {
      throw new Error("--detected/--all cannot be combined with a single provider name or --root");
    }
    return transport.local<EnableBatchResponse>("/v1/providers/enable-batch", {
      method: "POST",
      body: JSON.stringify({
        mode: detectedFlag ? "detected" : "all",
        providers: [],
        ...(homeOverride ? { home: homeOverride } : {}),
      }),
    });
  }

  if (positionals.length !== 1) {
    throw new Error("provider enable requires exactly one provider name (or --detected / --all)");
  }
  const provider = resolveHarnessProvider(positionals[0]!);
  if (!provider) {
    throw new Error(`unknown provider: ${positionals[0]}`);
  }
  return transport.local<EnableBatchResponse>("/v1/providers/enable-batch", {
    method: "POST",
    body: JSON.stringify({
      mode: "explicit",
      providers: [provider],
      ...(root ? { roots: { [provider]: [root] } } : {}),
      ...(homeOverride ? { home: homeOverride } : {}),
    }),
  });
}

export async function runImportCommand(
  args: string[],
  transport: C1DaemonTransport,
  options: C1CliOptions = {},
): Promise<ImportFileResponse> {
  let provider: HarnessProviderId | undefined;
  let asSession: string | undefined;
  let fromFormat: TraceFormat | "auto" | undefined;
  let dryRun = false;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--provider") {
      const next = args[++i];
      if (!next || next.startsWith("--")) throw new Error("--provider requires a harness name");
      const resolved = resolveHarnessProvider(next);
      if (!resolved) throw new Error(`unknown provider: ${next}`);
      provider = resolved;
    } else if (arg === "--as-session" || arg === "--session-id") {
      const next = args[++i];
      if (!next || next.startsWith("--")) throw new Error(`${arg} requires a 64-hex session ID`);
      if (!/^[0-9a-f]{64}$/.test(next)) throw new Error(`${arg} must be 64 lowercase hex characters`);
      asSession = next;
    } else if (arg === "--from") {
      const next = args[++i];
      if (!next || next.startsWith("--")) throw new Error("--from requires a format");
      fromFormat = next === "auto" ? "auto" : parseTraceFormat(next, "--from");
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown import option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length !== 1) {
    throw new Error("import requires exactly one file path: sesdb import <file> [--provider <p>] [--as-session <64hex>] [--dry-run]");
  }
  const filePath = resolve(positionals[0]!);
  if (!existsSync(filePath)) {
    const err = new Error(`import file does not exist: ${filePath}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }
  if (!statSync(filePath).isFile()) {
    throw new Error(`import target is not a file: ${filePath}`);
  }

  // Auto-detect exchange trace formats (ASP Bundle v2, USF v1 JSON/JSONL, ATIF 1.8, HF STS)
  const detectedExchange =
    fromFormat && fromFormat !== "auto"
      ? fromFormat
      : await tryDetectExchangeFormat(filePath);

  if (detectedExchange) {
    const imported = await importSessionTrace({
      inputPath: filePath,
      from: fromFormat ?? detectedExchange,
      sessionId: asSession,
      provider,
      dryRun,
      transport,
      engine: options.engine,
    });
    return {
      ok: imported.ok,
      dryRun: imported.dryRun,
      provider: imported.provider,
      format: imported.format,
      reason: `exchange trace (${imported.format})`,
      sourcePath: imported.sourcePath,
      sessionIds: imported.sessionIds,
      sessionId: imported.sessionId,
      totalParsed: imported.totalParsed,
      importedEvents: imported.importedEvents,
      skippedDuplicates: imported.skippedDuplicates,
      ...("asOfSeq" in imported && typeof imported.asOfSeq === "number" ? { asOfSeq: imported.asOfSeq } : {}),
      ...("transport" in imported && typeof imported.transport === "string" ? { transport: imported.transport } : {}),
      ...("evidenceSeq" in imported && typeof imported.evidenceSeq === "number" ? { evidenceSeq: imported.evidenceSeq } : {}),
      report: imported.report,
    };
  }

  return transport.local<ImportFileResponse>("/v1/import/file", {
    method: "POST",
    body: JSON.stringify({
      path: filePath,
      ...(provider ? { provider } : {}),
      ...(asSession ? { sessionId: asSession } : {}),
      dryRun,
    }),
  });
}

/**
 * Unified Wave 2 CLI entry point for C1 commands:
 * - `sesdb init [--detected|--all|--providers ...|--dry-run]`
 * - `sesdb provider detect`
 * - `sesdb provider enable --detected|--all|<provider> [--root <path>]`
 * - `sesdb import <file> [--provider <p>] [--as-session <64hex>] [--dry-run]`
 */
export async function dispatchC1Cli(
  command: string,
  args: string[],
  transport?: C1DaemonTransport,
  options: C1CliOptions = {},
): Promise<{ handled: boolean; result?: unknown }> {
  if (command === "init") {
    return { handled: true, result: await runInitCommand(args, transport, options) };
  }
  if (command === "import") {
    if (!transport) throw new Error("import requires daemon transport");
    return { handled: true, result: await runImportCommand(args, transport, options) };
  }
  if (command === "provider") {
    const [action, ...rest] = args;
    if (action === "detect") {
      return { handled: true, result: await runProviderDetectCommand(rest, transport, options) };
    }
    if (action === "enable") {
      if (!transport) throw new Error("provider enable requires daemon transport");
      return { handled: true, result: await runProviderEnableCommand(rest, transport, options) };
    }
  }
  return { handled: false };
}
