/**
 * Shared canonical `SessionBundle` constructor for all 18 built-in harness parsers.
 * Emits validated ASP v2 bundles with deterministic event IDs, tool call/result
 * pairing, thinking signatures, encrypted reasoning, and inactive branch metadata.
 */

import { jsonValue, type ContentBlock } from "../asp-schema/agent-session-contracts.js";
import {
  makeBundle,
  makeSourceArtifact,
  makeSourceProvenance,
  sha256Of,
  type BuiltinHarnessId,
  type CaptureMode,
  type FidelityAxis,
  type SessionBundle,
} from "../bundle.js";
import { EvidenceBuilder, importSourceFor } from "../evidence.js";
import { buildSnapshot } from "../materialize.js";
import { toIsoTimestamp, type JsonRecord } from "./common.js";

export interface ParsedHarnessMessage {
  readonly nativeId?: string;
  readonly parentNativeId?: string;
  readonly role: "system" | "user" | "assistant" | "tool" | "unknown";
  readonly blocks: readonly ContentBlock[];
  readonly timestamp?: string | number;
  readonly model?: string;
  readonly usage?: unknown;
  readonly stopReason?: string;
  readonly toolCallId?: string;
  readonly toolResultId?: string;
  readonly toolName?: string;
  readonly inactive?: boolean;
  readonly inactiveReason?: string;
  readonly isSidechain?: boolean;
  readonly agentId?: string;
  readonly details?: JsonRecord;
}

export interface ParsedHarnessUnknown {
  readonly nativeType: string;
  readonly value: unknown;
  readonly nativeEventId?: string;
  readonly timestamp?: string | number;
  readonly parentId?: string;
}

export interface BuildHarnessBundleInput {
  readonly provider: BuiltinHarnessId;
  readonly nativeSessionId: string;
  readonly cwd?: string;
  readonly createdAt?: string | number;
  readonly messages: readonly ParsedHarnessMessage[];
  readonly unknowns?: readonly ParsedHarnessUnknown[];
  readonly sourceArtifacts: readonly {
    readonly bytes: string | Uint8Array;
    readonly logicalPath: string;
    readonly role: string;
    readonly captureMode?: CaptureMode;
  }[];
  readonly snapshotSemantics?: string;
  readonly fidelity?: readonly FidelityAxis[];
  readonly loss?: readonly string[];
}

