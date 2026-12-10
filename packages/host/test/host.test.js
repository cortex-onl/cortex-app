// The host, end to end, on loopback with scripted agents and a fake model server.
//   node --test packages/host/test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, mkdirSync, writeFileSync, statSync, readFileSync, existsSync, chmodSync, symlinkSync, realpathSync, closeSync, openSync, lstatSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeStringLiteral, javascriptTokens } from '../../../scripts/javascript-source.mjs';
import { removeOnExit } from './temp-cleanup.js';

process.env.CORTEX_HOST_MOCK = '1';
const { createHost } = await import('../src/server.js');
const { OPS } = await import('../src/ops.js');
const { ACP_AGENTS, ACP_REGISTRY_AGENTS } = await import('../src/agents/acp.js');
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

// Removed when the test process exits, after the shared host has closed, or when a signal stops it.
// The list is registered before the folder exists and the folder is recorded in the same synchronous step
// that creates it, so no signal can arrive between the two.
const fixtures = [];
removeOnExit(fixtures);
const root = mkdtempSync(join(tmpdir(), 'cortex-host-test-'));
fixtures.push(root);
const home = join(root, 'home');
const project = join(root, 'project');
mkdirSync(home); mkdirSync(project);
writeFileSync(join(project, 'notes.txt'), 'The word is PERSIMMON.\n');
writeFileSync(join(root, 'outside.txt'), 'SECRET-OUTSIDE\n');
// Two stand-in commands with registry names: one answers --version like a real CLI, one is some other tool.
const bin = join(root, 'bin');
mkdirSync(bin);
for (const [name, body] of [['devin', 'echo "devin 9.9.9"'], ['goose', 'echo "honk"']]) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}
process.env.PATH = `${bin}:${process.env.PATH}`;
const noProgram = join(bin, 'absent-agent');
const cliIds = ['claude', 'codex', 'codex-local', ...ACP_AGENTS.map((a) => a.id), ...ACP_REGISTRY_AGENTS.map((a) => a.id)];
const agents = Object.fromEntries(cliIds.filter((id) => !['devin', 'goose'].includes(id)).map((id) => [id, { command: noProgram }]));
// Override built-in model addresses as well, so startup never contacts a running local service.
const isolatedConfig = { agents, providers: ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' })) };

// ---- a fake OpenAI-compatible model server: scripted answers, records what it was sent ---------
const modelCalls = [];
const modelRequests = [];
let script = [];
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const toolCall = (name, args) => chunk({ tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }) + chunk({}, 'tool_calls');
const say = (text) => chunk({ content: text }) + chunk({}, 'stop');
const model = http.createServer((req, res) => {
  modelRequests.push({ path: req.url, authorization: req.headers.authorization });
  if (req.url === '/redirect/models') {
    res.writeHead(302, { location: '/v1/models' });
    return res.end();
  }
  if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'fake-1' }] })); }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    modelCalls.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`${script.shift() || say('Nothing scripted.')}data: [DONE]\n\n`);
  });
});

let host, base, token;
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

// Awaited at import, not in a before hook: Node 22.0's runner does not await a top-level async before hook.
await (async () => {
  const modelPort = await listen(model);
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    ...isolatedConfig,
    providers: [
      ...isolatedConfig.providers,
      { id: 'fake', label: 'Fake local model', base_url: `http://127.0.0.1:${modelPort}/v1` },
      { id: 'keyed', base_url: `http://127.0.0.1:${modelPort}/v1`, api_key_env: 'CORTEX_TEST_MODEL_KEY' },
    ],
  }));
  host = createHost({ home });
  base = `http://127.0.0.1:${await listen(host.server)}`;
  token = host.token;
})();
after(() => { host.server.closeAllConnections(); host.server.close(); model.close(); });

async function call(method, path, body, { auth = token } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}
const ok = async (...args) => { const r = await call(...args); assert.equal(r.status, 200, r.text); return r.json; };
const types = (events) => events.map((e) => e.type);

test('the token file is private and every /v1 call needs it', async () => {
  assert.equal(statSync(join(home, 'token')).mode & 0o777, 0o600);
  const none = await call('GET', '/v1', undefined, { auth: null });
  assert.equal(none.status, 401);
  assert.equal(none.json.error.code, 'unauthorized');
  assert.match(none.json.error.fix, /Authorization: Bearer/);
  assert.equal((await call('GET', '/v1', undefined, { auth: 'x'.repeat(token.length) })).status, 401);
  assert.equal((await ok('GET', '/v1')).name, 'cortex-host');
});

test('starting the host repairs permissions on an existing token and its folder', () => {
  const tokenHome = join(root, 'existing-token');
  mkdirSync(tokenHome, { mode: 0o755 });
  writeFileSync(join(tokenHome, 'token'), 'existing-test-token\n');
  chmodSync(join(tokenHome, 'token'), 0o644);
  writeFileSync(join(tokenHome, 'config.json'), JSON.stringify(isolatedConfig));
  const existing = createHost({ home: tokenHome });
  try {
    assert.equal(existing.token, 'existing-test-token');
    assert.equal(statSync(join(tokenHome, 'token')).mode & 0o777, 0o600);
    assert.equal(statSync(tokenHome).mode & 0o777, 0o700);
  } finally {
    existing.hub.shutdown();
  }
});

test('starting the host replaces empty and whitespace tokens and refuses empty credentials', async (t) => {
  for (const [index, stored] of ['', ' \t\n'].entries()) {
    const tokenHome = join(root, `blank-token-${index}`);
    mkdirSync(tokenHome);
    const file = join(tokenHome, 'token');
    writeFileSync(file, stored, { mode: 0o644 });
    writeFileSync(join(tokenHome, 'config.json'), JSON.stringify(isolatedConfig));
    const warnings = t.mock.method(console, 'error', () => {});
    let instance;
    try { instance = createHost({ home: tokenHome }); }
    finally { warnings.mock.restore(); }
    const url = `http://127.0.0.1:${await listen(instance.server)}/v1`;
    t.after(() => { instance.server.closeAllConnections(); instance.server.close(); });
    for (const headers of [{}, { authorization: '' }, { authorization: 'Bearer ' }]) {
      const response = await fetch(url, { headers });
      assert.equal(response.status, 401);
      assert.equal((await response.json()).error.code, 'unauthorized');
    }
    assert.match(instance.token, /^[A-Za-z0-9_-]{32}$/);
    assert.equal(readFileSync(file, 'utf8').trim(), instance.token);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(warnings.mock.calls[0].arguments[0], /replaced.*empty.*token/i);
    assert.ok(!warnings.mock.calls[0].arguments[0].includes(instance.token));
    const response = await fetch(url, { headers: { authorization: `Bearer ${instance.token}` } });
    assert.equal(response.status, 200);
    await response.json();
  }
});

