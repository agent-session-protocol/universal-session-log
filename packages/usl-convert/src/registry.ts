import { exportClaudeSession, importClaudeSessionFile } from "./claude.js";
import { exportCodexSession, importCodexSessionFile } from "./codex.js";
import { exportDimagentSession, importDimagentSession } from "./dimagent.js";
import { exportPiSession, importPiSessionFile } from "./pi.js";
import type { Harness, SessionBundle } from "./bundle.js";
import type { SourceUnitV1 } from "./bundle.js";
import { basename, join, relative } from "node:path";
import { readdirSync, statSync } from "node:fs";
import { importDeepSeekSourceUnit, importKimiSourceUnit, UnsupportedAdapterOperationError } from "./native-unit.js";
import { INTEROP_FORMATS, isInteropFormat, type InteropFormat } from "./interop.js";

export { INTEROP_FORMATS, isInteropFormat, type InteropFormat };

export interface InteropFormatDefinition {
  readonly name: InteropFormat;
  readonly extension: string;
  readonly description: string;
}

export const INTEROP_FORMAT_REGISTRY: readonly InteropFormatDefinition[] = [
  { name: "asp", extension: ".asp-bundle.json", description: "ASP Bundle v2 (canonical JSON, evidence WAL, byte-verifiable provenance)" },
  { name: "usf", extension: ".usf.json", description: "USF v1 4-layer JSON envelope (local lt1_ with optional x_asp_opaque / published pt1_)" },
  { name: "usf-jsonl", extension: ".usf.jsonl", description: "USF v1 streaming JSONL (header + turn lines + JCS SHA-256 footer)" },
  { name: "atif", extension: ".atif.json", description: "Harbor ATIF-v1.8 trajectory JSON with recursive subagent_trajectories" },
  { name: "sts", extension: ".sts.jsonl", description: "Hugging Face STS-Format streaming JSONL & single-line JSON dataset variant" },
] as const;

export interface ImportAdapterOptions { readonly sessionId?: string; readonly snapshotPath?: string }
export interface ExportArtifact { readonly kind: "text" | "json"; readonly value: string | unknown; readonly loss: readonly string[]; readonly suggestedPath?: string }
export interface AdapterDefinition {
  readonly name: Harness;
  readonly nativeFormat: string;
  readonly importDescription: string;
  readonly exportDescription: string;
  importUnit(unit: SourceUnitV1, options?: ImportAdapterOptions): SessionBundle;
  importFile(path: string, options?: ImportAdapterOptions): SessionBundle;
  exportBundle(bundle: SessionBundle): ExportArtifact;
}

export const ADAPTER_REGISTRY: readonly AdapterDefinition[] = [
  {
    name: "pi", nativeFormat: "session JSONL", importDescription: "~/.pi/agent/sessions/<dir>/<ts>_<uuid>.jsonl", exportDescription: "resumable session JSONL",
    importUnit: unit => importPiSessionFile(unit.artifacts[0]?.path ?? missingArtifact(unit)).bundle,
    importFile: path => importPiSessionFile(path).bundle,
    exportBundle: bundle => { const result = exportPiSession(bundle); return { kind: "text", value: result.jsonl, loss: result.loss, ...(result.suggestedPath ? { suggestedPath: result.suggestedPath } : {}) }; },
  },
  {
    name: "dimagent", nativeFormat: "SQLite backup", importDescription: "transaction-consistent backup of dimcode.sqlite", exportDescription: "sessions+messages rows",
    importUnit: (unit, options = {}) => { const path = unit.artifacts[0]?.path ?? missingArtifact(unit); if (!options.sessionId) throw new Error("dimagent import requires a session id"); return importDimagentSession(path, options.sessionId, { sourcePath: path, snapshotPath: options.snapshotPath }).bundle; },
    importFile: (path, options = {}) => { if (!options.sessionId) throw new Error("dimagent import requires a session id"); return importDimagentSession(path, options.sessionId, { sourcePath: path, snapshotPath: options.snapshotPath }).bundle; },
    exportBundle: bundle => { const rows = exportDimagentSession(bundle); return { kind: "json", value: { session: rows.session, messages: rows.messages, loss: rows.loss }, loss: rows.loss }; },
  },
  {
    name: "claude", nativeFormat: "session JSONL", importDescription: "~/.claude/projects/<dir>/<uuid>.jsonl", exportDescription: "resumable session JSONL (+ sidechain descriptors)",
    importUnit: unit => importClaudeSessionFile(unit.artifacts[0]?.path ?? missingArtifact(unit)).bundle,
    importFile: path => importClaudeSessionFile(path).bundle,
    exportBundle: bundle => { const result = exportClaudeSession(bundle); return { kind: "text", value: result.jsonl, loss: result.loss, suggestedPath: result.suggestedPath }; },
  },
  {
    name: "codex", nativeFormat: "rollout JSONL", importDescription: "~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl", exportDescription: "round-trip rollout JSONL",
    importUnit: unit => importCodexSessionFile(unit.artifacts[0]?.path ?? missingArtifact(unit)).bundle,
    importFile: path => importCodexSessionFile(path).bundle,
    exportBundle: bundle => { const result = exportCodexSession(bundle); return { kind: "text", value: result.jsonl, loss: result.loss }; },
  },
  {
    name: "kimi", nativeFormat: "session directory", importDescription: "state.json plus main/subagent wire.jsonl artifacts", exportDescription: "unsupported (use a cross-handoff target)",
    importUnit: importKimiSourceUnit,
    importFile: path => importKimiSourceUnit(sourceUnitFromPath("kimi", path)),
    exportBundle: () => { throw new UnsupportedAdapterOperationError("kimi", "export"); },
  },
  {
    name: "deepseek", nativeFormat: "session JSONL or concatenated zstd frames", importDescription: "DeepSeek session .jsonl/.zstd", exportDescription: "unsupported (use a cross-handoff target)",
    importUnit: importDeepSeekSourceUnit,
    importFile: path => importDeepSeekSourceUnit(sourceUnitFromPath("deepseek", path)),
    exportBundle: () => { throw new UnsupportedAdapterOperationError("deepseek", "export"); },
  },
] as const;

function missingArtifact(unit: SourceUnitV1): never { throw new Error(`source unit ${unit.id} has no artifacts`); }

export function sourceUnitFromPath(provider: Harness, path: string): SourceUnitV1 {
  if (!statSync(path).isDirectory()) return { id: `${provider}:${path}`, artifacts: [{ path, logicalPath: basename(path), role: "primary", captureMode: "exact-file" }] };
  const artifacts: SourceUnitV1["artifacts"][number][] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const candidate = join(directory, entry.name);
      if (entry.isDirectory()) visit(candidate);
      else if (entry.name === "state.json" || entry.name === "wire.jsonl") artifacts.push({ path: candidate, logicalPath: relative(path, candidate).replaceAll("\\", "/"), role: entry.name === "state.json" ? "state" : "wire", captureMode: "exact-file" });
    }
  };
  visit(path);
  return { id: `${provider}:${path}`, artifacts };
}

export function adapterFor(value: string): AdapterDefinition {
  const adapter = ADAPTER_REGISTRY.find(item => item.name === value);
  if (!adapter) throw new Error(`unsupported adapter: ${value}`);
  return adapter;
}
