import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createHost } from '../src/server.js';
import { serveMcp } from '../src/mcp.js';
import { setTimeout as delay } from 'node:timers/promises';
import { which } from '../src/util.js';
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
// Awaited at import, not in a before hook: Node 22.0's runner does not await a top-level async before hook.
await (async () => {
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
})();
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
  assert.equal(api.paths[path + '/checkpoints'].delete.operationId, 'sessions.purge_checkpoints');
  const restoreBody = api.paths[path + '/restore'].post.requestBody.content['application/json'].schema;
  assert.deepEqual(restoreBody.required, ['turn']);
  assert.equal(restoreBody.properties.at.default, 'start');
  assert.equal(api.paths[path + '/changes'].get.parameters.find((p) => p.name === 'turn').required, false);
  assert.match(guide, /### sessions\.checkpoints/);
  assert.match(guide, /### sessions\.restore/);
  assert.match(guide, /### sessions\.purge_checkpoints/);
  assert.ok(tools.some((t) => t.name === 'cortex_sessions_checkpoints'));
  assert.deepEqual(tools.find((t) => t.name === 'cortex_sessions_purge_checkpoints').inputSchema.required, ['id']);
  assert.deepEqual(tools.find((t) => t.name === 'cortex_sessions_restore').inputSchema.required, ['id', 'turn']);
  assert.equal(tools.find((t) => t.name === 'cortex_sessions_changes').inputSchema.properties.turn.type, 'integer');
});

test('restore and undo preserve private file and directory modes', async () => {
  const cwd = workspace();
  const oldUmask = process.umask(0o022);
  try {
    mkdirSync(join(cwd, 'private'), { mode: 0o700 });
    write(cwd, 'private/key', 'private original');
    chmodSync(join(cwd, 'private/key'), 0o600);
    write(cwd, 'secret', 'secret original');
    chmodSync(join(cwd, 'secret'), 0o600);
    const path = await session(cwd, 'mock');
    await turn(path);
    rmSync(join(cwd, 'private'), { recursive: true });
    write(cwd, 'secret', 'secret current');
    const { saved_as } = await restore(path, 1);
    assert.equal(read(cwd, 'private/key'), 'private original');
    assert.equal(read(cwd, 'secret'), 'secret original');
    assert.deepEqual(['private', 'secret', 'private/key'].map((file) => statSync(join(cwd, file)).mode & 0o777),
      [0o700, 0o600, 0o600]);
    await restore(path, saved_as);
    assert.equal(read(cwd, 'secret'), 'secret current');
    assert.equal(statSync(join(cwd, 'secret')).mode & 0o777, 0o600);
    assert.ok(!existsSync(join(cwd, 'private')));
  } finally { process.umask(oldUmask); }
});

test('repository-local excludes apply below the root of a linked worktree', async () => {
  const repo = workspace();
  const linked = workspace();
  const cwd = join(linked, 'sub');
  git(repo, 'init', '-q');
  git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  git(repo, 'worktree', 'add', '--detach', linked);
  mkdirSync(cwd);
  const exclude = '/sub/secret.txt\n';
  write(repo, '.git/info/exclude', exclude);
  write(cwd, 'secret.txt', 'first private');
  write(cwd, 'visible.txt', 'first visible');
  git(cwd, 'check-ignore', 'secret.txt');
  const path = await session(cwd);
  await turn(path, [['secret.txt', 'second private'], ['visible.txt', 'second visible']]);
  const diff = await ok('GET', path + '/changes?turn=1');
  assert.deepEqual(diff.files.map(({ path }) => path), ['visible.txt']);
  await restore(path, 1);
  assert.equal(read(cwd, 'secret.txt'), 'second private');
  assert.equal(read(cwd, 'visible.txt'), 'first visible');
  assert.equal(read(repo, '.git/info/exclude'), exclude);
});

test('restoring a start checkpoint can delete a file ignored only by linked worktree config', async () => {
  const repo = workspace();
  const cwd = workspace();
  git(repo, 'init', '-q');
  git(repo, 'config', 'extensions.worktreeConfig', 'true');
  git(repo, 'config', '--local', 'core.ignorecase', 'false');
  write(repo, '.gitignore', 'extra.txt\n');
  git(repo, 'add', '.gitignore');
  git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'ignore fixture');
  git(repo, 'worktree', 'add', '--detach', cwd);
  git(cwd, 'config', '--worktree', 'core.ignorecase', 'true');
  assert.equal(git(cwd, 'config', '--local', 'core.ignorecase').toString().trim(), 'false');
  assert.equal(git(cwd, 'config', '--worktree', 'core.ignorecase').toString().trim(), 'true');

  const path = await session(cwd, 'mock');
  assert.equal((await turn(path)).reason, 'turn_completed');
  assert.ok((await checkpoints(path)).checkpoints.some((entry) => entry.turn === 1 && entry.at === 'start'));
  const contents = 'ignored worktree fixture\n';
  write(cwd, 'Extra.txt', contents);
  assert.equal(git(cwd, 'check-ignore', 'Extra.txt').toString().trim(), 'Extra.txt');
  const { saved_as } = await restore(path, 1, 'start');
  assert.ok(!existsSync(join(cwd, 'Extra.txt')));
  await restore(path, saved_as, 'start');
  assert.equal(read(cwd, 'Extra.txt'), contents);

  const clause = /can (?:still )?overwrite, recreate or delete an ignored file/g;
  for (const [file, count] of [
    ['README.md', 2], ['docs/CLAIMS.md', 2], ['packages/host/src/docs.js', 1],
    ['docs/generated/cortex-host.llms.txt', 1], ['site/index.html', 1], ['site/index.md', 1],
  ]) {
    const copy = readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
    assert.equal([...copy.matchAll(clause)].length, count, file);
    assert.doesNotMatch(copy, /overwrite or recreate an ignored file/, file);
  }
});

