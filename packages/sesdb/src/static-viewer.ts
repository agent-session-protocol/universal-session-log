/**
 * Zero-backend static HTML Viewer exporter for SesDB & 4-format traces
 * (ASP Bundle v2, USF v1 JSON/JSONL, Harbor ATIF-v1.8, Hugging Face STS).
 *
 * Uses `packages/sesdb/console/index.html` as the single-source-of-truth
 * isomorphic UI template so online `sesdbd` Console and offline exported
 * static viewers share 100% visual & functional parity with zero external CDN requests.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface StaticViewerMemoryItem {
  readonly id?: string;
  readonly content: string;
  readonly scope?: Record<string, unknown>;
  readonly revision?: number;
  readonly evidenceSeqs?: readonly number[];
  readonly sessionId?: string;
  readonly turnId?: string;
}

export interface ExportStaticViewerOptions {
  /** Preloaded trace payloads (raw JSON/JSONL strings or parsed ASP/USF/ATIF/STS objects). */
  readonly sessions?: readonly (string | Record<string, unknown>)[];
  /** Viewer title displayed in the top bar and document `<title>`. */
  readonly title?: string;
  /** Target `.html` file path (for `single-file`) or directory path (for `directory`). */
  readonly outPath: string;
  /** Output mode: standalone single HTML file (default) or static directory bundle. */
  readonly mode?: "single-file" | "directory";
  /** Approved durable memory items with evidence pointers for offline provenance tracing. */
  readonly memories?: readonly StaticViewerMemoryItem[];
  /** Pending durable memory candidates for review. */
  readonly candidates?: readonly StaticViewerMemoryItem[];
}

export interface ExportStaticViewerResult {
  readonly ok: true;
  readonly mode: "single-file" | "directory";
  readonly outPath: string;
  readonly htmlPath: string;
  readonly sessionCount: number;
  readonly memoryCount: number;
  readonly byteLength: number;
  readonly externalCdnUrls: readonly string[];
}

const STATIC_SLOT_MARKER = "<!--SESDB_STATIC_DATA_SLOT-->";

function resolveConsoleHtmlPath(): string {
  return fileURLToPath(new URL("../console/index.html", import.meta.url));
}

/**
 * Serialize a value as a JSON literal that is safe inside an inline `<script>` element:
 * `<`, `>`, `&` are \u-escaped (no `</script>`, `<!--`, `-->` or entity tricks can terminate
 * or re-mode the script), and U+2028 / U+2029 are escaped for legacy JS parsers.
 */
export function escapeJsonForInlineScript(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) return "null";
  return json
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function escapeHtmlTitle(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Detect any external http(s) script/stylesheet/font references to guarantee zero-CDN export. */
export function findExternalCdnUrls(html: string): string[] {
  const matches: string[] = [];
  const pattern = /<(?:script|link|img)[^>]*(?:src|href)\s*=\s*["'](https?:\/\/[^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    if (match[1]) matches.push(match[1]);
  }
  return matches;
}

/** Render a standalone, zero-CDN static HTML viewer string with embedded trace sessions and memories. */
export function renderStaticViewerHtml(
  options: Omit<ExportStaticViewerOptions, "outPath" | "mode"> = {},
): string {
  const templatePath = resolveConsoleHtmlPath();
  let template = readFileSync(templatePath, "utf8");
  if (!template.includes(STATIC_SLOT_MARKER)) {
    throw new Error(`console template missing static injection marker: ${STATIC_SLOT_MARKER}`);
  }

  const title = typeof options.title === "string" && options.title.length > 0 ? options.title : "SesDB Offline Trace Viewer";
  const payload = {
    mode: "static",
    title,
    exportedAt: new Date().toISOString(),
    sessions: options.sessions ?? [],
    memories: options.memories ?? [],
    candidates: options.candidates ?? [],
  };

  // JSON.parse also preserves an own "__proto__" property as data. Offline
  // copies forbid network traffic even when opened on a loopback web server.
  const scriptTag = `<script>window.__SESDB_STATIC_PAYLOAD__=JSON.parse(${escapeJsonForInlineScript(JSON.stringify(payload))});</script>`;
  template = template.replace("connect-src 'self'", () => "connect-src 'none'");
  // Function replacers: a string replacement would interpret `$&`, `$'`, `` $` `` and `$$`
  // sequences coming from session content / titles and splice template fragments into the page.
  template = template.replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtmlTitle(title)}</title>`);
  template = template.replace(STATIC_SLOT_MARKER, () => scriptTag);
  return template;
}

/**
 * Export a standalone zero-backend static HTML viewer (or static directory)
 * capable of browsing embedded traces AND opening local `.usf.json`, `.usf.jsonl`,
 * `.atif.json`, `.sts.jsonl`, and `.asp-bundle.json` files offline.
 */
export function exportStaticViewer(options: ExportStaticViewerOptions): ExportStaticViewerResult {
  const mode = options.mode ?? "single-file";
  const outPath = resolve(options.outPath);
  const html = renderStaticViewerHtml({
    sessions: options.sessions,
    title: options.title,
    memories: options.memories,
    candidates: options.candidates,
  });

  const externalCdnUrls = findExternalCdnUrls(html);
  let htmlPath: string;

  if (mode === "directory") {
    mkdirSync(outPath, { recursive: true });
    htmlPath = join(outPath, "index.html");
    writeFileSync(htmlPath, html, "utf8");
    writeFileSync(
      join(outPath, "manifest.json"),
      `${JSON.stringify(
        {
          schema: "sesdb-static-viewer/v1",
          title: options.title ?? "SesDB Offline Trace Viewer",
          exportedAt: new Date().toISOString(),
          sessionCount: options.sessions?.length ?? 0,
          memoryCount: options.memories?.length ?? 0,
          zeroCdn: externalCdnUrls.length === 0,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  } else {
    mkdirSync(dirname(outPath), { recursive: true });
    htmlPath = outPath;
    writeFileSync(htmlPath, html, "utf8");
  }

  return {
    ok: true,
    mode,
    outPath,
    htmlPath,
    sessionCount: options.sessions?.length ?? 0,
    memoryCount: options.memories?.length ?? 0,
    byteLength: Buffer.byteLength(html, "utf8"),
    externalCdnUrls,
  };
}
