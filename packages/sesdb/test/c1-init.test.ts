import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALL_HARNESS_PROVIDERS,
  HARNESS_SPECS,
  detectLocalProviders,
  dispatchC1Cli,
  resolveHarnessProvider,
  runImportCommand,
  runInitCommand,
  runProviderDetectCommand,
  runProviderEnableCommand,
  type C1DaemonTransport,
} from "../src/cli-init.js";

function makeTempHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `sesdb-c1-init-${prefix}-`));
}

function writeNested(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
}

class MockTransport implements C1DaemonTransport {
  readonly calls: Array<{ path: string; method: string; body?: unknown }> = [];
  private readonly home: string;

  constructor(home: string) {
    this.home = home;
  }

  async local<T>(path: string, init: RequestInit = {}): Promise<T> {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    this.calls.push({ path, method, body });

    if (path.startsWith("/v1/providers/detect")) {
      return detectLocalProviders(this.home) as unknown as T;
    }
    if (path === "/v1/providers/enable-batch") {
      const req = body as { mode: string; providers?: string[] };
      const detected = detectLocalProviders(this.home).detected;
      const enabled =
        req.mode === "detected"
          ? detected
          : req.mode === "all"
            ? [...ALL_HARNESS_PROVIDERS]
            : (req.providers ?? []);
      const enabledSet = new Set(enabled);
      return {
        ok: true,
        mode: req.mode,
        enabled,
        skipped: ALL_HARNESS_PROVIDERS.filter((p) => !enabledSet.has(p)),
        totalEnabled: enabled.length,
        totalHarnesses: ALL_HARNESS_PROVIDERS.length,
      } as unknown as T;
    }
    if (path === "/v1/import/file") {
      const req = body as { path: string; provider?: string; dryRun?: boolean };
      return {
        ok: true,
        dryRun: Boolean(req.dryRun),
        provider: req.provider ?? "claude",
        format: "jsonl",
        reason: "mock detected",
        sourcePath: req.path,
        sessionIds: ["a".repeat(64)],
        totalParsed: 3,
        importedEvents: req.dryRun ? 0 : 3,
        skippedDuplicates: 0,
        asOfSeq: req.dryRun ? 0 : 7,
      } as unknown as T;
    }
    if (path === "/index/reconcile") {
      return { sources: 2, events: 5, errors: [] } as unknown as T;
    }
    throw new Error(`unexpected mock route: ${method} ${path}`);
  }
}

test("18-harness catalog and alias resolver cover every harness", () => {
  assert.equal(ALL_HARNESS_PROVIDERS.length, 18);
  assert.equal(HARNESS_SPECS.length, 18);
  for (const provider of ALL_HARNESS_PROVIDERS) {
    assert.equal(resolveHarnessProvider(provider), provider);
  }
  assert.equal(resolveHarnessProvider("dsh"), "deepseek");
  assert.equal(resolveHarnessProvider("dimcode"), "dimagent");
  assert.equal(resolveHarnessProvider("agy"), "antigravity");
  assert.equal(resolveHarnessProvider("oh-my-pi"), "omp");
  assert.equal(resolveHarnessProvider("dsbot"), "ds-bot");
  assert.equal(resolveHarnessProvider("nonexistent-agent"), undefined);
});

