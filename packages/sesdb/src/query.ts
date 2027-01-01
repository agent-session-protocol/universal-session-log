import type {
  AggregateV1, ExpressionV1, PatternV1, ProjectionV1, QueryPlanV1,
  ScalarV1, SourceSpanV1, SourceV1, StageV1, ValueV1,
} from "./contracts.js";

export type Source = SourceV1;
export type Scalar = ScalarV1;
export type ValueNode = ValueV1;
export type Expression = ExpressionV1;
export type Stage = Exclude<StageV1, { op: "search" | "match" | "traverse" }>
  | (Extract<StageV1, { op: "search" }> & { localOnly?: boolean })
  | (Extract<StageV1, { op: "match" }> & { pattern: PatternV1 & { syntax?: "arrow" | "legacy"; withinEvents?: number } })
  | (Extract<StageV1, { op: "traverse" }> & { relation?: "subagents" | "lineage" | "workflows" });
export type QueryPlan = Omit<QueryPlanV1, "stages"> & { stages: Stage[] };

export class SessionQLError extends Error {
  readonly code: "parse_error" | "type_error" | "unsupported_capability";
  readonly retryable = false;
  readonly details: Record<string, unknown>;
  readonly sourceSpan?: SourceSpanV1;
  constructor(code: SessionQLError["code"], message: string, details: Record<string, unknown> = {}, sourceSpan?: SourceSpanV1) {
    super(message);
    this.name = "SessionQLError";
    this.code = code;
    this.details = details;
    this.sourceSpan = sourceSpan;
  }
}

const sources = new Set<Source>(["sessions", "events", "turns", "messages", "tools", "approvals", "artifacts", "chunks", "lineage", "insights"]);

interface Token {
  kind: "word" | "string" | "number" | "temporal" | "parameter" | "operator" | "punctuation";
  text: string;
  value?: Scalar;
}

function splitPipeline(input: string): string[] {
  const stages: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  let comment = false;
  for (const character of input) {
    if (comment) {
      if (character === "\n") { comment = false; current += " "; }
      continue;
    }
    if (quote) {
      current += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === "#") comment = true;
    else if (character === '"' || character === "'") {
      quote = character;
      current += character;
    } else if (character === "|") {
      stages.push(current.trim());
      current = "";
    } else {
      current += character;
    }
  }
  if (quote) throw new SessionQLError("parse_error", "unterminated string literal");
  stages.push(current.trim());
  return stages.filter(Boolean);
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < input.length) {
    const rest = input.slice(index);
    const whitespace = rest.match(/^\s+/);
    if (whitespace) { index += whitespace[0].length; continue; }
    const quote = input[index];
    if (quote === "'") throw new SessionQLError("parse_error", "strings must use JSON double quotes");
    if (quote === '"') {
      let escaped = false;
      let end = index + 1;
      for (; end < input.length; end++) {
        const character = input[end];
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === quote) break;
      }
      if (end >= input.length) throw new SessionQLError("parse_error", "unterminated string literal");
      let value: string;
      try { value = JSON.parse(input.slice(index, end + 1)) as string; }
      catch { throw new SessionQLError("parse_error", "invalid string escape"); }
      tokens.push({ kind: "string", text: input.slice(index, end + 1), value });
      index = end + 1;
      continue;
    }
    const parameter = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*)/);
    if (parameter) { tokens.push({ kind: "parameter", text: parameter[1] }); index += parameter[0].length; continue; }
    const timestamp = rest.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/);
    if (timestamp) { if (!Number.isFinite(Date.parse(timestamp[0]))) throw new SessionQLError("parse_error", "invalid RFC3339 timestamp"); tokens.push({ kind: "temporal", text: timestamp[0], value: timestamp[0] }); index += timestamp[0].length; continue; }
    const duration = rest.match(/^\d+(?:ms|s|m|h|d)\b/);
    if (duration) { tokens.push({ kind: "temporal", text: duration[0], value: duration[0] }); index += duration[0].length; continue; }
    const number = rest.match(/^-?\d+(?:\.\d+)?/);
    if (number) { tokens.push({ kind: "number", text: number[0], value: Number(number[0]) }); index += number[0].length; continue; }
    const operator = rest.match(/^(<=|>=|!=|=|<|>)/);
    if (operator) { tokens.push({ kind: "operator", text: operator[0] }); index += operator[0].length; continue; }
    if (["[", "]", "(", ")", "{", "}", ",", ":", "*"].includes(input[index])) { tokens.push({ kind: "punctuation", text: input[index] }); index++; continue; }
    const word = rest.match(/^[A-Za-z_][A-Za-z0-9_.-]*/);
    if (word) { tokens.push({ kind: "word", text: word[0] }); index += word[0].length; continue; }
    throw new SessionQLError("parse_error", `unexpected character: ${input[index]}`);
  }
  return tokens;
}