test('owner token startup refuses links and directories without modifying their targets', async (t) => {
  for (const kind of ['link', 'dangling link', 'directory']) {
    await t.test(kind, () => {
      const tokenHome = mkdtempSync(join(root, 'unsafe-token-'));
      const file = join(tokenHome, 'token');
      const target = tokenHome + '-target';
      writeFileSync(join(tokenHome, 'config.json'), JSON.stringify(isolatedConfig));
      if (kind === 'directory') mkdirSync(file, { mode: 0o755 });
      else symlinkSync(target, file);
      if (kind === 'link') writeFileSync(target, ' \n', { mode: 0o644 });
      const before = lstatSync(file);
      const targetMode = kind === 'link' ? statSync(target).mode : null;
      t.mock.method(console, 'error', () => {});
      assert.throws(() => {
        const instance = createHost({ home: tokenHome });
        instance.hub.shutdown();
      }, { code: 'unsafe_owner_token' });
      assert.equal(lstatSync(file).mode, before.mode);
      assert.equal(lstatSync(file).ino, before.ino);
      if (kind === 'link') {
        assert.equal(statSync(target).mode, targetMode);
        assert.equal(readFileSync(target, 'utf8'), ' \n');
      } else {
        assert.equal(existsSync(target), false);
      }
    });
  }
});

test('regenerating a blank owner token replaces the file without truncating its original inode', async (t) => {
  const tokenHome = mkdtempSync(join(root, 'regenerate-token-'));
  const file = join(tokenHome, 'token');
  writeFileSync(join(tokenHome, 'config.json'), JSON.stringify(isolatedConfig));
  writeFileSync(file, ' \n');
  const original = openSync(file, 'r');
  const before = statSync(file).ino;
  t.mock.method(console, 'error', () => {});
  let instance;
  try {
    instance = createHost({ home: tokenHome });
    assert.notEqual(statSync(file).ino, before, 'regeneration should publish a new file');
    assert.equal(readFileSync(original, 'utf8'), ' \n');
    assert.equal(readFileSync(file, 'utf8').trim(), instance.token);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    closeSync(original);
    if (instance) await instance.hub.shutdown();
  }
});

test('a Bearer header without credentials is refused even if the stored token spells Bearer', async (t) => {
  const tokenHome = join(root, 'bearer-token');
  mkdirSync(tokenHome);
  writeFileSync(join(tokenHome, 'token'), 'Bearer\n');
  writeFileSync(join(tokenHome, 'config.json'), JSON.stringify(isolatedConfig));
  const instance = createHost({ home: tokenHome });
  const url = `http://127.0.0.1:${await listen(instance.server)}/v1`;
  t.after(() => { instance.server.closeAllConnections(); instance.server.close(); });
  const empty = await fetch(url, { headers: { authorization: 'Bearer' } });
  assert.equal(empty.status, 401);
  assert.equal((await empty.json()).error.code, 'unauthorized');
  const authorized = await fetch(url, { headers: { authorization: 'Bearer Bearer' } });
  assert.equal(authorized.status, 200);
  await authorized.json();
});

test('the URL command honors the serve port and the explicit host URL', () => {
  const env = { ...process.env, CORTEX_HOST_HOME: home, CORTEX_HOST_TOKEN: 'override-token', CORTEX_HOST_PORT: '7751' };
  delete env.CORTEX_HOST_URL;
  const url = (expectedToken) => {
    const result = new URL(execFileSync(process.execPath, [CLI, 'url'], { env, encoding: 'utf8' }).trim());
    assert.equal(result.hash, `#token=${expectedToken}`);
    return result.origin;
  };
  assert.equal(url('override-token'), 'http://127.0.0.1:7751');
  env.CORTEX_HOST_TOKEN = '';
  env.CORTEX_HOST_URL = 'http://localhost:7752/';
  assert.equal(url(token), 'http://localhost:7752');
  delete env.CORTEX_HOST_PORT;
  delete env.CORTEX_HOST_URL;
  delete env.CORTEX_HOST_TOKEN;
  env.CORTEX_HOST_HOME = join(root, 'absent-host');
  assert.equal(url(''), 'http://127.0.0.1:7717');
});

