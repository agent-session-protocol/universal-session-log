import { spawnSync } from "node:child_process";
import { displayWidth, highlightUtf16Spans, padDisplay, paint, relativeTime, truncateDisplay, truncateDisplayPart, type PrettyOptions } from "./tui-format.js";

export interface PickerItem {
  sessionId: string;
  provider?: string;
  project?: string;
  title?: string;
  text?: string;
  snippet?: string;
  timestampMs?: number;
  lastUpdatedAtMs?: number;
  [key: string]: unknown;
}

export type PickerAction =
  | { type: "timeline"; item: PickerItem }
  | { type: "resume"; item: PickerItem; command: string }
  | { type: "copy"; item: PickerItem; sessionId: string }
  | { type: "cancel" };

export interface PickerFrame {
  text: string;
  cursor: number;
  query: string;
  selectedIndex: number;
  offset: number;
  filteredCount: number;
  action?: PickerAction;
}

export interface PickerControllerOptions {
  pageSize?: number;
  width?: number;
  height?: number;
  color?: boolean;
  now?: number;
}

export interface FuzzyMatch {
  matched: boolean;
  score: number;
  spans: Array<{ start: number; end: number }>;
}

/** Case/NFKC-insensitive ordered fuzzy matching that also works for CJK substrings. */
export function fuzzyMatch(query: string, candidate: string): FuzzyMatch {
  const foldedQuery = query.normalize("NFKC").toLocaleLowerCase();
  const foldedCandidate = candidate.normalize("NFKC").toLocaleLowerCase();
  if (!foldedQuery) return { matched: true, score: 0, spans: [] };
  // Normalization can change UTF-16 offsets (rare); highlighting is best-effort only then.
  const sameLength = foldedCandidate.length === candidate.length;
  const contiguous = foldedCandidate.indexOf(foldedQuery);
  if (contiguous >= 0) {
    return {
      matched: true,
      score: 1000 - contiguous * 2 - foldedQuery.length,
      spans: sameLength ? [{ start: contiguous, end: contiguous + foldedQuery.length }] : [],
    };
  }
  let queryIndex = 0;
  let score = 0;
  let previous = -2;
  const spans: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < foldedCandidate.length && queryIndex < foldedQuery.length; index++) {
    if (foldedCandidate[index] !== foldedQuery[queryIndex]) continue;
    if (index === previous + 1) score += 12;
    else score += 2;
    if (index <= 8) score += 8 - index;
    if (sameLength) spans.push({ start: index, end: index + 1 });
    previous = index;
    queryIndex++;
  }
  return { matched: queryIndex === foldedQuery.length, score: matchedScore(score, foldedCandidate.length), spans };
}

function matchedScore(score: number, length: number): number { return score - Math.floor(length / 20); }

function searchableText(item: PickerItem): string {
  return [item.title, item.text, item.snippet, item.project, item.provider, item.sessionId].filter(Boolean).join("\n");
}

function keyName(input: string): string {
  const names: Record<string, string> = {
    "\u0003": "ctrl+c", "\u000e": "ctrl+n", "\u0010": "ctrl+p", "\u0012": "ctrl+r",
    "\r": "enter", "\n": "enter", "\u007f": "backspace", "\b": "backspace",
    "\u001b[A": "up", "\u001b[B": "down", "\u001b[5~": "pageup", "\u001b[6~": "pagedown",
    "\u001b": "escape",
  };
  return names[input] ?? input;
}

/**
 * Deterministic picker state machine. It has no TTY, timer, filesystem, or process
 * dependencies: tests can feed keys and compare complete frames synchronously.
 */
export class PickerController {
  readonly items: readonly PickerItem[];
  query = "";
  selectedIndex = 0;
  offset = 0;
  action: PickerAction | undefined;
  editing = true;
  readonly pageSize: number;
  width: number;
  height: number;
  color: boolean;
  now: number;
  #filtered: PickerItem[] = [];
  #scores = new Map<PickerItem, FuzzyMatch>();

  constructor(items: readonly PickerItem[], options: PickerControllerOptions = {}) {
    this.items = [...items];
    this.pageSize = Math.max(1, options.pageSize ?? Math.max(3, (options.height ?? 20) - 7));
    this.width = Math.max(40, options.width ?? 100);
    this.height = Math.max(8, options.height ?? 20);
    this.color = options.color ?? false;
    this.now = options.now ?? Date.now();
    this.#applyFilter();
  }