class ExpressionParser {
  #index = 0;
  constructor(readonly tokens: Token[]) {}
  done(): boolean { return this.#index === this.tokens.length; }
  peek(text?: string): Token | undefined {
    const token = this.tokens[this.#index];
    if (text && token?.text.toLowerCase() !== text) return undefined;
    return token;
  }
  take(text?: string): Token {
    const token = this.peek(text);
    if (!token) throw new SessionQLError("parse_error", text ? `expected ${text}` : "unexpected end of expression");
    this.#index++;
    return token;
  }
  parse(): Expression { return this.parseOr(); }
  parseOr(): Expression {
    const items = [this.parseAnd()];
    while (this.peek("or")) { this.take(); items.push(this.parseAnd()); }
    return items.length === 1 ? items[0] : { kind: "or", items };
  }
  parseAnd(): Expression {
    const items = [this.parseUnary()];
    while (this.peek("and")) { this.take(); items.push(this.parseUnary()); }
    return items.length === 1 ? items[0] : { kind: "and", items };
  }
  parseUnary(): Expression {
    if (this.peek("not")) { this.take(); return { kind: "not", item: this.parseUnary() }; }
    if (this.peek("(")) {
      this.take();
      const expression = this.parse();
      this.take(")");
      return expression;
    }
    const left = this.value();
    if (this.peek("is")) {
      this.take();
      const negated = Boolean(this.peek("not"));
      if (negated) this.take();
      this.take("null");
      return { kind: "null", ...(negated ? { negated: true } : {}), value: left };
    }
    let negated = false;
    if (this.peek("not")) { this.take(); negated = true; }
    if (this.peek("in")) {
      this.take();
      return { kind: "in", ...(negated ? { negated: true } : {}), left, right: this.value() };
    }
    if (this.peek("matches")) {
      this.take();
      return { kind: "matches", value: left, pattern: this.value() };
    }
    if (this.peek("between")) {
      this.take();
      const start = this.value();
      this.take("and");
      return { kind: "between", value: left, start, end: this.value() };
    }
    if (negated) throw new SessionQLError("parse_error", "expected in after not");
    const operator = this.take();
    if (operator.kind !== "operator") throw new SessionQLError("parse_error", "expected comparison operator");
    return { kind: "compare", operator: operator.text as Extract<Expression, {kind:"compare"}>["operator"], left, right: this.value() };
  }
  value(): ValueNode {
    const token = this.take();
    if (token.kind === "string" || token.kind === "number") return { kind: "literal", value: token.value! };
    if (token.kind === "temporal") return { kind: "literal", value: token.text, valueType: /^\d{4}-/.test(token.text) ? "timestamp" : "duration" };
    if (token.kind === "parameter") return { kind: "parameter", name: token.text };
    if (token.text === "true" || token.text === "false") return { kind: "literal", value: token.text === "true" };
    if (token.text === "null") return { kind: "literal", value: null };
    if (token.text === "[") {
      const values: Scalar[] = [];
      while (!this.peek("]")) {
        const item = this.value();
        if (item.kind !== "literal" || Array.isArray(item.value)) throw new SessionQLError("parse_error", "arrays may only contain literals");
        values.push(item.value);
        if (!this.peek(",")) break;
        this.take();
      }
      this.take("]");
      return { kind: "literal", value: values };
    }
    if (token.kind === "word") return { kind: "field", path: token.text };
    throw new SessionQLError("parse_error", "expected value");
  }
}

function parseExpression(input: string): Expression {
  const parser = new ExpressionParser(tokenize(input));
  const expression = parser.parse();
  if (!parser.done()) throw new SessionQLError("parse_error", "unexpected tokens after expression");
  return expression;
}

function valueFromToken(input: string): ValueNode {
  const parser = new ExpressionParser(tokenize(input));
  const value = parser.value();
  if (!parser.done()) throw new SessionQLError("parse_error", "search query must be one literal or parameter");
  if (value.kind === "field") throw new SessionQLError("parse_error", "search query must be a literal or parameter");
  return value;
}

function parametersIn(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) parametersIn(item, output);
  else if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (object.kind === "parameter" && typeof object.name === "string") output.add(object.name);
    for (const item of Object.values(object)) parametersIn(item, output);
  }
  return output;
}

