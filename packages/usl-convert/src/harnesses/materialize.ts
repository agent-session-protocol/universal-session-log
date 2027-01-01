/**
 * Node.js filesystem + `node:sqlite` materializer, non-overwrite auto-forking
 * writeback orchestration, path-traversal guards, and standalone path parser
 * covering all 18 built-in USL harnesses.
 *
 * Node-only module — NEVER imported by `src/browser.ts`.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { checkedPath } from "./safe-path.js";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BuiltinHarnessId, SessionBundle } from "../bundle.js";
import { nativeForkId, pureStableId } from "./common.js";
import { exportBundleToHarness, parseHarnessArtifactToBundle } from "./converters.js";
import {
  detectSqliteHarness,
  isSqliteBuffer,
  materializeSqlitePlan,
  parseSqliteFileToBundle,
  sqliteSessionExists,
} from "./sqlite-node.js";
import { buildHarnessResumeCommand, getHarnessTarget, resolveBuiltinHarness } from "./targets.js";
import {
  HarnessCollisionError,
  HarnessPathSecurityError,
  type HarnessArtifactFile,
  type HarnessArtifactInput,
  type HarnessExportOptions,
  type HarnessExportResult,
  type MaterializeOptions,
  type MaterializeResult,
} from "./types.js";
import { decodeZstdBytes, isZstdBytes } from "./zstd-raw.js";

/**
 * Reject path traversal (`..` segments) and NUL bytes in any user-supplied or artifact path.
 */
export function assertSafePathInput(rawPath: string, label = "path"): void {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new HarnessPathSecurityError(String(rawPath), `${label} must be a non-empty string`);
  }
  if (rawPath.includes("\0")) {
    throw new HarnessPathSecurityError(rawPath, `${label} contains NUL byte`);
  }
  const segments = rawPath.split(/[\\/]/);
  if (segments.includes("..")) {
    throw new HarnessPathSecurityError(rawPath, `${label} contains '..' traversal segment`);
  }
}

function assertSafeLogicalPath(logicalPath: string): void {
  assertSafePathInput(logicalPath, "logicalPath");
  if (isAbsolute(logicalPath) || logicalPath.startsWith("/") || /^[A-Za-z]:/.test(logicalPath)) {
    throw new HarnessPathSecurityError(logicalPath, "artifact logicalPath must be relative");
  }
}

function assertWithinRoot(rootDir: string, candidatePath: string): void {
  const rel = relative(resolve(rootDir), resolve(candidatePath));
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new HarnessPathSecurityError(candidatePath, `resolved path escapes root ${rootDir}`);
  }
}

function expandHomeDir(pattern: string, homeDir: string): string {
  if (pattern === "~") return homeDir;
  if (pattern.startsWith("~/") || pattern.startsWith("~\\")) {
    return join(homeDir, pattern.slice(2));
  }
  return pattern;
}

interface PlannedArtifactWrite {
  readonly artifact: HarnessArtifactFile;
  readonly targetPath: string;
  readonly explicitSingleFile: boolean;
}

function planArtifactWrites(exported: HarnessExportResult, options: MaterializeOptions) {
  const plan = resolveArtifactWrites(exported, options);
  const root = checkedPath(plan.baseRoot);
  if (options.targetRoot) assertWithinRoot(checkedPath(options.targetRoot), root);
  for (const { targetPath } of plan.writes) assertWithinRoot(root, checkedPath(targetPath));
  return plan;
}

