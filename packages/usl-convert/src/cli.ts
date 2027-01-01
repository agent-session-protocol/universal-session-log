#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { serializeBundle, validateBundle, verifyBundleSources, type SessionBundle } from "./bundle.js";
import { writeDimagentSession, type DimagentExportResult } from "./dimagent.js";
import { DatabaseSync } from "node:sqlite";
import { ADAPTER_REGISTRY, INTEROP_FORMAT_REGISTRY, adapterFor, isInteropFormat, type InteropFormat } from "./registry.js";
import { runConformance } from "./conformance.js";
import { convertTrace, detectTraceFormat, verifyTraceIntegrity } from "./interop.js";
import type { UsfProfile } from "./usf.js";

const usage = `usl-convert — cross-harness agent session handoff & 4-format trace interop
  Formats: asp | usf | usf-jsonl | atif | sts | claude | codex | pi | dimagent | kimi | deepseek

Usage:
  usl-convert import pi <session.jsonl> [--out bundle.json]
  usl-convert import dimagent <dimcode.sqlite> --session <sessionId> [--out bundle.json]
  usl-convert import claude <session.jsonl> [--out bundle.json]
  usl-convert import codex <rollout.jsonl> [--out bundle.json]
  usl-convert export pi <bundle.json> [--out session.jsonl] [--install-pi]
  usl-convert export dimagent <bundle.json> [--out rows.json] [--db <sqlite>] [--write]
  usl-convert export codex <bundle.json> [--out rollout.jsonl]
  usl-convert convert <from> <to> <input> <output> [--profile local|published] [--session <id>]
  usl-convert convert --from <auto|asp|usf|usf-jsonl|atif|sts|claude|codex|pi|dimagent|kimi|deepseek> --to <asp|usf|usf-jsonl|atif|sts|pi|codex|dimagent> <input> [--out <output>] [--profile local|published] [--session <id>]
  usl-convert inspect <bundle.json>
  usl-convert verify <file> [--source-root <dir>]
  usl-convert conformance <format> <source> [--session <id>] [--snapshot <path>]
  usl-convert dimagent-list <dimcode.sqlite>
  usl-convert list-formats`;

function fail(message: string): never {
  console.error(message);
  console.error(usage);
  process.exit(1);
}

function argValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) fail(`missing value for ${flag}`);
  return value;
}

function readBundle(path: string): SessionBundle {
  if (!existsSync(path)) fail(`bundle not found: ${path}`);
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  validateBundle(parsed);
  return parsed;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function writeBundle(path: string, bundle: SessionBundle): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, serializeBundle(bundle));
}

function detectInputFormat(path: string): string {
  if (!existsSync(path)) fail(`input not found: ${path}`);
  if (statSync(path).isDirectory()) return "kimi";
  if (path.endsWith(".sqlite") || path.endsWith(".db")) return "dimagent";
  if (path.endsWith(".zstd")) return "deepseek";
  const text = readFileSync(path, "utf8");
  try {
    return detectTraceFormat(text);
  } catch {
    // Check native JSONL harness formats
    const firstLine = text.split(/\r?\n/).find(l => l.trim().length > 0);
    if (firstLine) {
      try {
        const obj = JSON.parse(firstLine) as Record<string, unknown>;
        if (obj.type === "session" && obj.version === 3) return "pi";
        if (obj.type === "session_meta" && obj.payload && typeof obj.payload === "object") return "codex";
        if (typeof obj.sessionId === "string" && (obj.type === "user" || obj.type === "assistant" || obj.type === "queue-operation")) return "claude";
      } catch {
        // fall through
      }
    }
    fail(`unable to auto-detect input format for ${path}`);
  }
}

function defaultOutputPath(input: string, to: string): string {
  const ext: Record<string, string> = {
    asp: ".asp-bundle.json",
    usf: ".usf.json",
    "usf-jsonl": ".usf.jsonl",
    atif: ".atif.json",
    sts: ".sts.jsonl",
    pi: ".pi.jsonl",
    codex: ".codex.jsonl",
    dimagent: ".dimagent.json",
  };
  return `${input}${ext[to] ?? `.${to}.json`}`;
}

