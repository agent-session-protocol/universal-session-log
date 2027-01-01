#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  connectSesdb,
  nextActionsForEmptyReason,
  type ConnectedSesdb,
  type LocalPageOptions,
  type RecallOptions,
} from "./index.js";
import {
  DaemonEngine,
  ensureDaemon,
  isDaemonHealthy,
  readDaemonDescriptor,
  resolveDaemonBinary,
  resolveDesktopBinary,
  SesdbRpcError,
} from "./engine.js";
import { executeResumeCommand, type ResumeCommandResult } from "./resume-cli.js";
import { parseSessionQL } from "./query.js";
import {
  resolveHarnessProvider,
  runImportCommand,
  runInitCommand,
  runProviderDetectCommand,
  runProviderEnableCommand,
  type C1DaemonTransport,
  type HarnessProviderId,
} from "./cli-init.js";
import {
  compactOutResult,
  convertTraceFile,
  exportSessionTrace,
  parseTraceFormat,
  parseTraceProfile,
  verifyTraceFile,
  viewTrace,
} from "./trace-cli.js";
import {
  AnalyticsClient,
  type SelfFilterOptions,
} from "./analytics-client.js";
import {
  RemoteSyncClient,
  validateNetworkHost,
} from "./remote-client.js";
import {
  SqlSandboxClient,
} from "./sql-client.js";
import {
  parseBatchPayload,
  parseSqlParamToken,
} from "./cli-k2.js";
import { manageService, type ServiceAction, type ServicePlatform } from "./service-manager.js";
import { copySessionId, runInteractivePicker, type PickerItem } from "./tui-picker.js";
import { attachSyncDiagnostics, loadAutoSyncConfiguration, runFastLaneSync, type FastLaneDiagnostics } from "./fast-lane-sync.js";
import { editMemory, importMemoryMarkdown } from "./memory-editor.js";
import {
  CliNotFoundError,
  CliUnsupportedError,
  CliUsageError,
  EXIT_CODE,
  SESDB_CLI_VERSION,
  formatErrorEnvelope,
  formatOutput,
  parseCliArgv,
  renderHelp,
  type ParsedCommand,
} from "./cli-registry.js";

function effectiveHome(explicit?: string): string {
  return explicit ?? process.env.SESDB_HOME ?? join(homedir(), ".sesdb");
}

function resolveProviderOrThrow(raw: string, usage?: string, helpCmd?: string): HarnessProviderId {
  const resolved = resolveHarnessProvider(raw);
  if (!resolved) {
    throw new CliUsageError(`unknown provider: ${raw}`, usage, helpCmd);
  }
  return resolved;
}

function assertHexSessionId(raw: string, label: string, usage?: string, helpCmd?: string): string {
  if (!/^[0-9a-f]{64}$/.test(raw)) {
    throw new CliUsageError(`${label} must be 64 lowercase hex characters`, usage, helpCmd);
  }
  return raw;
}

function assertFileExists(path: string, label: string): string {
  const resolved = resolve(path);
  if (!existsSync(resolved)) {
    throw new CliNotFoundError(`${label} does not exist: ${resolved}`, { path: resolved });
  }
  if (!statSync(resolved).isFile()) {
    throw new CliUsageError(`${label} is not a regular file: ${resolved}`);
  }
  return resolved;
}

function isRouteUnavailable(error: unknown): boolean {
  if (error instanceof SesdbRpcError) {
    return error.status === 404 || error.code === "not_found" || error.code === "unsupported_capability";
  }
  return false;
}

/**
 * Connect to an already-running local daemon WITHOUT auto-starting it.
 * Used for offline-capable read-only commands (`init`, `init --dry-run`, `provider detect`).
 */
async function tryExistingDaemon(home: string): Promise<DaemonEngine | undefined> {
  const descriptor = await readDaemonDescriptor(home);
  if (!descriptor) return undefined;
  if (await isDaemonHealthy(descriptor)) {
    return new DaemonEngine(descriptor);
  }
  return undefined;
}

function extractSelfFilter(flags: ParsedCommand["flags"]): SelfFilterOptions {
  const self: SelfFilterOptions = {};
  if (flags["--exclude-self"]) self.excludeSelf = true;
  if (typeof flags["--exclude-session"] === "string") {
    self.invokingSessionId = flags["--exclude-session"];
    self.excludeSelf = true;
  } else if (typeof flags["--invoking-session"] === "string") {
    self.invokingSessionId = flags["--invoking-session"];
  }
  if (typeof flags["--invoking-nonce"] === "string") {
    self.invokingNonce = flags["--invoking-nonce"];
  }
  return self;
}