test('restore refuses to replace an empty ignored directory', async () => {
  const cwd = workspace();
  write(cwd, 'slot', 'checkpointed file');
  const path = await session(cwd, 'mock');
  await turn(path);
  rmSync(join(cwd, 'slot'));
  mkdirSync(join(cwd, 'slot'));
  write(cwd, '.gitignore', 'slot/\n');
  const r = await call('POST', path + '/restore', { turn: 1 });
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'checkpoint_conflict');
  assert.ok(statSync(join(cwd, 'slot')).isDirectory());
});

test('overlapping turns report a shared checkpoint window without attributing edits', async () => {
  const cwd = workspace();
  const first = await session(cwd, 'mock');
  const alias = join(workspace(), 'alias');
  symlinkSync(cwd, alias);
  const second = await session(alias, 'mock');
  for (const path of [first, second]) assert.equal((await turn(path, [], 'edit')).reason, 'permission_requested');
  write(cwd, 'unattributed', 'edited outside either session');
  for (const path of [first, second]) {
    const pending = (await ok('GET', '/v1/permissions')).permissions.find((p) => path.endsWith(p.session_id));
    const { seq } = await ok('GET', path);
    await ok('POST', '/v1/permissions/' + pending.id, { decision: 'deny' });
    await ok('GET', path + '/wait?after=' + seq);
    const diff = await ok('GET', path + '/changes?turn=1');
    assert.deepEqual(diff.files.map(({ path }) => path), ['unattributed']);
    assert.match(diff.summary, /between checkpoints for turn 1/);
    assert.match(diff.summary, /Another session overlapped/);
    assert.match(diff.summary, /can include edits from outside this turn/);
  }
});