function resolveArtifactWrites(
  exported: HarnessExportResult,
  options: MaterializeOptions,
): { readonly baseRoot: string; readonly writes: readonly PlannedArtifactWrite[]; readonly primaryPath: string } {
  if (options.outPath !== undefined) assertSafePathInput(options.outPath, "--out");
  if (options.targetRoot !== undefined) assertSafePathInput(options.targetRoot, "--target-root");
  if (options.homeDir !== undefined) assertSafePathInput(options.homeDir, "--home");

  for (const a of exported.artifacts) {
    assertSafeLogicalPath(a.logicalPath);
  }

  const home = options.homeDir ?? homedir();
  const spec = getHarnessTarget(exported.provider);

  // Determine placement mode:
  // 1. Explicit `--out <path>`
  // 2. Explicit `--target-root <dir>`
  // 3. `--install` -> harness default install root under `home`
  // 4. Fallback -> current working directory
  if (options.outPath) {
    checkedPath(options.outPath);
    const outResolved = resolve(options.outPath);
    const outLooksLikeDir =
      options.outPath.endsWith("/") ||
      options.outPath.endsWith("\\") ||
      (existsSync(outResolved) && statSync(outResolved).isDirectory());

    if (exported.artifacts.length === 1 && !outLooksLikeDir) {
      const only = exported.artifacts[0]!;
      return {
        baseRoot: dirname(outResolved),
        primaryPath: outResolved,
        writes: [{ artifact: only, targetPath: outResolved, explicitSingleFile: true }],
      };
    }

    // Claude with sidechains when user passes an explicit `.jsonl` file path:
    // place primary at `outResolved` and sidechains alongside it in `dirname(outResolved)`.
    if (
      exported.provider === "claude" &&
      !outLooksLikeDir &&
      outResolved.toLowerCase().endsWith(".jsonl")
    ) {
      const parentDir = dirname(outResolved);
      const writes: PlannedArtifactWrite[] = exported.artifacts.map((artifact, idx) => {
        if (idx === 0) {
          return { artifact, targetPath: outResolved, explicitSingleFile: true };
        }
        const sidePath = resolve(parentDir, basename(artifact.logicalPath));
        assertWithinRoot(parentDir, sidePath);
        return { artifact, targetPath: sidePath, explicitSingleFile: false };
      });
      return { baseRoot: parentDir, primaryPath: outResolved, writes };
    }

    // Multi-artifact or directory `--out`
    const baseRoot = outResolved;
    const writes: PlannedArtifactWrite[] = exported.artifacts.map(artifact => {
      const targetPath = resolve(baseRoot, artifact.logicalPath);
      assertWithinRoot(baseRoot, targetPath);
      return { artifact, targetPath, explicitSingleFile: false };
    });
    const primaryPath = resolve(baseRoot, exported.primaryLogicalPath);
    assertWithinRoot(baseRoot, primaryPath);
    return { baseRoot, primaryPath, writes };
  }

  const baseRoot = options.targetRoot
    ? resolve(options.targetRoot)
    : options.installInPlace
      ? resolve(expandHomeDir(spec.defaultInstallRoot, home))
      : resolve(process.cwd());

  const writes: PlannedArtifactWrite[] = exported.artifacts.map(artifact => {
    const targetPath = resolve(baseRoot, artifact.logicalPath);
    assertWithinRoot(baseRoot, targetPath);
    return { artifact, targetPath, explicitSingleFile: false };
  });
  const primaryPath = resolve(baseRoot, exported.primaryLogicalPath);
  assertWithinRoot(baseRoot, primaryPath);
  return { baseRoot, primaryPath, writes };
}

function detectCollision(
  exported: HarnessExportResult,
  writes: readonly PlannedArtifactWrite[],
): PlannedArtifactWrite | undefined {
  for (const w of writes) {
    if (w.artifact.encoding === "sqlite-plan" && w.artifact.sqlitePlan) {
      if (sqliteSessionExists(w.targetPath, w.artifact.sqlitePlan)) {
        return w;
      }
    } else if (existsSync(w.targetPath)) {
      return w;
    }
  }
  return undefined;
}

/**
 * Materialize an already-exported `HarnessExportResult` to disk (files, Zstd binaries,
 * multi-artifact directories, and/or real `node:sqlite` SQLite databases).
 *
 * Strictly enforces path traversal checks, non-overwrite protection (unless `overwrite: true`),
 * and zero-write `--dry-run`.
 */