type ParameterType = QueryPlan["parameters"][number]["type"];
function fieldType(path: string): ParameterType {
  if (/(?:Seq|Count|Index|Ms|Depth|revision)$/i.test(path) || ["globalSeq", "seq"].includes(path)) return "number";
  if (/(?:timestamp|Time|At)$/i.test(path)) return "timestamp";
  return "string";
}
function inferredParameters(stages: Stage[]): Map<string, ParameterType> {
  const inferred = new Map<string, ParameterType>();
  const set = (name: string, type: ParameterType): void => {
    const prior = inferred.get(name);
    if (prior && prior !== type) throw new SessionQLError("type_error", `parameter $${name} has conflicting inferred types`, { prior, inferred: type });
    inferred.set(name, type);
  };
  const pair = (left: ValueNode, right: ValueNode, array = false): void => {
    if (left.kind === "field" && right.kind === "parameter") { const type = fieldType(left.path); if (array) { if (type !== "string" && type !== "number") throw new SessionQLError("type_error", `field ${left.path} has no supported array parameter type`); set(right.name, type === "string" ? "string[]" : "number[]"); } else set(right.name, type); }
    if (right.kind === "field" && left.kind === "parameter") set(left.name, fieldType(right.path));
  };
  const expression = (item: Expression): void => {
    if (item.kind === "and" || item.kind === "or") item.items.forEach(expression);
    else if (item.kind === "not") expression(item.item);
    else if (item.kind === "compare") pair(item.left, item.right);
    else if (item.kind === "in") pair(item.left, item.right, true);
    else if (item.kind === "matches") pair(item.value, item.pattern);
    else if (item.kind === "between") { pair(item.value, item.start); pair(item.value, item.end); }
  };
  for (const stage of stages) {
    if (stage.op === "where") expression(stage.expression);
    if (stage.op === "search") { if (stage.query.kind === "parameter") set(stage.query.name, "string"); if (stage.language?.kind === "parameter") set(stage.language.name, "string"); }
  }
  for (const name of parametersIn(stages)) if (!inferred.has(name)) inferred.set(name, "string");
  return inferred;
}

const eventFields = new Set([
  "globalSeq", "seq", "sessionId", "eventId", "type", "timestamp", "timestampMs", "resourceLabels",
  "event.type", "event.timestamp", "event.eventId", "event.sessionId",
  "event.correlation.agentSessionId", "event.correlation.runId", "event.correlation.turnId",
  "event.correlation.messageId", "event.correlation.toolCallId", "event.correlation.toolResultId",
  "event.correlation.parentId", "event.correlation.clientActionId",
  "turnId", "runId", "messageId", "toolCallId", "approvalId", "artifactId",
  "message.role", "message.content", "message.text", "tool.name", "tool.status", "tool.durationMs", "tool.command", "tool.path", "tool.filePath", "tool.input", "tool.output",
  "approval.status", "artifact.uri", "artifact.mimeType", "provenance.runtime", "provider", "project",
]);