export function buildHarnessBundle(input: BuildHarnessBundleInput): SessionBundle {
  const artifacts = input.sourceArtifacts.map(a =>
    makeSourceArtifact({
      bytes: a.bytes,
      logicalPath: a.logicalPath,
      role: a.role,
      captureMode: a.captureMode ?? "exact-file",
    }),
  );
  const digest = sha256Of(
    artifacts
      .map(a => `${a.logicalPath}:${a.role}:${a.sha256}`)
      .sort()
      .join("\n"),
  );
  const source = importSourceFor(input.nativeSessionId, digest);
  const builder = new EvidenceBuilder(source);

  const firstTs = toIsoTimestamp(
    input.createdAt ?? input.messages[0]?.timestamp ?? input.unknowns?.[0]?.timestamp,
  );
  builder.emit(
    "session.started",
    { reason: "import", ...(input.cwd ? { cwd: input.cwd } : {}) },
    {
      nativeEventId: input.nativeSessionId,
      timestamp: firstTs,
      correlation: { agentSessionId: source.agentSessionId },
    },
  );

  let currentRun: { runId: string; turnId: string } | undefined;
  let runSeq = 0;
  let messageIndex = 0;
  let toolIndex = 0;
  const declaredTools = new Map<string, { name: string; arguments: unknown }>();
  const messageIdByNativeId = new Map<string, string>();

  const closeRun = (): void => {
    if (!currentRun) return;
    const lastTs = builder.events[builder.events.length - 1]?.timestamp ?? firstTs;
    builder.emit(
      "turn.completed",
      { turnIndex: 0, state: "completed" },
      {
        timestamp: lastTs,
        correlation: { runId: currentRun.runId, turnId: currentRun.turnId },
        entityRevision: 2,
      },
    );
    builder.emit(
      "run.settled",
      { state: "completed", idle: true },
      {
        timestamp: lastTs,
        correlation: { runId: currentRun.runId },
        entityRevision: 2,
      },
    );
  };

  const openRun = (seed: string, timestamp: string): void => {
    const runId = `run:import:${input.nativeSessionId}:${seed}:${runSeq++}`;
    const turnId = `turn:${runId}:0`;
    currentRun = { runId, turnId };
    builder.emit(
      "run.started",
      { state: "running" },
      {
        nativeEventId: `import:${seed}:run:start`,
        timestamp,
        correlation: { runId },
        entityRevision: 1,
      },
    );
    builder.emit(
      "turn.started",
      { turnIndex: 0, state: "running" },
      {
        nativeEventId: `import:${seed}:turn:start`,
        timestamp,
        correlation: { runId, turnId },
        entityRevision: 1,
      },
    );
  };

  for (let i = 0; i < input.messages.length; i++) {
    const msg = input.messages[i]!;
    const ts = toIsoTimestamp(msg.timestamp, firstTs);
    const nativeId = msg.nativeId ?? `m${i}`;
    if (msg.role === "user" && !msg.isSidechain) {
      closeRun();
      openRun(nativeId, ts);
    } else if (!currentRun) {
      openRun(nativeId, ts);
    }

    // Track tool declarations for later tool-result pairing.
    for (const block of msg.blocks) {
      if (block.type === "tool-call" && block.toolCallId) {
        declaredTools.set(block.toolCallId, { name: block.name, arguments: block.arguments });
      }
    }

    const messageId = `message:${input.nativeSessionId}:${nativeId}:${i}`;
    const parentId = msg.parentNativeId ? messageIdByNativeId.get(msg.parentNativeId) : undefined;

    const details: JsonRecord = {
      ...(msg.details ?? {}),
      ...(msg.inactive
        ? {
            visibility: "inactive",
            inactive: true,
            ...(msg.inactiveReason ? { [msg.inactiveReason]: true, inactiveReason: msg.inactiveReason } : {}),
          }
        : {}),
      ...(msg.isSidechain ? { isSidechain: true } : {}),
      ...(msg.agentId ? { agentId: msg.agentId } : {}),
    };

    const toolResultBlock = msg.blocks.find(b => b.type === "tool-result");
    const toolCallId =
      msg.toolCallId ??
      (toolResultBlock && toolResultBlock.type === "tool-result" ? toolResultBlock.toolCallId : undefined);
    const toolResultId =
      msg.toolResultId ??
      (toolResultBlock && toolResultBlock.type === "tool-result"
        ? toolResultBlock.toolResultId
        : toolCallId
          ? `result:${toolCallId}`
          : undefined);
    const declared = toolCallId ? declaredTools.get(toolCallId) : undefined;
    const toolName = msg.toolName ?? declared?.name;

    const nested: JsonRecord = {
      role: msg.role,
      content: msg.blocks.map(b => jsonValue(b)),
      ...(msg.model ? { model: msg.model } : {}),
      ...(msg.usage !== undefined ? { usage: jsonValue(msg.usage) } : {}),
      ...(msg.stopReason ? { stopReason: msg.stopReason } : {}),
      ...(toolCallId && msg.role === "tool" ? { toolCallId, toolResultId } : {}),
      ...(toolName && msg.role === "tool" ? { toolName } : {}),
      ...(Object.keys(details).length > 0 ? { details: jsonValue(details) } : {}),
      timestamp: ts,
    };

    builder.emit(
      "message.completed",
      {
        message: nested,
        messageIndex: messageIndex++,
        state: "completed",
      },
      {
        nativeEventId: nativeId,
        timestamp: ts,
        correlation: {
          runId: currentRun!.runId,
          turnId: currentRun!.turnId,
          messageId,
          ...(parentId ? { parentId } : {}),
          ...(toolCallId && msg.role === "tool" ? { toolCallId, toolResultId } : {}),
        },
        entityRevision: 1,
      },
    );

    if (msg.nativeId) {
      messageIdByNativeId.set(msg.nativeId, messageId);
    }

    if (msg.role === "tool" && toolCallId) {
      const content =
        toolResultBlock && toolResultBlock.type === "tool-result"
          ? toolResultBlock.content
          : msg.blocks.length === 1 && msg.blocks[0]!.type === "text"
            ? msg.blocks[0]!.text
            : null;
      const isError = toolResultBlock && toolResultBlock.type === "tool-result" ? toolResultBlock.isError : false;
      builder.emit(
        "tool.completed",
        {
          toolName: toolName ?? "unknown",
          args: jsonValue(declared?.arguments ?? {}),
          result: jsonValue(content),
          isError,
          state: isError ? "failed" : "completed",
          toolIndex: toolIndex++,
        },
        {
          nativeEventId: `${nativeId}:tool`,
          timestamp: ts,
          correlation: {
            runId: currentRun!.runId,
            turnId: currentRun!.turnId,
            messageId,
            toolCallId,
            toolResultId: toolResultId ?? `result:${toolCallId}`,
          },
          entityRevision: 1,
        },
      );
    }
  }

  for (const [idx, unk] of (input.unknowns ?? []).entries()) {
    builder.emit(
      "unknown.observed",
      { nativeType: unk.nativeType, value: jsonValue(unk.value) },
      {
        nativeEventId: unk.nativeEventId ?? `unk:${idx}`,
        timestamp: toIsoTimestamp(unk.timestamp, firstTs),
        ...(unk.parentId ? { correlation: { parentId: unk.parentId } } : {}),
      },
    );
  }

  closeRun();
  const lastTs = builder.events[builder.events.length - 1]?.timestamp ?? firstTs;
  builder.emit("session.ended", { reason: "import complete", state: "exited" }, { timestamp: lastTs });

  const snapshot = buildSnapshot({
    agentSessionId: source.agentSessionId,
    nativeSessionId: input.nativeSessionId,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    evidence: builder.events,
  });

  const fidelity: FidelityAxis[] = input.fidelity
    ? [...input.fidelity]
    : [
        { axis: "messages", level: "preserved", detail: `native ${input.provider} messages round-tripped in order` },
        { axis: "content-blocks", level: "preserved", detail: "text/thinking/tool-call/tool-result/unknown blocks preserved" },
        { axis: "tool-chain", level: "preserved", detail: "tool call declarations paired with tool results by toolCallId" },
        { axis: "inactive-branches", level: "preserved", detail: "inactive/reverted/rewound/compacted branch markers preserved in message details" },
      ];

  return makeBundle({
    native: {
      harness: input.provider,
      sessionId: input.nativeSessionId,
      sourceSha256: digest,
    },
    provenance: makeSourceProvenance(input.provider, artifacts, {
      adapterId: `usl-convert/harnesses/${input.provider}`,
      ...(input.snapshotSemantics ? { snapshotSemantics: input.snapshotSemantics } : {}),
    }),
    pivot: snapshot,
    evidence: builder.events,
    fidelity,
    loss: [...new Set(input.loss ?? [])],
  });
}
