import { SesdbRpcError, type DaemonEngine } from "./engine.js";

export interface SqlSchemaHint {
  tables: Record<string, string[]>;
  notes: string[];
  examples: string[];
}

export interface SqlSandboxOptions {
  params?: Array<string | number | boolean | null>;
  namedParams?: Record<string, string | number | boolean | null>;
  maxRows?: number;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface SqlSandboxResult {
  columns: string[];
  rows: Array<Array<string | number | boolean | null>>;
  rowCount: number;
  truncated: boolean;
  returnedBytes: number;
  elapsedMs: number;
  asOfSeq?: number;
  generation?: string;
}

export interface SqlSandboxErrorPayload {
  code: string;
  message: string;
  layer?: string;
  schemaHint?: SqlSchemaHint;
  retryable: boolean;
  status?: number;
}

export class SqlSandboxError extends Error {
  readonly code: string;
  readonly layer?: string;
  readonly schemaHint?: SqlSchemaHint;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(payload: SqlSandboxErrorPayload) {
    super(payload.message);
    this.name = "SqlSandboxError";
    this.code = payload.code;
    this.layer = payload.layer;
    this.schemaHint = payload.schemaHint;
    this.retryable = payload.retryable;
    this.status = payload.status;
  }
}

export type BatchSubquery =
  | {
      kind: "sql";
      name: string;
      sql: string;
      params?: Array<string | number | boolean | null>;
      maxRows?: number;
      timeoutMs?: number;
    }
  | {
      kind: "sessionql";
      name: string;
      sessionql: string;
      parameters?: Record<string, unknown>;
      pageSize?: number;
      includeExplain?: boolean;
    }
  | { kind: "overview"; name: string; params?: Record<string, unknown> }
  | { kind: "file_history"; name: string; params: Record<string, unknown> }
  | { kind: "failures"; name: string; params?: Record<string, unknown> }
  | { kind: "recap"; name: string; params?: Record<string, unknown> }
  | { kind: "search"; name: string; query: string; params?: Record<string, unknown> }
  | { kind: "sessions"; name: string; params?: Record<string, unknown> }
  | { kind: "memory"; name: string; params?: Record<string, unknown> };

export interface BatchItemResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: Record<string, unknown>;
  elapsedMs: number;
}

export interface BatchResponse {
  results: Record<string, BatchItemResult>;
  queryCount: number;
  totalElapsedMs: number;
  asOfSeq: number;
  generation: string;
}

export interface HttpTransport {
  baseUrl: string;
  token?: string;
  requestTimeoutMs?: number;
}

export interface LocalDaemonLike {
  local<T>(path: string, init?: RequestInit): Promise<T>;
}

function toSqlSandboxError(error: unknown): SqlSandboxError {
  if (error instanceof SqlSandboxError) return error;
  if (error instanceof SesdbRpcError) {
    const details =
      error.details && typeof error.details === "object"
        ? (error.details as Record<string, unknown>)
        : {};
    return new SqlSandboxError({
      code: error.code,
      message: error.message,
      layer: typeof details.layer === "string" ? details.layer : undefined,
      schemaHint: details.schemaHint as SqlSchemaHint | undefined,
      retryable: error.retryable,
      status: error.status,
    });
  }
  return new SqlSandboxError({
    code: "sql_error",
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  });
}

function isRouteUnavailable(error: SqlSandboxError): boolean {
  return (
    error.status === 404 ||
    error.code === "not_found" ||
    error.code === "unsupported_capability"
  );
}

async function postJson<T>(
  transport: DaemonEngine | LocalDaemonLike | HttpTransport,
  path: string,
  body: unknown,
): Promise<T> {
  if ("local" in transport && typeof transport.local === "function") {
    try {
      return await transport.local<T>(path, {
        method: "POST",
        body: JSON.stringify(body),
      });
    } catch (error) {
      throw toSqlSandboxError(error);
    }
  }
  const { baseUrl, token, requestTimeoutMs = 15_000 } = transport as HttpTransport;
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  const text = await response.text();
  let payload: unknown;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { code: response.status === 404 ? "not_found" : "sql_error", message: text || `HTTP ${response.status}`, retryable: false };
  }
  if (!response.ok) {
    const obj = (payload && typeof payload === "object" ? payload : {}) as Partial<SqlSandboxErrorPayload> & { error?: Partial<SqlSandboxErrorPayload> };
    const src = obj.error && typeof obj.error === "object" ? obj.error : obj;
    throw new SqlSandboxError({
      code: typeof src.code === "string" ? src.code : (response.status === 404 ? "not_found" : response.status === 403 ? "sql_forbidden" : "sql_error"),
      message: typeof src.message === "string" ? src.message : `SQL request failed with HTTP ${response.status}`,
      layer: typeof src.layer === "string" ? src.layer : undefined,
      schemaHint: src.schemaHint,
      retryable: Boolean(src.retryable),
      status: response.status,
    });
  }
  return payload as T;
}

export class SqlSandboxClient {
  readonly #transport: DaemonEngine | LocalDaemonLike | HttpTransport;

  constructor(transport: DaemonEngine | LocalDaemonLike | HttpTransport) {
    this.#transport = transport;
  }

  /**
   * Execute a read-only SQL query through `/v1/sql/sandbox`, falling back to
   * legacy `/v1/sql/query` strictly when `/v1/sql/sandbox` returns 404 / unsupported_capability.
   */
  async query(sql: string, options: SqlSandboxOptions = {}): Promise<SqlSandboxResult> {
    if (!sql.trim()) {
      throw new SqlSandboxError({
        code: "invalid_sql",
        message: "SQL query must not be empty",
        layer: "client",
        retryable: false,
      });
    }
    const payload = {
      sql,
      ...(options.params && options.params.length > 0 ? { params: options.params } : {}),
      ...(options.namedParams && Object.keys(options.namedParams).length > 0 ? { namedParams: options.namedParams } : {}),
      ...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    };
    try {
      return await postJson<SqlSandboxResult>(this.#transport, "/v1/sql/sandbox", payload);
    } catch (error) {
      const sqlErr = toSqlSandboxError(error);
      if (isRouteUnavailable(sqlErr)) {
        return postJson<SqlSandboxResult>(this.#transport, "/v1/sql/query", {
          sql,
          ...(options.params && options.params.length > 0 ? { params: options.params } : {}),
          ...(options.maxRows !== undefined ? { limit: options.maxRows } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
      }
      throw sqlErr;
    }
  }

  /** Execute multiple heterogeneous subqueries in a single parallel round-trip (`/v1/batch`). */
  async batch(queries: BatchSubquery[]): Promise<BatchResponse> {
    if (queries.length === 0) {
      throw new SqlSandboxError({
        code: "invalid_request",
        message: "batch requires at least one subquery",
        layer: "client",
        retryable: false,
      });
    }
    return postJson<BatchResponse>(this.#transport, "/v1/batch", { queries });
  }
}
