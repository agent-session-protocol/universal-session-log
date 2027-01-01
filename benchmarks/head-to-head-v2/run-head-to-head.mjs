#!/usr/bin/env node
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { activateCorpus, createObelisk, createUsl, hitId, searchTerm } from './engines.mjs';
import { appendProbe, cjkTerms, corpusSummary, generateCorpus, parseArgs, parseScales, parseSeed, providers } from './generate-corpus.mjs';
import { appendRepetitions, binaryFingerprint, diskGuard, executable, machine, pollMs, repetitions, rssSampler, summarize, time, until, warmups } from './metrics.mjs';
import { installCommand, loadFrozenBaseline, metricNames, writeReport } from './report.mjs';

const fidelityMethods = {
  usl: 'byte-verified native JSONL evidence restored from the persisted log through /evidence/:seq',
  obelisk: 'local-profile USF export of a verified self-contained session',
};

function checkedBinary(input, fallback) {
  const path = executable(input ?? fallback);
  if (input && !path) throw new Error('Binary could not be resolved or executed: ' + input);
  return path;
}

function completeness(counts, expected) {
  if (!counts || Object.keys(counts).length !== providers.length || providers.some(p => counts[p] !== expected[p])) {
    throw new Error('Indexed provider counts differ from the corpus (' + JSON.stringify(counts) + ')');
  }
}

async function scoreCjk(engine, corpus) {
  const terms = [];
  for (const term of cjkTerms) {
    const ground = corpus.cjk[term];
    const truth = new Map(await Promise.all(ground.map(async row => [await engine.indexId(row.nativeId), row])));
    const found = new Set((await engine.query('cjk', term)).map(hitId));
    if (found.has(undefined)) throw new Error('CJK search response lacks session identifiers');
    const correct = [...found].filter(id => truth.has(id));
    const embedded = ground.filter(row => row.embedded).length;
    terms.push({ term, correct: correct.length, expected: ground.length, returned: found.size,
      embeddedCorrect: correct.filter(id => truth.get(id).embedded).length, embeddedExpected: embedded });
  }
  const total = key => terms.reduce((acc, term) => acc + term[key], 0);
  const counts = Object.fromEntries(['correct', 'expected', 'returned', 'embeddedCorrect', 'embeddedExpected'].map(key => [key, total(key)]));
  return { ...counts, recall: counts.correct / counts.expected,
    precision: counts.returned ? counts.correct / counts.returned : null, terms };
}

async function scoreOpaque(engine, corpus, product, signal) {
  const fields = {};
  for (const sample of corpus.samples) {
    signal.throwIfAborted();
    const result = fields[sample.field] ??= { expected: 0, attempted: 0, preserved: 0, missing: 0, errors: [] };
    result.expected++;
    try {
      const present = await engine.readOpaque(sample);
      result.attempted++;
      if (present) result.preserved++;
      else result.missing++;
    } catch (error) {
      signal.throwIfAborted();
      result.errors.push({ nativeId: sample.nativeId, message: error.message });
    }
  }
  for (const result of Object.values(fields)) {
    result.survivalRate = result.attempted ? result.preserved / result.attempted : null;
  }
  return { method: fidelityMethods[product], ...fields };
}

async function timedQuery(engine, name) {
  const observed = [];
  let nonempty = 0;
  for (let i = -warmups; i < repetitions; i++) {
    const trial = await time(() => engine.query(name, searchTerm(name, (i + cjkTerms.length) % cjkTerms.length)));
    const count = Array.isArray(trial.value) ? trial.value.length : trial.value?.count;
    if (!Number.isInteger(count)) throw new Error('Unexpected query result shape');
    if (i >= 0) {
      observed.push(trial.durationMs);
      if (count > 0) nonempty++;
    }
  }
  if (name !== 'cjk' && nonempty !== repetitions) {
    throw new Error('Only ' + nonempty + '/' + repetitions + ' measured queries produced evidence');
  }
  return { ...summarize(observed), nonempty, warmups, mode: engine.queryModes[name] };
}

