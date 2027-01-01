/**
 * Single source of truth for the unified `sesdb` CLI command tree,
 * pre-daemon argument parser/validator, help text generator, output
 * formatter, and unified exit-code / error envelope mapping (`0..6`).
 */

import { EngineUnavailableError, SesdbRpcError } from "./engine.js";
import { SessionQLError } from "./query.js";
import { SqlSandboxError } from "./sql-client.js";
import { NetworkPolicyError } from "./remote-client.js";
import { formatPretty, type ColorMode, type PrettyOptions } from "./tui-format.js";

export const SESDB_CLI_VERSION = "0.4.0-alpha.0";

export const EXIT_CODE = Object.freeze({
  OK: 0,
  RUNTIME: 1,
  USAGE: 2,
  UNAVAILABLE: 3,
  NOT_FOUND: 4,
  PERMISSION: 5,
  UNSUPPORTED: 6,
} as const);

export type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];
export type OutputMode = "json" | "ndjson" | "table" | "pretty";

export interface NextAction {
  readonly command: string;
  readonly reason: string;
}

export interface CliErrorEnvelope {
  readonly ok: false;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
    readonly details: Record<string, unknown>;
    readonly nextActions: NextAction[];
  };
}

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;
  readonly nextActions: NextAction[];

  constructor(
    code: string,
    message: string,
    exitCode: ExitCode,
    options: {
      retryable?: boolean;
      details?: Record<string, unknown>;
      nextActions?: NextAction[];
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
    this.retryable = options.retryable ?? false;
    this.details = options.details ?? {};
    this.nextActions = options.nextActions ?? [];
  }
}

export class CliUsageError extends CliError {
  constructor(message: string, usage?: string, commandHelp?: string) {
    super("invalid_usage", message, EXIT_CODE.USAGE, {
      details: usage ? { usage } : {},
      nextActions: commandHelp
        ? [{ command: commandHelp, reason: "Inspect command usage and supported options." }]
        : [{ command: "sesdb --help", reason: "List all available commands and global flags." }],
    });
    this.name = "CliUsageError";
  }
}

export class CliNotFoundError extends CliError {
  constructor(message: string, details: Record<string, unknown> = {}, nextActions: NextAction[] = []) {
    super("not_found", message, EXIT_CODE.NOT_FOUND, { details, nextActions });
    this.name = "CliNotFoundError";
  }
}

export class CliPermissionError extends CliError {
  constructor(message: string, details: Record<string, unknown> = {}, nextActions: NextAction[] = []) {
    super("permission_denied", message, EXIT_CODE.PERMISSION, { details, nextActions });
    this.name = "CliPermissionError";
  }
}

export class CliUnsupportedError extends CliError {
  constructor(message: string, details: Record<string, unknown> = {}, nextActions: NextAction[] = []) {
    super("unsupported_capability", message, EXIT_CODE.UNSUPPORTED, { details, nextActions });
    this.name = "CliUnsupportedError";
  }
}

export type FlagValueType = "boolean" | "string" | "integer" | "enum";

export interface FlagSpec {
  readonly name: string; // e.g. "--limit"
  readonly short?: string; // e.g. "-h"
  readonly type: FlagValueType;
  readonly values?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly repeatable?: boolean;
  readonly deprecated?: boolean;
  readonly description: string;
}

export interface CommandSpec {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly summary: string;
  readonly usage: string;
  readonly description?: string;
  readonly flags?: readonly FlagSpec[];
  readonly minPositionals?: number;
  readonly maxPositionals?: number; // undefined = unlimited
  readonly joinPositionals?: boolean;
  readonly subcommands?: readonly CommandSpec[];
  readonly hidden?: boolean;
  readonly deprecated?: boolean;
  readonly examples?: readonly string[];
}

export const GLOBAL_FLAGS: readonly FlagSpec[] = Object.freeze([
  { name: "--home", type: "string", description: "Override SESDB_HOME directory" },
  { name: "--output", type: "enum", values: ["json", "ndjson", "table", "pretty"], description: "Output format (default: json; pretty is human ANSI/TUI)" },
  { name: "--human", short: "-H", type: "boolean", description: "Alias for --output pretty" },
  { name: "--color", type: "enum", values: ["auto", "always", "never"], description: "ANSI color policy (respects NO_COLOR/FORCE_COLOR)" },
  { name: "--no-pager", type: "boolean", description: "Disable automatic $PAGER for long interactive output" },
  { name: "--pretty", type: "boolean", description: "Pretty-print JSON output" },
  { name: "--debug", type: "boolean", description: "Include error stack/cause details on stderr" },
  { name: "--help", short: "-h", type: "boolean", description: "Show help without starting daemon" },
  { name: "--version", short: "-V", type: "boolean", description: "Print CLI and API versions" },
]);

const SHARED_SEARCH_FLAGS: readonly FlagSpec[] = Object.freeze([
  { name: "--provider", type: "string", description: "Filter by canonical harness provider (18 harnesses)" },
  { name: "--project", type: "string", description: "Filter by project path or name" },
  { name: "--session", type: "string", description: "Filter by 64-hex session ID" },
  { name: "--from-ms", type: "integer", min: 0, description: "Lower timestamp bound (epoch ms, inclusive)" },
  { name: "--to-ms", type: "integer", min: 0, description: "Upper timestamp bound (epoch ms, exclusive)" },
  { name: "--exclude-session", type: "string", description: "Exclude a session ID (defaults to SESDB_CURRENT_SESSION_ID in recall)" },
  { name: "--limit", type: "integer", min: 1, max: 1000, description: "Maximum number of results to return" },
  { name: "--exact", type: "boolean", description: "Match exact contiguous phrase instead of default AND terms" },
  { name: "--freshness", type: "enum", values: ["indexed", "wait"], description: "Freshness mode: indexed (default) or wait" },
  { name: "--timeout-ms", type: "integer", min: 0, max: 10000, description: "Max wait timeout in ms when --freshness wait" },
  { name: "--cursor", type: "string", description: "Pagination cursor from a prior response" },
  { name: "--mode", type: "enum", values: ["lexical", "hybrid", "semantic"], description: "Local ranking mode (hybrid/semantic are deterministic and offline)" },
]);

const ANALYTICS_FILTER_FLAGS: readonly FlagSpec[] = Object.freeze([
  { name: "--provider", type: "string", description: "Filter by canonical harness provider" },
  { name: "--project", type: "string", description: "Filter by project path or name" },
  { name: "--from-ms", type: "integer", min: 0, description: "Lower timestamp bound (epoch ms)" },
  { name: "--to-ms", type: "integer", min: 0, description: "Upper timestamp bound (epoch ms)" },
  { name: "--exclude-self", type: "boolean", description: "Exclude invoking session from results" },
  { name: "--exclude-session", type: "string", description: "Exclude a specific session ID" },
  { name: "--invoking-session", type: "string", description: "Explicit invoking session ID for self-filtering" },
  { name: "--invoking-nonce", type: "string", description: "Unique nonce for self-session resolution" },
]);

