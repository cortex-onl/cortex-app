import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs, { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { serveMcp } from '../src/mcp.js';
import { createHost } from '../src/server.js';
import { Memory } from '../src/memory.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const reply = { candidates: ['candidate one', 'candidate <two>'], summary: '2 proposals queued' };
const fakeCortexOS = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const home = join(__dirname, '..', 'account home', 'host');
const args = process.argv.slice(2);
appendFileSync(join(home, 'cli.jsonl'), JSON.stringify(args) + '\\n');
appendFileSync(join(home, 'cli-env.jsonl'), JSON.stringify({
  owner: process.env.CORTEX_HOST_TOKEN ?? null,
  provider: process.env.OPENAI_API_KEY ?? null,
  runtime: process.env.NODE_OPTIONS ?? null,
  pid: process.pid,
}) + '\\n');
async function run() {
  if (args[0] === '--version') {
    while (existsSync(join(home, 'hold-version'))) await new Promise((resolve) => setTimeout(resolve, 5));
    if (existsSync(join(home, 'version-stdout'))) process.stdout.write(readFileSync(join(home, 'version-stdout')));
    else console.log('cortex-os 1.2.3');
    if (existsSync(join(home, 'version-stderr'))) process.stderr.write(readFileSync(join(home, 'version-stderr')));
    return;
  }
  if (args[0] !== 'capture') process.exit(2);
  while (existsSync(join(home, 'hold-capture'))) await new Promise((resolve) => setTimeout(resolve, 5));
  if (existsSync(join(home, 'fail-capture'))) {
    console.error('private CLI diagnostic');
    process.exit(2);
  }
  writeFileSync(join(home, 'read.jsonl'), readFileSync(args[2]));
  console.log(${JSON.stringify(reply.candidates.join('\n') + '\n\n' + reply.summary)});
}
run().catch((err) => { console.error(err); process.exit(1); });
`;

const READY_TIMEOUT = 15_000;
const REQUEST_TIMEOUT = 20_000;
const CAPTURE_TIMEOUT = 65_000;
const FORWARDED_CAPTURE_TIMEOUT = 95_000;

function inFlight(request) {
  request.catch(() => {}); // Observe a premature rejection while a fixture barrier is still pending.
  return request;
}

async function stopHost(host) {
  const closed = new Promise((resolve) => host.server.close(resolve));
  host.server.closeAllConnections();
  await closed;
  await host.stopped;
}

async function setup(t, { installed = true, outsideHome = false, env: extraEnv = {} } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-memory-')));
  const userHome = join(dir, 'account home');
  const home = join(outsideHome ? dir : userHome, 'host');
  const cwd = join(dir, 'project');
  const bin = join(dir, 'bin');
  const fallbackBin = join(userHome, '.local', 'bin');
  // An account home is private (Ubuntu's default umask 002 would otherwise leave these folders group-writable).
  for (const folder of [home, cwd, bin, fallbackBin]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(join(bin, 'cortex-os'), fakeCortexOS, { mode: installed ? 0o700 : 0o600 });
  writeFileSync(join(fallbackBin, 'cortex-os'), fakeCortexOS, { mode: 0o700 });

  const env = { HOME: userHome, CORTEX_HOST_HOME: home, CORTEX_HOST_MOCK: '1', PATH: bin, ...extraEnv };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);

  const agents = Object.fromEntries(['claude', 'codex', 'codex-local', ...ACP_AGENTS.map((a) => a.id), ...ACP_REGISTRY_AGENTS.map((a) => a.id)]
    .map((id) => [id, { command: join(home, 'absent-agent') }]));
  const providers = ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, providers }));
  let host;
  const beforeCleanup = [];
  t.after(async () => {
    try {
      const stopped = await Promise.allSettled([host && stopHost(host), ...beforeCleanup.map((stop) => stop())]);
      for (const result of stopped) if (result.status === 'rejected') throw result.reason;
      rmSync(dir, { recursive: true, force: true });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
  let base;
  async function start() {
    host = createHost({ home: process.env.CORTEX_HOST_HOME });
    host.server.listen(0, '127.0.0.1');
    await once(host.server, 'listening');
    const port = host.server.address().port;
    assert.ok(port > 7700);
    base = `http://127.0.0.1:${port}`;
  }
  await start();

  async function call(method, path, body, token = host.token, timeout) {
    timeout ??= body?.op === 'memory.propose' ? FORWARDED_CAPTURE_TIMEOUT
      : method === 'POST' && path.endsWith('/memory') ? CAPTURE_TIMEOUT : REQUEST_TIMEOUT;
    const response = await fetch(base + path, {
      method, headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    const data = response.headers.get('content-type').includes('application/json') ? await response.json() : await response.text();
    return { status: response.status, data };
  }
  async function ok(...args) {
    const response = await call(...args);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  }
  async function paired(scopes) {
    const { code } = await ok('POST', '/v1/devices/pairings', { scopes });
    return (await ok('POST', '/v1/pair', { code }, null)).token;
  }
  const session = (prompt) => ok('POST', '/v1/sessions', { agent: 'mock', cwd, prompt });
  const wait = (id, after = 0) => ok('GET', `/v1/sessions/${id}/wait?after=${after}&timeout_s=15`);
  const proposal = (id) => `/v1/sessions/${id}/memory`;
  const output = join(home, 'memory-out');
  const captured = join(home, 'read.jsonl');
  const calls = join(home, 'cli.jsonl');
  return {
    dir, userHome, home, base, token: host.token, ok, call, paired, session, wait, proposal, output, captured, calls,
    shutdown: () => host.hub.shutdown(),
    restart: async () => { await stopHost(host); await start(); },
    beforeCleanup,
  };
}

const records = (path) => readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));

