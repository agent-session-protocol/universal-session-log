/**
 * Node.js v24 built-in `node:sqlite` (`DatabaseSync`) materializer & readback parser
 * for the 5 SQLite harnesses (`dimagent`, `opencode`, `devin`, `hermes`, `zcode`)
 * and 2 hybrid SQLite modes (`copilot` `session-store.db`, `kiro` `data.sqlite3`).
 *
 * Node-only module — NEVER imported by `src/browser.ts`.
 */

import { checkedPath } from "./safe-path.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { BuiltinHarnessId, SessionBundle } from "../bundle.js";
import { buildHarnessBundle, type ParsedHarnessMessage, type ParsedHarnessUnknown } from "./bundle-builder.js";
import { asRecord, nonEmptyString, parseNativeBlocks, type JsonRecord } from "./common.js";
import { HarnessCollisionError, type SqliteSynthesisPlan } from "./types.js";

export const SQLITE_MAGIC_PREFIX = "SQLite format 3\0";

export function isSqliteBuffer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 16) return false;
  for (let i = 0; i < 16; i++) {
    if (bytes[i] !== SQLITE_MAGIC_PREFIX.charCodeAt(i)) return false;
  }
  return true;
}

function asSqlParams(params: readonly (string | number | null | Uint8Array)[]): SQLInputValue[] {
  return params.map(p => (p instanceof Uint8Array ? p : p));
}

function checkDatabasePath(path: string): void {
  for (const suffix of ["", "-wal", "-journal", "-shm"]) checkedPath(path + suffix);
}