export function materializeHarnessArtifacts(
  exported: HarnessExportResult,
  options: MaterializeOptions = {},
): MaterializeResult {
  const overwrite = options.overwrite === true;
  const dryRun = options.dryRun === true;
  const { baseRoot, writes, primaryPath } = planArtifactWrites(exported, options);

  const collision = detectCollision(exported, writes);
  if (collision && !overwrite) {
    throw new HarnessCollisionError(
      exported.provider,
      exported.nativeSessionId,
      collision.targetPath,
    );
  }

  const writtenPaths: string[] = [];
  let overwritten = Boolean(collision && overwrite);

  for (const w of writes) {
    if (w.artifact.encoding === "sqlite-plan") {
      if (!w.artifact.sqlitePlan) {
        throw new Error(`sqlite-plan artifact missing plan for ${exported.provider}`);
      }
      const res = materializeSqlitePlan(w.targetPath, w.artifact.sqlitePlan, {
        overwrite,
        dryRun,
      });
      if (res.overwritten) overwritten = true;
      writtenPaths.push(w.targetPath);
    } else {
      if (!dryRun) {
        const parent = dirname(w.targetPath);
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        assertWithinRoot(checkedPath(baseRoot), checkedPath(w.targetPath));
        const data = w.artifact.encoding === "binary" ? w.artifact.bytes ?? new Uint8Array(0) : w.artifact.text ?? "";
        const tmp = overwrite ? join(parent, ".usl-tmp-" + randomBytes(16).toString("hex")) : w.targetPath;
        try {
          writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") {
            throw new HarnessCollisionError(exported.provider, exported.nativeSessionId, w.targetPath);
          }
          throw err;
        }
        if (overwrite) {
          try {
            checkedPath(w.targetPath);
            renameSync(tmp, w.targetPath);
          } catch (err) {
            unlinkSync(tmp);
            throw err;
          }
        }
      }
      writtenPaths.push(w.targetPath);
    }
  }

  const resume = buildHarnessResumeCommand(exported.provider, {
    nativeSessionId: exported.nativeSessionId,
    targetPath: primaryPath,
    cwd: exported.resume.cwd,
  });

  return {
    ok: true,
    provider: exported.provider,
    nativeSessionId: exported.nativeSessionId,
    dryRun,
    primaryPath,
    writtenPaths,
    resume,
    overwritten,
    loss: exported.loss,
    warnings: exported.warnings,
    stats: exported.stats,
  };
}

export type WritebackBundleOptions = HarnessExportOptions & MaterializeOptions;

/**
 * End-to-end bundle -> native harness writeback with non-overwrite auto-forking:
 *
 * - Rejects any path traversal (`..`).
 * - When `overwrite` is false (default):
 *   - Explicit native or fork IDs fail closed on conflict.
 *   - For an implicit ID writing to a SQLite database or directory/install-root and the target session row
 *     or filename already exists, automatically forks a fresh deterministic `nativeSessionId`
 *     so existing files and SQLite rows are NEVER overwritten!
 *   - If writing to an explicit fixed non-SQLite file via `--out <existing-file>`, refuses
 *     with `HarnessCollisionError` so the existing file is NEVER silently overwritten!
 */