test('memory capture runs only on request and uses the exact proposal-only argv', async (t) => {
  const host = await setup(t);
  const { id } = await host.session('Remember the outcome');
  assert.equal((await host.wait(id)).reason, 'turn_completed');
  await host.ok('DELETE', `/v1/sessions/${id}`);
  assert.equal(existsSync(host.calls), false);
  assert.equal(existsSync(host.output), false);
  assert.deepEqual(await host.ok('POST', host.proposal(id), { apply: true, allow_any_path: true }), reply);
  assert.deepEqual(records(host.calls), [['capture', '--transcript', join(host.output, id + '.jsonl'), '--format', 'jsonl']]);
});

test('memory transcript contains prompts, completed replies and matched tool outcomes', async (t) => {
  const host = await setup(t);
  const { id } = await host.session('edit first\nwith a newline');
  const first = await host.wait(id);
  assert.equal(first.reason, 'permission_requested');
  await host.ok('POST', `/v1/permissions/${first.pending_permissions[0].id}`, { decision: 'deny' });
  const failed = await host.wait(id, first.next_after);
  assert.equal(failed.reason, 'turn_completed');
  await host.ok('POST', `/v1/sessions/${id}/turns`, { text: 'edit again' });
  const second = await host.wait(id, failed.next_after);
  assert.equal(second.reason, 'permission_requested');
  await host.ok('POST', `/v1/permissions/${second.pending_permissions[0].id}`, { decision: 'allow' });
  assert.equal((await host.wait(id, second.next_after)).reason, 'turn_completed');

  await host.ok('POST', host.proposal(id));
  const rows = records(host.captured);
  const user = (content) => ({ type: 'user', message: { role: 'user', content } });
  const assistant = (content) => ({ type: 'assistant', message: { role: 'assistant', content } });
  const firstCall = rows[2].message.content[0].id;
  const secondCall = rows[7].message.content[0].id;
  assert.ok(firstCall && secondCall);
  assert.notEqual(firstCall, secondCall);
  const tool = (id) => ({ type: 'tool_use', id, name: 'write_file', input: { path: 'demo.txt', content: 'demo' } });
  const result = (id, content, is_error) => ({ type: 'tool_result', tool_use_id: id, content, is_error });
  assert.deepEqual(rows, [
    user('edit first\nwith a newline'),
    assistant('You said: edit first\nwith a newline'),
    assistant([tool(firstCall)]),
    user([result(firstCall, 'Declined.', true)]),
    assistant('Not written: you declined.'),
    user('edit again'),
    assistant('You said: edit again'),
    assistant([tool(secondCall)]),
    user([result(secondCall, 'Wrote demo.txt (pretend).', false)]),
    assistant('Done: wrote demo.txt.'),
  ]);
});

test('memory status reports only PATH availability and the version', async (t) => {
  const host = await setup(t);
  assert.deepEqual(await host.ok('GET', '/v1/memory'), { available: true, version: 'cortex-os 1.2.3' });
  assert.deepEqual(records(host.calls), [['--version']]);
  assert.equal(existsSync(host.output), false);
});

test('memory refuses a missing executable without writing a transcript', async (t) => {
  const host = await setup(t, { installed: false });
  const { id } = await host.session();
  const { status, data } = await host.call('POST', host.proposal(id));
  assert.equal(status, 409);
  assert.equal(data.error.code, 'cortex_os_missing');
  assert.match(data.error.fix, /Cortex OS source checkout.*PATH/);
  assert.equal(existsSync(host.output), false);
  assert.equal(existsSync(host.calls), false);
  assert.deepEqual(await host.ok('GET', '/v1/memory'), { available: false, version: null });
});

test('memory writes a private transcript under the account home without following a target symlink', async (t) => {
  const host = await setup(t);
  const { id } = await host.session('one outcome');
  assert.equal((await host.wait(id)).reason, 'turn_completed');
  mkdirSync(host.output, { mode: 0o755 }); // the host must make an existing folder private
  const outside = join(host.dir, 'outside.jsonl');
  writeFileSync(outside, 'untouched');
  const file = join(host.output, id + '.jsonl');
  symlinkSync(outside, file);
  await host.ok('POST', host.proposal(id));
  assert.equal(file, join(host.userHome, 'host', 'memory-out', id + '.jsonl'));
  assert.equal(readFileSync(outside, 'utf8'), 'untouched');
  assert.equal(readFileSync(file, 'utf8'), readFileSync(host.captured, 'utf8'));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(host.output).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(host.output), [id + '.jsonl']);
});

