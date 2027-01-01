import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { MemoryEngine } from "../src/engine.js";
import { createSesdb } from "../src/index.js";
import { exportStaticViewer, findExternalCdnUrls, renderStaticViewerHtml } from "../src/static-viewer.js";
import { runTraceCli } from "../src/trace-cli.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_HTML = resolve(HERE, "../console/index.html");

function scriptById(html: string, id: string): string {
  const match = new RegExp(`<script id="${id}">([\\s\\S]*?)<\\/script>`).exec(html);
  assert.ok(match, `missing <script id="${id}">`);
  return match[1]!;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
interface ViewerVm {
  readonly I: any;
  readonly K: any;
}

/** Run engine + kit + UI scripts in a fresh browser-like VM realm (UI must no-op without a DOM). */
function loadViewerVm(html: string, withTextEncoder: boolean): ViewerVm {
  const sandbox: Record<string, unknown> = withTextEncoder ? { TextEncoder } : {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scriptById(html, "usl-interop-engine"), sandbox);
  vm.runInContext(scriptById(html, "sesdb-viewer-kit"), sandbox);
  vm.runInContext(scriptById(html, "sesdb-viewer-ui"), sandbox);
  return { I: sandbox.USLInterop, K: sandbox.SesdbViewerKit };
}

async function loadUslConvert() {
  const src = resolve(HERE, "../../usl-convert/src");
  const interop = (await import(pathToFileURL(resolve(src, "interop.ts")).href)) as any;
  const jcs = (await import(pathToFileURL(resolve(src, "jcs.ts")).href)) as any;
  const usf = (await import(pathToFileURL(resolve(src, "usf.ts")).href)) as any;
  const generator = (await import(pathToFileURL(resolve(HERE, "../../usl-convert/scripts/build-browser-engine.mjs")).href)) as {
    buildBrowserEngine(): string;
    extractEmbeddedEngine(html: string): string | undefined;
  };
  return { interop, jcs, usf, generator };
}

const asJson = (value: unknown): string => JSON.stringify(value);

const SAMPLE_ATIF = {
  schema_version: "ATIF-v1.8",
  session_id: "c2-demo-atif-01",
  agent: { name: "claude", version: "1.0.0", model_name: "claude-sonnet-4-5" },
  notes: "中文测试：修复鉴权并验证离线回放",
  steps: [
    { step_id: 1, timestamp: "2026-09-04T08:00:00.000Z", source: "system", message: "Follow strict security rules." },
    { step_id: 2, timestamp: "2026-09-04T08:00:01.000Z", source: "user", message: "检查中文鉴权逻辑并运行测试 </script><alert>" },
    {
      step_id: 3,
      timestamp: "2026-09-04T08:00:02.000Z",
      source: "agent",
      model_name: "claude-sonnet-4-5",
      reasoning_content: "先运行 bash 测试，再委派子代理检查。",
      message: "正在执行测试并调用子代理。",
      tool_calls: [
        { tool_call_id: "call_bash_1", function_name: "bash", arguments: { command: "npm test" } },
        { tool_call_id: "call_edit_2", function_name: "edit_file", arguments: { path: "src/auth.ts", old_string: "return false;", new_string: "return verify(tok);" } },
      ],
      metrics: { prompt_tokens: 1200, cached_tokens: 900, completion_tokens: 300, reasoning_tokens: 110 },
    },
    {
      step_id: 4,
      timestamp: "2026-09-04T08:00:04.000Z",
      source: "agent",
      message: "",
      observation: {
        results: [
          { source_call_id: "call_bash_1", content: "12 passing", subagent_trajectory_ref: [{ session_id: "sub-c2-1" }] },
          { source_call_id: "call_edit_2", content: "patch applied", is_error: false },
        ],
      },
    },
  ],
  subagent_trajectories: [
    {
      schema_version: "ATIF-v1.8",
      session_id: "sub-c2-1",
      agent: { name: "security-reviewer", model_name: "claude-haiku-4" },
      steps: [
        { step_id: 1, timestamp: "2026-09-04T08:00:02.500Z", source: "user", message: "Review JWT verification" },
        { step_id: 2, timestamp: "2026-09-04T08:00:03.500Z", source: "agent", message: "No vulnerabilities found." },
      ],
    },
  ],
};

test("sesdb trace import -> search (CJK) -> export (asp/usf/usf-jsonl/atif/sts) -> verify roundtrip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sesdb-c2-trace-"));
  try {
    const atifPath = join(dir, "sample.atif.json");
    writeFileSync(atifPath, JSON.stringify(SAMPLE_ATIF, null, 2));

    const engine = new MemoryEngine();
    const db = createSesdb(engine);

    // 1. Verify input ATIF
    const verifyIn = (await runTraceCli(["verify", atifPath])) as { ok: boolean; format: string };
    assert.equal(verifyIn.ok, true);
    assert.equal(verifyIn.format, "atif");

    // 2. Import ATIF into SESDB engine
    const imported = (await runTraceCli(["import", atifPath], { engine, db })) as {
      ok: boolean;
      format: string;
      sessionId: string;
      appendedEvents: number;
    };
    assert.equal(imported.ok, true);
    assert.equal(imported.format, "atif");
    assert.match(imported.sessionId, /^[0-9a-f]{64}$/);
    assert.ok(imported.appendedEvents >= 6);

    // 3. Immediately searchable in SESDB (including CJK text!)
    const hits = await db.search("中文鉴权逻辑");
    assert.ok(hits.length >= 1, "imported trace text should be immediately searchable with evidence");
    assert.equal(hits[0]!.sessionId, imported.sessionId);

    // 4. Export from SESDB to all 5 targets (asp, usf local, usf published, usf-jsonl, atif, sts)
    const usfLocalOut = join(dir, "exported.local.usf.json");
    const usfPubOut = join(dir, "exported.pub.usf.json");
    const usfJsonlOut = join(dir, "exported.usf.jsonl");
    const stsOut = join(dir, "exported.sts.jsonl");
    const aspOut = join(dir, "exported.asp-bundle.json");

    const expLocal = (await runTraceCli(["export", imported.sessionId, "--format", "usf", "--profile", "local", "--out", usfLocalOut], { engine, db })) as { ok: boolean };
    assert.equal(expLocal.ok, true);
    assert.equal(((await runTraceCli(["verify", usfLocalOut])) as { ok: boolean }).ok, true);

    const expPub = (await runTraceCli(["export", imported.sessionId, "--format", "usf", "--profile", "published", "--out", usfPubOut], { engine, db })) as { ok: boolean };
    assert.equal(expPub.ok, true);
    const pubJson = JSON.parse(readFileSync(usfPubOut, "utf8"));
    assert.equal(pubJson.origin, undefined);
    assert.equal(pubJson.x_asp_opaque, undefined);
    assert.match(pubJson.session.turns[0].id, /^pt1_[0-9a-f]{64}$/);
    assert.equal(((await runTraceCli(["verify", usfPubOut])) as { ok: boolean }).ok, true);

    await runTraceCli(["export", imported.sessionId, "--format", "usf-jsonl", "--out", usfJsonlOut], { engine, db });
    assert.equal(((await runTraceCli(["verify", usfJsonlOut])) as { ok: boolean }).ok, true);

    await runTraceCli(["export", imported.sessionId, "--format", "sts", "--out", stsOut], { engine, db });
    assert.equal(((await runTraceCli(["verify", stsOut])) as { ok: boolean }).ok, true);

    await runTraceCli(["export", imported.sessionId, "--format", "asp", "--out", aspOut], { engine, db });
    assert.equal(((await runTraceCli(["verify", aspOut])) as { ok: boolean }).ok, true);

    // 5. Offline convert CLI: usf-jsonl -> atif
    const convertedAtif = join(dir, "converted.atif.json");
    const convRes = (await runTraceCli(["convert", usfJsonlOut, "--to", "atif", "--out", convertedAtif])) as { ok: boolean; from: string; to: string };
    assert.equal(convRes.ok, true);
    assert.equal(convRes.from, "usf-jsonl");
    assert.equal(convRes.to, "atif");
    assert.equal(((await runTraceCli(["verify", convertedAtif])) as { ok: boolean }).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exportStaticViewer produces zero-CDN standalone HTML & directory and embedded browser interop parses all 4 formats offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sesdb-c2-viewer-"));
  try {
    const atifPath = join(dir, "sample.atif.json");
    const usfPath = join(dir, "sample.usf.json");
    const usfJsonlPath = join(dir, "sample.usf.jsonl");
    const stsPath = join(dir, "sample.sts.jsonl");
    const aspPath = join(dir, "sample.asp-bundle.json");
    writeFileSync(atifPath, JSON.stringify(SAMPLE_ATIF, null, 2));

    await runTraceCli(["convert", atifPath, "--to", "usf", "--out", usfPath]);
    await runTraceCli(["convert", atifPath, "--to", "usf-jsonl", "--out", usfJsonlPath]);
    await runTraceCli(["convert", atifPath, "--to", "sts", "--out", stsPath]);
    await runTraceCli(["convert", atifPath, "--to", "asp", "--out", aspPath]);

    // 1. Export single-file static viewer via `sesdb trace view --export-static`
    const singleHtmlPath = join(dir, "offline-viewer.html");
    const viewRes = (await runTraceCli([
      "view",
      usfPath,
      atifPath,
      stsPath,
      "--export-static",
      singleHtmlPath,
      "--title",
      "Wave 1 C2 Static Viewer",
    ])) as { ok: boolean; sessionCount: number; externalCdnUrls: string[] };
    assert.equal(viewRes.ok, true);
    assert.equal(viewRes.sessionCount, 3);
    assert.deepEqual(viewRes.externalCdnUrls, []);

    const html = readFileSync(singleHtmlPath, "utf8");
    assert.equal(findExternalCdnUrls(html).length, 0, "static viewer must contain zero external CDN URLs");
    assert.ok(html.includes("<title>Wave 1 C2 Static Viewer</title>"));
    // Verify XSS escaping for `</script>` inside embedded trace text!
    assert.ok(html.includes("\\u003c/script\\u003e"), "embedded script tags must be escaped safely");
    // Verify key Next-Gen Viewer sections exist
    assert.ok(html.includes("heatmap-grid"));
    assert.ok(html.includes("token-bars"));
    assert.ok(html.includes("branch-tree-container"));
    assert.ok(html.includes("subagent-tree-container"));
    assert.ok(html.includes("memory-approved-list"));

    // 2. Export directory mode with durable memory provenance
    const outDir = join(dir, "viewer-bundle");
    const dirRes = exportStaticViewer({
      sessions: [readFileSync(usfPath, "utf8")],
      title: "Directory Export",
      outPath: outDir,
      mode: "directory",
      memories: [{ id: "mem-1", content: "始终校验 JWT 签名", scope: { project: "auth" }, revision: 1, evidenceSeqs: [0, 2], sessionId: "c2-demo-atif-01" }],
    });
    assert.equal(dirRes.ok, true);
    assert.equal(dirRes.memoryCount, 1);
    assert.ok(existsSync(join(outDir, "index.html")));
    assert.ok(existsSync(join(outDir, "manifest.json")));

    // 3. Execute the embedded browser-isomorphic `USLInterop` script in an isolated browser-like VM (no Node globals!)
    const rendered = renderStaticViewerHtml({ sessions: [SAMPLE_ATIF], title: "VM Check" });
    const scripts = [...rendered.matchAll(/<script(?: id="[^"]+")?>([\s\S]*?)<\/script>/g)].map(m => m[1]!);
    assert.ok(scripts.length >= 4, "expected static payload + engine + kit + UI scripts");
    const interopScript = scriptById(rendered, "usl-interop-engine");

    const sandbox: Record<string, unknown> = {
      window: {},
      globalThis: {},
      TextEncoder,
      Uint8Array,
      Uint32Array,
      DataView,
      Map,
      Set,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Math,
      Date,
      Error,
      TypeError,
      RegExp,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(interopScript, sandbox);

    const USLInterop = sandbox.USLInterop as {
      parseAnyTrace(text: string, name?: string): { format: string; verified: boolean; usf: { session: { id: string; turns: unknown[] } } };
      publishUsf(env: unknown): { envelope: { origin?: unknown; session: { turns: Array<{ id: string }> } }; report: { droppedFields: string[] } };
      usfToAtif(env: unknown): { trajectory: { schema_version: string; steps: unknown[] } };
      usfToSts(env: unknown): { text: string };
      serializeUsfJsonl(env: unknown): string;
    };
    assert.ok(USLInterop, "embedded browser USLInterop engine must initialize without Node globals");

    // Verify offline parsing of ALL 5 file forms inside the browser VM!
    for (const [expectedFmt, path] of [
      ["usf", usfPath],
      ["usf-jsonl", usfJsonlPath],
      ["atif", atifPath],
      ["sts", stsPath],
      ["asp", aspPath],
    ] as const) {
      const parsed = USLInterop.parseAnyTrace(readFileSync(path, "utf8"), path);
      assert.equal(parsed.format, expectedFmt);
      assert.equal(parsed.verified, true, `${expectedFmt} should verify inside offline browser engine`);
      assert.ok(parsed.usf.session.turns.length >= 1);
    }

    // Verify in-browser offline conversion to published USF, USF JSONL, ATIF 1.8, and HF STS!
    const loadedUsf = USLInterop.parseAnyTrace(readFileSync(usfPath, "utf8")).usf;
    const pub = USLInterop.publishUsf(loadedUsf);
    assert.equal(pub.envelope.origin, undefined);
    assert.match(pub.envelope.session.turns[0]!.id, /^pt1_[0-9a-f]{64}$/);

    const jsonlOut = USLInterop.serializeUsfJsonl(loadedUsf);
    assert.equal(USLInterop.parseAnyTrace(jsonlOut).verified, true);

    const atifOut = USLInterop.usfToAtif(loadedUsf);
    assert.equal(atifOut.trajectory.schema_version, "ATIF-v1.8");
    assert.ok(atifOut.trajectory.steps.length >= 3);

    const stsOut = USLInterop.usfToSts(loadedUsf);
    assert.equal(USLInterop.parseAnyTrace(stsOut.text).format, "sts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S2 adversarial regression tests (viewer engine parity, XSS, search, CLI)
// ---------------------------------------------------------------------------

async function writeSampleFormats(dir: string): Promise<Record<"usf" | "usf-jsonl" | "atif" | "sts" | "asp", string>> {
  const atifPath = join(dir, "sample.atif.json");
  writeFileSync(atifPath, JSON.stringify(SAMPLE_ATIF, null, 2));
  const paths = {
    atif: atifPath,
    usf: join(dir, "sample.usf.json"),
    "usf-jsonl": join(dir, "sample.usf.jsonl"),
    sts: join(dir, "sample.sts.jsonl"),
    asp: join(dir, "sample.asp-bundle.json"),
  };
  for (const to of ["usf", "usf-jsonl", "sts", "asp"] as const) {
    await runTraceCli(["convert", atifPath, "--to", to, "--out", paths[to]]);
  }
  return paths;
}

test("console embeds the USLInterop engine generated from usl-convert TS sources (no hand-written drift)", async () => {
  const { generator } = await loadUslConvert();
  const html = readFileSync(CONSOLE_HTML, "utf8");
  const embedded = generator.extractEmbeddedEngine(html);
  assert.ok(embedded, "console must contain the generated engine block");
  assert.equal(embedded, generator.buildBrowserEngine().trim(), "embedded engine is stale: run `node scripts/build-browser-engine.mjs --write` in packages/usl-convert");
  assert.ok(!/require\("node:/.test(embedded!), "browser engine must not reference node:* modules");
});

test("embedded engine is byte-identical to Node for JCS hashing and all 5 trace forms, with and without TextEncoder", async () => {
  const { interop, jcs, usf } = await loadUslConvert();
  const dir = mkdtempSync(join(tmpdir(), "sesdb-c2-parity-"));
  try {
    const paths = await writeSampleFormats(dir);
    const html = readFileSync(CONSOLE_HTML, "utf8");
    const tricky = { "\ufb33": [-0, 1e21, 5e-324], "\ud83d\ude00": "emoji", "\ud840\udc00": "ext-b", cut: "truncated\ud83d", a: { "\u20ac": null } };
    for (const withTextEncoder of [true, false]) {
      const { I, K } = loadViewerVm(html, withTextEncoder);
      assert.ok(I && K, "USLInterop and SesdbViewerKit must initialize in a DOM-less realm");
      assert.equal(I.jcsSha256(tricky), jcs.jcsSha256(tricky), `jcsSha256 drift (TextEncoder=${withTextEncoder})`);
      assert.equal(I.jcsCanonicalize(tricky, { loneSurrogates: "escape" }), jcs.jcsCanonicalize(tricky, { loneSurrogates: "escape" }));
      assert.throws(() => I.jcsCanonicalize("lone\udc00"));
      for (const [format, path] of Object.entries(paths)) {
        const text = readFileSync(path, "utf8");
        const parsed = I.parseAnyTrace(text, path);
        assert.equal(parsed.format, format);
        assert.equal(parsed.verified, true, `${format}: ${parsed.verifyNote}`);
        assert.equal(asJson(parsed.usf), asJson(interop.parseToUsf(text).envelope), `${format} pivot drift (TextEncoder=${withTextEncoder})`);
        assert.equal(asJson(I.publishUsf(parsed.usf).envelope), asJson(usf.publishUsfEnvelope(parsed.usf).envelope), `${format} published drift`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("static viewer payload & title injection is XSS-safe (</script>, <!--, U+2028/9, $-replacement patterns)", () => {
  const hostile = [
    "</script><script>window.__pwned=1</script>",
    "<!--<script>window.__pwned=2</script>-->",
    "line\u2028sep\u2029para",
    "$' $& $` $$ $1 tail",
    "<img src=x onerror=alert(1)> \" onmouseover=\"alert(2)",
  ].join(" | ");
  const atif = { ...SAMPLE_ATIF, notes: hostile, steps: [...SAMPLE_ATIF.steps, { step_id: 5, source: "user", message: hostile }] };
  const title = "$'</title><script>window.__pwned=3</script>$&";
  const template = readFileSync(CONSOLE_HTML, "utf8");
  const rendered = renderStaticViewerHtml({ sessions: [atif, hostile], title, memories: [{ content: hostile, evidenceSeqs: [1] }] });

  const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
  assert.equal(count(rendered, /<script\b/gi), count(template, /<script\b/gi) + 1, "exactly one new <script> (the payload)");
  assert.equal(count(rendered, /<\/script/gi), count(template, /<\/script/gi) + 1, "no injected </script>");
  assert.equal(count(rendered, /<!--/g), count(template, /<!--/g) - 1, "slot comment consumed, no new comments");
  assert.ok(!rendered.includes("\u2028") && !rendered.includes("\u2029"), "raw line separators must be escaped");
  assert.equal(count(rendered, /@usl-interop-engine:end/g), 1, "$-patterns must not splice template fragments");
  assert.ok(rendered.includes("<title>$'&lt;/title&gt;&lt;script&gt;window.__pwned=3&lt;/script&gt;$&amp;</title>"));

  const payloadScript = /<script>(window\.__SESDB_STATIC_PAYLOAD__=[\s\S]*?);<\/script>/.exec(rendered);
  assert.ok(payloadScript);
  const sandbox: Record<string, unknown> = {};
  sandbox.window = sandbox;
  vm.runInNewContext(payloadScript[1]!, sandbox);
  const payload = sandbox.__SESDB_STATIC_PAYLOAD__ as { title: string; sessions: unknown[]; memories: Array<{ content: string }> };
  assert.equal(payload.title, title);
  assert.equal(asJson(payload.sessions), asJson([atif, hostile]), "payload must round-trip exactly");
  assert.equal(payload.memories[0]!.content, hostile);
  assert.equal(sandbox.__pwned, undefined);
});

test("entity-safe highlighting on <auth>&\"锁\" (queries lt, &, 锁, <auth>, NFKC full-width) never corrupts entities", () => {
  const { K } = loadViewerVm(readFileSync(CONSOLE_HTML, "utf8"), false);
  const raw = '<auth>&"锁"';
  const hl = (q: string) => K.highlightHtml(raw, K.queryTerms(q)) as string;
  assert.equal(hl(""), "&lt;auth&gt;&amp;&quot;锁&quot;");
  assert.equal(hl("lt"), "&lt;auth&gt;&amp;&quot;锁&quot;", "`lt` must not match inside &lt;");
  assert.equal(hl("amp"), "&lt;auth&gt;&amp;&quot;锁&quot;", "`amp` must not match inside &amp;");
  assert.equal(hl("&"), "&lt;auth&gt;<mark>&amp;</mark>&quot;锁&quot;");
  assert.equal(hl("锁"), "&lt;auth&gt;&amp;&quot;<mark>锁</mark>&quot;");
  assert.equal(hl("<auth>"), "<mark>&lt;auth&gt;</mark>&amp;&quot;锁&quot;");
  assert.equal(hl("ＡＵＴＨ"), "&lt;<mark>auth</mark>&gt;&amp;&quot;锁&quot;", "NFKC + case folding");
  assert.equal(hl("auth 锁"), "&lt;<mark>auth</mark>&gt;&amp;&quot;<mark>锁</mark>&quot;");
  const xss = K.highlightHtml("<img src=x onerror=alert(1)>`", K.queryTerms("img onerror")) as string;
  assert.ok(!/<img/i.test(xss) && !xss.includes("`"), "highlighting must never re-emit raw markup");
  assert.deepEqual(Array.from(K.queryTerms("  鉴权   AUTH auth ")), ["鉴权", "auth"], "deterministic de-duplicated AND terms");
});

test("global search recalls tool_result-only CJK text; memory hits keep approved and candidates separate (revoked excluded)", () => {
  const { K, I } = loadViewerVm(readFileSync(CONSOLE_HTML, "utf8"), true);
  const entry = {
    format: "usf",
    fileName: "x.usf.json",
    usf: {
      session: {
        usf: 1,
        id: "search-recall",
        harness: { name: "claude" },
        turns: [
          {
            id: "lt1_x",
            parent: null,
            timestamp: "not a date",
            items: [
              { type: "user", content: "hello" },
              { type: "tool_result", tool_call_id: "c0", content: "检测到内存泄漏" },
              { type: "assistant", parts: [{ type: "tool_call", id: "c1", name: "db", arguments: {}, result: { content: { msg: "数据库锁超时" } } }] },
              { type: "run", run: { id: "r1", kind: "subagent", turns: [{ id: "lt1_y", timestamp: 1e20, items: [{ type: "tool_result", tool_call_id: "c2", content: "鉴权失败" }] }] } },
            ],
          },
        ],
      },
    },
  };
  const folded = K.fold(K.sessionSearchCorpus(entry));
  for (const q of ["内存泄漏", "锁", "鉴权", "数据库锁 内存泄漏"]) assert.equal(K.matchesTerms(folded, K.queryTerms(q)), true, `missed ${q}`);
  assert.equal(K.matchesTerms(folded, K.queryTerms("内存泄漏 不存在")), false);

  const stats = K.sessionStats(entry, I.normalizeUsage);
  assert.equal(stats.turns, 2);
  assert.equal(stats.subagents, 1);
  assert.deepEqual(Array.from(stats.dates), [], "invalid timestamps must not produce heatmap dates");

  const hits = K.memoryHits(
    [{ content: "内存泄漏 修复策略" }, { content: "内存泄漏 已撤销", status: "revoked" }, { content: "无关" }],
    [{ content: "内存泄漏 候选" }],
    K.queryTerms("内存泄漏"),
  );
  assert.equal(hits.approved.length, 1);
  assert.equal(hits.approved[0].content, "内存泄漏 修复策略");
  assert.equal(hits.candidates.length, 1);
});

test("trace CLI validates --format/--profile/--to and positionals, and --out returns compact metadata", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sesdb-c2-cli-"));
  try {
    const atifPath = join(dir, "sample.atif.json");
    writeFileSync(atifPath, JSON.stringify(SAMPLE_ATIF));
    await assert.rejects(runTraceCli(["convert", atifPath, "--to", "xml"]), /invalid --to "xml"/);
    await assert.rejects(runTraceCli(["convert", atifPath, "--to", "usf", "--profile", "public"]), /invalid --profile "public"/);
    await assert.rejects(runTraceCli(["export", "abc", "--format", "parquet"]), /invalid --format "parquet"/);
    await assert.rejects(runTraceCli(["verify", atifPath, "extra.json"]), /unexpected extra argument/);
    await assert.rejects(runTraceCli(["verify", atifPath, "--from", "yaml"]), /invalid --from "yaml"/);

    const out = join(dir, "out.usf.json");
    const res = (await runTraceCli(["convert", atifPath, "--to", "usf", "--profile", "published", "--out", out])) as Record<string, unknown>;
    assert.equal(res.ok, true);
    assert.equal(res.outPath, out);
    assert.equal(res.format, "usf");
    assert.equal(typeof res.bytes, "number");
    assert.equal(res.bytes, Buffer.byteLength(readFileSync(out, "utf8"), "utf8"));
    assert.equal("text" in res, false, "--out must not echo the full trace text");
    assert.equal("output" in res, false);
    assert.ok(res.report && typeof res.report === "object");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