export function writebackBundleToHarness(
  bundle: SessionBundle,
  targetProvider: string,
  options: WritebackBundleOptions = {},
): MaterializeResult {
  const provider = resolveBuiltinHarness(targetProvider);
  if (!provider) {
    throw new Error(
      `unsupported target harness "${targetProvider}" (expected one of the 18 built-in USL harnesses)`,
    );
  }
  if (options.outPath !== undefined) assertSafePathInput(options.outPath, "--out");
  if (options.targetRoot !== undefined) assertSafePathInput(options.targetRoot, "--target-root");
  if (options.homeDir !== undefined) assertSafePathInput(options.homeDir, "--home");

  const installRoot = options.installInPlace
    ? expandHomeDir(getHarnessTarget(provider).defaultInstallRoot, options.homeDir ?? homedir()) : undefined;
  const root = options.targetRoot ?? installRoot;
  const legacy = provider === "opencode" && root && !options.outPath && !options.formatVariant
    && existsSync(join(root, "storage/migration")) && !existsSync(join(root, "opencode.db"));
  const original = bundle.pivot.nativeSessionId;
  const implicit = legacy ? `ses_${pureStableId([provider, original]).slice(0, 26)}` : nativeForkId(provider, original);
  const baseSessionId = options.forkSessionId ?? options.nativeSessionId ?? implicit;
  let candidateId = baseSessionId;
  let autoForkedSessionId: string | undefined;

  for (let attempt = 0; attempt < 16; attempt++) {
    const exported = exportBundleToHarness(bundle, provider, {
      ...options,
      ...(legacy ? { formatVariant: "json" as const } : {}),
      nativeSessionId: candidateId,
      forkSessionId: candidateId,
    });
    const { writes } = planArtifactWrites(exported, options);
    const collision = detectCollision(exported, writes);

    if (!collision || options.overwrite === true) {
      const result = materializeHarnessArtifacts(exported, options);
      return {
        ...result,
        ...(autoForkedSessionId ? { autoForkedSessionId } : {}),
      };
    }

    // If the user explicitly fixed a single non-SQLite file path (`--out existing.jsonl`),
    // changing the sessionId cannot change the filename — fail closed!
    if (options.forkSessionId !== undefined || options.nativeSessionId !== undefined ||
        (collision.explicitSingleFile && collision.artifact.encoding !== "sqlite-plan")) {
      throw new HarnessCollisionError(provider, candidateId, collision.targetPath);
    }

    // Otherwise (SQLite DB row collision or directory/install-root file collision),
    // automatically fork a fresh nativeSessionId so existing data is preserved untouched.
    const suffix = pureStableId([baseSessionId, provider, attempt + 1]).slice(0, 8);
    candidateId = nativeForkId(provider, `${baseSessionId}-fork-${suffix}`);
    autoForkedSessionId = candidateId;
  }

  throw new HarnessCollisionError(
    provider,
    candidateId,
    options.outPath ?? options.targetRoot ?? ".",
    `unable to allocate non-colliding forked session ID after 16 attempts`,
  );
}

// ---------------------------------------------------------------------------
// Standalone path auto-detection & parser (file, Zstd, SQLite, or directory)
// ---------------------------------------------------------------------------

function collectDirectoryArtifacts(dirPath: string): HarnessArtifactInput[] {
  const out: HarnessArtifactInput[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (lower.endsWith("-wal") || lower.endsWith("-shm") || lower.endsWith("-journal")) continue;
        const relPath = relative(dirPath, full).replaceAll("\\", "/");
        const role =
          lower === "state.json"
            ? "state"
            : lower === "wire.jsonl"
              ? "wire"
              : lower === "metadata.json"
                ? "metadata"
                : relPath.includes("snapshots/")
                  ? "compressed-snapshot"
                  : "session-log";
        out.push({ logicalPath: relPath, role, bytes: readFileSync(full) });
      }
    }
  };
  walk(dirPath);
  return out;
}