/** Probe for an existing native ID without creating or mutating the database. */
export function sqliteSessionExists(dbPath: string, plan: SqliteSynthesisPlan): boolean {
  checkDatabasePath(dbPath);
  if (!existsSync(dbPath)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare(plan.existsCheckSql).get(...asSqlParams(plan.existsCheckParams));
    return row !== undefined;
  } catch {
    // Table may not exist yet in an empty/fresh DB.
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

export interface MaterializeSqliteResult {
  readonly dbPath: string;
  readonly existed: boolean;
  readonly sessionExisted: boolean;
  readonly overwritten: boolean;
  readonly rowsInserted: number;
  readonly dryRun: boolean;
}

/**
 * Materialize a deterministic `SqliteSynthesisPlan` into a real SQLite database
 * using Node v24 built-in `node:sqlite` (`DatabaseSync`).
 */
export function materializeSqlitePlan(
  dbPath: string,
  plan: SqliteSynthesisPlan,
  options: { readonly overwrite?: boolean; readonly dryRun?: boolean } = {},
): MaterializeSqliteResult {
  const overwrite = options.overwrite === true;
  const dryRun = options.dryRun === true;
  checkDatabasePath(dbPath);
  const existed = existsSync(dbPath);
  const sessionExisted = existed ? sqliteSessionExists(dbPath, plan) : false;

  if (sessionExisted && !overwrite) {
    throw new HarnessCollisionError(
      plan.provider,
      plan.nativeSessionId,
      dbPath,
      `SQLite session "${plan.nativeSessionId}" already exists in ${dbPath}; pass --overwrite to replace`,
    );
  }

  if (dryRun) {
    return {
      dbPath,
      existed,
      sessionExisted,
      overwritten: sessionExisted && overwrite,
      rowsInserted: 0,
      dryRun: true,
    };
  }

  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  if (!existed) {
    try {
      writeFileSync(dbPath, "", { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  checkDatabasePath(dbPath);
  const db = new DatabaseSync(dbPath);
  let rowsInserted = 0;
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    for (const ddl of plan.ddl) {
      db.exec(ddl);
    }

    const existsNow = db.prepare(plan.existsCheckSql).get(...asSqlParams(plan.existsCheckParams)) !== undefined;
    if (existsNow && !overwrite) {
      throw new HarnessCollisionError(
        plan.provider,
        plan.nativeSessionId,
        dbPath,
        `SQLite session "${plan.nativeSessionId}" already exists in ${dbPath}; pass --overwrite to replace`,
      );
    }

    try {
      if (existsNow && overwrite) {
        for (const del of plan.deleteExistingStatements) {
          db.prepare(del.sql).run(...asSqlParams(del.params));
        }
      }
      for (const stmt of plan.statements) {
        db.prepare(stmt.sql).run(...asSqlParams(stmt.params));
        rowsInserted += 1;
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw error;
    }

    return {
      dbPath,
      existed,
      sessionExisted: existsNow,
      overwritten: existsNow && overwrite,
      rowsInserted,
      dryRun: false,
    };
  } finally {
    try {
      db.close();
    } catch {
      // ignore close error
    }
  }
}

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  return new Set(rows.map(r => String(r.name)));
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const safe = table.replaceAll('"', '""');
  const rows = db.prepare(`PRAGMA table_info("${safe}")`).all() as Array<{ name: string }>;
  return new Set(rows.map(r => String(r.name)));
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function normalizeRole(raw: unknown): ParsedHarnessMessage["role"] {
  const r = String(raw ?? "unknown").toLowerCase();
  if (r === "user" || r === "human") return "user";
  if (r === "assistant" || r === "model") return "assistant";
  if (r === "system") return "system";
  if (r === "tool" || r === "toolresult" || r === "tool_result") return "tool";
  return "unknown";
}

function truthyFlag(v: unknown): boolean {
  return v === true || v === 1 || v === 1n || v === "1" || v === "true";
}

function computeActiveIds(
  nodes: ReadonlyArray<{ id: string; parentId?: string }>,
  headId?: string,
): { hasTree: boolean; activeIds: Set<string> } {
  const parentMap = new Map<string, string | undefined>();
  let hasParent = false;
  let lastId: string | undefined;
  for (const n of nodes) {
    parentMap.set(n.id, n.parentId);
    if (n.parentId) hasParent = true;
    lastId = n.id;
  }
  if (!hasParent && !headId) {
    return { hasTree: false, activeIds: new Set(nodes.map(n => n.id)) };
  }
  const leaf = headId && parentMap.has(headId) ? headId : lastId;
  const active = new Set<string>();
  let cur = leaf;
  let guard = 0;
  while (cur && guard <= nodes.length + 1) {
    if (active.has(cur)) break;
    active.add(cur);
    cur = parentMap.get(cur);
    guard++;
  }
  return { hasTree: true, activeIds: active };
}

/**
 * Inspect SQLite table/column signatures to identify which built-in harness owns `dbPath`.
 */
export function detectSqliteHarness(dbPath: string): BuiltinHarnessId {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = tableNames(db);
    const fname = basename(dbPath).toLowerCase();
    if (tables.has("session") && tables.has("message") && tables.has("part")) return "opencode";
    if (tables.has("session_states") || fname.includes("dimcode") || fname.includes("dimagent")) return "dimagent";
    if (tables.has("messages") && tableColumns(db, "messages").has("orderKey")) return "dimagent";
    if (tables.has("conversations_v2") || tables.has("conversations")) return "kiro";
    if (tables.has("turns") && tableColumns(db, "turns").has("user_message")) return "copilot";
    if (
      tables.has("compactions") ||
      tables.has("compaction_history") ||
      fname === "state.db" ||
      fname.includes("hermes") ||
      (tables.has("messages") && tableColumns(db, "messages").has("compacted"))
    ) {
      return "hermes";
    }
    if (
      fname.includes("zcode") ||
      (tables.has("messages") && tableColumns(db, "messages").has("rewound")) ||
      (tables.has("sessions") && tableColumns(db, "sessions").has("head_message_id"))
    ) {
      return "zcode";
    }
    if (
      fname.includes("opencode") ||
      (tables.has("sessions") && tableColumns(db, "sessions").has("revert_message_id")) ||
      (tables.has("messages") && tableColumns(db, "messages").has("reverted"))
    ) {
      return "opencode";
    }
    if (
      fname.includes("devin") ||
      (tables.has("sessions") && tableColumns(db, "sessions").has("head_id")) ||
      (tables.has("messages") && tableColumns(db, "messages").has("parent_id"))
    ) {
      return "devin";
    }
    if (fname.includes("copilot") || fname === "session-store.db") return "copilot";
    if (fname === "db.sqlite") return "zcode";
    return "devin";
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Parse a SQLite database produced by (or native to) any of the 7 SQLite-backed
 * built-in harnesses back into a validated `asp-bundle/v2` `SessionBundle`.
 */
export function parseSqliteFileToBundle(
  provider: BuiltinHarnessId,
  dbPath: string,
  options: { readonly sessionId?: string } = {},
): SessionBundle {
  const bytes = readFileSync(dbPath);
  const logicalPath = basename(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = tableNames(db);
    const snapshotSemantics =
      "SHA-256 attests the SQLite database file bytes read via read-only node:sqlite DatabaseSync.";

    // 1. Dimagent (`dimcode.sqlite`)
    if (provider === "dimagent") {
      const sessionRow = (
        options.sessionId
          ? db.prepare("SELECT * FROM sessions WHERE sessionId = ?").get(options.sessionId)
          : db.prepare("SELECT * FROM sessions ORDER BY createdAt ASC LIMIT 1").get()
      ) as JsonRecord | undefined;
      if (!sessionRow) throw new Error(`dimagent session not found in ${dbPath}`);
      const sid = String(sessionRow.sessionId);
      const rows = db
        .prepare("SELECT * FROM messages WHERE sessionId = ? ORDER BY orderKey ASC, rowid ASC")
        .all(sid) as JsonRecord[];
      const messages: ParsedHarnessMessage[] = rows.map(row => {
        const parts = parseMaybeJson(row.parts);
        const meta = asRecord(parseMaybeJson(row.metadata));
        const toolMeta = asRecord(parseMaybeJson(row.toolMetadata));
        const role = normalizeRole(row.role);
        const inactive = meta.visibility === "inactive" || meta.inactive === true;
        return {
          nativeId: String(row.messageId),
          role,
          blocks: parseNativeBlocks(parts),
          timestamp: row.createdAt as string | number | undefined,
          model: nonEmptyString(meta.model),
          usage: meta.usage,
          toolCallId: nonEmptyString(toolMeta.toolCallId),
          toolName: nonEmptyString(toolMeta.toolName),
          inactive,
          inactiveReason: inactive ? (nonEmptyString(meta.inactiveReason) ?? "inactive") : undefined,
        };
      });
      return buildHarnessBundle({
        provider: "dimagent",
        nativeSessionId: sid,
        cwd: nonEmptyString(sessionRow.cwd),
        createdAt: sessionRow.createdAt as string | number | undefined,
        messages,
        sourceArtifacts: [{ bytes, logicalPath, role: "sqlite-snapshot", captureMode: "sqlite-backup" }],
        snapshotSemantics,
      });
    }

    // 2. OpenCode (`opencode.db` V2 `session/message/part` or V1 `sessions/messages`)
    if (provider === "opencode") {
      if (tables.has("session") && tables.has("message")) {
        const sessionRow = (
          options.sessionId
            ? db.prepare("SELECT * FROM session WHERE id = ?").get(options.sessionId)
            : db.prepare("SELECT * FROM session ORDER BY time_created ASC LIMIT 1").get()
        ) as JsonRecord | undefined;
        if (!sessionRow) throw new Error(`opencode V2 session not found in ${dbPath}`);
        const sid = String(sessionRow.id);
        const revertObj = asRecord(parseMaybeJson(sessionRow.revert));
        const revertMsgId = nonEmptyString(revertObj.messageID) ?? nonEmptyString(revertObj.messageId);

        const partsByMsg = new Map<string, unknown[]>();
        if (tables.has("part")) {
          const partRows = db
            .prepare("SELECT * FROM part WHERE session_id = ? ORDER BY time_created ASC, rowid ASC")
            .all(sid) as JsonRecord[];
          for (const p of partRows) {
            const mid = String(p.message_id);
            const list = partsByMsg.get(mid) ?? [];
            list.push(parseMaybeJson(p.data));
            partsByMsg.set(mid, list);
          }
        }

        const msgRows = db
          .prepare("SELECT * FROM message WHERE session_id = ? ORDER BY time_created ASC, rowid ASC")
          .all(sid) as JsonRecord[];
        const messages: ParsedHarnessMessage[] = msgRows.map(m => {
          const mid = String(m.id);
          const data = asRecord(parseMaybeJson(m.data));
          const isReverted = truthyFlag(m.reverted) || truthyFlag(data.reverted) || revertMsgId === mid;
          const parts = partsByMsg.get(mid) ?? [];
          return {
            nativeId: mid,
            role: normalizeRole(data.role ?? m.role),
            blocks: parseNativeBlocks(parts.length > 0 ? parts : data.content),
            timestamp: (m.time_created ?? asRecord(data.time).created) as string | number | undefined,
            model: nonEmptyString(data.modelID) ?? nonEmptyString(data.model),
            usage: data.usage,
            toolCallId: nonEmptyString(data.toolCallId),
            toolName: nonEmptyString(data.toolName),
            inactive: isReverted,
            inactiveReason: isReverted ? "reverted" : undefined,
          };
        });
        return buildHarnessBundle({
          provider: "opencode",
          nativeSessionId: sid,
          cwd: nonEmptyString(sessionRow.directory),
          createdAt: sessionRow.time_created as string | number | undefined,
          messages,
          sourceArtifacts: [{ bytes, logicalPath, role: "sqlite-snapshot", captureMode: "sqlite-backup" }],
          snapshotSemantics,
        });
      }

      // OpenCode V1 fallback (`sessions` + `messages`)
      const sessionRow = (
        options.sessionId
          ? db.prepare("SELECT * FROM sessions WHERE id = ?").get(options.sessionId)
          : db.prepare("SELECT * FROM sessions ORDER BY rowid ASC LIMIT 1").get()
      ) as JsonRecord | undefined;
      if (!sessionRow) throw new Error(`opencode V1 session not found in ${dbPath}`);
      const sid = String(sessionRow.id);
      const msgRows = db
        .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY rowid ASC")
        .all(sid) as JsonRecord[];
      const messages: ParsedHarnessMessage[] = msgRows.map(m => {
        const isReverted = truthyFlag(m.reverted) || nonEmptyString(sessionRow.revert_message_id) === String(m.id);
        return {
          nativeId: String(m.id),
          role: normalizeRole(m.role),
          blocks: parseNativeBlocks(parseMaybeJson(m.parts ?? m.content)),
          timestamp: m.created_at as string | number | undefined,
          inactive: isReverted,
          inactiveReason: isReverted ? "reverted" : undefined,
        };
      });
      return buildHarnessBundle({
        provider: "opencode",
        nativeSessionId: sid,
        cwd: nonEmptyString(sessionRow.directory),
        createdAt: sessionRow.created_at as string | number | undefined,
        messages,
        sourceArtifacts: [{ bytes, logicalPath, role: "sqlite-snapshot", captureMode: "sqlite-backup" }],
        snapshotSemantics,
      });
    }

    // 3. Devin (`sessions.db` with head_id + parent_id unreachable rewind detection)
    if (provider === "devin") {
      const sessionRow = (
        options.sessionId
          ? db.prepare("SELECT * FROM sessions WHERE id = ?").get(options.sessionId)
          : db.prepare("SELECT * FROM sessions ORDER BY created_at ASC LIMIT 1").get()
      ) as JsonRecord | undefined;
      if (!sessionRow) throw new Error(`devin session not found in ${dbPath}`);
      const sid = String(sessionRow.id);
      const headId = nonEmptyString(sessionRow.head_id);
      const rows = db
        .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY rowid ASC")
        .all(sid) as JsonRecord[];
      const nodes = rows.map(r => ({ id: String(r.id), parentId: nonEmptyString(r.parent_id) }));
      const { hasTree, activeIds } = computeActiveIds(nodes, headId);
      const messages: ParsedHarnessMessage[] = rows.map(r => {
        const id = String(r.id);
        const parsedContent = parseMaybeJson(r.content);
        const obj = asRecord(parsedContent);
        const blocks = Array.isArray(obj.blocks) ? parseNativeBlocks(obj.blocks) : parseNativeBlocks(parsedContent);
        const unreachable = hasTree && !activeIds.has(id);
        return {
          nativeId: id,
          parentNativeId: nonEmptyString(r.parent_id),
          role: normalizeRole(r.role),
          blocks,
          timestamp: r.created_at as string | number | undefined,
          model: nonEmptyString(obj.model),
          usage: obj.usage,
          toolCallId: nonEmptyString(obj.toolCallId),
          toolName: nonEmptyString(obj.toolName),
          inactive: unreachable,
          inactiveReason: unreachable ? "unreachable" : undefined,
        };
      });
      return buildHarnessBundle({
        provider: "devin",
        nativeSessionId: sid,
        cwd: nonEmptyString(sessionRow.cwd),
        createdAt: sessionRow.created_at as string | number | undefined,
        messages,
        sourceArtifacts: [{ bytes, logicalPath, role: "sqlite-snapshot", captureMode: "sqlite-backup" }],
        snapshotSemantics,
      });
    }

    // 4. Hermes (`state.db` with compacted/reverted flags + compactions table)
    if (provider === "hermes") {
      const sessionRow = (
        options.sessionId
          ? db.prepare("SELECT * FROM sessions WHERE id = ?").get(options.sessionId)
          : db.prepare("SELECT * FROM sessions ORDER BY created_at ASC LIMIT 1").get()
      ) as JsonRecord | undefined;
      if (!sessionRow) throw new Error(`hermes session not found in ${dbPath}`);
      const sid = String(sessionRow.id);
      const rows = db
        .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY rowid ASC")
        .all(sid) as JsonRecord[];
      const messages: ParsedHarnessMessage[] = rows.map(r => {
        const compacted = truthyFlag(r.compacted);
        const reverted = truthyFlag(r.reverted);
        const inactive = compacted || reverted;
        const blocks = parseNativeBlocks(parseMaybeJson(r.content));
        const calls = parseMaybeJson(r.tool_calls);
        if (Array.isArray(calls)) {
          for (const call of calls) {
            if (!blocks.some(b => b.type === "tool-call" && b.toolCallId === call.id)) {
              blocks.push(...parseNativeBlocks([{ ...call, type: "tool_call" }]));
            }
          }
        }
        return {
          nativeId: String(r.id),
          role: normalizeRole(r.role),
          blocks,
          timestamp: (r.timestamp ?? r.created_at) as string | number | undefined,
          model: nonEmptyString(sessionRow.model),
          inactive,
          inactiveReason: compacted ? "compacted" : reverted ? "reverted" : undefined,
        };
      });
      const unknowns: ParsedHarnessUnknown[] = [];
      if (tables.has("compactions")) {
        const compRows = db
          .prepare("SELECT * FROM compactions WHERE session_id = ? ORDER BY rowid ASC")
          .all(sid) as JsonRecord[];
        for (const c of compRows) {
          unknowns.push({
            nativeType: "hermes.compactions",
            value: { id: c.id, summary: c.summary, created_at: c.created_at },
            nativeEventId: String(c.id),
            timestamp: c.created_at as string | number | undefined,
          });
        }
      }
      return buildHarnessBundle({
        provider: "hermes",
        nativeSessionId: sid,
        cwd: nonEmptyString(sessionRow.cwd),
        createdAt: sessionRow.created_at as string | number | undefined,
        messages,
        unknowns,
        sourceArtifacts: [{ bytes, logicalPath, role: "sqlite-snapshot", captureMode: "sqlite-backup" }],
        snapshotSemantics,
      });
    }

    // 5. ZCode (`db.sqlite` with head_message_id + parent_id + rewound)
    if (provider === "zcode") {
      const sessionRow = (
        options.sessionId
          ? db.prepare("SELECT * FROM sessions WHERE id = ?").get(options.sessionId)
          : db.prepare("SELECT * FROM sessions ORDER BY created_at ASC LIMIT 1").get()
      ) as JsonRecord | undefined;
      if (!sessionRow) throw new Error(`zcode session not found in ${dbPath}`);
      const sid = String(sessionRow.id);
      const headId = nonEmptyString(sessionRow.head_message_id);
      const rows = db
        .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY rowid ASC")
        .all(sid) as JsonRecord[];
      const nodes = rows.map(r => ({ id: String(r.id), parentId: nonEmptyString(r.parent_id) }));
      const { hasTree, activeIds } = computeActiveIds(nodes, headId);
      const messages: ParsedHarnessMessage[] = rows.map(r => {
        const id = String(r.id);
        const isRewound = truthyFlag(r.rewound) || (hasTree && !activeIds.has(id));
        return {
          nativeId: id,
          parentNativeId: nonEmptyString(r.parent_id),
          role: normalizeRole(r.role),
          blocks: parseNativeBlocks(parseMaybeJson(r.content)),
          timestamp: r.created_at as string | number | undefined,
          inactive: isRewound,
          inactiveReason: isRewound ? "rewound" : undefined,
        };
      });
      return buildHarnessBundle({
        provider: "zcode",
        nativeSessionId: sid,
        cwd: nonEmptyString(sessionRow.cwd),
        createdAt: sessionRow.created_at as string | number | undefined,
        messages,
        sourceArtifacts: [{ bytes, logicalPath, role: "sqlite-snapshot", captureMode: "sqlite-backup" }],
        snapshotSemantics,
      });
    }

    // 6. Copilot Chronicle SQLite (`session-store.db`)
    if (provider === "copilot") {
      const sessionRow = (
        options.sessionId
          ? db.prepare("SELECT * FROM sessions WHERE id = ?").get(options.sessionId)
          : db.prepare("SELECT * FROM sessions ORDER BY created_at ASC LIMIT 1").get()
      ) as JsonRecord | undefined;
      if (!sessionRow) throw new Error(`copilot sqlite session not found in ${dbPath}`);
      const sid = String(sessionRow.id);
      const messages: ParsedHarnessMessage[] = [];
      if (tables.has("messages")) {
        const rows = db
          .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY rowid ASC")
          .all(sid) as JsonRecord[];
        for (const r of rows) {
          const inactive = r.visibility === "inactive";
          messages.push({
            nativeId: String(r.id),
            role: normalizeRole(r.role),
            blocks: parseNativeBlocks(parseMaybeJson(r.content)),
            timestamp: r.timestamp as string | number | undefined,
            inactive,
            inactiveReason: inactive ? "inactive" : undefined,
          });
        }
      } else if (tables.has("turns")) {
        const rows = db
          .prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY rowid ASC")
          .all(sid) as JsonRecord[];
        for (const r of rows) {
          const tid = String(r.id ?? r.turn_index);
          if (nonEmptyString(r.user_message)) {
            messages.push({
              nativeId: `${tid}:user`,
              role: "user",
              blocks: [{ type: "text", text: String(r.user_message) }],
              timestamp: r.timestamp as string | number | undefined,
            });
          }
          if (nonEmptyString(r.assistant_response)) {
            messages.push({
              nativeId: `${tid}:assistant`,
              role: "assistant",
              blocks: [{ type: "text", text: String(r.assistant_response) }],
              timestamp: r.timestamp as string | number | undefined,
            });
          }
        }
      }
      return buildHarnessBundle({
        provider: "copilot",
        nativeSessionId: sid,
        cwd: nonEmptyString(sessionRow.cwd),
        createdAt: sessionRow.created_at as string | number | undefined,
        messages,
        sourceArtifacts: [{ bytes, logicalPath, role: "sqlite-snapshot", captureMode: "sqlite-backup" }],
        snapshotSemantics,
      });
    }

    // 7. Kiro CLI SQLite (`data.sqlite3`, `conversations_v2` / `conversations`)
    if (provider === "kiro") {
      const table = tables.has("conversations_v2") ? "conversations_v2" : "conversations";
      if (!tables.has(table)) throw new Error(`kiro sqlite missing conversations_v2/conversations in ${dbPath}`);
      const row = (
        options.sessionId && table === "conversations_v2"
          ? db.prepare(`SELECT * FROM ${table} WHERE conversation_id = ?`).get(options.sessionId)
          : db.prepare(`SELECT * FROM ${table} ORDER BY rowid ASC LIMIT 1`).get()
      ) as JsonRecord | undefined;
      if (!row) throw new Error(`kiro sqlite conversation not found in ${dbPath}`);
      const val = asRecord(parseMaybeJson(row.value));
      const sid = nonEmptyString(row.conversation_id) ?? nonEmptyString(val.conversation_id) ?? "kiro-session";
      const cwd = nonEmptyString(val.cwd) ?? nonEmptyString(row.key);
      const rawItems = Array.isArray(val.messages) ? val.messages : Array.isArray(val.history) ? val.history : [];
      const messages: ParsedHarnessMessage[] = [];
      rawItems.forEach((raw, idx) => {
        const item = asRecord(raw);
        if (item.user !== undefined || item.assistant !== undefined) {
          if (item.user !== undefined) {
            messages.push({
              nativeId: `${sid}:h${idx}:user`,
              role: "user",
              blocks: parseNativeBlocks(item.user),
              timestamp: row.created_at as string | number | undefined,
            });
          }
          if (item.assistant !== undefined) {
            messages.push({
              nativeId: `${sid}:h${idx}:assistant`,
              role: "assistant",
              blocks: parseNativeBlocks(item.assistant),
              timestamp: row.created_at as string | number | undefined,
            });
          }
        } else {
          const inactive = item.visibility === "inactive";
          messages.push({
            nativeId: nonEmptyString(item.id) ?? `km:${idx}`,
            role: normalizeRole(item.role),
            blocks: parseNativeBlocks(item.content),
            timestamp: (item.timestamp ?? row.created_at) as string | number | undefined,
            model: nonEmptyString(item.model),
            usage: item.usage,
            toolCallId: nonEmptyString(item.toolCallId),
            toolName: nonEmptyString(item.toolName),
            inactive,
            inactiveReason: inactive ? "inactive" : undefined,
          });
        }
      });
      return buildHarnessBundle({
        provider: "kiro",
        nativeSessionId: sid,
        cwd,
        createdAt: (row.created_at ?? val.created_at) as string | number | undefined,
        messages,
        sourceArtifacts: [{ bytes, logicalPath, role: "sqlite-snapshot", captureMode: "sqlite-backup" }],
        snapshotSemantics,
      });
    }

    throw new Error(`harness "${provider}" does not support SQLite readback`);
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}