const commonFields = ["sessionId", "provider", "project", "type", "timestamp", "timestampMs", "resourceLabels", "event.type", "event.time", "event.timestamp", "provenance.runtime"];
const sourceFields: Record<Source, Set<string>> = {
  sessions: new Set([...commonFields, "nativeSessionId", "title", "firstSeenAt", "lastUpdatedAt", "firstSeenAtMs", "lastUpdatedAtMs", "eventCount", "search.hits", "search.score"]),
  events: eventFields,
  turns: new Set([...commonFields, "runId", "turnId", "startedAt", "endedAt"]),
  messages: new Set([...commonFields, "turnId", "messageId", "message.role", "message.content", "message.text"]),
  tools: new Set([...commonFields, "turnId", "toolCallId", "tool.name", "tool.status", "tool.durationMs"]),
  approvals: new Set([...commonFields, "turnId", "toolCallId", "approvalId", "approval.status"]),
  artifacts: new Set([...commonFields, "artifactId", "artifact.uri", "artifact.mimeType"]),
  chunks: new Set([...commonFields, "chunkId", "turnId", "text", "search.score", "evidenceEventIds"]),
  lineage: new Set(["edgeId", "sessionId", "sourceSessionId", "targetSessionId", "edge.type", "edge.globalSeq", "lineage.depth", "lineage.path"]),
  insights: new Set([...commonFields, "insightId", "revision", "state", "content", "scope", "evidenceSeqs", "updatedAt"]),
};

function commaList(input: string): string[] {
  const output: string[] = [];
  let start = 0; let depth = 0; let quote = false; let escaped = false;
  for (let index = 0; index < input.length; index++) {
    const character = input[index];
    if (quote) { if (escaped) escaped = false; else if (character === "\\") escaped = true; else if (character === '"') quote = false; continue; }
    if (character === '"') quote = true;
    else if ("([{\{".includes(character)) depth++;
    else if (")]}}".includes(character)) depth--;
    else if (character === "," && depth === 0) { output.push(input.slice(start, index).trim()); start = index + 1; }
  }
  output.push(input.slice(start).trim());
  return output.filter(Boolean);
}

function identifierList(input: string): string[] {
  return commaList(input).map(value => {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(value)) throw new SessionQLError("parse_error", `invalid field: ${value}`);
    return value;
  });
}

function parseAggregate(input: string): AggregateV1 {
  const match = input.match(/^(count|count_distinct|min|max|sum|avg|p50|p95)\s*\(\s*(\*|[A-Za-z_][A-Za-z0-9_.-]*)?\s*\)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/i);
  if (!match) throw new SessionQLError("parse_error", `invalid aggregate: ${input}`);
  return { function: match[1].toLowerCase() as AggregateV1["function"], ...(!match[2] || match[2] === "*" ? {} : { field: match[2] }), as: match[3] };
}

