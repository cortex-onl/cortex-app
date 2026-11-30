import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createHost } from '../src/server.js';
import { serveMcp } from '../src/mcp.js';
import { buildAdapters } from '../src/agents/index.js';

process.env.CORTEX_HOST_MOCK = '1';
const root = mkdtempSync(join(tmpdir(), 'cortex-checkpoints-test-'));
const home = join(root, 'host');
const script = [];
const model = createServer((req, res) => {
  if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake-1' }] }));
  req.resume();
  req.on('end', () => {
    const frame = script.shift() || { content: 'Done.' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: frame }] })}\n\ndata: [DONE]\n\n`);
  });
});
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
let host, base, config;
before(async () => {
  const modelPort = await listen(model);
  config = {
    agents: Object.fromEntries([...buildAdapters().keys()].map((id) => [id, { command: join(root, 'absent-agent') }])),
    providers: [
      { id: 'ollama', base_url: 'invalid-for-test' },
      { id: 'lmstudio', base_url: 'invalid-for-test' },
      { id: 'fake', base_url: `http://127.0.0.1:${modelPort}/v1` },
    ],
  };
  mkdirSync(home);
  writeFileSync(join(home, 'config.json'), JSON.stringify(config));
  host = createHost({ home });
  base = `http://127.0.0.1:${await listen(host.server)}`;
});
after(async () => {
  await Promise.all([host?.server, model].filter(Boolean).map((server) => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  }));
  rmSync(root, { recursive: true, force: true });
});

