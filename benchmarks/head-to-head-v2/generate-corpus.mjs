#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

export const providers = ['pi', 'claude', 'codex'];
export const roots = { pi: '.pi/agent/sessions', claude: '.claude/projects', codex: '.codex/sessions' };
export const cjkTerms = ['雪崩阈', '堆栈', '缺页潮', '锁争'];
export const caseToken = id => 'uslcase' + id.replaceAll('-', '');
export const englishTerm = 'backpressure';
export const targetFile = '/virtual/usl-bench/shared/src/queue/drain.ts';
const epoch = Date.UTC(2026, 11, 15);
const projectRoot = '/virtual/usl-bench';
const work = [
  ['backpressure', '队列写满时请求挂起，检查消费者唤醒是否丢失', 'The queue grows after a consumer stalls; compare streaming checkpoints.'],
  ['deadlock', '读写锁交叉持有，关注回调内二次获取', 'Trace lock acquisition ordering across the executor and retry paths.'],
  ['checkpoint', '索引水位回退，核对刷新顺序和落盘时机', 'Reproduce the stale projection after restarting a worker.'],
  ['timeout', '连接池耗尽后重试放大，检查慢请求链路', 'Inspect the pool lease and confirm the deadline reaches the transport.'],
  ['contention', '分片争用导致尾延迟，检查批量队列长度', 'Collect a queue profile and compare the distribution before the patch.'],
  ['recovery', '异常退出后读取不完整，检查日志帧边界', 'Verify truncated writes only discard the unfinished tail.'],
];

const sha = value => createHash('sha256').update(value).digest('hex');
const opaque = (key, bytes) => Buffer.concat(Array.from({ length: Math.ceil(bytes / 32) },
  (_, i) => createHash('sha256').update(key + '/' + i).digest())).subarray(0, bytes).toString('base64');
const timestamp = ms => new Date(ms).toISOString();
const jsonl = records => records.map(record => JSON.stringify(record) + '\n').join('');
function uuid(key) {
  const h = sha(key);
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-4' + h.slice(13, 16)
    + '-a' + h.slice(17, 20) + '-' + h.slice(20, 32);
}

function fixture(seed, index) {
  const key = seed + '/' + index;
  const entropy = Number.parseInt(sha(key).slice(0, 8), 16);
  const provider = providers[index % providers.length];
  const id = uuid(key);
  const start = epoch + index * 120_000;
  const cwd = projectRoot + '/service-' + (entropy % 16);
  const [topic, zh, en] = work[entropy % work.length];
  const term = cjkTerms[Math.floor(index / 3)];
  const text = (term ? (index % 2 ? '诊断' + term + '告警。' : '检索 ' + term + ' 标注。') + ' ' : '')
    + topic + ' / ' + zh + '。 ' + en + ' Correlation ID ' + caseToken(id) + '.';
  const file = index % 5 === 0 ? targetFile : 'src/worker/shard-' + (entropy % 48) + '.ts';
  const callId = 'call_' + id.slice(0, 8);
  const failure = index % 4 !== 3;
  const output = failure ? 'Exit code 1\nFAIL queue.test.ts › drains after cancellation\n'
    + 'AssertionError: expected pending workers to reach 0, got ' + (2 + entropy % 8)
    + '\n    at verifyDrain (src/worker/queue.test.ts:81:15)' : 'Exit code 0\nPASS queue.test.ts (12 tests)';
  const patch = '*** Begin Patch\n*** Update File: ' + file + '\n@@\n'
    + '-    pending.push(task);\n+    if (!closed) pending.push(task);\n*** End Patch';
  const signature = opaque(key + '/signature', 180 + entropy % 80);
  const encrypted = opaque(key + '/encrypted', 768 + entropy % 320);
  const detail = '负载采样 ' + (80 + entropy % 65) + ' req/s；比较重试队列、锁持有时间和消费水位。'
    + ' Keep the existing exit path until the assertion and projected state agree.';
  return { key, provider, id, start, cwd, text, term, file, callId, failure, output, patch, signature, encrypted,
    detail, followups: 1 + entropy % 4, image: index % 10 === 0 };
}