test('an oversized POST receives a 413 JSON refusal before the connection closes', async () => {
  const body = JSON.stringify({ prompt: 'x'.repeat(2_000_000) });
  for (const headers of [{ 'content-length': Buffer.byteLength(body) }, { 'transfer-encoding': 'chunked' }]) {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/v1/sessions`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, headers: res.headers, error: JSON.parse(text).error }); }
          catch (err) { reject(err); }
        });
      });
      req.on('error', reject);
      req.setTimeout(5000, () => req.destroy(new Error('No refusal arrived')));
      req.end(body);
    });
    assert.equal(response.status, 413);
    assert.match(response.headers['content-type'], /^application\/json/);
    assert.equal(response.headers.connection, 'close');
    assert.equal(response.error.code, 'body_too_large');
    assert.match(response.error.message, /2 MB/);
    assert.match(response.error.fix, /shorter message/);
  }
});

test('a request under another host name is refused (DNS rebinding)', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/v1`, { headers: { host: 'evil.example', authorization: `Bearer ${token}` } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(status, 421);
});

test('llms.txt, openapi.json and MCP are generated from the one operations list', async () => {
  const llms = await call('GET', '/llms.txt', undefined, { auth: null });
  assert.equal(llms.status, 200);
  const api = await call('GET', '/openapi.json', undefined, { auth: null });
  assert.equal(api.status, 200);
  const paths = JSON.stringify(api.json.paths);
  for (const op of OPS) {
    assert.ok(llms.text.includes(op.name), `llms.txt names ${op.name}`);
    assert.ok(paths.includes(op.name), `openapi.json names ${op.name}`);
  }
  assert.ok(!llms.text.includes(token), 'the public instructions never contain the token');
});

test('live OpenAPI uses the address it was fetched from and the generated reference OpenAPI keeps the default', async () => {
  const { status, json: api } = await call('GET', '/openapi.json', undefined, { auth: null });
  assert.equal(status, 200);
  assert.equal(api.servers[0].url, '/');
  assert.equal(new URL(api.servers[0].url, base + '/openapi.json').href, base + '/');
  const published = JSON.parse(readFileSync(new URL('../../../docs/generated/openapi.json', import.meta.url), 'utf8'));
  assert.equal(published.servers[0].url, 'http://127.0.0.1:7717');
  assert.match(published.servers[0].description, /your own host/i);
});

test('OpenAPI points at the host and documents JSON and SSE event responses', async () => {
  const { json: api } = await call('GET', '/openapi.json', undefined, { auth: null });
  const events = api.paths['/v1/sessions/{id}/events'].get;
  const json = events.responses[200].content['application/json'].schema;
  assert.deepEqual(Object.keys(events.responses[200].content), ['application/json', 'text/event-stream']);
  assert.equal(json.type, 'object');
  assert.deepEqual(json.required, ['events', 'next_after']);
  const stream = events.responses[200].content['text/event-stream'].schema;
  assert.equal(stream.type, 'string');
  assert.match(stream.description, /id:.*event:.*data:.*blank line/);
  assert.match(events.responses[200].description, /application\/json/);
  assert.match(events.responses[200].description, /text\/event-stream/);
  assert.match(events.responses[200].description, /id:.*event:.*data:.*blank line/);
  assert.ok(events.parameters.some((p) => p.in === 'header' && p.name === 'Last-Event-ID'));
  const feed = api.paths['/v1/events'].get;
  assert.deepEqual(Object.keys(feed.responses[200].content), ['text/event-stream']);
  const schema = feed.responses[200].content['text/event-stream'].schema;
  assert.equal(schema.type, 'string');
  assert.match(schema.description, /id:.*event:.*data:.*blank line/);
});

test('live and generated reference OpenAPI describe terminal output as framed SSE text', async () => {
  const { status, json: live } = await call('GET', '/openapi.json', undefined, { auth: null });
  assert.equal(status, 200);
  const published = JSON.parse(readFileSync(new URL('../../../docs/generated/openapi.json', import.meta.url), 'utf8'));
  for (const api of [live, published]) {
    const output = api.paths['/v1/terminals/{id}/output'].get.responses[200];
    assert.deepEqual(Object.keys(output.content), ['text/event-stream']);
    const { schema } = output.content['text/event-stream'];
    assert.equal(schema.type, 'string');
    assert.match(schema.description, /event: output.*data:.*JSON object.*blank line/);
    assert.match(schema.description, /encoding.*base64.*data.*terminal bytes/);
    assert.match(schema.description, /replay frame.*state.*UTF-8 prefix/);
    assert.match(output.description, /text\/event-stream/);
  }
});

test('a session runs a turn; an agent can wait for the end and read the answer', async () => {
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, prompt: 'hello there' });
  const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  assert.equal(w.reason, 'turn_completed');
  assert.equal(w.last_message, 'You said: hello there');
  assert.equal(w.session.state, 'idle');
  const { events } = await ok('GET', `/v1/sessions/${s.id}/events`);
  assert.deepEqual(types(events).filter((t) => t.startsWith('turn.') || t === 'session.created'), ['session.created', 'turn.started', 'turn.completed']);
  assert.ok(!types(events).includes('message.delta'), 'streaming fragments are never stored');
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1), 'sequence numbers have no gaps');
  // the log is a plain file a person or an agent can read
  const log = readFileSync(join(home, 'sessions', s.id, 'events.jsonl'), 'utf8').trim().split('\n');
  assert.equal(log.length, events.length);
  // a second wait from next_after reports idle, not the old turn again
  const again = await ok('GET', `/v1/sessions/${s.id}/wait?after=${w.next_after}&timeout_s=1`);
  assert.equal(again.reason, 'idle');
});

test('in ask mode an edit waits for the person; allow lets it through', async () => {
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, prompt: 'please edit it' });
  const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  assert.equal(w.reason, 'permission_requested');
  assert.equal(w.session.state, 'waiting');
  assert.equal(w.pending_permissions.length, 1);
  const perm = w.pending_permissions[0];
  assert.equal(perm.kind, 'edit');
  const listed = await ok('GET', '/v1/permissions');
  assert.ok(listed.permissions.some((p) => p.id === perm.id));
  await ok('POST', `/v1/permissions/${perm.id}`, { decision: 'allow' });
  const twice = await call('POST', `/v1/permissions/${perm.id}`, { decision: 'allow' });
  assert.ok([404, 409].includes(twice.status), 'a request is answered once');
  const end = await ok('GET', `/v1/sessions/${s.id}/wait?after=${w.next_after}&timeout_s=10`);
  assert.equal(end.reason, 'turn_completed');
  assert.equal(end.last_message, 'Done: wrote demo.txt.');
});

test('deny reaches the agent as a refusal', async () => {
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, prompt: 'edit again' });
  const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  await ok('POST', `/v1/permissions/${w.pending_permissions[0].id}`, { decision: 'deny', note: 'not today' });
  const end = await ok('GET', `/v1/sessions/${s.id}/wait?after=${w.next_after}&timeout_s=10`);
  assert.equal(end.last_message, 'Not written: you declined.');
  const { events } = await ok('GET', `/v1/sessions/${s.id}/events`);
  assert.equal(events.find((e) => e.type === 'permission.resolved').data.decision, 'deny');
});

test('full mode never waits, and says so in the log', async () => {
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, mode: 'full', prompt: 'edit now' });
  const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  assert.equal(w.reason, 'turn_completed');
  const { events } = await ok('GET', `/v1/sessions/${s.id}/events`);
  assert.ok(types(events).includes('permission.auto'));
  assert.ok(!types(events).includes('permission.requested'));
});