function parseProjection(input: string): ProjectionV1 {
  const match = input.match(/^([A-Za-z_][A-Za-z0-9_.-]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/i);
  if (!match) throw new SessionQLError("parse_error", `invalid projection: ${input}`);
  return match[1].startsWith("$")
    ? { kind: "aggregate", name: match[1].slice(1), ...(match[2] ? { as: match[2] } : {}) }
    : { kind: "field", path: match[1], ...(match[2] ? { as: match[2] } : {}) };
}

function parsePattern(input: string, partitionBy: string[], syntax: "arrow" | "legacy" = "legacy"): Extract<Stage, { op: "match" }>["pattern"] {
  const withinMatch = input.match(/\s+within\s+(\d+(?:ms|s|m|h|d)?)\s*$/i);
  const within = withinMatch?.[1];
  const body = withinMatch ? input.slice(0, withinMatch.index).trim() : input.trim();
  const pieces = body.split(/\s+(next|then)\s+/i);
  if (!pieces[0]) throw new SessionQLError("parse_error", "match requires a pattern");
  const terms: PatternV1["terms"] = [];
  for (let index = 0; index < pieces.length; index += 2) {
    const relation = index === 0 ? "first" : pieces[index - 1].toLowerCase() as "next" | "then";
    const text = pieces[index].trim();
    const absence = text.match(/^not\s+(.+)\s+until\s+(?:(\w+)\s*:\s*)?(.+)$/is);
    if (absence) {
      if (relation === "first") throw new SessionQLError("parse_error", "an absence term requires a preceding positive event");
      terms.push({ kind: "absenceUntil", relation, predicate: parseExpression(absence[1]), until: { ...(absence[2] ? { bind: absence[2] } : {}), predicate: parseExpression(absence[3]) } });
    } else {
      const bound = text.match(/^(?:([A-Za-z_][A-Za-z0-9_]*)\s*:\s*)?(.+)$/s)!;
      terms.push({ kind: "event", relation, ...(bound[1] ? { bind: bound[1] } : {}), predicate: parseExpression(bound[2]) });
    }
  }
  return {
    partitionBy,
    terms,
    syntax,
    ...(within ? { within } : {}),
    ...(within && /^\d+$/.test(within) ? { withinEvents: Number(within) } : {}),
  };
}

/** Parse `(step where predicate) -> (next where predicate) [within N]`. */
function parseArrowPattern(input: string): Extract<Stage, { op: "match" }>["pattern"] {
  let index = 0;
  const skipSpace = (): void => { while (/\s/.test(input[index] ?? "")) index++; };
  const terms: PatternV1["terms"] = [];
  while (index < input.length) {
    skipSpace();
    if (input[index] !== "(") {
      if (terms.length && /^within\s+\d+(?:ms|s|m|h|d)?\s*$/i.test(input.slice(index))) break;
      throw new SessionQLError("parse_error", "match arrow steps must be parenthesized");
    }
    const start = ++index;
    let depth = 1;
    let quote = false;
    let escaped = false;
    for (; index < input.length && depth; index++) {
      const character = input[index];
      if (quote) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') quote = false;
      } else if (character === '"') quote = true;
      else if (character === "(") depth++;
      else if (character === ")") depth--;
    }
    if (depth) throw new SessionQLError("parse_error", "unterminated match step");
    const body = input.slice(start, index - 1).trim();
    const step = body.match(/^(?:([A-Za-z_][A-Za-z0-9_]*)\s+)?where\s+([\s\S]+)$/i);
    if (!step) throw new SessionQLError("parse_error", "match steps use (name where predicate)");
    terms.push({ kind: "event", relation: terms.length ? "next" : "first", ...(step[1] ? { bind: step[1] } : {}), predicate: parseExpression(step[2]!) });
    skipSpace();
    if (input.startsWith("->", index)) { index += 2; continue; }
    break;
  }
  if (terms.length < 2) throw new SessionQLError("parse_error", "match requires at least two arrow steps");
  const remainder = input.slice(index).trim();
  const pattern = parsePattern("x: globalSeq >= 0" + (remainder ? ` ${remainder}` : ""), ["sessionId"], "arrow");
  return { ...pattern, terms };
}

function fieldsIn(value: unknown, output = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) fieldsIn(item, output);
  else if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (object.kind === "field" && typeof object.path === "string") output.add(object.path);
    for (const item of Object.values(object)) fieldsIn(item, output);
  }
  return output;
}

