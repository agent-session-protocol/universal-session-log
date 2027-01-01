import type { DaemonEngine } from "./engine.js";
import type { HttpTransport } from "./sql-client.js";

export interface SelfFilterOptions {
  invokingSessionId?: string;
  invokingNonce?: string;
  excludeSelf?: boolean;
}

export interface AnalyticsWindowOptions extends SelfFilterOptions {
  provider?: string;
  project?: string;
  fromMs?: number;
  toMs?: number;
}

export interface OverviewOptions extends AnalyticsWindowOptions {
  topToolsLimit?: number;
}

export interface TokenSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

export interface OverviewResult {
  totalSessions: number;
  totalEvents: number;
  timeSpan: { earliestMs: number | null; latestMs: number | null };
  providers: Array<{ provider: string; sessionCount: number; eventCount: number; latestMs: number }>;
  projects: Array<{ project: string; sessionCount: number; eventCount: number; latestMs: number }>;
  topTools: Array<{ name: string; callCount: number; errorCount: number; avgDurationMs: number | null }>;
  tokens: TokenSummary;
  invokingSessionIds: string[];
  excludedSelfSessions: number;
  elapsedMs: number;
}

export interface FileHistoryOptions extends AnalyticsWindowOptions {
  path: string;
  limit?: number;
}

export interface FileHistoryResult {
  query: string;
  matchCount: number;
  matches: Array<{
    seq: number;
    eventId: string;
    sessionId: string;
    nativeSessionId: string;
    provider: string;
    project: string | null;
    title: string | null;
    eventType: string;
    toolName: string | null;
    matchedPath: string;
    timestampMs: number;
    isError: boolean;
    isInvoking: boolean;
  }>;
  sessions: Array<{
    sessionId: string;
    nativeSessionId: string;
    provider: string;
    project: string | null;
    title: string | null;
    firstTouchMs: number;
    lastTouchMs: number;
    touchCount: number;
    tools: string[];
    isInvoking: boolean;
  }>;
  excludedSelfCount: number;
  elapsedMs: number;
}

export interface FailuresOptions extends AnalyticsWindowOptions {
  sessionId?: string;
  toolName?: string;
  limit?: number;
  contextWindow?: number;
}

export interface FailuresResult {
  failureCount: number;
  items: Array<{
    seq: number;
    eventId: string;
    sessionId: string;
    nativeSessionId: string;
    provider: string;
    project: string | null;
    title: string | null;
    eventType: string;
    toolName: string | null;
    exitCode: number | null;
    reason: string;
    timestampMs: number;
    isInvoking: boolean;
    context: Array<{
      position: "before" | "after";
      seq: number;
      eventId: string;
      eventType: string;
      timestampMs: number;
    }>;
  }>;
  summaryByTool: Array<{ toolName: string; failureCount: number }>;
  excludedSelfCount: number;
  elapsedMs: number;
}

export interface RecapOptions extends AnalyticsWindowOptions {
  days?: number;
  recentSessionsLimit?: number;
}

export interface RecapResult {
  dailyHeatmap: Array<{
    date: string;
    sessionCount: number;
    eventCount: number;
    toolCalls: number;
    failures: number;
    tokens: number;
  }>;
  tokenBreakdown: TokenSummary & {
    byProvider: Array<{ provider: string } & TokenSummary>;
  };
  topProjects: Array<{
    project: string;
    sessionCount: number;
    eventCount: number;
    lastUpdatedAt: number;
  }>;
  recentSessions: Array<{
    sessionId: string;
    nativeSessionId: string;
    provider: string;
    project: string | null;
    title: string | null;
    eventCount: number;
    firstSeenAt: number;
    lastUpdatedAt: number;
    isInvoking: boolean;
  }>;
  excludedSelfSessions: number;
  elapsedMs: number;
}

export interface MemoryExportOptions {
  project?: string;
  lang?: "bilingual" | "zh" | "en";
  outputPath?: string;
  splitFiles?: boolean;
}

export interface MemoryExportResult {
  exportedCount: number;
  skippedNonApproved: number;
  lang: string;
  asOfSeq: number;
  generation: string;
  combinedMarkdown: string;
  documents: Array<{
    memoryId: string;
    filename: string;
    revision: number;
    updatedAtMs: number;
    evidenceSeqs: number[];
    scope: unknown;
    markdown: string;
  }>;
  writtenFiles?: string[];
}

async function postAnalytics<T>(
  transport: DaemonEngine | HttpTransport,
  path: string,
  body: unknown,
): Promise<T> {
  if ("local" in transport && typeof transport.local === "function") {
    return transport.local<T>(path, {
      method: "POST",
      body: JSON.stringify(body),
    });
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
  const payload = await response.json();
  if (!response.ok) {
    const message =
      payload && typeof payload === "object" && "message" in payload
        ? String((payload as { message: unknown }).message)
        : `Analytics request failed with HTTP ${response.status}`;
    throw new Error(message);
  }
  return payload as T;
}

export class AnalyticsClient {
  readonly #transport: DaemonEngine | HttpTransport;

  constructor(transport: DaemonEngine | HttpTransport) {
    this.#transport = transport;
  }

  overview(options: OverviewOptions = {}): Promise<OverviewResult> {
    return postAnalytics<OverviewResult>(this.#transport, "/v1/analytics/overview", options);
  }

  fileHistory(options: FileHistoryOptions): Promise<FileHistoryResult> {
    if (!options.path.trim()) {
      return Promise.reject(new Error("fileHistory requires a non-empty path"));
    }
    return postAnalytics<FileHistoryResult>(
      this.#transport,
      "/v1/analytics/file-history",
      options,
    );
  }

  failures(options: FailuresOptions = {}): Promise<FailuresResult> {
    return postAnalytics<FailuresResult>(this.#transport, "/v1/analytics/failures", options);
  }

  recap(options: RecapOptions = {}): Promise<RecapResult> {
    return postAnalytics<RecapResult>(this.#transport, "/v1/analytics/recap", options);
  }

  exportMemoriesMarkdown(options: MemoryExportOptions = {}): Promise<MemoryExportResult> {
    return postAnalytics<MemoryExportResult>(
      this.#transport,
      "/v1/memory/export-markdown",
      options,
    );
  }
}