test('a running turn can be stopped, and a second message has to wait its turn', async () => {
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, prompt: 'slow one two three four five six seven eight nine ten' });
  const busy = await call('POST', `/v1/sessions/${s.id}/turns`, { text: 'another' });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.error.code, 'turn_in_progress');
  await ok('POST', `/v1/sessions/${s.id}/interrupt`);
  const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  assert.equal(w.reason, 'turn_completed');
  assert.equal(w.events.find((e) => e.type === 'turn.completed').data.stop_reason, 'cancelled');
  const idle = await call('POST', `/v1/sessions/${s.id}/interrupt`);
  assert.equal(idle.json.error.code, 'nothing_running');
});

test('a failed turn carries a code, a message and a fix', async () => {
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, prompt: 'please fail' });
  const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  assert.equal(w.reason, 'turn_failed');
  const failed = w.events.find((e) => e.type === 'turn.failed').data;
  assert.equal(failed.code, 'mock_failure');
  assert.ok(failed.message && failed.fix);
  assert.equal(w.session.state, 'idle', 'the session can take another message after a failure');
});

test('every refusal names the field and says how to fix it', async () => {
  const cases = [
    [['POST', '/v1/sessions', { cwd: project }], 400, 'missing_field', 'agent'],
    [['POST', '/v1/sessions', { agent: 'nope', cwd: project }], 404, 'unknown_agent', null],
    [['POST', '/v1/sessions', { agent: 'mock', cwd: join(root, 'missing') }], 400, 'bad_cwd', 'cwd'],
    [['POST', '/v1/sessions', { agent: 'mock', cwd: project, mode: 'yolo' }], 400, null, 'mode'],
    [['POST', '/v1/sessions', '{not json'], 400, 'bad_json', null],
    [['GET', '/v1/sessions/ses_none'], 404, 'unknown_session', 'id'],
    [['GET', '/v1/nothing'], 404, 'not_found', null],
    [['PUT', '/v1/sessions'], 405, 'method_not_allowed', null],
    [['POST', '/v1/races', { prompt: 'x', cwd: project, agents: ['mock'] }], 400, 'bad_field', 'agents'],
  ];
  for (const [args, status, code, field] of cases) {
    const r = await call(...args);
    assert.equal(r.status, status, `${args[0]} ${args[1]} -> ${r.text}`);
    if (code) assert.equal(r.json.error.code, code);
    if (field) assert.equal(r.json.error.field, field);
    assert.ok(r.json.error.message.length > 10 && r.json.error.fix.length > 10, 'message and fix are present');
  }
});

// Count the top-level arguments of a call from just after its opening parenthesis. A trailing comma with nothing
// after it does not count as an argument, and neither does a comment.
function countArgs(source, start) {
  let depth = 0;
  let commas = 0;
  let content = false;
  for (const { text } of javascriptTokens(source, start)) {
    if ('([{'.includes(text)) {
      depth += 1;
      content = true;
    } else if (')]}'.includes(text)) {
      if (depth === 0) break;
      depth -= 1;
    } else if (text === ',' && depth === 0) {
      commas += 1;
      content = false;
    } else content = true;
  }
  return commas + (content ? 1 : 0);
}

function* badFieldCalls(source) {
  // Ask for tokens inside ${...}. Argument counting starts a new scan at the call, so this does not
  // change the argument count of a call that is already outside a template.
  const tokens = [...javascriptTokens(source, 0, true)];
  for (const [index, token] of tokens.entries()) {
    if (token.text !== 'new') continue;
    const [, constructor, open, status, comma, code, afterCode] = tokens.slice(index, index + 7);
    if (constructor?.text === 'ApiError' && open?.text === '(' && /^\d+$/.test(status?.text) && comma?.text === ','
      && code?.kind === 'string' && decodeStringLiteral(code.text) === 'bad_field' && afterCode?.text === ',') {
      yield { index: token.start, start: open.end };
    }
  }
}

test('the bad_field scan counts arguments, not a trailing comma or a comment', () => {
  const args = (source) => countArgs(source, source.indexOf('(') + 1);
  assert.equal(args("new ApiError(400, 'bad_field', 'm', 'f',\n  // the field\n)"), 4);
  assert.equal(args("new ApiError(400, 'bad_field', 'm', 'f', /* the field */)"), 4);
  assert.equal(args("new ApiError(400, 'bad_field', 'm', 'f', 'x',\n)"), 5);
  assert.equal(args("new ApiError(400, 'bad_field', 'm', fix(a, b), 'x', // the field\n)"), 5);
  assert.equal(args("new ApiError(400, 'bad_field', 'it\\'s, here', 'f / g', 'x')"), 5);
});

test('the bad_field scan ignores a comma inside a regular expression argument', () => {
  const source = "new ApiError(400, 'bad_field', 'm', /a,b/)";
  const [call] = badFieldCalls(source);
  assert.ok(call);
  assert.equal(countArgs(source, call.start), 4);
});

test('the bad_field scan skips commented-out calls', () => {
  const source = "// new ApiError(400, 'bad_field', 'm', 'f')\r\n"
    + "/* new ApiError(400, 'bad_field', 'm', 'f') */";
  assert.deepEqual([...badFieldCalls(source)], []);
});

test('the bad_field scan finds double-quoted codes', () => {
  const source = 'new ApiError(400, "bad_field", "m", "f")';
  const calls = [...badFieldCalls(source)];
  assert.equal(calls.length, 1);
  assert.equal(countArgs(source, calls[0].start), 4);
});

test('the bad_field scan finds a call inside a template interpolation', () => {
  const inside = 'const x = `${new ApiError(400, \'bad_field\', \'m\', \'f\')}`;';
  const calls = [...badFieldCalls(inside)];
  assert.equal(calls.length, 1);
  assert.equal(countArgs(inside, calls[0].start), 4);
  const nested = 'const y = `${`${new ApiError(400, \'bad_field\', \'m\', \'f\')}`}`;';
  const nestedCalls = [...badFieldCalls(nested)];
  assert.equal(nestedCalls.length, 1);
  assert.equal(countArgs(nested, nestedCalls[0].start), 4);
  const text = 'const z = `new ApiError(400, \'bad_field\', \'m\', \'f\')`;';
  assert.deepEqual([...badFieldCalls(text)], []);
});

