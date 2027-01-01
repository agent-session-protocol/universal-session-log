import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
export const metricNames = ['english', 'cjk', 'fileHistory', 'failures', 'sql', 'batch'];
const installation = '# Set USL_DAEMON to the absolute path of the prebuilt daemon.\n'
  + 'prefix="$(mktemp -d /tmp/obelisk-bench.XXXXXX)" && npm_config_cache="$prefix/cache" npm install --prefix "$prefix" @obelisk-apps/cli@latest && "$prefix/node_modules/.bin/obelisk" --version &&\n'
  + '  node benchmarks/head-to-head-v2/run-head-to-head.mjs --usl-daemon "$USL_DAEMON" --obelisk-cli "$prefix/node_modules/.bin/obelisk" --output-dir "$prefix/results"';
export const installCommand = installation;
const dash = '—';
const number = (value, p = 2) => Number.isFinite(value) ? value.toFixed(p) : dash;
const latency = (value, keys) => value ? keys.map(key => number(value[key])).join(' / ') + ' (' + value.samples + ')' : dash;
const bytes = value => Number.isFinite(value) ? value.toLocaleString('en-US') : dash;
const clean = value => String(value ?? dash).replace(/[|\r\n]/g, ' ').replaceAll('`', "'");
const ratio = (part, total) => total ? number(part * 100 / total, 1) + '%' : dash;
const opaque = value => value ? value.preserved + '/' + value.attempted + ' (' + ratio(value.preserved, value.attempted) + ')' : dash;

