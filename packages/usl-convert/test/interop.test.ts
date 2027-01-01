import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateBundle, type SessionBundle } from "../src/bundle.js";
import { importPiSession } from "../src/pi.js";
import { convertTrace, detectTraceFormat, verifyTraceIntegrity } from "../src/interop.js";
import { PI_FIXTURE } from "./fixtures.js";

test("full 4-format interop chain ASP -> USF -> USF-JSONL -> ATIF 1.8 -> HF STS -> ASP", () => {
  const aspBundle = importPiSession(PI_FIXTURE).bundle;

  const toUsf = convertTrace(aspBundle, { from: "asp", to: "usf", profile: "local" });
  assert.equal(detectTraceFormat(toUsf.text), "usf");
  assert.equal(verifyTraceIntegrity(toUsf.text).ok, true);

  const toUsfJsonl = convertTrace(toUsf.text, { from: "auto", to: "usf-jsonl", profile: "local" });
  assert.equal(detectTraceFormat(toUsfJsonl.text), "usf-jsonl");
  assert.equal(verifyTraceIntegrity(toUsfJsonl.text).ok, true);

  const toAtif = convertTrace(toUsfJsonl.text, { from: "auto", to: "atif" });
  assert.equal(detectTraceFormat(toAtif.text), "atif");
  assert.equal(verifyTraceIntegrity(toAtif.text).ok, true);

  const toSts = convertTrace(toAtif.text, { from: "auto", to: "sts" });
  assert.equal(detectTraceFormat(toSts.text), "sts");
  assert.equal(verifyTraceIntegrity(toSts.text).ok, true);

  const backToAsp = convertTrace(toSts.text, { from: "auto", to: "asp" });
  assert.equal(detectTraceFormat(backToAsp.text), "asp");
  assert.equal(verifyTraceIntegrity(backToAsp.text).ok, true);
  validateBundle(backToAsp.output as SessionBundle);
  assert.ok((backToAsp.output as SessionBundle).pivot.messages.length > 0);
});

test("upgraded usl-convert CLI supports --from auto / --to usf|usf-jsonl|atif|sts|asp / --profile published and verify", () => {
  const dir = mkdtempSync(join(tmpdir(), "usl-c2-cli-"));
  const cwd = join(import.meta.dirname, "..");
  const runCli = (...args: string[]) =>
    JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { cwd, encoding: "utf8" }));

  try {
    const piFile = join(dir, "session.pi.jsonl");
    const usfLocal = join(dir, "session.local.usf.json");
    const usfPub = join(dir, "session.pub.usf.json");
    const atifFile = join(dir, "session.atif.json");
    const stsFile = join(dir, "session.sts.jsonl");
    const aspOut = join(dir, "session.restored.asp-bundle.json");
    writeFileSync(piFile, PI_FIXTURE);

    // pi -> usf(local) using --from auto
    const r1 = runCli("convert", "--from", "auto", "--to", "usf", "--profile", "local", piFile, "--out", usfLocal);
    assert.equal(r1.ok, true);
    assert.equal(r1.from, "pi");
    assert.equal(r1.to, "usf");

    // verify USF
    const vUsf = runCli("verify", usfLocal);
    assert.equal(vUsf.ok, true);
    assert.equal(vUsf.format, "usf");

    // usf(local) -> usf(published)
    const rPub = runCli("convert", "--from", "auto", "--to", "usf", "--profile", "published", usfLocal, "--out", usfPub);
    assert.equal(rPub.ok, true);
    const pubData = JSON.parse(readFileSync(usfPub, "utf8"));
    assert.equal(pubData.origin, undefined);
    assert.equal(pubData.x_asp_opaque, undefined);
    assert.match(pubData.session.turns[0].id, /^pt1_/);

    // usf -> atif -> sts -> asp
    assert.equal(runCli("convert", "--from", "auto", "--to", "atif", usfLocal, "--out", atifFile).ok, true);
    assert.equal(runCli("verify", atifFile).ok, true);
    assert.equal(runCli("convert", "--from", "auto", "--to", "sts", atifFile, "--out", stsFile).ok, true);
    assert.equal(runCli("verify", stsFile).ok, true);
    assert.equal(runCli("convert", "--from", "auto", "--to", "asp", stsFile, "--out", aspOut).ok, true);
    const restoredBundle = JSON.parse(readFileSync(aspOut, "utf8"));
    validateBundle(restoredBundle);

    // list-formats still preserves harnesses and exposes interopFormats
    const list = runCli("list-formats");
    assert.deepEqual(list.harnesses.map((h: { name: string }) => h.name), ["pi", "dimagent", "claude", "codex", "kimi", "deepseek"]);
    assert.deepEqual(list.interopFormats.map((f: { name: string }) => f.name), ["asp", "usf", "usf-jsonl", "atif", "sts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