test('every bad_field refusal in the host names its field', () => {
  const dir = new URL('../src/', import.meta.url);
  const files = ['', 'agents/'].flatMap((sub) => readdirSync(new URL(sub, dir))
    .filter((name) => name.endsWith('.js')).map((name) => new URL(sub + name, dir)));
  let seen = 0;
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const { index, start } of badFieldCalls(source)) {
      // The arguments are status, code, message, fix and field.
      const args = countArgs(source, start);
      seen += 1;
      const line = source.slice(0, index).split('\n').length;
      assert.equal(args, 5, `${file.pathname.split('/src/')[1]}:${line} must pass the field`);
    }
  }
  assert.ok(seen > 10, 'the scan found the bad_field refusals');
});

test('the event stream replays from a sequence number and then stays open', async () => {
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, prompt: 'replay me' });
  await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  const ctl = new AbortController();
  const res = await fetch(`${base}/v1/sessions/${s.id}/events?after=2`, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' }, signal: ctl.signal });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader(); let text = '';
  while (!text.includes(': ready')) { const { value, done } = await reader.read(); if (done) break; text += Buffer.from(value).toString('utf8'); }
  ctl.abort();
  const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
  assert.ok(ids.length > 0 && ids.every((n) => n > 2), `only events after 2 are replayed, got ${ids}`);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
  const json = await fetch(`${base}/v1/sessions/${s.id}/events?after=2`, { headers: { authorization: `Bearer ${token}` } });
  assert.match(json.headers.get('content-type'), /application\/json/);
  const { events, next_after } = await json.json();
  const frames = [...text.matchAll(/^data: (.+)$/gm)].map((match) => JSON.parse(match[1]));
  assert.deepEqual(frames, events);
  assert.equal(next_after, ids.at(-1));
});

test('a closed session refuses new messages and keeps its log', async () => {
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: project });
  await ok('DELETE', `/v1/sessions/${s.id}`);
  const r = await call('POST', `/v1/sessions/${s.id}/turns`, { text: 'hello' });
  assert.equal(r.json.error.code, 'session_closed');
  assert.ok(existsSync(join(home, 'sessions', s.id, 'events.jsonl')));
});

test('a race gives the same task to several agents and reports when all are done', async () => {
  const race = await ok('POST', '/v1/races', { prompt: 'hello race', cwd: project, agents: ['mock', 'mock'] });
  assert.equal(race.sessions.length, 2);
  for (const s of race.sessions) await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  const done = await ok('GET', `/v1/races/${race.id}`);
  assert.equal(done.done, true);
  assert.ok(done.sessions.every((s) => s.last_message === 'You said: hello race'));
});

test('a local model reads a file through the built-in tools, with no account anywhere', async () => {
  const agents = await ok('GET', '/v1/agents?fresh=true');
  const fake = agents.agents.find((a) => a.id === 'fake');
  assert.ok(fake?.available, 'the configured provider is detected');
  assert.equal(fake.runs, 'local');
  script = [toolCall('read_file', { path: 'notes.txt' }), say('The word is PERSIMMON.')];
  modelCalls.length = 0;
  const s = await ok('POST', '/v1/sessions', { agent: 'fake', cwd: project, prompt: 'What is the word in notes.txt?' });
  const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=15`);
  assert.equal(w.reason, 'turn_completed', JSON.stringify(w.events.slice(-2)));
  assert.equal(w.last_message, 'The word is PERSIMMON.');
  const toolResult = modelCalls[1].messages.find((m) => m.role === 'tool');
  assert.match(toolResult.content, /PERSIMMON/);
});

test('the model API key goes in request headers and stays out of session files', async () => {
  const key = 'synthetic-model-test-value';
  process.env.CORTEX_TEST_MODEL_KEY = key;
  try {
    modelRequests.length = 0;
    const listing = await ok('GET', '/v1/agents?fresh=true');
    assert.equal(listing.agents.find((a) => a.id === 'keyed').available, true);
    script = [say('Model reply.')];
    const s = await ok('POST', '/v1/sessions', { agent: 'keyed', cwd: project, model: 'fake-1', prompt: 'Hello' });
    const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
    assert.equal(w.reason, 'turn_completed');
    assert.deepEqual(modelRequests.filter((r) => r.authorization === `Bearer ${key}`).map((r) => r.path),
      ['/v1/models', '/v1/chat/completions']);
    for (const file of ['session.json', 'events.jsonl', 'local-history.json']) {
      assert.ok(!readFileSync(join(home, 'sessions', s.id, file), 'utf8').includes(key), file);
    }
  } finally {
    delete process.env.CORTEX_TEST_MODEL_KEY;
  }
});

test('model discovery does not follow a redirect away from its configured endpoint', async () => {
  const { buildAdapters } = await import('../src/agents/index.js');
  const base_url = `http://127.0.0.1:${model.address().port}/redirect`;
  const adapters = buildAdapters({ providers: [{ id: 'redirect', base_url }] });
  modelRequests.length = 0;
  assert.equal(await adapters.get('redirect').detect(), null);
  assert.deepEqual(modelRequests.map((r) => r.path), ['/redirect/models']);
});