export function detectNativeHarnessFromPath(inputPath: string): BuiltinHarnessId {
  const resolved = resolve(inputPath);
  const st = statSync(resolved);

  if (st.isDirectory()) {
    const arts = collectDirectoryArtifacts(resolved);
    if (arts.some(a => a.logicalPath.endsWith("state.json") || a.logicalPath.endsWith("wire.jsonl"))) {
      return "kimi";
    }
    if (arts.some(a => a.logicalPath.includes("snapshots/") || a.logicalPath.endsWith("metadata.json"))) {
      return "minimax";
    }
    if (arts.some(a => a.logicalPath.includes(".system_generated/logs/transcript"))) {
      return "antigravity";
    }
    throw new Error(`unable to identify harness directory layout: ${resolved}`);
  }

  const raw = readFileSync(resolved);
  if (isSqliteBuffer(raw)) {
    return detectSqliteHarness(resolved);
  }

  const decoded = isZstdBytes(raw) ? decodeZstdBytes(raw) : raw;
  const text = Buffer.from(decoded).toString("utf8").trim();
  const normalizedPath = resolved.replaceAll("\\", "/").toLowerCase();
  const fname = basename(resolved).toLowerCase();

  // Single JSON document
  if (text.startsWith("{") && !text.includes("\n{")) {
    try {
      const doc = JSON.parse(text) as Record<string, unknown>;
      if (doc.requests !== undefined && (doc.requesterUsername !== undefined || doc.sessionId !== undefined)) {
        return "copilot";
      }
      if (doc.agents !== undefined && (fname === "state.json" || doc.sessionId !== undefined)) {
        return "kimi";
      }
      if (doc.conversation_id !== undefined || fname.includes("kiro")) {
        return "kiro";
      }
      if (doc.snapshot !== undefined || fname.includes("minimax")) {
        return "minimax";
      }
    } catch {
      // fall through to JSONL
    }
  }

  const firstLine = text.split(/\r?\n/).find(l => l.trim().length > 0);
  if (!firstLine) throw new Error(`empty native harness file: ${resolved}`);
  const first = JSON.parse(firstLine) as Record<string, unknown>;
  const firstType = String(first.type ?? "");

  if (["session_meta", "turn_context", "response_item", "event_msg"].includes(firstType)) return "codex";
  if (
    first.sessionId !== undefined &&
    (first.parentUuid !== undefined ||
      first.isSidechain !== undefined ||
      (first.uuid !== undefined && ["user", "assistant", "system", "summary"].includes(firstType)) ||
      firstType === "queue-operation")
  ) {
    return "claude";
  }
  if (first.channel !== undefined || firstType.startsWith("bot/") || normalizedPath.includes("ds-bot")) {
    return "ds-bot";
  }
  if (
    (firstType === "session" && (first.delegationDepth !== undefined || first.createdAt !== undefined)) ||
    (firstType.includes("/") && (first.seq !== undefined || first.data !== undefined))
  ) {
    return "deepseek";
  }
  if (firstType === "session") {
    if (first.harness === "omp" || first.agent === "omp" || fname.includes("omp") || normalizedPath.includes("/.omp/")) {
      return "omp";
    }
    if (first.conversation_id !== undefined) return "kiro";
    return "pi";
  }
  if (first.harness === "codexhost-antigravity" || first.codexhost === true || normalizedPath.includes("codexhost")) {
    return "codexhost-antigravity";
  }
  if (first.harness === "antigravity-cli" || normalizedPath.includes("antigravity-cli")) {
    return "antigravity-cli";
  }
  if (
    first.conversationId !== undefined ||
    first.stepId !== undefined ||
    normalizedPath.includes(".system_generated/logs") ||
    fname.startsWith("transcript")
  ) {
    return "antigravity";
  }
  if (fname === "wire.jsonl" || firstType.startsWith("user.") || firstType.startsWith("assistant.")) {
    return "kimi";
  }
  if (first.requestId !== undefined || first.v !== undefined || normalizedPath.includes("copilot")) {
    return "copilot";
  }
  if (first.conversation_id !== undefined || normalizedPath.includes("kiro")) {
    return "kiro";
  }
  if (normalizedPath.includes("minimax")) return "minimax";
  return "pi";
}

/**
 * Read a file, Zstd archive, SQLite database, or multi-artifact session directory
 * from disk and parse it into a validated `SessionBundle`.
 */
export function parseHarnessPathToBundle(
  inputPath: string,
  options: { readonly provider?: string; readonly sessionId?: string } = {},
): SessionBundle {
  assertSafePathInput(inputPath, "inputPath");
  const resolved = resolve(inputPath);
  const st = statSync(resolved);
  const provider: BuiltinHarnessId = options.provider
    ? (() => {
        const p = resolveBuiltinHarness(options.provider);
        if (!p) throw new Error(`unsupported harness provider: ${options.provider}`);
        return p;
      })()
    : detectNativeHarnessFromPath(resolved);

  if (st.isDirectory()) {
    const artifacts = collectDirectoryArtifacts(resolved);
    if (provider === "antigravity") {
      const transcript = artifacts.find(a => a.logicalPath.includes("transcript"));
      if (!transcript) throw new Error(`no transcript.jsonl found under ${resolved}`);
      return parseHarnessArtifactToBundle("antigravity", [transcript], { sessionId: options.sessionId });
    }
    return parseHarnessArtifactToBundle(provider, artifacts, { sessionId: options.sessionId });
  }

  const bytes = readFileSync(resolved);
  if (isSqliteBuffer(bytes)) {
    return parseSqliteFileToBundle(provider, resolved, { sessionId: options.sessionId });
  }

  return parseHarnessArtifactToBundle(
    provider,
    [{ logicalPath: basename(resolved), bytes, role: "primary" }],
    { sessionId: options.sessionId, logicalPath: basename(resolved) },
  );
}
