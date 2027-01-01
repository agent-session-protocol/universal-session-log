export const QUERY_LIMITS_V1 = Object.freeze({
  defaultPageSize: 100,
  maxPageSize: 1_000,
  maxSnapshotScanRows: 100_000,
  queryTimeoutMs: 10_000,
  maxTraverseDepth: 8,
  maxVectorCandidates: 200,
  subscriptionBuffer: 1_024,
  sqlMaxRows: 10_000,
  sqlMaxMemoryBytes: 256 * 1024 * 1024,
} as const);

export type PrincipalKindV1 = "owner" | "desktop" | "browser" | "skill";
export type ScopeV1 =
  | "query:read"
  | "evidence:redacted"
  | "evidence:raw"
  | "memory:propose"
  | "memory:approve"
  | "settings:write"
  | "index:write"
  | "sql:read";

export interface AuthorizationContextV1 {
  vaultId: string;
  principal: { id: string; kind: PrincipalKindV1 };
  claims: Record<string, string | string[]>;
  scopes: ScopeV1[];
  policy: { version: string; hash: string };
}

export interface SourceSpanV1 {
  start: { offset: number; line: number; column: number };
  end: { offset: number; line: number; column: number };
}

export interface QueryErrorV1 {
  code: string;
  message: string;
  details: Record<string, unknown>;
  sourceSpan?: SourceSpanV1;
  retryable: boolean;
}

export type SourceV1 = "sessions" | "events" | "turns" | "messages" | "tools"
  | "approvals" | "artifacts" | "chunks" | "lineage" | "insights";
export type ScalarV1 = string | number | boolean | null;
export type ValueV1 =
  | { kind: "literal"; value: ScalarV1 | ScalarV1[]; valueType?: string }
  | { kind: "parameter"; name: string }
  | { kind: "field"; path: string };
export type ExpressionV1 =
  | { kind: "compare"; operator: "=" | "!=" | "<" | "<=" | ">" | ">="; left: ValueV1; right: ValueV1 }
  | { kind: "in"; negated?: boolean; left: ValueV1; right: ValueV1 }
  | { kind: "null"; negated?: boolean; value: ValueV1 }
  | { kind: "matches"; value: ValueV1; pattern: ValueV1 }
  | { kind: "between"; value: ValueV1; start: ValueV1; end: ValueV1 }
  | { kind: "not"; item: ExpressionV1 }
  | { kind: "and" | "or"; items: ExpressionV1[] };
export interface PositivePatternTermV1 {
  kind: "event";
  relation: "first" | "next" | "then";
  bind?: string;
  predicate: ExpressionV1;
}
export interface AbsencePatternTermV1 {
  kind: "absenceUntil";
  relation: "next" | "then";
  predicate: ExpressionV1;
  until: { bind?: string; predicate: ExpressionV1 };
}
export interface PatternV1 {
  partitionBy: string[];
  terms: Array<PositivePatternTermV1 | AbsencePatternTermV1>;
  within?: string;
}
export interface AggregateV1 {
  function: "count" | "count_distinct" | "min" | "max" | "sum" | "avg" | "p50" | "p95";
  field?: string;
  as: string;
}
export type ProjectionV1 =
  | { kind: "field"; path: string; as?: string }
  | { kind: "aggregate"; name: string; as?: string };
export type StageV1 =
  | { op: "where"; expression: ExpressionV1 }
  | { op: "search"; kind: "text" | "semantic" | "hybrid"; query: ValueV1; fields?: string[]; language?: ValueV1; hitsPerSession: number; recencyBoost?: string }
  | { op: "match"; pattern: PatternV1 }
  | { op: "traverse"; edges: Array<"fork" | "resume" | "handoff" | "subagent">; direction: "out" | "in" | "both"; minDepth: number; maxDepth: number }
  | { op: "group"; keys: string[] }
  | { op: "summarize"; values: AggregateV1[] }
  | { op: "project"; fields: ProjectionV1[] }
  | { op: "sort"; keys: Array<{ field: string; direction: "asc" | "desc" }> }
  | { op: "limit"; count: number };