test('restore refuses a different directory at the session’s original path', async () => {
  const cwd = workspace();
  write(cwd, 'file', 'original');
  const path = await session(cwd, 'mock');
  await turn(path);
  const moved = cwd + '-moved';
  renameSync(cwd, moved);
  mkdirSync(cwd);
  write(cwd, 'file', 'replacement');
  const r = await call('POST', path + '/restore', { turn: 1 });
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'checkpoint_unavailable');
  assert.equal(read(cwd, 'file'), 'replacement');
  assert.equal(read(moved, 'file'), 'original');
});

test('undo keeps paths ignored when its checkpoint was saved', async () => {
  const cwd = workspace();
  write(cwd, '.gitignore', '*.other\n');
  const path = await session(cwd);
  await turn(path, [['.gitignore', 'keep.txt\n']]);
  write(cwd, 'keep.txt', 'preserve me');
  const { saved_as } = await restore(path, 1);
  assert.equal(read(cwd, 'keep.txt'), 'preserve me');
  await restore(path, saved_as);
  assert.equal(read(cwd, '.gitignore'), 'keep.txt\n');
  assert.equal(read(cwd, 'keep.txt'), 'preserve me');
});

test('later worktree attributes cannot alter an earlier checkpoint diff', async () => {
  const cwd = workspace();
  write(cwd, 'file.txt', 'before\n');
  const path = await session(cwd);
  await turn(path, [['file.txt', 'after\n']]);
  const view = () => ok('GET', path + '/changes?turn=1');
  const expected = await view();
  assert.match(expected.patch, /\+after/);
  write(cwd, '.gitattributes', '*.txt -diff\n');
  assert.deepEqual(await view(), expected);
  await turn(path);
  assert.deepEqual(await view(), expected);
});

test('checkpoint list and diff survive worktree removal and host restart', async () => {
  const repo = workspace();
  git(repo, 'init', '-q');
  git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  const s = await ok('POST', '/v1/sessions', { cwd: repo, agent: 'mock', worktree: true });
  const path = '/v1/sessions/' + s.id;
  await turn(path);
  const previous = await checkpoints(path);
  const diff = await ok('GET', path + '/changes?turn=1');
  await ok('DELETE', path + '?worktree=remove');
  assert.ok(!existsSync(s.cwd));
  assert.deepEqual(await checkpoints(path), previous);
  host.server.closeAllConnections();
  await new Promise((resolve) => host.server.close(resolve));
  await host.stopped;
  host = createHost({ home });
  base = `http://127.0.0.1:${await listen(host.server)}`;
  assert.deepEqual(await ok('GET', path + '/checkpoints'), previous);
  assert.deepEqual(await ok('GET', path + '/changes?turn=1'), diff);
  const r = await call('POST', path + '/restore', { turn: 1 });
  assert.equal(r.status, 409);
  assert.match(r.data.error.message, /folder/);
});