async function runEngine(product, binaries, count, seed, hostSignal, reserveBytes) {
  const home = mkdtempSync(join(tmpdir(), 'usl-h2h-v2-'));
  const guard = diskGuard(home, hostSignal, reserveBytes);
  const { signal } = guard;
  const staging = join(home, 'incoming');
  const sampler = rssSampler();
  const run = { status: 'running', queries: {}, scorecard: {}, issues: [] };
  let engine;
  let corpus;
  let phase = 'startup';
  async function attempt(name, task) {
    signal.throwIfAborted();
    phase = name;
    process.stderr.write('[' + product + ' ' + count + '] ' + name + '\n');
    try { return await task(); } catch (error) {
      signal.throwIfAborted();
      run.issues.push({ phase: name, message: error.message });
      return undefined;
    }
  }
  try {
    signal.throwIfAborted();
    mkdirSync(join(home, 'tmp'));
    corpus = generateCorpus(staging, count, seed);
    const livePaths = { ...corpus.appendTarget, path: join(home, corpus.appendTarget.path.slice(staging.length + 1)) };
    engine = await (product === 'usl' ? createUsl : createObelisk)({ home, ...binaries, sampler, signal });
    run.version = engine.version;
    const activate = () => activateCorpus(staging, home, renameSync);
    const cold = await attempt('cold index', async () => {
      const trial = await time(() => engine.cold(activate));
      const observed = engine.verifyCold ? await engine.verifyCold() : trial.value;
      completeness(observed.indexedSources, corpus.counts);
      return { durationMs: trial.durationMs, sessionsPerSecond: count * 1000 / trial.durationMs, ...observed };
    });
    if (cold) {
      run.cold = cold;
      const rebuild = await attempt('full rebuild', async () => {
        const trial = await time(() => engine.rebuild());
        if (engine.verifyCold) completeness((await engine.verifyCold()).indexedSources, corpus.counts);
        return { durationMs: trial.durationMs, ...trial.value };
      });
      if (rebuild) run.rebuild = rebuild;
      run.storage = await attempt('storage', () => engine.storage(corpus.bytes));
      if (await attempt('query preparation', async () => { await engine.prepareQueries(corpus); return true; })) {
        for (const name of metricNames) {
          run.queries[name] = await attempt(name, () => timedQuery(engine, name));
        }
        run.scorecard.cjk = await attempt('CJK recall', () => scoreCjk(engine, corpus));
        run.scorecard.opaque = await attempt('opaque payload survival', () => scoreOpaque(engine, corpus, product, signal));
        for (const field of ['signature', 'encrypted_content']) {
          const result = run.scorecard.opaque?.[field];
          if (result?.errors.length) run.issues.push({ phase: field, message: result.errors.length + ' indeterminate fidelity trials' });
        }
      }
      run.scorecard.harness = await attempt('18 harness discovery', () => engine.discover());
      await attempt('50 append-to-search trials', async () => {
        if (product === 'obelisk' && !run.queries.english) throw new Error('Foreground search surface did not become usable');
        const samples = [];
        const failures = [];
        for (let i = 0; i < appendRepetitions; i++) {
          signal.throwIfAborted();
          const start = performance.now();
          const term = appendProbe(livePaths, i);
          try {
            await until(remaining => engine.appendVisible(term, remaining), Boolean, { signal, intervalMs: pollMs });
            samples.push(performance.now() - start);
          } catch (error) {
            signal.throwIfAborted();
            failures.push({ index: i + 1, message: error.message });
          }
        }
        run.append = { ...summarize(samples), attempted: appendRepetitions, failures,
          pollMs, timeoutMs: 30_000, mode: product === 'usl' ? 'daemon watcher' : 'Obelisk foreground local watcher' };
        if (failures.length) throw new Error(failures.length + ' append trials failed to surface the exact marker');
      });
    }
  } catch (error) {
    run.issues.push({ phase, message: error.message });
  } finally {
    try { await engine?.close(); } catch (error) { run.issues.push({ phase: 'cleanup', message: error.message }); }
    run.disk = guard.stop();
    try { run.rss = await sampler.stop(); } finally { rmSync(home, { recursive: true, force: true }); }
  }
  if (run.rss.peakBytes === null) run.issues.push({ phase: 'RSS', message: 'No live process-tree sample was observed' });
  run.status = run.issues.length ? 'partial' : 'measured';
  return { corpus: corpus && corpusSummary(corpus), run };
}

