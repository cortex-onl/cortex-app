// The host, end to end, on the scripted agent and a fake local model. No network, no vendor login.
//   node --test packages/host/test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, statSync, readFileSync, existsSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.CORTEX_HOST_MOCK = '1';
const { createHost } = await import('../src/server.js');
const { OPS } = await import('../src/ops.js');
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

const root = mkdtempSync(join(tmpdir(), 'cortex-host-test-'));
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

// ---- a fake OpenAI-compatible model server: scripted answers, records what it was sent ---------
const modelCalls = [];
let script = [];
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const toolCall = (name, args) => chunk({ tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }) + chunk({}, 'tool_calls');
const say = (text) => chunk({ content: text }) + chunk({}, 'stop');
const model = http.createServer((req, res) => {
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

before(async () => {
  const modelPort = await listen(model);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ providers: [{ id: 'fake', label: 'Fake local model', base_url: `http://127.0.0.1:${modelPort}/v1` }] }));
  host = createHost({ home });
  base = `http://127.0.0.1:${await listen(host.server)}`;
  token = host.token;
});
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
  const paths = JSON.stringify(api.json.paths);
  for (const op of OPS) {
    assert.ok(llms.text.includes(op.name), `llms.txt names ${op.name}`);
    assert.ok(paths.includes(op.name), `openapi.json names ${op.name}`);
  }
  assert.ok(!llms.text.includes(token), 'the public instructions never contain the token');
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
    assert.match(modelCalls[1].messages.find((m) => m.role === 'tool').content, /outside the project folder/, path);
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
  const second = createHost({ home });
  const view = second.hub.view(second.hub.must(s.id));
  assert.equal(view.state, 'idle');
  assert.equal(view.last_error.code, 'host_restarted');
  assert.ok(second.hub.list({}).length >= 10);
  second.hub.shutdown();
});