function preValidateCommand(parsed: ParsedCommand): void {
  const [cmd, sub] = parsed.commandPath;
  const usage = parsed.spec?.usage;
  const helpCmd = `sesdb ${parsed.commandPath.join(" ")} --help`;
  const { flags, positionals } = parsed;

  // Validate --provider everywhere it appears
  if (typeof flags["--provider"] === "string") {
    resolveProviderOrThrow(flags["--provider"], usage, helpCmd);
  }

  // Validate --session where it must be 64-hex (except trace convert/view which can take native IDs)
  if (
    typeof flags["--session"] === "string" &&
    cmd !== "trace"
  ) {
    assertHexSessionId(flags["--session"], "--session", usage, helpCmd);
  }

  if (cmd === "init") {
    const modeCount =
      Number(Boolean(flags["--detected"])) +
      Number(Boolean(flags["--all"])) +
      Number(typeof flags["--providers"] === "string");
    if (modeCount > 1) {
      throw new CliUsageError("--detected, --all, and --providers are mutually exclusive", usage, helpCmd);
    }
    if (typeof flags["--providers"] === "string") {
      const names = flags["--providers"].split(",").map(v => v.trim()).filter(Boolean);
      if (names.length === 0) {
        throw new CliUsageError("--providers requires at least one harness name", usage, helpCmd);
      }
      for (const name of names) {
        resolveProviderOrThrow(name, usage, helpCmd);
      }
    }
    return;
  }

  if (cmd === "sessions") {
    if (positionals[0] !== undefined) {
      if (!/^\d+$/.test(positionals[0]) || Number(positionals[0]) < 1) {
        throw new CliUsageError("sessions limit must be a positive integer", usage, helpCmd);
      }
    }
    return;
  }

  if (cmd === "evidence") {
    if (!/^\d+$/.test(positionals[0]!)) {
      throw new CliUsageError("evidence requires one non-negative sequence number", usage, helpCmd);
    }
    return;
  }

  if (cmd === "query") {
    const sessionql = positionals.join(" ").trim();
    if (!sessionql) throw new CliUsageError("query requires SessionQL text", usage, helpCmd);
    // Validate SessionQL syntax and fields BEFORE connecting to daemon
    parseSessionQL(sessionql);
    const paramList = (flags["--param"] as string[] | undefined) ?? [];
    for (const raw of paramList) {
      const split = raw.indexOf("=");
      if (split < 1) throw new CliUsageError("--param requires name=<json>", usage, helpCmd);
      const name = raw.slice(0, split);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new CliUsageError(`invalid parameter name: ${name}`, usage, helpCmd);
      }
      try {
        JSON.parse(raw.slice(split + 1));
      } catch {
        throw new CliUsageError(`--param ${name} must contain valid JSON`, usage, helpCmd);
      }
    }
    return;
  }

  if (cmd === "sql") {
    if (flags["--limit"] !== undefined && flags["--max-rows"] !== undefined) {
      throw new CliUsageError("cannot specify both --limit and --max-rows", usage, helpCmd);
    }
    const sqlText = positionals.join(" ").trim();
    if (!sqlText) throw new CliUsageError("sql requires a SELECT query", usage, helpCmd);
    const paramList = (flags["--param"] as string[] | undefined) ?? [];
    for (const raw of paramList) {
      try {
        parseSqlParamToken(raw);
      } catch {
        throw new CliUsageError(`invalid JSON in --param: ${raw}`, usage, helpCmd);
      }
    }
    return;
  }

  if (cmd === "batch") {
    if (!flags["--file"] && !flags["--queries"]) {
      throw new CliUsageError("batch requires --file <json-file|->", usage, helpCmd);
    }
    if (flags["--file"] && flags["--queries"]) {
      throw new CliUsageError("cannot specify both --file and --queries", usage, helpCmd);
    }
    if (typeof flags["--file"] === "string" && flags["--file"] !== "-") {
      assertFileExists(flags["--file"], "batch file");
    }
    if (typeof flags["--queries"] === "string") {
      try {
        parseBatchPayload(flags["--queries"]);
      } catch (err) {
        throw new CliUsageError(err instanceof Error ? err.message : String(err), usage, helpCmd);
      }
    }
    return;
  }

  if (cmd === "import") {
    if (typeof flags["--as-session"] === "string") {
      assertHexSessionId(flags["--as-session"], "--as-session", usage, helpCmd);
    }
    assertFileExists(positionals[0]!, "import file");
    return;
  }

  if (cmd === "memory") {
    if (sub === "propose") {
      if (typeof flags["--content"] !== "string" || !flags["--content"]) {
        throw new CliUsageError("memory propose requires --content <text>", usage, helpCmd);
      }
      if (typeof flags["--scope"] !== "string") {
        throw new CliUsageError("memory propose requires --scope <json>", usage, helpCmd);
      }
      try {
        JSON.parse(flags["--scope"]);
      } catch {
        throw new CliUsageError("--scope must be valid JSON", usage, helpCmd);
      }
      if (typeof flags["--evidence"] !== "string") {
        throw new CliUsageError("memory propose requires --evidence <seq,...>", usage, helpCmd);
      }
      const seqs = flags["--evidence"].split(",").map(Number);
      if (seqs.length === 0 || seqs.some(v => !Number.isSafeInteger(v) || v < 0)) {
        throw new CliUsageError("--evidence must be comma-separated non-negative integers", usage, helpCmd);
      }
    } else if (sub === "approve" || sub === "revoke") {
      if (typeof flags["--revision"] !== "number") {
        throw new CliUsageError(`memory ${sub} requires --revision <n>`, usage, helpCmd);
      }
    } else if (sub === "edit") {
      if (flags["--new"] && positionals.length) throw new CliUsageError("memory edit --new does not accept an id", usage, helpCmd);
      if (!flags["--new"] && !positionals[0]) throw new CliUsageError("memory edit requires <id> or --new", usage, helpCmd);
      if (flags["--new"]) {
        if (typeof flags["--evidence"] !== "string") throw new CliUsageError("memory edit --new requires --evidence <seq,...>", usage, helpCmd);
        const seqs = flags["--evidence"].split(",").map(Number);
        if (!seqs.length || seqs.some(value => !Number.isSafeInteger(value) || value < 0)) throw new CliUsageError("--evidence must be comma-separated non-negative integers", usage, helpCmd);
      }
      if (typeof flags["--scope"] === "string") {
        try { JSON.parse(flags["--scope"]); } catch { throw new CliUsageError("--scope must be valid JSON", usage, helpCmd); }
      }
    }
    return;
  }

  if (cmd === "provider") {
    if (sub === "detect" && positionals[0]) {
      resolveProviderOrThrow(positionals[0], usage, helpCmd);
    } else if (sub === "enable") {
      const detected = Boolean(flags["--detected"]);
      const all = Boolean(flags["--all"]);
      if (detected && all) {
        throw new CliUsageError("--detected and --all are mutually exclusive", usage, helpCmd);
      }
      if (detected || all) {
        if (positionals.length > 0 || flags["--root"] !== undefined) {
          throw new CliUsageError("--detected/--all cannot be combined with a provider name or --root", usage, helpCmd);
        }
      } else {
        if (positionals.length !== 1) {
          throw new CliUsageError("provider enable requires --detected, --all, or <provider> [--root <path>]", usage, helpCmd);
        }
        resolveProviderOrThrow(positionals[0]!, usage, helpCmd);
      }
    } else if (sub === "disable") {
      resolveProviderOrThrow(positionals[0]!, usage, helpCmd);
    }
    return;
  }

  if (cmd === "index" && sub === "reconcile" && positionals[0]) {
    resolveProviderOrThrow(positionals[0], usage, helpCmd);
    return;
  }

  if (cmd === "trace") {
    if (sub === "export") {
      if (flags["--format"] !== undefined && flags["--to"] !== undefined) {
        throw new CliUsageError("cannot specify both --format and --to", usage, helpCmd);
      }
    } else if (sub === "convert") {
      if (typeof flags["--to"] !== "string") {
        throw new CliUsageError("trace convert requires --to <asp|usf|usf-jsonl|atif|sts>", usage, helpCmd);
      }
      if (flags["--out"] !== undefined && positionals.length > 1) {
        throw new CliUsageError(`trace convert: unexpected extra argument(s): ${positionals.slice(1).join(" ")}`, usage, helpCmd);
      }
      assertFileExists(positionals[0]!, "input trace");
    } else if (sub === "verify") {
      assertFileExists(positionals[0]!, "trace file");
    } else if (sub === "view") {
      if (flags["--out"] !== undefined && flags["--export-static"] !== undefined) {
        throw new CliUsageError("cannot specify both --out and --export-static", usage, helpCmd);
      }
      if (flags["--out"] === undefined && flags["--export-static"] === undefined) {
        throw new CliUsageError("trace view requires --out <out.html|dir>", usage, helpCmd);
      }
      for (const p of positionals) {
        assertFileExists(p, "trace file");
      }
    } else if (sub === "import") {
      if (flags["--as-session"] && flags["--session-id"]) {
        throw new CliUsageError("cannot specify both --as-session and --session-id", usage, helpCmd);
      }
      const sid = (flags["--as-session"] ?? flags["--session-id"]) as string | undefined;
      if (sid) assertHexSessionId(sid, "--as-session", usage, helpCmd);
      assertFileExists(positionals[0]!, "trace file");
    }
    return;
  }

  if (cmd === "remote") {
    if (sub === "validate-bind") {
      validateNetworkHost(positionals[0]!);
    } else if (sub === "query") {
      if (!flags["--sql"] && !flags["--sessionql"]) {
        throw new CliUsageError("remote query requires --sql <query> or --sessionql <query>", usage, helpCmd);
      }
      if (flags["--sql"] && flags["--sessionql"]) {
        throw new CliUsageError("cannot specify both --sql and --sessionql", usage, helpCmd);
      }
    }
    return;
  }

  if (cmd === "serve") {
    if (typeof flags["--bind"] === "string") {
      validateNetworkHost(flags["--bind"]);
    }
  }
}