async function main() {
  const args = parseArgs(process.argv.slice(2), ['--help', '--scales', '--seed', '--usl-daemon', '--usl-cli', '--obelisk-cli', '--engine', '--min-free-mib', '--output-dir']);
  if (args['--help']) {
    console.log('node run-head-to-head.mjs [--usl-daemon <binary>] [--usl-cli <cli>] [--obelisk-cli <binary>]\n'
      + '  [--scales 100,1000,10000] [--seed 20261230] [--engine both|usl|obelisk] [--min-free-mib 1024] [--output-dir results]');
    return;
  }
  const scales = parseScales(args['--scales']);
  const selection = args['--engine'] ?? 'both';
  if (!['both', 'usl', 'obelisk'].includes(selection)) throw new Error('--engine must be both, usl, or obelisk');
  const seed = parseSeed(args['--seed']);
  const reserveMiB = Number(args['--min-free-mib'] ?? '1024');
  if (!Number.isSafeInteger(reserveMiB) || reserveMiB < 1 || reserveMiB > 1_000_000) {
    throw new Error('--min-free-mib must be an integer from 1 to 1000000');
  }
  const reserveBytes = reserveMiB * 1024 ** 2;
  const daemon = selection === 'obelisk' ? null : checkedBinary(args['--usl-daemon'] ?? process.env.SESDB_DAEMON, 'sesdbd');
  const uslCli = selection === 'obelisk' ? null : checkedBinary(args['--usl-cli'], null);
  const obeliskCli = selection === 'usl' ? null : checkedBinary(args['--obelisk-cli'], 'obelisk');
  if (uslCli && !daemon) throw new Error('--usl-cli requires an existing daemon supplied via --usl-daemon or PATH');
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error('Benchmark interrupted'));
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  const startedAt = new Date().toISOString();
  const name = startedAt.replaceAll(':', '-') + '-' + randomUUID().slice(0, 8);
  const destination = resolve(args['--output-dir'] ?? 'results');
  const binary = async path => path ? { name: path.split('/').at(-1), sha256: await binaryFingerprint(path) } : null;
  const result = { schemaVersion: 'usl.head-to-head/v2', startedAt, seed, machine: machine(),
    binaries: { uslDaemon: await binary(daemon), uslCli: await binary(uslCli), obeliskCli: await binary(obeliskCli) },
    methodology: { appendRepetitions, repetitions, warmups, reserveBytes, order: 'alternating serial runs by scale',
      cold: 'empty engine state, already-started USL daemon, no OS page-cache purge',
      query: 'wall-clock authenticated HTTP against each engine’s local daemon',
      storage: 'post-rebuild and pre-append logical bytes and allocated filesystem blocks per unique device/inode, with alias totals',
      opaque: 'stratified first ten sessions per field and provider; literal field matches on exported/restored records',
    },
    state: 'running', requestedScales: scales, selectedEngine: selection, scales: [],
    frozenBaseline: obeliskCli || selection === 'usl' ? null : loadFrozenBaseline() };
  if (!obeliskCli && selection !== 'usl') process.stderr.write('Obelisk CLI unavailable. Comparing the repository’s frozen I0 evidence.\n' + installCommand + '\n');
  if (!daemon && selection !== 'obelisk') process.stderr.write('USL daemon unavailable. Supply a prebuilt daemon with --usl-daemon.\n');
  for (const [index, sessions] of scales.entries()) {
    if (controller.signal.aborted) break;
    const scale = { sessions, corpus: null, engines: {} };
    result.scales.push(scale);
    const order = index % 2 === 0 ? ['usl', 'obelisk'] : ['obelisk', 'usl'];
    for (const product of order) {
      if (controller.signal.aborted) break;
      if (selection !== 'both' && selection !== product) {
        scale.engines[product] = { status: 'unavailable', reason: 'Engine not selected' };
        continue;
      }
      const binaries = product === 'usl' ? { daemon, cli: uslCli } : { cli: obeliskCli };
      const available = product === 'usl' ? daemon : obeliskCli;
      if (!available) {
        scale.engines[product] = { status: 'unavailable', reason: product === 'usl' ? 'No prebuilt daemon selected' : 'Frozen baseline only' };
        continue;
      }
      const measured = await runEngine(product, binaries, sessions, seed, controller.signal, reserveBytes);
      scale.engines[product] = measured.run;
      if (scale.corpus && measured.corpus && scale.corpus.sha256 !== measured.corpus.sha256) {
        throw new Error('Same-scale corpora differ across engines');
      }
      scale.corpus ??= measured.corpus;
      writeReport(destination, name, result);
    }
  }
  result.finishedAt = new Date().toISOString();
  const paths = { uslDaemon: daemon, uslCli, obeliskCli };
  result.provenanceIssues = [];
  for (const [key, path] of Object.entries(paths)) {
    if (!path) continue;
    try {
      if (await binaryFingerprint(path) !== result.binaries[key].sha256) {
        throw new Error('Executable changed during the run');
      }
    } catch (error) {
      result.provenanceIssues.push({ binary: key, message: error.message });
    }
  }
  const partial = result.provenanceIssues.length > 0 || result.scales.some(scale => Object.values(scale.engines).some(run => run.status === 'partial'));
  const complete = selection === 'both' ? daemon && obeliskCli : daemon || obeliskCli;
  result.state = controller.signal.aborted ? 'interrupted' : partial ? 'partial' : complete ? 'measured' : 'fallback';
  writeReport(destination, name, result);
  console.log(join(destination, name + '.json') + '\n' + join(destination, name + '.md'));
  if (partial || controller.signal.aborted) process.exitCode = 1;
}

await main();
