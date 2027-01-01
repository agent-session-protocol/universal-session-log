import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compareUtf16CodeUnits, computeUsfTurnId, jcsCanonicalize, jcsSha256, sha256Hex } from "../src/jcs.js";

test("core interop modules have strictly zero node:* imports (browser-isomorphic)", () => {
  const srcDir = join(import.meta.dirname, "../src");
  for (const file of ["jcs.ts", "usf.ts", "atif.ts", "hf-sts.ts", "interop.ts"]) {
    const content = readFileSync(join(srcDir, file), "utf8");
    assert.doesNotMatch(content, /["']node:/, `${file} must not import any node:* module`);
    assert.doesNotMatch(content, /\bBuffer\b/, `${file} must not reference Node Buffer`);
  }
});

test("pure-TS synchronous SHA-256 matches node:crypto across NIST, CJK, and multi-block vectors", () => {
  const samples = [
    "",
    "abc",
    "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
    "a".repeat(1024),
    "中文轨迹检索测试 🚀 RFC 8785 JCS",
    JSON.stringify({ nested: [1, 2, 3, { key: "值" }] }),
  ];
  for (const sample of samples) {
    const expected = createHash("sha256").update(sample, "utf8").digest("hex");
    assert.equal(sha256Hex(sample), expected, `mismatch for sample length ${sample.length}`);
  }
  const rawBytes = new Uint8Array(257);
  for (let i = 0; i < rawBytes.length; i++) rawBytes[i] = i & 0xff;
  assert.equal(sha256Hex(rawBytes), createHash("sha256").update(rawBytes).digest("hex"));
});

test("RFC 8785 JCS enforces UTF-16 code unit key ordering, -0 normalization, and string escaping", () => {
  // RFC 8785 §3.2.3 sorting example: \r < 1 < \u0080 < \u20ac < \ud83d\ude00 < \ufb33
  const keys = ["\ufb33", "\ud83d\ude00", "\u20ac", "\u0080", "1", "\r"];
  const sorted = [...keys].sort(compareUtf16CodeUnits);
  assert.deepEqual(sorted, ["\r", "1", "\u0080", "\u20ac", "\ud83d\ude00", "\ufb33"]);

  const input = {
    "\ufb33": "hebrew",
    "\ud83d\ude00": "emoji",
    "\u20ac": "euro",
    zeroNeg: -0,
    undef: undefined,
    ctrl: "\u0000\b\t\n\f\r\"\\",
    arr: [1, -0, undefined, "中文"],
  };
  assert.equal(
    jcsCanonicalize(input),
    '{"arr":[1,0,null,"中文"],"ctrl":"\\u0000\\b\\t\\n\\f\\r\\"\\\\","zeroNeg":0,"\u20ac":"euro","\ud83d\ude00":"emoji","\ufb33":"hebrew"}',
  );

  // Equivalent objects with different key insertion order hash identically
  const a = { b: 1, a: { y: true, x: "hi" } };
  const b = { a: { x: "hi", y: true }, b: 1 };
  assert.equal(jcsSha256(a), jcsSha256(b));

  // Non-finite numbers rejected per RFC 8785
  assert.throws(() => jcsCanonicalize(Number.NaN), TypeError);
  assert.throws(() => jcsCanonicalize(Number.POSITIVE_INFINITY), TypeError);
});

test("computeUsfTurnId generates deterministic lt1_ and pt1_ prefixed JCS SHA-256 IDs", () => {
  const localId = computeUsfTurnId("local", { b: 2, a: 1 });
  const localId2 = computeUsfTurnId("local", { a: 1, b: 2 });
  const pubId = computeUsfTurnId("published", { a: 1, b: 2 });
  assert.match(localId, /^lt1_[0-9a-f]{64}$/);
  assert.match(pubId, /^pt1_[0-9a-f]{64}$/);
  assert.equal(localId, localId2);
  assert.notEqual(localId, pubId);
});
