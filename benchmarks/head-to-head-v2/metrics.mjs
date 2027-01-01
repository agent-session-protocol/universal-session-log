import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, createReadStream, lstatSync, readdirSync, statfsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const operationTimeout = 1_800_000;
export const warmups = 3;
export const repetitions = 30;
export const appendRepetitions = 50;
export const pollMs = 25;

export const machine = () => ({ platform: platform(), release: release(), arch: arch(),
  cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem(), node: process.version });

export function summarize(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return { samples: sorted.length, p50Ms: percentile(0.50), p95Ms: percentile(0.95),
    p99Ms: percentile(0.99), samplesMs };
}

export async function time(work) {
  const start = performance.now();
  const value = await work();
  return { durationMs: performance.now() - start, value };
}

function descendantRss(table, roots) {
  const children = new Map();
  const rss = new Map();
  for (const line of table.trim().split('\n')) {
    const [pid, parent, kib] = line.trim().split(/\s+/).map(Number);
    if (!pid || !Number.isFinite(kib)) continue;
    const group = children.get(parent) ?? [];
    group.push(pid);
    children.set(parent, group);
    rss.set(pid, kib);
  }
  const visited = new Set();
  const pending = [...roots];
  let bytes = 0;
  for (let index = 0; index < pending.length; index++) {
    const pid = pending[index];
    if (visited.has(pid)) continue;
    visited.add(pid);
    bytes += (rss.get(pid) ?? 0) * 1024;
    pending.push(...(children.get(pid) ?? []));
  }
  return bytes;
}

export function rssSampler(intervalMs = 25) {
  const roots = new Set();
  const stats = { intervalMs, peakBytes: null, samples: 0, errors: 0 };
  let inFlight;
  function sample() {
    if (inFlight || roots.size === 0) return;
    const pids = [...roots];
    inFlight = exec('ps', ['-axo', 'pid=,ppid=,rss='], { timeout: 2000, maxBuffer: 2 * 1024 * 1024 }).then(
      ({ stdout }) => {
        const bytes = descendantRss(stdout, pids);
        if (bytes > 0) {
          stats.peakBytes = Math.max(stats.peakBytes ?? 0, bytes);
          stats.samples++;
        }
      }, () => { stats.errors++; },
    ).finally(() => { inFlight = undefined; });
  }
  const timer = setInterval(sample, intervalMs);
  return {
    add(pid) { if (pid) { roots.add(pid); sample(); } },
    remove(pid) { roots.delete(pid); },
    read() { return { ...stats }; },
    async stop() { clearInterval(timer); await inFlight; return { ...stats }; },
  };
}

export function diskGuard(path, hostSignal, reserveBytes = 1024 ** 3) {
  const controller = new AbortController();
  let minimumAvailableBytes = Infinity;
  function check() {
    try {
      const volume = statfsSync(path);
      const available = volume.bsize * volume.bavail;
      minimumAvailableBytes = Math.min(minimumAvailableBytes, available);
      if (available < reserveBytes) {
        controller.abort(new Error('Temporary volume available bytes fell below the reserve (' + available + ' / ' + reserveBytes + ')'));
      }
    } catch (error) {
      controller.abort(error);
    }
  }
  check();
  const timer = setInterval(check, 250);
  return {
    signal: AbortSignal.any([hostSignal, controller.signal]),
    stop() {
      clearInterval(timer);
      return { reserveBytes, minimumAvailableBytes: Number.isFinite(minimumAvailableBytes) ? minimumAvailableBytes : null,
        reserveBreached: controller.signal.aborted };
    },
  };
}