test('memory refuses running and approval-waiting turns without writing or spawning', async (t) => {
  const host = await setup(t);
  const { id, state } = await host.session('slow edit');
  assert.equal(state, 'running');
  let refused = await host.call('POST', host.proposal(id));
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error.code, 'session_busy');
  const waiting = await host.wait(id);
  assert.equal(waiting.reason, 'permission_requested');
  refused = await host.call('POST', host.proposal(id));
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error.code, 'session_busy');
  assert.equal(existsSync(host.calls), false);
  assert.equal(existsSync(host.output), false);
  await host.ok('POST', `/v1/permissions/${waiting.pending_permissions[0].id}`, { decision: 'deny' });
  assert.equal((await host.wait(id, waiting.next_after)).reason, 'turn_completed');
  assert.deepEqual(await host.ok('POST', host.proposal(id)), reply);
});

test('memory refuses a host home outside the account home and a symlinked output directory', async (t) => {
  for (const outsideHome of [true, false]) {
    await t.test(outsideHome ? 'outside host home' : 'symlinked memory-out', async (subtest) => {
      const host = await setup(subtest, { outsideHome });
      const { id } = await host.session();
      const outside = join(host.dir, 'outside');
      mkdirSync(outside);
      if (!outsideHome) symlinkSync(outside, host.output);
      const result = await host.call('POST', host.proposal(id));
      assert.equal(result.status, 409);
      assert.equal(result.data.error.code, 'memory_transcript_unavailable');
      assert.deepEqual(readdirSync(outside), []);
      if (outsideHome) assert.equal(existsSync(host.output), false);
      assert.equal(existsSync(host.calls), false);
    });
  }
});

test('memory serializes capture for one session and reports CLI failure without returning diagnostics', async (t) => {
  const host = await setup(t);
  const { id } = await host.session();
  const hold = join(host.home, 'hold-capture');
  const fail = join(host.home, 'fail-capture');
  for (const flag of [hold, fail]) writeFileSync(flag, '');
  const first = inFlight(host.call('POST', host.proposal(id)));
  try {
    await waitForFile(host.calls);
    const concurrent = await host.call('POST', host.proposal(id));
    assert.equal(concurrent.status, 409);
    assert.equal(concurrent.data.error.code, 'memory_capture_in_progress');
  } finally {
    rmSync(hold);
    const result = await first;
    assert.equal(result.status, 502);
    assert.equal(result.data.error.code, 'memory_capture_failed');
    assert.doesNotMatch(JSON.stringify(result.data), /private CLI diagnostic/);
    assert.equal(records(host.calls).length, 1);
  }
  rmSync(fail);
  const pending = await host.call('POST', host.proposal(id));
  assert.equal(pending.status, 409);
  assert.equal(pending.data.error.code, 'memory_capture_uncertain');
  const marker = join(host.output, '.capture-pending');
  assert.equal(statSync(marker).mode & 0o777, 0o600);
  assert.equal(records(host.calls).length, 1);
  rmSync(marker);
  assert.deepEqual(await host.ok('POST', host.proposal(id)), reply);
});

test('memory operations enforce the read and control scopes for paired devices', async (t) => {
  const host = await setup(t);
  const { id } = await host.session();
  const read = await host.paired(['read']);
  const control = await host.paired(['control']);
  const missesControl = await host.call('POST', host.proposal(id), {}, read);
  assert.equal(missesControl.status, 403);
  assert.equal(missesControl.data.error.code, 'scope_missing');
  const missesRead = await host.call('GET', '/v1/memory', undefined, control);
  assert.equal(missesRead.status, 403);
  assert.equal(missesRead.data.error.code, 'scope_missing');
  assert.equal(existsSync(host.calls), false);
  assert.equal(existsSync(host.output), false);
  assert.equal((await host.ok('GET', '/v1/memory', undefined, read)).available, true);
  assert.deepEqual(await host.ok('POST', host.proposal(id), {}, control), reply);
});