  get filteredItems(): readonly PickerItem[] { return this.#filtered; }
  get selected(): PickerItem | undefined { return this.#filtered[this.selectedIndex]; }

  setQuery(query: string): void {
    this.query = query;
    this.#applyFilter();
  }

  resize(width: number, height: number): void {
    this.width = Math.max(40, width);
    this.height = Math.max(8, height);
    this.#ensureVisible();
  }

  #applyFilter(): void {
    this.#scores.clear();
    const scored: Array<{ item: PickerItem; match: FuzzyMatch; index: number }> = [];
    this.items.forEach((item, index) => {
      const match = fuzzyMatch(this.query, searchableText(item));
      if (!match.matched) return;
      this.#scores.set(item, match);
      scored.push({ item, match, index });
    });
    scored.sort((left, right) => right.match.score - left.match.score || left.index - right.index);
    this.#filtered = scored.map(entry => entry.item);
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.#filtered.length - 1));
    this.offset = 0;
  }

  #visibleCount(): number { return Math.max(1, Math.min(this.pageSize, this.height - 7)); }

  #ensureVisible(): void {
    const visible = this.#visibleCount();
    if (this.selectedIndex < this.offset) this.offset = this.selectedIndex;
    if (this.selectedIndex >= this.offset + visible) this.offset = this.selectedIndex - visible + 1;
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, this.#filtered.length - visible)));
  }

