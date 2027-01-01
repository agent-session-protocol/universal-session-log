/**
 * Deterministic SQLite DDL + parameterized transaction batch generators
 * for the 5 SQLite harnesses (`dimagent`, `opencode`, `devin`, `hermes`, `zcode`)
 * and 2 hybrid SQLite modes (`copilot` `session-store.db`, `kiro` `data.sqlite3`).
 *
 * Pure TypeScript — strictly zero `node:*` imports so plans are inspectable,
 * diffable, and testable in both Node and browser environments.
 */

import {
  blocksToPlainText,
  pureStableId,
  serializeBlocksNative,
  type ExtractedSession,
} from "./common.js";
import type { BuiltinHarnessId, SqliteStatement, SqliteSynthesisPlan } from "./types.js";

function dimOrderKey(timestampMs: number, seq: number): string {
  const hex = Number.isFinite(timestampMs) && timestampMs >= 0
    ? Math.floor(timestampMs).toString(16).padStart(12, "0").slice(0, 12)
    : "000000000000";
  return `01${hex}-${String(seq % 10000).padStart(4, "0")}`;
}

export function buildDimagentSqlitePlan(session: ExtractedSession): {
  readonly plan: SqliteSynthesisPlan;
  readonly loss: readonly string[];
} {
  const sid = session.nativeSessionId;
  const loss: string[] = [];
  const ddl = [
    `CREATE TABLE IF NOT EXISTS sessions (
      sessionId TEXT PRIMARY KEY,
      cwd TEXT NOT NULL DEFAULT '',
      title TEXT,
      status TEXT NOT NULL,
      tags TEXT,
      heldBy TEXT,
      heldAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      version INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS session_states (
      sessionId TEXT PRIMARY KEY,
      selectedProviderId TEXT,
      selectedModelId TEXT,
      insertionCursor TEXT,
      settings TEXT,
      permissionSettings TEXT,
      currentMode TEXT,
      version INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS messages (
      messageId TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      role TEXT NOT NULL,
      parts TEXT NOT NULL,
      attachments TEXT,
      toolMetadata TEXT,
      metadata TEXT,
      orderKey TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )`,
  ];

  const statements: SqliteStatement[] = [
    {
      sql: `INSERT INTO sessions (sessionId, cwd, title, status, tags, heldBy, heldAt, createdAt, updatedAt, version)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [sid, session.cwd, session.title, "active", null, null, null, session.createdAt, session.updatedAt, 1],
    },
    {
      sql: `INSERT INTO session_states (sessionId, selectedProviderId, selectedModelId, insertionCursor, settings, permissionSettings, currentMode, version)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [sid, null, session.model ?? null, null, null, null, "default", 1],
    },
  ];

  let seq = 0;
  for (const m of session.messages) {
    const messageId = `msg_${pureStableId([sid, m.id, seq])}`;
    const role = m.role === "tool" ? "tool_result" : m.role === "user" || m.role === "assistant" || m.role === "system" ? m.role : "unknown";
    const parts = serializeBlocksNative(m.blocks);
    const toolCalls = m.blocks
      .filter(b => b.type === "tool-call")
      .map(b => (b.type === "tool-call" ? { id: b.toolCallId, name: b.name, status: "completed" } : null))
      .filter(Boolean);
    const toolMetadata =
      m.role === "tool"
        ? JSON.stringify({
            runId: m.runId,
            toolCallId: m.toolCallId ?? "",
            toolResultId: m.toolResultId ?? "",
            toolName: m.toolName ?? "",
            status: m.toolIsError ? "error" : "success",
          })
        : toolCalls.length > 0
          ? JSON.stringify({ runId: m.runId, toolCalls })
          : null;
    const metadata = JSON.stringify({
      runId: m.runId,
      ...(m.inactive ? { visibility: "inactive", inactive: true, inactiveReason: m.inactiveReason ?? "inactive" } : {}),
      ...(m.model ? { model: m.model } : {}),
      ...(m.usage !== undefined ? { usage: m.usage } : {}),
    });

    statements.push({
      sql: `INSERT INTO messages (messageId, sessionId, role, parts, attachments, toolMetadata, metadata, orderKey, createdAt, updatedAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        messageId,
        sid,
        role,
        JSON.stringify(parts),
        null,
        toolMetadata,
        metadata,
        dimOrderKey(m.createdAtMs, seq++),
        m.createdAt,
        m.updatedAt,
      ],
    });
  }

  return {
    plan: {
      provider: "dimagent",
      dbFileName: "dimcode.sqlite",
      logicalPath: "dimcode.sqlite",
      nativeSessionId: sid,
      ddl,
      existsCheckSql: "SELECT 1 FROM sessions WHERE sessionId = ? LIMIT 1",
      existsCheckParams: [sid],
      deleteExistingStatements: [
        { sql: "DELETE FROM messages WHERE sessionId = ?", params: [sid] },
        { sql: "DELETE FROM session_states WHERE sessionId = ?", params: [sid] },
        { sql: "DELETE FROM sessions WHERE sessionId = ?", params: [sid] },
      ],
      statements,
    },
    loss,
  };
}

export function buildOpencodeSqlitePlan(session: ExtractedSession): {
  readonly plan: SqliteSynthesisPlan;
  readonly loss: readonly string[];
} {
  const sid = session.nativeSessionId;
  const ddl = [
    `CREATE TABLE IF NOT EXISTS session (
      id TEXT PRIMARY KEY,
      directory TEXT,
      title TEXT,
      parent_id TEXT,
      revert TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL,
      reverted INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    )`,
  ];

  // Assign deterministic message IDs first so session.revert can reference the first reverted message if any.
  const msgIds = session.messages.map((m, i) => `ocm_${pureStableId([sid, m.id, i]).slice(0, 16)}`);
  const firstInactiveIdx = session.messages.findIndex(m => m.inactive);
  const revertJson =
    firstInactiveIdx >= 0
      ? JSON.stringify({ messageID: msgIds[firstInactiveIdx] })
      : null;

  const statements: SqliteStatement[] = [
    {
      sql: `INSERT INTO session (id, directory, title, parent_id, revert, time_created, time_updated)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [sid, session.cwd, session.title, null, revertJson, session.createdAtMs, session.updatedAtMs],
    },
  ];

  for (let i = 0; i < session.messages.length; i++) {
    const m = session.messages[i]!;
    const mid = msgIds[i]!;
    const msgData = {
      id: mid,
      sessionID: sid,
      role: m.role,
      reverted: m.inactive,
      ...(m.model ? { modelID: m.model } : {}),
      ...(m.usage !== undefined ? { usage: m.usage } : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
      ...(m.toolName ? { toolName: m.toolName } : {}),
      time: { created: m.createdAtMs, updated: m.updatedAtMs },
    };
    statements.push({
      sql: `INSERT INTO message (id, session_id, time_created, time_updated, data, reverted)
            VALUES (?, ?, ?, ?, ?, ?)`,
      params: [mid, sid, m.createdAtMs, m.updatedAtMs, JSON.stringify(msgData), m.inactive ? 1 : 0],
    });

    const nativeParts = serializeBlocksNative(m.blocks);
    for (let pIdx = 0; pIdx < nativeParts.length; pIdx++) {
      const partId = `ocp_${pureStableId([sid, mid, pIdx]).slice(0, 16)}`;
      statements.push({
        sql: `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
              VALUES (?, ?, ?, ?, ?, ?)`,
        params: [partId, mid, sid, m.createdAtMs, m.updatedAtMs, JSON.stringify(nativeParts[pIdx])],
      });
    }
  }

  return {
    plan: {
      provider: "opencode",
      dbFileName: "opencode.db",
      logicalPath: "opencode.db",
      nativeSessionId: sid,
      ddl,
      existsCheckSql: "SELECT 1 FROM session WHERE id = ? LIMIT 1",
      existsCheckParams: [sid],
      deleteExistingStatements: [
        { sql: "DELETE FROM part WHERE session_id = ?", params: [sid] },
        { sql: "DELETE FROM message WHERE session_id = ?", params: [sid] },
        { sql: "DELETE FROM session WHERE id = ?", params: [sid] },
      ],
      statements,
    },
    loss: [],
  };
}

export function buildDevinSqlitePlan(session: ExtractedSession): {
  readonly plan: SqliteSynthesisPlan;
  readonly loss: readonly string[];
} {
  const sid = session.nativeSessionId;
  const ddl = [
    `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT,
      title TEXT,
      head_id TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      parent_id TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
  ];

  const idByMsg = new Map<string, string>();
  session.messages.forEach((m, idx) => {
    idByMsg.set(m.id, `dn_${pureStableId([sid, m.id, idx]).slice(0, 16)}`);
  });

  // Build parent_id chain: active messages form a linear head chain; inactive messages branch off the last active parent
  // so walking backwards from `sessions.head_id` visits ONLY active messages (matching Rust DevinAdapter!).
  let lastActiveId: string | null = null;
  const msgRows: Array<{ id: string; parentId: string | null; m: (typeof session.messages)[number] }> = [];
  for (const m of session.messages) {
    const id = idByMsg.get(m.id)!;
    const parentId = lastActiveId;
    msgRows.push({ id, parentId, m });
    if (!m.inactive) {
      lastActiveId = id;
    }
  }

  const statements: SqliteStatement[] = [
    {
      sql: `INSERT INTO sessions (id, cwd, title, head_id, created_at)
            VALUES (?, ?, ?, ?, ?)`,
      params: [sid, session.cwd, session.title, lastActiveId, session.createdAtMs],
    },
  ];

  for (const row of msgRows) {
    const payload = {
      blocks: serializeBlocksNative(row.m.blocks),
      ...(row.m.model ? { model: row.m.model } : {}),
      ...(row.m.usage !== undefined ? { usage: row.m.usage } : {}),
      ...(row.m.toolCallId ? { toolCallId: row.m.toolCallId } : {}),
      ...(row.m.toolName ? { toolName: row.m.toolName } : {}),
    };
    statements.push({
      sql: `INSERT INTO messages (id, session_id, parent_id, role, content, created_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      params: [row.id, sid, row.parentId, row.m.role, JSON.stringify(payload), row.m.createdAtMs],
    });
  }

  return {
    plan: {
      provider: "devin",
      dbFileName: "sessions.db",
      logicalPath: "sessions.db",
      nativeSessionId: sid,
      ddl,
      existsCheckSql: "SELECT 1 FROM sessions WHERE id = ? LIMIT 1",
      existsCheckParams: [sid],
      deleteExistingStatements: [
        { sql: "DELETE FROM messages WHERE session_id = ?", params: [sid] },
        { sql: "DELETE FROM sessions WHERE id = ?", params: [sid] },
      ],
      statements,
    },
    loss: [],
  };
}

export function buildHermesSqlitePlan(session: ExtractedSession): {
  readonly plan: SqliteSynthesisPlan;
  readonly loss: readonly string[];
} {
  const sid = session.nativeSessionId;
  const ddl = [
    `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT,
      title TEXT,
      model TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_calls TEXT,
      compacted INTEGER NOT NULL DEFAULT 0,
      reverted INTEGER NOT NULL DEFAULT 0,
      timestamp INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS compactions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
  ];

  const statements: SqliteStatement[] = [
    {
      sql: `INSERT INTO sessions (id, cwd, title, model, created_at)
            VALUES (?, ?, ?, ?, ?)`,
      params: [sid, session.cwd, session.title, session.model ?? null, session.createdAtMs],
    },
  ];

  session.messages.forEach((m, idx) => {
    const mid = `hm_${pureStableId([sid, m.id, idx]).slice(0, 16)}`;
    const toolCalls = m.blocks
      .filter(b => b.type === "tool-call")
      .map(b => (b.type === "tool-call" ? { id: b.toolCallId, name: b.name, arguments: b.arguments } : null))
      .filter(Boolean);
    const compacted = m.inactive && (m.inactiveReason === "compacted" || m.inactiveReason === "inactive") ? 1 : 0;
    const reverted = m.inactive && (m.inactiveReason === "reverted" || m.inactiveReason === "rewound" || m.inactiveReason === "unreachable") ? 1 : 0;
    statements.push({
      sql: `INSERT INTO messages (id, session_id, role, content, tool_calls, compacted, reverted, timestamp)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        mid,
        sid,
        m.role,
        JSON.stringify(serializeBlocksNative(m.blocks)),
        toolCalls.length > 0 ? JSON.stringify(toolCalls) : null,
        compacted,
        reverted,
        m.createdAtMs,
      ],
    });
  });

  for (const comp of session.compactionSummaries) {
    statements.push({
      sql: `INSERT INTO compactions (id, session_id, summary, created_at)
            VALUES (?, ?, ?, ?)`,
      params: [`${sid}:${comp.id}`, sid, comp.summary, comp.timestampMs],
    });
  }

  return {
    plan: {
      provider: "hermes",
      dbFileName: "state.db",
      logicalPath: "state.db",
      nativeSessionId: sid,
      ddl,
      existsCheckSql: "SELECT 1 FROM sessions WHERE id = ? LIMIT 1",
      existsCheckParams: [sid],
      deleteExistingStatements: [
        { sql: "DELETE FROM compactions WHERE session_id = ?", params: [sid] },
        { sql: "DELETE FROM messages WHERE session_id = ?", params: [sid] },
        { sql: "DELETE FROM sessions WHERE id = ?", params: [sid] },
      ],
      statements,
    },
    loss: [],
  };
}