test('an interrupted restore reserves its folder across restart until recovery', async () => {
  const repo = workspace();
  git(repo, 'init', '-q');
  git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  const recoveryHome = join(root, 'recovery');
  mkdirSync(recoveryHome);
  write(recoveryHome, 'config.json', JSON.stringify(config));
  let running, url;
  async function restart() {
    if (running) {
      running.server.closeAllConnections();
      await new Promise((resolve) => running.server.close(resolve));
      await running.stopped;
    }
    running = createHost({ home: recoveryHome });
    url = `http://127.0.0.1:${await listen(running.server)}`;
  }
  await restart();
  const request = (method, route, body) => call(method, route, body, running, url);
  const good = (method, route, body) => ok(method, route, body, running, url);
  const previousPath = process.env.PATH;
  const fixture = workspace();
  const realGit = which('git');
  try {
    const s = await good('POST', '/v1/sessions', { cwd: repo, agent: 'mock', worktree: true });
    const path = '/v1/sessions/' + s.id;
    const peer = await good('POST', '/v1/sessions', { cwd: s.cwd, agent: 'mock' });
    // In the fixed host, race the second file after planning so the worker stops after the first write.
    write(fixture, 'git', `#!/bin/sh
for arg do
  case "$arg" in
    --dry-run) exec "${realGit}" "$@" ;;
    checkout-index) stage=1 ;;
    --no-recurse-submodules) checkout=1 ;;
  esac
done
if [ "$stage" = 1 ]; then
  "${realGit}" "$@" || exit
  printf partial > "${s.cwd}/file"
  exit
fi
if [ "$checkout" = 1 ]; then
  printf original > "${s.cwd}/a-first"
  printf partial > "${s.cwd}/file"
  exit 1
fi
exec "${realGit}" "$@"
`);
    chmodSync(join(fixture, 'git'), 0o700);
    process.env.PATH = fixture + ':' + previousPath;
    write(s.cwd, 'a-first', 'original');
    write(s.cwd, 'file', 'original');
    const { after } = await good('POST', path + '/turns', { text: 'hello' });
    await good('GET', path + '/wait?after=' + after);
    write(s.cwd, 'a-first', 'before restore');
    write(s.cwd, 'file', 'before restore');
    const failed = await request('POST', path + '/restore', { turn: 1 });
    process.env.PATH = previousPath;
    assert.equal(failed.status, 500);
    assert.equal(read(s.cwd, 'file'), 'partial');
    assert.equal(read(s.cwd, 'a-first'), 'original');
    await restart();
    const log = await good('GET', path + '/events');
    const interrupted = log.events.findLast((event) => event.type === 'checkpoint.restore_interrupted');
    assert.ok(interrupted);
    assert.ok(interrupted.data.saved_as < 0);
    const removal = await request('DELETE', path + '?worktree=remove&force=true');
    assert.equal(removal.data.error?.code, 'checkpoint_recovery_required');
    const prompt = await request('POST', '/v1/sessions/' + peer.id + '/turns', { text: 'hello' });
    assert.equal(prompt.data.error?.code, 'checkpoint_recovery_required');
    await good('POST', path + '/restore', { turn: interrupted.data.saved_as });
    assert.equal(read(s.cwd, 'file'), 'before restore');
    assert.equal(read(s.cwd, 'a-first'), 'before restore');
    assert.equal((await request('POST', '/v1/sessions/' + peer.id + '/turns', { text: 'hello' })).status, 200);
  } finally {
    process.env.PATH = previousPath;
    running.server.closeAllConnections();
    await new Promise((resolve) => running.server.close(resolve));
  }
});

test('history quota skips new checkpoints and the purge operation deletes retained objects', async () => {
  const quotaHome = join(root, 'history');
  mkdirSync(quotaHome);
  write(quotaHome, 'config.json', JSON.stringify({ ...config, checkpoints: { max_history_bytes: 150_000 } }));
  const limited = createHost({ home: quotaHome });
  const url = `http://127.0.0.1:${await listen(limited.server)}`;
  const get = (...args) => ok(...args, limited, url);
  try {
    const cwd = workspace();
    const s = await get('POST', '/v1/sessions', { cwd, agent: 'mock' });
    const path = '/v1/sessions/' + s.id;
    const run = async () => {
      const { after } = await get('POST', path + '/turns', { text: 'hello' });
      return get('GET', path + '/wait?after=' + after, undefined);
    };
    writeFileSync(join(cwd, 'file'), randomBytes(80_000));
    await run();
    const shadow = join(quotaHome, 'checkpoints', s.id + '.git');
    const diskUsage = () => git(shadow, 'count-objects', '-v').toString();
    const before = diskUsage();
    for (let n = 0; n < 3; n++) {
      writeFileSync(join(cwd, 'file'), randomBytes(80_000));
      const result = await run();
      assert.equal(result.events.filter((e) => e.type === 'checkpoint.skipped' && /history limit/.test(e.data.reason)).length, 2);
    }
    assert.equal(diskUsage(), before);
    assert.deepEqual((await get('GET', path + '/checkpoints', undefined)).checkpoints.map((cp) => cp.turn), [1, 1]);
    const invitation = await get('POST', '/v1/devices/pairings', { scopes: ['read', 'control'] });
    const { token } = await get('POST', '/v1/pair', { code: invitation.code });
    const refused = await call('DELETE', path + '/checkpoints', undefined, { token }, url);
    assert.equal(refused.status, 403);
    assert.ok(existsSync(shadow));
    await get('DELETE', path + '/checkpoints', undefined);
    assert.ok(!existsSync(shadow));
    assert.deepEqual((await get('GET', path + '/checkpoints', undefined)).checkpoints, []);
    await run();
    assert.deepEqual((await get('GET', path + '/checkpoints', undefined)).checkpoints.map((cp) => cp.turn), [5, 5]);
  } finally {
    limited.server.closeAllConnections();
    await new Promise((resolve) => limited.server.close(resolve));
  }
});

