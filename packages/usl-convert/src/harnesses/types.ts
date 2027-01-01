/**
 * Shared types for the 18 built-in USL harness bidirectional converters,
 * SQLite synthesis plans, and resume command registry.
 *
 * Pure TypeScript — strictly zero `node:*` imports.
 */

import type { BuiltinHarnessId, SessionBundle } from "../bundle.js";

export type { BuiltinHarnessId, SessionBundle };

export const BUILTIN_HARNESS_IDS: readonly BuiltinHarnessId[] = Object.freeze([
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
]);

export type HarnessStorageKind =
  | "jsonl"
  | "zstd-jsonl"
  | "json"
  | "multi-artifact"
  | "sqlite"
  | "hybrid";

export type HarnessFormatVariant = "default" | "zstd" | "jsonl" | "json" | "sqlite";

export interface HarnessResumeTargetSpec {
  readonly provider: BuiltinHarnessId;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly storageKind: HarnessStorageKind;
  readonly supportsSqliteMode: boolean;
  readonly supportsZstdMode: boolean;
  readonly supportsInactiveBranches: boolean;
  readonly supportsOpaqueContinuation: boolean;
  readonly opaqueFields: readonly string[];
  readonly defaultInstallRoot: string;
  readonly defaultArtifactPattern: string;
  readonly resumeCommandTemplate: string;
  readonly resumeArgvTemplate: readonly string[];
  readonly notes: string;
}

export type SqliteParam = string | number | null | Uint8Array;

export interface SqliteStatement {
  readonly sql: string;
  readonly params: readonly SqliteParam[];
}

export interface SqliteSynthesisPlan {
  readonly provider: BuiltinHarnessId;
  readonly dbFileName: string;
  readonly logicalPath: string;
  readonly nativeSessionId: string;
  readonly ddl: readonly string[];
  readonly existsCheckSql: string;
  readonly existsCheckParams: readonly SqliteParam[];
  readonly deleteExistingStatements: readonly SqliteStatement[];
  readonly statements: readonly SqliteStatement[];
}

export interface HarnessArtifactFile {
  readonly logicalPath: string;
  readonly role: string;
  readonly encoding: "utf8" | "binary" | "sqlite-plan";
  readonly text?: string;
  readonly bytes?: Uint8Array;
  readonly sqlitePlan?: SqliteSynthesisPlan;
  readonly contentType: string;
}

export interface HarnessExportOptions {
  /** Explicit native session ID override (takes precedence over bundle.pivot.nativeSessionId). */
  readonly nativeSessionId?: string;
  /** Alias for nativeSessionId (forked target session ID). */
  readonly forkSessionId?: string;
  /** Override working directory / project path. */
  readonly cwd?: string;
  /** Preserve inactive / reverted / rewound / compacted branches (default: true). */
  readonly includeInactive?: boolean;
  /** Format variant for hybrid or Zstd-capable harnesses. */
  readonly formatVariant?: HarnessFormatVariant;
  /** Optional session title override. */
  readonly title?: string;
}

export interface HarnessResumeCommand {
  readonly provider: BuiltinHarnessId;
  readonly nativeSessionId: string;
  readonly command: string;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly targetPath?: string;
}

export interface HarnessExportStats {
  readonly messageCount: number;
  readonly toolCount: number;
  readonly activeMessageCount: number;
  readonly inactiveMessageCount: number;
}

export interface HarnessExportResult {
  readonly provider: BuiltinHarnessId;
  readonly nativeSessionId: string;
  readonly storageKind: HarnessStorageKind;
  readonly primaryLogicalPath: string;
  readonly artifacts: readonly HarnessArtifactFile[];
  readonly resume: HarnessResumeCommand;
  readonly loss: readonly string[];
  readonly warnings: readonly string[];
  readonly stats: HarnessExportStats;
}

export interface HarnessArtifactInput {
  readonly logicalPath: string;
  readonly role?: string;
  readonly text?: string;
  readonly bytes?: Uint8Array;
}

export interface HarnessParseOptions {
  readonly sessionId?: string;
  readonly logicalPath?: string;
}

export interface MaterializeOptions {
  /** Explicit output file or directory path. */
  readonly outPath?: string;
  /** Base directory where relative artifact paths are placed. */
  readonly targetRoot?: string;
  /** Install into the harness's default home-relative location. */
  readonly installInPlace?: boolean;
  /** Override home directory when `installInPlace` is true (defaults to `os.homedir()`). */
  readonly homeDir?: string;
  /** Overwrite existing file or SQLite session row when true (default: false). */
  readonly overwrite?: boolean;
  /** Preview all planned paths and commands without touching disk (default: false). */
  readonly dryRun?: boolean;
}

export interface MaterializeResult {
  readonly ok: true;
  readonly provider: BuiltinHarnessId;
  readonly nativeSessionId: string;
  readonly dryRun: boolean;
  readonly primaryPath: string;
  readonly writtenPaths: readonly string[];
  readonly resume: HarnessResumeCommand;
  readonly overwritten: boolean;
  readonly autoForkedSessionId?: string;
  readonly loss: readonly string[];
  readonly warnings: readonly string[];
  readonly stats: HarnessExportStats;
}

export class HarnessPathSecurityError extends Error {
  readonly code = "path_traversal_denied" as const;
  readonly path: string;
  constructor(path: string, detail = "path traversal ('..') is forbidden") {
    super(`Unsafe path rejected (${detail}): ${path}`);
    this.name = "HarnessPathSecurityError";
    this.path = path;
  }
}

export class HarnessCollisionError extends Error {
  readonly code = "target_exists" as const;
  readonly exitCode = 5 as const;
  readonly targetPath: string;
  readonly provider: BuiltinHarnessId;
  readonly nativeSessionId: string;
  constructor(provider: BuiltinHarnessId, nativeSessionId: string, targetPath: string, detail?: string) {
    super(
      detail ??
        `Target already exists for ${provider} session "${nativeSessionId}" at ${targetPath}; pass --overwrite to replace`,
    );
    this.name = "HarnessCollisionError";
    this.provider = provider;
    this.nativeSessionId = nativeSessionId;
    this.targetPath = targetPath;
  }
}
