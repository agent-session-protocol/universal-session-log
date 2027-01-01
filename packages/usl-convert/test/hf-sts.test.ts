import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseSts,
  serializeStsJsonl,
  serializeStsSingleJson,
  stsToUsf,
  usfToSts,
  verifyStsDocument,
} from "../src/hf-sts.js";
import { finalizeTurns, verifyUsfEnvelope, type UsfEnvelope } from "../src/usf.js";

test("HF STS streaming .sts.jsonl and single-line JSON dataset variant round-trip with subtraces and raw tool args", () => {
  const { turns: subTurns } = finalizeTurns(
    [
      {
        originalId: "sub0",
        parentOriginalId: null,
        timestamp: "2026-09-03T09:00:02.000Z",
        items: [
          { type: "user", content: "Search Chinese docs 架构设计" },
          { type: "assistant", model: "deepseek-r1", parts: [{ type: "reasoning", text: "检索中文文档" }, { type: "text", text: "找到 3 处引用" }] },
        ],
      },
    ],
    "local",
  );

  const { turns } = finalizeTurns(
    [
      {
        originalId: "t0",
        parentOriginalId: null,
        timestamp: "2026-09-03T09:00:00.000Z",
        items: [
          { type: "system", category: "instruction", text: "You are a coding assistant." },
          { type: "user", content: "Check 架构设计 and patch config" },
          {
            type: "assistant",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 150, reasoning_tokens: 60 },
            parts: [
              { type: "reasoning", text: "Delegate search first" },
              { type: "text", text: "Running subagent search." },
              {
                type: "tool_call",
                id: "call_search_1",
                name: "subagent_search",
                arguments: { query: "架构设计" },
                result: { content: "Found 3 matches", is_error: false },
                runs: [
                  {
                    id: "subtrace-1",
                    kind: "subagent",
                    name: "doc-finder",
                    agent: "deepseek",
                    status: "completed",
                    parent_tool_call_id: "call_search_1",
                    turns: subTurns,
                  },
                ],
              },
              {
                type: "tool_call",
                id: "call_partial_2",
                name: "write_config",
                arguments: '{"port": 808',
                raw: true,
                result: { content: "JSON syntax error", is_error: true },
              },
            ],
          },
        ],
      },
    ],
    "local",
  );

  const usf: UsfEnvelope = {
    session: { usf: 1, id: "sts-demo-1", harness: { name: "claude", version: "1.2" }, title: "中文 STS 互操作", turns },
  };

  // USF -> STS streaming JSONL
  const { document: stsDoc, report } = usfToSts(usf);
  assert.equal(report.lossless, true);
  const check = verifyStsDocument(stsDoc);
  assert.equal(check.ok, true, check.errors.join("; "));
  assert.equal(check.subtraceCount, 1);

  const jsonl = serializeStsJsonl(stsDoc);
  const lines = jsonl.trim().split("\n");
  assert.equal(JSON.parse(lines[0]!).type, "session");
  assert.ok(lines.slice(1).some(l => JSON.parse(l).role === "tool"));

  // Parse streaming JSONL back -> USF
  const parsedStreaming = parseSts(jsonl);
  const { envelope: backFromStreaming } = stsToUsf(parsedStreaming, { profile: "local" });
  assert.equal(verifyUsfEnvelope(backFromStreaming).ok, true);

  // Also test single-line JSON dataset variant!
  const singleJson = serializeStsSingleJson(stsDoc);
  assert.equal(singleJson.trim().split("\n").length, 1);
  const parsedSingle = parseSts(singleJson);
  const { envelope: backFromSingle } = stsToUsf(parsedSingle, { profile: "published" });
  assert.equal(verifyUsfEnvelope(backFromSingle).ok, true);
  assert.equal(verifyUsfEnvelope(backFromSingle).profile, "published");

  // Verify raw: true partial tool args and recursive subtrace survived both encodings
  const assistant = backFromStreaming.session.turns[0]!.items.find(i => i.type === "assistant");
  assert.ok(assistant && assistant.type === "assistant");
  const subCall = assistant.parts.find(p => p.type === "tool_call" && p.id === "call_search_1");
  assert.ok(subCall && subCall.type === "tool_call");
  assert.equal(subCall.runs?.length, 1);
  assert.equal(subCall.runs![0]!.id, "subtrace-1");
  const partialCall = assistant.parts.find(p => p.type === "tool_call" && p.id === "call_partial_2");
  assert.ok(partialCall && partialCall.type === "tool_call");
  assert.equal(partialCall.raw, true);
  assert.equal(partialCall.arguments, '{"port": 808');
  assert.equal(partialCall.result?.is_error, true);
});
