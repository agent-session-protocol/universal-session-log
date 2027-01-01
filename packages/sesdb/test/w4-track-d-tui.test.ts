import test from "node:test";
import assert from "node:assert/strict";
import {
  displayWidth,
  formatPretty,
  formatUnicodeTable,
  highlightUtf16Spans,
  padDisplay,
  relativeTime,
  resolveColor,
  stripAnsi,
} from "../src/tui-format.js";
import { PickerController, fuzzyMatch } from "../src/tui-picker.js";
import { formatOutput, parseCliArgv } from "../src/cli-registry.js";

test("CJK, emoji and combining characters use terminal-cell widths in aligned tables", () => {
  assert.equal(displayWidth("中文"), 4);
  assert.equal(displayWidth("A😀B"), 4);
  assert.equal(displayWidth("e\u0301"), 1);
  assert.equal(displayWidth(padDisplay("中文", 6)), 6);
  const output = formatUnicodeTable([
    { name: "数据库", count: 2 },
    { name: "db😀", count: 10 },
  ], [{ key: "name" }, { key: "count", align: "right" }], { color: "never" });
  const lines = output.split("\n");
  const widths = lines.map(line => displayWidth(line));
  assert.equal(new Set(widths).size, 1, output);
  assert.match(output, /数据库/);
});

test("UTF-16 span highlighting never splits surrogate pairs and preserves CJK", () => {
  const text = "前😀 SQLite 死锁 后";
  const highlighted = highlightUtf16Spans(text, [
    { start: text.indexOf("😀"), end: text.indexOf("😀") + 1 }, // deliberately malformed span
    { start: text.indexOf("死锁"), end: text.indexOf("死锁") + 2 },
  ], { color: "always", env: {} });
  assert.equal(stripAnsi(highlighted), text);
  assert.ok(highlighted.includes("😀"));
  assert.ok(!highlighted.includes("\uFFFD"));
  const noColor = highlightUtf16Spans(text, [{ start: 0, end: 1 }], { color: "never" });
  assert.equal(noColor, text);
});

test("NO_COLOR and FORCE_COLOR follow an explicit deterministic color policy", () => {
  assert.equal(resolveColor("auto", true, {}), true);
  assert.equal(resolveColor("auto", false, {}), false);
  assert.equal(resolveColor("auto", false, { FORCE_COLOR: "1" }), true);
  assert.equal(resolveColor("always", false, { NO_COLOR: "1", FORCE_COLOR: "1" }), false);
  assert.equal(resolveColor("never", true, { FORCE_COLOR: "1" }), false);
});

test("PickerController is a deterministic key-driven state machine with split preview frames", () => {
  const items = [
    { sessionId: "a".repeat(64), provider: "claude", title: "SQLite 死锁修复", snippet: "数据库锁与鉴权", lastUpdatedAtMs: 1000 },
    { sessionId: "b".repeat(64), provider: "codex", title: "auth token refresh", snippet: "OAuth renewal" },
    { sessionId: "c".repeat(64), provider: "pi", title: "unrelated", snippet: "nothing" },
  ];
  const picker = new PickerController(items, { width: 100, height: 16, now: 60_000 });
  const initial = picker.render();
  assert.equal(initial.filteredCount, 3);
  assert.match(initial.text, /Session preview|SQLite/);
  assert.match(initial.text, /↑↓/);
  picker.handleKey("down");
  assert.equal(picker.selected?.sessionId, "b".repeat(64));
  picker.handleKey("\u0010"); // Ctrl+P
  assert.equal(picker.selected?.sessionId, "a".repeat(64));
  picker.handleKey("\u000e"); // Ctrl+N
  assert.equal(picker.selected?.sessionId, "b".repeat(64));
  picker.handleKey("\u001b[5~");
  picker.handleKey("\u001b[6~");
  picker.setQuery("死锁");
  assert.equal(picker.filteredItems.length, 1);
  assert.equal(fuzzyMatch("锁修", "SQLite 死锁修复").matched, true);
  assert.match(picker.render().text, /1\/3/);
  picker.handleKey("r");
  assert.deepEqual(picker.action, { type: "resume", item: items[0], command: `sesdb resume ${"a".repeat(64)} --to claude` });

  const second = new PickerController(items, { width: 80, height: 12 });
  second.setQuery("auth");
  second.handleKey("y");
  assert.equal(second.action?.type, "copy");
  const third = new PickerController(items);
  third.handleKey("\r");
  assert.equal(third.action?.type, "timeline");
  const fourth = new PickerController(items);
  fourth.handleKey("q");
  assert.deepEqual(fourth.action, { type: "cancel" });
});

test("pretty recall highlights real UTF-16 spans and includes honest sync diagnostics", () => {
  const rendered = formatPretty({
    sessions: [{ sessionId: "a".repeat(64), provider: "claude", hits: [{ snippet: "修复 数据库锁 😀", spans: [{ start: 3, end: 7 }], evidenceSeqs: [42] }] }],
    memories: [],
    sync: { attempted: true, timedOut: true },
  }, "recall", { color: "always", env: {}, isTTY: true });
  assert.equal(stripAnsi(rendered).includes("修复 数据库锁 😀"), true);
  assert.match(rendered, /sync:/);
});

test("relative time and default compact JSON remain agent-compatible", () => {
  assert.equal(relativeTime(0, 180_000), "3m ago");
  const parsed = parseCliArgv(["--version"]);
  assert.equal(parsed.global.output, "json");
  const output = formatOutput({ ok: true, value: "中文" }, { output: parsed.global.output, pretty: parsed.global.pretty });
  assert.equal(output, '{"ok":true,"value":"中文"}');
  assert.equal(output.includes("\n"), false);
  assert.equal(parseCliArgv(["-H", "--color", "never", "--no-pager", "sessions"]).global.output, "pretty");
});