test('memory operations appear with their inputs in OpenAPI, the host guide, MCP and CLI', async (t) => {
  const host = await setup(t);
  const openapi = await host.ok('GET', '/openapi.json');
  const guide = await host.ok('GET', '/llms.txt');
  const input = new PassThrough();
  const output = new PassThrough();
  serveMcp(input, output);
  const message = once(output, 'data');
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  const [mcp] = await message;
  const tools = JSON.parse(mcp).result.tools;
  const propose = openapi.paths['/v1/sessions/{id}/memory'].post;
  const status = openapi.paths['/v1/memory'].get;
  assert.equal(propose.operationId, 'memory.propose');
  assert.equal(propose['x-cortex-scope'], 'control');
  assert.deepEqual(propose.parameters.map(({ name, in: loc, required }) => [name, loc, required]), [['id', 'path', true]]);
  assert.equal(status.operationId, 'memory.status');
  assert.equal(status['x-cortex-scope'], 'read');
  assert.deepEqual(status.parameters, []);
  assert.match(guide, /^### memory\.propose$/m);
  assert.match(guide, /^### memory\.status$/m);
  assert.deepEqual(tools.find(({ name }) => name === 'cortex_memory_propose').inputSchema.required, ['id']);
  assert.deepEqual(tools.find(({ name }) => name === 'cortex_memory_status').inputSchema.properties, {});
  const env = { ...process.env, CORTEX_HOST_URL: host.base, CORTEX_HOST_TOKEN: host.token };
  const { id } = await host.session();
  assert.deepEqual(JSON.parse((await exec(process.execPath, [cli, 'call', 'memory.propose', '--id', id], { env, timeout: 5000 })).stdout), reply);
  assert.equal(JSON.parse((await exec(process.execPath, [cli, 'call', 'memory.status'], { env, timeout: 5000 })).stdout).available, true);
});

async function browser(host, id, demo = false, token = host.token) {
  const requests = [];
  const stream = new TransformStream();
  const send = stream.writable.getWriter();
  function element(tag, text = '') {
    const classes = new Set();
    return {
      tag, text, nodeType: 1, children: [], handlers: {},
      set className(value) { for (const name of value.split(' ')) classes.add(name); },
      classList: {
        contains: (name) => classes.has(name),
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        toggle: (name, force) => force ? classes.add(name) : classes.delete(name),
      },
      setAttribute() {},
      addEventListener(type, cb) { this.handlers[type] = cb; },
      append(...children) {
        for (const child of children) child.parentElement = this;
        this.children.push(...children);
      },
      replaceChildren(...children) { this.children = []; this.append(...children); },
    };
  }
  const app = element('app');
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
    .replaceAll("import('./push-settings.js')", 'loadPush()')
    .replace("import('./memory.js')", 'loadMemory()');
  await runInNewContext(source, {
    document: { getElementById: () => app, createElement: element, createTextNode: (text) => element('#text', text), documentElement: { dataset: {} } },
    window: { CORTEX_DEMO: demo }, navigator: {}, location: { hash: `#/s/${id}` }, addEventListener() {},
    matchMedia: () => ({ matches: false }), AbortController, TextDecoder,
    loadPush: async () => ({ pushSettings: () => null }),
    loadMemory: () => import('../web/memory.js'),
    localStorage: { getItem: (key) => key === 'cortex.token' ? token : null },
    fetch: (path, request) => {
      requests.push([request.method, path]);
      if (request.headers.accept === 'text/event-stream') {
        return path.startsWith('/v1/sessions/') ? new Response(stream.readable) : new Promise(() => {});
      }
      return fetch(host.base + path, { ...request, headers: { ...request.headers, authorization: `Bearer ${token}` } });
    },
  });
  function find(node, matches) {
    if (node.classList.contains('hide')) return;
    if (matches(node)) return node;
    for (const child of node.children) {
      const found = find(child, matches);
      if (found) return found;
    }
  }
  return { requests, find: (matches) => find(app, matches), async emit(event) {
    await send.write(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    await delay(0);
  } };
}

test('the browser proposes only from a finished session and displays candidates and the review command', async (t) => {
  const host = await setup(t);
  const { id } = await host.session();
  const button = (el) => el.tag === 'button' && el.children.some((child) => child.text === 'Propose to memory');
  assert.equal((await browser(host, id)).find(button), undefined);
  await host.ok('POST', `/v1/sessions/${id}/turns`, { text: 'one outcome' });
  assert.equal((await host.wait(id)).reason, 'turn_completed');
  const view = await browser(host, id);
  assert.equal(existsSync(host.calls), false);
  const propose = view.find(button);
  assert.ok(propose);
  await propose.handlers.click();
  assert.deepEqual(view.requests.filter(([method, path]) => method === 'POST' && path.endsWith('/memory')), [['POST', host.proposal(id)]]);
  assert.ok(view.find((el) => el.tag === 'pre' && el.children[0].text === reply.candidates.join('\n')));
  assert.ok(view.find((el) => el.text === reply.summary));
  assert.ok(view.find((el) => el.text === 'cortex-os review'));
  assert.equal((await browser(host, id, true)).find(button), undefined);
});

async function waitForFile(file) {
  // Starting the stand-in CLI can take seconds on a loaded machine; a deadline, not a count of short waits.
  for (const end = Date.now() + READY_TIMEOUT; Date.now() < end;) {
    if (existsSync(file) && statSync(file).size > 0) return;
    await delay(5);
  }
  assert.fail('The stand-in CLI did not record the call.');
}

test('memory rejects a directory swapped while the event log is opened', async (t) => {
  const host = await setup(t);
  const { id } = await host.session('private transcript');
  assert.equal((await host.wait(id)).reason, 'turn_completed');
  const outside = join(host.dir, 'outside');
  const parked = join(host.home, 'parked');
  mkdirSync(outside);
  mkdirSync(host.output, { mode: 0o700 });
  let swapped = false;
  const read = fs.readFileSync;
  const open = fs.openSync;
  function swap(file) {
    if (swapped || typeof file !== 'string' || !file.endsWith('/events.jsonl')) return;
    swapped = true;
    renameSync(host.output, parked);
    symlinkSync(outside, host.output);
  }
  fs.readFileSync = (file, ...args) => {
    const contents = read(file, ...args);
    swap(file);
    return contents;
  };
  fs.openSync = (file, ...args) => {
    const fd = open(file, ...args);
    swap(file);
    return fd;
  };
  syncBuiltinESMExports();
  let response;
  try { response = await host.call('POST', host.proposal(id)); }
  finally {
    fs.readFileSync = read;
    fs.openSync = open;
    syncBuiltinESMExports();
  }
  assert.equal(swapped, true);
  assert.deepEqual(readdirSync(outside), []);
  assert.deepEqual(readdirSync(parked), []);
  assert.equal(existsSync(host.calls), false);
  assert.equal(response.status, 409);
  assert.equal(response.data.error.code, 'memory_transcript_unavailable');
});

test('memory refuses a substituted event log symlink', async (t) => {
  const host = await setup(t);
  const { id } = await host.session();
  const outside = join(host.dir, 'outside.jsonl');
  writeFileSync(outside, JSON.stringify({ type: 'turn.started', seq: 1, data: { text: 'private file' } }) + '\n');
  const log = join(host.home, 'sessions', id, 'events.jsonl');
  rmSync(log);
  symlinkSync(outside, log);
  const response = await host.call('POST', host.proposal(id));
  assert.equal(response.status, 409);
  assert.equal(response.data.error.code, 'memory_transcript_unavailable');
  assert.equal(existsSync(host.calls), false);
});

test('memory refuses a transcript destination below an unsafe writable ancestor', async (t) => {
  const host = await setup(t);
  const { id } = await host.session();
  chmodSync(dirname(host.userHome), 0o777);
  const response = await host.call('POST', host.proposal(id));
  assert.equal(response.status, 409);
  assert.equal(response.data.error.code, 'memory_transcript_unavailable');
  assert.equal(existsSync(host.calls), false);
});

test('memory coalesces concurrent version probes and briefly reuses the result', async (t) => {
  const host = await setup(t);
  const hold = join(host.home, 'hold-version');
  writeFileSync(hold, '');
  // Exercise coalescing even when the fixture starts after the production probe deadline.
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) =>
    setTimer(fn, ms === 8000 ? REQUEST_TIMEOUT : ms, ...args));
  const first = inFlight(host.ok('GET', '/v1/memory', undefined, undefined, READY_TIMEOUT + REQUEST_TIMEOUT));
  let rest;
  try {
    await waitForFile(host.calls);
    rest = inFlight(Promise.all(Array.from({ length: 5 }, () => host.ok('GET', '/v1/memory'))));
    await delay(80);
  } finally {
    rmSync(hold);
    await Promise.all([first, rest]);
  }
  await host.ok('GET', '/v1/memory');
  assert.deepEqual(records(host.calls), [['--version']]);
});

test('memory exposes only a recognized version on stdout', async (t) => {
  for (const [stdout, stderr, version] of [
    ['', 'warning: private configuration path', null],
    ['warning: private configuration path\n', '', null],
    ['cortex-os 1.2.3-rc.1+build\n', 'unrelated diagnostic', 'cortex-os 1.2.3-rc.1+build'],
  ]) {
    await t.test(version || stdout || stderr, async (subtest) => {
      const host = await setup(subtest);
      writeFileSync(join(host.home, 'version-stdout'), stdout);
      writeFileSync(join(host.home, 'version-stderr'), stderr);
      assert.deepEqual(await host.ok('GET', '/v1/memory'), { available: true, version });
    });
  }
});

test('memory bounds captures across different sessions on the same host', async (t) => {
  const host = await setup(t);
  const { id } = await host.session();
  const { id: other } = await host.session();
  const hold = join(host.home, 'hold-capture');
  writeFileSync(hold, '');
  const first = inFlight(host.call('POST', host.proposal(id)));
  let second;
  try {
    await waitForFile(host.calls);
    second = host.call('POST', host.proposal(other), undefined, undefined, REQUEST_TIMEOUT);
    const response = await second;
    assert.equal(response.status, 409);
    assert.equal(response.data.error.code, 'memory_capture_in_progress');
  } finally {
    rmSync(hold);
    await Promise.all([first, second]);
  }
  assert.equal(records(host.calls).length, 1);
});

test('memory shutdown kills capture and a restarted host refuses an ambiguous retry', async (t) => {
  const host = await setup(t);
  const { id } = await host.session();
  const { id: other } = await host.session();
  const hold = join(host.home, 'hold-capture');
  const envLog = join(host.home, 'cli-env.jsonl');
  writeFileSync(hold, '');
  const pending = inFlight(host.call('POST', host.proposal(id), undefined, undefined, READY_TIMEOUT + REQUEST_TIMEOUT));
  try {
    await waitForFile(envLog);
    const [{ pid }] = records(envLog);
    host.shutdown();
    const result = await pending;
    assert.equal(result.status, 502);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    rmSync(hold);
    await pending;
  }
  assert.equal(existsSync(host.captured), false);
  await host.restart();
  for (const sessionId of [id, other]) {
    const response = await host.call('POST', host.proposal(sessionId));
    assert.equal(response.status, 409);
    assert.equal(response.data.error.code, 'memory_capture_uncertain');
  }
  assert.equal(records(host.calls).length, 1);
  rmSync(join(host.output, '.capture-pending'));
  assert.deepEqual(await host.ok('POST', host.proposal(other)), reply);
});

test('memory refuses a persisted capture marker after host restart', async (t) => {
  const host = await setup(t);
  const { id } = await host.session();
  mkdirSync(host.output, { mode: 0o700 });
  writeFileSync(join(host.output, '.capture-pending'), '', { mode: 0o600 });
  await host.restart();
  const response = await host.call('POST', host.proposal(id));
  assert.equal(response.status, 409);
  assert.equal(response.data.error.code, 'memory_capture_uncertain');
  assert.equal(existsSync(host.calls), false);
});

test('memory does not disclose capture output to a device revoked in flight', async (t) => {
  const host = await setup(t);
  const { id } = await host.session();
  const device = await host.paired(['read', 'control']);
  const { devices } = await host.ok('GET', '/v1/devices');
  const hold = join(host.home, 'hold-capture');
  writeFileSync(hold, '');
  const pending = inFlight(host.call('POST', host.proposal(id), {}, device));
  try {
    await waitForFile(host.calls);
    await host.ok('DELETE', `/v1/devices/${devices[0].id}`);
  } finally {
    rmSync(hold);
  }
  const response = await pending;
  assert.equal(response.status, 401);
  assert.equal(response.data.error.code, 'unauthorized');
  assert.doesNotMatch(JSON.stringify(response.data), /candidate|2 proposals queued/);
});

async function memoryPeer(host, onListening) {
  const remoteHome = join(host.userHome, 'peer');
  mkdirSync(remoteHome, { mode: 0o700 });
  writeFileSync(join(remoteHome, 'config.json'), readFileSync(join(host.home, 'config.json')));
  const peer = createHost({ home: remoteHome });
  // Register before listening so partial setup still drains the peer before removing its home.
  let peerStopped;
  const stopPeer = () => peerStopped ??= stopHost(peer);
  host.beforeCleanup.push(stopPeer);
  peer.server.listen(0, '127.0.0.1');
  await once(peer.server, 'listening');
  onListening?.(peer);
  const port = peer.server.address().port;
  assert.ok(port > 7700);
  const url = `http://127.0.0.1:${port}`;
  async function post(path, body, token = peer.token, status = 200, timeout = REQUEST_TIMEOUT) {
    const response = await fetch(url + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    assert.equal(response.status, status);
    return response.json();
  }
  const { code } = await post('/v1/devices/pairings', { scopes: ['read', 'control'] }, peer.token);
  const claimed = await post('/v1/pair', { code }, null);
  await host.ok('PUT', '/v1/peers/other', { url, token: claimed.token });
  const { id } = await post('/v1/sessions', { agent: 'mock', cwd: host.dir }, peer.token);
  return { id, post, stopPeer, remoteHome, peer, url, token: claimed.token };
}

test('forwarded memory capture can finish after three seconds', async (t) => {
  const host = await setup(t);
  const { id, stopPeer } = await memoryPeer(host);
  const hold = join(host.home, 'hold-capture');
  writeFileSync(hold, '');
  try {
    const pending = inFlight(host.call('POST', '/v1/peers/other/call', { op: 'memory.propose', input: { id } }));
    await waitForFile(host.calls);
    const duplicate = await host.call('POST', '/v1/peers/other/call', { op: 'memory.propose', input: { id } });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.data.error.code, 'peer_memory_capture_pending');
    await delay(3200);
    rmSync(hold);
    assert.deepEqual(await pending, { status: 200, data: reply });
    assert.equal(records(host.calls).length, 1);
    assert.deepEqual(await host.ok('POST', '/v1/peers/other/call', { op: 'memory.propose', input: { id } }), reply);
    assert.equal(records(host.calls).length, 2);
  } finally {
    rmSync(hold, { force: true });
    await stopPeer();
  }
});

test('a completed capture with a lost peer reply is never forwarded again after restart', async (t) => {
  const host = await setup(t);
  const { id, remoteHome, url, token } = await memoryPeer(host);
  let dropped;
  const proxy = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await fetch(url + req.url, {
        method: req.method,
        headers: Object.fromEntries(Object.entries(req.headers)
          .filter(([name]) => ['authorization', 'content-type', 'x-cortex-peer-call'].includes(name))),
        body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!dropped && req.url === host.proposal(id)) {
        dropped = { status: response.status, data: JSON.parse(bytes.toString('utf8')) };
        res.destroy();
        return;
      }
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') }).end(bytes);
    } catch (error) { res.destroy(error); }
  });
  host.beforeCleanup.push(async () => {
    const closed = new Promise((resolve) => proxy.close(resolve));
    proxy.closeAllConnections();
    await closed;
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening', { signal: AbortSignal.timeout(READY_TIMEOUT) });
  const { port } = proxy.address();
  assert.ok(port > 7700);
  const origin = `http://127.0.0.1:${port}`;
  await host.ok('PUT', '/v1/peers/other', { url: origin, token });
  const body = { op: 'memory.propose', input: { id } };
  const lost = await host.call('POST', '/v1/peers/other/call', body);
  assert.equal(lost.status, 409);
  assert.equal(lost.data.error.code, 'peer_outcome_unknown');
  assert.deepEqual(dropped, { status: 200, data: reply });
  assert.equal(existsSync(join(remoteHome, 'memory-out', '.capture-pending')), false);
  assert.equal(records(host.calls).length, 1);

  await host.restart();
  const retry = await host.call('POST', '/v1/peers/other/call', body);
  assert.equal(retry.status, 409);
  assert.equal(retry.data.error.code, 'peer_memory_capture_pending');
  const files = readdirSync(host.home).filter((name) => /^peer-memory-[a-f0-9]{64}\.json$/.test(name));
  assert.equal(files.length, 1);
  assert.ok(retry.data.error.fix.includes(`remove ${files[0]} from its host home`));
  assert.equal(statSync(join(host.home, files[0])).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(join(host.home, files[0]), 'utf8')).session, id);
  await host.ok('PUT', '/v1/peers/alias', { url: origin, token });
  const alias = await host.call('POST', '/v1/peers/alias/call', body);
  assert.equal(alias.status, 409);
  assert.equal(alias.data.error.code, 'peer_memory_capture_pending');
  assert.equal(records(host.calls).length, 1);
});