async function runDaemonSubcommand(sub: string, home: string): Promise<unknown> {
  if (sub === "run") {
    const child = spawn(resolveDaemonBinary(), [], {
      stdio: "inherit",
      env: { ...process.env, SESDB_HOME: home },
    });
    await new Promise<void>((resolvePromise, reject) => {
      child.once("error", reject);
      child.once("exit", code => (code === 0 ? resolvePromise() : reject(new Error(`sesdbd exited with ${code}`))));
    });
    return undefined;
  }
  if (sub === "status") {
    const descriptor = await readDaemonDescriptor(home);
    if (!descriptor) {
      return { ok: true, state: "stopped", running: false, home };
    }
    try {
      const health = await new DaemonEngine(descriptor).local("/health");
      return {
        ok: true,
        state: "running",
        running: true,
        home,
        descriptor: { ...descriptor, token: "[redacted]" },
        health,
      };
    } catch {
      return {
        ok: true,
        state: "stale_descriptor",
        running: false,
        staleDescriptor: true,
        pid: descriptor.pid,
        home,
      };
    }
  }
  if (sub === "start") {
    const descriptor = await ensureDaemon({ home });
    return {
      ok: true,
      state: "running",
      running: true,
      home,
      baseUrl: descriptor.baseUrl,
      pid: descriptor.pid,
    };
  }
  if (sub === "stop") {
    const descriptor = await readDaemonDescriptor(home);
    if (!descriptor) {
      return { ok: true, state: "stopped", running: false, stopped: false, home };
    }
    await new DaemonEngine(descriptor).stop();
    return { ok: true, state: "stopped", running: false, stopped: true, home };
  }
  throw new CliUsageError(`unknown daemon subcommand: ${sub}`);
}

async function buildFallbackOverview(db: ConnectedSesdb, daemon: DaemonEngine): Promise<unknown> {
  const [health, indexStatus, providers, sessionsPage, memoriesRaw] = await Promise.all([
    daemon.local<Record<string, unknown>>("/health").catch(() => ({ ok: true })),
    daemon.local<Record<string, unknown>>("/index/status").catch(() => ({})),
    daemon.local<unknown>("/v1/providers/all").catch(() => daemon.local<unknown>("/providers").catch(() => [])),
    db.sessions({ limit: 5 }).catch(() => ({ items: [], generation: "0", builtThroughSeq: 0 })),
    daemon.local<unknown>("/memory").catch(() => []),
  ]);
  const approvedList = Array.isArray(memoriesRaw)
    ? memoriesRaw
    : memoriesRaw && typeof memoriesRaw === "object" && Array.isArray((memoriesRaw as { items?: unknown }).items)
      ? (memoriesRaw as { items: unknown[] }).items
      : [];
  const enabledProviders = Array.isArray(providers)
    ? providers.filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object" && (p as { enabled?: unknown }).enabled))
    : providers && typeof providers === "object" && Array.isArray((providers as { providers?: unknown }).providers)
      ? (providers as { providers: Array<Record<string, unknown>> }).providers.filter(p => Boolean(p.enabled))
      : [];
  const nextActions = enabledProviders.length === 0 ? nextActionsForEmptyReason("no_providers_enabled") : [];
  return {
    ok: true,
    health,
    index: indexStatus,
    enabledProviders: enabledProviders.length,
    recentSessions: sessionsPage.items,
    approvedMemoryCount: approvedList.length,
    asOf: {
      generation: String(sessionsPage.generation ?? 0),
      builtThroughSeq: sessionsPage.builtThroughSeq ?? 0,
    },
    ...(enabledProviders.length === 0 ? { emptyReason: "no_providers_enabled" } : {}),
    nextActions,
  };
}

