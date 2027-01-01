import { readFileSync } from "node:fs";
import { decompress } from "fzstd";
import { jsonValue } from "./asp-schema/agent-session-contracts.js";
import { makeBundle, makeSourceArtifact, makeSourceProvenance, sha256Of, type FidelityAxis, type Harness, type SessionBundle, type SourceUnitV1 } from "./bundle.js";
import { EvidenceBuilder, importSourceFor } from "./evidence.js";
import { buildSnapshot } from "./materialize.js";

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
const firstString = (...values: unknown[]): string | undefined => values.find(value => typeof value === "string" && value.length > 0) as string | undefined;
const timestamp = (value: ObjectValue): string => {
  const candidate = firstString(value.timestamp, value.createdAt, value.updatedAt, object(value.data).timestamp);
  return candidate && Number.isFinite(Date.parse(candidate)) ? new Date(candidate).toISOString() : new Date(0).toISOString();
};
const artifactBytes = (artifact: SourceUnitV1["artifacts"][number]): Uint8Array => artifact.bytes ?? readFileSync(artifact.path);

function jsonLines(input: Uint8Array, label: string): ObjectValue[] {
  return Buffer.from(input).toString("utf8").split("\n").filter(line => line.trim()).map((line, index) => {
    try { return object(JSON.parse(line)); }
    catch (error) { throw new Error(`malformed ${label} line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`); }
  });
}

export class UnsupportedAdapterOperationError extends Error {
  readonly code = "unsupported_operation";
  readonly retryable = false;
  readonly details: Record<string, unknown>;
  constructor(adapter: Harness, operation: "export") {
    super(`${adapter} ${operation} is unsupported; use pi or codex as a cross-handoff target`);
    this.name = "UnsupportedAdapterOperationError";
    this.details = { adapter, operation };
  }
}

interface NativeRecord { value: ObjectValue; logicalPath: string; index: number }
function importRecords(harness: "kimi" | "deepseek", unit: SourceUnitV1, nativeSessionId: string, records: readonly NativeRecord[]): SessionBundle {
  const sorted = [...unit.artifacts].sort((a, b) => a.logicalPath.localeCompare(b.logicalPath) || a.role.localeCompare(b.role));
  const digest = sha256Of(Buffer.concat(sorted.map(item => Buffer.from(artifactBytes(item)))));
  const source = importSourceFor(nativeSessionId, digest);
  const builder = new EvidenceBuilder(source);
  const startedAt = records[0] ? timestamp(records[0].value) : new Date(0).toISOString();
  const runId = `run:import:${nativeSessionId}:0`;
  const turnId = `turn:${runId}:0`;
  builder.emit("session.started", { reason: "import" }, { nativeEventId: nativeSessionId, timestamp: startedAt, correlation: { agentSessionId: source.agentSessionId } });
  builder.emit("run.started", { state: "running" }, { timestamp: startedAt, correlation: { runId }, entityRevision: 1 });
  builder.emit("turn.started", { turnIndex: 0, state: "running" }, { timestamp: startedAt, correlation: { runId, turnId }, entityRevision: 1 });
  let toolIndex = 0;
  const declared = new Map<string, { name: string; arguments: unknown }>();
  for (const record of records) {
    const value = record.value;
    const data = object(value.data);
    const message = object(data.message ?? value.message);
    const messageSource = object(message.source);
    const content = Array.isArray(message.content) ? message.content.map(object) : [];
    const toolContent = harness === "kimi"
      ? content.find(item => String(item.type).toLowerCase().replaceAll("_", "-") === "tool-call")
      : undefined;
    const kind = String(value.type ?? value.kind ?? "unknown");
    const normalized = kind.toLowerCase().replaceAll("_", ".").replaceAll("/", ".");
    const callId = firstString(
      value.callId,
      value.toolCallId,
      data.callId,
      data.toolCallId,
      message.callId,
      messageSource.callId,
      ...content.flatMap(item => [item.callId, item.toolCallId, item.tool_use_id]),
      toolContent?.id,
    );
    const name = firstString(value.name, data.name, object(data.tool).name, toolContent?.name) ?? "unknown";
    const nativeEventId = firstString(value.id, value.uuid, value.eventId) ?? `${record.logicalPath}:${record.index}`;
    if (callId && ((normalized.includes("tool") && !normalized.includes("result") && !normalized.includes("output")) || toolContent)) {
      const args = jsonValue(value.arguments ?? data.arguments ?? data.input ?? toolContent?.arguments ?? {});
      declared.set(callId, { name, arguments: args });
      builder.emit("tool.started", { toolName: name, args, state: "running", toolIndex: toolIndex++ }, { nativeEventId, timestamp: timestamp(value), correlation: { runId, turnId, toolCallId: callId } });
    } else if (callId && (normalized.includes("result") || normalized.includes("output"))) {
      const prior = declared.get(callId);
      builder.emit("tool.completed", { toolName: prior?.name ?? name, args: prior?.arguments ?? {}, result: jsonValue(value.result ?? value.output ?? data.result ?? data.output ?? data), state: value.isError === true ? "failed" : "completed", isError: value.isError === true, toolIndex: toolIndex++ }, { nativeEventId, timestamp: timestamp(value), correlation: { runId, turnId, toolCallId: callId, toolResultId: `result:${callId}` } });
    } else {
      const parentId = firstString(value.parentAgentId, data.parentAgentId, object(value.correlation).parentId);
      builder.emit("unknown.observed", { nativeType: `${harness}:${kind}`, value: jsonValue(value) }, { nativeEventId, timestamp: timestamp(value), ...(parentId ? { correlation: { parentId } } : {}) });
    }
  }
  const endedAt = builder.events.at(-1)?.timestamp;
  builder.emit("turn.completed", { turnIndex: 0, state: "completed" }, { timestamp: endedAt, correlation: { runId, turnId }, entityRevision: 2 });
  builder.emit("run.settled", { state: "completed", idle: true }, { timestamp: endedAt, correlation: { runId }, entityRevision: 2 });
  builder.emit("session.ended", { reason: "import complete", state: "exited" }, { timestamp: endedAt });
  const fidelity: FidelityAxis[] = [
    { axis: "native-records", level: "preserved", detail: "every source record is retained as canonical evidence or a typed tool event" },
    { axis: "tool-chain", level: "partial", detail: "stable native call ids link observed tool requests and results" },
    { axis: "resume", level: "dropped", detail: "archive import is read-only; native export is unsupported" },
  ];
  return makeBundle({
    native: { harness, sessionId: nativeSessionId, sourceSha256: digest },
    provenance: makeSourceProvenance(harness, sorted.map(item => makeSourceArtifact({ bytes: artifactBytes(item), logicalPath: item.logicalPath, role: item.role, captureMode: item.captureMode }))),
    pivot: buildSnapshot({ agentSessionId: source.agentSessionId, nativeSessionId, evidence: builder.events }), evidence: builder.events, fidelity,
    loss: ["native export is unsupported", "provider-specific records without a canonical projection are retained as unknown.observed"],
  });
}

