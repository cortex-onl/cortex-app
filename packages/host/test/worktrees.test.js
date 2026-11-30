import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { Hub } from '../src/hub.js';
import { Store } from '../src/store.js';
import { bindOps } from '../src/ops.js';
import { openapi, llmsTxt } from '../src/docs.js';
import { serveMcp } from '../src/mcp.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'cortex-wtree-'));
  const repo = join(root, 'repo'); mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); writeFileSync(join(repo, 'file.txt'), 'original\n'); git('add', '.'); git('commit', '-qm', 'base');
  const adapter = { id: 'edit', label: 'Edit', create: (session) => ({ async prompt(text) { writeFileSync(join(session.cwd, 'file.txt'), text); }, close() {} }) };
  const adapters = new Map([['edit', adapter]]);
  const hub = new Hub({ store: new Store(join(root, 'home')), adapters });
  return { root, repo, git, hub, call: bindOps({ hub, adapters, config: {} }) };
}
const reject = (code, field) => (err) => { assert.equal(err.status, 409); assert.equal(err.code, code); assert.equal(err.field, field); assert.ok(err.message && err.fix); return true; };

test('session worktrees isolate agent edits and preserve the checkout', async () => {
  const { repo, git, hub, call } = setup();
  const before = [git('rev-parse', 'HEAD'), git('status', '--porcelain'), git('write-tree')];
  const a = await call['sessions.create']({ agent: 'edit', cwd: repo, worktree: true });
  const b = await call['sessions.create']({ agent: 'edit', cwd: repo, worktree: true, branch: 'my-branch' });
  assert.notEqual(a.cwd, b.cwd); assert.equal(a.worktree.base, before[0]); assert.equal(a.worktree.branch, `cortex/${a.id}`); assert.equal(b.worktree.branch, 'my-branch');
  assert.equal(a.worktree.repo, realpathSync(repo)); assert.equal(a.worktree.path, a.cwd); // macOS: /var is /private/var
  await Promise.all([hub.prompt(a.id, 'alpha'), hub.prompt(b.id, 'beta')]);
  await Promise.all([hub.wait(a.id, { timeout_s: 2 }), hub.wait(b.id, { timeout_s: 2 })]);
  assert.equal(readFileSync(join(a.cwd, 'file.txt'), 'utf8'), 'alpha');
  assert.equal(readFileSync(join(b.cwd, 'file.txt'), 'utf8'), 'beta');
  assert.equal(readFileSync(join(repo, 'file.txt'), 'utf8'), 'original\n');
  assert.deepEqual([git('rev-parse', 'HEAD'), git('status', '--porcelain'), git('write-tree')], before);
  await assert.rejects(call['sessions.create']({ agent: 'edit', cwd: repo, worktree: true, branch: 'my-branch' }), reject('branch_exists', 'branch'));
});

test('closing removes clean or forced worktrees but keeps branches', async () => {
  const { repo, git, call } = setup();
  const a = await call['sessions.create']({ agent: 'edit', cwd: repo, worktree: true });
  const result = await call['sessions.close']({ id: a.id, worktree: 'remove' });
  assert.equal(existsSync(a.cwd), false); assert.equal(result.branch_kept, a.worktree.branch); assert.ok(git('show-ref', '--verify', `refs/heads/${a.worktree.branch}`));
  const b = await call['sessions.create']({ agent: 'edit', cwd: repo, worktree: true });
  writeFileSync(join(b.cwd, 'untracked'), 'work');
  await assert.rejects(call['sessions.close']({ id: b.id, worktree: 'remove' }), reject('worktree_dirty', 'worktree'));
  assert.equal(existsSync(b.cwd), true); assert.equal((await call['sessions.close']({ id: b.id, worktree: 'remove', force: true })).branch_kept, b.worktree.branch);
  assert.equal(existsSync(b.cwd), false); assert.ok(git('show-ref', '--verify', `refs/heads/${b.worktree.branch}`));
  const c = await call['sessions.create']({ agent: 'edit', cwd: repo, worktree: true });
  assert.equal((await call['sessions.close']({ id: c.id })).branch_kept, c.worktree.branch); assert.equal(existsSync(c.cwd), true);
});

test('a worktree requires a git repository', async () => {
  const { root, call } = setup(); const dir = join(root, 'plain'); mkdirSync(dir);
  await assert.rejects(call['sessions.create']({ agent: 'edit', cwd: dir, worktree: true }), reject('worktree_needs_git', 'worktree'));
});

test('worktree fields and folder inspection appear in generated surfaces', async () => {
  const spec = openapi();
  assert.ok(spec.paths['/v1/sessions'].post.requestBody.content['application/json'].schema.properties.worktree);
  assert.ok(spec.paths['/v1/sessions/{id}'].delete.parameters.some((p) => p.name === 'force'));
  assert.ok(spec.paths['/v1/folders/inspect'].get); assert.match(llmsTxt(), /folders\.inspect/); assert.match(llmsTxt(), /`worktree`/);
  const input = new PassThrough(), output = new PassThrough();
  const reply = new Promise((resolve) => output.once('data', (data) => resolve(JSON.parse(data))));
  serveMcp(input, output); input.write('{"id":1,"method":"tools/list"}\n');
  const tools = (await reply).result.tools;
  assert.ok(tools.find((t) => t.name === 'cortex_sessions_create').inputSchema.properties.worktree);
  assert.ok(tools.find((t) => t.name === 'cortex_folders_inspect'));
});

test('HTTP accepts close options and reports dirty worktrees', async () => {
  const { repo, root } = setup();
  const { ACP_AGENTS, ACP_REGISTRY_AGENTS } = await import('../src/agents/acp.js');
  const { createHost } = await import('../src/server.js');
  const home = join(root, 'http-home'); mkdirSync(home);
  const ids = ['claude', 'codex', 'codex-local', ...ACP_AGENTS.map((a) => a.id), ...ACP_REGISTRY_AGENTS.map((a) => a.id)];
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents: Object.fromEntries(ids.map((id) => [id, { command: join(root, 'absent') }])), providers: [{ id: 'ollama', base_url: 'invalid' }, { id: 'lmstudio', base_url: 'invalid' }] }));
  process.env.CORTEX_HOST_MOCK = '1';
  const host = createHost({ home });
  await new Promise((resolve) => host.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${host.server.address().port}`;
  const request = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${host.token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, value: await res.json() };
  };
  try {
    assert.equal((await request('GET', `/v1/folders/inspect?cwd=${encodeURIComponent(repo)}`)).value.git, true);
    const created = await request('POST', '/v1/sessions', { agent: 'mock', cwd: repo, worktree: true });
    assert.equal(created.status, 200); const session = created.value;
    writeFileSync(join(session.cwd, 'file.txt'), 'dirty');
    const refused = await request('DELETE', `/v1/sessions/${session.id}`, { worktree: 'remove' });
    assert.equal(refused.status, 409); assert.equal(refused.value.error.code, 'worktree_dirty'); assert.equal(refused.value.error.field, 'worktree');
    const removed = await request('DELETE', `/v1/sessions/${session.id}`, { worktree: 'remove', force: true });
    assert.equal(removed.status, 200); assert.equal(removed.value.branch_kept, session.worktree.branch); assert.equal(existsSync(session.cwd), false);
  } finally { host.server.closeAllConnections(); await new Promise((resolve) => host.server.close(resolve)); }
});