function buildSearchPageOptions(flags: ParsedCommand["flags"], usage?: string, helpCmd?: string): LocalPageOptions {
  return {
    ...(typeof flags["--provider"] === "string"
      ? { provider: resolveProviderOrThrow(flags["--provider"], usage, helpCmd) }
      : {}),
    ...(typeof flags["--project"] === "string" ? { project: flags["--project"] } : {}),
    ...(typeof flags["--session"] === "string" ? { sessionId: flags["--session"] } : {}),
    ...(typeof flags["--from-ms"] === "number" ? { fromMs: flags["--from-ms"] } : {}),
    ...(typeof flags["--to-ms"] === "number" ? { toMs: flags["--to-ms"] } : {}),
    ...(typeof flags["--exclude-session"] === "string" ? { excludeSessionId: flags["--exclude-session"] } : {}),
    ...(typeof flags["--limit"] === "number" ? { limit: flags["--limit"] } : {}),
    ...(typeof flags["--cursor"] === "string" ? { cursor: flags["--cursor"] } : {}),
    ...(flags["--history"] ? { history: true } : {}),
    ...(flags["--exact"] ? { exact: true } : {}),
    ...(typeof flags["--freshness"] === "string" ? { freshness: flags["--freshness"] as "indexed" | "wait" } : {}),
    ...(typeof flags["--timeout-ms"] === "number" ? { timeoutMs: flags["--timeout-ms"] } : {}),
    ...(typeof flags["--mode"] === "string" ? { mode: flags["--mode"] as "lexical" | "hybrid" | "semantic" } : {}),
  };
}

function pickerItems(value: unknown): PickerItem[] {
  const object = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const rows = Array.isArray(object.items) ? object.items : Array.isArray(object.sessions) ? object.sessions : [];
  return rows.flatMap(row => {
    if (!row || typeof row !== "object") return [];
    const item = row as Record<string, unknown>;
    return typeof item.sessionId === "string" ? [{ ...item, sessionId: item.sessionId, text: String(item.searchText ?? item.snippet ?? item.text ?? "") } as PickerItem] : [];
  });
}

function resumeArgs({ flags, positionals }: ParsedCommand): string[] {
  // The registry has stripped global flags, validated values and normalized -o.
  const args: string[] = [];
  for (const [name, value] of Object.entries(flags)) {
    args.push(name === "--provider" ? "--to" : name);
    if (value !== true) args.push(String(value));
  }
  return [...args, "--", ...positionals];
}

async function previewResume(daemon: DaemonEngine, sessionId: string, provider: string | undefined) {
  return executeResumeCommand(provider ? [sessionId, "--to", provider, "--dry-run"] : ["--targets"], daemon);
}

function formatForCli(value: unknown, parsed: ParsedCommand): string {
  return formatOutput(value, {
    output: parsed.global.output,
    pretty: parsed.global.pretty,
    command: parsed.commandPath.join(" "),
    color: parsed.global.color,
    isTTY: process.stdout.isTTY,
    width: process.stdout.columns,
  });
}