function runConvertCommand(allArgs: string[]): void {
  let from: string | undefined;
  let to: string | undefined;
  let outFlag: string | undefined;
  let profile: UsfProfile = "local";
  let sessionId: string | undefined;
  let singleJson = false;
  const positionals: string[] = [];

  for (let i = 0; i < allArgs.length; i++) {
    const arg = allArgs[i]!;
    if (arg === "--from") { from = argValue(allArgs, i, "--from"); i++; continue; }
    if (arg === "--to") { to = argValue(allArgs, i, "--to"); i++; continue; }
    if (arg === "--out" || arg === "-o") { outFlag = argValue(allArgs, i, arg); i++; continue; }
    if (arg === "--profile") {
      const p = argValue(allArgs, i, "--profile");
      if (p !== "local" && p !== "published") fail(`invalid --profile: ${p} (expected local or published)`);
      profile = p;
      i++;
      continue;
    }
    if (arg === "--session") { sessionId = argValue(allArgs, i, "--session"); i++; continue; }
    if (arg === "--single-json") { singleJson = true; continue; }
    positionals.push(arg);
  }

  let input: string | undefined;
  let output: string | undefined;
  if (from || to) {
    input = positionals[0];
    output = outFlag ?? positionals[1];
  } else {
    [from, to, input, output] = positionals;
    if (outFlag) output = outFlag;
  }

  if (!from) from = "auto";
  if (!to || !input) fail("convert requires --to <format> <input> (or <from> <to> <input> <output>)");
  if (!output) output = defaultOutputPath(input, to);

  const resolvedFrom = from === "auto" ? detectInputFormat(input) : from;

  // Fast direct path when both source and target are standard 4-format interop formats
  if (isInteropFormat(resolvedFrom) && isInteropFormat(to)) {
    const rawText = readFileSync(input, "utf8");
    const result = convertTrace(rawText, { from: resolvedFrom, to, profile, singleJson });
    writeText(output, result.text);
    console.log(JSON.stringify({ ok: true, from: resolvedFrom, to, profile, output, report: result.report }, null, 2));
    return;
  }

  // Load source into a canonical ASP SessionBundle
  let bundle: SessionBundle;
  let importReport: unknown;
  if (isInteropFormat(resolvedFrom)) {
    const rawText = readFileSync(input, "utf8");
    const converted = convertTrace(rawText, { from: resolvedFrom, to: "asp", profile: "local" });
    bundle = converted.output as SessionBundle;
    validateBundle(bundle);
    importReport = converted.report;
  } else {
    bundle = adapterFor(resolvedFrom).importFile(input, { ...(sessionId ? { sessionId } : {}) });
  }

  // Emit target format
  if (isInteropFormat(to)) {
    const result = convertTrace(bundle, { from: "asp", to: to as InteropFormat, profile, singleJson });
    writeText(output, result.text);
    console.log(JSON.stringify({ ok: true, from: resolvedFrom, to, profile, output, report: result.report, fidelity: bundle.fidelity, loss: bundle.loss }, null, 2));
    return;
  }

  let artifact;
  try { artifact = adapterFor(to).exportBundle(bundle); } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
  if (artifact.kind === "text") writeText(output, String(artifact.value));
  else writeJson(output, artifact.value);
  console.log(JSON.stringify({ ok: true, from: resolvedFrom, to, output, fidelity: bundle.fidelity, loss: [...bundle.loss, ...artifact.loss], ...(importReport ? { importReport } : {}) }, null, 2));
}