test('the local tools cannot read outside the project folder', async () => {
  script = [toolCall('read_file', { path: '../outside.txt' }), say('I could not read it.')];
  modelCalls.length = 0;
  const s = await ok('POST', '/v1/sessions', { agent: 'fake', cwd: project, prompt: 'Read ../outside.txt' });
  const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=15`);
  assert.equal(w.reason, 'turn_completed');
  const toolResult = modelCalls[1].messages.find((m) => m.role === 'tool');
  assert.ok(!toolResult.content.includes('SECRET-OUTSIDE'));
  assert.match(toolResult.content, /outside the project folder/);
});

test('the search tool treats a folder name that looks like an option as a path', async () => {
  // HARDEN-T r1 codex F1: grep reads a lone `-` as standard input even after `--`.
  for (const [folder, shown] of [['-l', /^-l\/note\.txt:1:NEEDLE-IN-DASH-FOLDER$/m], ['-', /^\.\/-\/note\.txt:1:NEEDLE-IN-DASH-FOLDER$/m]]) {
    mkdirSync(join(project, folder), { recursive: true });
    writeFileSync(join(project, folder, 'note.txt'), 'NEEDLE-IN-DASH-FOLDER\n');
    try {
      script = [toolCall('search', { pattern: 'NEEDLE-IN-DASH', path: folder }), say('Found it.')];
      modelCalls.length = 0;
      const s = await ok('POST', '/v1/sessions', { agent: 'fake', cwd: project, prompt: `Search the ${folder} folder` });
      const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=15`);
      assert.equal(w.reason, 'turn_completed');
      const toolResult = modelCalls[1].messages.find((m) => m.role === 'tool');
      assert.match(toolResult.content, shown, toolResult.content);
    } finally {
      rmSync(join(project, folder), { recursive: true, force: true });
    }
  }
});

test('the local tools cannot write through a link that leads outside, even to a file that does not exist yet', async () => {
  symlinkSync(join(root, 'not-there-yet.txt'), join(project, 'dangling-link'));
  symlinkSync(join(root, 'outside.txt'), join(project, 'live-link'));
  mkdirSync(join(root, 'elsewhere'));
  symlinkSync(join(root, 'elsewhere'), join(project, 'dir-link'));
  for (const path of ['dangling-link', 'live-link', 'dir-link/new.txt']) {
    script = [toolCall('write_file', { path, content: 'WRITTEN-OUTSIDE' }), say('Done.')];
    modelCalls.length = 0;
    const s = await ok('POST', '/v1/sessions', { agent: 'fake', cwd: project, mode: 'full', prompt: `Write ${path}` });
    const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=15`);
    assert.equal(w.reason, 'turn_completed', path);
    const toolError = modelCalls[1].messages.find((m) => m.role === 'tool').content;
    assert.equal(toolError, path === 'dangling-link'
      ? 'Error: The host refused that path because its existing portion could not be resolved.'
      : 'Error: That path is outside the project folder.', path);
  }
  assert.ok(!existsSync(join(root, 'not-there-yet.txt')), 'a dangling link was not followed');
  assert.equal(readFileSync(join(root, 'outside.txt'), 'utf8'), 'SECRET-OUTSIDE\n');
  assert.ok(!existsSync(join(root, 'elsewhere', 'new.txt')), 'a linked folder was not written into');
  // A path that only looks like it climbs out is still inside.
  script = [toolCall('write_file', { path: '..notes/a.txt', content: 'inside' }), say('Done.')];
  const s = await ok('POST', '/v1/sessions', { agent: 'fake', cwd: project, mode: 'full', prompt: 'Write ..notes/a.txt' });
  await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=15`);
  assert.equal(readFileSync(join(project, '..notes', 'a.txt'), 'utf8'), 'inside');
});

test('the local directory tool lists links without following them', async () => {
  const cwd = join(root, 'listing');
  mkdirSync(cwd);
  mkdirSync(join(cwd, 'actual-directory'));
  writeFileSync(join(cwd, 'file.txt'), 'fixture');
  symlinkSync(root, join(cwd, 'outside-directory'));
  symlinkSync(join(root, 'missing'), join(cwd, 'dangling'));
  script = [toolCall('list_dir', {}), say('Listed.')];
  modelCalls.length = 0;
  const session = await ok('POST', '/v1/sessions', { agent: 'fake', cwd, prompt: 'List the directory' });
  await ok('GET', `/v1/sessions/${session.id}/wait?timeout_s=10`);
  const result = modelCalls[1].messages.find((m) => m.role === 'tool');
  assert.deepEqual(result.content.split('\n').sort(), ['actual-directory/', 'dangling', 'file.txt', 'outside-directory']);
});