function writeWithOptionalPager(text: string, parsed: ParsedCommand): void {
  const lines = text.split("\n").length;
  const rows = process.stdout.rows ?? 24;
  if (parsed.global.noPager || parsed.global.output !== "pretty" || !process.stdout.isTTY || lines <= Math.max(2, rows - 2)) {
    process.stdout.write(`${text}\n`);
    return;
  }
  const configured = process.env.PAGER?.trim();
  const parts = configured ? configured.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [] : ["less"];
  const command = parts.shift()?.replace(/^['"]|['"]$/g, "") ?? "less";
  const result = spawnSync(command, [...parts.map(part => part.replace(/^['"]|['"]$/g, "")), ...(configured ? [] : ["-FRX"])], {
    input: `${text}\n`,
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (result.error || result.status !== 0) process.stdout.write(`${text}\n`);
}

export async function executeCli(
  rawArgv: readonly string[],
  io: {
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
  } = {},
): Promise<number> {
  const writeOut = io.stdout ?? (text => { process.stdout.write(`${text}\n`); });
  const writeErr = io.stderr ?? (text => { process.stderr.write(`${text}\n`); });

  let debug = false;
  let usageHint: string | undefined;

  try {
    const parsed = parseCliArgv(rawArgv);
    const emit = (value: unknown): void => {
      const text = formatForCli(value, parsed);
      if (io.stdout) writeOut(text);
      else writeWithOptionalPager(text, parsed);
    };
    debug = parsed.global.debug;
    usageHint = parsed.spec?.usage;

    if (parsed.kind === "help") {
      writeOut(renderHelp(parsed.commandPath));
      return EXIT_CODE.OK;
    }

    if (parsed.kind === "version") {
      writeOut(
        formatOutput(
          {
            name: "@agent-session-protocol/sesdb",
            version: SESDB_CLI_VERSION,
            apiVersion: "sesdb.local/v1",
            recallApiVersion: "sesdb.recall/v1",
            queryApiVersion: "query.usl.dev/v1",
          },
          { output: parsed.global.output, pretty: parsed.global.pretty },
        ),
      );
      return EXIT_CODE.OK;
    }

    // Strict pre-daemon validation
    preValidateCommand(parsed);

    const home = effectiveHome(parsed.global.home);
    const [cmd, sub] = parsed.commandPath;
    const { flags, positionals } = parsed;
    const helpCmd = `sesdb ${parsed.commandPath.join(" ")} --help`;

    // -----------------------------------------------------------------------
    // 1. Offline / No-Daemon-Required Commands (never auto-start sesdbd)
    // -----------------------------------------------------------------------
    if (cmd === "daemon") {
      const result = await runDaemonSubcommand(sub!, home);
      if (result !== undefined) {
        emit(result);
      }
      return EXIT_CODE.OK;
    }

    const emitResume = (result: ResumeCommandResult): number => {
      if (!result.ok) writeErr(JSON.stringify(result));
      else if (result.printedCommand && parsed.global.output === "pretty") writeOut(result.printedCommand);
      else emit(result);
      return result.exitCode;
    };
    if (cmd === "resume") {
      if (flags["--to"] && flags["--provider"]) throw new CliUsageError("Choose either --to or --provider", usageHint, helpCmd);
      if (flags["--from-file"] && positionals.length) throw new CliUsageError("Choose either --from-file or a session ID", usageHint, helpCmd);
      if (flags["--targets"] || flags["--from-file"] || !positionals.length || !(flags["--to"] || flags["--provider"])) {
        const existing = flags["--targets"] ? await tryExistingDaemon(home) : undefined;
        return emitResume(await executeResumeCommand(resumeArgs(parsed), existing));
      }
      if (flags["--variant"] && flags["--variant"] !== "default") {
        throw new CliUsageError("--variant requires --from-file", usageHint, helpCmd);
      }
    }

    if (cmd === "service") {
      const result = await manageService({
        action: sub as ServiceAction,
        daemonHome: home,
        ...(typeof flags["--service-dir"] === "string" ? { serviceDir: flags["--service-dir"] } : {}),
        ...(typeof flags["--log-dir"] === "string" ? { logDir: flags["--log-dir"] } : {}),
        ...(typeof flags["--daemon-binary"] === "string" ? { daemonBinary: flags["--daemon-binary"] } : {}),
        ...(typeof flags["--platform"] === "string" ? { platform: flags["--platform"] as ServicePlatform } : {}),
        dryRun: Boolean(flags["--dry-run"]),
      });
      if (parsed.global.output === "pretty" && sub === "print-config") {
        if (io.stdout) writeOut(result.config);
        else writeWithOptionalPager(result.config, parsed);
      } else emit(result);
      return EXIT_CODE.OK;
    }

    if (cmd === "desktop" && !flags["--web-fallback"]) {
      const binary = resolveDesktopBinary();
      try {
        await new Promise<void>((resolvePromise, reject) => {
          const child = spawn(binary, [], { detached: true, stdio: "ignore" });
          child.once("error", reject);
          setTimeout(() => { child.unref(); resolvePromise(); }, 50);
        });
        emit({ ok: true, launched: true, binary, fallback: false });
        return EXIT_CODE.OK;
      } catch (error) {
        throw new CliUnsupportedError(`SESDB desktop is unavailable at ${binary}; use --web-fallback to open the console`, { binary, cause: error instanceof Error ? error.message : String(error) });
      }
    }

    if (cmd === "trace" && (sub === "convert" || sub === "verify" || (sub === "view" && !(flags["--session"] as string[] | undefined)?.length))) {
      let result: unknown;
      if (sub === "convert") {
        const outPath = (flags["--out"] as string | undefined) ?? positionals[1];
        const rawRes = await convertTraceFile({
          inputPath: positionals[0]!,
          from: (flags["--from"] as string | undefined) ?? "auto",
          to: parseTraceFormat(flags["--to"] as string, "--to"),
          profile: parseTraceProfile((flags["--profile"] as string | undefined) ?? "local"),
          outPath,
          singleJson: Boolean(flags["--single-json"]),
          sessionId: flags["--session"] as string | undefined,
        });
        result = outPath ? compactOutResult({ ...rawRes, format: rawRes.to }) : rawRes;
      } else if (sub === "verify") {
        const from = (flags["--from"] as string | undefined) ?? "auto";
        const verification = await verifyTraceFile(positionals[0]!, from === "auto" ? "auto" : parseTraceFormat(from, "--from"));
        emit(verification);
        return verification.ok ? EXIT_CODE.OK : EXIT_CODE.RUNTIME;
      } else {
        const outPath = (flags["--out"] ?? flags["--export-static"]) as string;
        result = await viewTrace({
          inputPaths: positionals,
          sessionIds: [],
          exportStaticPath: outPath,
          directoryMode: Boolean(flags["--dir"]),
          title: flags["--title"] as string | undefined,
        });
      }
      emit(result);
      return EXIT_CODE.OK;
    }

    if (cmd === "remote") {
      if (sub === "validate-bind") {
        const host = positionals[0]!;
        const result = { ok: true, host, networkClass: validateNetworkHost(host) };
        emit(result);
        return EXIT_CODE.OK;
      }
      const remoteUrl = (flags["--url"] as string | undefined) ?? process.env.SESDB_REMOTE_URL ?? "";
      const token = (flags["--token"] as string | undefined) ?? process.env.SESDB_REMOTE_TOKEN ?? "";
      if (!remoteUrl) throw new CliUsageError("remote command requires --url <url> or SESDB_REMOTE_URL", usageHint, helpCmd);
      if (!token) throw new CliUsageError("remote command requires --token <token> or SESDB_REMOTE_TOKEN", usageHint, helpCmd);
      const client = new RemoteSyncClient({ remoteUrl, token, home });
      let result: unknown;
      if (sub === "status") result = await client.status();
      else if (sub === "handshake") result = await client.handshake();
      else if (sub === "pull") {
        result = await client.pull(
          typeof flags["--from-seq"] === "number" ? flags["--from-seq"] : 0,
          { ...(typeof flags["--limit"] === "number" ? { limit: flags["--limit"] } : {}) },
        );
      } else if (sub === "query") {
        result = typeof flags["--sql"] === "string"
          ? await client.query({ kind: "sql", sql: flags["--sql"] })
          : await client.query({ kind: "sessionql", sessionql: flags["--sessionql"] as string });
      }
      emit(result);
      return EXIT_CODE.OK;
    }

    if (cmd === "serve") {
      const bind = (flags["--bind"] as string | undefined) ?? "127.0.0.1";
      const networkClass = validateNetworkHost(bind);
      throw new CliUnsupportedError(
        `sesdb serve (--bind ${bind} [${networkClass}]) is managed by sesdbd remote listener configuration; start sesdbd with remote config or use \`sesdb remote\`.`,
        { bind, networkClass },
        [{ command: "sesdb remote --help", reason: "Inspect multi-machine remote sync commands." }],
      );
    }

    // Read-only init (bare or --dry-run) and `provider detect` do NOT require daemon startup
    const isReadOnlyInit =
      cmd === "init" &&
      (Boolean(flags["--dry-run"]) || (!flags["--detected"] && !flags["--all"] && !flags["--providers"]));

    if (isReadOnlyInit) {
      const existingDaemon = await tryExistingDaemon(home);
      const initArgs: string[] = [];
      if (flags["--detected"]) initArgs.push("--detected");
      if (flags["--all"]) initArgs.push("--all");
      if (flags["--dry-run"]) initArgs.push("--dry-run");
      if (typeof flags["--providers"] === "string") initArgs.push("--providers", flags["--providers"]);
      const result = await runInitCommand(initArgs, existingDaemon);
      emit(result);
      return EXIT_CODE.OK;
    }

    if (cmd === "provider" && sub === "detect" && !positionals[0]) {
      const existingDaemon = await tryExistingDaemon(home);
      const result = await runProviderDetectCommand([], existingDaemon);
      emit(result);
      return EXIT_CODE.OK;
    }

    // -----------------------------------------------------------------------
    // 2. Daemon-Connected Commands
    // -----------------------------------------------------------------------
    // --home and SESDB_HOME select the database. Provider roots belong to
    // the daemon user's HOME, including when the database lives elsewhere.
    const db = await connectSesdb({
      home,
      // First-time indexing may span several GiB. Keep normal reads on the short deadline.
      ...(cmd === "init" ? { requestTimeoutMs: 30 * 60_000 } : {}),
      onAutoStart: () => writeErr("sesdb: auto-started local sesdbd"),
    });
    try {
      const daemon = db.engine instanceof DaemonEngine ? db.engine : undefined;
      const requireDaemon = (label: string): DaemonEngine => {
        if (!daemon) {
          throw new CliUnsupportedError(`${label} requires daemon transport`);
        }
        return daemon;
      };

      let syncDiagnostics: FastLaneDiagnostics | undefined;
      if (["recall", "search", "overview", "sql"].includes(cmd)) {
        const syncConfig = await loadAutoSyncConfiguration(home, Boolean(flags["--sync"]));
        if (syncConfig.enabled) {
          // Share the workbench's verified delta ingestion, receipt registry
          // and cursor. Raw appendBatch would replay old pages on every query.
          let bootstrap: Promise<{ csrfToken: string }> | undefined;
          syncDiagnostics = await runFastLaneSync({
            home,
            peers: syncConfig.peers,
            budgetMs: 1200, // leave headroom for process startup and local recall
            pullPeer: async (peer, signal) => {
              const local = requireDaemon("sync");
              bootstrap ??= local.local("/v1/ui/bootstrap", { signal, redirect: "error" });
              const { csrfToken } = await bootstrap;
              const page = await local.local<{ acceptedRecords: number }>("/v1/ui/remote/pull", {
                method: "POST", signal, redirect: "error",
                headers: { "X-Sesdb-Ui-Csrf": csrfToken },
                body: JSON.stringify({ url: peer.url, token: peer.token, limit: peer.limit ?? 500, timeoutMs: 850 }),
              });
              return page.acceptedRecords;
            },
          });
        }
      }

      let result: unknown;

      if (cmd === "init") {
        const d = requireDaemon("init");
        const initArgs: string[] = [];
        if (flags["--detected"]) initArgs.push("--detected");
        if (flags["--all"]) initArgs.push("--all");
        if (flags["--dry-run"]) initArgs.push("--dry-run");
        if (typeof flags["--providers"] === "string") initArgs.push("--providers", flags["--providers"]);
        result = await runInitCommand(initArgs, d);
      } else if (cmd === "overview") {
        const d = requireDaemon("overview");
        const analytics = new AnalyticsClient(d);
        try {
          result = await analytics.overview({
            ...(typeof flags["--provider"] === "string"
              ? { provider: resolveProviderOrThrow(flags["--provider"], usageHint, helpCmd) }
              : {}),
            ...(typeof flags["--project"] === "string" ? { project: flags["--project"] } : {}),
            ...(typeof flags["--from-ms"] === "number" ? { fromMs: flags["--from-ms"] } : {}),
            ...(typeof flags["--to-ms"] === "number" ? { toMs: flags["--to-ms"] } : {}),
            ...extractSelfFilter(flags),
          });
        } catch (err) {
          if (isRouteUnavailable(err) || (err instanceof Error && /HTTP 404/i.test(err.message))) {
            result = await buildFallbackOverview(db, d);
          } else {
            throw err;
          }
        }
      } else if (cmd === "recall") {
        const text = positionals.join(" ");
        const opts: RecallOptions = {
          ...buildSearchPageOptions(flags, usageHint, helpCmd),
          ...(typeof flags["--invoking-nonce"] === "string" ? { invokingNonce: flags["--invoking-nonce"] } : {}),
          ...(typeof flags["--max-hits-per-session"] === "number"
            ? { maxHitsPerSession: flags["--max-hits-per-session"] }
            : {}),
          ...(typeof flags["--max-snippet-chars"] === "number"
            ? { maxSnippetChars: flags["--max-snippet-chars"] }
            : {}),
        };
        result = await db.recall(text, opts);
      } else if (cmd === "search") {
        const text = positionals.join(" ");
        const opts = buildSearchPageOptions(flags, usageHint, helpCmd);
        result = daemon ? await db.searchPage(text, opts) : await db.search(text);
        if (flags["--interactive"]) {
          const action = await runInteractivePicker(pickerItems(result));
          if (action.type === "timeline") result = await db.timeline(action.item.sessionId, { limit: 100 });
          else if (action.type === "resume") result = { ...(await previewResume(requireDaemon("resume"), action.item.sessionId, typeof action.item.provider === "string" ? action.item.provider : undefined)), command: action.command };
          else if (action.type === "copy") {
            const copied = copySessionId(action.sessionId);
            result = { ok: true, sessionId: action.sessionId, copied };
          } else result = { ok: true, cancelled: true };
        }
      } else if (cmd === "pick") {
        const opts = buildSearchPageOptions(flags, usageHint, helpCmd);
        const page = await db.sessions(opts);
        const action = await runInteractivePicker(pickerItems(page), { initialQuery: positionals.join(" ") });
        if (action.type === "timeline") result = await db.timeline(action.item.sessionId, { limit: 100 });
        else if (action.type === "resume") result = { ...(await previewResume(requireDaemon("resume"), action.item.sessionId, typeof action.item.provider === "string" ? action.item.provider : undefined)), command: action.command };
        else if (action.type === "copy") {
          const copied = copySessionId(action.sessionId);
          result = { ok: true, sessionId: action.sessionId, copied };
        } else result = { ok: true, cancelled: true };
      } else if (cmd === "sessions") {
        const opts = buildSearchPageOptions(flags, usageHint, helpCmd);
        if (positionals[0] !== undefined && opts.limit === undefined) {
          opts.limit = Number(positionals[0]);
        }
        result = await db.sessions(opts);
      } else if (cmd === "timeline") {
        const opts = buildSearchPageOptions(flags, usageHint, helpCmd);
        result = await db.timeline(positionals[0]!, opts);
      } else if (cmd === "context") {
        result = await db.raw(positionals[0]!);
      } else if (cmd === "evidence") {
        result = await requireDaemon("evidence").local(`/evidence/${positionals[0]}`);
      } else if (cmd === "capabilities") {
        result = daemon ? await daemon.local("/capabilities") : await db.capabilities();
      } else if (cmd === "verify") {
        result = await db.engine.request("verify");
      } else if (cmd === "doctor") {
        result = {
          ok: true,
          stats: await db.engine.request("stats"),
          integrity: await db.engine.request("verify"),
          capabilities: await db.capabilities(),
          ...(daemon ? { index: await daemon.local("/index/status"), providers: await db.providerHealth() } : {}),
        };
      } else if (cmd === "console") {
        result = await requireDaemon("console").local<{ url: string }>("/browser-session", { method: "POST", redirect: "error" });
      } else if (cmd === "desktop") {
        const d = requireDaemon("desktop");
        const session = await d.local<{ url: string }>("/browser-session", { method: "POST", redirect: "error" });
        const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
        const args = process.platform === "win32" ? ["/c", "start", "", session.url] : [session.url];
        spawn(opener, args, { detached: true, stdio: "ignore" }).unref();
        result = { ok: true, launched: true, fallback: "console", ...session };
      } else if (cmd === "resume") {
        return emitResume(await executeResumeCommand(resumeArgs(parsed), requireDaemon("resume")));
      } else if (cmd === "query") {
        const sessionql = positionals.join(" ");
        const parameters: Record<string, unknown> = {};
        for (const raw of (flags["--param"] as string[] | undefined) ?? []) {
          const split = raw.indexOf("=");
          parameters[raw.slice(0, split)] = JSON.parse(raw.slice(split + 1));
        }
        const size = flags["--page-size"] as number | undefined;
        const cursor = flags["--cursor"] as string | undefined;
        const freshnessMode = (flags["--freshness"] as "indexed" | "wait" | undefined) ?? "indexed";
        const timeoutMs = (flags["--timeout-ms"] as number | undefined) ?? 10_000;
        result = await db.query({
          sessionql,
          parameters,
          includeExplain: Boolean(flags["--explain"]),
          ...(size !== undefined || cursor ? { page: { size: size ?? 100, ...(cursor ? { cursor } : {}) } } : {}),
          freshness: freshnessMode === "wait" ? { kind: "wait", timeoutMs } : { kind: "indexed" },
        });
      } else if (cmd === "sql") {
        const d = requireDaemon("sql");
        const sqlClient = new SqlSandboxClient(d);
        const params: Array<string | number | boolean | null> = [];
        const namedParams: Record<string, string | number | boolean | null> = {};
        for (const raw of (flags["--param"] as string[] | undefined) ?? []) {
          const p = parseSqlParamToken(raw);
          if (p.name) namedParams[p.name] = p.value;
          params.push(p.value);
        }
        const maxRows = (flags["--limit"] ?? flags["--max-rows"]) as number | undefined;
        const timeoutMs = flags["--timeout-ms"] as number | undefined;
        result = await sqlClient.query(positionals.join(" "), {
          ...(params.length ? { params } : {}),
          ...(Object.keys(namedParams).length ? { namedParams } : {}),
          ...(maxRows !== undefined ? { maxRows } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
      } else if (cmd === "batch") {
        const d = requireDaemon("batch");
        const sqlClient = new SqlSandboxClient(d);
        const rawJson = typeof flags["--file"] === "string"
          ? (flags["--file"] === "-" ? readFileSync(0, "utf8") : readFileSync(flags["--file"], "utf8"))
          : (flags["--queries"] as string);
        const queries = parseBatchPayload(rawJson);
        result = await sqlClient.batch(queries);
      } else if (cmd === "import" || (cmd === "trace" && sub === "import")) {
        if (cmd === "trace" && sub === "import") {
          writeErr("[deprecated] 'sesdb trace import' is deprecated; use 'sesdb import <file>' instead.");
        }
        const d = requireDaemon("import");
        const importArgs: string[] = [positionals[0]!];
        if (typeof flags["--provider"] === "string") importArgs.push("--provider", flags["--provider"]);
        const asSession = (flags["--as-session"] ?? flags["--session-id"]) as string | undefined;
        if (asSession) importArgs.push("--as-session", asSession);
        if (typeof flags["--from"] === "string") importArgs.push("--from", flags["--from"]);
        if (flags["--dry-run"]) importArgs.push("--dry-run");
        result = await runImportCommand(importArgs, d as C1DaemonTransport, { home, engine: db.engine });
      } else if (cmd === "trace") {
        if (sub === "export") {
          const format = parseTraceFormat(((flags["--format"] ?? flags["--to"]) as string | undefined) ?? "usf", flags["--format"] ? "--format" : "--to");
          const profile = parseTraceProfile((flags["--profile"] as string | undefined) ?? "local");
          const outPath = flags["--out"] as string | undefined;
          const rawRes = await exportSessionTrace({ db, engine: db.engine, sessionId: positionals[0]!, format, profile, outPath });
          result = outPath ? compactOutResult(rawRes) : rawRes;
        } else if (sub === "view") {
          const outPath = (flags["--out"] ?? flags["--export-static"]) as string;
          result = await viewTrace({
            db,
            engine: db.engine,
            inputPaths: positionals,
            sessionIds: (flags["--session"] as string[] | undefined) ?? [],
            exportStaticPath: outPath,
            directoryMode: Boolean(flags["--dir"]),
            title: flags["--title"] as string | undefined,
          });
        }
      } else if (cmd === "memory") {
        const d = requireDaemon("memory");
        if (sub === "list") result = await d.local("/memory");
        else if (sub === "candidates") result = await d.local("/memory/candidates");
        else if (sub === "get") result = await d.local(`/memory/${encodeURIComponent(positionals[0]!)}`);
        else if (sub === "propose") {
          const scope = JSON.parse(flags["--scope"] as string);
          const evidenceSeqs = (flags["--evidence"] as string).split(",").map(Number);
          result = await d.local("/memory/candidates", {
            method: "POST",
            body: JSON.stringify({ content: flags["--content"], scope, evidenceSeqs }),
          });
        } else if (sub === "approve" || sub === "revoke") {
          result = await d.local(`/memory/${encodeURIComponent(positionals[0]!)}/${sub}`, {
            method: "POST",
            body: JSON.stringify({ expectedRevision: flags["--revision"] }),
          });
        } else if (sub === "edit") {
          result = await editMemory({
            transport: d,
            ...(positionals[0] ? { id: positionals[0] } : {}),
            isNew: Boolean(flags["--new"]),
            ...(typeof flags["--evidence"] === "string" ? { evidence: flags["--evidence"].split(",").map(Number) } : {}),
            ...(typeof flags["--scope"] === "string" ? { scope: JSON.parse(flags["--scope"]) } : {}),
            ...(typeof flags["--content"] === "string" ? { content: flags["--content"] } : {}),
            approve: Boolean(flags["--approve"]),
          });
        } else if (sub === "import-markdown") {
          result = await importMemoryMarkdown({ transport: d, path: positionals[0]!, approve: Boolean(flags["--approve"]) });
        } else if (sub === "export-markdown") {
          const analytics = new AnalyticsClient(d);
          result = await analytics.exportMemoriesMarkdown({
            ...(typeof flags["--project"] === "string" ? { project: flags["--project"] } : {}),
            lang: (flags["--lang"] as "bilingual" | "zh" | "en" | undefined) ?? "bilingual",
            ...(typeof flags["--out"] === "string" ? { outputPath: flags["--out"] } : {}),
            splitFiles: Boolean(flags["--split"]),
          });
        }
      } else if (cmd === "provider") {
        const d = requireDaemon("provider");
        if (sub === "list") {
          try {
            result = await d.local("/v1/providers/all");
          } catch (err) {
            if (isRouteUnavailable(err)) result = await d.local("/providers");
            else throw err;
          }
        } else if (sub === "detect") {
          if (positionals[0]) {
            const p = resolveProviderOrThrow(positionals[0], usageHint, helpCmd);
            try {
              result = await d.local(`/v1/providers/discover-all?provider=${encodeURIComponent(p)}`);
            } catch (err) {
              if (isRouteUnavailable(err)) {
                result = await d.local(`/providers/discover?provider=${encodeURIComponent(p)}`);
              } else {
                throw err;
              }
            }
          } else {
            result = await runProviderDetectCommand([], d);
          }
        } else if (sub === "enable") {
          const enableArgs: string[] = [];
          if (flags["--detected"]) enableArgs.push("--detected");
          if (flags["--all"]) enableArgs.push("--all");
          if (positionals[0]) enableArgs.push(positionals[0]);
          if (typeof flags["--root"] === "string") enableArgs.push("--root", flags["--root"]);
          result = await runProviderEnableCommand(enableArgs, d);
        } else if (sub === "disable") {
          const p = resolveProviderOrThrow(positionals[0]!, usageHint, helpCmd);
          result = await d.local(`/providers/${encodeURIComponent(p)}/disable`, { method: "POST" });
        }
      } else if (cmd === "index") {
        const d = requireDaemon("index");
        if (sub === "status") result = await d.local("/index/status");
        else if (sub === "reconcile") {
          const p = positionals[0] ? resolveProviderOrThrow(positionals[0], usageHint, helpCmd) : undefined;
          result = await db.reconcile(p);
        } else if (sub === "rebuild") {
          result = await db.rebuildIndex();
        }
      } else if (cmd === "file-history") {
        const analytics = new AnalyticsClient(requireDaemon("file-history"));
        result = await analytics.fileHistory({
          path: positionals[0]!,
          ...(typeof flags["--provider"] === "string"
            ? { provider: resolveProviderOrThrow(flags["--provider"], usageHint, helpCmd) }
            : {}),
          ...(typeof flags["--project"] === "string" ? { project: flags["--project"] } : {}),
          ...(typeof flags["--from-ms"] === "number" ? { fromMs: flags["--from-ms"] } : {}),
          ...(typeof flags["--to-ms"] === "number" ? { toMs: flags["--to-ms"] } : {}),
          ...(typeof flags["--limit"] === "number" ? { limit: flags["--limit"] } : {}),
          ...extractSelfFilter(flags),
        });
      } else if (cmd === "failures") {
        const analytics = new AnalyticsClient(requireDaemon("failures"));
        result = await analytics.failures({
          ...(typeof flags["--provider"] === "string"
            ? { provider: resolveProviderOrThrow(flags["--provider"], usageHint, helpCmd) }
            : {}),
          ...(typeof flags["--project"] === "string" ? { project: flags["--project"] } : {}),
          ...(typeof flags["--session"] === "string" ? { sessionId: flags["--session"] } : {}),
          ...(typeof flags["--tool"] === "string" ? { toolName: flags["--tool"] } : {}),
          ...(typeof flags["--from-ms"] === "number" ? { fromMs: flags["--from-ms"] } : {}),
          ...(typeof flags["--to-ms"] === "number" ? { toMs: flags["--to-ms"] } : {}),
          ...(typeof flags["--limit"] === "number" ? { limit: flags["--limit"] } : {}),
          ...(typeof flags["--context"] === "number" ? { contextWindow: flags["--context"] } : {}),
          ...extractSelfFilter(flags),
        });
      } else if (cmd === "recap") {
        const analytics = new AnalyticsClient(requireDaemon("recap"));
        result = await analytics.recap({
          ...(typeof flags["--days"] === "number" ? { days: flags["--days"] } : {}),
          ...(typeof flags["--provider"] === "string"
            ? { provider: resolveProviderOrThrow(flags["--provider"], usageHint, helpCmd) }
            : {}),
          ...(typeof flags["--project"] === "string" ? { project: flags["--project"] } : {}),
          ...(typeof flags["--from-ms"] === "number" ? { fromMs: flags["--from-ms"] } : {}),
          ...(typeof flags["--to-ms"] === "number" ? { toMs: flags["--to-ms"] } : {}),
          ...(typeof flags["--limit"] === "number" ? { recentSessionsLimit: flags["--limit"] } : {}),
          ...extractSelfFilter(flags),
        });
      } else {
        throw new CliUsageError(`unsupported command: ${parsed.commandPath.join(" ")}`);
      }

      emit(attachSyncDiagnostics(result, syncDiagnostics));
      return EXIT_CODE.OK;
    } finally {
      await db.engine.close();
    }
  } catch (error) {
    const { exitCode, envelope } = formatErrorEnvelope(error, { debug, usage: usageHint });
    writeErr(JSON.stringify(envelope));
    return exitCode;
  }
}

function isDirectCliExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectCliExecution()) {
  executeCli(process.argv.slice(2)).then(code => {
    if (code !== 0) process.exitCode = code;
  });
}