test("detectLocalProviders performs zero-content-read fast scan across 18 harnesses", () => {
  const home = makeTempHome("detect");
  try {
    writeNested(join(home, ".claude/projects/demo/s.jsonl"), "not-json-never-read");
    writeNested(join(home, ".dimcode/v2/dimcode.sqlite"), "binary-never-read");
    writeNested(join(home, ".local/share/opencode/opencode.db"), "binary-never-read");
    writeNested(
      join(home, ".gemini/antigravity/brain/conv-1/.system_generated/logs/transcript.jsonl"),
      "never-read",
    );
    writeNested(join(home, ".omp/agent/sessions/s1.jsonl"), "never-read");

    const report = detectLocalProviders(home);
    assert.equal(report.totalHarnesses, 18);
    assert.equal(report.contentRead, false);
    assert.deepEqual(report.detected, ["claude", "dimagent", "opencode", "antigravity", "omp"]);
    assert.equal(report.totalCandidateUnits, 5);
    assert.ok(report.totalBytes > 0);
    assert.ok(report.elapsedMs < 200, `expected fast scan, got ${report.elapsedMs}ms`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("bare sesdb init respects opt-in default and never enables providers automatically", async () => {
  const home = makeTempHome("optin");
  try {
    writeNested(join(home, ".claude/projects/p1/s.jsonl"), "{}\n");
    writeNested(join(home, ".dimcode/v2/dimcode.sqlite"), "sqlite");
    const transport = new MockTransport(home);

    const res = await runInitCommand([], transport, { home });
    assert.equal(res.ok, true);
    assert.equal(res.optInRequired, true);
    assert.equal(res.mode, "inspect");
    assert.deepEqual(res.enabled, []);
    assert.deepEqual(res.detection.detected, ["claude", "dimagent"]);
    assert.ok(res.hint?.includes("sesdb init --detected"));
    assert.equal(
      transport.calls.some((c) => c.path === "/v1/providers/enable-batch"),
      false,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("sesdb init --detected, --all, --providers, and --reconcile invoke batch enablement", async () => {
  const home = makeTempHome("init-modes");
  try {
    writeNested(join(home, ".codex/sessions/r.jsonl.zst"), "zstd");
    writeNested(join(home, ".hermes/state.db"), "sqlite");
    const transport = new MockTransport(home);

    const det = await runInitCommand(["--detected", "--reconcile"], transport, { home });
    assert.equal(det.mode, "detected");
    assert.deepEqual(det.enabled, ["codex", "hermes"]);
    assert.ok(det.reconciled);

    const explicit = await runInitCommand(["--providers", "dimcode,opencode,dsbot"], transport, { home });
    assert.equal(explicit.mode, "explicit");
    assert.deepEqual(explicit.enabled, ["dimagent", "opencode", "ds-bot"]);

    const allDry = await runInitCommand(["--all", "--dry-run"], transport, { home });
    assert.equal(allDry.dryRun, true);
    assert.equal(allDry.enabled.length, 18);

    await assert.rejects(runInitCommand(["--detected", "--all"], transport, { home }), /mutually exclusive/);
    await assert.rejects(runInitCommand(["--providers", "unknown-tool"], transport, { home }), /unknown provider/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("provider detect, provider enable (--detected|--all|<name> --root), and import work via dispatchC1Cli", async () => {
  const home = makeTempHome("dispatch");
  try {
    const sampleFile = join(home, "detached-session.jsonl");
    writeFileSync(sampleFile, '{"type":"user","sessionId":"s1"}\n', "utf8");
    writeNested(join(home, ".zcode/db.sqlite"), "sqlite");
    const transport = new MockTransport(home);

    const detectRes = await runProviderDetectCommand(["--json"], transport, { home });
    assert.deepEqual(detectRes.detected, ["zcode"]);

    const enableDetected = await runProviderEnableCommand(["--detected"], transport, { home });
    assert.equal("enabled" in enableDetected && enableDetected.enabled[0], "zcode");

    const enableSingle = await runProviderEnableCommand(
      ["dimagent", "--root", join(home, "custom-dim")],
      transport,
      { home },
    );
    assert.equal("enabled" in enableSingle && enableSingle.enabled[0], "dimagent");

    const impDry = await runImportCommand([sampleFile, "--dry-run"], transport);
    assert.equal(impDry.dryRun, true);
    assert.equal(impDry.importedEvents, 0);

    const impReal = await runImportCommand([sampleFile, "--provider", "claude"], transport);
    assert.equal(impReal.dryRun, false);
    assert.equal(impReal.importedEvents, 3);

    const dispatched = await dispatchC1Cli("import", [sampleFile], transport, { home });
    assert.equal(dispatched.handled, true);

    const unhandled = await dispatchC1Cli("search", ["hello"], transport, { home });
    assert.equal(unhandled.handled, false);

    await assert.rejects(runImportCommand([join(home, "missing.jsonl")], transport), /does not exist/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