test('an interrupted peer capture reports uncertainty and stops before it can be retried', async (t) => {
  const host = await setup(t);
  const { id, post, stopPeer, remoteHome } = await memoryPeer(host);
  const hold = join(host.home, 'hold-capture');
  writeFileSync(hold, '');
  try {
    const pending = inFlight(host.call('POST', '/v1/peers/other/call', { op: 'memory.propose', input: { id } }));
    await waitForFile(host.calls);
    await host.ok('DELETE', '/v1/peers/other');
    const response = await pending;
    assert.equal(response.status, 409);
    assert.equal(response.data.error.code, 'peer_outcome_unknown');
    let retried;
    const deadline = Date.now() + REQUEST_TIMEOUT;
    do {
      retried = await post(`/v1/sessions/${id}/memory`, {}, undefined, 409, Math.max(1, deadline - Date.now()));
      if (retried.error.code !== 'memory_capture_in_progress') break;
      await delay(25);
    } while (Date.now() < deadline);
    assert.equal(retried.error.code, 'memory_capture_uncertain');
    assert.ok(existsSync(join(remoteHome, 'memory-out', '.capture-pending')));
    assert.equal(existsSync(host.captured), false);
    assert.equal(records(host.calls).length, 1);
  } finally {
    rmSync(hold, { force: true });
    await stopPeer();
  }
});