test('restore refuses to put private contents back into a widened directory', async () => {
  const cwd = workspace();
  mkdirSync(join(cwd, 'private'), { mode: 0o700 });
  write(cwd, 'private/file', 'private content');
  chmodSync(join(cwd, 'private/file'), 0o644);
  const path = await session(cwd, 'mock');
  await turn(path);
  write(cwd, 'private/file', 'public content');
  chmodSync(join(cwd, 'private'), 0o755);
  const refused = await call('POST', path + '/restore', { turn: 1 });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error.code, 'checkpoint_conflict');
  assert.equal(read(cwd, 'private/file'), 'public content');
});

test('restore refuses a workspace swapped after Git preflight', async () => {
  const cwd = workspace();
  const path = await session(cwd, 'mock');
  write(cwd, 'file', 'content at checkpoint');
  const moved = cwd + '-moved';
  const bin = workspace();
  const before = process.env.PATH;
  const realGit = which('git');
  write(bin, 'git', `#!/bin/sh
for arg do
  if [ "$arg" = --dry-run ]; then
    "${realGit}" "$@" || exit
    mv "${cwd}" "${moved}"
    mkdir "${cwd}"
    printf 'pre-restore content' > "${cwd}/file"
    exit
  fi
done
exec "${realGit}" "$@"
`);
  chmodSync(join(bin, 'git'), 0o700);
  try {
    process.env.PATH = bin + ':' + before;
    await turn(path);
    write(cwd, 'file', 'pre-restore content');
    const response = await call('POST', path + '/restore', { turn: 1 });
    assert.equal(read(moved, 'file'), 'pre-restore content');
    assert.equal(read(cwd, 'file'), 'pre-restore content');
    assert.equal(response.status, 409);
    assert.equal(response.data.error.code, 'checkpoint_unavailable');
  } finally { process.env.PATH = before; }
});

test('worktree removal refuses while restore has reserved its workspace', async () => {
  const repo = workspace();
  git(repo, 'init', '-q');
  git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  const s = await ok('POST', '/v1/sessions', { cwd: repo, agent: 'mock', worktree: true });
  const path = '/v1/sessions/' + s.id;
  const bin = workspace();
  const ready = join(bin, 'ready');
  const release = join(bin, 'release');
  const before = process.env.PATH;
  const realGit = which('git');
  write(bin, 'git', `#!/bin/sh
for arg do
  case "$arg" in
    --dry-run) exec "${realGit}" "$@" ;;
    --no-recurse-submodules|checkout-index) paused=1 ;;
  esac
done
if [ "$paused" = 1 ]; then
  : > "${ready}"
  while [ ! -e "${release}" ]; do sleep .02; done
fi
exec "${realGit}" "$@"
`);
  chmodSync(join(bin, 'git'), 0o700);
  let pending;
  try {
    process.env.PATH = bin + ':' + before;
    write(s.cwd, 'file', 'before');
    await turn(path);
    write(s.cwd, 'file', 'during');
    pending = call('POST', path + '/restore', { turn: 1 });
    for (let n = 0; n < 200 && !existsSync(ready); n++) await delay(20);
    assert.ok(existsSync(ready));
    const refused = await call('DELETE', path + '?worktree=remove&force=true');
    assert.equal(refused.status, 409);
    assert.equal(refused.data.error.code, 'turn_in_progress');
  } finally {
    write(bin, 'release', '');
    process.env.PATH = before;
    await pending;
  }
  assert.equal((await pending).status, 200);
  assert.equal(read(s.cwd, 'file'), 'before');
});