export function loadFrozenBaseline() {
  const path = 'benchmarks/obelisk-baseline/baseline.json';
  const manifest = JSON.parse(readFileSync(join(root, path), 'utf8'));
  const evidence = manifest.gate.evidence.find(file => /^benchmarks\/i0\/results\/obelisk-[a-z0-9-]+\.json$/.test(file));
  let history = null;
  if (evidence) {
    try {
      const record = JSON.parse(readFileSync(join(root, evidence), 'utf8'));
      if (record.product === 'obelisk' && record.revision === manifest.baseline.revision) {
        history = { path: evidence, hardware: record.hardware, corpus: record.corpus, runs: record.runs };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { path, revision: manifest.baseline.revision, frozenAt: manifest.baseline.frozenAt,
    gate: manifest.gate.status, providers: manifest.providers, journeys: manifest.journeys, history };
}

function metricLines(scale) {
  const rows = ['usl', 'obelisk'].map(name => {
    const run = scale.engines[name];
    if (!run || run.status === 'unavailable') return { name, run: {}, note: run?.reason ?? 'Pending' };
    return { name, run, note: run.status };
  });
  const line = (label, value) => '| ' + label + ' | ' + rows.map(({ run, note }) => clean(value(run, note))).join(' | ') + ' |';
  const breakdown = run => run.storage ? Object.entries(run.storage.parts)
    .map(([key, value]) => key + ' ' + bytes(value.bytes)).join(', ') : dash;
  const lines = [
    '### ' + scale.sessions.toLocaleString('en-US') + ' sessions',
    '',
    'Corpus ' + (scale.corpus ? bytes(scale.corpus.bytes) + ' bytes · ' + bytes(scale.corpus.records) + ' JSONL records · SHA-256 `' + scale.corpus.sha256 + '`' : 'pending') + '.',
    '',
    '| Metric | USL / SESDB | Obelisk |',
    '| --- | ---: | ---: |',
    line('Status', (_, note) => note),
    line('Indexed source counts by provider', run => run.cold?.indexedSources ? Object.entries(run.cold.indexedSources).map(([p, n]) => p + ' ' + n).join(', ') : dash),
    line('Storage logical bytes, unique files', run => bytes(run.storage?.total.bytes)),
    line('Additional hardlink names / repeated bytes', run => run.storage
      ? bytes(run.storage.total.hardlinkAliases) + ' / ' + bytes(run.storage.total.aliasBytes) : dash),
    line('Storage allocated bytes', run => bytes(run.storage?.total.allocatedBytes)),
    line('Minimum free temporary volume bytes', run => bytes(run.disk?.minimumAvailableBytes)),
    line('Storage components, logical bytes', breakdown),
    line('Raw ÷ stored size', run => number(run.storage?.rawToStoredRatio)),
    line('Cold index ms', run => number(run.cold?.durationMs)),
    line('Cold sessions/sec', run => number(run.cold?.sessionsPerSecond)),
    line('Full rebuild ms', run => number(run.rebuild?.durationMs)),
    line('Append → Search p50 / p95 / p99 ms (n)', run => latency(run.append, ['p50Ms', 'p95Ms', 'p99Ms'])),
    ...metricNames.map(name => {
      const labels = { english: 'English FTS', cjk: 'CJK 2/3 characters', fileHistory: 'File history',
        failures: 'Failure aggregation', sql: 'Read-only SQL join', batch: 'One-round batch' };
      return line(labels[name] + ' p50 / p95 ms (n)', run => latency(run.queries?.[name], ['p50Ms', 'p95Ms']));
    }),
    line('Peak process-tree RSS MB', run => number(run.rss?.peakBytes == null ? null : run.rss.peakBytes / 1e6)),
    line('Claude signature survival', run => opaque(run.scorecard?.opaque?.signature)),
    line('Codex encrypted payload survival', run => opaque(run.scorecard?.opaque?.encrypted_content)),
    line('CJK session recall / precision @10', run => {
      const cjk = run.scorecard?.cjk;
      return cjk ? ratio(cjk.correct, cjk.expected) + ' / ' + ratio(cjk.correct, cjk.returned) : dash;
    }),
    line('18 harness root checks, ms', run => number(run.scorecard?.harness?.durationMs)),
    line('Live discovery (USL) / indexed inventory (Obelisk), ms', run => number(run.scorecard?.harness?.nativeMs)),
    line('Indexed provider overview, ms', run => number(run.scorecard?.harness?.indexedOverviewMs)),
    '',
  ];
  for (const { name, run } of rows) {
    if (run.cold?.coverageUnit) lines.push('- ' + name + ' · ' + clean(run.cold.coverageUnit));
    for (const metric of metricNames) {
      const mode = run.queries?.[metric]?.mode;
      if (mode) lines.push('- ' + name + ' · ' + metric + ' · ' + clean(mode));
    }
    for (const issue of run.issues ?? []) lines.push('- ' + name + ' · ' + clean(issue.phase) + ' · ' + clean(issue.message));
  }
  if (rows.some(({ run }) => run.issues?.length)) lines.push('');
  return lines;
}

export function renderMarkdown(result) {
  const lines = [
    '# USL / SESDB vs Obelisk · Head-to-head v2', '',
    'Started ' + result.startedAt + ' UTC · Seed ' + result.seed + ' · ' + clean(result.machine.cpu) + ' · '
      + clean(result.machine.platform) + '/' + clean(result.machine.arch) + ' · Node ' + clean(result.machine.node) + '.', '',
    'Cold runs start with empty engine state and warm OS filesystem caches. Query results include the public '
      + 'HTTP boundary to both local engines. Storage is measured after rebuild, '
      + 'before the append series. RSS is a sampled process-tree peak. ' +
      'The 18-root probe measures filesystem discovery common to both products. Native inventory is recorded independently.',
    '',
    ...result.scales.flatMap(scale => metricLines(scale)),
  ];
  for (const issue of result.provenanceIssues ?? []) {
    lines.push('- Executable provenance · ' + clean(issue.binary) + ' · ' + clean(issue.message), '');
  }
  if (result.frozenBaseline) {
    const frozen = result.frozenBaseline;
    lines.push('### Frozen Obelisk baseline', '',
      'Historical product comparison at `' + frozen.revision + '` (' + frozen.frozenAt + ', I0 ' + frozen.gate + '). '
      + 'Source `' + frozen.path + '`. Historical measurements do not participate in the v2 comparison.', '',
      '| Provider | Obelisk | SESDB adapter | SESDB conversion |', '| --- | --- | --- | --- |',
      ...frozen.providers.map(row => '| ' + [row.id, row.obelisk, row.sesdbAdapter, row.sesdbConversion].map(clean).join(' | ') + ' |'),
      '', '| I0 journey | Obelisk | SESDB |', '| --- | --- | --- |',
      ...frozen.journeys.map(row => '| ' + [row.id, row.obelisk, row.sesdb].map(clean).join(' | ')), '');
    if (frozen.history) {
      const history = frozen.history;
      lines.push('I0 timings use the separate Pi-only corpus and host record in `' + history.path + '`.', '',
        '| I0 sessions | Cold ms | Append p95 ms | Observed sidecar bytes |', '| ---: | ---: | ---: | ---: |',
        ...history.runs.map(run => '| ' + [run.sessions, number(run.coldIndexMs),
          number(run.appendToSearch?.p95Ms), bytes(run.sidecarBytes)].join(' | ') + ' |'), '');
    }
    lines.push('After setting `USL_DAEMON`, run the published CLI and both engines in an isolated prefix.', '',
      '```sh', installation, '```', '');
  }
  return lines.join('\n') + '\n';
}

export function writeReport(directory, name, result) {
  mkdirSync(directory, { recursive: true });
  const files = [['json', JSON.stringify(result, null, 2) + '\n'], ['md', renderMarkdown(result)]];
  for (const [extension, body] of files) {
    const path = join(directory, name + '.' + extension);
    const temp = path + '.tmp';
    writeFileSync(temp, body);
    renameSync(temp, path);
  }
}