async function until(check, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

async function stopsShellGroup(t, close) {
  const cwd = mkdtempSync(join(root, 'command-group-'));
  const pidFile = join(cwd, 'sleep.pid');
  const running = (pid) => {
    const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
    if (stat.error) throw stat.error;
    return stat.status === 0 && !/^Z/.test(stat.stdout.trim());
  };
  script = [toolCall('run_command', { command: 'sleep 1000 & echo "$!" > sleep.pid; wait' })];
  const session = await ok('POST', '/v1/sessions', { agent: 'fake', cwd, mode: 'full', prompt: 'Start a shell command' });
  let pid;
  t.after(() => { if (pid && running(pid)) process.kill(pid, 'SIGKILL'); });
  await until(() => {
    if (!existsSync(pidFile)) return false;
    pid = Number(readFileSync(pidFile, 'utf8'));
    return pid > 1 && running(pid);
  }, 'sleep did not start');
  const path = `/v1/sessions/${session.id}`;
  if (close) assert.equal((await ok('DELETE', path)).state, 'closed');
  else {
    await ok('POST', path + '/interrupt');
    const end = await ok('GET', path + '/wait?timeout_s=5');
    assert.equal(end.events.find((e) => e.type === 'turn.completed').data.stop_reason, 'cancelled');
  }
  await until(() => !running(pid), 'sleep 1000 survived the stop');
}

test('stopping a built-in model turn kills the command and its sleep child', (t) => stopsShellGroup(t, false));
test('closing a built-in model session kills the command and its sleep child', (t) => stopsShellGroup(t, true));

test('a local model asking to run a command waits for the person', async () => {
  script = [toolCall('run_command', { command: 'echo hi-from-test' }), say('Ran it.')];
  const s = await ok('POST', '/v1/sessions', { agent: 'fake', cwd: project, prompt: 'Run echo' });
  const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=15`);
  assert.equal(w.reason, 'permission_requested');
  assert.equal(w.pending_permissions[0].kind, 'execute');
  await ok('POST', `/v1/permissions/${w.pending_permissions[0].id}`, { decision: 'allow' });
  const end = await ok('GET', `/v1/sessions/${s.id}/wait?after=${w.next_after}&timeout_s=15`);
  assert.equal(end.reason, 'turn_completed');
  const done = end.events.find((e) => e.type === 'tool.completed');
  assert.match(done.data.output, /hi-from-test/);
});

test('allowing the local command tool for the session skips its next approval', async () => {
  script = [
    toolCall('run_command', { command: 'echo first' }),
    toolCall('run_command', { command: 'echo second' }),
    say('Ran both.'),
  ];
  const s = await ok('POST', '/v1/sessions', { agent: 'fake', cwd: project, prompt: 'Run two commands' });
  const waiting = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  const [permission] = waiting.pending_permissions;
  assert.equal(permission.tool, 'run_command');
  await ok('POST', `/v1/permissions/${permission.id}`, { decision: 'allow_session' });
  const end = await ok('GET', `/v1/sessions/${s.id}/wait?after=${waiting.next_after}&timeout_s=10`);
  assert.equal(end.reason, 'turn_completed');
  assert.ok(end.events.some((e) => e.type === 'permission.auto' && e.data.tool === 'run_command'));
  assert.ok(end.events.some((e) => e.type === 'tool.completed' && e.data.output === 'second'));
});

test('ask racers share the folder while edits and full use separate worktrees', async () => {
  const repo = join(realpathSync(root), 'race-worktrees');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('commit', '--allow-empty', '-q', '-m', 'first');
  for (const mode of ['ask', 'edits', 'full']) {
    const race = await ok('POST', '/v1/races', { mode, prompt: 'edit one file', cwd: repo, agents: ['mock', 'mock'] });
    assert.equal(race.worktrees.length, mode === 'ask' ? 0 : 2);
    assert.deepEqual(race.sessions.map((s) => s.cwd), mode === 'ask' ? [repo, repo] : race.worktrees);
    for (const s of race.sessions) {
      const w = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
      if (mode === 'ask') {
        assert.equal(w.reason, 'permission_requested');
        await ok('POST', `/v1/permissions/${w.pending_permissions[0].id}`, { decision: 'deny' });
      } else assert.equal(w.reason, 'turn_completed');
    }
  }
});

test('a race picks the installed model for a local agent named without one', async () => {
  script = [say('It returns a greeting.')];
  const race = await ok('POST', '/v1/races', { prompt: 'race local', cwd: project, agents: ['mock', 'fake'] });
  for (const s of race.sessions) await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=15`);
  const done = await ok('GET', `/v1/races/${race.id}`);
  const local = done.sessions.find((s) => s.agent === 'fake');
  assert.equal(local.model, 'fake-1');
  assert.equal(local.last_message, 'It returns a greeting.');
});

test('changes shows what is different in the folder since its last commit, new files included', async () => {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
  git('init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
  git('add', '.'); git('commit', '-q', '-m', 'first');
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: repo });
  const clean = await ok('GET', `/v1/sessions/${s.id}/changes`);
  assert.equal(clean.git, true);
  assert.deepEqual(clean.files, []);
  writeFileSync(join(repo, 'a.txt'), 'one\nTWO\nthree\n');
  writeFileSync(join(repo, 'b.txt'), 'brand new\n');
  const c = await ok('GET', `/v1/sessions/${s.id}/changes`);
  assert.deepEqual(c.files.map((f) => [f.path, f.change, f.added, f.removed]), [['a.txt', 'modified', 2, 1], ['b.txt', 'new', 1, 0]]);
  assert.match(c.patch, /-two\n\+TWO\n\+three/);
  assert.match(c.patch, /\+brand new/);
  assert.equal(c.truncated, false);
  const cut = await ok('GET', `/v1/sessions/${s.id}/changes?max_bytes=1000`);
  assert.equal(cut.truncated, false, 'a small patch fits');
  const plain = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: project });
  const none = await ok('GET', `/v1/sessions/${plain.id}/changes`);
  assert.equal(none.git, false);
  assert.match(none.summary, /not a git repository/);
});

test('the changes patch marks omitted new files and explains the limit', async () => {
  const repo = join(root, 'many-new-files');
  mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  for (let i = 1; i <= 41; i++) {
    writeFileSync(join(repo, `new-${String(i).padStart(2, '0')}.txt`), `new content ${i}\n`);
  }
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: repo });
  const result = await ok('GET', `/v1/sessions/${s.id}/changes`);
  assert.equal(result.files.length, 41);
  assert.equal(result.truncated, true);
  assert.match(result.summary, /1 new file .*40/);
  assert.match(result.patch, /new content 40/);
  assert.doesNotMatch(result.patch, /new content 41/);
  const cut = await ok('GET', `/v1/sessions/${s.id}/changes?max_bytes=1000`);
  assert.match(cut.summary, /character limit/);
});

test('provider locality comes from the URL hostname, even when config sets runs', async () => {
  const { buildAdapters } = await import('../src/agents/index.js');
  const cases = [
    ['http://127.0.0.1.evil.invalid/v1', 'hosted'],
    ['http://127.0.0.1:1234/v1', 'local'],
    ['http://127.20.0.2/v1', 'local'],
    ['http://LOCALHOST/v1', 'local'],
    ['http://[::1]:1234/v1', 'local'],
    ['https://elsewhere.invalid/localhost', 'hosted'],
    ['not a URL', 'hosted'],
  ];
  for (const [base_url, runs] of cases) {
    const adapters = buildAdapters({ providers: [{ id: 'provider', base_url, runs: runs === 'local' ? 'hosted' : 'local' }] });
    assert.equal(adapters.get('provider').runs, runs, base_url);
    assert.equal(adapters.get('ollama').runs, 'local');
    assert.equal(adapters.get('lmstudio').runs, 'local');
  }
});

test('a CLI that exits 1 on its version check is unavailable', async () => {
  const { buildAdapters, detectAgents } = await import('../src/agents/index.js');
  const command = join(bin, 'unready');
  writeFileSync(command, '#!/bin/sh\necho "fixture 1.2.3"\nexit 1\n', { mode: 0o755 });
  const config = { agents: { claude: { command }, unready: { type: 'acp', command } } };
  const allAdapters = buildAdapters(config);
  assert.equal(await allAdapters.get('unready').detect(), null, 'configured ACP must reject the failed probe');
  const adapters = new Map([['claude', allAdapters.get('claude')], ['unready', allAdapters.get('unready')]]);
  const agents = await detectAgents(adapters, config, { fresh: true });
  assert.deepEqual(agents.map(({ id, available, version }) => [id, available, version]), [
    ['claude', false, null], ['unready', false, null],
  ]);
});