test('restore handles multiple workspace links to the same outside inode', async () => {
  const cwd = workspace();
  const outside = workspace();
  write(outside, 'outside', 'outside bytes');
  write(cwd, 'first', 'first bytes');
  write(cwd, 'second', 'second bytes');
  const path = await session(cwd, 'mock');
  await turn(path);
  for (const name of ['first', 'second']) {
    rmSync(join(cwd, name));
    linkSync(join(outside, 'outside'), join(cwd, name));
  }
  await restore(path, 1);
  assert.equal(read(cwd, 'first'), 'first bytes');
  assert.equal(read(cwd, 'second'), 'second bytes');
  assert.equal(read(outside, 'outside'), 'outside bytes');
  assert.equal(statSync(join(outside, 'outside')).nlink, 1);
});

test('checkpoint ignore rules match names with the repository’s core.ignorecase', async () => {
  // Site round 18 codex F9: the shadow repository matches ignore rules with the source repository's case rule.
  for (const ignoreCase of [true, false]) {
    const cwd = workspace();
    execFileSync('git', ['init', '-q', cwd]);
    execFileSync('git', ['-C', cwd, 'config', 'core.ignorecase', String(ignoreCase)]);
    write(cwd, '.gitignore', 'fixture.txt\n');
    write(cwd, 'Fixture.txt', 'case fixture\n');
    const ignored = spawnSync('git', ['-C', cwd, 'check-ignore', '-q', 'Fixture.txt']).status === 0;
    assert.equal(ignored, ignoreCase, `git check-ignore with core.ignorecase=${ignoreCase}`);
    const path = await session(cwd);
    await turn(path, [['visible.txt', 'after\n']]);
    const listed = (await checkpoints(path)).checkpoints;
    // .gitignore, plus Fixture.txt when Git keeps it; the end checkpoint adds visible.txt.
    assert.deepEqual(listed.map((cp) => cp.files), ignoreCase ? [1, 2] : [2, 3], `core.ignorecase=${ignoreCase}`);
  }
});

test('a checkpoint taken before a path was ignored still restores that path', async () => {
  // Site round 16 codex F8: ignore rules apply when a checkpoint is taken, not when an older one is restored.
  const cwd = workspace();
  execFileSync('git', ['init', '-q', cwd]);
  write(cwd, 'notes.txt', 'captured before ignoring\n');
  const path = await session(cwd);
  await turn(path, [['visible.txt', 'after\n']]);
  writeFileSync(join(cwd, '.git', 'info', 'exclude'), 'notes.txt\n');
  rmSync(join(cwd, 'notes.txt'));
  await restore(path, 1);
  assert.equal(read(cwd, 'notes.txt'), 'captured before ignoring\n');
  assert.equal(execFileSync('git', ['-C', cwd, 'check-ignore', 'notes.txt'], { encoding: 'utf8' }).trim(), 'notes.txt');
});

test('the restore dialogs say the pre-restore checkpoint uses the turn checkpoints’ ignore rules, not that every ignored file is left out', () => {
  // Site round 22 codex F2: a worktree's own core.ignorecase can make Git ignore a file the checkpoint saves.
  const sentence = 'Cortex will first save a checkpoint of the current folder, with the same ignore rules as its turn checkpoints; if it cannot, nothing is restored.';
  for (const path of ['../../../packages/host/web/app.js', '../../../site/demo/app.js', '../../../apps/ios/Cortex/Views/Screens.swift']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.ok(source.includes(sentence), path);
    assert.doesNotMatch(source, /leaving out ignored files/, path);
  }
});