  /** Returns true when the key was consumed. */
  handleKey(rawKey: string): boolean {
    if (this.action) return false;
    const key = keyName(rawKey);
    if (key === "escape" || key === "q" || key === "ctrl+c") {
      this.action = { type: "cancel" };
      return true;
    }
    if (key === "up" || key === "ctrl+p") this.selectedIndex = Math.max(0, this.selectedIndex - 1);
    else if (key === "down" || key === "ctrl+n") this.selectedIndex = Math.min(Math.max(0, this.#filtered.length - 1), this.selectedIndex + 1);
    else if (key === "pageup") this.selectedIndex = Math.max(0, this.selectedIndex - this.#visibleCount());
    else if (key === "pagedown") this.selectedIndex = Math.min(Math.max(0, this.#filtered.length - 1), this.selectedIndex + this.#visibleCount());
    else if (key === "enter") {
      if (this.selected) this.action = { type: "timeline", item: this.selected };
    } else if (key === "r") {
      if (this.selected) {
        const { sessionId, provider } = this.selected;
        const command = provider && /^[a-z0-9-]+$/.test(provider) && /^[a-f0-9]+$/.test(sessionId)
          ? `sesdb resume ${sessionId} --to ${provider}` : "sesdb resume --targets";
        this.action = { type: "resume", item: this.selected, command };
      }
    } else if (key === "y") {
      if (this.selected) this.action = { type: "copy", item: this.selected, sessionId: this.selected.sessionId };
    } else if (key === "/") this.editing = true;
    else if (key === "backspace") this.setQuery(Array.from(this.query).slice(0, -1).join(""));
    else if (key.length > 0 && !/[\x00-\x1f\x7f]/.test(key)) this.setQuery(this.query + key);
    else return false;
    this.#ensureVisible();
    return true;
  }

  render(): PickerFrame {
    const enabled = this.color;
    const split = this.width >= 76;
    const listWidth = split ? Math.max(30, Math.floor(this.width * 0.43)) : this.width;
    const previewWidth = split ? this.width - listWidth - 3 : this.width;
    const visible = this.#visibleCount();
    const page = this.#filtered.slice(this.offset, this.offset + visible);
    const listLines: string[] = [];
    for (let index = 0; index < visible; index++) {
      const item = page[index];
      if (!item) { listLines.push(""); continue; }
      const absolute = this.offset + index;
      const selected = absolute === this.selectedIndex;
      const title = String(item.title ?? item.snippet ?? item.text ?? "(untitled session)").replace(/\s+/g, " ");
      const marker = selected ? paint("❯", "cyan", enabled) : " ";
      const provider = String(item.provider ?? "unknown");
      const prefix = `${marker} ${padDisplay(provider, 10)} `;
      const available = Math.max(8, listWidth - displayWidth(prefix) - 2);
      const match = this.#scores.get(item);
      const highlighted = match ? highlightUtf16Spans(title, match.spans, { color: enabled ? "always" : "never", isTTY: enabled, env: {} }) : title;
      const line = `${prefix}${truncateDisplay(highlighted, available)}`;
      listLines.push(selected ? paint(padDisplay(line, listWidth), "inverse", enabled) : line);
    }
    const selected = this.selected;
    const preview: string[] = [];
    if (selected) {
      preview.push(paint(truncateDisplay(String(selected.title ?? "Session preview"), previewWidth), "bold", enabled));
      preview.push(paint(`${String(selected.provider ?? "unknown")} · ${relativeTime(selected.lastUpdatedAtMs ?? selected.timestampMs, this.now)}`, "gray", enabled));
      preview.push(paint(truncateDisplay(selected.sessionId, previewWidth), "cyan", enabled));
      if (selected.project) preview.push(truncateDisplay(String(selected.project), previewWidth));
      preview.push("");
      const text = String(selected.snippet ?? selected.text ?? "No snippet available.");
      for (const rawLine of text.split("\n")) {
        let rest = rawLine;
        if (!rest) preview.push("");
        while (rest && preview.length < visible) {
          const part = truncateDisplayPart(rest, previewWidth);
          preview.push(part.text);
          rest = rest.slice(part.consumedUtf16);
        }
        if (preview.length >= visible) break;
      }
    } else preview.push(paint("No matching sessions", "gray", enabled));
    const rows = listLines.map((line, index) => split ? `${padDisplay(line, listWidth)} ${paint("│", "gray", enabled)} ${preview[index] ?? ""}` : line);
    if (!split) rows.push("", ...preview.slice(0, Math.max(2, this.height - rows.length - 4)));
    const status = ` ${this.#filtered.length}/${this.items.length}  ${this.#filtered.length ? this.offset + 1 : 0}-${Math.min(this.#filtered.length, this.offset + visible)} `;
    const footer = " ↑↓/Ctrl+N/P move  PgUp/PgDn page  / filter  Enter timeline  r resume  y sessionId  q quit ";
    return {
      text: [
        paint(` SESDB pick  /${this.query}`, "bold", enabled),
        paint("─".repeat(this.width), "gray", enabled),
        ...rows,
        paint("─".repeat(this.width), "gray", enabled),
        paint(truncateDisplay(status + footer, this.width), "gray", enabled),
      ].join("\n"),
      cursor: this.selectedIndex,
      query: this.query,
      selectedIndex: this.selectedIndex,
      offset: this.offset,
      filteredCount: this.#filtered.length,
      ...(this.action ? { action: this.action } : {}),
    };
  }
}

export interface InteractivePickerIO {
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  initialQuery?: string;
  color?: boolean;
}

/** Preserve incomplete CSI sequences between TTY reads. Printable runs are
 * pasted as text (including shortcut letters), never replayed as actions. */
export class PickerInput {
  pending = "";
  constructor(private readonly controller: PickerController) {}

  feed(chunk: string, flush = false): void {
    let data = this.pending + chunk;
    this.pending = "";
    while (data && !this.controller.action) {
      if (!flush && /^\x1b(?:\[[0-9;]*)?$/.test(data)) {
        this.pending = data;
        return;
      }
      const key = /^(?:\x1b\[[0-9;]*[A-Za-z~]|[^\x00-\x1f\x7f]+|[\s\S])/.exec(data)![0];
      if (!key.startsWith("\x1b") && key.length > 1) this.controller.setQuery(this.controller.query + key);
      else this.controller.handleKey(key);
      data = data.slice(key.length);
    }
  }
}

/** Run the raw-mode terminal adapter. All behavior lives in PickerController. */
export async function runInteractivePicker(items: readonly PickerItem[], io: InteractivePickerIO = {}): Promise<PickerAction> {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stderr;
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== "function") {
    throw new Error("interactive picker requires a TTY; use --output json for automation");
  }
  const controller = new PickerController(items, {
    width: output.columns ?? 100,
    height: output.rows ?? 24,
    color: io.color ?? true,
  });
  if (io.initialQuery) controller.setQuery(io.initialQuery);
  const draw = (): void => {
    output.write(`\u001b[?25l\u001b[H\u001b[2J${controller.render().text}\n`);
  };
  const parser = new PickerInput(controller);
  let timer: NodeJS.Timeout | undefined;
  input.setRawMode(true);
  input.resume();
  input.setEncoding("utf8");
  draw();
  return new Promise(resolve => {
    const cleanup = (): void => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      output.write("\u001b[0m\u001b[?25h\u001b[H\u001b[2J");
    };
    const onData = (chunk: string): void => {
      clearTimeout(timer);
      parser.feed(chunk, !chunk);
      if (parser.pending) timer = setTimeout(() => onData(""), 50);
      if (controller.action) {
        cleanup();
        resolve(controller.action);
      } else draw();
    };
    input.on("data", onData);
  });
}

/** Best-effort clipboard integration; returning false lets callers print the ID instead. */
export function copySessionId(sessionId: string): boolean {
  const candidates: Array<[string, string[]]> = process.platform === "darwin"
    ? [["pbcopy", []]]
    : process.platform === "win32"
      ? [["clip", []]]
      : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]]];
  for (const [command, args] of candidates) {
    const result = spawnSync(command, args, { input: sessionId, stdio: ["pipe", "ignore", "ignore"] });
    if (result.status === 0) return true;
  }
  return false;
}
