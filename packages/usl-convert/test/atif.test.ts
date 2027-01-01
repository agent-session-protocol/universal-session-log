import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ATIF_SCHEMA_VERSION,
  atifToUsf,
  parseAtifJson,
  serializeAtifJson,
  usfToAtif,
  verifyAtifTrajectory,
  type AtifTrajectory,
} from "../src/atif.js";
import { finalizeTurns, verifyUsfEnvelope, type UsfEnvelope } from "../src/usf.js";

test("ATIF-v1.8 cross-step observation.results pairing, recursive subagent_trajectories, and symmetric token invariants", () => {
  const atifInput: AtifTrajectory = {
    schema_version: ATIF_SCHEMA_VERSION,
    session_id: "atif-sess-1",
    agent: { name: "claude", version: "1.0.0", model_name: "claude-sonnet-4-5" },
    notes: "Refactor parser with subagent",
    steps: [
      { step_id: 1, timestamp: "2026-09-02T08:00:00.000Z", source: "system", message: "Follow strict TypeScript rules." },
      { step_id: 2, timestamp: "2026-09-02T08:00:01.000Z", source: "user", message: "Inspect src/parser.ts and delegate tests" },
      {
        step_id: 3,
        timestamp: "2026-09-02T08:00:02.000Z",
        source: "agent",
        model_name: "claude-sonnet-4-5",
        reasoning_content: "Launch a subagent to audit test files",
        message: "Spawning test auditor subagent.",
        tool_calls: [
          { tool_call_id: "tc_sub_1", function_name: "spawn_agent", arguments: { task: "audit tests" } },
          { tool_call_id: "tc_raw_2", function_name: "edit", arguments: '{"file":"x.ts', raw_arguments: '{"file":"x.ts' },
        ],
        metrics: { prompt_tokens: 1000, cached_tokens: 600, completion_tokens: 250, reasoning_tokens: 120 },
      },
      // Cross-step observation on step 4 referencing step 3's tool calls!
      {
        step_id: 4,
        timestamp: "2026-09-02T08:00:05.000Z",
        source: "agent",
        message: "",
        observation: {
          results: [
            {
              source_call_id: "tc_sub_1",
              content: "Subagent finished: 12 tests passed",
              subagent_trajectory_ref: [{ session_id: "sub-traj-1" }],
            },
            {
              source_call_id: "tc_raw_2",
              content: "Invalid JSON arguments",
              is_error: true,
            },
          ],
        },
      },
    ],
    subagent_trajectories: [
      {
        schema_version: ATIF_SCHEMA_VERSION,
        session_id: "sub-traj-1",
        agent: { name: "test-auditor", model_name: "claude-haiku-4" },
        steps: [
          { step_id: 1, timestamp: "2026-09-02T08:00:03.000Z", source: "user", message: "audit tests" },
          {
            step_id: 2,
            timestamp: "2026-09-02T08:00:04.000Z",
            source: "agent",
            message: "All 12 tests passed.",
            metrics: { prompt_tokens: 300, cached_tokens: 100, completion_tokens: 50 },
          },
        ],
      },
    ],
  };

  const preCheck = verifyAtifTrajectory(atifInput);
  assert.equal(preCheck.ok, true, preCheck.errors.join("; "));
  assert.equal(preCheck.stepCount, 6);
  assert.equal(preCheck.subagentCount, 1);

  // ATIF -> USF
  const { envelope: usf, report: toUsfReport } = atifToUsf(atifInput, { profile: "local" });
  assert.equal(toUsfReport.lossless, true);
  assert.equal(verifyUsfEnvelope(usf).ok, true);

  // Verify cross-step observation results paired onto tool_calls
  const userTurn = usf.session.turns.find(t => t.items.some(i => i.type === "assistant"));
  assert.ok(userTurn);
  const assistant = userTurn.items.find(i => i.type === "assistant");
  assert.ok(assistant && assistant.type === "assistant");
  const subCall = assistant.parts.find(p => p.type === "tool_call" && p.id === "tc_sub_1");
  assert.ok(subCall && subCall.type === "tool_call");
  assert.equal(subCall.result?.content, "Subagent finished: 12 tests passed");
  assert.equal(subCall.runs?.length, 1);
  assert.equal(subCall.runs![0]!.id, "sub-traj-1");

  const rawCall = assistant.parts.find(p => p.type === "tool_call" && p.id === "tc_raw_2");
  assert.ok(rawCall && rawCall.type === "tool_call");
  assert.equal(rawCall.raw, true);
  assert.equal(rawCall.arguments, '{"file":"x.ts');
  assert.equal(rawCall.result?.is_error, true);

  // USF -> ATIF roundtrip
  const { trajectory: roundtripped } = usfToAtif(usf);
  const parsedBack = parseAtifJson(serializeAtifJson(roundtripped));
  const postCheck = verifyAtifTrajectory(parsedBack);
  assert.equal(postCheck.ok, true, postCheck.errors.join("; "));
  assert.equal(parsedBack.subagent_trajectories?.length, 1);
  assert.equal(parsedBack.final_metrics?.total_prompt_tokens, 1000);
  assert.equal(parsedBack.final_metrics?.total_cached_tokens, 600);
  assert.equal(parsedBack.final_metrics?.total_completion_tokens, 250);
  assert.equal(parsedBack.final_metrics?.total_reasoning_tokens, 120);
});

test("ATIF verification catches token invariant violations and usfToAtif emits explicit ConversionReport for stripped opaque payloads", () => {
  const invalid: AtifTrajectory = {
    schema_version: ATIF_SCHEMA_VERSION,
    session_id: "bad-metrics",
    agent: { name: "test" },
    steps: [
      {
        step_id: 1,
        source: "agent",
        message: "hi",
        metrics: { prompt_tokens: 100, cached_tokens: 200, completion_tokens: 50, reasoning_tokens: 80 },
      },
    ],
  };
  const check = verifyAtifTrajectory(invalid);
  assert.equal(check.ok, false);
  assert.ok(check.errors.some(e => e.includes("cached_tokens")));
  assert.ok(check.errors.some(e => e.includes("reasoning_tokens")));

  // USF with opaque signature & inactive turn -> ATIF reports explicit drops/strips
  const { turns } = finalizeTurns(
    [
      {
        originalId: "t0",
        parentOriginalId: null,
        cwd: "/tmp/private",
        items: [
          {
            type: "assistant",
            parts: [{ type: "reasoning", text: "think", signature: "opaque-sig-1" }, { type: "text", text: "ok" }],
          },
        ],
      },
      {
        originalId: "t1",
        parentOriginalId: "t0",
        state: "inactive",
        items: [{ type: "user", content: "rewound" }],
      },
    ],
    "local",
  );
  const env: UsfEnvelope = {
    origin: { host: "local" },
    workspace: { cwd: "/tmp/private" },
    session: { usf: 1, id: "s1", harness: { name: "claude" }, turns },
  };
  const { report } = usfToAtif(env);
  assert.equal(report.lossless, false);
  assert.ok(report.strippedOpaquePayloads.includes("thinking.signature"));
  assert.ok(report.droppedFields.includes("origin"));
  assert.ok(report.droppedFields.includes("turn.state:inactive"));
});
