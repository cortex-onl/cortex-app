import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { serveMcp } from '../src/mcp.js';
import { createHost } from '../src/server.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const reply = { candidates: ['candidate one', 'candidate <two>'], summary: '2 proposals queued' };
const fakeCortexOS = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const home = process.env.CORTEX_HOST_HOME;
const args = process.argv.slice(2);
appendFileSync(join(home, 'cli.jsonl'), JSON.stringify(args) + '\\n');
async function run() {
  if (args[0] === '--version') {
    console.log('cortex-os 1.2.3');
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

async function setup(t, { installed = true, outsideHome = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-memory-')));
  const userHome = join(dir, 'account home');
  const home = join(outsideHome ? dir : userHome, 'host');
  const cwd = join(dir, 'project');
  const bin = join(dir, 'bin');
  const fallbackBin = join(userHome, '.local', 'bin');
  for (const folder of [home, cwd, bin, fallbackBin]) mkdirSync(folder, { recursive: true });
  symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(join(bin, 'cortex-os'), fakeCortexOS, { mode: installed ? 0o700 : 0o600 });
  writeFileSync(join(fallbackBin, 'cortex-os'), fakeCortexOS, { mode: 0o700 });

  const env = { HOME: userHome, CORTEX_HOST_HOME: home, CORTEX_HOST_MOCK: '1', PATH: bin };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);

  const agents = Object.fromEntries(['claude', 'codex', 'codex-local', ...ACP_AGENTS.map((a) => a.id), ...ACP_REGISTRY_AGENTS.map((a) => a.id)]
    .map((id) => [id, { command: join(home, 'absent-agent') }]));
  const providers = ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, providers }));
  const host = createHost({ home: process.env.CORTEX_HOST_HOME });
  t.after(async () => {
    host.server.closeAllConnections();
    if (host.server.listening) await new Promise((resolve) => host.server.close(resolve));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  host.server.listen(0, '127.0.0.1');
  await once(host.server, 'listening');
  const port = host.server.address().port;
  assert.ok(port > 7700);
  const base = `http://127.0.0.1:${port}`;

  async function call(method, path, body, token = host.token) {
    const response = await fetch(base + path, {
      method, headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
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
  return { dir, userHome, home, base, token: host.token, ok, call, paired, session, wait, proposal, output, captured, calls };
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
  mkdirSync(host.output);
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
  const first = host.call('POST', host.proposal(id));
  try {
    for (let i = 0; i < 200 && !existsSync(host.calls); i++) await delay(5);
    assert.ok(existsSync(host.calls));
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

async function browser(host, id, demo = false) {
  const requests = [];
  function element(tag, text = '') {
    const classes = new Set();
    return {
      tag, text, nodeType: 1, children: [], handlers: {},
      set className(value) { for (const name of value.split(' ')) classes.add(name); },
      classList: {
        contains: (name) => classes.has(name),
        toggle: (name, force) => force ? classes.add(name) : classes.delete(name),
      },
      setAttribute() {},
      addEventListener(type, cb) { this.handlers[type] = cb; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
    };
  }
  const app = element('app');
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
    .replaceAll("import('./push-settings.js')", 'loadPush()')
    .replace("import('./memory.js')", 'loadMemory()');
  await runInNewContext(source, {
    document: { getElementById: () => app, createElement: element, createTextNode: (text) => element('#text', text), documentElement: { dataset: {} } },
    window: { CORTEX_DEMO: demo }, navigator: {}, location: { hash: `#/s/${id}` }, addEventListener() {},
    matchMedia: () => ({ matches: false }), AbortController,
    loadPush: async () => ({ pushSettings: () => null }),
    loadMemory: () => import('../web/memory.js'),
    localStorage: { getItem: (key) => key === 'cortex.token' ? host.token : null },
    fetch: (path, request) => {
      requests.push([request.method, path]);
      if (request.headers.accept === 'text/event-stream') return new Promise(() => {});
      return fetch(host.base + path, { ...request, headers: { ...request.headers, authorization: `Bearer ${host.token}` } });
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
  return { requests, find: (matches) => find(app, matches) };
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