export function buildZcodeSqlitePlan(session: ExtractedSession): {
  readonly plan: SqliteSynthesisPlan;
  readonly loss: readonly string[];
} {
  const sid = session.nativeSessionId;
  const ddl = [
    `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT,
      title TEXT,
      head_message_id TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      parent_id TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      rewound INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`,
  ];

  let lastActiveId: string | null = null;
  const rows = session.messages.map((m, idx) => {
    const id = `zm_${pureStableId([sid, m.id, idx]).slice(0, 16)}`;
    const parentId = lastActiveId;
    if (!m.inactive) lastActiveId = id;
    return { id, parentId, m };
  });

  const statements: SqliteStatement[] = [
    {
      sql: `INSERT INTO sessions (id, cwd, title, head_message_id, created_at)
            VALUES (?, ?, ?, ?, ?)`,
      params: [sid, session.cwd, session.title, lastActiveId, session.createdAtMs],
    },
  ];

  for (const row of rows) {
    statements.push({
      sql: `INSERT INTO messages (id, session_id, parent_id, role, content, rewound, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [
        row.id,
        sid,
        row.parentId,
        row.m.role,
        JSON.stringify(serializeBlocksNative(row.m.blocks)),
        row.m.inactive ? 1 : 0,
        row.m.createdAtMs,
      ],
    });
  }

  return {
    plan: {
      provider: "zcode",
      dbFileName: "db.sqlite",
      logicalPath: "db.sqlite",
      nativeSessionId: sid,
      ddl,
      existsCheckSql: "SELECT 1 FROM sessions WHERE id = ? LIMIT 1",
      existsCheckParams: [sid],
      deleteExistingStatements: [
        { sql: "DELETE FROM messages WHERE session_id = ?", params: [sid] },
        { sql: "DELETE FROM sessions WHERE id = ?", params: [sid] },
      ],
      statements,
    },
    loss: [],
  };
}

export function buildCopilotSqlitePlan(session: ExtractedSession): {
  readonly plan: SqliteSynthesisPlan;
  readonly loss: readonly string[];
} {
  const sid = session.nativeSessionId;
  const ddl = [
    `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT,
      summary TEXT,
      branch TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      user_message TEXT,
      assistant_response TEXT,
      timestamp INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'active',
      timestamp INTEGER NOT NULL
    )`,
  ];

  const statements: SqliteStatement[] = [
    {
      sql: `INSERT INTO sessions (id, cwd, summary, branch, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      params: [sid, session.cwd, session.title, "main", session.createdAtMs, session.updatedAtMs],
    },
  ];

  // Populate `messages` (lossless blocks + inactive visibility) AND `turns` (for Chronicle summary queries).
  session.messages.forEach((m, idx) => {
    const mid = `cpm_${pureStableId([sid, m.id, idx]).slice(0, 16)}`;
    statements.push({
      sql: `INSERT INTO messages (id, session_id, role, content, visibility, timestamp)
            VALUES (?, ?, ?, ?, ?, ?)`,
      params: [
        mid,
        sid,
        m.role,
        JSON.stringify(serializeBlocksNative(m.blocks)),
        m.inactive ? "inactive" : "active",
        m.createdAtMs,
      ],
    });
  });

  // Pair active user/assistant turns into Chronicle `turns` rows.
  let turnIndex = 0;
  let pendingUser: string | null = null;
  let pendingTs = session.createdAtMs;
  for (const m of session.activeMessages) {
    if (m.role === "user") {
      if (pendingUser !== null) {
        statements.push({
          sql: `INSERT INTO turns (id, session_id, turn_index, user_message, assistant_response, timestamp)
                VALUES (?, ?, ?, ?, ?, ?)`,
          params: [`${sid}:turn:${turnIndex}`, sid, turnIndex, pendingUser, null, pendingTs],
        });
        turnIndex++;
      }
      pendingUser = blocksToPlainText(m.blocks);
      pendingTs = m.createdAtMs;
    } else if (m.role === "assistant") {
      const text = blocksToPlainText(m.blocks);
      statements.push({
        sql: `INSERT INTO turns (id, session_id, turn_index, user_message, assistant_response, timestamp)
              VALUES (?, ?, ?, ?, ?, ?)`,
        params: [`${sid}:turn:${turnIndex}`, sid, turnIndex, pendingUser, text, m.createdAtMs],
      });
      turnIndex++;
      pendingUser = null;
    }
  }
  if (pendingUser !== null) {
    statements.push({
      sql: `INSERT INTO turns (id, session_id, turn_index, user_message, assistant_response, timestamp)
            VALUES (?, ?, ?, ?, ?, ?)`,
      params: [`${sid}:turn:${turnIndex}`, sid, turnIndex, pendingUser, null, pendingTs],
    });
  }

  return {
    plan: {
      provider: "copilot",
      dbFileName: "session-store.db",
      logicalPath: "session-store.db",
      nativeSessionId: sid,
      ddl,
      existsCheckSql: "SELECT 1 FROM sessions WHERE id = ? LIMIT 1",
      existsCheckParams: [sid],
      deleteExistingStatements: [
        { sql: "DELETE FROM turns WHERE session_id = ?", params: [sid] },
        { sql: "DELETE FROM messages WHERE session_id = ?", params: [sid] },
        { sql: "DELETE FROM sessions WHERE id = ?", params: [sid] },
      ],
      statements,
    },
    loss: [],
  };
}

export function buildKiroSqlitePlan(session: ExtractedSession): {
  readonly plan: SqliteSynthesisPlan;
  readonly loss: readonly string[];
} {
  const sid = session.nativeSessionId;
  const ddl = [
    `CREATE TABLE IF NOT EXISTS conversations_v2 (
      key TEXT NOT NULL,
      conversation_id TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
  ];

  const payload = {
    conversation_id: sid,
    cwd: session.cwd,
    title: session.title,
    created_at: session.createdAtMs,
    messages: session.messages.map((m, idx) => ({
      id: `km_${pureStableId([sid, m.id, idx]).slice(0, 16)}`,
      role: m.role,
      content: serializeBlocksNative(m.blocks),
      timestamp: m.createdAtMs,
      visibility: m.inactive ? "inactive" : "active",
      ...(m.model ? { model: m.model } : {}),
      ...(m.usage !== undefined ? { usage: m.usage } : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
      ...(m.toolName ? { toolName: m.toolName } : {}),
    })),
  };

  const statements: SqliteStatement[] = [
    {
      sql: `INSERT INTO conversations_v2 (key, conversation_id, value, created_at)
            VALUES (?, ?, ?, ?)`,
      params: [session.cwd || "/workspace", sid, JSON.stringify(payload), session.createdAtMs],
    },
  ];

  return {
    plan: {
      provider: "kiro",
      dbFileName: "data.sqlite3",
      logicalPath: "kiro-cli/data.sqlite3",
      nativeSessionId: sid,
      ddl,
      existsCheckSql: "SELECT 1 FROM conversations_v2 WHERE conversation_id = ? LIMIT 1",
      existsCheckParams: [sid],
      deleteExistingStatements: [
        { sql: "DELETE FROM conversations_v2 WHERE conversation_id = ?", params: [sid] },
      ],
      statements,
    },
    loss: [],
  };
}

export function buildSqlitePlanForHarness(
  provider: BuiltinHarnessId,
  session: ExtractedSession,
): { readonly plan: SqliteSynthesisPlan; readonly loss: readonly string[] } {
  switch (provider) {
    case "dimagent":
      return buildDimagentSqlitePlan(session);
    case "opencode":
      return buildOpencodeSqlitePlan(session);
    case "devin":
      return buildDevinSqlitePlan(session);
    case "hermes":
      return buildHermesSqlitePlan(session);
    case "zcode":
      return buildZcodeSqlitePlan(session);
    case "copilot":
      return buildCopilotSqlitePlan(session);
    case "kiro":
      return buildKiroSqlitePlan(session);
    default:
      throw new Error(`harness "${provider}" does not have a SQLite storage mode`);
  }
}