export interface QueryPlanV1 {
  irVersion: "1.0";
  asp: { eventSchema: string; projection: string };
  source: SourceV1;
  stages: StageV1[];
  parameters: Array<{
    name: string;
    type: "string" | "number" | "boolean" | "timestamp" | "duration" | "string[]" | "number[]";
    required: boolean;
  }>;
  mode: "batch" | "subscription";
}

export interface IndexManifestV1 {
  manifestVersion: "1.0";
  indexKind: "structured" | "fulltext" | "vector" | "lineage" | "analytics";
  generation: string;
  builtThroughSeq: number;
  createdAt: string;
  schemaVersion: string;
  asp: { eventSchema: string; projection: string };
  chunkerVersion?: string;
  embeddingModel?: { provider: string; model: string; dimensions: number };
  redactionPolicyHash: string;
  authorizationPolicyHash: string;
}

export interface QueryRequestV1 {
  apiVersion: "query.usl.dev/v1";
  query: { sessionql: string } | { plan: QueryPlanV1 };
  parameters: Record<string, unknown>;
  page?: { size: number; cursor?: string };
  freshness: { kind: "indexed" } | { kind: "wait"; timeoutMs: number };
  includeExplain?: boolean;
}

export interface QueryWarningV1 {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface QueryExplainV1 {
  normalizedPlan: QueryPlanV1;
  asOfDecision: {
    freshness: QueryRequestV1["freshness"];
    committedSeqAtStart: number;
    selectedAsOfSeq: number;
  };
  stages: Array<{
    ordinal: number;
    op: string;
    inputType: string;
    outputType: string;
    indexes: string[];
    inputRows?: number;
    outputRows?: number;
    notes?: string[];
  }>;
  warnings: QueryWarningV1[];
}

export interface QueryResultV1<Row = Record<string, unknown>> {
  apiVersion: "query.usl.dev/v1";
  queryHash: string;
  asOfSeq: number;
  watermarks: Array<{ index: string; generation: string; builtThroughSeq: number; used: boolean }>;
  rows: Row[];
  nextCursor?: string;
  warnings: QueryWarningV1[];
  explain?: QueryExplainV1;
}

export interface SubscribeRequestV1 {
  apiVersion: "query.usl.dev/v1";
  plan: QueryPlanV1;
  parameters: Record<string, unknown>;
  cursor?: string;
}

export interface ResumeDescriptorV1 {
  descriptorVersion: "1.0";
  runtime: string;
  nativeSessionId: string;
  sessionId: string;
  match?: { runId?: string; turnId?: string; eventId?: string };
  capabilities: Array<"resume" | "fork-current" | "open" | "locate-turn">;
  unavailable?: Array<{
    capability: "resume" | "fork-current" | "historical-fork" | "cross-runtime-handoff";
    reason: string;
  }>;
}

export interface CapabilityProfileV1 {
  apiVersion: "query.usl.dev/v1";
  irVersions: ["1.0"];
  asp: { eventSchema: ["1.0"]; projection: ["1.1"] };
  sources: string[];
  stages: string[];
  indexes: Array<"structured" | "fulltext" | "vector" | "lineage" | "analytics">;
  limits: typeof QUERY_LIMITS_V1;
  principals: Record<PrincipalKindV1, { maximumScopes: ScopeV1[] }>;
}

export const FOUNDATION_CAPABILITIES_V1 = Object.freeze<CapabilityProfileV1>({
  apiVersion: "query.usl.dev/v1",
  irVersions: ["1.0"],
  asp: { eventSchema: ["1.0"], projection: ["1.1"] },
  sources: ["sessions", "events", "turns", "messages", "tools", "approvals", "artifacts", "chunks", "lineage", "insights"],
  stages: ["where", "search:text", "project", "sort", "limit", "group", "summarize"],
  indexes: ["structured", "fulltext", "lineage", "analytics"],
  limits: QUERY_LIMITS_V1,
  principals: {
    owner: { maximumScopes: ["query:read", "evidence:redacted", "evidence:raw", "memory:propose", "memory:approve", "settings:write", "index:write", "sql:read"] },
    desktop: { maximumScopes: ["query:read", "evidence:redacted", "evidence:raw", "memory:propose", "memory:approve", "settings:write", "index:write"] },
    browser: { maximumScopes: ["query:read", "evidence:redacted", "memory:propose"] },
    skill: { maximumScopes: ["query:read", "evidence:redacted", "memory:propose"] },
  },
});