export function childEnvironment(home, uslHome, daemonPath) {
  const path = (process.env.PATH ?? '').split(delimiter).filter(part => isAbsolute(part)).join(delimiter);
  const env = {
    PATH: path || '/usr/bin:/bin',
    HOME: home, USERPROFILE: home, TMPDIR: join(home, 'tmp'), TMP: join(home, 'tmp'), TEMP: join(home, 'tmp'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local/state'),
    TZ: 'UTC', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
  };
  if (uslHome) env.SESDB_HOME = uslHome;
  if (daemonPath) env.SESDB_DAEMON = daemonPath;
  return env;
}

export function executable(input) {
  if (!input) return null;
  const paths = input.includes('/') ? [resolve(input)]
    : (process.env.PATH ?? '').split(delimiter).filter(part => isAbsolute(part)).map(part => join(part, input));
  for (const path of paths) {
    try {
      accessSync(path, constants.X_OK);
      if (!lstatSync(path).isDirectory()) return path;
    } catch { /* Continue searching PATH. */ }
  }
  return null;
}

export async function binaryFingerprint(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function startChild(path, args, { cwd, env, sampler }) {
  const js = /\.[cm]?js$/.test(path);
  const child = spawn(js ? process.execPath : path, js ? [path, ...args] : args, {
    detached: true, cwd, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const limit = 32 * 1024 * 1024;
  const buffers = { stdout: [], stderr: [] };
  let bytes = 0;
  let failure;
  function stop(signal = 'SIGTERM') {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  sampler?.add(child.pid);
  for (const stream of ['stdout', 'stderr']) {
    child[stream].on('data', chunk => {
      bytes += chunk.length;
      if (bytes <= limit) buffers[stream].push(chunk);
      else if (!failure) { failure = 'process output exceeded 32 MiB'; stop('SIGKILL'); }
    });
  }
  child.once('error', error => { failure = error.message; });
  const done = new Promise(resolveClose => {
    child.once('close', (code, signal) => {
      sampler?.remove(child.pid);
      resolveClose({ code, signal, failure,
        stdout: Buffer.concat(buffers.stdout).toString(), stderr: Buffer.concat(buffers.stderr).toString() });
    });
  });
  return { child, done, stop };
}

export async function stopChild(process) {
  process.stop();
  const timer = setTimeout(() => process.stop('SIGKILL'), 2000);
  try { return await process.done; } finally { clearTimeout(timer); }
}

export async function runChild(path, args, { signal, timeoutMs = operationTimeout, ...options }) {
  signal?.throwIfAborted();
  const running = startChild(path, args, options);
  const abort = () => running.stop('SIGKILL');
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    const result = await running.done;
    signal?.throwIfAborted();
    if (result.failure || result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim().slice(0, 500);
      throw new Error(args.slice(0, 3).join(' ') + ' failed (' + (result.failure ?? result.signal ?? result.code)
        + ') ' + detail);
    }
    return result;
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
  }
}

// Count each regular file once per engine, even across component roots.
// Keep the bytes attributable to additional hardlink names for path-based comparisons.
export function usage(path, seen = new Set()) {
  let stat;
  try { stat = lstatSync(path, { bigint: true }); } catch (error) {
    if (error.code === 'ENOENT') return sumUsage([]);
    throw error;
  }
  if (stat.isDirectory()) return sumUsage(readdirSync(path).map(name => usage(join(path, name), seen)));
  if (!stat.isFile()) return sumUsage([]);
  const bytes = Number(stat.size);
  const allocatedBytes = Number(stat.blocks) * 512;
  if (stat.nlink > 1n) {
    const identity = stat.dev + ':' + stat.ino;
    if (seen.has(identity)) {
      return { ...sumUsage([]), hardlinkAliases: 1, aliasBytes: bytes, aliasAllocatedBytes: allocatedBytes };
    }
    seen.add(identity);
  }
  return { ...sumUsage([]), bytes, allocatedBytes, files: 1 };
}

export function sumUsage(parts) {
  const total = { bytes: 0, allocatedBytes: 0, files: 0, hardlinkAliases: 0, aliasBytes: 0, aliasAllocatedBytes: 0 };
  for (const part of parts) {
    for (const key of Object.keys(total)) total[key] += part[key] ?? 0;
  }
  return total;
}

export const sqliteUsage = (base, seen = new Set()) =>
  sumUsage(['', '-wal', '-shm', '-journal'].map(suffix => usage(base + suffix, seen)));

export function storage(parts, rawBytes) {
  const total = sumUsage(Object.values(parts));
  if (!total.files || !total.bytes) throw new Error('No measured database files were found');
  return { parts, total, rawBytes, rawToStoredRatio: rawBytes / total.bytes };
}

export async function until(read, ready, { signal, timeoutMs = 30_000, intervalMs = pollMs } = {}) {
  const deadline = performance.now() + timeoutMs;
  do {
    signal?.throwIfAborted();
    const left = Math.max(1, Math.ceil(deadline - performance.now()));
    const value = await read(left);
    if (ready(value)) return value;
    if (performance.now() < deadline) await sleep(intervalMs, undefined, { signal });
  } while (performance.now() < deadline);
  throw new Error('Readiness timed out after ' + timeoutMs + ' ms');
}
