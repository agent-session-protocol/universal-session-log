/**
 * S2 adversarial regression suite: RFC 8785 JCS edge cases, published-profile privacy,
 * orphan tool results, continuation turns, multi-level subagent round-trips, and
 * hostile inputs across ASP / USF / ATIF 1.8 / HF STS.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { atifToUsf, usfToAtif, verifyAtifTrajectory } from "../src/atif.js";
import * as browserApi from "../src/browser.js";
import { parseSts, serializeStsJsonl, stsToUsf, usfToSts } from "../src/hf-sts.js";
import { convertTrace, detectTraceFormat, parseToUsf } from "../src/interop.js";
import { compareUtf16CodeUnits, hasLoneSurrogate, jcsCanonicalize, jcsSha256, sha256Hex, utf8Encode } from "../src/jcs.js";
import {
  aspBundleToUsf,
  finalizeTurns,
  parseUsfJsonl,
  publishUsfEnvelope,
  redactHomePaths,
  serializeUsfJsonl,
  usfToAspBundle,
  verifyUsfEnvelope,
  type UsfEnvelope,
  type UsfItem,
  type UsfRun,
  type UsfTurn,
} from "../src/usf.js";

type Draft = { originalId?: string; parentOriginalId: string | null; timestamp?: string; cwd?: string; items: readonly UsfItem[] };

function envelopeOf(drafts: Draft[], extra: Partial<UsfEnvelope> = {}, title?: string): UsfEnvelope {
  const { turns } = finalizeTurns(drafts, "local");
  return {
    ...extra,
    session: {
      usf: 1,
      id: "s2-adversarial",
      harness: { name: "claude" },
      ...(title ? { title } : {}),
      created_at: "2026-09-04T08:00:00.000Z",
      turns,
    },
  };
}

function runOf(id: string, name: string, items: readonly UsfItem[], ts = "2026-09-04T08:00:05.000Z"): UsfRun {
  const { turns } = finalizeTurns([{ originalId: `${id}:t0`, parentOriginalId: null, timestamp: ts, items }], "local");
  return { id, kind: "subagent", name, agent: name, status: "completed", turns };
}

function maxRunDepth(turns: readonly UsfTurn[], depth = 0): number {
  let max = depth;
  for (const turn of turns) {
    for (const item of turn.items) {
      const runs: UsfRun[] = [];
      if (item.type === "run") runs.push(item.run);
      if (item.type === "assistant") for (const p of item.parts) if (p.type === "tool_call" && p.runs) runs.push(...p.runs);
      for (const r of runs) max = Math.max(max, maxRunDepth(r.turns, depth + 1));
    }
  }
  return max;
}

function runNames(turns: readonly UsfTurn[], out: string[] = []): string[] {
  for (const turn of turns) {
    for (const item of turn.items) {
      const runs: UsfRun[] = [];
      if (item.type === "run") runs.push(item.run);
      if (item.type === "assistant") for (const p of item.parts) if (p.type === "tool_call" && p.runs) runs.push(...p.runs);
      for (const r of runs) {
        out.push(String(r.name));
        runNames(r.turns, out);
      }
    }
  }
  return out;
}

function itemTypesPerTurn(env: UsfEnvelope): string[][] {
  return env.session.turns.map(t => t.items.map(i => i.type));
}

// ---------------------------------------------------------------------------
// RFC 8785 JCS
// ---------------------------------------------------------------------------

test("JCS orders keys by UTF-16 code units (emoji / CJK Ext-B before BMP compatibility chars), not code points", () => {
  const value = { "\uff01": 1, "\ud840\udc00": 2, "\ufb33": 3, "\ud83d\ude00": 4, a: 5, "\u20ac": 6 };
  const canonical = jcsCanonicalize(value);
  assert.equal(canonical, '{"a":5,"\u20ac":6,"\ud83d\ude00":4,"\ud840\udc00":2,"\ufb33":3,"\uff01":1}');
  // Code point order would put U+FB33 / U+FF01 before U+20000 / U+1F600.
  assert.ok(compareUtf16CodeUnits("\ud83d\ude00", "\ufb33") < 0);
  assert.ok("\ud83d\ude00".codePointAt(0)! > "\ufb33".codePointAt(0)!);
});

test("JCS reproduces the RFC 8785 \u00a73.2.4 sample and ES6 Number::toString edge cases", () => {
  const input = JSON.parse(
    String.raw`{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/","literals":[null,true,false]}`,
  ) as unknown;
  assert.equal(
    jcsCanonicalize(input),
    String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"` + "\u20ac" + String.raw`$\u000f\nA'B\"\\\\\"/"}`,
  );
  const numbers = [-0, 0, 5e-324, 1.7976931348623157e308, 1e21, 1e-7, 123456789012345680000, -1.5, 0.1 + 0.2];
  assert.equal(jcsCanonicalize(numbers), "[0,0,5e-324,1.7976931348623157e+308,1e+21,1e-7,123456789012345680000,-1.5,0.30000000000000004]");
  assert.throws(() => jcsCanonicalize([Number.NaN]), TypeError);
  assert.throws(() => jcsCanonicalize({ x: Number.NEGATIVE_INFINITY }), TypeError);
});

test("JCS rejects lone surrogates by default; replace / escape policies are explicit and digest-stable", () => {
  for (const bad of ["a\ud800", "\udc00b", "x\ud83d", { ["k\udfff"]: 1 }]) {
    assert.throws(() => jcsCanonicalize(bad), /lone UTF-16 surrogate/);
  }
  assert.equal(hasLoneSurrogate("ok\ud83d\ude00"), false);
  assert.equal(hasLoneSurrogate("bad\ud83d"), true);
  assert.equal(jcsCanonicalize("a\ud800", { loneSurrogates: "replace" }), '"a\ufffd"');
  assert.equal(jcsCanonicalize("a\ud800", { loneSurrogates: "escape" }), '"a\\ud800"');
  assert.equal(JSON.parse(jcsCanonicalize("a\ud800", { loneSurrogates: "escape" })), "a\ud800");
  // Digest of a lone surrogate equals the digest of U+FFFD (TextEncoder semantics).
  assert.equal(jcsSha256({ t: "cut\ud83d" }), jcsSha256({ t: "cut\ufffd" }));
});

test("utf8Encode fallback (no TextEncoder) is byte-identical to TextEncoder, including lone surrogates", () => {
  const samples = ["", "ascii", "\u00e9\u20ac", "\ud83d\ude00\ud840\udc00", "lone\ud800", "\udc00x", "end\ud83d", "\u4e2d\u6587".repeat(100)];
  const native = samples.map(s => Array.from(utf8Encode(s)));
  const nativeDigests = samples.map(s => sha256Hex(s));
  const saved = (globalThis as { TextEncoder?: unknown }).TextEncoder;
  try {
    delete (globalThis as { TextEncoder?: unknown }).TextEncoder;
    assert.equal(typeof (globalThis as { TextEncoder?: unknown }).TextEncoder, "undefined");
    samples.forEach((s, i) => {
      assert.deepEqual(Array.from(utf8Encode(s)), native[i], `bytes differ for sample ${i}`);
      assert.equal(sha256Hex(s), nativeDigests[i]);
    });
  } finally {
    (globalThis as { TextEncoder?: unknown }).TextEncoder = saved;
  }
});

test("USF JSONL preserves lone surrogates losslessly while turn IDs stay verifiable", () => {
  const env = envelopeOf([{ parentOriginalId: null, timestamp: "2026-09-04T08:00:00.000Z", items: [{ type: "user", content: "truncated emoji \ud83d" }] }]);
  assert.equal(verifyUsfEnvelope(env).ok, true);
  const text = serializeUsfJsonl(env);
  const back = parseUsfJsonl(text);
  const user = back.session.turns[0]!.items[0]!;
  assert.ok(user.type === "user");
  assert.equal(user.content, "truncated emoji \ud83d");
  assert.equal(verifyUsfEnvelope(back).ok, true);
});

// ---------------------------------------------------------------------------
// Published profile privacy
// ---------------------------------------------------------------------------

test("redactHomePaths strips Unix and Windows usernames but leaves URLs and shared roots alone", () => {
  assert.equal(redactHomePaths("/Users/alice/proj/a.ts"), "~/proj/a.ts");
  assert.equal(redactHomePaths("cd /home/bob && ls"), "cd ~ && ls");
  assert.equal(redactHomePaths("C:\\Users\\Carol Smith\\repo\\x.ts"), "~\\repo\\x.ts");
  assert.equal(redactHomePaths("c:/users/dave/x"), "~/x");
  assert.equal(redactHomePaths('{"p":"C:\\\\Users\\\\eve\\\\a'), '{"p":"~\\\\a');
  assert.equal(redactHomePaths("file:///Users/frank/x"), "file://~/x");
  assert.equal(redactHomePaths("https://example.com/Users/gina/page"), "https://example.com/Users/gina/page");
  assert.equal(redactHomePaths("/Users/Shared/data and C:\\Users\\Public\\x"), "/Users/Shared/data and C:\\Users\\Public\\x");
});

test("published profile leaves zero home-path / signature / encrypted_content residue at any depth and is prototype-safe", () => {
  const hostileArgs = JSON.parse('{"__proto__":{"polluted":true},"path":"/Users/alice/x","nested":{"encrypted_content":"gAAAA-blob"}}') as Record<string, unknown>;
  const nestedRun = runOf("run-deep", "deep-agent", [
    { type: "user", content: "inspect /home/frank/.ssh/config" },
    { type: "assistant", parts: [{ type: "reasoning", text: "deep thought", signature: "SIG-DEEP" }, { type: "text", text: "done" }] },
  ]);
  const env = envelopeOf(
    [
      {
        originalId: "t0",
        parentOriginalId: null,
        cwd: "/Users/alice/proj",
        timestamp: "2026-09-04T08:00:00.000Z",
        items: [
          { type: "system", category: "environment", text: "cwd=/Users/alice/proj", data: { cwd: "/Users/alice/proj" } },
          { type: "user", content: "open /Users/alice/proj/a.ts, C:\\Users\\Bob Smith\\repo\\x.ts, https://example.com/Users/dave/page" },
          {
            type: "assistant",
            parts: [
              { type: "reasoning", text: "plan", signature: "SIG-TOP", encrypted_content: "ENC-TOP" },
              { type: "tool_call", id: "call_1", name: "read", arguments: hostileArgs, result: { content: [{ type: "thinking", thinking: "t", signature: "SIG-RESULT" }, "from C:\\Users\\eve\\a.txt"] }, runs: [nestedRun] },
              { type: "tool_call", id: "call_2", name: "bash", arguments: '{"cmd":"cat /Users/alice/.env', raw: true },
            ],
          },
        ],
      },
    ],
    { origin: { user: "alice", source_path: "/Users/alice/.claude/x.jsonl" }, workspace: { cwd: "/Users/alice/proj", repo: "/Users/alice/proj" } },
    "Fix /Users/alice/proj",
  );
  assert.equal(verifyUsfEnvelope(env).ok, true);

  const { envelope: pub, report } = publishUsfEnvelope(env);
  const text = JSON.stringify(pub);
  for (const secret of ["alice", "Bob Smith", "frank", "eve", "SIG-", "ENC-TOP", "gAAAA-blob", "signature", "encrypted_content"]) {
    assert.ok(!text.includes(secret), `published output leaked ${secret}`);
  }
  assert.ok(text.includes("https://example.com/Users/dave/page"));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  const call = pub.session.turns[0]!.items[2]!;
  assert.ok(call.type === "assistant");
  const part = call.parts[1]!;
  assert.ok(part.type === "tool_call");
  assert.ok(Object.prototype.hasOwnProperty.call(part.arguments, "__proto__"));
  assert.equal(Object.getPrototypeOf(part.arguments), Object.prototype);
  const raw = call.parts[2]!;
  assert.ok(raw.type === "tool_call" && raw.raw === true && raw.arguments === '{"cmd":"cat ~/.env');

  assert.ok(report.droppedFields.includes("path.home"));
  assert.ok(report.strippedOpaquePayloads.includes("thinking.signature"));
  assert.ok(report.strippedOpaquePayloads.includes("codex.encrypted_reasoning"));
  const verified = verifyUsfEnvelope(pub);
  assert.equal(verified.ok, true, verified.errors.join("; "));
  assert.equal(verified.profile, "published");
  assert.deepEqual(verified.warnings, []);
  assert.match(pub.session.turns[0]!.id, /^pt1_[0-9a-f]{64}$/);

  // Published via every importer route converges on the same sanitizer.
  for (const to of ["atif", "sts", "usf-jsonl"] as const) {
    const exported = convertTrace(env, { from: "usf", to }).text;
    const pubAgain = parseToUsf(exported, { profile: "published" }).envelope;
    const again = JSON.stringify(pubAgain);
    for (const secret of ["alice", "frank", "eve", "SIG-", "gAAAA-blob"]) assert.ok(!again.includes(secret), `${to}->published leaked ${secret}`);
    assert.equal(verifyUsfEnvelope(pubAgain).ok, true);
  }
});

test("verifyUsfEnvelope flags opaque residue smuggled into a published envelope", () => {
  const { turns } = finalizeTurns(
    [{ parentOriginalId: null, items: [{ type: "tool_result", tool_call_id: "x", content: { encrypted_content: "leak" } }] }],
    "published",
  );
  const res = verifyUsfEnvelope({ session: { usf: 1, id: "p", harness: { name: "usf" }, turns } });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.includes("opaque payload residue")));
});

// ---------------------------------------------------------------------------
// Structural edge cases across formats
// ---------------------------------------------------------------------------

function orphanEnvelope(): UsfEnvelope {
  return envelopeOf([
    {
      originalId: "t0",
      parentOriginalId: null,
      timestamp: "2026-09-04T08:00:00.000Z",
      items: [
        { type: "user", content: "run it", timestamp: "2026-09-04T08:00:00.000Z" },
        { type: "tool_result", tool_call_id: "ghost_call", tool_name: "bash", content: "orphan output", is_error: true, timestamp: "2026-09-04T08:00:01.000Z" },
      ],
    },
  ]);
}

test("orphan tool_result (no declaring tool_call) survives USF -> ATIF / STS / ASP -> USF", () => {
  const env = orphanEnvelope();
  const atif = usfToAtif(env).trajectory;
  assert.ok(verifyAtifTrajectory(atif).warnings.some(w => w.includes("ghost_call")));
  const sts = parseSts(serializeStsJsonl(usfToSts(env).document));
  const asp = usfToAspBundle(env).bundle;
  for (const back of [atifToUsf(atif).envelope, stsToUsf(sts).envelope, aspBundleToUsf(asp).envelope]) {
    assert.equal(verifyUsfEnvelope(back).ok, true);
    const orphan = back.session.turns.flatMap(t => t.items).find(i => i.type === "tool_result");
    assert.ok(orphan && orphan.type === "tool_result", "orphan tool_result must not be dropped");
    assert.equal(orphan.tool_call_id, "ghost_call");
    assert.equal(orphan.is_error, true);
    assert.equal(orphan.content, "orphan output");
  }
});

test("assistant-only continuation turns, consecutive assistant calls and cross-turn results keep turn structure via ATIF and STS", () => {
  const env = envelopeOf([
    {
      originalId: "t0",
      parentOriginalId: null,
      timestamp: "2026-09-04T08:00:00.000Z",
      items: [
        { type: "user", content: "start" },
        { type: "assistant", parts: [{ type: "tool_call", id: "call_a", name: "bash", arguments: { command: "make" } }] },
      ],
    },
    {
      originalId: "t1",
      parentOriginalId: "t0",
      timestamp: "2026-09-04T08:00:10.000Z",
      items: [
        { type: "assistant", parts: [{ type: "text", text: "continuing after interruption" }] },
        { type: "tool_result", tool_call_id: "call_a", content: "late result" },
      ],
    },
    {
      originalId: "t2",
      parentOriginalId: "t1",
      timestamp: "2026-09-04T08:00:20.000Z",
      items: [
        { type: "user", content: "again" },
        { type: "user", content: "and more context" },
        { type: "assistant", parts: [{ type: "tool_call", id: "call_b", name: "read", arguments: { path: "a" }, result: { content: "A" } }] },
        { type: "assistant", parts: [{ type: "tool_call", id: "call_c", name: "read", arguments: { path: "b" }, result: { content: "B" } }] },
        { type: "assistant", parts: [{ type: "text", text: "both read" }] },
      ],
    },
  ]);
  const expected = itemTypesPerTurn(env);
  const viaAtif = atifToUsf(usfToAtif(env).trajectory).envelope;
  const viaSts = stsToUsf(parseSts(serializeStsJsonl(usfToSts(env).document))).envelope;
  for (const [label, back] of [["atif", viaAtif], ["sts", viaSts]] as const) {
    assert.deepEqual(itemTypesPerTurn(back), expected, `${label} turn grouping drifted`);
    const late = back.session.turns[1]!.items[1]!;
    assert.ok(late.type === "tool_result" && late.tool_call_id === "call_a" && late.content === "late result", `${label} cross-turn result`);
    assert.equal(verifyUsfEnvelope(back).ok, true);
  }
});

test("three-level nested subagent runs round-trip through ATIF, STS and ASP", () => {
  const level3 = runOf("run-l3", "level-3-auditor", [{ type: "user", content: "audit" }, { type: "assistant", parts: [{ type: "text", text: "clean" }] }]);
  const level2 = runOf("run-l2", "level-2-reviewer", [
    { type: "user", content: "review" },
    { type: "run", run: level3, timestamp: "2026-09-04T08:00:06.000Z" },
    { type: "summary", text: "level-2 summary", scope: "compaction" },
  ]);
  const level1 = runOf("run-l1", "level-1-planner", [
    { type: "user", content: "plan" },
    { type: "assistant", parts: [{ type: "tool_call", id: "call_l2", name: "Task", arguments: { prompt: "review" }, result: { content: "reviewed" }, runs: [level2] }] },
  ]);
  const env = envelopeOf([
    {
      originalId: "t0",
      parentOriginalId: null,
      timestamp: "2026-09-04T08:00:00.000Z",
      items: [
        { type: "user", content: "ship it" },
        { type: "assistant", parts: [{ type: "tool_call", id: "call_l1", name: "Task", arguments: { prompt: "plan" }, result: { content: "planned" }, runs: [level1] }] },
        { type: "run", run: { ...runOf("run-side", "side-worker", [{ type: "user", content: "side" }]), parent_tool_call_id: "call_l1" } },
      ],
    },
  ]);
  assert.equal(verifyUsfEnvelope(env).ok, true);
  assert.equal(maxRunDepth(env.session.turns), 3);
  const names = runNames(env.session.turns).sort();

  const viaAtif = atifToUsf(JSON.parse(JSON.stringify(usfToAtif(env).trajectory))).envelope;
  const viaSts = stsToUsf(parseSts(serializeStsJsonl(usfToSts(env).document))).envelope;
  const viaAsp = aspBundleToUsf(usfToAspBundle(env).bundle).envelope;
  for (const [label, back] of [["atif", viaAtif], ["sts", viaSts], ["asp", viaAsp]] as const) {
    const verified = verifyUsfEnvelope(back);
    assert.equal(verified.ok, true, `${label}: ${verified.errors.join("; ")}`);
    assert.equal(maxRunDepth(back.session.turns), 3, `${label} lost nesting depth`);
    assert.deepEqual(runNames(back.session.turns).sort(), names, `${label} run names`);
    const callL1 = back.session.turns[0]!.items.flatMap(i => (i.type === "assistant" ? i.parts : [])).find(p => p.type === "tool_call" && p.id === "call_l1");
    assert.ok(callL1 && callL1.type === "tool_call");
    assert.equal(callL1.result?.content, "planned", `${label}: parent tool result overwritten by run container`);
  }
  // Published projection of the nested tree is fully re-hashed to pt1_.
  const pub = publishUsfEnvelope(viaAsp).envelope;
  assert.equal(verifyUsfEnvelope(pub).ok, true);
  assert.equal(maxRunDepth(pub.session.turns), 3);
});

test("empty sessions convert across all formats and verify", () => {
  const env: UsfEnvelope = { session: { usf: 1, id: "empty", harness: { name: "usf" }, turns: [] } };
  for (const to of ["asp", "usf", "usf-jsonl", "atif", "sts"] as const) {
    const out = convertTrace(env, { from: "usf", to });
    const back = parseToUsf(out.text).envelope;
    assert.equal(back.session.turns.length, 0, `${to} invented turns`);
    assert.equal(verifyUsfEnvelope(back).ok, true);
  }
  const headerOnly = serializeUsfJsonl(env);
  assert.equal(headerOnly.trim().split("\n").length, 2);
  assert.equal(detectTraceFormat(headerOnly.split("\n")[0]!), "usf-jsonl");
  assert.equal(detectTraceFormat('{"type":"session","session_id":"x","harness":"h"}'), "sts");
});

test("very large CJK / emoji text survives JSONL and every format with stable digests", () => {
  const big = "鉴权逻辑🀄内存泄漏𠀀".repeat(25_000);
  const env = envelopeOf([{ parentOriginalId: null, timestamp: "2026-09-04T08:00:00.000Z", items: [{ type: "user", content: big }, { type: "assistant", parts: [{ type: "text", text: big }] }] }]);
  const back = parseUsfJsonl(serializeUsfJsonl(env));
  assert.equal(jcsSha256(back), jcsSha256(env));
  for (const to of ["atif", "sts", "asp"] as const) {
    const again = parseToUsf(convertTrace(env, { from: "usf", to }).text).envelope;
    const user = again.session.turns[0]!.items.find(i => i.type === "user");
    assert.ok(user && user.type === "user" && user.content === big, `${to} corrupted large CJK text`);
  }
});

test("half-broken JSON tool arguments stay raw:true and byte-exact across all formats", () => {
  const broken = '{"cmd":"npm te\u4e2d\\"';
  const env = envelopeOf([{ parentOriginalId: null, items: [{ type: "user", content: "go" }, { type: "assistant", parts: [{ type: "tool_call", id: "c1", name: "shell", arguments: broken, raw: true }] }] }]);
  for (const to of ["atif", "sts", "asp", "usf-jsonl"] as const) {
    const back = parseToUsf(convertTrace(env, { from: "usf", to }).text).envelope;
    const call = back.session.turns[0]!.items.flatMap(i => (i.type === "assistant" ? i.parts : [])).find(p => p.type === "tool_call");
    assert.ok(call && call.type === "tool_call");
    assert.equal(call.raw, true, `${to} lost raw flag`);
    assert.equal(call.arguments, broken, `${to} altered raw arguments`);
  }
});

test("STS duplicate tool results: first is inlined, later duplicates stay standalone (no silent loss)", () => {
  const doc = parseSts(
    [
      JSON.stringify({ type: "session", session_id: "dup", harness: "h" }),
      JSON.stringify({ type: "message", role: "user", content: "x" }),
      JSON.stringify({ type: "message", role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }),
      JSON.stringify({ type: "message", role: "tool", tool_call_id: "c1", content: "first" }),
      JSON.stringify({ type: "message", role: "tool", tool_call_id: "c1", content: "second" }),
    ].join("\n"),
  );
  const env = stsToUsf(doc).envelope;
  const items = env.session.turns[0]!.items;
  const call = items.flatMap(i => (i.type === "assistant" ? i.parts : [])).find(p => p.type === "tool_call");
  assert.ok(call && call.type === "tool_call" && call.result?.content === "first");
  const standalone = items.find(i => i.type === "tool_result");
  assert.ok(standalone && standalone.type === "tool_result" && standalone.content === "second");
});

test("hostile / malformed inputs fail with errors instead of crashing verification", () => {
  assert.equal(verifyUsfEnvelope({ session: { usf: 1, id: "x", harness: { name: "h" }, turns: [null as unknown as UsfTurn] } }).ok, false);
  assert.equal(verifyUsfEnvelope({} as UsfEnvelope).ok, false);
  const atif = verifyAtifTrajectory({ schema_version: 42, session_id: "s", agent: { name: "a" }, steps: [] } as never);
  assert.equal(atif.ok, false);
  assert.throws(() => detectTraceFormat("not json at all"), /neither JSON nor JSONL/);
});

test("browser facade parses every format exactly like the Node interop pivot", () => {
  const env = orphanEnvelope();
  for (const to of ["asp", "usf", "usf-jsonl", "atif", "sts"] as const) {
    const text = convertTrace(env, { from: "usf", to }).text;
    const viaBrowser = browserApi.parseAnyTrace(text, `x.${to}`);
    const viaNode = parseToUsf(text).envelope;
    assert.deepEqual(viaBrowser.usf, viaNode, `${to} browser/node pivot mismatch`);
    assert.equal(viaBrowser.verified, true, `${to}: ${viaBrowser.verifyNote}`);
  }
  assert.equal(typeof browserApi.publishUsf, "function");
});