function parseSessionQLInner(input: string): QueryPlan {
  const parts = splitPipeline(input);
  const head = parts.shift()?.match(/^from\s+([A-Za-z_][A-Za-z0-9_]*)$/i);
  if (!head || !sources.has(head[1] as Source)) throw new SessionQLError("parse_error", "invalid or unsupported query source");
  const stages: Stage[] = [];
  const aggregateAliases = new Set<string>();
  for (const text of parts) {
    const where = text.match(/^where\s+(.+)$/is);
    if (where) { stages.push({ op: "where", expression: parseExpression(where[1]) }); continue; }
    const search = text.match(/^search\s+(text|semantic|hybrid)\s+("(?:\\.|[^"\\])*"|\$[A-Za-z_][A-Za-z0-9_]*)(.*)$/is);
    if (search) {
      const options = search[3].trim();
      const top = options.match(/(?:^|\s)top\s+(\d+)(?:\s|$)/i);
      const language = options.match(/(?:^|\s)language\s+("(?:\\.|[^"\\])*"|\$[A-Za-z_][A-Za-z0-9_]*)(?:\s|$)/i);
      const recency = options.match(/(?:^|\s)recency_boost\s+(\d+(?:ms|s|m|h|d))(?:\s|$)/i);
      const fields = options.match(/(?:^|\s)in\s+(.+?)(?=\s+(?:language|recency_boost|top)\s+|$)/i);
      const consumed = [top?.[0], language?.[0], recency?.[0], fields?.[0]].filter(Boolean).join("").replace(/\s/g, "");
      if (options.replace(/\s/g, "") !== consumed) throw new SessionQLError("parse_error", `invalid search options: ${options}`);
      const hitsPerSession = top ? Number(top[1]) : 3;
      if (hitsPerSession < 1 || hitsPerSession > 20) throw new SessionQLError("unsupported_capability", "search top must be between 1 and 20");
      stages.push({
        op: "search",
        kind: search[1].toLowerCase() as "text" | "semantic" | "hybrid",
        query: valueFromToken(search[2]),
        ...(fields ? { fields: identifierList(fields[1]) } : {}),
        ...(language ? { language: valueFromToken(language[1]) } : {}),
        hitsPerSession,
        ...(recency ? { recencyBoost: recency[1] } : {}),
      });
      continue;
    }
    const arrowMatch = text.match(/^match\s+(\([\s\S]+)$/i);
    if (arrowMatch) { stages.push({ op: "match", pattern: parseArrowPattern(arrowMatch[1]) }); continue; }
    const matchStage = text.match(/^match\s+(?:partition\s+by\s+(.+?)\s+(?=(?:[A-Za-z_]\w*\s*:\s*)?(?:not\s+)?[A-Za-z_]))?(.+)$/is);
    if (matchStage) { stages.push({ op: "match", pattern: parsePattern(matchStage[2], matchStage[1] ? identifierList(matchStage[1]) : ["sessionId"]) }); continue; }
    const namedTraverse = text.match(/^traverse\s+(subagents|lineage|workflows)(?:\s+depth\s+(\d+)(?:\.\.(\d+))?)?$/i);
    if (namedTraverse) {
      const relation = namedTraverse[1].toLowerCase() as "subagents" | "lineage" | "workflows";
      const minDepth = Number(namedTraverse[2] ?? 1);
      const maxDepth = Number(namedTraverse[3] ?? namedTraverse[2] ?? 1);
      if (minDepth < 1 || maxDepth > 5 || minDepth > maxDepth) throw new SessionQLError("unsupported_capability", "traverse depth must be within 1..5");
      const edges = relation === "subagents" ? ["subagent"] : relation === "lineage" ? ["fork", "resume", "handoff", "subagent"] : ["subagent", "handoff"];
      stages.push({ op: "traverse", edges: edges as Array<"fork" | "resume" | "handoff" | "subagent">, direction: relation === "lineage" ? "both" : "out", minDepth, maxDepth, relation });
      continue;
    }
    const traverse = text.match(/^traverse\s+\{([^}]+)\}(?:\s+direction\s+(out|in|both))?(?:\s+depth\s+(\d+)\.\.(\d+))?$/i);
    if (traverse) {
      const edges = identifierList(traverse[1]) as Array<"fork" | "resume" | "handoff" | "subagent">;
      if (edges.some(edge => !["fork", "resume", "handoff", "subagent"].includes(edge))) throw new SessionQLError("parse_error", "unknown lineage edge");
      const minDepth = Number(traverse[3] ?? 1), maxDepth = Number(traverse[4] ?? 1);
      if (maxDepth > 8 || minDepth > maxDepth) throw new SessionQLError("unsupported_capability", "traverse depth exceeds supported bounds");
      stages.push({ op: "traverse", edges, direction: (traverse[2]?.toLowerCase() ?? "out") as "out" | "in" | "both", minDepth, maxDepth }); continue;
    }
    const localSearch = text.match(/^(hybrid|semantic)\s+("(?:\\.|[^"\\])*"|\$[A-Za-z_][A-Za-z0-9_]*)(?:\s+top\s+(\d+))?$/i);
    if (localSearch) {
      const top = Number(localSearch[3] ?? 20);
      if (top < 1 || top > 100) throw new SessionQLError("unsupported_capability", "local search top must be between 1 and 100");
      stages.push({ op: "search", kind: localSearch[1].toLowerCase() as "hybrid" | "semantic", query: valueFromToken(localSearch[2]), hitsPerSession: top, localOnly: true });
      continue;
    }
    const group = text.match(/^group\s+by\s+(.+)$/is);
    if (group) { stages.push({ op: "group", keys: identifierList(group[1]) }); continue; }
    const summarize = text.match(/^summarize\s+(.+)$/is);
    if (summarize) { const values = commaList(summarize[1]).map(parseAggregate); values.forEach(value => aggregateAliases.add(value.as)); stages.push({ op: "summarize", values }); continue; }
    const project = text.match(/^project\s+(.+)$/is);
    if (project) {
      const fields = commaList(project[1]).map(parseProjection).map(field => field.kind === "field" && aggregateAliases.has(field.path) ? { kind: "aggregate" as const, name: field.path, ...(field.as ? { as: field.as } : {}) } : field);
      stages.push({ op: "project", fields }); continue;
    }
    const sort = text.match(/^sort\s+by\s+(.+)$/is);
    if (sort) {
      const keys = sort[1].split(",").map(key => key.trim()).map(key => {
        const match = key.match(/^([A-Za-z_][A-Za-z0-9_.-]*)(?:\s+(asc|desc))?$/i);
        if (!match) throw new SessionQLError("parse_error", `invalid sort key: ${key}`);
        return { field: match[1], direction: (match[2]?.toLowerCase() ?? "asc") as "asc"|"desc" };
      });
      stages.push({ op: "sort", keys }); continue;
    }
    const limit = text.match(/^limit\s+(\d+)$/i);
    if (limit) {
      const count = Number(limit[1]);
      if (count > 1_000) throw new SessionQLError("unsupported_capability", "limit exceeds the foundation maximum of 1000");
      stages.push({ op: "limit", count }); continue;
    }
    throw new SessionQLError("parse_error", `unknown SessionQL stage: ${text.split(/\s+/)[0]}`);
  }
  const parameterTypes = inferredParameters(stages);
  const source = head[1] as Source;
  const explicitFields = stages.flatMap(stage => stage.op === "sort" ? stage.keys.map(key => key.field) : stage.op === "group" ? stage.keys : stage.op === "summarize" ? stage.values.flatMap(value => value.field ? [value.field] : []) : stage.op === "search" ? stage.fields ?? [] : []);
  for (const field of new Set([...fieldsIn(stages), ...explicitFields])) {
    if (aggregateAliases.has(field)) continue;
    if (!sourceFields[source].has(field) && !field.match(/^[A-Za-z_][A-Za-z0-9_]*\.(?:eventId|timestamp)$/)) {
      throw new SessionQLError("type_error", `unknown ${source} field: ${field}`, { source, field });
    }
  }
  return {
    irVersion: "1.0",
    asp: { eventSchema: "1.0", projection: "1.1" },
    source,
    stages,
    parameters: [...parameterTypes].sort(([left], [right]) => left.localeCompare(right)).map(([name, type]) => ({ name, type, required: true })),
    mode: "batch",
  };
}

