import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

export interface MemoryMarkdownDocument {
  id?: string;
  revision?: number;
  state?: string;
  scope?: unknown;
  evidenceSeqs: number[];
  content: string;
}

export interface MemoryTransport {
  local<T>(path: string, init?: RequestInit): Promise<T>;
}

function yamlScalar(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function serializeMemoryMarkdown(memory: MemoryMarkdownDocument): string {
  const lines = ["---"];
  if (memory.id) lines.push(`id: ${yamlScalar(memory.id)}`);
  if (memory.revision !== undefined) lines.push(`revision: ${memory.revision}`);
  if (memory.state) lines.push(`state: ${yamlScalar(memory.state)}`);
  lines.push(`scope: ${JSON.stringify(memory.scope ?? {})}`);
  lines.push(`evidenceSeqs: [${memory.evidenceSeqs.join(", ")}]`);
  lines.push("---", "", memory.content.trim(), "");
  return lines.join("\n");
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (!value) return "";
  try { return JSON.parse(value); } catch { return value.replace(/^['"]|['"]$/g, ""); }
}

export function parseMemoryMarkdown(markdown: string): MemoryMarkdownDocument {
  const normalized = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) throw new Error("memory Markdown must begin with YAML frontmatter");
  const end = normalized.indexOf("\n---\n", 4);
  if (end < 0) throw new Error("memory Markdown frontmatter is not terminated");
  const frontmatter = normalized.slice(4, end);
  const content = normalized.slice(end + 5).trim();
  const fields: Record<string, unknown> = {};
  for (const line of frontmatter.split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    if (!match) throw new Error(`unsupported memory frontmatter line: ${line}`);
    fields[match[1]!] = parseScalar(match[2]!);
  }
  const rawSeqs = fields.evidenceSeqs ?? fields.evidence ?? [];
  const evidenceSeqs = Array.isArray(rawSeqs) ? rawSeqs.map(Number) : typeof rawSeqs === "string" ? rawSeqs.split(",").map(Number) : [];
  if (!content) throw new Error("memory content must not be empty");
  if (!evidenceSeqs.length || evidenceSeqs.some(seq => !Number.isSafeInteger(seq) || seq < 0)) {
    throw new Error("evidenceSeqs must contain non-negative integer sequence numbers");
  }
  if (fields.revision !== undefined && (!Number.isSafeInteger(Number(fields.revision)) || Number(fields.revision) < 0)) throw new Error("revision must be a non-negative integer");
  return {
    ...(typeof fields.id === "string" && fields.id ? { id: fields.id } : {}),
    ...(fields.revision !== undefined ? { revision: Number(fields.revision) } : {}),
    ...(typeof fields.state === "string" ? { state: fields.state } : {}),
    scope: fields.scope ?? {},
    evidenceSeqs: [...new Set(evidenceSeqs)].sort((a, b) => a - b),
    content,
  };
}

export async function validateEvidenceSeqs(transport: MemoryTransport, evidenceSeqs: readonly number[]): Promise<void> {
  const missing: number[] = [];
  for (const seq of new Set(evidenceSeqs)) {
    try {
      const evidence = await transport.local<unknown>(`/evidence/${seq}`);
      if (evidence && typeof evidence === "object" && (evidence as Record<string, unknown>).ok === false) missing.push(seq);
    } catch { missing.push(seq); }
  }
  if (missing.length) throw new Error(`memory references missing evidence sequence(s): ${missing.join(", ")}`);
}

async function runEditor(editorCommand: string, file: string): Promise<void> {
  // $VISUAL/$EDITOR conventionally permits a command plus arguments. Split only
  // simple whitespace; tests can point directly at a non-interactive script.
  const parts = editorCommand.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  const command = parts.shift()?.replace(/^['"]|['"]$/g, "");
  if (!command) throw new Error("$VISUAL or $EDITOR must name an editor");
  const args = [...parts.map(part => part.replace(/^['"]|['"]$/g, "")), file];
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => code === 0 ? resolvePromise() : reject(new Error(`editor exited with code=${code ?? "null"} signal=${signal ?? "none"}`)));
  });
}

export interface EditMemoryOptions {
  transport: MemoryTransport;
  id?: string;
  isNew?: boolean;
  evidence?: number[];
  scope?: unknown;
  content?: string;
  approve?: boolean;
  editor?: string;
  tempRoot?: string;
  editFile?: (path: string) => Promise<void>;
}

export async function editMemory(options: EditMemoryOptions): Promise<unknown> {
  const existing = options.id && !options.isNew
    ? await options.transport.local<Record<string, unknown>>(`/memory/${encodeURIComponent(options.id)}`)
    : undefined;
  const initial: MemoryMarkdownDocument = {
    ...(options.id ? { id: options.id } : {}),
    revision: Number(existing?.revision ?? 0),
    state: String(existing?.state ?? existing?.status ?? "candidate"),
    scope: options.scope ?? existing?.scope ?? {},
    evidenceSeqs: options.evidence ?? (Array.isArray(existing?.evidenceSeqs) ? existing.evidenceSeqs as number[] : []),
    content: options.content ?? String(existing?.content ?? ""),
  };
  const directory = await mkdtemp(join(options.tempRoot ?? tmpdir(), "sesdb-memory-"));
  const path = join(directory, "memory.md");
  try {
    await writeFile(path, serializeMemoryMarkdown(initial), { mode: 0o600 });
    const editor = options.editor ?? process.env.VISUAL ?? process.env.EDITOR;
    if (options.editFile) await options.editFile(path);
    else {
      if (!editor) throw new Error("memory edit requires $VISUAL or $EDITOR");
      await runEditor(editor, path);
    }
    const document = parseMemoryMarkdown(await readFile(path, "utf8"));
    if (options.id && document.id && document.id !== options.id) throw new Error("memory id cannot be changed by the editor");
    await validateEvidenceSeqs(options.transport, document.evidenceSeqs);
    const revision = Number(existing?.revision ?? document.revision ?? 0);
    let result: unknown;
    if (options.id && !options.isNew) {
      const body = JSON.stringify({ content: document.content, scope: document.scope, evidenceSeqs: document.evidenceSeqs, expectedRevision: revision });
      try {
        result = await options.transport.local(`/memory/${encodeURIComponent(options.id)}/revisions`, { method: "POST", body });
      } catch (firstError) {
        if (!(firstError instanceof Error && "status" in firstError && firstError.status === 404)) throw firstError;
        try {
          result = await options.transport.local(`/memory/${encodeURIComponent(options.id)}/propose`, { method: "POST", body });
        } catch { throw firstError; }
      }
    } else {
      result = await options.transport.local("/memory/candidates", {
        method: "POST",
        body: JSON.stringify({ content: document.content, scope: document.scope, evidenceSeqs: document.evidenceSeqs }),
      });
    }
    if (options.approve) {
      const object = result && typeof result === "object" ? result as Record<string, unknown> : {};
      const nested = object.memory && typeof object.memory === "object" ? object.memory as Record<string, unknown> : object;
      const id = String(nested.id ?? options.id ?? document.id ?? "");
      const nextRevision = Number(nested.revision ?? revision + 1);
      if (!id) throw new Error("memory propose response did not include an id for --approve");
      await options.transport.local(`/memory/${encodeURIComponent(id)}/approve`, { method: "POST", body: JSON.stringify({ expectedRevision: nextRevision }) });
    }
    return result;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function markdownFiles(path: string): Promise<string[]> {
  const absolute = resolve(path);
  const { stat } = await import("node:fs/promises");
  const metadata = await stat(absolute);
  if (metadata.isFile()) return [absolute];
  if (!metadata.isDirectory()) return [];
  const output: string[] = [];
  for (const entry of await readdir(absolute, { withFileTypes: true })) {
    const child = join(absolute, entry.name);
    if (entry.isDirectory()) output.push(...await markdownFiles(child));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) output.push(child);
  }
  return output.sort();
}

export async function importMemoryMarkdown(options: {
  transport: MemoryTransport;
  path: string;
  approve?: boolean;
}): Promise<{ ok: true; imported: number; files: Array<{ file: string; id?: string; result: unknown }> }> {
  const files = await markdownFiles(options.path);
  const imported: Array<{ file: string; id?: string; result: unknown }> = [];
  for (const file of files) {
    const document = parseMemoryMarkdown(await readFile(file, "utf8"));
    await validateEvidenceSeqs(options.transport, document.evidenceSeqs);
    const revision = document.revision ?? 0;
    let result: unknown;
    if (document.id) {
      result = await options.transport.local(`/memory/${encodeURIComponent(document.id)}/revisions`, {
        method: "POST",
        body: JSON.stringify({ content: document.content, scope: document.scope, evidenceSeqs: document.evidenceSeqs, expectedRevision: revision }),
      });
    } else {
      result = await options.transport.local("/memory/candidates", {
        method: "POST",
        body: JSON.stringify({ content: document.content, scope: document.scope, evidenceSeqs: document.evidenceSeqs }),
      });
    }
    if (options.approve) {
      const object = result && typeof result === "object" ? result as Record<string, unknown> : {};
      const id = String(object.id ?? document.id ?? "");
      if (!id) throw new Error(`cannot approve ${basename(file)}: response has no memory id`);
      await options.transport.local(`/memory/${encodeURIComponent(id)}/approve`, { method: "POST", body: JSON.stringify({ expectedRevision: Number(object.revision ?? revision) }) });
    }
    imported.push({ file, ...(document.id ? { id: document.id } : {}), result });
  }
  return { ok: true, imported: imported.length, files: imported };
}
