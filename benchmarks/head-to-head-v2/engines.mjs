import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { caseToken, cjkTerms, englishTerm, providers, roots, targetFile } from './generate-corpus.mjs';
import { childEnvironment, operationTimeout, runChild, sqliteUsage, startChild, stopChild, storage, time, until, usage } from './metrics.mjs';

const queryLimit = 10;
const failuresLimit = 30;
const queryModes = {
  english: 'native full-text query, limit 10',
  cjk: 'native full-text query, rotating four 2/3-character terms, limit 10',
};
const literal = text => "'" + text.replaceAll("'", "''") + "'";
const sum = numbers => numbers.reduce((total, n) => total + n, 0);

function bucketFailures(rows) {
  const result = {};
  for (const { provider, tool } of rows) {
    const key = provider + '/' + tool;
    result[key] = (result[key] ?? 0) + 1;
  }
  return { count: rows.length, groups: result };
}

function nodesMatching(value, test) {
  if (value === null || typeof value !== 'object') return false;
  return test(value) || Object.values(value).some(child => nodesMatching(child, test));
}

function byteExactField(obj, field, want) {
  return nodesMatching(obj, node => Object.hasOwn(node, field) && node[field] === want);
}

function editInput(node) {
  const args = node.arguments ?? node.input;
  const input = args?.path ?? args?.file_path;
  return input === targetFile || (typeof args === 'string' && args.includes('*** Update File: ' + targetFile))
    || (typeof node.input_json === 'string' && node.input_json.includes(targetFile));
}

function markedFailure(node) {
  return [node.content, node.text, node.output].some(value =>
    typeof value === 'string' && value.startsWith('Exit code 1\n'));
}