export function parseSessionQL(input: string): QueryPlan {
  try { return parseSessionQLInner(input); }
  catch (error) {
    if (!(error instanceof SessionQLError) || error.sourceSpan) throw error;
    const lines = input.split("\n");
    throw new SessionQLError(error.code, error.message, error.details, {
      start: { offset: 0, line: 1, column: 1 },
      end: { offset: input.length, line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 },
    });
  }
}

function printValue(value: ValueNode): string {
  if (value.kind === "field") return value.path;
  if (value.kind === "parameter") return `$${value.name}`;
  return value.valueType === "timestamp" || value.valueType === "duration" ? String(value.value) : JSON.stringify(value.value);
}

function printExpression(expression: Expression): string {
  if (expression.kind === "compare") return `${printValue(expression.left)} ${expression.operator} ${printValue(expression.right)}`;
  if (expression.kind === "in") return `${printValue(expression.left)}${expression.negated ? " not" : ""} in ${printValue(expression.right)}`;
  if (expression.kind === "null") return `${printValue(expression.value)} is${expression.negated ? " not" : ""} null`;
  if (expression.kind === "matches") return `${printValue(expression.value)} matches ${printValue(expression.pattern)}`;
  if (expression.kind === "between") return `${printValue(expression.value)} between ${printValue(expression.start)} and ${printValue(expression.end)}`;
  if (expression.kind === "not") return `not ${printExpression(expression.item)}`;
  return expression.items.map(item => item.kind === "and" || item.kind === "or" ? `(${printExpression(item)})` : printExpression(item)).join(` ${expression.kind} `);
}