// One valid, tiny inline PNG, placed in occasional Pi and Claude user blocks.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1sAAAAASUVORK5CYII=';
const block = text => ({ type: 'text', text });
const tokenUsage = { input: 368, output: 96, cacheRead: 128, cacheWrite: 0, totalTokens: 592 };
const piId = n => (n + 1).toString(16).padStart(8, '0');
const piMessage = (role, content, ms, extra = {}) => ({ role, content, timestamp: ms, ...extra });

function pi(f) {
  const lines = [{ type: 'session', version: 3, id: f.id, timestamp: timestamp(f.start), cwd: f.cwd }];
  function put(type, data, parent = lines.length - 2) {
    const index = lines.length - 1;
    const ms = f.start + index * 1000;
    lines.push({ type, id: piId(index), parentId: parent < 0 ? null : piId(parent),
      timestamp: timestamp(ms), ...data });
  }
  const msg = (role, content, extra, parent) => put('message',
    { message: piMessage(role, content, f.start + (lines.length - 1) * 1000, extra) }, parent);
  const assistant = { api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4-6',
    usage: tokenUsage, stopReason: 'toolUse' };
  put('model_change', { provider: 'anthropic', modelId: assistant.model });
  put('thinking_level_change', { thinkingLevel: 'high' });
  const user = [block(f.text)];
  if (f.image) user.push({ type: 'image', mimeType: 'image/png', data: png });
  msg('user', user);
  msg('assistant', [{ type: 'thinking', thinking: f.detail }, block('Inspect the worker and run the focused test.'),
    { type: 'toolCall', id: f.callId, name: 'bash', arguments: { command: 'npm test -- queue.test.ts' } }], assistant);
  msg('toolResult', [block(f.output)], { toolCallId: f.callId, toolName: 'bash', isError: f.failure });
  msg('assistant', [block('Inactive experiment: use an unbounded queue.')], { ...assistant, stopReason: 'stop', inactive: true }, 2);
  lines.at(-1).inactive = true;
  msg('assistant', [{ type: 'toolCall', id: f.callId + '_edit', name: 'edit',
    arguments: { path: f.file, oldText: 'pending.push(task);', newText: 'if (!closed) pending.push(task);' } }], assistant, 4);
  msg('toolResult', [block('Successfully replaced text in ' + f.file)], { toolCallId: f.callId + '_edit', toolName: 'edit', isError: false });
  for (let i = 0; i < f.followups; i++) {
    msg('user', [block('第 ' + (i + 1) + ' 次复核：检查取消和流控。 Check the retry outcome and compare counters.')]);
    msg('assistant', [block(f.detail + ' Verification pass ' + (i + 1) + '.')], { ...assistant, stopReason: 'stop' });
  }
  return lines;
}

function claude(f) {
  const lines = [];
  function put(type, data, parent = lines.at(-1)?.uuid ?? null, sidechain = false) {
    lines.push({ type, uuid: uuid(f.key + '/' + lines.length), parentUuid: parent,
      sessionId: f.id, cwd: f.cwd, isSidechain: sidechain, version: '2.1.31', gitBranch: 'bench/queue',
      timestamp: timestamp(f.start + lines.length * 1000), ...data });
  }
  const message = (role, content, parent, sidechain) => put(role, { message: {
    role, content, id: 'msg_' + uuid(f.key + '/msg/' + lines.length),
    ...(role === 'assistant' ? { model: 'claude-sonnet-4-6', usage: { input_tokens: 368, output_tokens: 96 } } : {}),
  }, ...(sidechain ? { agentId: 'agent-' + f.id.slice(0, 8) } : {}) }, parent, sidechain);
  const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
  const result = (id, content, is_error = false) => ({ type: 'tool_result', tool_use_id: id, content, is_error });
  const user = [block(f.text)];
  if (f.image) user.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } });
  message('user', user);
  message('assistant', [{ type: 'thinking', thinking: f.detail, signature: f.signature },
    tool(f.callId, 'Bash', { command: 'npm test -- queue.test.ts', description: 'Reproduce cancellation race' })]);
  message('user', [result(f.callId, f.output, f.failure)]);
  message('assistant', [tool(f.callId + '_agent', 'Agent', { description: 'Review worker wakeup', prompt: f.detail, subagent_type: 'Explore' })]);
  const anchor = lines.at(-1).uuid;
  message('user', [block('子任务：审阅队列唤醒路径。')], anchor, true);
  message('assistant', [block('Sidechain review: cancellation may race with the registered waiter.')], undefined, true);
  message('user', [result(f.callId + '_agent', 'Race confirmed in an isolated queue test.')], anchor);
  message('assistant', [tool(f.callId + '_edit', 'Edit', { file_path: f.file.startsWith('/') ? f.file : f.cwd + '/' + f.file,
    old_string: 'pending.push(task);', new_string: 'if (!closed) pending.push(task);' })]);
  message('user', [result(f.callId + '_edit', 'Updated ' + f.file)]);
  for (let i = 0; i < f.followups; i++) {
    message('user', [block('复核 ' + (i + 1) + '：确认重试不会重复提交。 Compare the traces around cancellation.')]);
    message('assistant', [block(f.detail + ' Verification pass ' + (i + 1) + '.')]);
  }
  return lines;
}