export function localHarnessProbe(home) {
  const candidates = {
    pi: roots.pi, claude: roots.claude, codex: roots.codex, kimi: '.kimi-code/sessions', deepseek: '.dsh/sessions',
    opencode: '.local/share/opencode', copilot: '.copilot/session-state', hermes: '.hermes/state.db', kiro: '.kiro',
    omp: '.omp/agent/sessions', zcode: '.zcode', cursor: '.cursor/projects', gemini: '.gemini/tmp',
    antigravity: '.gemini/antigravity', aider: '.aider.chat.history.md', crush: '.local/share/crush',
    goose: '.local/share/goose/sessions', cline: '.cline',
  };
  const start = performance.now();
  const present = [];
  for (const [name, path] of Object.entries(candidates)) {
    try { lstatSync(join(home, path)); present.push(name); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { durationMs: performance.now() - start, candidates: Object.keys(candidates), present,
    method: 'isolated filesystem root presence only; engine-native evidence is recorded separately' };
}

export async function createUsl({ home, daemon, cli, sampler, signal }) {
  const stateHome = join(home, '.sesdb');
  const env = childEnvironment(home, stateHome, daemon);
  const invocation = { cwd: home, env, sampler, signal };
  const service = startChild(daemon, [], invocation);
  let descriptor;
  async function api(path, payload, timeoutMs = operationTimeout) {
    const response = await fetch(new URL(path, descriptor.baseUrl), {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + descriptor.token, 'content-type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    const raw = await response.text();
    if (!response.ok) {
      const error = new Error(path.split('?')[0] + ' HTTP ' + response.status + ' ' + raw.slice(0, 350));
      error.status = response.status;
      throw error;
    }
    return JSON.parse(raw);
  }
  const sql = statement => api('/v1/sql/query', { sql: statement });
  const search = async (term, limit = queryLimit, timeout) => {
    const result = await api('/search?' + new URLSearchParams({ q: term, limit }), undefined, timeout);
    if (!Array.isArray(result.items)) throw new Error('Invalid SESDB search result');
    return result.items;
  };
  const canonicalIds = new Map();
  async function indexId(nativeId) {
    if (!canonicalIds.has(nativeId)) {
      const term = caseToken(nativeId);
      const hits = await search(term, 3);
      for (const hit of hits) {
        const session = await api('/sessions/' + encodeURIComponent(hit.sessionId));
        if (session.nativeSessionId === nativeId) {
          canonicalIds.set(nativeId, hit.sessionId);
          break;
        }
      }
      if (!canonicalIds.has(nativeId)) throw new Error('Native session was not found through its unique corpus marker');
    }
    return canonicalIds.get(nativeId);
  }
  async function waitCurrent(timeoutMs = operationTimeout, newGeneration) {
    return until(left => api('/index/status', undefined, left), result => {
      if (result.degraded) throw new Error('SESDB index is degraded');
      return !result.indexing && !result.rebuilding && result.builtThroughSeq === result.asOfSeq
        && (newGeneration === undefined || result.generation !== newGeneration);
    }, { signal, timeoutMs });
  }
  let capabilities;
  let legacyProviders = false;
  let cliChecked = false;
  try {
    descriptor = await until(async () => {
      if (service.child.exitCode !== null || service.child.signalCode !== null || !service.child.pid) {
        const result = await service.done;
        throw new Error('USL daemon exited during startup ' + (result.stderr.trim().slice(0, 500) || result.failure || result.code));
      }
      try { return JSON.parse(readFileSync(join(stateHome, 'run/daemon.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
    }, value => Boolean(value?.baseUrl && value?.token), { signal });
    const endpoint = new URL(descriptor.baseUrl);
    if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname)
      || endpoint.username || endpoint.password) throw new Error('Refusing a daemon descriptor outside the isolated loopback runtime');
    capabilities = await api('/capabilities');
    if (cli) {
      const result = await runChild(cli, ['capabilities'], invocation);
      const body = JSON.parse(result.stdout);
      if (body.apiVersion !== capabilities.apiVersion || !Array.isArray(body.providers)) {
        throw new Error('USL CLI did not return matching daemon capabilities');
      }
      cliChecked = true;
    }
    const paths = Object.fromEntries(providers.map(provider => [provider, [join(home, roots[provider])]]));
    for (const [root] of Object.values(paths)) mkdirSync(root, { recursive: true });
    try {
      await api('/v1/providers/enable-batch', { mode: 'explicit', providers, roots: paths, reconcile: false });
    } catch (error) {
      if (error.status !== 404) throw error;
      legacyProviders = true;
      for (const provider of providers) await api('/providers/' + provider + '/enable', { root: paths[provider][0] });
    }
  } catch (error) {
    await stopChild(service);
    throw error;
  }

  let counts;
  let eventJoin;
  let schema;
  let mode;
  const legacy = new Set();
  async function native(name, route, request, fallback, label) {
    if (!legacy.has(name)) {
      try { return await api(route, request); }
      catch (error) {
        if (error.status !== 404) throw error;
        legacy.add(name);
        mode[name] = '404 fallback: ' + label;
      }
    }
    return fallback();
  }
  const batch = () => sql(`SELECT
    (SELECT count(*) FROM sessions WHERE active=1) AS sessions,
    (SELECT count(*) FROM events WHERE active=1) AS records,
    (SELECT max(last_updated_at) FROM sessions WHERE active=1) AS latest_ms`).then(result => result.rows[0]);

  return {
    version: { api: capabilities.apiVersion, protocol: capabilities.rpcVersion, cliChecked },
    async cold(activate) {
      activate();
      if (!legacyProviders) {
        const result = await api('/index/reconcile', {});
        if (result.degraded || result.errors?.length || !Number.isInteger(result.sources)) {
          throw new Error('Global reconcile failed: ' + JSON.stringify(result.errors));
        }
        counts = result.indexedSources;
        if (!counts) {
          const { sources } = await api('/providers/discover');
          counts = Object.fromEntries(providers.map(p => [p, sources.filter(item => item.provider === p).length]));
        }
        if (result.sources !== sum(Object.values(counts))) throw new Error('Reconciled source count mismatch');
        const status = await waitCurrent();
        return { indexedSources: counts, coverageUnit: 'source files, one POST /index/reconcile',
          commitBatches: result.commitBatches, indexGeneration: status.generation };
      }
      counts = {};
      for (const provider of providers) {
        const result = await api('/providers/' + provider + '/reconcile', {});
        if (result.degraded || result.errors?.length || !Number.isInteger(result.sources)) {
          throw new Error('Reconcile did not succeed for ' + provider);
        }
        counts[provider] = result.sources;
      }
      const status = await waitCurrent();
      return { indexedSources: counts, coverageUnit: 'legacy per-provider reconcile', indexGeneration: status.generation };
    },
    async rebuild() {
      const before = await waitCurrent();
      await api('/index/rebuild', {});
      const after = await waitCurrent(operationTimeout, before.generation);
      return { generationBefore: before.generation, generationAfter: after.generation, schemaVersion: after.schemaVersion };
    },
    async prepareQueries() {
      const columns = (await sql('SELECT * FROM events LIMIT 0')).columns;
      schema = columns.includes('session_pk') ? 'session_pk' : 'session_id';
      eventJoin = 's.' + schema + ' = e.' + schema;
      const sessions = await sql('SELECT count(*) FROM sessions WHERE active=1');
      if (sessions.rows[0]?.[0] !== sum(Object.values(counts))) {
        throw new Error('Rebuilt SQL snapshot does not expose the complete reconciled corpus');
      }
      mode = { ...queryModes, fileHistory: 'POST /v1/analytics/file-history, exact tool path, up to 10 sessions',
        failures: 'POST /v1/analytics/failures, group up to 30 verified Exit code 1 tool failures',
        sql: 'POST /v1/sql/query, sessions JOIN main.events grouped by session then project',
        batch: 'POST /v1/batch, count active sessions and main.events, latest update' };
    },
    get queryModes() { return mode; },
    async query(name, term) {
      if (name === 'english' || name === 'cjk') return search(term);
      if (name === 'fileHistory') {
        const data = await native(name, '/v1/analytics/file-history', { path: targetFile, exactPath: true, limit: queryLimit },
          () => search(targetFile, 100), '/search and client-side edit AST filter');
        if (!legacy.has(name)) return data.sessions.slice(0, queryLimit);
        const rows = data;
        return rows.filter(row => nodesMatching(row.payload, node => editInput(node)
          || (typeof node.text === 'string' && node.text === 'Successfully replaced text in ' + targetFile)
          || (typeof node.output === 'string' && node.output === 'Success. Updated ' + targetFile)))
          .filter((row, index, hits) => hits.findIndex(hit => hit.sessionId === row.sessionId) === index).slice(0, queryLimit);
      }
      if (name === 'failures') {
        const data = await native(name, '/v1/analytics/failures', { limit: 60, contextWindow: 0 },
          () => search('Exit code 1', 100), '/search and client-side failure AST filter');
        if (!legacy.has(name)) return bucketFailures(data.items.filter(row => row.exitCode === 1
          && row.reason.startsWith('Exit code 1\n')).slice(0, failuresLimit)
          .map(row => ({ provider: row.provider, tool: row.toolName ?? (row.provider === 'claude' ? 'Bash' : 'exec_command') })));
        const rows = data
          .filter(row => row.type === 'tool.completed' && nodesMatching(row.payload, markedFailure)).slice(0, failuresLimit);
        return bucketFailures(rows.map(row => ({ provider: row.provider, tool: row.payload?.entry?.message?.toolName
          ?? (row.provider === 'claude' ? 'Bash' : 'exec_command') })));
      }
      if (name === 'sql') {
        // Aggregate active event rows per session first. This preserves
        // DISTINCT session counts and avoids sorting a wide row per event.
        const result = await sql(`SELECT coalesce(s.project, '') AS project,
          count(*) AS sessions, sum(e.records) AS records
          FROM sessions s JOIN (
            SELECT ${schema}, count(*) AS records FROM main.events WHERE active=1 GROUP BY ${schema}
          ) e ON ${eventJoin}
          WHERE s.active=1 GROUP BY coalesce(s.project, '') ORDER BY project`);
        if (result.truncated) throw new Error('SESDB SQL aggregation was truncated');
        return result.rows;
      }
      const queries = [
        { kind: 'sql', name: 'sessions', sql: 'SELECT count(*) FROM sessions WHERE active=1' },
        { kind: 'sql', name: 'records', sql: 'SELECT count(*) FROM main.events WHERE active=1' },
        { kind: 'sql', name: 'latest', sql: 'SELECT max(last_updated_at) FROM sessions WHERE active=1' },
      ];
      const data = await native(name, '/v1/batch', { queries }, batch, 'one /v1/sql/query with three subqueries');
      if (legacy.has(name)) return data;
      return queries.map(({ name }) => {
        const item = data.results[name];
        if (!item.ok || item.data.rows[0]?.[0] == null) throw new Error('Invalid USL batch item ' + name);
        return item.data.rows[0][0];
      });
    },
    async appendVisible(term, remainingMs) {
      const hits = await search(term, 1, remainingMs);
      return hits.some(hit => nodesMatching(hit.payload, node => typeof node.text === 'string' && node.text.startsWith(term + ' ')));
    },
    storage(rawBytes) {
      const seen = new Set();
      const indexes = join(stateHome, 'indexes');
      const result = storage({ l1: usage(join(stateHome, 'sesdb.usl'), seen),
        sesdbSqlite: sqliteUsage(join(stateHome, 'sesdb.sqlite'), seen),
        generationSidecars: usage(indexes, seen) }, rawBytes);
      result.structuredGenerations = readdirSync(join(indexes, 'structured', 'generations'))
        .filter(name => /^[0-9]+$/.test(name));
      return result;
    },
    async discover() {
      // Retain the original live filesystem discovery timer alongside
      // the indexed inventory requested by the Obelisk overview RPC.
      const native = await time(() => api('/providers/discover'));
      let overview;
      try { overview = await time(() => api('/v1/analytics/overview', {})); }
      catch (error) { if (error.status !== 404) throw error; }
      return { ...localHarnessProbe(home), nativeMs: native.durationMs,
        indexedOverviewMs: overview?.durationMs,
        indexedProviders: overview?.value.providers.map(item => item.provider),
        registeredProviders: capabilities.providers, reportedSources: native.value.sources?.length ?? null,
        methodNative: 'GET /providers/discover with adapter inventory' };
    },
    indexId,
    async readOpaque(sample) {
      const id = await indexId(sample.nativeId);
      const result = await api('/sessions/' + encodeURIComponent(id) + '/events?limit=64&history=true');
      if (!Array.isArray(result.items)) throw new Error('SESDB timeline did not return events');
      const events = result.items.filter(row => byteExactField(row.payload, sample.field, sample.value)
        || row.type === 'reasoning.created' || row.type === 'message.created');
      const seqs = new Set(events.flatMap(event => event.evidenceSeqs ?? []));
      for (const seq of seqs) {
        const evidence = await api('/evidence/' + seq);
        if (typeof evidence.rawBase64 !== 'string') throw new Error('Native evidence was missing raw bytes');
        const bytes = Buffer.from(evidence.rawBase64, 'base64');
        if (createHash('sha256').update(bytes).digest('hex') !== evidence.sha256) throw new Error('Evidence SHA-256 mismatch');
        if (byteExactField(JSON.parse(bytes.toString()), sample.field, sample.value)) return true;
      }
      return false;
    },
    async close() {
      if (!signal.aborted) await api('/daemon/stop', {}, 2000).catch(() => {});
      await stopChild(service);
    },
  };
}

export async function createObelisk({ home, cli, sampler, signal }) {
  const stateHome = join(home, '.obelisk');
  const invocation = { cwd: home, env: childEnvironment(home), sampler, signal };
  const command = (args, timeoutMs) => runChild(cli, args, { ...invocation, timeoutMs });
  let service;
  let endpoint;
  const token = randomBytes(32).toString('hex');
  async function rpc(path, body, timeoutMs = operationTimeout) {
    const response = await fetch(new URL(path, endpoint), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(path + ' HTTP ' + response.status + ' ' + String(value.error ?? '').slice(0, 300));
    return value;
  }
  async function launch(expectedSessions) {
    service = startChild(cli, ['serve', '--host', '127.0.0.1', '--port', '0', '--token', token, '--local-watch'], invocation);
    const lock = await until(() => {
      if (!service.child.pid || service.child.exitCode !== null || service.child.signalCode !== null) {
        throw new Error('Obelisk foreground server exited during startup');
      }
      try { return JSON.parse(readFileSync(join(stateHome, 'server.lock.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
    }, value => value?.base_url && value.pid === service.child.pid, { signal });
    endpoint = new URL(lock.base_url);
    if (endpoint.hostname !== '127.0.0.1' || endpoint.protocol !== 'http:' || endpoint.username || endpoint.password) {
      throw new Error('Obelisk server published a non-loopback endpoint');
    }
    const health = await rpc('/v1/health');
    if (health.ok !== true || health.session_count !== expectedSessions || health.disable_remote_query === true) {
      throw new Error('Obelisk foreground server did not open the complete benchmark index');
    }
  }
  async function json(args, timeoutMs) {
    const result = await command(args, timeoutMs);
    try { return JSON.parse(result.stdout); } catch {
      throw new Error('Obelisk did not return JSON for ' + args.slice(0, 3).join(' '));
    }
  }
  let queryNumber = 0;
  function writeQuery(body) {
    const path = join(home, 'tmp', 'query-' + queryNumber++ + '.js');
    writeFileSync(path, body, { flag: 'wx' });
    return path;
  }
  async function query(body) {
    if (!endpoint) return json(['--local', '--query', writeQuery(body)]);
    const envelope = await rpc('/v1/rpc/query', { script: body, cwd: home });
    if (envelope.ok !== true || !Object.hasOwn(envelope, 'result')) throw new Error('Invalid Obelisk query envelope');
    return envelope.result;
  }
  const queries = new Map();
  const failureScript = `const rows = await failures({limit: 60}); const groups = {};
const matches = rows.filter(row => row.result?.content?.startsWith('Exit code 1\\n')).slice(0, ${failuresLimit});
for (const row of matches) {
  const key = row.session.source + '/' + row.toolCall.name;
  groups[key] = (groups[key] ?? 0) + 1;
}
return { count: matches.length, groups };`;
  const aggregation = `SELECT coalesce(s.project_path, '') AS project,
    count(DISTINCT s.id) AS sessions, count(m.uuid) AS records
    FROM sessions s JOIN messages m ON s.id=m.session_id
    WHERE coalesce(m.visibility, 'visible') != 'inactive'
    GROUP BY coalesce(s.project_path, '') ORDER BY project`;
  const introspection = `return await sql("SELECT
    (SELECT count(*) FROM sessions) AS sessions,
    (SELECT count(*) FROM messages WHERE coalesce(visibility,'visible') != 'inactive') AS records,
    (SELECT max(ended_at) FROM sessions) AS latest_at".replace(/\\s+/g, ' '));`.replaceAll('\n', ' ');
  const find = new Map();
  const version = (await command(['--version'])).stdout.trim();
  const mode = (await command(['config', 'session-storage-mode', 'self-contained'])).stdout.trim();
  if (mode !== 'self-contained') throw new Error('Obelisk did not confirm self-contained storage mode');
  const search = (term, limit = queryLimit, timeoutMs) =>
    rpc('/v1/rpc/search', { text: term, opts: { limit, contextLimit: 0 } }, timeoutMs);
  async function sessions() {
    const rows = await query("return await sql('SELECT source, count(*) AS n FROM sessions GROUP BY source');");
    return Object.fromEntries(rows.map(row => [row.source, row.n]));
  }
  async function build() {
    const result = await json(['--local', '--build']);
    if (result.ok !== true || result.db !== join(stateHome, 'obelisk.sqlite')) {
      // macOS may canonicalize /tmp to /private/tmp.
      const resolvedHome = realpathSync(home);
      if (result.ok !== true || result.db !== join(resolvedHome, '.obelisk', 'obelisk.sqlite')) {
        throw new Error('Obelisk did not publish the isolated full index');
      }
    }
  }
  return {
    version: { cliVersion: version, storageMode: mode },
    async cold(activate) { activate(); await build(); },
    async verifyCold() { return { indexedSources: await sessions(), coverageUnit: 'indexed sessions' }; },
    async rebuild() { await build(); return { forced: true }; },
    async prepareQueries(corpus) {
      await launch(corpus.count);
      for (const [name, source] of Object.entries({
        fileHistory: 'return await fileHistory(' + JSON.stringify(targetFile) + ', {limit:10});',
        failures: failureScript,
        sql: 'return await sql(' + JSON.stringify(aggregation) + ');',
        batch: introspection,
      })) queries.set(name, source);
      const ids = new Set([...Object.values(corpus.cjk).flat().map(row => row.nativeId),
        ...corpus.samples.map(row => row.nativeId)]);
      const where = [...ids].map(id => 'instr(s.id,' + literal(id) + ')>0').join(' OR ');
      const rows = await query('return await sql(' + JSON.stringify(`SELECT s.id, u.turns_stored
        FROM sessions s LEFT JOIN usf_sessions u ON u.session_id=s.id WHERE ${where}`) + ');');
      for (const row of rows) {
        const nativeId = [...ids].find(id => row.id.includes(id));
        if (nativeId) find.set(nativeId, row);
      }
    },
    queryModes: { ...queryModes, fileHistory: 'Obelisk fileHistory() with exact absolute path',
      failures: 'Obelisk failures(), group 30 verified Exit code 1 tool failures',
      sql: 'Obelisk read-only sql() sessions JOIN messages, grouped by project',
      batch: 'three introspection subqueries in one Obelisk foreground query RPC' },
    async query(name, term) {
      if (name === 'english' || name === 'cjk') return search(term);
      return query(queries.get(name));
    },
    async appendVisible(term, remainingMs) {
      const hits = await search(term, 1, remainingMs);
      return hits.some(hit => typeof hit.message?.text === 'string' && hit.message.text.startsWith(term + ' '));
    },
    storage(rawBytes) {
      const seen = new Set();
      return storage({ obeliskSqlite: sqliteUsage(join(stateHome, 'obelisk.sqlite'), seen),
        blobs: usage(join(stateHome, 'blobs'), seen) }, rawBytes);
    },
    async discover() {
      const native = await time(() => query('return (await overview()).totals.sources;'));
      const help = (await command(['trace', 'convert', '--help'])).stdout;
      const rawFormats = help.match(/standalone provider ID\s*\(([\w,\s-]+)\)/)?.[1].split(/\s*,\s*/);
      return { ...localHarnessProbe(home), nativeMs: native.durationMs,
        indexedProviders: native.value.map(row => row.source), rawFormats: rawFormats ?? null,
        indexedOverviewMs: native.durationMs,
        methodNative: 'Obelisk overview indexed source inventory; CLI help lists standalone trace formats separately' };
    },
    async indexId(nativeId) {
      const row = find.get(nativeId);
      if (!row) throw new Error('Obelisk session mapping missing');
      return row.id;
    },
    async readOpaque(sample) {
      const row = find.get(sample.nativeId);
      if (row?.turns_stored !== 1) throw new Error('Obelisk sample could not be verified as self-contained');
      const path = join(home, 'tmp', 'export-' + sample.nativeId + '.usf.json');
      await command(['trace', 'export', '--local', '--session-id', row.id, '--profile', 'local', '--format', 'usf', '--out', path]);
      return byteExactField(JSON.parse(readFileSync(path, 'utf8')), sample.field, sample.value);
    },
    async close() { if (service) await stopChild(service); },
  };
}

export const searchTerm = (name, index) => name === 'cjk' ? cjkTerms[index % cjkTerms.length] : englishTerm;

export function hitId(hit) { return hit.sessionId ?? hit.session?.id; }

export function activateCorpus(staging, home, move) {
  for (const root of Object.values(roots)) {
    const from = join(staging, root);
    const to = join(home, root);
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) move(join(from, name), join(to, name));
  }
}
