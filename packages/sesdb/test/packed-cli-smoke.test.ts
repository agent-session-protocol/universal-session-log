import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SESDB_PKG_DIR = resolve(HERE, "..");
const CONVERT_PKG_DIR = resolve(SESDB_PKG_DIR, "../usl-convert");

const SAMPLE_ATIF = {
  schema_version: "ATIF-v1.8",
  session_id: "packed-smoke-atif-01",
  agent: { name: "claude", version: "1.0.0", model_name: "claude-sonnet-4-5" },
  steps: [
    { step_id: 1, timestamp: "2026-09-04T08:00:00.000Z", source: "user", message: "检查打包后的纯 Node CLI 链路" },
    { step_id: 2, timestamp: "2026-09-04T08:00:02.000Z", source: "agent", message: "所有 4 格式转换与离线 Viewer 均正常" },
  ],
};

test("DX-14 & DX-15: packed usl-convert + sesdb tarballs install cleanly outside monorepo and run under plain node", () => {
  // Verify package.json cleanly declares @agent-session-protocol/usl-convert dependency
  const sesdbPkg = JSON.parse(readFileSync(join(SESDB_PKG_DIR, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const convertPkg = JSON.parse(readFileSync(join(CONVERT_PKG_DIR, "package.json"), "utf8")) as {
    version: string;
  };
  assert.equal(
    sesdbPkg.dependencies?.["@agent-session-protocol/usl-convert"],
    convertPkg.version,
    "packages/sesdb/package.json must declare @agent-session-protocol/usl-convert matching repo version",
  );

  const scratch = mkdtempSync(join(tmpdir(), "sesdb-packed-cli-smoke-"));
  const packDir = join(scratch, "tarballs");
  const installDir = join(scratch, "install");
  const isolatedHome = join(scratch, "home");

  try {
    execFileSync("mkdir", ["-p", packDir, installDir, isolatedHome]);

    const convertPack = JSON.parse(
      execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", packDir, "--json"], {
        cwd: CONVERT_PKG_DIR,
        encoding: "utf8",
      }),
    ) as Array<{ filename: string }>;
    const sesdbPack = JSON.parse(
      execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", packDir, "--json"], {
        cwd: SESDB_PKG_DIR,
        encoding: "utf8",
      }),
    ) as Array<{ filename: string }>;

    const convertTgz = join(packDir, convertPack[0]!.filename);
    const sesdbTgz = join(packDir, sesdbPack[0]!.filename);

    // Install from packed tarballs in a completely isolated /tmp directory outside the monorepo
    execFileSync("npm", ["init", "--yes"], { cwd: installDir, stdio: "ignore" });
    execFileSync(
      "npm",
      ["install", "--no-audit", "--no-fund", "--prefer-offline", convertTgz, sesdbTgz],
      { cwd: installDir, stdio: "pipe" },
    );

    const cliScript = join(installDir, "node_modules", "@agent-session-protocol", "sesdb", "dist", "cli.js");
    assert.ok(existsSync(cliScript), "installed dist/cli.js must exist");
    assert.equal(
      existsSync(join(installDir, "node_modules", "@agent-session-protocol", "sesdb", "src")),
      false,
      "packed sesdb must not ship src/",
    );
    assert.equal(
      existsSync(join(installDir, "node_modules", "@agent-session-protocol", "usl-convert", "dist", "index.js")),
      true,
      "packed usl-convert dist/index.js must be installed as a declared dependency",
    );

    const installedConvert = join(installDir, "node_modules", "@agent-session-protocol", "usl-convert");
    assert.ok(existsSync(join(dirname(cliScript), "resume-cli.js")));
    for (const file of readdirSync(join(CONVERT_PKG_DIR, "src/harnesses")).filter(file => file.endsWith(".ts"))) {
      for (const suffix of [".js", ".d.ts"]) {
        const artifact = join("dist/harnesses", file.slice(0, -3) + suffix);
        assert.deepEqual(readFileSync(join(installedConvert, artifact)), readFileSync(join(CONVERT_PKG_DIR, artifact)), artifact);
      }
    }

    const env = {
      ...process.env,
      HOME: isolatedHome,
      SESDB_HOME: join(isolatedHome, ".sesdb"),
      SESDB_DAEMON: "/nonexistent/sesdbd",
    };

    const runNodeCli = (args: string[]) =>
      execFileSync(process.execPath, [cliScript, ...args], {
        cwd: installDir,
        env,
        encoding: "utf8",
      });

    // 1. sesdb --help (exit 0, no daemon started)
    const helpOut = runNodeCli(["--help"]);
    assert.ok(helpOut.includes("sesdb"));
    assert.ok(helpOut.includes("recall"));

    // 2. sesdb search --help (exit 0, no daemon started)
    const searchHelp = runNodeCli(["search", "--help"]);
    assert.ok(searchHelp.includes("Usage:"));
    assert.ok(searchHelp.includes("--exact"));

    // 3. sesdb init --dry-run (exit 0, compact JSON, read-only)
    const initDryRaw = runNodeCli(["init", "--dry-run"]);
    const initDry = JSON.parse(initDryRaw) as { ok: boolean; dryRun: boolean; detection: { contentRead: boolean; totalHarnesses: number } };
    assert.equal(initDry.ok, true);
    assert.equal(initDry.dryRun, true);
    assert.equal(initDry.detection.contentRead, false);
    assert.equal(initDry.detection.totalHarnesses, 18);

    // 4. sesdb trace convert <atif> --to usf --out <file> (compact metadata only!)
    const atifFile = join(installDir, "input.atif.json");
    const usfOut = join(installDir, "converted.usf.json");
    writeFileSync(atifFile, JSON.stringify(SAMPLE_ATIF, null, 2), "utf8");

    const convertRes = JSON.parse(runNodeCli(["trace", "convert", atifFile, "--to", "usf", "--out", usfOut])) as Record<string, unknown>;
    assert.equal(convertRes.ok, true);
    assert.equal(convertRes.outPath, usfOut);
    assert.equal(typeof convertRes.bytes, "number");
    assert.equal("text" in convertRes, false, "--out must return compact metadata without full trace text");
    assert.equal("output" in convertRes, false);

    // 5. sesdb trace verify <usfOut>
    const verifyRes = JSON.parse(runNodeCli(["trace", "verify", usfOut])) as { ok: boolean; format: string };
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.format, "usf");

    // 6. sesdb trace view <usfOut> --out <viewer.html>
    const viewerHtml = join(installDir, "viewer.html");
    const viewRes = JSON.parse(runNodeCli(["trace", "view", usfOut, "--out", viewerHtml, "--title", "Packed Smoke"])) as {
      ok: boolean;
      sessionCount: number;
      externalCdnUrls: string[];
    };
    assert.equal(viewRes.ok, true);
    assert.equal(viewRes.sessionCount, 1);
    assert.deepEqual(viewRes.externalCdnUrls, []);
    const html = readFileSync(viewerHtml, "utf8");
    assert.ok(html.includes("<title>Packed Smoke</title>"));

    // Plain Node, no tsx, source checkout or daemon available to the CLI.
    const targets = JSON.parse(runNodeCli(["resume", "--targets"]));
    assert.equal(targets.transport, "offline");
    assert.equal(targets.totalTargets, 18);
    assert.equal(new Set(targets.targets.map((t: { provider: string }) => t.provider)).size, 18);
    const out = join(installDir, "claude.jsonl");
    const args = ["resume", "--from-file", usfOut, "--to", "claude"];
    const resumed = JSON.parse(runNodeCli([...args, "--out", out]));
    assert.equal(resumed.transport, "offline");
    assert.equal(resumed.primaryPath, out);
    assert.equal(resumed.resumeCommand, `claude --resume ${resumed.nativeSessionId}`);
    assert.match(readFileSync(out, "utf8"), /检查打包后的纯 Node CLI 链路/);
    const preview = join(installDir, "preview.jsonl");
    const pretty = runNodeCli([...args, "-o", preview, "--dry-run", "--output", "pretty", "--color", "always"]);
    assert.match(pretty, /claude --resume/);
    if (!("NO_COLOR" in env)) assert.match(pretty, /\x1b\[/);
    assert.equal(existsSync(preview), false);
    const variant = JSON.parse(runNodeCli(["resume", "--from-file", out, "--from-provider", "claude",
      "--source-session", resumed.nativeSessionId, "--to", "codex", "--variant", "zstd",
      "--include-inactive", "--install", "--dry-run", "--print-cmd"]));
    assert.match(variant.printedCommand, /^codex resume /);
    assert.match(variant.primaryPath, /\.zst$/);
    assert.equal(existsSync(variant.primaryPath), false);
    assert.equal(existsSync(join(env.SESDB_HOME, "run/daemon.json")), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
