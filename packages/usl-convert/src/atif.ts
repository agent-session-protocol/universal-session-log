/**
 * Clean-room MIT implementation of Harbor ATIF-v1.8 (`.atif.json`)
 * bidirectional interop with USF v1 (and ASP via USF).
 *
 * Features:
 * - Exact StepObject bidirectional mapping (system / user / agent)
 * - Cross-step `observation.results` pairing by `source_call_id`
 * - Recursive `subagent_trajectories` & `subagent_trajectory_ref`
 * - Symmetric token usage invariants (`cached <= input`, `reasoning <= output`)
 * - Explicit `ConversionReport`
 *
 * Strictly zero `node:*` imports — fully isomorphic across Node.js and browsers.
 */

import { compareUtf16CodeUnits } from "./jcs.js";
import {
  encodeUsfToolArguments,
  finalizeTurns,
  normalizeUsage,
  publishUsfEnvelope,
  USF_VERSION,
  type ConversionReport,
  type UsfAssistantItem,
  type UsfAssistantPart,
  type UsfEnvelope,
  type UsfItem,
  type UsfProfile,
  type UsfReasoningPart,
  type UsfRun,
  type UsfToolCallPart,
  type UsfToolResultPayload,
  type UsfTurn,
  type UsfUsage,
} from "./usf.js";

export const ATIF_SCHEMA_VERSION = "ATIF-v1.8" as const;

export interface AtifAgent {
  readonly name: string;
  readonly version?: string;
  readonly model_name?: string;
  readonly extra?: Record<string, unknown>;
}

export interface AtifMetrics {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly cached_tokens?: number;
  readonly reasoning_tokens?: number;
  readonly cost_usd?: number;
  readonly extra?: Record<string, unknown>;
}

export interface AtifToolCall {
  readonly tool_call_id: string;
  readonly function_name: string;
  readonly arguments: Record<string, unknown> | string;
  /** Set when original tool call carried unparseable partial JSON arguments. */
  readonly raw_arguments?: string;
}

export interface AtifSubagentTrajectoryRef {
  readonly session_id: string;
  readonly trajectory_path?: string;
  readonly extra?: Record<string, unknown>;
}

export interface AtifObservationResult {
  readonly source_call_id?: string | null;
  readonly content: string | readonly unknown[];
  readonly is_error?: boolean;
  readonly subagent_trajectory_ref?: readonly AtifSubagentTrajectoryRef[];
}

export interface AtifObservation {
  readonly results: readonly AtifObservationResult[];
}

export interface AtifStep {
  readonly step_id: number;
  readonly timestamp?: string;
  readonly source: "system" | "user" | "agent";
  readonly message: string | readonly unknown[];
  readonly model_name?: string;
  readonly reasoning_content?: string;
  readonly tool_calls?: readonly AtifToolCall[];
  readonly observation?: AtifObservation;
  readonly metrics?: AtifMetrics;
  readonly is_copied_context?: boolean;
  readonly extra?: Record<string, unknown>;
}

export interface AtifFinalMetrics {
  readonly total_prompt_tokens?: number;
  readonly total_completion_tokens?: number;
  readonly total_cached_tokens?: number;
  readonly total_reasoning_tokens?: number;
  readonly total_cost_usd?: number;
  readonly total_steps: number;
  readonly extra?: Record<string, unknown>;
}

export interface AtifTrajectory {
  readonly schema_version: string;
  readonly session_id: string;
  readonly agent: AtifAgent;
  readonly steps: readonly AtifStep[];
  readonly notes?: string;
  readonly final_metrics?: AtifFinalMetrics;
  readonly continued_trajectory_ref?: string;
  readonly subagent_trajectories?: readonly AtifTrajectory[];
  readonly extra?: Record<string, unknown>;
}