const TRACE_FORMAT_VALUES = ["asp", "usf", "usf-jsonl", "atif", "sts"] as const;
const TRACE_FROM_VALUES = ["auto", "asp", "usf", "usf-jsonl", "atif", "sts"] as const;
const TRACE_PROFILE_VALUES = ["local", "published"] as const;
const SYNC_FLAG: FlagSpec = { name: "--sync", type: "boolean", description: "Try remote delta pulls with a 1500ms fail-open budget before querying" };
const SERVICE_FLAGS: readonly FlagSpec[] = [
  { name: "--dry-run", type: "boolean", description: "Print planned unit and commands without touching the host" },
  { name: "--service-dir", type: "string", description: "Override LaunchAgent/systemd user unit directory" },
  { name: "--log-dir", type: "string", description: "Override owner-only (0700) daemon log directory" },
  { name: "--daemon-binary", type: "string", description: "Explicit precompiled sesdbd path" },
  { name: "--platform", type: "enum", values: ["darwin", "linux"], description: "Unit format override (mainly for tests/cross-install)" },
];

export const CLI_REGISTRY: readonly CommandSpec[] = Object.freeze([
  {
    name: "init",
    summary: "Inspect detected harnesses (read-only) or opt in and build the index",
    usage: "sesdb init [--detected | --all | --providers <a,b>] [--dry-run]",
    description: "Bare `sesdb init` is strictly read-only (contentRead: false). Pass --detected, --all, or --providers to explicitly opt in and reconcile in one command.",
    flags: [
      { name: "--detected", type: "boolean", description: "Enable all locally detected harnesses and build index" },
      { name: "--all", type: "boolean", description: "Enable all 18 harnesses and build index" },
      { name: "--providers", type: "string", description: "Comma-separated list of harnesses to enable" },
      { name: "--dry-run", type: "boolean", description: "Preview planned providers without writing config or indexing" },
      { name: "--reconcile", type: "boolean", deprecated: true, description: "Compatible no-op: enable modes now reconcile automatically" },
    ],
    minPositionals: 0,
    maxPositionals: 0,
    examples: [
      "sesdb init",
      "sesdb init --detected --dry-run",
      "sesdb init --detected",
    ],
  },
  {
    name: "overview",
    summary: "Compact health, provider, session, and durable memory summary",
    usage: "sesdb overview [--provider P] [--project X] [--from-ms N] [--to-ms N] [--exclude-self] [--exclude-session ID]",
    flags: [...ANALYTICS_FILTER_FLAGS, SYNC_FLAG],
    minPositionals: 0,
    maxPositionals: 0,
    examples: ["sesdb overview", "sesdb overview --project /path/to/repo"],
  },
  {
    name: "recall",
    summary: "One-call bounded retrieval combining event hits, session summaries, and approved memories",
    usage: "sesdb recall <text> [--provider P] [--project X] [--session ID] [--from-ms N] [--to-ms N] [--exclude-session ID] [--limit N] [--exact] [--freshness indexed|wait] [--timeout-ms N] [--cursor TOKEN]",
    description: "Preferred single-call retrieval entrypoint for agents (sesdb.recall/v1). Defaults to AND terms across normalized text (use --exact for contiguous phrase), bounded to 8 sessions x 3 hits x 240 chars, approved active memories only.",
    flags: [
      ...SHARED_SEARCH_FLAGS,
      SYNC_FLAG,
      { name: "--invoking-nonce", type: "string", description: "Invoking turn nonce for self-contamination filtering" },
      { name: "--max-hits-per-session", type: "integer", min: 1, max: 20, description: "Max snippet hits per session (default: 3)" },
      { name: "--max-snippet-chars", type: "integer", min: 32, max: 2000, description: "Max characters per snippet (default: 240)" },
    ],
    minPositionals: 1,
    joinPositionals: true,
    examples: [
      'sesdb recall "auth token refresh" --exclude-session "$SESDB_CURRENT_SESSION_ID"',
      'sesdb recall "SQLite 死锁" --exact --limit 5',
    ],
  },
  {
    name: "search",
    summary: "Paginated event-level full-text search (default limit 20)",
    usage: "sesdb search <text> [--provider P] [--project X] [--session ID] [--from-ms N] [--to-ms N] [--exclude-session ID] [--limit N] [--exact] [--freshness indexed|wait] [--timeout-ms N] [--cursor TOKEN] [--history]",
    flags: [
      ...SHARED_SEARCH_FLAGS,
      SYNC_FLAG,
      { name: "--history", type: "boolean", description: "Include inactive/superseded/reverted branch history" },
      { name: "--interactive", short: "-i", type: "boolean", description: "Open the zero-dependency interactive fuzzy picker" },
    ],
    minPositionals: 1,
    joinPositionals: true,
    examples: [
      'sesdb search "SQLite 死锁" --limit 20',
      'sesdb search "auth" --provider codex --freshness wait',
    ],
  },
  {
    name: "sessions",
    summary: "List indexed sessions with filters",
    usage: "sesdb sessions [--provider P] [--project X] [--session ID] [--from-ms N] [--to-ms N] [--limit N] [--freshness indexed|wait] [--timeout-ms N] [--cursor TOKEN]",
    flags: [
      { name: "--provider", type: "string", description: "Filter by canonical harness provider" },
      { name: "--project", type: "string", description: "Filter by project path or name" },
      { name: "--session", type: "string", description: "Filter by 64-hex session ID" },
      { name: "--from-ms", type: "integer", min: 0, description: "Lower lastUpdatedAtMs bound" },
      { name: "--to-ms", type: "integer", min: 0, description: "Upper lastUpdatedAtMs bound" },
      { name: "--limit", type: "integer", min: 1, max: 1000, description: "Maximum sessions per page (default: 100)" },
      { name: "--freshness", type: "enum", values: ["indexed", "wait"], description: "Freshness mode" },
      { name: "--timeout-ms", type: "integer", min: 0, max: 10000, description: "Max wait timeout in ms" },
      { name: "--cursor", type: "string", description: "Pagination cursor" },
    ],
    minPositionals: 0,
    maxPositionals: 1,
  },
  {
    name: "timeline",
    summary: "Inspect chronological events for one session",
    usage: "sesdb timeline <session-id> [--from-ms N] [--to-ms N] [--history] [--limit N] [--freshness indexed|wait] [--timeout-ms N] [--cursor TOKEN]",
    flags: [
      { name: "--from-ms", type: "integer", min: 0, description: "Lower timestamp bound (epoch ms)" },
      { name: "--to-ms", type: "integer", min: 0, description: "Upper timestamp bound (epoch ms)" },
      { name: "--history", type: "boolean", description: "Include inactive/reverted history" },
      { name: "--limit", type: "integer", min: 1, max: 1000, description: "Maximum events to return (default: 100)" },
      { name: "--freshness", type: "enum", values: ["indexed", "wait"], description: "Freshness mode" },
      { name: "--timeout-ms", type: "integer", min: 0, max: 10000, description: "Max wait timeout in ms" },
      { name: "--cursor", type: "string", description: "Pagination cursor" },
    ],
    minPositionals: 1,
    maxPositionals: 1,
  },
  {
    name: "context",
    summary: "Read raw stored evidence/canonical records for a session (debugging)",
    usage: "sesdb context <session-id>",
    minPositionals: 1,
    maxPositionals: 1,
  },
  {
    name: "evidence",
    summary: "Inspect an immutable native evidence frame by sequence number",
    usage: "sesdb evidence <seq>",
    minPositionals: 1,
    maxPositionals: 1,
  },
  {
    name: "memory",
    summary: "Read, propose, approve, revoke, or export durable memories",
    usage: "sesdb memory <list|candidates|get|propose|approve|revoke|export-markdown>",
    subcommands: [
      {
        name: "list",
        summary: "List approved active durable memories",
        usage: "sesdb memory list",
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "candidates",
        summary: "List pending candidate memories awaiting approval",
        usage: "sesdb memory candidates",
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "get",
        summary: "Get a single durable memory record by ID",
        usage: "sesdb memory get <id>",
        minPositionals: 1,
        maxPositionals: 1,
      },
      {
        name: "propose",
        summary: "Propose a new evidence-linked memory candidate",
        usage: "sesdb memory propose --content <text> --scope <json> --evidence <seq,...>",
        flags: [
          { name: "--content", type: "string", description: "Memory statement text" },
          { name: "--scope", type: "string", description: "Structured JSON scope object" },
          { name: "--evidence", type: "string", description: "Comma-separated non-negative evidence sequence numbers" },
        ],
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "approve",
        summary: "Approve a candidate memory at an explicit revision",
        usage: "sesdb memory approve <id> --revision <n>",
        flags: [{ name: "--revision", type: "integer", min: 0, description: "Expected revision number" }],
        minPositionals: 1,
        maxPositionals: 1,
      },
      {
        name: "revoke",
        summary: "Revoke an existing memory at an explicit revision",
        usage: "sesdb memory revoke <id> --revision <n>",
        flags: [{ name: "--revision", type: "integer", min: 0, description: "Expected revision number" }],
        minPositionals: 1,
        maxPositionals: 1,
      },
      {
        name: "edit",
        summary: "Edit a memory as YAML-frontmatter Markdown in $VISUAL/$EDITOR",
        usage: "sesdb memory edit <id> | sesdb memory edit --new --evidence <seq,...> [--approve]",
        flags: [
          { name: "--new", type: "boolean", description: "Create a new candidate instead of loading an existing ID" },
          { name: "--evidence", type: "string", description: "Required evidence sequence numbers for --new" },
          { name: "--scope", type: "string", description: "Optional JSON scope (default: {})" },
          { name: "--content", type: "string", description: "Optional initial Markdown body" },
          { name: "--approve", type: "boolean", description: "Approve the resulting revision after validation" },
        ],
        minPositionals: 0,
        maxPositionals: 1,
      },
      {
        name: "import-markdown",
        summary: "Validate and import YAML-frontmatter memory Markdown from a file or directory",
        usage: "sesdb memory import-markdown <file_or_dir> [--approve]",
        flags: [{ name: "--approve", type: "boolean", description: "Approve imported revisions after evidence validation" }],
        minPositionals: 1,
        maxPositionals: 1,
      },
      {
        name: "export-markdown",
        summary: "Export approved durable memories to bilingual Markdown",
        usage: "sesdb memory export-markdown [--project <proj>] [--lang bilingual|zh|en] [--out <path>] [--split]",
        flags: [
          { name: "--project", type: "string", description: "Filter memories by project scope" },
          { name: "--lang", type: "enum", values: ["bilingual", "zh", "en"], description: "Output language template (default: bilingual)" },
          { name: "--out", type: "string", description: "Write Markdown output to path" },
          { name: "--split", type: "boolean", description: "Write one Markdown file per memory plus INDEX.md" },
        ],
        minPositionals: 0,
        maxPositionals: 0,
      },
    ],
  },
  {
    name: "import",
    summary: "Import a native harness session or standard exchange trace (ASP/USF/ATIF/STS)",
    usage: "sesdb import <file> [--provider P] [--as-session <64hex>] [--from auto|asp|usf|usf-jsonl|atif|sts] [--dry-run]",
    description: "Auto-detects ASP Bundle v2, USF v1 JSON/JSONL, Harbor ATIF 1.8, HF STS, and all 18 native harness formats. Exchange traces are persisted as paired 0xF0 evidence + 0xF1 canonical events.",
    flags: [
      { name: "--provider", type: "string", description: "Explicit canonical harness provider" },
      { name: "--as-session", type: "string", description: "Override target 64-hex SESDB session ID" },
      { name: "--from", type: "enum", values: TRACE_FROM_VALUES, description: "Force exchange format detection (default: auto)" },
      { name: "--dry-run", type: "boolean", description: "Parse and preview without writing to the store" },
    ],
    minPositionals: 1,
    maxPositionals: 1,
  },
  {
    name: "query",
    summary: "Execute a parameterized SessionQL query",
    usage: "sesdb query <sessionql> [--param name=json]... [--page-size N] [--cursor TOKEN] [--freshness indexed|wait] [--timeout-ms N] [--explain]",
    flags: [
      { name: "--param", type: "string", repeatable: true, description: "Bind a SessionQL parameter as name=<json>" },
      { name: "--page-size", type: "integer", min: 1, max: 1000, description: "Page size (1..1000)" },
      { name: "--cursor", type: "string", description: "Pagination cursor" },
      { name: "--freshness", type: "enum", values: ["indexed", "wait"], description: "Freshness mode" },
      { name: "--timeout-ms", type: "integer", min: 0, max: 10000, description: "Wait timeout in ms" },
      { name: "--explain", type: "boolean", description: "Include normalized plan and physical explain" },
    ],
    minPositionals: 1,
    joinPositionals: true,
  },
  {
    name: "sql",
    summary: "Execute a read-only SQL query through the 4-layer C-authorizer sandbox",
    usage: "sesdb sql <select-sql> [--param value|name=json]... [--limit N] [--timeout-ms N]",
    flags: [
      { name: "--param", type: "string", repeatable: true, description: "Bind a JSON scalar parameter (or name=<json>)" },
      { name: "--limit", type: "integer", min: 1, max: 10000, description: "Maximum rows returned (alias: --max-rows)" },
      { name: "--max-rows", type: "integer", min: 1, max: 10000, deprecated: true, description: "Compatible alias for --limit" },
      { name: "--timeout-ms", type: "integer", min: 1, max: 10000, description: "Query execution timeout in ms" },
      SYNC_FLAG,
    ],
    minPositionals: 1,
    joinPositionals: true,
  },
  {
    name: "batch",
    summary: "Execute multiple read-only queries in one daemon round-trip",
    usage: "sesdb batch --file <json-file|->",
    flags: [
      { name: "--file", type: "string", description: "Path to JSON batch file, or '-' to read from stdin" },
      { name: "--queries", type: "string", deprecated: true, description: "Compatible inline JSON array of subqueries" },
    ],
    minPositionals: 0,
    maxPositionals: 0,
  },
  {
    name: "trace",
    summary: "Export, convert, verify, or build an offline viewer for 4-format session traces",
    usage: "sesdb trace <export|convert|verify|view>",
    subcommands: [
      {
        name: "export",
        summary: "Export an indexed SESDB session to ASP, USF, USF-JSONL, ATIF, or STS",
        usage: "sesdb trace export <session-id> [--format asp|usf|usf-jsonl|atif|sts] [--profile local|published] [--out <file>]",
        flags: [
          { name: "--format", type: "enum", values: TRACE_FORMAT_VALUES, description: "Target exchange format (default: usf)" },
          { name: "--to", type: "enum", values: TRACE_FORMAT_VALUES, deprecated: true, description: "Compatible alias for --format" },
          { name: "--profile", type: "enum", values: TRACE_PROFILE_VALUES, description: "Privacy profile: local (default) or published" },
          { name: "--out", type: "string", description: "Write trace and print compact metadata. Overwrites the target file if it exists" },
        ],
        minPositionals: 1,
        maxPositionals: 1,
      },
      {
        name: "convert",
        summary: "Convert a trace file offline between ASP, USF, USF-JSONL, ATIF, and STS",
        usage: "sesdb trace convert <input> --to <asp|usf|usf-jsonl|atif|sts> [--from auto|...] [--profile local|published] [--out <file>] [--single-json]",
        flags: [
          { name: "--to", type: "enum", values: TRACE_FORMAT_VALUES, description: "Target exchange format (required)" },
          { name: "--from", type: "string", description: "Source format: auto (default), asp, usf, usf-jsonl, atif, sts, or native adapter" },
          { name: "--profile", type: "enum", values: TRACE_PROFILE_VALUES, description: "Privacy profile: local (default) or published" },
          { name: "--out", type: "string", description: "Write output and return compact metadata. Overwrites the target file if it exists" },
          { name: "--single-json", type: "boolean", description: "Emit single-JSON STS dataset variant" },
          { name: "--session", type: "string", description: "Explicit session ID for native adapter conversion" },
        ],
        minPositionals: 1,
        maxPositionals: 2,
      },
      {
        name: "verify",
        summary: "Verify integrity digests and structural invariants of an exchange trace file",
        usage: "sesdb trace verify <input> [--from auto|asp|usf|usf-jsonl|atif|sts]",
        flags: [
          { name: "--from", type: "enum", values: TRACE_FROM_VALUES, description: "Format override (default: auto)" },
        ],
        minPositionals: 1,
        maxPositionals: 1,
      },
      {
        name: "view",
        summary: "Build a zero-CDN standalone offline HTML trace viewer",
        usage: "sesdb trace view [files...] [--session <id>]... --out <out.html|dir> [--dir] [--title <text>]",
        flags: [
          { name: "--out", type: "string", description: "Write HTML to a file or directory. Overwrites existing target files" },
          { name: "--export-static", type: "string", deprecated: true, description: "Compatible alias for --out" },
          { name: "--session", type: "string", repeatable: true, description: "Include an online SESDB session ID (repeatable)" },
          { name: "--dir", type: "boolean", description: "Write a directory bundle (index.html + manifest.json)" },
          { name: "--title", type: "string", description: "Document title for the static viewer" },
        ],
        minPositionals: 0,
      },
      {
        name: "import",
        summary: "Deprecated alias for `sesdb import <file>`",
        usage: "sesdb trace import <file> [--from auto|asp|usf|usf-jsonl|atif|sts] [--as-session <64hex>] [--provider P] [--dry-run]",
        deprecated: true,
        hidden: true,
        flags: [
          { name: "--from", type: "enum", values: TRACE_FROM_VALUES, description: "Source exchange format (default: auto)" },
          { name: "--as-session", type: "string", description: "Override target 64-hex SESDB session ID" },
          { name: "--session-id", type: "string", deprecated: true, description: "Compatible alias for --as-session" },
          { name: "--provider", type: "string", description: "Explicit canonical harness provider" },
          { name: "--dry-run", type: "boolean", description: "Preview without writing" },
        ],
        minPositionals: 1,
        maxPositionals: 1,
      },
    ],
  },
  {
    name: "provider",
    summary: "Detect, list, enable, or disable the 18 coding-agent harnesses",
    usage: "sesdb provider <detect|list|enable|disable>",
    subcommands: [
      {
        name: "detect",
        aliases: ["discover"],
        summary: "Metadata-only probe of all 18 local harnesses (contentRead: false)",
        usage: "sesdb provider detect",
        flags: [
          { name: "--json", type: "boolean", deprecated: true, description: "Compatible no-op (JSON is default)" },
        ],
        minPositionals: 0,
        maxPositionals: 1,
      },
      {
        name: "list",
        summary: "List configured harnesses and health status",
        usage: "sesdb provider list",
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "enable",
        summary: "Explicitly enable one harness, --detected, or --all",
        usage: "sesdb provider enable (--detected | --all | <provider> [--root <path>])",
        flags: [
          { name: "--detected", type: "boolean", description: "Enable all locally detected harnesses" },
          { name: "--all", type: "boolean", description: "Enable all 18 harnesses" },
          { name: "--root", type: "string", description: "Custom root directory for a single provider" },
        ],
        minPositionals: 0,
        maxPositionals: 1,
      },
      {
        name: "disable",
        summary: "Disable ingestion for a harness",
        usage: "sesdb provider disable <provider>",
        minPositionals: 1,
        maxPositionals: 1,
      },
    ],
  },
  {
    name: "index",
    summary: "Inspect, reconcile, or rebuild the local SQLite/FTS5 index",
    usage: "sesdb index <status|reconcile|rebuild>",
    subcommands: [
      {
        name: "status",
        summary: "Show index watermarks, generation, and health",
        usage: "sesdb index status",
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "reconcile",
        summary: "Incrementally ingest and index enabled providers",
        usage: "sesdb index reconcile [provider]",
        minPositionals: 0,
        maxPositionals: 1,
      },
      {
        name: "rebuild",
        summary: "Rebuild the SQLite sidecar index from the immutable USL log",
        usage: "sesdb index rebuild",
        minPositionals: 0,
        maxPositionals: 0,
      },
    ],
  },
  {
    name: "daemon",
    summary: "Inspect or control the local sesdbd background daemon",
    usage: "sesdb daemon <status|start|stop|run>",
    subcommands: [
      {
        name: "status",
        summary: "Report daemon state (running, stopped, or stale_descriptor) with exit 0",
        usage: "sesdb daemon status",
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "start",
        summary: "Ensure the local daemon is started and healthy",
        usage: "sesdb daemon start",
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "stop",
        summary: "Stop the running local daemon",
        usage: "sesdb daemon stop",
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "run",
        summary: "Run sesdbd in the foreground",
        usage: "sesdb daemon run",
        minPositionals: 0,
        maxPositionals: 0,
      },
    ],
  },
  {
    name: "file-history",
    summary: "Trace cross-session edits and tool touches for a file path or suffix",
    usage: "sesdb file-history <path> [--provider P] [--project X] [--from-ms N] [--to-ms N] [--limit N] [--exclude-self]",
    flags: [
      ...ANALYTICS_FILTER_FLAGS,
      { name: "--limit", type: "integer", min: 1, max: 1000, description: "Maximum matches to return" },
    ],
    minPositionals: 1,
    maxPositionals: 1,
  },
  {
    name: "failures",
    summary: "List recent tool errors, failed commands, and non-zero exits",
    usage: "sesdb failures [--provider P] [--project X] [--session ID] [--tool NAME] [--from-ms N] [--to-ms N] [--limit N] [--context N] [--exclude-self]",
    flags: [
      ...ANALYTICS_FILTER_FLAGS,
      { name: "--session", type: "string", description: "Filter by session ID" },
      { name: "--tool", type: "string", description: "Filter by tool name" },
      { name: "--limit", type: "integer", min: 1, max: 1000, description: "Maximum failures to return" },
      { name: "--context", type: "integer", min: 0, max: 20, description: "Surrounding context events per failure" },
    ],
    minPositionals: 0,
    maxPositionals: 0,
  },
  {
    name: "recap",
    summary: "Daily activity heatmap, token breakdown, top projects, and recent sessions",
    usage: "sesdb recap [--days N] [--provider P] [--project X] [--from-ms N] [--to-ms N] [--limit N] [--exclude-self]",
    flags: [
      ...ANALYTICS_FILTER_FLAGS,
      { name: "--days", type: "integer", min: 1, max: 365, description: "Number of days to summarize" },
      { name: "--limit", type: "integer", min: 1, max: 100, description: "Recent sessions limit" },
    ],
    minPositionals: 0,
    maxPositionals: 0,
  },
  {
    name: "serve",
    summary: "Start or validate local/private-network remote sync listener",
    usage: "sesdb serve [--bind <ip>] [--port <n>]",
    flags: [
      { name: "--bind", type: "string", description: "Loopback, Tailscale, or RFC1918 bind IP (default: 127.0.0.1)" },
      { name: "--port", type: "integer", min: 1, max: 65535, description: "TCP port" },
    ],
    minPositionals: 0,
    maxPositionals: 0,
  },
  {
    name: "remote",
    summary: "Fail-closed multi-machine delta sync & federated query",
    usage: "sesdb remote <status|handshake|pull|query|validate-bind>",
    subcommands: [
      {
        name: "status",
        summary: "Query remote node sync status",
        usage: "sesdb remote status --url <url> --token <token>",
        flags: [
          { name: "--url", type: "string", description: "Remote node base URL (or SESDB_REMOTE_URL)" },
          { name: "--token", type: "string", description: "Bearer token (or SESDB_REMOTE_TOKEN)" },
        ],
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "handshake",
        summary: "Register machine identity and negotiate sync cursor",
        usage: "sesdb remote handshake --url <url> --token <token>",
        flags: [
          { name: "--url", type: "string", description: "Remote node base URL" },
          { name: "--token", type: "string", description: "Bearer token" },
        ],
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "pull",
        summary: "Pull incremental L1 delta batch from a remote node",
        usage: "sesdb remote pull --url <url> --token <token> [--from-seq N] [--limit N]",
        flags: [
          { name: "--url", type: "string", description: "Remote node base URL" },
          { name: "--token", type: "string", description: "Bearer token" },
          { name: "--from-seq", type: "integer", min: 0, description: "Starting sequence number (default: 0)" },
          { name: "--limit", type: "integer", min: 1, max: 5000, description: "Batch size limit" },
        ],
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "query",
        summary: "Run a read-only SQL or SessionQL query against a remote node",
        usage: "sesdb remote query --url <url> --token <token> (--sql <query> | --sessionql <query>)",
        flags: [
          { name: "--url", type: "string", description: "Remote node base URL" },
          { name: "--token", type: "string", description: "Bearer token" },
          { name: "--sql", type: "string", description: "Read-only SQL query" },
          { name: "--sessionql", type: "string", description: "SessionQL query" },
        ],
        minPositionals: 0,
        maxPositionals: 0,
      },
      {
        name: "validate-bind",
        summary: "Validate whether an IP satisfies the fail-closed Loopback/Tailscale/RFC1918 policy",
        usage: "sesdb remote validate-bind <ip>",
        minPositionals: 1,
        maxPositionals: 1,
      },
    ],
  },
  {
    name: "pick",
    summary: "Interactively fuzzy-select sessions with split snippet preview",
    usage: "sesdb pick [filter] [--provider P] [--project X] [--limit N]",
    flags: [
      { name: "--provider", type: "string", description: "Filter by canonical harness provider" },
      { name: "--project", type: "string", description: "Filter by project path or name" },
      { name: "--limit", type: "integer", min: 1, max: 1000, description: "Candidate session limit (default: 100)" },
    ],
    minPositionals: 0,
    joinPositionals: true,
    examples: ["sesdb pick", "sesdb pick 数据库锁", "sesdb search auth --interactive"],
  },
  {
    name: "service",
    summary: "Install and inspect the macOS LaunchAgent or Linux systemd user service",
    usage: "sesdb service <install|uninstall|status|print-config> [--dry-run] [--service-dir DIR]",
    subcommands: [
      { name: "install", summary: "Install and start the user daemon service", usage: "sesdb service install [--dry-run] [--service-dir DIR]", flags: SERVICE_FLAGS, minPositionals: 0, maxPositionals: 0 },
      { name: "uninstall", summary: "Stop and remove the user daemon service", usage: "sesdb service uninstall [--dry-run] [--service-dir DIR]", flags: SERVICE_FLAGS, minPositionals: 0, maxPositionals: 0 },
      { name: "status", summary: "Inspect service installation and process state", usage: "sesdb service status [--service-dir DIR]", flags: SERVICE_FLAGS, minPositionals: 0, maxPositionals: 0 },
      { name: "print-config", summary: "Print the generated unit without installing it", usage: "sesdb service print-config [--service-dir DIR]", flags: SERVICE_FLAGS, minPositionals: 0, maxPositionals: 0 },
    ],
  },
  {
    name: "desktop",
    summary: "Launch the platform SESDB desktop app or fall back to the web console",
    usage: "sesdb desktop [--web-fallback]",
    flags: [{ name: "--web-fallback", type: "boolean", description: "Open the authenticated web console when the desktop app is unavailable" }],
    minPositionals: 0,
    maxPositionals: 0,
  },
  {
    name: "resume",
    summary: "Resume a session through its native harness writeback target",
    usage: "sesdb resume (<session-id> | --from-file PATH) --to PROVIDER [--out PATH] [--dry-run] | sesdb resume --targets",
    flags: [
      { name: "--to", type: "string", description: "Destination harness" },
      { name: "--provider", type: "string", description: "Alias for --to" },
      { name: "--from-file", type: "string", description: "Convert a trace or native artifact offline" },
      { name: "--from-provider", type: "string", description: "Specify the source native format" },
      { name: "--source-session", type: "string", description: "Select a native session from a multi-session input" },
      { name: "--out", short: "-o", type: "string", description: "Write to an explicit file or directory" },
      { name: "--target-root", type: "string", description: "Override the destination root" },
      { name: "--install", type: "boolean", description: "Install into the native harness directory" },
      { name: "--fork-id", type: "string", description: "Set the native session ID" },
      { name: "--include-inactive", type: "boolean", description: "Retain inactive branches where supported (default)" },
      { name: "--no-inactive", type: "boolean", description: "Exclude inactive branches" },
      { name: "--overwrite", type: "boolean", description: "Allow replacing the existing target" },
      { name: "--dry-run", type: "boolean", description: "Preview paths and the resume command without writing" },
      { name: "--targets", type: "boolean", description: "List the 18 built-in writeback targets" },
      { name: "--print-cmd", type: "boolean", description: "Include printedCommand in JSON or show only the command in pretty mode" },
      { name: "--variant", type: "enum", values: ["default", "zstd", "jsonl", "json", "sqlite"], description: "Offline native storage variant" },
    ],
    minPositionals: 0,
    maxPositionals: 1,
    examples: ["sesdb resume --targets", "sesdb resume <session-id> --to codex --dry-run", "sesdb resume --from-file trace.usf.json --to claude -o session.jsonl"],
  },
  {
    name: "capabilities",
    summary: "Report daemon query plane, storage, and harness capabilities",
    usage: "sesdb capabilities",
    minPositionals: 0,
    maxPositionals: 0,
  },
  {
    name: "doctor",
    summary: "Run store integrity, index status, and provider health diagnostics",
    usage: "sesdb doctor",
    minPositionals: 0,
    maxPositionals: 0,
  },
  {
    name: "verify",
    summary: "Verify integrity of the local USL durable store (for trace files use `sesdb trace verify`)",
    usage: "sesdb verify",
    minPositionals: 0,
    maxPositionals: 0,
  },
  {
    name: "console",
    summary: "Mint an authenticated localhost URL for the online SesDB Console",
    usage: "sesdb console",
    minPositionals: 0,
    maxPositionals: 0,
  },
]);