function main(): void {
  const args = process.argv.slice(2);
  const [command, subcommand, ...rest] = args;
  if (!command || command === "--help" || command === "-h") { console.log(usage); return; }

  // Support `usl-convert --from ... --to ...` shorthand
  if (command.startsWith("--")) {
    runConvertCommand(args);
    return;
  }

  if (command === "list-formats") {
    console.log(JSON.stringify({
      intermediate: { format: "asp-bundle", version: 2, storage: "canonical JSON; byte-verifiable source set; evidence array acts as WAL" },
      interopFormats: INTEROP_FORMAT_REGISTRY,
      harnesses: ADAPTER_REGISTRY.map(adapter => ({ name: adapter.name, nativeFormat: adapter.nativeFormat, import: adapter.importDescription, export: adapter.exportDescription })),
    }, null, 2));
    return;
  }

  if (command === "verify") {
    const path = subcommand ?? fail("verify requires a file path");
    if (!existsSync(path)) fail(`file not found: ${path}`);
    const raw = readFileSync(path, "utf8");
    const detected = detectTraceFormat(raw);
    if (detected === "asp") {
      const bundle = readBundle(path);
      const rootIndex = rest.indexOf("--source-root");
      const sourceRoot = rootIndex >= 0 ? argValue(rest, rootIndex, "--source-root") : dirname(path);
      const sources = verifyBundleSources(bundle, sourceRoot);
      console.log(JSON.stringify({ ok: true, format: "asp", version: bundle.version, integrity: bundle.integrity, sourceRoot, ...sources }, null, 2));
      return;
    }
    const verification = verifyTraceIntegrity(raw, detected);
    console.log(JSON.stringify(verification, null, 2));
    if (!verification.ok) process.exit(1);
    return;
  }

  if (command === "conformance") {
    const format = subcommand ?? fail("conformance requires a source format");
    const input = rest[0] ?? fail("conformance requires a source path");
    const sessionIndex = rest.indexOf("--session");
    const snapshotIndex = rest.indexOf("--snapshot");
    const result = runConformance(format, input, {
      ...(sessionIndex >= 0 ? { sessionId: argValue(rest, sessionIndex, "--session") } : {}),
      ...(snapshotIndex >= 0 ? { snapshotPath: argValue(rest, snapshotIndex, "--snapshot") } : {}),
    });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    return;
  }

  if (command === "inspect") {
    const path = subcommand ?? fail("inspect requires a bundle path");
    const bundle = readBundle(path);
    const { pivot, fidelity, loss, native } = bundle;
    console.log(JSON.stringify({
      native, createdAt: bundle.createdAt,
      pivot: { id: pivot.id, nativeSessionId: pivot.nativeSessionId, cwd: pivot.cwd, status: pivot.status, revision: pivot.revision, runs: pivot.runs.length, turns: pivot.turns.length, messages: pivot.messages.length, tools: pivot.tools.length },
      fidelity, loss,
    }, null, 2));
    return;
  }

  if (command === "dimagent-list") {
    const dbPath = subcommand ?? rest[0] ?? fail("dimagent-list requires a database path");
    if (!existsSync(dbPath)) fail(`database not found: ${dbPath}`);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare("SELECT sessionId, cwd, title, status, createdAt, updatedAt FROM sessions ORDER BY updatedAt DESC").all() as Array<Record<string, unknown>>;
      console.log(JSON.stringify(rows.map(row => ({ sessionId: row.sessionId, cwd: row.cwd, title: row.title, status: row.status, updatedAt: row.updatedAt })), null, 2));
    } finally {
      try { db.close(); } catch { /* closed */ }
    }
    return;
  }

  if (command === "import") {
    const format = subcommand ?? fail("import requires a source format");
    const input = rest[0] ?? fail(`import ${format} requires a source file`);
    const out = rest.includes("--out") ? argValue(rest, rest.indexOf("--out"), "--out") : `${input}.asp-bundle.json`;
    if (isInteropFormat(format)) {
      const result = convertTrace(readFileSync(input, "utf8"), { from: format, to: "asp", profile: "local" });
      const bundle = result.output as SessionBundle;
      writeBundle(out, bundle);
      console.log(JSON.stringify({ ok: true, bundle: out, sessionId: bundle.native.sessionId, messages: bundle.pivot.messages.length, tools: bundle.pivot.tools.length, report: result.report }, null, 2));
      return;
    }
    let adapter;
    try { adapter = adapterFor(format); } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
    const sessionIdx = rest.indexOf("--session");
    const sessionId = sessionIdx >= 0 ? argValue(rest, sessionIdx, "--session") : undefined;
    if (format === "dimagent" && !sessionId) fail("import dimagent requires --session <sessionId> (use dimagent-list to find one)");
    const finalOut = rest.includes("--out") ? out : format === "dimagent" ? `dimagent-${sessionId}.asp-bundle.json` : `${input}.asp-bundle.json`;
    const bundle = adapter.importFile(input, { ...(sessionId ? { sessionId } : {}), ...(format === "dimagent" ? { snapshotPath: `${finalOut}.dimagent.snapshot.sqlite` } : {}) });
    writeBundle(finalOut, bundle);
    console.log(JSON.stringify({ ok: true, bundle: finalOut, sessionId: bundle.native.sessionId, messages: bundle.pivot.messages.length, tools: bundle.pivot.tools.length, loss: bundle.loss }, null, 2));
    return;
  }

  if (command === "export") {
    const format = subcommand ?? fail("export requires a target format");
    const input = rest[0] ?? fail(`export ${format} requires a bundle path`);
    const bundle = readBundle(input);
    if (isInteropFormat(format)) {
      const profileIdx = rest.indexOf("--profile");
      const profile = (profileIdx >= 0 ? argValue(rest, profileIdx, "--profile") : "local") as UsfProfile;
      const out = rest.includes("--out") ? argValue(rest, rest.indexOf("--out"), "--out") : defaultOutputPath(input, format);
      const result = convertTrace(bundle, { from: "asp", to: format, profile });
      writeText(out, result.text);
      console.log(JSON.stringify({ ok: true, out, format, profile, sessionId: bundle.pivot.nativeSessionId, report: result.report }, null, 2));
      return;
    }
    let adapter;
    try { adapter = adapterFor(format); } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
    let artifact;
    try { artifact = adapter.exportBundle(bundle); } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
    if (format === "pi" && rest.includes("--install-pi")) {
      const dir = join(homedir(), ".pi", "agent", "sessions", dirname(artifact.suggestedPath ?? "."));
      mkdirSync(dir, { recursive: true });
      const path = join(dir, (artifact.suggestedPath ?? "session.jsonl").split("/").at(-1)!);
      writeFileSync(path, String(artifact.value));
      console.log(JSON.stringify({ ok: true, installed: path, loss: artifact.loss }, null, 2));
      return;
    }
    const suffix = format === "pi" || format === "codex" ? `${format}.jsonl` : `${format}.json`;
    const out = rest.includes("--out") ? argValue(rest, rest.indexOf("--out"), "--out") : `${input}.${suffix}`;
    if (artifact.kind === "text") writeText(out, String(artifact.value));
    else writeJson(out, artifact.value);
    let written: string | undefined;
    if (format === "dimagent" && rest.includes("--write")) {
      const db = rest.includes("--db") ? argValue(rest, rest.indexOf("--db"), "--db") : join(homedir(), ".dimcode", "v2", "dimcode.sqlite");
      writeDimagentSession(db, artifact.value as DimagentExportResult);
      written = db;
    }
    console.log(JSON.stringify({ ok: true, out, sessionId: bundle.pivot.nativeSessionId, loss: artifact.loss, ...(artifact.suggestedPath ? { suggestedPath: artifact.suggestedPath } : {}), ...(written ? { written } : {}) }, null, 2));
    return;
  }

  if (command === "convert") {
    runConvertCommand([subcommand, ...rest].filter((v): v is string => v !== undefined));
    return;
  }

  fail(`unknown command: ${command}`);
}

main();
