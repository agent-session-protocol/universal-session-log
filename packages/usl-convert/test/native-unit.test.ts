import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  adapterFor,
  importDeepSeekSourceUnit,
  importKimiSourceUnit,
  serializeBundle,
  sourceUnitFromPath,
  UnsupportedAdapterOperationError,
} from "../src/index.js";

const providerFixtures = join(import.meta.dirname, "../../../fixtures/providers");

test("Kimi multi-artifact source units are deterministic and account for every native record", () => {
  const unit = sourceUnitFromPath("kimi", join(providerFixtures, "kimi"));
  assert.deepEqual(unit.artifacts.map(artifact => artifact.logicalPath), [
    "agents/agent-0/wire.jsonl",
    "agents/main/wire.jsonl",
    "state.json",
  ]);
  const first = importKimiSourceUnit(unit);
  const second = importKimiSourceUnit(unit);
  assert.equal(serializeBundle(first), serializeBundle(second));
  assert.equal(first.native.sessionId, "kimi-clean-1");
  assert.equal(first.provenance?.sources.length, 3);
  assert.equal(first.evidence.filter(event => event.type === "unknown.observed").length, 5);
  assert.equal(first.evidence.filter(event => event.type === "tool.started").length, 1);
  assert.equal(first.evidence.filter(event => event.type === "tool.completed").length, 1);
  assert.equal(first.evidence.some(event => event.correlation?.parentId === "main"), true);
});

test("DeepSeek JSONL and concatenated zstd artifacts preserve tool linkage", () => {
  for (const file of ["session.jsonl", "session.jsonl.zstd"]) {
    const bundle = importDeepSeekSourceUnit(sourceUnitFromPath("deepseek", join(providerFixtures, "deepseek", file)));
    assert.equal(bundle.native.sessionId, "dsh-clean-1");
    const started = bundle.evidence.find(event => event.type === "tool.started");
    const completed = bundle.evidence.find(event => event.type === "tool.completed");
    assert.equal(started?.correlation?.toolCallId, "call-1");
    assert.equal(completed?.correlation?.toolCallId, "call-1");
    assert.equal(bundle.evidence.filter(event => event.type === "unknown.observed").length, 8);
  }
});

test("archive-only adapters reject export with a stable error", () => {
  const unit = sourceUnitFromPath("kimi", join(providerFixtures, "kimi"));
  const bundle = importKimiSourceUnit(unit);
  assert.throws(
    () => adapterFor("kimi").exportBundle(bundle),
    (error: unknown) => error instanceof UnsupportedAdapterOperationError
      && error.code === "unsupported_operation"
      && error.details.adapter === "kimi",
  );
});

test("malformed native JSONL fails with the logical record location", () => {
  assert.throws(
    () => importDeepSeekSourceUnit({
      id: "bad",
      artifacts: [{
        path: "unused",
        logicalPath: "bad.jsonl",
        role: "primary",
        captureMode: "exact-file",
        bytes: new TextEncoder().encode("{bad}\n"),
      }],
    }),
    /malformed DeepSeek bad\.jsonl line 1/,
  );
});