function codex(f) {
  const lines = [];
  const put = (type, payload) => lines.push({ timestamp: timestamp(f.start + lines.length * 1000), type, payload });
  const event = (type, payload = {}) => put('event_msg', { type, ...payload });
  const item = (type, payload) => put('response_item', { type, ...payload });
  const msg = (role, text) => item('message', { role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
  put('session_meta', { id: f.id, timestamp: timestamp(f.start), cwd: f.cwd, originator: 'codex_cli_rs',
    cli_version: '0.120.0', source: 'cli', model_provider: 'openai', git: { branch: 'bench/queue' } });
  for (let i = 0; i <= f.followups; i++) {
    const turn_id = uuid(f.key + '/turn/' + i);
    const prompt = i === 0 ? f.text : '第 ' + i + ' 轮观察：检查线程恢复后的队列水位。 Compare retry counters after wakeup.';
    event('task_started', { turn_id, model_context_window: 258400 });
    put('turn_context', { turn_id, cwd: f.cwd, model: 'gpt-5.4', approval_policy: 'never',
      sandbox_policy: { type: 'workspace-write' } });
    msg('user', prompt);
    event('user_message', { message: prompt, images: [], local_images: [], text_elements: [] });
    if (i === 0) {
      item('reasoning', { summary: [{ type: 'summary_text', text: f.detail }], encrypted_content: f.encrypted });
      item('function_call', { name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test -- queue.test.ts', workdir: f.cwd }), call_id: f.callId });
      item('function_call_output', { call_id: f.callId, output: f.output });
      item('custom_tool_call', { name: 'apply_patch', call_id: f.callId + '_edit', input: f.patch, status: 'completed' });
      event('patch_apply_end', { call_id: f.callId + '_edit', success: true, changes: {
        [f.file.startsWith('/') ? f.file : f.cwd + '/' + f.file]: { type: 'update', unified_diff: '@@ -12 +12 @@\n-    pending.push(task);\n+    if (!closed) pending.push(task);\n' },
      } });
      item('custom_tool_call_output', { call_id: f.callId + '_edit', output: 'Success. Updated ' + f.file });
    }
    msg('assistant', f.detail + ' Verification pass ' + i + '.');
    event('token_count', { info: { total_token_usage: { input_tokens: 512 + i * 100, output_tokens: 88 + i * 24 } } });
    event('task_complete', { turn_id });
  }
  return lines;
}

function relativePath(f) {
  const time = timestamp(f.start);
  const dashed = f.cwd.replaceAll('/', '-');
  if (f.provider === 'pi') return join(roots.pi, '-' + dashed + '-', time.replaceAll(':', '-') + '_' + f.id + '.jsonl');
  if (f.provider === 'claude') return join(roots.claude, dashed, f.id + '.jsonl');
  return join(roots.codex, time.slice(0, 10).replaceAll('-', '/'),
    'rollout-' + time.slice(0, 19).replaceAll(':', '-') + '-' + f.id + '.jsonl');
}

export function generateCorpus(home, count, seed) {
  const hash = createHash('sha256');
  const counts = Object.fromEntries(providers.map(provider => [provider, 0]));
  const samples = [];
  const cjk = Object.fromEntries(cjkTerms.map(term => [term, []]));
  let bytes = 0;
  let records = 0;
  let appendTarget;
  for (let index = 0; index < count; index++) {
    const f = fixture(seed, index);
    const lines = { pi, claude, codex }[f.provider](f);
    const relative = relativePath(f);
    const path = join(home, relative);
    const data = jsonl(lines);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { flag: 'wx' });
    const mtime = new Date(f.start + (lines.length + 1) * 1000);
    utimesSync(path, mtime, mtime);
    hash.update(relative).update('\0').update(data);
    counts[f.provider]++;
    bytes += Buffer.byteLength(data);
    records += lines.length;
    if (f.term) cjk[f.term].push({ nativeId: f.id, provider: f.provider, embedded: (index % 2) === 1 });
    if (f.provider !== 'pi' && samples.filter(s => s.provider === f.provider).length < 10) {
      const value = f.provider === 'claude' ? f.signature : f.encrypted;
      samples.push({ provider: f.provider, nativeId: f.id, relative, field: f.provider === 'claude' ? 'signature' : 'encrypted_content', value });
    }
    if (index === 0) appendTarget = { path, parentId: lines.at(-1).id, start: f.start + (lines.length + 2) * 1000 };
  }
  return { count, seed, sha256: hash.digest('hex'), bytes, records, counts, cjk, samples, appendTarget };
}

export function appendProbe(target, index) {
  const term = 'uslbenchappend' + String(index + 1).padStart(4, '0');
  const ms = target.start + index * 1000;
  const id = piId(0x1000 + index);
  appendFileSync(target.path, jsonl([{ type: 'message', id, parentId: target.parentId, timestamp: timestamp(ms),
    message: piMessage('user', [block(term + ' 追加诊断：验证索引可见性。 Confirm the queue marker is searchable.')], ms),
  }]));
  target.parentId = id;
  // Ensure a new source fingerprint even if the filesystem rounds wall-clock mtimes.
  const mtime = new Date(target.modifiedMs = Math.max(Date.now(), (target.modifiedMs ?? 0) + 1));
  utimesSync(target.path, mtime, mtime);
  return term;
}

export const corpusSummary = ({ count, seed, sha256, bytes, records, counts }) => ({ count, seed, sha256, bytes, records, counts });
export function parseScales(input = '100,1000,10000') {
  const scales = input.split(',').map(x => /^\d+$/.test(x) ? Number(x) : NaN);
  if (scales.some(n => !Number.isSafeInteger(n) || n < 12 || n > 10_000) || new Set(scales).size !== scales.length) {
    throw new Error('--scales must contain distinct integers from 12 through 10000');
  }
  return scales;
}
export function parseArgs(argv, allowed) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (!allowed.includes(name) || Object.hasOwn(result, name)) throw new Error('Unexpected argument ' + name);
    if (name === '--help') { result[name] = true; continue; }
    if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Value required for ' + name);
    result[name] = argv[++i];
  }
  return result;
}
export function parseSeed(value = '20261230') {
  if (!/^\d{1,15}$/.test(value)) throw new Error('--seed must have 1–15 decimal digits');
  return Number(value);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2), ['--help', '--scales', '--seed']);
  if (args['--help']) {
    console.log('node generate-corpus.mjs [--scales 100,1000,10000] [--seed 20261230]');
  } else {
    const scales = parseScales(args['--scales']);
    const seed = parseSeed(args['--seed']);
    const directory = mkdtempSync(join(tmpdir(), 'usl-bench-v2-corpus-'));
    try {
      const corpora = scales.map(scale => {
        const home = join(directory, 'home-' + scale);
        return { home, ...corpusSummary(generateCorpus(home, scale, seed)) };
      });
      console.log(JSON.stringify({ directory, corpora }, null, 2));
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }
}