test('an approval for a local file replacement shows removals and additions', async () => {
  const path = 'replace.txt';
  const file = join(project, path);
  writeFileSync(file, 'common\nold line\n');
  script = [toolCall('write_file', { path, content: 'common\nnew line\n' }), say('Done.')];
  const s = await ok('POST', '/v1/sessions', { agent: 'fake', cwd: project, prompt: 'Replace the file' });
  const waiting = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  assert.equal(waiting.reason, 'permission_requested');
  const perm = waiting.pending_permissions[0];
  assert.match(perm.input.diff, /@@ -2,1 \+2,1 @@\n-old line\n\+new line/);
  assert.equal(perm.input.content, 'common\nnew line\n');
  assert.equal(readFileSync(file, 'utf8'), 'common\nold line\n');
  await ok('POST', `/v1/permissions/${perm.id}`, { decision: 'allow' });
  await ok('GET', `/v1/sessions/${s.id}/wait?after=${waiting.next_after}&timeout_s=10`);
  assert.equal(readFileSync(file, 'utf8'), 'common\nnew line\n');
});

test('a large local file replacement has a bounded approval with a preview notice', async () => {
  const path = 'replace-large.txt';
  const file = join(project, path);
  writeFileSync(file, 'old\n'.repeat(3000));
  script = [toolCall('write_file', { path, content: 'new\n'.repeat(3000) }), say('Done.')];
  const s = await ok('POST', '/v1/sessions', { agent: 'fake', cwd: project, prompt: 'Replace the large file' });
  const waiting = await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`);
  const perm = waiting.pending_permissions[0];
  assert.equal(perm.input.path, path);
  assert.match(perm.input.diff, /too large to preview/);
  await ok('POST', `/v1/permissions/${perm.id}`, { decision: 'deny' });
  await ok('GET', `/v1/sessions/${s.id}/wait?after=${waiting.next_after}&timeout_s=10`);
  assert.equal(readFileSync(file, 'utf8'), 'old\n'.repeat(3000));
});

test('a registry agent is listed only when its command is installed and answers like a CLI', async () => {
  const { json } = await call('GET', '/v1/agents?fresh=true');
  const byId = Object.fromEntries(json.agents.map((a) => [a.id, a]));
  assert.equal(byId.devin?.available, true);
  assert.equal(byId.devin.support, 'registry');
  assert.equal(byId.goose, undefined, 'a same-named tool that prints no version is not taken for the agent');
  assert.equal(byId.claude.support, 'run');
  assert.ok(json.agents.every((a) => a.available || a.support !== 'registry'));
});

test('a long prompt becomes a title cut at a word and marked as cut', async () => {
  const { brief } = await import('../src/hub.js');
  assert.equal(brief('Fix the bug', 64), 'Fix the bug');
  assert.equal(brief('In greet.js, make greet() fall back to "world" when no name is given. Keep the change small.', 64), 'In greet.js, make greet() fall back to "world" when no name is…');
  assert.equal(brief('first line\nsecond line', 64), 'first line');
  assert.ok(brief('x'.repeat(200), 64).length <= 64);
});

test('the MCP server lists one tool per operation and can call the host', async () => {
  const child = spawn(process.execPath, [CLI, 'mcp'], { env: { ...process.env, CORTEX_HOST_HOME: home, CORTEX_HOST_URL: base }, stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = new Map(); let buf = '';
  const got = (id) => new Promise((resolve) => { const t = setInterval(() => { if (replies.has(id)) { clearInterval(t); resolve(replies.get(id)); } }, 10); });
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) { const m = JSON.parse(line); replies.set(m.id, m); } } });
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  assert.equal((await got(1)).result.serverInfo.name, 'cortex-host');
  send({ id: 2, method: 'tools/list' });
  const tools = (await got(2)).result.tools;
  assert.equal(tools.length, OPS.filter((op) => !op.streamOnly).length);
  assert.ok(tools.every((t) => /^cortex_[a-z_]+$/.test(t.name) && t.description && t.inputSchema.type === 'object'));
  send({ id: 3, method: 'tools/call', params: { name: 'cortex_sessions_create', arguments: { agent: 'mock', cwd: project, prompt: 'from mcp' } } });
  const made = JSON.parse((await got(3)).result.content[0].text);
  assert.match(made.id, /^ses_/);
  send({ id: 4, method: 'tools/call', params: { name: 'cortex_sessions_wait', arguments: { id: made.id, timeout_s: 10 } } });
  assert.equal(JSON.parse((await got(4)).result.content[0].text).last_message, 'You said: from mcp');
  send({ id: 5, method: 'tools/call', params: { name: 'cortex_sessions_create', arguments: { cwd: project } } });
  const bad = (await got(5)).result;
  assert.equal(bad.isError, true);
  assert.equal(JSON.parse(bad.content[0].text).error.code, 'missing_field');
  child.kill();
});

test('after a restart, sessions are still there and a turn cut short says why', async () => {
  const s = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, prompt: 'edit before restart' });
  await ok('GET', `/v1/sessions/${s.id}/wait?timeout_s=10`); // now waiting on an approval
  host.server.closeAllConnections();
  await new Promise((resolve) => host.server.close(resolve));
  await host.stopped;
  host = createHost({ home });
  base = `http://127.0.0.1:${await listen(host.server)}`;
  const view = host.hub.view(host.hub.must(s.id));
  assert.equal(view.state, 'idle');
  assert.equal(view.last_error.code, 'host_restarted');
  assert.ok(host.hub.list({}).length >= 10);
});

test('the JSON call client directs live event feeds to HTTP', async () => {
  const { callOp } = await import('../src/client.js');
  const rejected = callOp('events.feed', {}, { base: 'invalid-for-test', token });
  await assert.rejects(rejected, { code: 'stream_only' });
});