export interface AtifVerificationResult {
  readonly ok: boolean;
  readonly schemaVersion: string;
  readonly stepCount: number;
  readonly subagentCount: number;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

type JsonRecord = Record<string, unknown>;
function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function usageToAtifMetrics(usage: UsfUsage | undefined, warnings: string[]): AtifMetrics | undefined {
  if (!usage) return undefined;
  const norm = normalizeUsage(usage, warnings);
  if (!norm) return undefined;
  const metrics: AtifMetrics = {
    ...(norm.input_tokens !== undefined ? { prompt_tokens: norm.input_tokens } : {}),
    ...(norm.output_tokens !== undefined ? { completion_tokens: norm.output_tokens } : {}),
    ...(norm.cached_input_tokens !== undefined ? { cached_tokens: norm.cached_input_tokens } : {}),
    ...(norm.reasoning_tokens !== undefined ? { reasoning_tokens: norm.reasoning_tokens } : {}),
  };
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function atifMetricsToUsage(metrics: AtifMetrics | undefined, warnings: string[]): UsfUsage | undefined {
  if (!metrics) return undefined;
  return normalizeUsage(
    {
      input_tokens: metrics.prompt_tokens,
      cached_input_tokens: metrics.cached_tokens,
      output_tokens: metrics.completion_tokens,
      reasoning_tokens: metrics.reasoning_tokens,
    },
    warnings,
  );
}

function contentToAtifMessage(content: string | readonly unknown[]): string | readonly unknown[] {
  if (typeof content === "string") return content;
  return deepClone(content);
}

function resultContentToAtif(content: unknown): string | readonly unknown[] {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return deepClone(content);
  if (content === null || content === undefined) return "";
  return JSON.stringify(content);
}

function convertTurnsToAtifTrajectory(input: {
  readonly sessionId: string;
  readonly agentName: string;
  readonly agentVersion?: string;
  readonly title?: string;
  readonly turns: readonly UsfTurn[];
  readonly droppedFields: Set<string>;
  readonly strippedOpaque: Set<string>;
  readonly warnings: string[];
}): AtifTrajectory {
  const steps: AtifStep[] = [];
  const subagents: AtifTrajectory[] = [];
  let nextStepId = 1;
  let primaryModel: string | undefined;

  let totalPrompt = 0;
  let totalCompletion = 0;
  let totalCached = 0;
  let totalReasoning = 0;
  let hasMetrics = false;

  const pushSubrun = (run: UsfRun): AtifSubagentTrajectoryRef => {
    const childTraj = convertTurnsToAtifTrajectory({
      sessionId: run.id,
      agentName: run.agent ?? run.name ?? run.kind,
      agentVersion: undefined,
      title: run.name,
      turns: run.turns,
      droppedFields: input.droppedFields,
      strippedOpaque: input.strippedOpaque,
      warnings: input.warnings,
    });
    const annotated: AtifTrajectory = {
      ...childTraj,
      extra: {
        ...(childTraj.extra ?? {}),
        usf_run_kind: run.kind,
        ...(run.status ? { status: run.status } : {}),
        ...(run.parent_tool_call_id ? { parent_tool_call_id: run.parent_tool_call_id } : {}),
        ...(run.duration_ms !== undefined ? { duration_ms: run.duration_ms } : {}),
      },
    };
    subagents.push(annotated);
    return {
      session_id: run.id,
      extra: {
        kind: run.kind,
        ...(run.name ? { name: run.name } : {}),
        ...(run.status ? { status: run.status } : {}),
      },
    };
  };

  for (const turn of input.turns) {
    if (turn.cwd !== undefined) input.droppedFields.add("turn.cwd");
    if (turn.state === "inactive" || turn.state === "hidden") {
      input.droppedFields.add(`turn.state:${turn.state}`);
      input.warnings.push(`ATIF export omitted ${turn.state} branch turn ${turn.id}`);
      continue;
    }

    // Index of the first step emitted for this turn: observations never merge across turn
    // boundaries, and turns that do not open with a user step carry an explicit marker.
    const turnFirstStep = steps.length;
    const pushStep = (step: AtifStep): void => {
      const isFirst = steps.length === turnFirstStep;
      if (step.source === "user" && !isFirst) {
        steps.push({ ...step, extra: { ...(step.extra ?? {}), usf_turn: "continue" } });
      } else if (step.source !== "user" && isFirst && turnFirstStep > 0) {
        steps.push({ ...step, extra: { ...(step.extra ?? {}), usf_turn: "start" } });
      } else {
        steps.push(step);
      }
    };

    for (const item of turn.items) {
      if (item.type === "system") {
        pushStep({
          step_id: nextStepId++,
          ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
          source: "system",
          message: item.text,
          extra: { category: item.category, ...(item.data ? { data: deepClone(item.data) } : {}) },
        });
        continue;
      }

      if (item.type === "user") {
        pushStep({
          step_id: nextStepId++,
          ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
          source: "user",
          message: contentToAtifMessage(item.content),
        });
        continue;
      }

      if (item.type === "summary") {
        pushStep({
          step_id: nextStepId++,
          ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
          source: "system",
          message: item.text,
          is_copied_context: true,
          extra: { usf_item_type: "summary", ...(item.scope ? { scope: item.scope } : {}) },
        });
        continue;
      }

      if (item.type === "run") {
        const ref = pushSubrun(item.run);
        pushStep({
          step_id: nextStepId++,
          ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
          source: "agent",
          message: `[subagent:${item.run.name ?? item.run.id}]`,
          observation: {
            results: [{ source_call_id: item.run.parent_tool_call_id ?? null, content: "", subagent_trajectory_ref: [ref] }],
          },
          extra: { usf_item_type: "run", run_id: item.run.id },
        });
        continue;
      }

      if (item.type === "tool_result") {
        // Attach to preceding agent step if it has a matching tool_call and no observation yet,
        // otherwise emit a standalone observation step.
        const obsResult: AtifObservationResult = {
          source_call_id: item.tool_call_id,
          content: resultContentToAtif(item.content),
          ...(item.is_error ? { is_error: true } : {}),
        };
        const prev = steps.length > turnFirstStep ? steps[steps.length - 1] : undefined;
        if (
          prev &&
          prev.source === "agent" &&
          asRecord(prev.extra).usf_item_type !== "run" &&
          prev.tool_calls?.some(tc => tc.tool_call_id === item.tool_call_id) &&
          !prev.observation?.results.some(r => r.source_call_id === item.tool_call_id)
        ) {
          const existing = prev.observation?.results ?? [];
          steps[steps.length - 1] = {
            ...prev,
            observation: { results: [...existing, obsResult] },
          };
        } else {
          pushStep({
            step_id: nextStepId++,
            ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
            source: "agent",
            message: "",
            observation: { results: [obsResult] },
          });
        }
        continue;
      }

      if (item.type === "assistant") {
        if (item.model && !primaryModel) primaryModel = item.model;
        const textSegments: string[] = [];
        const reasoningSegments: string[] = [];
        const toolCalls: AtifToolCall[] = [];
        const obsResults: AtifObservationResult[] = [];

        for (const part of item.parts) {
          if (part.type === "text") {
            textSegments.push(part.text);
          } else if (part.type === "reasoning") {
            if (part.text) reasoningSegments.push(part.text);
            if (part.signature !== undefined) input.strippedOpaque.add("thinking.signature");
            if (part.encrypted_content !== undefined) input.strippedOpaque.add("codex.encrypted_reasoning");
          } else if (part.type === "tool_call") {
            const atifArgs: Record<string, unknown> | string =
              part.raw === true
                ? typeof part.arguments === "string"
                  ? part.arguments
                  : JSON.stringify(part.arguments)
                : part.arguments !== null && typeof part.arguments === "object" && !Array.isArray(part.arguments)
                  ? deepClone(part.arguments as Record<string, unknown>)
                  : typeof part.arguments === "string"
                    ? part.arguments
                    : { value: deepClone(part.arguments) };

            toolCalls.push({
              tool_call_id: part.id,
              function_name: part.name,
              arguments: atifArgs,
              ...(part.raw ? { raw_arguments: typeof part.arguments === "string" ? part.arguments : JSON.stringify(part.arguments) } : {}),
            });

            const refs = part.runs && part.runs.length > 0 ? part.runs.map(pushSubrun) : undefined;
            if (part.result || refs) {
              obsResults.push({
                source_call_id: part.id,
                content: part.result ? resultContentToAtif(part.result.content) : "",
                ...(part.result?.is_error ? { is_error: true } : {}),
                ...(refs ? { subagent_trajectory_ref: refs } : {}),
              });
            }
          }
        }

        const metrics = usageToAtifMetrics(item.usage, input.warnings);
        if (metrics) {
          hasMetrics = true;
          totalPrompt += metrics.prompt_tokens ?? 0;
          totalCompletion += metrics.completion_tokens ?? 0;
          totalCached += metrics.cached_tokens ?? 0;
          totalReasoning += metrics.reasoning_tokens ?? 0;
        }

        pushStep({
          step_id: nextStepId++,
          ...(item.timestamp ?? turn.timestamp ? { timestamp: item.timestamp ?? turn.timestamp } : {}),
          source: "agent",
          message: textSegments.join("\n"),
          ...(item.model ? { model_name: item.model } : {}),
          ...(reasoningSegments.length > 0 ? { reasoning_content: reasoningSegments.join("\n") } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          ...(obsResults.length > 0 ? { observation: { results: obsResults } } : {}),
          ...(metrics ? { metrics } : {}),
        });
      }
    }
  }

  return {
    schema_version: ATIF_SCHEMA_VERSION,
    session_id: input.sessionId,
    agent: {
      name: input.agentName,
      ...(input.agentVersion ? { version: input.agentVersion } : {}),
      ...(primaryModel ? { model_name: primaryModel } : {}),
    },
    steps,
    ...(input.title ? { notes: input.title } : {}),
    final_metrics: {
      ...(hasMetrics
        ? {
            total_prompt_tokens: totalPrompt,
            total_completion_tokens: totalCompletion,
            ...(totalCached > 0 ? { total_cached_tokens: totalCached } : {}),
            ...(totalReasoning > 0 ? { total_reasoning_tokens: totalReasoning } : {}),
          }
        : {}),
      total_steps: steps.length,
    },
    ...(subagents.length > 0 ? { subagent_trajectories: subagents } : {}),
  };
}

/** Convert a USF v1 envelope into a Harbor ATIF-v1.8 trajectory with explicit `ConversionReport`. */
export function usfToAtif(envelope: UsfEnvelope): { readonly trajectory: AtifTrajectory; readonly report: ConversionReport } {
  const droppedFields = new Set<string>();
  const strippedOpaque = new Set<string>();
  const warnings: string[] = [];

  if (envelope.origin !== undefined) droppedFields.add("origin");
  if (envelope.workspace?.cwd !== undefined) droppedFields.add("workspace.cwd");
  if (envelope.x_asp_opaque !== undefined) {
    strippedOpaque.add("x_asp_opaque");
    if (envelope.x_asp_opaque.thinkingSignatures?.length) strippedOpaque.add("thinking.signature");
    if (envelope.x_asp_opaque.encryptedReasonings?.length) strippedOpaque.add("codex.encrypted_reasoning");
  }

  const trajectory = convertTurnsToAtifTrajectory({
    sessionId: envelope.session.id,
    agentName: envelope.session.harness.name,
    agentVersion: envelope.session.harness.version,
    title: envelope.session.title,
    turns: envelope.session.turns,
    droppedFields,
    strippedOpaque,
    warnings,
  });

  const dropped = [...droppedFields].sort(compareUtf16CodeUnits);
  const stripped = [...strippedOpaque].sort(compareUtf16CodeUnits);
  return {
    trajectory,
    report: {
      from: "usf",
      to: "atif",
      lossless: dropped.length === 0 && stripped.length === 0,
      droppedFields: dropped,
      strippedOpaquePayloads: stripped,
      warnings,
    },
  };
}

/**
 * Convert a Harbor ATIF-v1.8 trajectory into a USF v1 envelope (`local` or `published`).
 * Supports cross-step `observation.results` pairing and recursive `subagent_trajectories`.
 */
export function atifToUsf(
  trajectory: AtifTrajectory,
  options: { readonly profile?: UsfProfile } = {},
): { readonly envelope: UsfEnvelope; readonly report: ConversionReport } {
  const profile: UsfProfile = options.profile ?? "local";
  if (profile === "published") {
    // Route through the single published sanitizer (home-path redaction, opaque scrub, pt1_ IDs).
    const local = atifToUsf(trajectory, { profile: "local" });
    const { origin: _origin, ...withoutOrigin } = local.envelope;
    const pub = publishUsfEnvelope(withoutOrigin);
    return {
      envelope: pub.envelope,
      report: { ...pub.report, from: "atif", to: "usf(published)", warnings: [...local.report.warnings, ...pub.report.warnings] },
    };
  }
  const warnings: string[] = [];
  const droppedFields: string[] = [];

  const convertTrajectoryTurns = (traj: AtifTrajectory): readonly UsfTurn[] => {
    const subTrajMap = new Map<string, AtifTrajectory>();
    for (const sub of traj.subagent_trajectories ?? []) {
      subTrajMap.set(sub.session_id, sub);
    }
    const attachedSubIds = new Set<string>();

    // First pass: index all cross-step observation results keyed by source_call_id
    const obsByCallId = new Map<string, { result: UsfToolResultPayload; subRefs: AtifSubagentTrajectoryRef[] }>();
    const standaloneObsByStep = new Map<number, AtifObservationResult[]>();
    const declaredCallIds = new Set<string>();
    // Pre-compute the USF turn ordinal of every step (same boundary rule as the grouping loop
    // below) so observations are only inlined onto tool calls of the SAME turn.
    const stepTurn: number[] = [];
    let turnOrdinal = -1;
    for (const step of traj.steps) {
      const boundary = asRecord(step.extra).usf_turn;
      const starts = (step.source === "user" && boundary !== "continue") || boundary === "start";
      if (turnOrdinal < 0 || starts) turnOrdinal += 1;
      stepTurn.push(turnOrdinal);
    }
    const callTurn = new Map<string, number>();
    traj.steps.forEach((step, idx) => {
      for (const tc of step.tool_calls ?? []) {
        declaredCallIds.add(tc.tool_call_id);
        if (!callTurn.has(tc.tool_call_id)) callTurn.set(tc.tool_call_id, stepTurn[idx]!);
      }
    });

    traj.steps.forEach((step, idx) => {
      const isRunContainer = asRecord(step.extra).usf_item_type === "run";
      for (const res of step.observation?.results ?? []) {
        const cid = nonEmptyString(res.source_call_id);
        if (cid && declaredCallIds.has(cid) && !isRunContainer && !obsByCallId.has(cid) && callTurn.get(cid) === stepTurn[idx]) {
          obsByCallId.set(cid, {
            result: {
              content: deepClone(res.content),
              ...(res.is_error ? { is_error: true } : {}),
              ...(step.timestamp ? { timestamp: step.timestamp } : {}),
            },
            subRefs: [...(res.subagent_trajectory_ref ?? [])],
          });
        } else {
          const list = standaloneObsByStep.get(step.step_id) ?? [];
          list.push(res);
          standaloneObsByStep.set(step.step_id, list);
        }
      }
    });

    const buildUsfRun = (subTraj: AtifTrajectory, parentCallId?: string): UsfRun => {
      attachedSubIds.add(subTraj.session_id);
      const extra = asRecord(subTraj.extra);
      const kind = (["subagent", "workflow", "tool_agent", "background"].includes(String(extra.usf_run_kind))
        ? String(extra.usf_run_kind)
        : "subagent") as UsfRun["kind"];
      const subTurns = convertTrajectoryTurns(subTraj);
      return {
        id: subTraj.session_id,
        kind,
        name: subTraj.notes ?? subTraj.agent.name,
        agent: subTraj.agent.name,
        ...(subTraj.agent.model_name ? { model: subTraj.agent.model_name } : {}),
        ...(typeof extra.status === "string" ? { status: extra.status as UsfRun["status"] } : { status: "completed" }),
        ...(parentCallId ? { parent_tool_call_id: parentCallId } : {}),
        ...(typeof extra.duration_ms === "number" ? { duration_ms: extra.duration_ms } : {}),
        turns: subTurns,
      };
    };

    // Group steps into USF turns (new turn starts at each user step, or first step).
    const rawTurns: Array<{
      originalId: string;
      parentOriginalId: string | null;
      timestamp?: string;
      items: UsfItem[];
    }> = [];

    const ensureTurn = (seed: string, ts?: string): { originalId: string; parentOriginalId: string | null; timestamp?: string; items: UsfItem[] } => {
      if (rawTurns.length === 0) {
        const created = { originalId: seed, parentOriginalId: null, ...(ts ? { timestamp: ts } : {}), items: [] as UsfItem[] };
        rawTurns.push(created);
        return created;
      }
      return rawTurns[rawTurns.length - 1]!;
    };

    for (const step of traj.steps) {
      const extra = asRecord(step.extra);
      const boundary = extra.usf_turn;

      const startsTurn = (step.source === "user" && boundary !== "continue") || boundary === "start";
      if (startsTurn || (step.source === "user" && rawTurns.length === 0)) {
        const prev = rawTurns[rawTurns.length - 1];
        rawTurns.push({
          originalId: `step:${step.step_id}`,
          parentOriginalId: prev ? prev.originalId : null,
          ...(step.timestamp ? { timestamp: step.timestamp } : {}),
          items: [] as UsfItem[],
        });
      }

      if (step.source === "user") {
        const userTurn = rawTurns[rawTurns.length - 1]!;
        userTurn.items.push({
          type: "user",
          content: typeof step.message === "string" ? step.message : (deepClone(step.message) as never),
          ...(step.timestamp ? { timestamp: step.timestamp } : {}),
        });
        continue;
      }

      const currentTurn = ensureTurn(`step:${step.step_id}`, step.timestamp);

      if (step.source === "system") {
        const text = typeof step.message === "string" ? step.message : JSON.stringify(step.message);
        if (step.is_copied_context || extra.usf_item_type === "summary") {
          currentTurn.items.push({
            type: "summary",
            text,
            ...(typeof extra.scope === "string" ? { scope: extra.scope as "compaction" | "branch" | "session" } : {}),
            ...(step.timestamp ? { timestamp: step.timestamp } : {}),
          });
        } else {
          const cat = (["instruction", "environment", "policy", "lifecycle", "notice"].includes(String(extra.category))
            ? String(extra.category)
            : "instruction") as "instruction" | "environment" | "policy" | "lifecycle" | "notice";
          currentTurn.items.push({
            type: "system",
            category: cat,
            text,
            ...(step.timestamp ? { timestamp: step.timestamp } : {}),
          });
        }
        continue;
      }

      // source === "agent"
      const standaloneObs = standaloneObsByStep.get(step.step_id) ?? [];

      // Pure run-container step emitted by usfToAtif
      if (extra.usf_item_type === "run" && standaloneObs.length > 0) {
        for (const obs of standaloneObs) {
          for (const ref of obs.subagent_trajectory_ref ?? []) {
            const sub = subTrajMap.get(ref.session_id);
            if (sub) {
              currentTurn.items.push({
                type: "run",
                run: buildUsfRun(sub, nonEmptyString(obs.source_call_id)),
                ...(step.timestamp ? { timestamp: step.timestamp } : {}),
              });
            }
          }
        }
        continue;
      }

      const parts: UsfAssistantPart[] = [];
      if (nonEmptyString(step.reasoning_content)) {
        const reasoningPart: UsfReasoningPart = { type: "reasoning", text: step.reasoning_content! };
        parts.push(reasoningPart);
      }
      if (typeof step.message === "string" && step.message.length > 0) {
        parts.push({ type: "text", text: step.message });
      } else if (Array.isArray(step.message) && step.message.length > 0) {
        parts.push({ type: "text", text: JSON.stringify(step.message) });
      }

      for (const tc of step.tool_calls ?? []) {
        const encoded =
          tc.raw_arguments !== undefined
            ? encodeUsfToolArguments(tc.raw_arguments, true)
            : encodeUsfToolArguments(tc.arguments);
        const paired = obsByCallId.get(tc.tool_call_id);
        const runs: UsfRun[] = [];
        for (const ref of paired?.subRefs ?? []) {
          const sub = subTrajMap.get(ref.session_id);
          if (sub) runs.push(buildUsfRun(sub, tc.tool_call_id));
        }
        const callPart: UsfToolCallPart = {
          type: "tool_call",
          id: tc.tool_call_id,
          name: tc.function_name,
          arguments: encoded.arguments,
          ...(encoded.raw ? { raw: true } : {}),
          ...(paired?.result ? { result: paired.result } : {}),
          ...(runs.length > 0 ? { runs } : {}),
        };
        parts.push(callPart);
      }

      const usage = atifMetricsToUsage(step.metrics, warnings);
      if (parts.length > 0 || usage) {
        const assistantItem: UsfAssistantItem = {
          type: "assistant",
          ...(step.model_name ?? traj.agent.model_name ? { model: step.model_name ?? traj.agent.model_name } : {}),
          ...(usage ? { usage } : {}),
          ...(step.timestamp ? { timestamp: step.timestamp } : {}),
          parts,
        };
        currentTurn.items.push(assistantItem);
      }

      for (const obs of standaloneObs) {
        const refs = obs.subagent_trajectory_ref ?? [];
        for (const ref of refs) {
          const sub = subTrajMap.get(ref.session_id);
          if (sub) {
            currentTurn.items.push({
              type: "run",
              run: buildUsfRun(sub, nonEmptyString(obs.source_call_id)),
              ...(step.timestamp ? { timestamp: step.timestamp } : {}),
            });
          }
        }
        if (obs.content !== "" || nonEmptyString(obs.source_call_id)) {
          currentTurn.items.push({
            type: "tool_result",
            tool_call_id: nonEmptyString(obs.source_call_id) ?? `step:${step.step_id}:obs`,
            content: deepClone(obs.content),
            ...(obs.is_error ? { is_error: true } : {}),
            ...(step.timestamp ? { timestamp: step.timestamp } : {}),
          });
        }
      }
    }

    // Attach any unreferenced subagent trajectories so no subagent data is dropped
    for (const sub of traj.subagent_trajectories ?? []) {
      if (!attachedSubIds.has(sub.session_id)) {
        const turn = ensureTurn("subagents");
        turn.items.push({ type: "run", run: buildUsfRun(sub) });
      }
    }

    return finalizeTurns(rawTurns, profile).turns;
  };

  const turns = convertTrajectoryTurns(trajectory);
  const firstTs = trajectory.steps.find(s => s.timestamp)?.timestamp;
  const lastTs = [...trajectory.steps].reverse().find(s => s.timestamp)?.timestamp;

  const envelope: UsfEnvelope = {
    ...(profile === "local"
      ? {
          origin: {
            harness_session_id: trajectory.session_id,
            ...(firstTs ? { captured_at: firstTs } : {}),
          },
        }
      : {}),
    session: {
      usf: USF_VERSION,
      id: trajectory.session_id,
      harness: {
        name: trajectory.agent.name || "atif",
        ...(trajectory.agent.version ? { version: trajectory.agent.version } : {}),
      },
      ...(trajectory.notes ? { title: trajectory.notes } : {}),
      ...(firstTs ? { created_at: firstTs } : {}),
      ...(lastTs ? { updated_at: lastTs } : {}),
      turns,
    },
  };

  return {
    envelope,
    report: {
      from: "atif",
      to: `usf(${profile})`,
      lossless: droppedFields.length === 0,
      droppedFields,
      strippedOpaquePayloads: [],
      warnings,
    },
  };
}

/** Validate an ATIF-v1.8 trajectory: schema version, sequential step_ids, token invariants, and subagents. */
export function verifyAtifTrajectory(trajectory: AtifTrajectory): AtifVerificationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let stepCount = 0;
  let subagentCount = 0;

  const check = (traj: AtifTrajectory, scope: string): void => {
    if (!traj || typeof traj !== "object") {
      errors.push(`${scope}: trajectory must be an object`);
      return;
    }
    if (typeof traj.schema_version !== "string" || !traj.schema_version.startsWith("ATIF")) {
      errors.push(`${scope}: invalid schema_version "${String(traj.schema_version)}"`);
    }
    if (!nonEmptyString(traj.session_id)) {
      errors.push(`${scope}: missing session_id`);
    }
    if (!traj.agent || !nonEmptyString(traj.agent.name)) {
      errors.push(`${scope}: missing agent.name`);
    }
    if (!Array.isArray(traj.steps)) {
      errors.push(`${scope}: steps must be an array`);
      return;
    }

    const declaredCalls = new Set<string>();
    const subIds = new Set((Array.isArray(traj.subagent_trajectories) ? traj.subagent_trajectories : []).map(s => s?.session_id));
    for (let i = 0; i < traj.steps.length; i++) {
      stepCount += 1;
      const step = traj.steps[i]!;
      if (!step || typeof step !== "object") {
        errors.push(`${scope}.steps[${i}]: step must be an object`);
        continue;
      }
      if (step.step_id !== i + 1) {
        errors.push(`${scope}.steps[${i}]: expected sequential step_id ${i + 1}, got ${String(step.step_id)}`);
      }
      if (!["system", "user", "agent"].includes(step.source)) {
        errors.push(`${scope}.steps[${i}]: invalid source "${String(step.source)}"`);
      }
      if (step.tool_calls !== undefined && !Array.isArray(step.tool_calls)) {
        errors.push(`${scope}.steps[${i}]: tool_calls must be an array`);
      }
      for (const tc of Array.isArray(step.tool_calls) ? step.tool_calls : []) {
        if (declaredCalls.has(tc.tool_call_id)) {
          warnings.push(`${scope}.steps[${i}]: duplicate tool_call_id "${tc.tool_call_id}"`);
        }
        declaredCalls.add(tc.tool_call_id);
      }
      const results = Array.isArray(step.observation?.results) ? step.observation!.results : [];
      for (const obs of results) {
        if (obs.source_call_id && !declaredCalls.has(obs.source_call_id)) {
          warnings.push(`${scope}.steps[${i}]: observation source_call_id "${obs.source_call_id}" has no prior tool_call`);
        }
        for (const ref of Array.isArray(obs.subagent_trajectory_ref) ? obs.subagent_trajectory_ref : []) {
          if (!subIds.has(ref?.session_id)) {
            warnings.push(`${scope}.steps[${i}]: subagent_trajectory_ref "${String(ref?.session_id)}" is not embedded in subagent_trajectories`);
          }
        }
      }
      if (step.metrics) {
        if (
          step.metrics.cached_tokens !== undefined &&
          step.metrics.prompt_tokens !== undefined &&
          step.metrics.cached_tokens > step.metrics.prompt_tokens
        ) {
          errors.push(`${scope}.steps[${i}]: cached_tokens (${step.metrics.cached_tokens}) exceeds prompt_tokens (${step.metrics.prompt_tokens})`);
        }
        if (
          step.metrics.reasoning_tokens !== undefined &&
          step.metrics.completion_tokens !== undefined &&
          step.metrics.reasoning_tokens > step.metrics.completion_tokens
        ) {
          errors.push(`${scope}.steps[${i}]: reasoning_tokens (${step.metrics.reasoning_tokens}) exceeds completion_tokens (${step.metrics.completion_tokens})`);
        }
      }
    }

    for (const sub of traj.subagent_trajectories ?? []) {
      subagentCount += 1;
      check(sub, `${scope}.subagent(${sub.session_id})`);
    }
  };

  check(trajectory, "root");
  return {
    ok: errors.length === 0,
    schemaVersion: String(trajectory?.schema_version ?? ""),
    stepCount,
    subagentCount,
    errors,
    warnings,
  };
}

export function parseAtifJson(text: string): AtifTrajectory {
  const parsed = JSON.parse(text) as unknown;
  const rec = asRecord(parsed);
  if (!String(rec.schema_version ?? "").startsWith("ATIF") || !Array.isArray(rec.steps)) {
    throw new Error("invalid Harbor ATIF JSON: expected schema_version starting with 'ATIF' and steps[]");
  }
  return parsed as AtifTrajectory;
}

export function serializeAtifJson(trajectory: AtifTrajectory, pretty = true): string {
  return pretty ? `${JSON.stringify(trajectory, null, 2)}\n` : `${JSON.stringify(trajectory)}\n`;
}