export function printSessionQL(plan: QueryPlan): string {
  let output = `from ${plan.source}`;
  for (const stage of plan.stages) {
    if (stage.op === "where") output += ` | where ${printExpression(stage.expression)}`;
    else if (stage.op === "search") output += stage.localOnly
      ? ` | ${stage.kind} ${printValue(stage.query)}${stage.hitsPerSession !== 20 ? ` top ${stage.hitsPerSession}` : ""}`
      : ` | search ${stage.kind} ${printValue(stage.query)}${stage.fields ? ` in ${stage.fields.join(", ")}` : ""}${stage.language ? ` language ${printValue(stage.language)}` : ""}${stage.recencyBoost ? ` recency_boost ${stage.recencyBoost}` : ""}${stage.hitsPerSession !== 3 ? ` top ${stage.hitsPerSession}` : ""}`;
    else if (stage.op === "match") {
      if (stage.pattern.syntax === "arrow") {
        output += ` | match ${stage.pattern.terms.map(term => {
          if (term.kind !== "event") throw new SessionQLError("unsupported_capability", "arrow patterns contain event terms only");
          return `(${term.bind ? `${term.bind} ` : ""}where ${printExpression(term.predicate)})`;
        }).join(" -> ")}${stage.pattern.within ? ` within ${stage.pattern.within}` : ""}`;
      } else {
        const terms = stage.pattern.terms.map((term, index) => {
          const prefix = index === 0 ? "" : `${term.relation} `;
          if (term.kind === "event") return `${prefix}${term.bind ? `${term.bind}: ` : ""}${printExpression(term.predicate)}`;
          return `${prefix}not ${printExpression(term.predicate)} until ${term.until.bind ? `${term.until.bind}: ` : ""}${printExpression(term.until.predicate)}`;
        }).join(" ");
        output += ` | match${stage.pattern.partitionBy.join(",") === "sessionId" ? "" : ` partition by ${stage.pattern.partitionBy.join(", ")}`} ${terms}${stage.pattern.within ? ` within ${stage.pattern.within}` : ""}`;
      }
    }
    else if (stage.op === "traverse") output += stage.relation
      ? ` | traverse ${stage.relation} depth ${stage.minDepth}..${stage.maxDepth}`
      : ` | traverse {${stage.edges.join(", ")}} direction ${stage.direction} depth ${stage.minDepth}..${stage.maxDepth}`;
    else if (stage.op === "group") output += ` | group by ${stage.keys.join(", ")}`;
    else if (stage.op === "summarize") output += ` | summarize ${stage.values.map(value => `${value.function}(${value.field ?? "*"}) as ${value.as}`).join(", ")}`;
    else if (stage.op === "project") output += ` | project ${stage.fields.map(field => `${field.kind === "field" ? field.path : field.name}${field.as ? ` as ${field.as}` : ""}`).join(", ")}`;
    else if (stage.op === "sort") output += ` | sort by ${stage.keys.map(key => `${key.field} ${key.direction}`).join(", ")}`;
    else if (stage.op === "limit") output += ` | limit ${stage.count}`;
  }
  return output;
}