async function call(method, path, body, server = host, url = base) {
  const res = await fetch(url + path, {
    method, headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
async function ok(...args) {
  const r = await call(...args);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}
const workspace = () => mkdtempSync(join(root, 'work-'));
const session = async (cwd, agent = 'fake') => '/v1/sessions/' + (await ok('POST', '/v1/sessions', {
  cwd, agent, ...(agent === 'fake' ? { model: 'fake-1', mode: 'full' } : {}),
})).id;
async function turn(path, edits = [], prompt = 'Make the requested edits') {
  for (const [i, [file, content]] of edits.entries()) {
    script.push({ tool_calls: [{
      index: 0, id: `write_${i}`, type: 'function',
      function: { name: 'write_file', arguments: JSON.stringify({ path: file, content }) },
    }] });
  }
  const { after } = await ok('POST', path + '/turns', { text: prompt });
  return ok('GET', path + `/wait?after=${after}&timeout_s=10`);
}
const git = (cwd, ...args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
const read = (dir, name) => readFileSync(join(dir, name), 'utf8');
const write = (dir, name, content) => writeFileSync(join(dir, name), content);
const checkpoints = (path) => ok('GET', path + '/checkpoints');
const restore = (path, turn, at) => ok('POST', path + '/restore', { turn, at });

test('two turns restore files without changing the project repository state', async () => {
  const cwd = workspace();
  git(cwd, 'init', '-q');
  git(cwd, 'config', 'user.name', 'Checkpoint test');
  git(cwd, 'config', 'user.email', 'checkpoint@example.invalid');
  write(cwd, '.gitignore', '*.local\n');
  write(cwd, 'file.txt', 'ORIGINAL\n');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', 'original');
  write(cwd, 'file.txt', 'STASHED\n');
  git(cwd, 'stash', 'push', '-qm', 'before test');
  write(cwd, 'staged.txt', 'ALREADY STAGED\n');
  git(cwd, 'add', 'staged.txt');
  write(cwd, 'keep.local', 'IGNORED\n');

  const hookPath = join(cwd, '.git/hooks/post-index-change');
  writeFileSync(hookPath, '#!/bin/sh\nprintf called > hook-ran\n');
  chmodSync(hookPath, 0o755);
  const hook = readFileSync(hookPath);
  const commands = [
    ['rev-parse', 'HEAD'], ['branch', '-a'], ['ls-files', '-s'], ['stash', 'list'],
    ['status', '--porcelain', '--ignored', '--', 'keep.local'], ['for-each-ref'],
  ];
  const repositoryState = () => [
    ...commands.map((args) => git(cwd, ...args)), readFileSync(join(cwd, '.git/index')), readFileSync(join(cwd, '.git/config')),
  ];
  const before = repositoryState();
  const path = await session(cwd);
  const first = await turn(path, [['file.txt', 'TURN ONE\n']]);
  assert.equal(first.reason, 'turn_completed');
  const events = (await ok('GET', path + '/events')).events;
  const start = events.find((e) => e.type === 'checkpoint.created' && e.data.at === 'start');
  const end = events.find((e) => e.type === 'checkpoint.created' && e.data.at === 'end');
  assert.ok(start.seq < events.find((e) => e.type === 'tool.started').seq);
  assert.ok(end.seq < events.find((e) => e.type === 'turn.completed').seq);
  assert.equal((await turn(path, [['file.txt', 'TURN TWO\n'], ['new.txt', 'NEW\n']])).reason, 'turn_completed');
  assert.equal(read(cwd, 'file.txt'), 'TURN TWO\n');
  assert.equal(read(cwd, 'new.txt'), 'NEW\n');

  const listed = await checkpoints(path);
  assert.equal(listed.enabled, true);
  assert.equal(listed.reason, null);
  assert.deepEqual(listed.checkpoints.map(({ turn, at, files }) => [turn, at, files]), [
    [1, 'start', 3], [1, 'end', 3], [2, 'start', 3], [2, 'end', 4],
  ]);
  for (const cp of listed.checkpoints) {
    assert.match(cp.sha, /^[a-f0-9]{40,64}$/);
    assert.ok(Number.isFinite(Date.parse(cp.created_at)));
  }
  assert.deepEqual(repositoryState(), before);
  await restore(path, 1, 'start');
  assert.equal(read(cwd, 'file.txt'), 'ORIGINAL\n');
  assert.equal(read(cwd, 'staged.txt'), 'ALREADY STAGED\n');
  assert.ok(!existsSync(join(cwd, 'new.txt')));
  assert.equal(read(cwd, 'keep.local'), 'IGNORED\n');
  assert.deepEqual(repositoryState(), before);
  assert.deepEqual(readFileSync(hookPath), hook);
  assert.ok(!existsSync(join(cwd, 'hook-ran')));
});

test('restore refuses while a turn waits for approval', async () => {
  const cwd = workspace();
  const path = await session(cwd, 'mock');
  assert.equal((await turn(path, [], 'edit')).reason, 'permission_requested');
  const r = await call('POST', path + '/restore', { turn: 1 });
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'turn_in_progress');
  const other = await session(cwd, 'mock');
  const overlapping = await call('POST', other + '/restore', { turn: 1 });
  assert.equal(overlapping.status, 409);
  assert.equal(overlapping.data.error.code, 'turn_in_progress');
  const pending = (await ok('GET', '/v1/permissions')).permissions[0];
  await ok('POST', `/v1/permissions/${pending.id}`, { decision: 'deny' });
  await ok('GET', path + '/wait?after=' + (await ok('GET', path)).seq);
});

test('restoring the saved_as checkpoint puts back the pre-restore files', async () => {
  const cwd = workspace();
  write(cwd, 'file.txt', 'before\n');
  const path = await session(cwd);
  await turn(path, [['file.txt', 'after\n']]);
  write(cwd, 'manual.txt', 'manual edit\n');
  const fraction = await call('POST', path + '/restore', { turn: 1.5 });
  assert.equal(fraction.status, 400);
  assert.equal(fraction.data.error.field, 'turn');
  assert.equal(read(cwd, 'file.txt'), 'after\n');
  const first = await restore(path, 1);
  assert.ok(Number.isSafeInteger(first.saved_as));
  assert.equal(read(cwd, 'file.txt'), 'before\n');
  assert.ok(!existsSync(join(cwd, 'manual.txt')));
  const listed = (await checkpoints(path)).checkpoints;
  const saved = listed.find((cp) => cp.turn === first.saved_as);
  assert.equal(saved?.at, 'start');
  const history = (await ok('GET', path + '/events')).events;
  const created = history.find((e) => e.type === 'checkpoint.created' && e.data.turn === first.saved_as);
  const restored = history.find((e) => e.type === 'checkpoint.restored');
  assert.ok(created.seq < restored.seq);
  assert.deepEqual(restored.data, { turn: 1, at: 'start', sha: first.sha, saved_as: first.saved_as });
  await restore(path, first.saved_as);
  assert.equal(read(cwd, 'file.txt'), 'after\n');
  assert.equal(read(cwd, 'manual.txt'), 'manual edit\n');
});

test('undo restores files when the target checkpoint changed ignore rules', async () => {
  const cwd = workspace();
  write(cwd, '.gitignore', 'scratch.txt\n');
  const path = await session(cwd);
  await turn(path, [['.gitignore', '*.local\n'], ['scratch.txt', 'bring this back\n']]);
  const { saved_as } = await restore(path, 1);
  assert.equal(read(cwd, '.gitignore'), 'scratch.txt\n');
  assert.ok(!existsSync(join(cwd, 'scratch.txt')));
  await restore(path, saved_as);
  assert.equal(read(cwd, '.gitignore'), '*.local\n');
  assert.equal(read(cwd, 'scratch.txt'), 'bring this back\n');
});

test('per-turn changes compare only that turn and retain patch limits', async () => {
  const cwd = workspace();
  write(cwd, 'file.txt', 'original\n');
  const path = await session(cwd);
  await turn(path, [['file.txt', 'turn one\n'], ['first.txt', 'first turn only\n']]);
  await turn(path, [['file.txt', 'turn two\n'], ['second.txt', 'second turn only\n']]);
  write(cwd, 'file.txt', 'not in the turn\n');
  const diff = await ok('GET', path + '/changes?turn=2');
  assert.equal(diff.truncated, false);
  assert.deepEqual(diff.files, [
    { path: 'file.txt', change: 'modified', added: 1, removed: 1 },
    { path: 'second.txt', change: 'new', added: 1, removed: 0 },
  ]);
  assert.match(diff.patch, /-turn one\n\+turn two\n/);
  assert.match(diff.patch, /\+second turn only/);
  assert.doesNotMatch(diff.patch, /original|first\.txt|not in the turn/);

  const mockPath = await session(cwd, 'mock');
  const { after } = await ok('POST', mockPath + '/turns', { text: 'edit' });
  assert.equal((await ok('GET', mockPath + `/wait?after=${after}`)).reason, 'permission_requested');
  for (let i = 0; i < 42; i++) write(cwd, `new-${String(i).padStart(2, '0')}`, 'some new content\n');
  const pending = (await ok('GET', '/v1/permissions')).permissions[0];
  await ok('POST', `/v1/permissions/${pending.id}`, { decision: 'deny' });
  assert.equal((await ok('GET', mockPath + `/wait?after=${after}`)).reason, 'turn_completed');
  const many = await ok('GET', mockPath + '/changes?turn=1');
  assert.equal(many.files.length, 42);
  assert.equal(many.truncated, true);
  assert.match(many.summary, /2 new files were left out/);
  assert.match(many.patch, /new-39/);
  assert.doesNotMatch(many.patch, /new-40/);
  const short = await ok('GET', mockPath + '/changes?turn=1&max_bytes=1000');
  assert.ok(short.patch.length <= 1000 && short.truncated);
  assert.match(short.summary, /1000-character limit/);
});

test('a non-repository has start and end checkpoints even for a failed turn', async () => {
  const cwd = workspace();
  const path = await session(cwd, 'mock');
  write(cwd, 'file.txt', 'first\n');
  assert.equal((await turn(path, [], 'fail')).reason, 'turn_failed');
  assert.deepEqual((await checkpoints(path)).checkpoints.map((cp) => cp.at), ['start', 'end']);
  write(cwd, 'file.txt', 'second\n');
  await restore(path, 1, 'end');
  assert.equal(read(cwd, 'file.txt'), 'first\n');
  assert.ok(!existsSync(join(cwd, '.git')));
});

test('ignored files are neither captured nor deleted by restore', async () => {
  const cwd = workspace();
  mkdirSync(join(cwd, 'nested'));
  write(cwd, 'nested/.gitignore', '*.local\n');
  write(cwd, 'nested/existing.local', 'original ignored\n');
  write(cwd, 'visible.txt', 'before\n');
  const path = await session(cwd);
  await turn(path, [['nested/existing.local', 'changed ignored\n'], ['visible.txt', 'after\n']]);
  write(cwd, 'nested/new.local', 'new ignored\n');
  const listed = (await checkpoints(path)).checkpoints;
  assert.deepEqual(listed.map((cp) => cp.files), [2, 2]);
  const diff = await ok('GET', path + '/changes?turn=1');
  assert.deepEqual(diff.files.map((f) => f.path), ['visible.txt']);
  await restore(path, 1);
  assert.equal(read(cwd, 'nested/existing.local'), 'changed ignored\n');
  assert.equal(read(cwd, 'nested/new.local'), 'new ignored\n');
});

test('restore refuses collisions with ignored files before changing the workspace', async () => {
  const cwd = workspace();
  write(cwd, 'replace.txt', 'old\n');
  write(cwd, 'same-path.txt', 'old\n');
  write(cwd, 'other.txt', 'old\n');
  const path = await session(cwd, 'mock');
  await turn(path);
  rmSync(join(cwd, 'replace.txt'));
  mkdirSync(join(cwd, 'replace.txt'));
  write(cwd, 'replace.txt/leave.local', 'keep directory content\n');
  write(cwd, 'same-path.txt', 'keep ignored file\n');
  write(cwd, 'other.txt', 'keep current content\n');
  write(cwd, '.gitignore', '*.local\n');
  let r = await call('POST', path + '/restore', { turn: 1 });
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'checkpoint_conflict');
  assert.equal(read(cwd, 'replace.txt/leave.local'), 'keep directory content\n');
  rmSync(join(cwd, 'replace.txt'), { recursive: true });
  write(cwd, '.gitignore', 'same-path.txt\n');
  r = await call('POST', path + '/restore', { turn: 1 });
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'checkpoint_conflict');
  assert.equal(read(cwd, 'same-path.txt'), 'keep ignored file\n');
  assert.equal(read(cwd, 'other.txt'), 'keep current content\n');
});

test('restore refuses an ignored symlink in the path to a checkpointed file', async () => {
  const cwd = workspace();
  const outside = workspace();
  mkdirSync(join(cwd, 'sub'));
  write(cwd, 'sub/file.txt', 'before\n');
  write(outside, 'file.txt', 'outside\n');
  const path = await session(cwd, 'mock');
  await turn(path);
  rmSync(join(cwd, 'sub'), { recursive: true });
  symlinkSync(outside, join(cwd, 'sub'));
  write(cwd, '.gitignore', '/sub\n');
  const result = await call('POST', path + '/restore', { turn: 1 });
  assert.equal(result.status, 409);
  assert.equal(result.data.error.code, 'checkpoint_conflict');
  assert.equal(read(cwd, 'sub/file.txt'), 'outside\n');
  assert.equal(read(outside, 'file.txt'), 'outside\n');
});

test('restore preserves raw file bytes and handles symlinks without following them', async () => {
  const cwd = workspace();
  const outside = workspace();
  write(outside, 'file.txt', 'outside\n');
  write(cwd, '.gitattributes', '*.txt text eol=lf ident\n');
  write(cwd, 'file.txt', 'original\r\n$Id$\r\n');
  mkdirSync(join(cwd, 'sub'));
  write(cwd, 'sub/file.txt', 'inside\n');
  const path = await session(cwd, 'mock');
  await turn(path);
  rmSync(join(cwd, 'file.txt'));
  linkSync(join(outside, 'file.txt'), join(cwd, 'file.txt'));
  rmSync(join(cwd, 'sub'), { recursive: true });
  symlinkSync(outside, join(cwd, 'sub'));
  await restore(path, 1);
  assert.equal(read(cwd, 'file.txt'), 'original\r\n$Id$\r\n');
  assert.equal(read(cwd, 'sub/file.txt'), 'inside\n');
  assert.equal(read(outside, 'file.txt'), 'outside\n');
});

test('nested worktree files are checkpointed without touching their Git metadata', async () => {
  const cwd = workspace();
  const nested = join(cwd, 'nested');
  mkdirSync(nested);
  git(nested, 'init', '-q');
  mkdirSync(join(nested, 'ignored-dir'));
  write(nested, '.gitignore', 'ignored-dir/\nlocal.txt\n');
  write(nested, 'ignored-dir/leave.txt', 'leave this\n');
  write(nested, 'file.txt', 'before\n');
  write(nested, 'local.txt', 'ignored\n');
  git(nested, 'add', 'file.txt');
  const index = readFileSync(join(nested, '.git/index'));
  const path = await session(cwd, 'mock');
  await turn(path);
  assert.deepEqual((await checkpoints(path)).checkpoints.map((cp) => cp.files), [2, 2]);
  write(nested, 'file.txt', 'after\n');
  write(nested, 'new.txt', 'new\n');
  await restore(path, 1);
  assert.equal(read(nested, 'file.txt'), 'before\n');
  assert.equal(read(nested, 'ignored-dir/leave.txt'), 'leave this\n');
  assert.equal(read(nested, 'local.txt'), 'ignored\n');
  assert.ok(!existsSync(join(nested, 'new.txt')));
  assert.deepEqual(readFileSync(join(nested, '.git/index')), index);
});

test('checkpoint Git ignores inherited repository and configuration overrides', async () => {
  const cwd = workspace();
  const elsewhere = workspace();
  git(elsewhere, 'init', '-q');
  write(cwd, 'file.txt', 'before\n');
  const original = readFileSync(join(elsewhere, '.git/config'));
  const variables = {
    GIT_DIR: join(elsewhere, '.git'), GIT_WORK_TREE: elsewhere,
    GIT_INDEX_FILE: join(elsewhere, '.git/index'), GIT_COMMON_DIR: join(elsewhere, '.git'),
    GIT_OBJECT_DIRECTORY: join(elsewhere, '.git/objects'),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.bare', GIT_CONFIG_VALUE_0: 'true',
  };
  const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, variables);
    const path = await session(cwd, 'mock');
    await turn(path);
    write(cwd, 'file.txt', 'after\n');
    await restore(path, 1);
    assert.equal(read(cwd, 'file.txt'), 'before\n');
    assert.deepEqual(readFileSync(join(elsewhere, '.git/config')), original);
    assert.ok(!existsSync(join(elsewhere, '.git/index')));
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('configured file and byte limits skip checkpoints and prevent an unsaved restore', async () => {
  const limitHome = join(root, 'limits');
  mkdirSync(limitHome);
  write(limitHome, 'config.json', JSON.stringify({ ...config, checkpoints: { max_files: 1, max_bytes: 16 } }));
  const limited = createHost({ home: limitHome });
  const url = `http://127.0.0.1:${await listen(limited.server)}`;
  const get = (...args) => ok(...args, limited, url);
  try {
    const cwd = workspace();
    write(cwd, 'one', 'short\n');
    const s = await get('POST', '/v1/sessions', { cwd, agent: 'mock', prompt: 'hello' });
    const path = `/v1/sessions/${s.id}`;
    assert.equal((await get('GET', path + '/wait', undefined)).reason, 'turn_completed');
    write(cwd, 'two', 'short\n');
    let r = await call('POST', path + '/restore', { turn: 1 }, limited, url);
    assert.equal(r.data.error.code, 'checkpoint_unavailable');
    assert.equal(read(cwd, 'two'), 'short\n');
    rmSync(join(cwd, 'two'));
    write(cwd, 'one', 'more than sixteen bytes\n');
    const next = await get('POST', path + '/turns', { text: 'another turn' });
    const result = await get('GET', path + `/wait?after=${next.after}`, undefined);
    assert.equal(result.reason, 'turn_completed');
    assert.deepEqual(result.events.filter((e) => e.type === 'checkpoint.skipped').map((e) => e.data.turn), [2, 2]);
    const events = (await get('GET', path + '/events', undefined)).events;
    assert.ok(events.some((e) => e.type === 'checkpoint.skipped' && /1-file/.test(e.data.reason)));
    assert.ok(events.some((e) => e.type === 'checkpoint.skipped' && /16-byte/.test(e.data.reason)));
    r = await call('GET', path + '/changes?turn=2', undefined, limited, url);
    assert.equal(r.data.error.code, 'checkpoint_not_found');
  } finally {
    limited.server.closeAllConnections();
    await new Promise((resolve) => limited.server.close(resolve));
  }
});

test('checkpoint operations and turn input appear in OpenAPI, the host guide and MCP', async () => {
  const api = await ok('GET', '/openapi.json');
  const guide = await (await fetch(base + '/llms.txt')).text();
  const input = new PassThrough();
  const output = new PassThrough();
  serveMcp(input, output);
  const response = new Promise((resolve) => output.once('data', (data) => resolve(JSON.parse(String(data)))));
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  const { result: { tools } } = await response;
  const path = '/v1/sessions/{id}';
  assert.equal(api.paths[path + '/checkpoints'].get.operationId, 'sessions.checkpoints');
  const restoreBody = api.paths[path + '/restore'].post.requestBody.content['application/json'].schema;
  assert.deepEqual(restoreBody.required, ['turn']);
  assert.equal(restoreBody.properties.at.default, 'start');
  assert.equal(api.paths[path + '/changes'].get.parameters.find((p) => p.name === 'turn').required, false);
  assert.match(guide, /### sessions\.checkpoints/);
  assert.match(guide, /### sessions\.restore/);
  assert.ok(tools.some((t) => t.name === 'cortex_sessions_checkpoints'));
  assert.deepEqual(tools.find((t) => t.name === 'cortex_sessions_restore').inputSchema.required, ['id', 'turn']);
  assert.equal(tools.find((t) => t.name === 'cortex_sessions_changes').inputSchema.properties.turn.type, 'integer');
});
