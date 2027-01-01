#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { appendProbe, cjkTerms, generateCorpus, parseScales } from './generate-corpus.mjs';
import { childEnvironment, diskGuard, rssSampler, startChild, stopChild, summarize, time, until, usage } from './metrics.mjs';
import { loadFrozenBaseline, renderMarkdown, writeReport } from './report.mjs';

const scratch = mkdtempSync('/tmp/usl-v2-selftest-');
try {
  const mirrors = join(scratch, 'mirrors');
  mkdirSync(mirrors);
  const original = join(mirrors, 'data.sqlite');
  writeFileSync(original, 'abcd');
  for (const name of ['analytics', 'lineage', 'fulltext']) linkSync(original, join(mirrors, name));
  writeFileSync(join(mirrors, 'independent-copy'), 'abcd');
  const seen = new Set();
  const size = usage(mirrors, seen);
  assert.equal(size.files, 2);
  assert.equal(size.bytes, 8);
  assert.equal(size.aliasBytes, 12);
  assert.equal(size.hardlinkAliases, 3);
  assert.equal(size.aliasAllocatedBytes, statSync(original).blocks * 512 * 3);
  assert.equal(usage(original, seen).bytes, 0);
  assert.equal(usage(original).bytes, 4);

  const a = generateCorpus(join(scratch, 'a'), 24, 20261230);
  const b = generateCorpus(join(scratch, 'b'), 24, 20261230);
  const c = generateCorpus(join(scratch, 'c'), 24, 20261231);
  assert.match(a.sha256, /^[0-9a-f]{64}$/);
  assert.equal(a.sha256, b.sha256);
  assert.notEqual(a.sha256, c.sha256);
  assert.deepEqual(a.counts, { pi: 8, claude: 8, codex: 8 });
  assert.ok(a.records > a.count * 10);
  assert.ok(a.bytes > a.count * 3000);
  assert.deepEqual(Object.keys(a.cjk), cjkTerms);
  assert.ok(Object.values(a.cjk).every(rows => rows.length === 3 && rows.some(row => row.embedded)));
  assert.deepEqual(parseScales(), [100, 1000, 10000]);
  assert.throws(() => parseScales('100,100'), /distinct/);
  const parseLines = path => readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const pi = parseLines(a.appendTarget.path);
  const inactive = pi.find(entry => entry.inactive);
  assert.ok(inactive && pi.some(entry => entry.parentId === inactive.parentId && !entry.inactive));
  assert.ok(pi.some(entry => entry.message?.content?.some(block => block.type === 'image')));
  assert.ok(pi.some(entry => entry.message?.content?.some(block => block.text?.startsWith('Exit code 1\n'))));
  const oldTail = pi.at(-1).id;
  const marker = appendProbe(a.appendTarget, 0);
  const appended = parseLines(a.appendTarget.path).at(-1);
  assert.equal(appended.parentId, oldTail);
  assert.match(appended.message.content[0].text, new RegExp('^' + marker + ' '));
  const log = sample => parseLines(join(scratch, 'a', sample.relative));
  const claude = a.samples.find(sample => sample.provider === 'claude');
  assert.ok(log(claude).some(row => row.isSidechain && row.agentId));
  assert.ok(log(claude).some(row => row.message?.content?.some(block => block.signature === claude.value)));
  const codex = a.samples.find(sample => sample.provider === 'codex');
  assert.ok(log(codex).some(row => row.payload?.encrypted_content === codex.value));
  assert.ok(log(codex).some(row => row.payload?.name === 'apply_patch' && row.payload.input.includes('*** Update File')));

  assert.deepEqual(summarize([7, 3, 5, 1]), { samples: 4, p50Ms: 3, p95Ms: 7, p99Ms: 7, samplesMs: [7, 3, 5, 1] });
  assert.equal(summarize([]).p99Ms, null);
  assert.ok((await time(() => sleep(25))).durationMs >= 15);
  const guard = diskGuard(scratch, new AbortController().signal, Number.MAX_SAFE_INTEGER);
  assert.ok(guard.signal.aborted);
  assert.equal(guard.stop().reserveBreached, true);
  mkdirSync(join(scratch, 'tmp'));
  const sampler = rssSampler(15);
  const tree = startChild(process.execPath, ['-e', [
    "const {spawn}=require('node:child_process');",
    "spawn(process.execPath,['-e','const memory=Buffer.alloc(24*1024*1024,1); setInterval(()=>{},1000)']);",
    "setInterval(()=>{},1000);",
  ].join('')], { cwd: scratch, env: childEnvironment(scratch), sampler });
  try {
    await until(() => sampler.read(), rss => rss.samples >= 2 && rss.peakBytes > 10 * 1024 * 1024,
      { timeoutMs: 10_000 });
  } finally {
    await stopChild(tree);
    await sampler.stop();
  }


  const baseline = loadFrozenBaseline();
  assert.ok(baseline.providers.some(row => row.id === 'pi'));
  assert.ok(baseline.history?.runs.length > 0);
  const result = { startedAt: '2026-12-30T00:00:00.000Z', seed: a.seed, machine: {}, frozenBaseline: baseline,
    scales: [{ sessions: a.count, corpus: a, engines: { usl: { status: 'selftest', append: summarize([1, 2, 3]) },
      obelisk: { status: 'unavailable', reason: 'Frozen baseline only' } } }] };
  const markdown = renderMarkdown(result);
  assert.match(markdown, /Frozen Obelisk baseline/);
  assert.match(markdown, /1?2\.00 \/ 3\.00 \/ 3\.00 \(3\)/);
  assert.match(markdown, /npm install --prefix/);
  writeReport(scratch, 'selftest', result);
  assert.equal(JSON.parse(readFileSync(join(scratch, 'selftest.json'), 'utf8')).scales[0].corpus.sha256, a.sha256);
  assert.equal(readFileSync(join(scratch, 'selftest.md'), 'utf8'), markdown);
  assert.ok(statSync(join(scratch, 'selftest.md')).size > 500);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
assert.equal(existsSync(scratch), false);
console.log('selftest passed: reproducible provider fixtures, native payloads, JSON/Markdown, timing, RSS, and temporary cleanup');