export interface GlobalOptions {
  home?: string;
  output: OutputMode;
  pretty: boolean;
  color: ColorMode;
  noPager: boolean;
  debug: boolean;
  help: boolean;
  version: boolean;
}

export interface ParsedCommand {
  readonly kind: "help" | "version" | "command";
  readonly global: GlobalOptions;
  readonly commandPath: string[];
  readonly spec?: CommandSpec;
  readonly aliasUsed?: string;
  readonly flags: Record<string, string | number | boolean | string[]>;
  readonly positionals: string[];
}

function findCommand(specs: readonly CommandSpec[], token: string): { spec: CommandSpec; aliasUsed?: string } | undefined {
  for (const spec of specs) {
    if (spec.name === token) return { spec };
    if (spec.aliases?.includes(token)) return { spec, aliasUsed: token };
  }
  return undefined;
}

export function lookupCommandSpec(path: readonly string[]): CommandSpec | undefined {
  let specs = CLI_REGISTRY;
  let current: CommandSpec | undefined;
  for (const part of path) {
    const found = findCommand(specs, part);
    if (!found) return undefined;
    current = found.spec;
    specs = current.subcommands ?? [];
  }
  return current;
}

export function allRegisteredCommandPaths(): string[][] {
  const out: string[][] = [];
  for (const cmd of CLI_REGISTRY) {
    out.push([cmd.name]);
    if (cmd.subcommands) {
      for (const sub of cmd.subcommands) {
        out.push([cmd.name, sub.name]);
        for (const alias of sub.aliases ?? []) {
          out.push([cmd.name, alias]);
        }
      }
    }
  }
  return out;
}