test('a delivered peer capture failure clears the forward and leaves the peer marker', async (t) => {
  const host = await setup(t);
  const { id, remoteHome } = await memoryPeer(host);
  writeFileSync(join(host.home, 'fail-capture'), '');
  const forward = () => host.call('POST', '/v1/peers/other/call', { op: 'memory.propose', input: { id } });
  const failed = await forward();
  assert.equal(failed.status, 502);
  assert.equal(failed.data.error.code, 'memory_capture_failed');
  const blocked = await forward();
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error.code, 'memory_capture_uncertain');
  assert.match(blocked.data.error.fix, /memory-out\/\.capture-pending/);
  assert.equal(statSync(join(remoteHome, 'memory-out', '.capture-pending')).mode & 0o777, 0o600);
  assert.equal(records(host.calls).length, 1);
});

test('memory keeps the peer home until shutdown if setup fails after listening', async (t) => {
  const host = await setup(t);
  const setupError = new Error('fixture setup failed after the peer listened');
  let homeAtShutdown;
  await assert.rejects(memoryPeer(host, (peer) => {
    peer.hub.once('shutdown', () => { homeAtShutdown = existsSync(peer.home); });
    throw setupError;
  }), setupError);
  t.after(() => {
    assert.equal(homeAtShutdown, true, 'The peer shuts down before its home is removed');
    assert.equal(existsSync(host.dir), false);
  });
});