export function importKimiSourceUnit(unit: SourceUnitV1): SessionBundle {
  const artifacts = [...unit.artifacts].sort((a, b) => a.logicalPath.localeCompare(b.logicalPath) || a.role.localeCompare(b.role));
  const stateArtifact = artifacts.find(item => item.role === "state" || item.logicalPath.endsWith("state.json"));
  let state: ObjectValue = {};
  if (stateArtifact) {
    try { state = object(JSON.parse(Buffer.from(artifactBytes(stateArtifact)).toString("utf8"))); }
    catch (error) { throw new Error(`malformed Kimi state.json: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const sessionId = firstString(state.sessionId, state.id, unit.id) ?? unit.id;
  const agents = object(state.agents);
  const records: NativeRecord[] = artifacts.filter(item => item.role === "wire" || item.logicalPath.endsWith("wire.jsonl")).flatMap(item => {
    const parts = item.logicalPath.split("/"); const agentId = parts.length > 1 ? parts.at(-2)! : "main";
    const parentAgentId = firstString(object(agents[agentId]).parentAgentId);
    return jsonLines(artifactBytes(item), `Kimi ${item.logicalPath}`).map((value, index) => ({ value: { agentId, ...(parentAgentId ? { parentAgentId } : {}), ...value }, logicalPath: item.logicalPath, index }));
  });
  if (!stateArtifact && records.length === 0) throw new Error("Kimi source unit has no state.json or wire.jsonl artifact");
  if (stateArtifact) records.unshift({ value: { type: "state", ...state }, logicalPath: stateArtifact.logicalPath, index: 0 });
  return importRecords("kimi", unit, sessionId, records);
}

export function importDeepSeekSourceUnit(unit: SourceUnitV1): SessionBundle {
  const artifacts = [...unit.artifacts].sort((a, b) => a.logicalPath.localeCompare(b.logicalPath));
  const records = artifacts.flatMap(item => {
    const raw = artifactBytes(item);
    const decoded = item.logicalPath.endsWith(".zstd") || item.path.endsWith(".zstd") ? decompress(raw) : raw;
    return jsonLines(decoded, `DeepSeek ${item.logicalPath}`).map((value, index) => ({ value, logicalPath: item.logicalPath, index }));
  });
  if (!records.length) throw new Error("DeepSeek source unit is empty");
  const header = records[0].value;
  const sessionId = firstString(header.id, header.sessionId, object(header.data).sessionId, unit.id) ?? unit.id;
  return importRecords("deepseek", unit, sessionId, records);
}