/**
 * Validate and parse a complete CLI argv (without node / script name) strictly
 * before any daemon connection or auto-start occurs.
 */
export function parseCliArgv(rawArgv: readonly string[]): ParsedCommand {
  const global: GlobalOptions = {
    output: "json",
    pretty: false,
    color: "auto",
    noPager: false,
    debug: false,
    help: false,
    version: false,
  };
  const seenGlobals = new Set<string>();

  // Pass 1: extract global flags (respecting `--` terminator) and preserve command tokens.
  const rest: string[] = [];
  let afterDoubleDash = false;
  const globalFlagMap = new Map<string, FlagSpec>();
  for (const f of GLOBAL_FLAGS) {
    globalFlagMap.set(f.name, f);
    if (f.short) globalFlagMap.set(f.short, f);
  }

  for (let i = 0; i < rawArgv.length; i++) {
    const tok = rawArgv[i]!;
    if (afterDoubleDash) {
      rest.push(tok);
      continue;
    }
    if (tok === "--") {
      afterDoubleDash = true;
      rest.push("--");
      continue;
    }
    const gspec = globalFlagMap.get(tok);
    if (gspec) {
      if (gspec.name === "--help") {
        global.help = true;
        continue;
      }
      if (gspec.name === "--version") {
        global.version = true;
        continue;
      }
      if (seenGlobals.has(gspec.name)) {
        throw new CliUsageError(`duplicate global option: ${gspec.name}`);
      }
      seenGlobals.add(gspec.name);
      if (gspec.type === "boolean") {
        if (gspec.name === "--pretty") global.pretty = true;
        if (gspec.name === "--human") global.output = "pretty";
        if (gspec.name === "--no-pager") global.noPager = true;
        if (gspec.name === "--debug") global.debug = true;
        continue;
      }
      const next = rawArgv[++i];
      if (next === undefined || next === "--" || next.startsWith("-")) {
        throw new CliUsageError(`${gspec.name} requires a value`);
      }
      if (gspec.name === "--home") {
        global.home = next;
      } else if (gspec.name === "--output") {
        if (!gspec.values!.includes(next)) {
          throw new CliUsageError(`invalid --output "${next}" (expected one of: ${gspec.values!.join(", ")})`);
        }
        global.output = next as OutputMode;
      } else if (gspec.name === "--color") {
        if (!gspec.values!.includes(next)) throw new CliUsageError(`invalid --color "${next}"`);
        global.color = next as ColorMode;
      }
      continue;
    }
    rest.push(tok);
  }

  // Filter out leading tokens to resolve command + optional subcommand.
  const firstNonDash = rest.findIndex(t => t !== "--");
  const cmdToken = firstNonDash === 0 ? rest[0] : undefined;

  if (!cmdToken) {
    if (global.version && !global.help) {
      return { kind: "version", global, commandPath: [], flags: {}, positionals: [] };
    }
    return { kind: "help", global, commandPath: [], flags: {}, positionals: [] };
  }

  if (cmdToken.startsWith("-")) {
    if (global.help) {
      return { kind: "help", global, commandPath: [], flags: {}, positionals: [] };
    }
    throw new CliUsageError(`unknown option: ${cmdToken}`);
  }

  const topFound = findCommand(CLI_REGISTRY, cmdToken);
  if (!topFound) {
    if (global.help) {
      return { kind: "help", global, commandPath: [], flags: {}, positionals: [] };
    }
    throw new CliUsageError(`unsupported command: ${cmdToken}`);
  }

  let spec = topFound.spec;
  let aliasUsed = topFound.aliasUsed;
  const commandPath = [spec.name];
  let cmdArgs = rest.slice(1);

  if (spec.subcommands && spec.subcommands.length > 0) {
    const subToken = cmdArgs[0];
    if (!subToken || subToken === "--") {
      if (global.help) {
        return { kind: "help", global, commandPath, spec, flags: {}, positionals: [] };
      }
      const names = spec.subcommands.filter(s => !s.hidden).map(s => s.name).join(", ");
      throw new CliUsageError(`${spec.name} requires a subcommand (${names})`, spec.usage, `sesdb ${spec.name} --help`);
    }
    if (subToken.startsWith("-")) {
      if (global.help) {
        return { kind: "help", global, commandPath, spec, flags: {}, positionals: [] };
      }
      throw new CliUsageError(`unknown ${spec.name} option: ${subToken}`, spec.usage, `sesdb ${spec.name} --help`);
    }
    const subFound = findCommand(spec.subcommands, subToken);
    if (!subFound) {
      if (global.help) {
        return { kind: "help", global, commandPath, spec, flags: {}, positionals: [] };
      }
      const names = spec.subcommands.filter(s => !s.hidden).map(s => s.name).join(", ");
      throw new CliUsageError(
        `unknown ${spec.name} subcommand: ${subToken} (expected one of: ${names})`,
        spec.usage,
        `sesdb ${spec.name} --help`,
      );
    }
    spec = subFound.spec;
    aliasUsed = subFound.aliasUsed;
    commandPath.push(spec.name);
    cmdArgs = cmdArgs.slice(1);
  }

  if (global.help) {
    return { kind: "help", global, commandPath, spec, aliasUsed, flags: {}, positionals: [] };
  }

  if (global.version) {
    return { kind: "version", global, commandPath, spec, flags: {}, positionals: [] };
  }

  // Pass 2: validate command-specific flags and positionals strictly pre-daemon.
  const helpCmd = `sesdb ${commandPath.join(" ")} --help`;
  const flagMap = new Map<string, FlagSpec>();
  for (const f of spec.flags ?? []) {
    flagMap.set(f.name, f);
    if (f.short) flagMap.set(f.short, f);
  }

  const parsedFlags: Record<string, string | number | boolean | string[]> = {};
  const seenFlags = new Set<string>();
  const positionals: string[] = [];
  let literalOnly = false;

  for (let i = 0; i < cmdArgs.length; i++) {
    const arg = cmdArgs[i]!;
    if (literalOnly) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      literalOnly = true;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      const fspec = flagMap.get(arg);
      if (!fspec) {
        throw new CliUsageError(`unknown option for ${commandPath.join(" ")}: ${arg}`, spec.usage, helpCmd);
      }
      if (!fspec.repeatable && seenFlags.has(fspec.name)) {
        throw new CliUsageError(`duplicate option: ${fspec.name}`, spec.usage, helpCmd);
      }
      seenFlags.add(fspec.name);

      if (fspec.type === "boolean") {
        parsedFlags[fspec.name] = true;
        continue;
      }

      const value = cmdArgs[++i];
      if (value === undefined || (value.startsWith("--") && value !== "--")) {
        throw new CliUsageError(`${fspec.name} requires a value`, spec.usage, helpCmd);
      }

      if (fspec.type === "enum") {
        if (!fspec.values?.includes(value)) {
          throw new CliUsageError(
            `invalid ${fspec.name} "${value}" (expected one of: ${fspec.values?.join(", ")})`,
            spec.usage,
            helpCmd,
          );
        }
        parsedFlags[fspec.name] = value;
      } else if (fspec.type === "integer") {
        if (!/^-?\d+$/.test(value)) {
          throw new CliUsageError(`${fspec.name} must be an integer, got "${value}"`, spec.usage, helpCmd);
        }
        const n = Number(value);
        if (!Number.isSafeInteger(n)) {
          throw new CliUsageError(`${fspec.name} is out of safe integer range`, spec.usage, helpCmd);
        }
        if (fspec.min !== undefined && n < fspec.min) {
          throw new CliUsageError(`${fspec.name} must be >= ${fspec.min}`, spec.usage, helpCmd);
        }
        if (fspec.max !== undefined && n > fspec.max) {
          throw new CliUsageError(`${fspec.name} must be <= ${fspec.max}`, spec.usage, helpCmd);
        }
        parsedFlags[fspec.name] = n;
      } else {
        if (fspec.repeatable) {
          const prev = (parsedFlags[fspec.name] as string[] | undefined) ?? [];
          prev.push(value);
          parsedFlags[fspec.name] = prev;
        } else {
          parsedFlags[fspec.name] = value;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  const minPos = spec.minPositionals ?? 0;
  if (positionals.length < minPos) {
    throw new CliUsageError(
      `${commandPath.join(" ")} requires ${minPos === 1 ? "an argument" : `at least ${minPos} arguments`}`,
      spec.usage,
      helpCmd,
    );
  }
  if (spec.maxPositionals !== undefined && positionals.length > spec.maxPositionals) {
    throw new CliUsageError(
      `${commandPath.join(" ")}: unexpected extra argument(s): ${positionals.slice(spec.maxPositionals).join(" ")}`,
      spec.usage,
      helpCmd,
    );
  }

  if (
    typeof parsedFlags["--from-ms"] === "number" &&
    typeof parsedFlags["--to-ms"] === "number" &&
    parsedFlags["--from-ms"] > parsedFlags["--to-ms"]
  ) {
    throw new CliUsageError("--from-ms must not exceed --to-ms", spec.usage, helpCmd);
  }

  return {
    kind: "command",
    global,
    commandPath,
    spec,
    aliasUsed,
    flags: parsedFlags,
    positionals,
  };
}

export function renderHelp(commandPath: readonly string[] = []): string {
  if (commandPath.length === 0) {
    const lines = [
      `sesdb ${SESDB_CLI_VERSION} — local evidence-backed session database (18 harnesses)`,
      "",
      "Usage:",
      "  sesdb <command> [subcommand] [args] [options]",
      "",
      "Commands:",
    ];
    for (const cmd of CLI_REGISTRY) {
      if (cmd.hidden) continue;
      lines.push(`  ${cmd.name.padEnd(15)} ${cmd.summary}`);
    }
    lines.push("", "Global options:");
    for (const flag of GLOBAL_FLAGS) {
      const label = flag.short ? `${flag.name}, ${flag.short}` : flag.name;
      lines.push(`  ${label.padEnd(18)} ${flag.description}`);
    }
    lines.push(
      "",
      "Run `sesdb <command> --help` (or `sesdb <command> <subcommand> --help`) for command details.",
      "Exit codes: 0=ok, 1=runtime, 2=usage/syntax, 3=daemon unavailable, 4=not found, 5=permission/read-only, 6=unsupported.",
    );
    return lines.join("\n");
  }

  const spec = lookupCommandSpec(commandPath);
  if (!spec) return renderHelp([]);

  const lines = [
    `sesdb ${commandPath.join(" ")} — ${spec.summary}`,
    "",
    "Usage:",
    `  ${spec.usage}`,
  ];
  if (spec.description) {
    lines.push("", spec.description);
  }
  if (spec.subcommands && spec.subcommands.length > 0) {
    lines.push("", "Subcommands:");
    for (const sub of spec.subcommands) {
      if (sub.hidden) continue;
      lines.push(`  ${sub.name.padEnd(18)} ${sub.summary}`);
    }
  }
  if (spec.flags && spec.flags.length > 0) {
    lines.push("", "Options:");
    for (const flag of spec.flags) {
      if (flag.deprecated) continue;
      const label = flag.short ? `${flag.name}, ${flag.short}` : flag.name;
      const suffix = flag.values ? ` (${flag.values.join("|")})` : "";
      lines.push(`  ${label.padEnd(24)} ${flag.description}${suffix}`);
    }
  }
  if (spec.examples && spec.examples.length > 0) {
    lines.push("", "Examples:");
    for (const ex of spec.examples) {
      lines.push(`  ${ex}`);
    }
  }
  lines.push("", "Global options: --home PATH, --output json|ndjson|table|pretty, --human/-H, --color auto|always|never, --no-pager, --pretty, --debug, --help/-h, --version/-V");
  return lines.join("\n");
}

export function mapErrorToExitCode(error: unknown): ExitCode {
  if (error instanceof CliError) return error.exitCode;
  if (error instanceof EngineUnavailableError) return EXIT_CODE.UNAVAILABLE;
  if (error instanceof SessionQLError) {
    return error.code === "unsupported_capability" ? EXIT_CODE.UNSUPPORTED : EXIT_CODE.USAGE;
  }
  if (error instanceof NetworkPolicyError) return EXIT_CODE.PERMISSION;
  if (error instanceof SqlSandboxError) {
    const code = error.code.toLowerCase();
    if (
      code.includes("forbidden") ||
      code.includes("unauthorized") ||
      code.includes("permission") ||
      code.includes("denied") ||
      code.includes("read_only") ||
      code.includes("readonly") ||
      code === "sql_authorizer_denied" ||
      (error.layer === "c_authorizer" && !code.includes("schema") && !code.includes("syntax"))
    ) {
      return EXIT_CODE.PERMISSION;
    }
    if (code.includes("timeout")) return EXIT_CODE.UNAVAILABLE;
    return EXIT_CODE.USAGE;
  }
  if (error instanceof SesdbRpcError) {
    const code = error.code.toLowerCase();
    if (code === "unsupported_capability" || code === "unsupported_version" || error.status === 501) {
      return EXIT_CODE.UNSUPPORTED;
    }
    if (
      code === "permission_denied" ||
      code === "unauthorized" ||
      code === "forbidden" ||
      code === "sql_forbidden" ||
      code === "sql_authorizer_denied" ||
      code === "read_only" ||
      error.status === 401 ||
      error.status === 403
    ) {
      return EXIT_CODE.PERMISSION;
    }
    if (code === "not_found" || code.endsWith("_not_found") || error.status === 404) {
      return EXIT_CODE.NOT_FOUND;
    }
    if (code === "engine_unavailable" || code === "daemon_unavailable" || error.status === 503 || error.status === 504) {
      return EXIT_CODE.UNAVAILABLE;
    }
    if (
      code === "invalid_parameter" ||
      code === "invalid_request" ||
      code === "invalid_usage" ||
      code === "parse_error" ||
      code === "type_error" ||
      code === "invalid_sql" ||
      code === "sql_syntax_error" ||
      code === "sql_schema_error" ||
      error.status === 400 ||
      error.status === 422
    ) {
      return EXIT_CODE.USAGE;
    }
    return EXIT_CODE.RUNTIME;
  }
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    if (code === "ENOENT") return EXIT_CODE.NOT_FOUND;
    if (code === "EACCES" || code === "EPERM") return EXIT_CODE.PERMISSION;
    if (code === "unsupported_capability") return EXIT_CODE.UNSUPPORTED;
    if (code === "invalid_parameter" || code === "parse_error" || code === "type_error") return EXIT_CODE.USAGE;
    if (code === "engine_unavailable") return EXIT_CODE.UNAVAILABLE;
  }
  return EXIT_CODE.RUNTIME;
}

export function formatErrorEnvelope(
  error: unknown,
  options: { debug?: boolean; usage?: string } = {},
): { exitCode: ExitCode; envelope: CliErrorEnvelope } {
  const exitCode = mapErrorToExitCode(error);
  let code = "runtime_error";
  let message = error instanceof Error ? error.message : String(error);
  let retryable = false;
  let details: Record<string, unknown> = {};
  let nextActions: NextAction[] = [];

  if (error instanceof CliError) {
    code = error.code;
    retryable = error.retryable;
    details = { ...error.details };
    nextActions = [...error.nextActions];
  } else if (error instanceof EngineUnavailableError) {
    code = error.code;
    retryable = error.retryable;
    details = {
      binary: error.binary,
      kind: error.kind,
      expectedPaths: error.expectedPaths,
    };
    nextActions = [
      { command: "sesdb daemon status", reason: "Check whether the local daemon is running or has a stale descriptor." },
      { command: "sesdb init --dry-run", reason: "Inspect local harnesses offline without requiring the daemon." },
    ];
  } else if (error instanceof SqlSandboxError) {
    code = error.code;
    retryable = error.retryable;
    details = {
      ...(error.layer ? { layer: error.layer } : {}),
      ...(error.schemaHint ? { schemaHint: error.schemaHint } : {}),
    };
    nextActions = [{ command: "sesdb sql --help", reason: "Review read-only SQL sandbox rules and flags." }];
  } else if (error instanceof SessionQLError) {
    code = error.code;
    retryable = error.retryable;
    details = {
      ...error.details,
      ...(error.sourceSpan ? { sourceSpan: error.sourceSpan } : {}),
    };
    nextActions = [{ command: "sesdb query --help", reason: "Review SessionQL syntax and parameters." }];
  } else if (error instanceof SesdbRpcError) {
    code = error.code;
    retryable = error.retryable;
    if (error.details && typeof error.details === "object" && !Array.isArray(error.details)) {
      details = { ...(error.details as Record<string, unknown>) };
    } else if (error.details !== undefined) {
      details = { detail: error.details };
    }
    if (error.status !== undefined) details.httpStatus = error.status;
  } else if (error instanceof NetworkPolicyError) {
    code = error.code;
    nextActions = [{ command: "sesdb remote validate-bind 127.0.0.1", reason: "Verify allowed Loopback, Tailscale, or RFC1918 hosts." }];
  } else if (error && typeof error === "object" && "code" in error) {
    const rawCode = String((error as { code?: unknown }).code ?? "");
    if (rawCode) code = rawCode;
    const rawDetails = (error as { details?: unknown }).details;
    if (rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails)) {
      details = { ...(rawDetails as Record<string, unknown>) };
    }
  }

  if (options.usage && !details.usage) {
    details.usage = options.usage;
  }
  if (options.debug && error instanceof Error) {
    if (error.stack) details.stack = error.stack;
    if (error.cause !== undefined) {
      details.cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
    }
  }

  return {
    exitCode,
    envelope: {
      ok: false,
      error: {
        code,
        message,
        retryable,
        details,
        nextActions,
      },
    },
  };
}

function renderTable(rows: readonly Record<string, unknown>[]): string {
  if (rows.length === 0) return "(empty)";
  const cols: string[] = [];
  for (const row of rows.slice(0, 50)) {
    for (const key of Object.keys(row)) {
      if (!cols.includes(key) && cols.length < 8) cols.push(key);
    }
  }
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return "";
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.length > 60 ? `${s.slice(0, 57)}...` : s;
  };
  const widths = cols.map(c => Math.max(c.length, ...rows.map(r => cell(r[c]).length)));
  const header = cols.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  const sep = widths.map(w => "-".repeat(w)).join("  ");
  const body = rows.map(r => cols.map((c, i) => cell(r[c]).padEnd(widths[i]!)).join("  "));
  return [header, sep, ...body].join("\n");
}