test('memory does not disclose a peer capture to a revoked forwarding device', { timeout: 120_000 }, async (t) => {
  const host = await setup(t);
  const { id, peer, stopPeer } = await memoryPeer(host);
  const token = await host.paired(['read', 'control']);
  const { devices: [device] } = await host.ok('GET', '/v1/devices');
  const hold = join(host.home, 'hold-capture');
  const settling = Promise.withResolvers();
  const release = Promise.withResolvers();
  const propose = Memory.prototype.propose;
  t.mock.method(Memory.prototype, 'propose', async function (...args) {
    try { return await propose.apply(this, args); }
    finally {
      if (this.hub === peer.hub) {
        settling.resolve(true);
        await release.promise;
      }
    }
  });

  writeFileSync(hold, '');
  const pending = inFlight(host.call('POST', '/v1/peers/other/call', { op: 'memory.propose', input: { id } }, token));
  let stopping;
  try {
    try {
      await waitForFile(host.calls);
      await host.ok('DELETE', `/v1/devices/${device.id}`);
    } finally {
      rmSync(hold);
    }
    const response = await pending;
    assert.equal(response.status, 401);
    assert.equal(response.data.error.code, 'unauthorized');
    assert.doesNotMatch(JSON.stringify(response.data), /candidate|2 proposals queued/);

    const serverClosed = once(peer.server, 'close', { signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
    let stopped = false;
    stopping = inFlight(stopPeer().then(() => { stopped = true; }));
    const [captureSettling] = await Promise.all([
      Promise.race([settling.promise, delay(REQUEST_TIMEOUT, false, { ref: false })]),
      serverClosed,
    ]);
    assert.ok(captureSettling, 'The interrupted peer capture began settling');
    // Let the close callback run while the peer HTTP handler is still held.
    await new Promise(setImmediate);
    assert.equal(stopped, false, 'Peer shutdown waits for the in-flight capture handler');
    assert.ok(existsSync(peer.home));
  } finally {
    release.resolve();
    await stopping;
  }
});

test('memory refuses oversized log snapshots and serialized transcripts without invoking the CLI', async (t) => {
  const host = await setup(t);
  const { id } = await host.session();
  const log = join(host.home, 'sessions', id, 'events.jsonl');
  truncateSync(log, 32 * 1024 * 1024 + 1);
  let response = await host.call('POST', host.proposal(id));
  assert.equal(response.status, 413);
  assert.equal(response.data.error.code, 'memory_transcript_too_large');
  assert.equal(existsSync(host.calls), false);
  assert.equal(existsSync(join(host.output, id + '.jsonl')), false);
  truncateSync(log, 0);
  const event = JSON.stringify({
    seq: 2, type: 'tool.completed', data: { id: 'tool', status: 'ok', output: { text: String.fromCharCode(92).repeat(1_000_000) } },
  });
  for (let i = 0; i < 10; i++) {
    appendFileSync(log, JSON.stringify({ seq: 1, type: 'tool.started', data: { id: 'tool', name: 'test' } }) + '\n');
    appendFileSync(log, event + '\n');
  }
  response = await host.call('POST', host.proposal(id));
  assert.equal(response.status, 413);
  assert.equal(response.data.error.code, 'memory_transcript_too_large');
  assert.equal(existsSync(host.calls), false);
  if (existsSync(host.output)) assert.deepEqual(readdirSync(host.output), []);
});

// The Cortex OS repository is private, so the fix names the checkout and no address a stranger cannot open.
test('memory missing-CLI refusal names a Cortex OS source checkout and no repository address', async (t) => {
  const host = await setup(t, { installed: false });
  const { id } = await host.session();
  const { data } = await host.call('POST', host.proposal(id));
  assert.match(data.error.fix, /Cortex OS source checkout/);
  assert.doesNotMatch(data.error.fix, /https?:\/\//);
});

test('memory CLI does not inherit the host token, model key or Node startup options', async (t) => {
  const host = await setup(t, { env: {
    CORTEX_HOST_TOKEN: 'owner-fixture', OPENAI_API_KEY: 'provider-fixture', NODE_OPTIONS: '--no-warnings',
  } });
  const { id } = await host.session();
  await host.ok('GET', '/v1/memory');
  await host.ok('POST', host.proposal(id));
  const envLog = records(join(host.home, 'cli-env.jsonl'));
  assert.equal(envLog.length, 2);
  for (const { owner, provider, runtime } of envLog) {
    assert.deepEqual({ owner, provider, runtime }, { owner: null, provider: null, runtime: null });
  }
});

const memoryButton = (el) => el.tag === 'button' && el.children.some((child) => child.text === 'Propose to memory');

test('the browser keeps memory hidden during historical completion replay for a busy session', async (t) => {
  const host = await setup(t);
  const { id } = await host.session('first turn');
  const first = await host.wait(id);
  await host.ok('POST', `/v1/sessions/${id}/turns`, { text: 'slow edit' });
  const waiting = await host.wait(id, first.next_after);
  assert.equal(waiting.reason, 'permission_requested');
  const view = await browser(host, id);
  let finished;
  try {
    assert.equal(Boolean(view.find(memoryButton)), false);
    await view.emit({ seq: first.next_after, type: 'turn.completed', data: { turn: 1 } });
    assert.equal(Boolean(view.find(memoryButton)), false);
  } finally {
    await host.ok('POST', `/v1/permissions/${waiting.pending_permissions[0].id}`, { decision: 'deny' });
    finished = await host.wait(id, waiting.next_after);
    assert.equal(finished.reason, 'turn_completed');
  }
  await view.emit({ seq: finished.next_after, type: 'turn.completed', data: { turn: 2 } });
  assert.ok(view.find(memoryButton));
});

test('the browser requires control scope to offer memory proposals', async (t) => {
  const host = await setup(t);
  const { id } = await host.session('finished turn');
  await host.wait(id);
  const defaults = await host.paired(undefined);
  const allowed = await host.paired(['read', 'control']);
  assert.equal(Boolean((await browser(host, id, false, defaults)).find(memoryButton)), false);
  assert.ok((await browser(host, id, false, allowed)).find(memoryButton));
});

test('the scorecard lists the memory row as not assessed until T3 Code\'s session code is read', () => {
  const scorecard = readFileSync(new URL('../../../docs/SUPERIORITY.md', import.meta.url), 'utf8');
  const section = (name) => scorecard.split(`## ${name}\n`)[1].split('\n## ')[0];
  const row = section('Not assessed').split('\n').find((line) => /^\| 30 \|/.test(line));
  assert.ok(row, 'The memory row is in Not assessed.');
  for (const scored of ['Ahead today', 'Level', 'Behind today']) assert.doesNotMatch(section(scored), /^\| 30 \|/m);
  const cells = row.split('|').map((cell) => cell.trim());
  assert.match(cells[3], /inside the account home/);
  assert.match(cells[3], /passes the host’s ownership, permission and link checks/);
  assert.match(cells[3], /does not exercise a real proposal queue\./);
  assert.match(cells[4], /^Not assessed\./);
  assert.match(cells[4], /T3 Code’s session and orchestration code was not read for this row\./);
  assert.doesNotMatch(cells[4], /apps\/server\/src/);
  for (const name of [
    'memory capture runs only on request and uses the exact proposal-only argv',
    'memory refuses a host home outside the account home and a symlinked output directory',
    'memory refuses a substituted event log symlink',
    'memory refuses a transcript destination below an unsafe writable ancestor',
    'memory refuses running and approval-waiting turns without writing or spawning',
    'memory operations enforce the read and control scopes for paired devices',
  ]) assert.ok(cells[5].includes(`"${name}"`), name);
  assert.match(scorecard, /Row 30 is not scored; its sources were read 2026-12-01\./);
  assert.match(scorecard, /One row is not assessed\./);
});
