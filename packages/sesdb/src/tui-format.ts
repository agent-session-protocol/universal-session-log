/** Zero-dependency, Unicode-aware terminal formatting for humans and agents. */

export type ColorMode = "auto" | "always" | "never";

export interface PrettyOptions {
  color?: ColorMode;
  isTTY?: boolean;
  env?: Record<string, string | undefined>;
  now?: number;
  width?: number;
}

export interface Utf16Span {
  start: number;
  end: number;
}

const ESC = "\u001b[";
const RESET = `${ESC}0m`;
export const ANSI_COLORS = Object.freeze({
  red: `${ESC}31m`,
  green: `${ESC}32m`,
  yellow: `${ESC}33m`,
  blue: `${ESC}34m`,
  magenta: `${ESC}35m`,
  cyan: `${ESC}36m`,
  white: `${ESC}37m`,
  gray: `${ESC}90m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  inverse: `${ESC}7m`,
});

export function resolveColor(
  mode: ColorMode = "auto",
  isTTY = Boolean(process.stdout.isTTY),
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (mode === "never") return false;
  // NO_COLOR is an explicit user opt-out and wins over every other setting.
  if (Object.hasOwn(env, "NO_COLOR")) return false;
  if (mode === "always") return true;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0") return true;
  return isTTY;
}

export function colorEnabled(options: PrettyOptions = {}): boolean {
  return resolveColor(options.color, options.isTTY, options.env);
}

export function paint(text: string, color: keyof typeof ANSI_COLORS, enabled: boolean): string {
  return enabled && text ? `${ANSI_COLORS[color]}${text}${RESET}` : text;
}

export function stripAnsi(text: string): string {
  // CSI sequences only; this deliberately does not treat arbitrary ESC bytes as printable.
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

function isCombining(cp: number): boolean {
  return (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) || (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) || (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0x200d || cp === 0x200c;
}

function isFullWidth(cp: number): boolean {
  return cp >= 0x1100 && (
    cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

export function charDisplayWidth(character: string): number {
  const cp = character.codePointAt(0);
  if (cp === undefined || cp === 0 || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (isCombining(cp)) return 0;
  return isFullWidth(cp) ? 2 : 1;
}

/** Terminal cell width, not UTF-16 length and not byte length. */
export function displayWidth(input: string): number {
  let width = 0;
  let inCsi = false;
  for (const character of stripAnsi(input)) {
    // stripAnsi removes complete sequences; this guard is intentionally cheap.
    if (inCsi) { inCsi = false; continue; }
    width += charDisplayWidth(character);
  }
  return width;
}

export function padDisplay(input: string, width: number, align: "left" | "right" = "left"): string {
  const padding = " ".repeat(Math.max(0, width - displayWidth(input)));
  return align === "right" ? `${padding}${input}` : `${input}${padding}`;
}

export function truncateDisplay(input: string, maximum: number, ellipsis = "…"): string {
  return truncateDisplayPart(input, maximum, ellipsis).text;
}

export function truncateDisplayPart(input: string, maximum: number, ellipsis = "…"): { text: string; consumedUtf16: number } {
  if (maximum <= 0) return { text: "", consumedUtf16: 0 };
  if (displayWidth(input) <= maximum) return { text: input, consumedUtf16: input.length };
  const budget = Math.max(0, maximum - displayWidth(ellipsis));
  let output = "";
  let width = 0;
  let containsAnsi = false;
  const tokens = input.match(/\u001b\[[0-?]*[ -/]*[@-~]|[^\u001b]+|\u001b/gu) ?? [];
  outer: for (const token of tokens) {
    if (token.startsWith("\u001b[")) {
      output += token;
      containsAnsi = true;
      continue;
    }
    for (const character of token) {
      const next = charDisplayWidth(character);
      if (width + next > budget) break outer;
      output += character;
      width += next;
    }
  }
  return { text: output + (containsAnsi ? RESET : "") + ellipsis, consumedUtf16: output.length };
}

function safeSpan(span: Utf16Span, text: string): Utf16Span | undefined {
  let start = Math.max(0, Math.min(text.length, Math.trunc(span.start)));
  let end = Math.max(start, Math.min(text.length, Math.trunc(span.end)));
  // Never split a surrogate pair, even when a remote producer sent a bad span.
  if (start > 0 && start < text.length) {
    const current = text.charCodeAt(start);
    const previous = text.charCodeAt(start - 1);
    if (current >= 0xdc00 && current <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) start--;
  }
  if (end > 0 && end < text.length) {
    const current = text.charCodeAt(end);
    const previous = text.charCodeAt(end - 1);
    if (current >= 0xdc00 && current <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) end++;
  }
  return end > start ? { start, end } : undefined;
}

/** Highlight UTF-16 spans without corrupting surrogate pairs or CJK text. */
export function highlightUtf16Spans(
  text: string,
  spans: readonly Utf16Span[],
  options: PrettyOptions = {},
): string {
  const enabled = colorEnabled(options);
  const normalized = spans
    .map(span => safeSpan(span, text))
    .filter((span): span is Utf16Span => span !== undefined)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Utf16Span[] = [];
  for (const span of normalized) {
    const previous = merged.at(-1);
    if (previous && span.start <= previous.end) previous.end = Math.max(previous.end, span.end);
    else merged.push({ ...span });
  }
  let cursor = 0;
  let output = "";
  for (const span of merged) {
    output += text.slice(cursor, span.start);
    output += paint(text.slice(span.start, span.end), "inverse", enabled);
    cursor = span.end;
  }
  return output + text.slice(cursor);
}

export function relativeTime(timestampMs: number | string | undefined, now = Date.now()): string {
  if (timestampMs === undefined) return "—";
  const value = typeof timestampMs === "string" ? Date.parse(timestampMs) : timestampMs;
  if (!Number.isFinite(value)) return "—";
  const seconds = Math.round((now - value) / 1000);
  const future = seconds < 0;
  const absolute = Math.abs(seconds);
  const format = (amount: number, unit: string): string => future ? `in ${amount}${unit}` : `${amount}${unit} ago`;
  if (absolute < 60) return format(absolute, "s");
  if (absolute < 3600) return format(Math.floor(absolute / 60), "m");
  if (absolute < 86400) return format(Math.floor(absolute / 3600), "h");
  if (absolute < 86400 * 30) return format(Math.floor(absolute / 86400), "d");
  if (absolute < 86400 * 365) return format(Math.floor(absolute / (86400 * 30)), "mo");
  return format(Math.floor(absolute / (86400 * 365)), "y");
}

const PROVIDER_COLORS: Record<string, keyof typeof ANSI_COLORS> = {
  claude: "magenta", codex: "green", cursor: "cyan", gemini: "blue", opencode: "yellow",
  pi: "cyan", kimi: "blue", copilot: "green", windsurf: "cyan", amp: "yellow",
};

export function harnessBadge(provider: unknown, options: PrettyOptions = {}): string {
  const name = String(provider ?? "unknown");
  const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  const label = ({ claude: "◆", codex: "●", cursor: "▣", gemini: "✦", pi: "π", kimi: "K" } as Record<string, string>)[key] ?? "◇";
  return paint(`${label} ${name}`, PROVIDER_COLORS[key] ?? "white", colorEnabled(options));
}

export interface TableColumn {
  key: string;
  label?: string;
  align?: "left" | "right";
  maxWidth?: number;
  value?: (row: Record<string, unknown>) => unknown;
}

export function formatUnicodeTable(
  rows: readonly Record<string, unknown>[],
  columns: readonly TableColumn[],
  options: PrettyOptions = {},
): string {
  if (rows.length === 0) return paint("  (no results)", "gray", colorEnabled(options));
  const definitions = columns.map(column => ({ ...column, label: column.label ?? column.key }));
  const renderCell = (row: Record<string, unknown>, column: TableColumn): string => {
    const raw = column.value ? column.value(row) : row[column.key];
    const value = raw === undefined || raw === null ? "" : typeof raw === "string" ? raw : JSON.stringify(raw);
    return column.maxWidth ? truncateDisplay(value, column.maxWidth) : value;
  };
  const widths = definitions.map(column => Math.min(
    column.maxWidth ?? Number.POSITIVE_INFINITY,
    Math.max(displayWidth(column.label!), ...rows.map(row => displayWidth(renderCell(row, column)))),
  ));
  const enabled = colorEnabled(options);
  const line = (cells: string[]): string => cells.map((cell, index) => {
    const column = definitions[index]!;
    const truncated = truncateDisplay(cell, widths[index]!);
    return padDisplay(truncated, widths[index]!, column.align);
  }).join("  ").trimEnd();
  const header = line(definitions.map(column => column.label!));
  const separator = widths.map(width => "─".repeat(width)).join("──");
  return [
    paint(header, "bold", enabled),
    paint(separator, "gray", enabled),
    ...rows.map(row => line(definitions.map(column => renderCell(row, column)))),
  ].join("\n");
}

function objectRows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(item => item && typeof item === "object" && !Array.isArray(item)) as Record<string, unknown>[];
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    if (Array.isArray(object.rows) && Array.isArray(object.columns)) {
      const columns = object.columns.map(String);
      return object.rows.flatMap(row => Array.isArray(row)
        ? [Object.fromEntries(columns.map((column, index) => [column, row[index]]))]
        : row && typeof row === "object" ? [row as Record<string, unknown>] : []);
    }
    for (const key of ["items", "rows", "sessions", "providers", "memories", "recentSessions", "failures"]) {
      if (Array.isArray(object[key])) return objectRows(object[key]);
    }
  }
  return [];
}

function shortId(value: unknown): string {
  const text = String(value ?? "");
  return text.length > 20 ? `${text.slice(0, 8)}…${text.slice(-6)}` : text;
}

function eventText(row: Record<string, unknown>): string {
  for (const key of ["snippet", "searchText", "text", "title", "content", "summary"]) {
    if (typeof row[key] === "string") return row[key] as string;
  }
  const message = row.message;
  if (message && typeof message === "object") {
    const content = (message as Record<string, unknown>).content;
    if (typeof content === "string") return content;
  }
  return String(row.type ?? row.eventType ?? "");
}

function renderSessions(rows: Record<string, unknown>[], options: PrettyOptions): string {
  return formatUnicodeTable(rows, [
    { key: "provider", label: "Harness", value: row => harnessBadge(row.provider, options), maxWidth: 24 },
    { key: "sessionId", label: "Session", value: row => shortId(row.sessionId ?? row.id) },
    { key: "project", label: "Project", maxWidth: 30 },
    { key: "eventCount", label: "Events", align: "right" },
    { key: "lastUpdatedAtMs", label: "Updated", value: row => relativeTime((row.lastUpdatedAtMs ?? row.timestampMs ?? row.lastUpdatedAt) as number | string | undefined, options.now) },
    { key: "title", label: "Title", maxWidth: 48 },
  ], options);
}

function renderSearch(rows: Record<string, unknown>[], options: PrettyOptions): string {
  const enabled = colorEnabled(options);
  return rows.map((row, index) => {
    const badge = harnessBadge(row.provider, options);
    const id = shortId(row.sessionId);
    const seq = row.seq ?? row.globalSeq;
    const heading = `${paint(String(index + 1).padStart(3), "gray", enabled)} ${badge} ${paint(id, "cyan", enabled)}${seq !== undefined ? paint(` #${seq}`, "gray", enabled) : ""}`;
    const raw = eventText(row);
    const offsets = new Uint32Array(raw.length + 1);
    let display = "";
    for (let i = 0; i < raw.length; i++) {
      if (!/\s/.test(raw[i]!)) display += raw[i];
      else if (display && !display.endsWith(" ")) display += " ";
      offsets[i + 1] = display.length;
    }
    const map = (index: number) => offsets[Math.max(0, Math.min(raw.length, index))] ?? 0;
    const spans = Array.isArray(row.spans) ? (row.spans as Utf16Span[]).map(s => ({
      start: map(s.start), end: map(s.end),
    })) : [];
    const text = highlightUtf16Spans(display.trimEnd(), spans, options);
    return `${heading}\n    ${truncateDisplay(text, Math.max(40, (options.width ?? 100) - 4))}`;
  }).join("\n\n");
}

function renderRecall(value: Record<string, unknown>, options: PrettyOptions): string {
  const sessions = Array.isArray(value.sessions) ? value.sessions as Record<string, unknown>[] : [];
  const blocks = sessions.map(session => {
    const lines = [`${harnessBadge(session.provider, options)} ${paint(shortId(session.sessionId), "cyan", colorEnabled(options))} ${paint(relativeTime(session.lastUpdatedAtMs as number | undefined, options.now), "gray", colorEnabled(options))}`];
    for (const hit of Array.isArray(session.hits) ? session.hits as Record<string, unknown>[] : []) {
      const snippet = String(hit.snippet ?? "");
      const spans = Array.isArray(hit.spans) ? hit.spans as Utf16Span[] : [];
      lines.push(`  ${paint("›", "yellow", colorEnabled(options))} ${highlightUtf16Spans(snippet, spans, options)}`);
      if (Array.isArray(hit.evidenceSeqs) && hit.evidenceSeqs.length) lines.push(paint(`    evidence: ${hit.evidenceSeqs.join(", ")}`, "gray", colorEnabled(options)));
    }
    return lines.join("\n");
  });
  const memories = Array.isArray(value.memories) ? value.memories as Record<string, unknown>[] : [];
  if (memories.length) {
    blocks.push(paint("Approved memories", "bold", colorEnabled(options)) + "\n" + memories.map(memory => `  • ${String(memory.content ?? "")} ${paint(`(${String(memory.id)})`, "gray", colorEnabled(options))}`).join("\n"));
  }
  return blocks.join("\n\n") || paint("No matching sessions or approved memories.", "gray", colorEnabled(options));
}

function renderTimeline(rows: Record<string, unknown>[], options: PrettyOptions): string {
  const enabled = colorEnabled(options);
  return rows.map((row, index) => {
    const branch = index === rows.length - 1 ? "└─" : "├─";
    const depthValue = row.depth ?? row.lineageDepth ?? 0;
    const depth = typeof depthValue === "number" ? Math.max(0, Math.min(12, depthValue)) : 0;
    const prefix = depth ? `${"│  ".repeat(Math.max(0, depth - 1))}${depth > 1 ? "├─" : branch}` : branch;
    const type = String(row.type ?? row["event.type"] ?? "event");
    const tool = row.tool && typeof row.tool === "object" ? (row.tool as Record<string, unknown>).name : row.toolName;
    const time = relativeTime((row.timestampMs ?? row.timestamp) as number | string | undefined, options.now);
    return `${paint(prefix, "gray", enabled)} ${paint(time, "gray", enabled)} ${paint(type, tool ? "yellow" : "blue", enabled)}${tool ? ` ${String(tool)}` : ""}\n   ${truncateDisplay(eventText(row), Math.max(40, (options.width ?? 100) - 3))}`;
  }).join("\n");
}

/** Command-aware pretty renderer. Unknown result shapes remain readable JSON. */
export function formatPretty(value: unknown, command = "", options: PrettyOptions = {}): string {
  const enabled = colorEnabled(options);
  const object = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const rows = objectRows(value);
  let body: string;
  if (command.startsWith("recall") && object) body = renderRecall(object, options);
  else if (command === "resume" && Array.isArray(object?.targets)) {
    body = formatUnicodeTable(object.targets, [
      { key: "provider" }, { key: "storageKind" }, { key: "resumeCommandTemplate", maxWidth: 70 },
    ], options);
  } else if (command === "resume" && object?.resumeCommand) {
    const label = object.dryRun ? "Preview" : "Written";
    const paths = Array.isArray(object.writtenPaths) ? object.writtenPaths : [object.primaryPath];
    body = [paint(label, "cyan", enabled), ...paths.map(String), paint(String(object.resumeCommand), "green", enabled)].join("\n");
  }
  else if (command.startsWith("timeline")) body = renderTimeline(rows, options);
  else if (command === "sessions" || command.startsWith("provider ") || command === "memory list" || command === "memory candidates" || command === "sql") body = formatUnicodeTable(rows, rows[0] ? Object.keys(rows[0]).slice(0, 8).map(key => ({ key, maxWidth: 40 })) : [], options);
  else if (command === "search" || command === "failures" || command === "file-history") body = renderSearch(rows, options);
  else if (command === "sessions" || command === "recap" || command === "overview") body = renderSessions(rows, options);
  else body = JSON.stringify(value, null, 2);

  const diagnostics: string[] = [];
  if (object?.emptyReason) diagnostics.push(`empty: ${String(object.emptyReason)}`);
  if (object?.partial || (object?.diagnostics && typeof object.diagnostics === "object" && (object.diagnostics as Record<string, unknown>).partial)) diagnostics.push("partial result");
  if (object?.sync) diagnostics.push(`sync: ${JSON.stringify(object.sync)}`);
  if (object?.diagnostics && typeof object.diagnostics === "object") {
    const diag = object.diagnostics as Record<string, unknown>;
    if (diag.rankingMode) diagnostics.push(`${String(diag.rankingMode)} / ${String(diag.semanticBackend ?? "local")}`);
  }
  const footer = diagnostics.length ? `\n${paint(diagnostics.join(" · "), "gray", enabled)}` : "";
  const title = command ? `${paint(`sesdb ${command}`, "bold", enabled)}\n` : "";
  return `${title}${body}${footer}`;
}