export function formatOutput(value: unknown, options: {
  output: OutputMode;
  pretty: boolean;
  command?: string;
  color?: ColorMode;
  isTTY?: boolean;
  env?: Record<string, string | undefined>;
  now?: number;
  width?: number;
}): string {
  if (options.output === "pretty") {
    const prettyOptions: PrettyOptions = {
      ...(options.color ? { color: options.color } : {}),
      ...(options.isTTY !== undefined ? { isTTY: options.isTTY } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.width !== undefined ? { width: options.width } : {}),
    };
    return formatPretty(value, options.command ?? "", prettyOptions);
  }

  if (options.output === "ndjson") {
    if (Array.isArray(value)) {
      return value.map(item => JSON.stringify(item)).join("\n");
    }
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      for (const key of ["items", "rows", "sessions", "providers", "memories"]) {
        if (Array.isArray(obj[key])) {
          return (obj[key] as unknown[]).map(item => JSON.stringify(item)).join("\n");
        }
      }
    }
    return JSON.stringify(value);
  }

  if (options.output === "table") {
    if (Array.isArray(value) && value.every(v => v && typeof v === "object" && !Array.isArray(v))) {
      return renderTable(value as Record<string, unknown>[]);
    }
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      for (const key of ["items", "rows", "sessions", "providers", "memories"]) {
        if (Array.isArray(obj[key]) && (obj[key] as unknown[]).every(v => v && typeof v === "object" && !Array.isArray(v))) {
          return renderTable(obj[key] as Record<string, unknown>[]);
        }
      }
    }
    return JSON.stringify(value, null, 2);
  }

  return options.pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}
