import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, renameSync, rmSync, unlinkSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { removeOnExit } from './temp-cleanup.js';
import { runInNewContext } from 'node:vm';
import { acpAdapter } from '../src/agents/acp.js';
import { codex, codexLocal } from '../src/agents/codex.js';
import { claude } from '../src/agents/claude.js';
import { localAdapter } from '../src/agents/local.js';
import { procHooks } from '../src/agents/proc.js';
import { Hub } from '../src/hub.js';
import { Store } from '../src/store.js';
import { bindOps } from '../src/ops.js';
import { openapi, llmsTxt } from '../src/docs.js';
import { serveMcp } from '../src/mcp.js';
import * as worktrees from '../src/worktrees.js';

// Every temporary folder this file makes is removed when the test process exits, after the last test and any
// detached process it started have finished with it.
const temps = [];
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
removeOnExit(temps);

function setup() {
  const root = tempDir('cortex-wtree-');
  const repo = join(root, 'repo'); mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); writeFileSync(join(repo, 'file.txt'), 'original\n'); git('add', '.'); git('commit', '-qm', 'base');
  const adapter = { id: 'edit', label: 'Edit', create: (session) => ({ async prompt(text) { writeFileSync(join(session.cwd, 'file.txt'), text); }, close() {} }) };
  const adapters = new Map([['edit', adapter]]);
  const hub = new Hub({ store: new Store(join(root, 'home')), adapters });
  return { root, repo, git, hub, adapters, call: bindOps({ hub, adapters, config: {} }) };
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
  await Promise.all([hub.wait(a.id, { timeout_s: 15 }), hub.wait(b.id, { timeout_s: 15 })]);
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

test('removing a clean worktree with new commits preserves its branch tip', async () => {
  const fixture = setup();
  const session = await ownSession(fixture);
  writeFileSync(join(session.cwd, 'file.txt'), 'committed change');
  gitAt(session.cwd, 'add', 'file.txt');
  gitAt(session.cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'new work');
  const tip = gitAt(session.cwd, 'rev-parse', 'HEAD');
  assert.notEqual(tip, session.worktree.base);
  assert.equal(gitAt(session.cwd, 'status', '--porcelain'), '');
  const removed = await fixture.hub.close(session.id, { worktree: 'remove' });
  assert.equal(removed.worktree_removed, true);
  assert.equal(removed.branch_kept, session.worktree.branch);
  assert.equal(fixture.git('rev-parse', 'refs/heads/' + removed.branch_kept), tip);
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
  const home = join(root, 'http-home'); mkdirSync(home, { mode: 0o700 });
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

const gitAt = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const ownSession = ({ hub, repo }, options = {}) => hub.createSession({ agent: 'edit', cwd: repo, worktree: true, ...options });

test('worktree Git disables repository programs and inherited Git settings', async () => {
  const fixture = setup();
  const { root, repo, git, hub } = fixture;
  const missing = join(root, 'no-such-program');
  // Inert sentinels: an enabled required filter would make checkout fail.
  writeFileSync(join(repo, '.gitattributes'), 'file.txt filter=fixture\n');
  git('add', '.gitattributes'); git('commit', '-qm', 'attribute');
  git('config', 'filter.fixture.smudge', missing);
  git('config', 'filter.fixture.clean', missing);
  git('config', 'filter.fixture.process', missing);
  git('config', 'filter.fixture.required', 'true');
  git('config', 'core.fsmonitor', missing);
  const trace = join(root, 'inherited-trace');
  process.env.GIT_TRACE = trace;
  try {
    const session = await ownSession(fixture);
    assert.equal(readFileSync(join(session.cwd, 'file.txt'), 'utf8'), 'original\n');
    await hub.close(session.id, { worktree: 'remove' });
    assert.equal(existsSync(trace), false);
  } finally { delete process.env.GIT_TRACE; }
});

test('close serializes removal and blocks a prompt until agent shutdown finishes', async (t) => {
  const fixture = setup();
  const { hub, adapters } = fixture;
  const gate = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  let stops = 0;
  adapters.get('edit').create = () => ({ async prompt() {}, close() { stops++; stopping.resolve(); return gate.promise; } });
  const session = await ownSession(fixture);
  const turn = hub.prompt(session.id, 'start');
  await hub.wait(session.id, { after: turn.after, timeout_s: 15 });
  const close = hub.close(session.id, { worktree: 'remove' });
  close.catch(() => {});
  t.after(() => gate.resolve());
  await Promise.race([stopping.promise, close]);
  assert.equal(existsSync(session.cwd), true, 'checkout stays until the adapter stops');
  assert.throws(() => hub.prompt(session.id, 'late'), reject('session_closing', 'id'));
  await assert.rejects(hub.close(session.id, { worktree: 'remove' }), reject('session_closing', 'id'));
  gate.resolve();
  assert.equal((await close).state, 'closed');
  assert.equal(stops, 1);
});

test('refused removal keeps an active turn and approval available to interrupt', async () => {
  const fixture = setup();
  const { hub, adapters } = fixture;
  let stopped = false;
  adapters.get('edit').create = (_session, io) => ({
    prompt: () => io.permission({ tool: 'fixture' }), interrupt() {}, close() { stopped = true; },
  });
  const session = await ownSession(fixture);
  const turn = hub.prompt(session.id, 'start');
  await hub.wait(session.id, { after: turn.after, timeout_s: 15 });
  await assert.rejects(hub.close(session.id, { worktree: 'remove', force: true }), reject('worktree_busy', 'worktree'));
  assert.equal(stopped, false);
  assert.equal(hub.pending(session.id).length, 1);
  hub.interrupt(session.id);
  await hub.wait(session.id, { after: hub.must(session.id).seq, timeout_s: 15 });
});

test('removal refuses a worktree with another live session in a descendant', async () => {
  const fixture = setup();
  const { hub } = fixture;
  const owner = await ownSession(fixture);
  const child = join(owner.cwd, 'sub'); mkdirSync(child);
  const other = await hub.createSession({ agent: 'edit', cwd: child });
  await assert.rejects(hub.close(owner.id, { worktree: 'remove', force: true }), reject('worktree_in_use', 'worktree'));
  await hub.close(other.id);
  assert.equal((await hub.close(owner.id, { worktree: 'remove', force: true })).worktree_removed, true);
});

test('folder inspection and worktree creation preserve a trailing space', async () => {
  const fixture = setup();
  const spaced = fixture.repo + ' ';
  renameSync(fixture.repo, spaced);
  const inspection = await fixture.call['folders.inspect']({ cwd: spaced });
  assert.deepEqual(inspection, { git: true, repo: realpathSync(spaced) });
  assert.equal((await ownSession(fixture, { cwd: spaced })).worktree.repo, realpathSync(spaced));
});

test('edits and full races accept a bare repository with HEAD', async () => {
  const { root, repo, hub, call } = setup();
  const bare = join(root, 'bare');
  gitAt(repo, 'clone', '-q', '--bare', '.', bare);
  assert.deepEqual(await call['folders.inspect']({ cwd: bare }), { git: false });
  for (const mode of ['edits', 'full']) {
    const race = await hub.createRace({ prompt: 'change', agents: ['edit', 'edit'], cwd: bare, mode });
    assert.equal(new Set(race.sessions.map((s) => s.cwd)).size, 2);
    await Promise.all(race.sessions.map((s) => hub.wait(s.id, { timeout_s: 15 })));
  }
});

test('a failed checkout is distinct from an existing branch', async () => {
  const fixture = setup();
  const { git, repo, hub } = fixture;
  const blob = git('rev-parse', 'HEAD:file.txt');
  unlinkSync(join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  await assert.rejects(ownSession(fixture, { branch: 'interrupted' }), reject('worktree_create_failed', 'worktree'));
  assert.equal(hub.list().length, 0);
  assert.throws(() => git('show-ref', '--verify', 'refs/heads/interrupted'));
  assert.equal(git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
});

test('restart reconciles a registered creation and an already removed checkout', async () => {
  const fixture = setup();
  const { hub, adapters, git, repo } = fixture;
  const create = await ownSession(fixture);
  const remove = await ownSession(fixture);
  for (const [session, action] of [[create, 'create'], [remove, 'remove']]) {
    const saved = { ...hub.must(session.id) };
    saved.worktree_intent = { action, tree: { ...saved.worktree, ...saved.worktree_identity }, branch: saved.worktree.branch };
    if (action === 'create') {
      delete saved.worktree;
      for (const key of ['pathId', 'admin', 'adminId']) delete saved.worktree_intent.tree[key];
    }
    hub.store.saveSession(saved);
  }
  git('worktree', 'remove', remove.cwd);
  const restarted = new Hub({ store: hub.store, adapters });
  await restarted.worktreesReady;
  assert.equal(restarted.must(create.id).state, 'closed');
  assert.equal(restarted.must(create.id).worktree.path, create.cwd);
  assert.equal(restarted.must(remove.id).state, 'closed');
  assert.equal(restarted.must(remove.id).worktree_removed, true);
  assert.equal((await restarted.close(remove.id, { worktree: 'remove' })).branch_kept, remove.worktree.branch);
  assert.ok(gitAt(repo, 'show-ref', '--verify', 'refs/heads/' + create.worktree.branch));
});

test('restart settles a branch-only creation recovery for inspection', async () => {
  const fixture = setup();
  const session = await ownSession(fixture);
  const saved = { ...fixture.hub.must(session.id) };
  saved.state = 'closed';
  saved.worktree_intent = {
    action: 'create',
    tree: { ...saved.worktree, ...saved.worktree_identity },
  };
  delete saved.worktree;
  delete saved.worktree_identity;
  fixture.git('worktree', 'remove', '--force', session.cwd);
  fixture.hub.store.saveSession(saved);
  const restarted = new Hub({ store: fixture.hub.store, adapters: fixture.adapters });
  await restarted.worktreesReady;
  const recovered = restarted.must(session.id);
  assert.equal(recovered.worktree_intent, undefined);
  assert.deepEqual(recovered.worktree_recovery, {
    state: 'branch_only', repo: realpathSync(fixture.repo),
    branch: session.worktree.branch, base: session.worktree.base,
  });
  assert.ok(fixture.git('show-ref', '--verify', `refs/heads/${session.worktree.branch}`));
});

test('ignored files require explicit force even with a clean Git status', async () => {
  const fixture = setup();
  const { hub, git } = fixture;
  git('config', 'core.excludesFile', '/dev/null');
  writeFileSync(join(fixture.repo, '.git', 'info', 'exclude'), 'local-settings\n');
  const session = await ownSession(fixture);
  writeFileSync(join(session.cwd, 'local-settings'), 'keep this');
  await assert.rejects(hub.close(session.id, { worktree: 'remove' }), reject('worktree_dirty', 'worktree'));
  assert.equal(readFileSync(join(session.cwd, 'local-settings'), 'utf8'), 'keep this');
  await hub.close(session.id, { worktree: 'remove', force: true });
  assert.equal(existsSync(session.cwd), false);
});

test('skip-worktree and assume-unchanged edits require force', async () => {
  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    const fixture = setup();
    const session = await ownSession(fixture);
    gitAt(session.cwd, 'update-index', flag, 'file.txt');
    writeFileSync(join(session.cwd, 'file.txt'), 'keep this');
    await assert.rejects(fixture.hub.close(session.id, { worktree: 'remove' }), reject('worktree_dirty', 'worktree'));
    assert.equal(readFileSync(join(session.cwd, 'file.txt'), 'utf8'), 'keep this');
  }
});

test('configured case folding and file modes cannot hide local files or mode changes', async () => {
  const folded = setup();
  folded.git('config', 'core.ignoreCase', 'true');
  const a = await ownSession(folded);
  writeFileSync(join(a.cwd, 'FILE.TXT'), 'separate local file');
  await assert.rejects(folded.hub.close(a.id, { worktree: 'remove' }), reject('worktree_dirty', 'worktree'));
  assert.equal(readFileSync(join(a.cwd, 'FILE.TXT'), 'utf8'), 'separate local file');
  await folded.hub.close(a.id, { worktree: 'remove', force: true });

  const modes = setup();
  modes.git('config', 'core.fileMode', 'false');
  const b = await ownSession(modes);
  chmodSync(join(b.cwd, 'file.txt'), 0o755);
  await assert.rejects(modes.hub.close(b.id, { worktree: 'remove' }), reject('worktree_dirty', 'worktree'));
  assert.equal(existsSync(b.cwd), true);
});

test('a staged gitlink with no folder requires force before shutdown', async () => {
  const fixture = setup();
  const session = await ownSession(fixture);
  gitAt(session.cwd, 'update-index', '--add', '--cacheinfo', `160000,${fixture.git('rev-parse', 'HEAD')},module`);
  assert.match(gitAt(session.cwd, 'status', '--porcelain'), /^AD module$/m);
  await assert.rejects(fixture.hub.close(session.id, { worktree: 'remove' }), reject('worktree_dirty', 'worktree'));
  assert.equal(fixture.hub.must(session.id).state, 'idle');
});

test('a Git-locked worktree is refused before the session closes', async () => {
  const fixture = setup();
  const session = await ownSession(fixture);
  gitAt(session.cwd, 'worktree', 'lock', '--reason', 'fixture', session.cwd);
  await assert.rejects(fixture.hub.close(session.id, { worktree: 'remove', force: true }), reject('worktree_locked', 'worktree'));
  assert.equal(fixture.hub.must(session.id).state, 'idle');
  assert.equal(existsSync(session.cwd), true);
});

test('racer prompts only start after every member and the race record exist', async () => {
  const { hub, repo, adapters } = setup();
  const seen = [];
  const firstPrompt = Promise.withResolvers();
  adapters.get('edit').create = (session) => ({
    async prompt() {
      seen.push(hub.races.get(session.race_id)?.session_ids.length);
      firstPrompt.resolve();
    },
    close() {},
  });
  const originalSave = hub.store.saveSession.bind(hub.store);
  let saved = 0;
  let started = 0;
  hub.store.saveSession = (s) => {
    if (s.race_id && s.seq === 0 && !s.worktree_intent) saved++;
    originalSave(s);
  };
  hub.on('event', (event) => {
    if (event.type !== 'turn.started') return;
    started++;
    const race = hub.races.get(hub.must(event.session_id).race_id);
    assert.equal(race?.session_ids.length, 3);
    assert.equal(saved, 3);
    assert.ok(race.session_ids.every((id) => hub.sessions.has(id)));
  });
  const race = await hub.createRace({ cwd: repo, prompt: 'compare', agents: ['edit', 'edit', 'edit'], mode: 'full' });
  await firstPrompt.promise;
  await Promise.all(race.sessions.map((s) => hub.wait(s.id, { timeout_s: 15 })));
  assert.equal(saved, 3);
  assert.equal(started, 3);
  assert.deepEqual(seen, [3, 3, 3]);
});

test('race sessions expose their source folder for both recent-folder clients', async () => {
  const fixture = setup();
  const race = await fixture.hub.createRace({ cwd: fixture.repo, prompt: 'compare', agents: ['edit', 'edit'], mode: 'edits' });
  assert.ok(race.sessions.every((session) => session.source_cwd === realpathSync(fixture.repo)));
  assert.match(web('app.js'), /s\.source_cwd \|\| s\.worktree\?\.repo \|\| s\.cwd/);
  const swiftModel = readFileSync(new URL('../../../apps/ios/Cortex/AppModel.swift', import.meta.url), 'utf8');
  assert.match(swiftModel, /\$0\.sourceCwd \?\? \$0\.worktree\?\.repo \?\? \$0\.cwd/);
});

test('removal refuses a replaced worktree identity and leaves both directories alone', async () => {
  const fixture = setup();
  const session = await ownSession(fixture);
  const moved = session.cwd + '-moved';
  renameSync(session.cwd, moved);
  mkdirSync(session.cwd);
  writeFileSync(join(session.cwd, 'file.txt'), 'replacement content');
  await assert.rejects(fixture.hub.close(session.id, { worktree: 'remove', force: true }), reject('worktree_changed', 'worktree'));
  assert.equal(readFileSync(join(session.cwd, 'file.txt'), 'utf8'), 'replacement content');
  assert.equal(readFileSync(join(moved, 'file.txt'), 'utf8'), 'original\n');
});

test('a replaced checkout cannot become the final session binding', async () => {
  const fixture = setup();
  const prepared = await worktrees.prepare(realpathSync(fixture.repo), fixture.hub.store.dir, 'direct-bind', 'direct-bind');
  const created = await worktrees.create(prepared, () => {});
  const moved = created.path + '-moved';
  renameSync(created.path, moved);
  mkdirSync(created.path);
  writeFileSync(join(created.path, 'file.txt'), 'replacement content');
  await assert.rejects(worktrees.bind(created), reject('worktree_changed', 'worktree'));
  assert.equal(readFileSync(join(created.path, 'file.txt'), 'utf8'), 'replacement content');
  assert.equal(readFileSync(join(moved, 'file.txt'), 'utf8'), 'original\n');
});

test('close reports the current branch and refuses to remove detached HEAD', async () => {
  const fixture = setup();
  const renamed = await ownSession(fixture);
  gitAt(renamed.cwd, 'branch', '-m', 'renamed');
  assert.equal((await fixture.hub.close(renamed.id, { worktree: 'remove' })).branch_kept, 'renamed');
  const detached = await ownSession(fixture);
  gitAt(detached.cwd, 'checkout', '--detach', '-q');
  await assert.rejects(fixture.hub.close(detached.id, { worktree: 'remove', force: true }), reject('worktree_no_branch', 'worktree'));
  assert.equal(existsSync(detached.cwd), true);
});

test('initialized submodules get an actionable force refusal', async () => {
  const fixture = setup();
  const source = setup();
  const { git, hub } = fixture;
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source.repo, 'sub');
  git('commit', '-qam', 'submodule');
  const session = await ownSession(fixture);
  gitAt(session.cwd, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
  await assert.rejects(hub.close(session.id, { worktree: 'remove' }), reject('worktree_has_submodules', 'worktree'));
  assert.equal((await hub.close(session.id, { worktree: 'remove', force: true })).worktree_removed, true);
});

test('an unavailable worktree directory gets a structured refusal', async () => {
  const fixture = setup();
  writeFileSync(join(fixture.hub.store.dir, 'worktrees'), 'already a file');
  await assert.rejects(ownSession(fixture), reject('worktree_create_failed', 'worktree'));
});

test('host worktrees cannot be parked inside the main checkout', async () => {
  const { repo, git, adapters } = setup();
  const hub = new Hub({ store: new Store(join(repo, '.home')), adapters });
  const before = git('status', '--porcelain', '--untracked-files=all');
  await assert.rejects(ownSession({ hub, repo }), reject('worktree_inside_repo', 'worktree'));
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), before);
});

test('a separate Git directory still protects its primary checkout from host worktrees', async () => {
  const root = tempDir('cortex-wtree-separate-');
  const primary = join(root, 'primary'); mkdirSync(primary);
  const metadata = join(root, 'metadata');
  execFileSync('git', ['init', '-q', '--separate-git-dir', metadata, primary]);
  writeFileSync(join(primary, 'file.txt'), 'original\n');
  gitAt(primary, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'add', '.');
  gitAt(primary, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  const linked = join(root, 'linked');
  gitAt(primary, 'worktree', 'add', '-q', '-b', 'linked', linked);
  const adapter = { id: 'edit', label: 'Edit', create: () => ({ close() {} }) };
  const hub = new Hub({ store: new Store(join(primary, '.host')), adapters: new Map([['edit', adapter]]) });
  await assert.rejects(hub.createSession({ agent: 'edit', cwd: linked, worktree: true }), reject('worktree_primary_unknown', 'worktree'));
  assert.equal(gitAt(primary, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('local commands drain stdout after the process exit event', async () => {
  const { repo, hub } = setup();
  const run = localAdapter({ id: 'local-test' }).create({ cwd: repo, id: 'local-test' }, { store: hub.store });
  const result = run.exec(process.execPath, ['-e', 'setTimeout(() => process.stdout.write("late output"), 30)'], 2000);
  const child = run.child;
  child.stdout.pause();
  await once(child, 'exit');
  child.stdout.resume();
  assert.equal(await result, 'late output');
});

test('a completed local command is not labelled timed out while a worker holds its pipe', { timeout: 20000 }, async (t) => {
  const { repo, hub, root } = setup();
  const release = join(root, 'release');
  // The worker writes this once it has seen the release, as its last use of the fixture before it exits.
  const gone = join(root, 'worker-gone');
  const run = localAdapter({ id: 'local-test' }).create({ cwd: repo, id: 'local-test' }, { store: hub.store });
  const worker = `
    const { existsSync, writeFileSync } = require('node:fs');
    const end = Date.now() + 20000;
    setInterval(() => {
      if (existsSync(process.argv[1])) { writeFileSync(process.argv[2], ''); process.exit(); }
      if (Date.now() >= end) process.exit();
    }, 20);
  `;
  const script = `
    const { spawn } = require('node:child_process');
    console.log('done');
    spawn(process.execPath, ['-e', ${JSON.stringify(worker)}, process.argv[1], process.argv[2]], { stdio: ['ignore', 1, 2] }).unref();
  `;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = run.exec(process.execPath, ['-e', script, release, gone], 2000);
  const leader = run.child;
  const signal = AbortSignal.timeout(15000);
  try {
    // Leave 500 ms of virtual execution time. The exit event then starts a fresh 1 s drain.
    t.mock.timers.tick(1500);
    await Promise.all([once(leader, 'exit', { signal }), once(leader.stdout, 'data', { signal })]);
    assert.equal(leader.stdout.destroyed, false, 'The worker still holds the command pipe');
    t.mock.timers.tick(500);
    t.mock.timers.tick(500);
    assert.equal(await result, 'done');
  } finally {
    writeFileSync(release, '');
    // This file's fixtures are removed when its process exits, which can follow this test at once.
    // Wait (real time, bounded) until the detached worker has seen the release and stopped using the fixture.
    t.mock.timers.reset();
    const deadline = Date.now() + 5000;
    while (!existsSync(gone) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(gone), true, 'The detached worker did not confirm it stopped using the fixture');
});

test('adapter shutdown waits for its process group before close completes', { skip: process.platform === 'win32', timeout: 50000 }, async (t) => {
  const { repo, hub, root } = setup();
  const release = join(root, 'release');
  const reaped = join(root, 'reaped');
  const worker = `
    const { existsSync } = require('node:fs');
    const keepAlive = setInterval(() => {}, 1000);
    process.once('SIGTERM', () => {
      console.log('signal received');
      const end = Date.now() + 45000;
      setInterval(() => {
        if (existsSync(process.argv[1]) || Date.now() >= end) process.exit(0);
      }, 20);
      clearInterval(keepAlive);
    });
    console.log(process.pid);
  `;
  const script = `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    process.on('SIGTERM', () => {}); // Stay to reap the worker.
    const worker = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}, process.argv[1]], { stdio: ['ignore', 1, 2] });
    worker.once('exit', (code) => {
      if (code === 0) writeFileSync(process.argv[2], 'worker exited');
      process.exit(code ?? 1);
    });
  `;
  const run = localAdapter({ id: 'local-test' }).create({ cwd: repo, id: 'local-test' }, { store: hub.store });
  // Keep real scheduling time for readiness and the worker's exit. Freeze escalation
  // while the fixture holds the worker alive so a slow test cannot force-kill it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = run.exec(process.execPath, ['-e', script, release, reaped], 20000);
  const child = run.child;
  const lines = createInterface({ input: child.stdout });
  const nextLine = async () => (await once(lines, 'line', { signal: AbortSignal.timeout(15000) }))[0];
  try {
    const pid = Number(await nextLine());
    assert.ok(Number.isInteger(pid) && pid > 0);
    const signalled = nextLine();
    const closed = run.close().then(() => {
      assert.ok(existsSync(reaped), 'Adapter close completed before the worker exited');
    });
    assert.equal(await Promise.race([signalled, closed]), 'signal received');
    assert.equal(existsSync(reaped), false);
    writeFileSync(release, '');
    await closed;
    // The leader reaped this PID before it exited. A reused PID may belong to another account.
    assert.throws(() => process.kill(pid, 0), (error) => ['ESRCH', 'EPERM'].includes(error.code));
  } finally {
    writeFileSync(release, '');
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGTERM'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
      await once(child, 'exit', { signal: AbortSignal.timeout(15000) });
    }
    lines.close();
    await result;
  }
});

test('a host hangup shuts down its detached agent', { skip: process.platform === 'win32', timeout: 20000 }, async (t) => {
  const root = realpathSync(tempDir('cortex-hangup-'));
  const home = join(root, 'home'); mkdirSync(home, { mode: 0o700 });
  const { ACP_AGENTS, ACP_REGISTRY_AGENTS } = await import('../src/agents/acp.js');
  const agents = Object.fromEntries(['claude', 'codex', 'codex-local', ...ACP_AGENTS.map(({ id }) => id),
    ...ACP_REGISTRY_AGENTS.map(({ id }) => id)].map((id) => [id, { command: join(root, 'absent') }]));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, providers: [
    { id: 'ollama', base_url: 'invalid' }, { id: 'lmstudio', base_url: 'invalid' },
  ] }));
  const pidFile = join(root, 'pid');
  const stopped = join(root, 'stopped');
  const agent = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(stopped)}, 'stopped'); process.exit(); });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 1000);
  `;
  const preload = `
    import { mock } from ${JSON.stringify(new URL('../src/agents/mock.js', import.meta.url).href)};
    import { start, stopChild } from ${JSON.stringify(new URL('../src/agents/proc.js', import.meta.url).href)};
    mock.create = (session) => {
      let child;
      return {
        prompt() { child = start(process.execPath, ['-e', ${JSON.stringify(agent)}], { cwd: session.cwd }); },
        close() { return stopChild(child); },
      };
    };
  `;
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  assert.ok(port > 7700);
  const host = spawn(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(preload),
    fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'serve', '--port', String(port),
  ], { env: { ...process.env, HOME: root, CORTEX_HOST_HOME: home, CORTEX_HOST_MOCK: '1' },
    stdio: ['ignore', 'pipe', 'ignore'] });
  const exit = once(host, 'exit');
  t.after(async () => {
    host.kill('SIGKILL');
    await exit;
    if (existsSync(pidFile) && !existsSync(stopped)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); }
      catch (err) { if (err.code !== 'ESRCH') throw err; }
    }
  });
  await once(host.stdout, 'data', { signal: AbortSignal.timeout(5000) });
  host.stdout.resume();
  const response = await fetch(`http://127.0.0.1:${port}/v1/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json',
      authorization: 'Bearer ' + readFileSync(join(home, 'token'), 'utf8').trim() },
    body: JSON.stringify({ agent: 'mock', cwd: root, prompt: 'start' }), signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  await response.text();
  for (const deadline = Date.now() + 5000; !existsSync(pidFile) && Date.now() < deadline;) await delay(25);
  assert.ok(existsSync(pidFile), 'the detached agent started');
  host.kill('SIGHUP');
  assert.deepEqual(await exit, [0, null]);
  assert.equal(readFileSync(stopped, 'utf8'), 'stopped');
});

const web = (name) => readFileSync(new URL('../web/' + name, import.meta.url), 'utf8');

test('the browser worktree option stays hidden until Git is confirmed and outside compare mode', async () => {
  const controls = new Map();
  const events = new Map();
  const probes = [];
  const h = (tag, attrs, ...kids) => {
    const classes = new Set((attrs?.class || '').split(' '));
    const node = { tag, attrs, kids, hidden: attrs?.hidden === true, value: attrs?.value, checked: false,
      replaceChildren() {}, querySelectorAll() { return []; }, addEventListener(name, callback) { events.set(attrs?.name + ':' + name, callback); },
      classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), toggle() {} } };
    if (attrs?.name) controls.set(attrs.name, node);
    if (kids[1]?.kids?.[0] === 'Own worktree') controls.set('own-label', node);
    return node;
  };
  const source = web('app.js').split('function renderNew() {')[1].split('async function renderRace')[0];
  runInNewContext('function renderNew() {' + source + '\nrenderNew();', {
    h, state: { sessions: [{ cwd: '/temp/worktree', worktree: { repo: '/temp/repo' } }], agents: [] },
    main: { replaceChildren() {} }, window: { CORTEX_DEMO: true },
    api: (_method, path) => new Promise((resolve) => probes.push({ path, resolve })),
  });
  const label = controls.get('own-label');
  assert.equal(label.hidden, true);
  assert.match(web('app.css'), /\.form label\[hidden\]\s*\{\s*display:\s*none/);
  assert.match(probes[0].path, /cwd=%2Ftemp%2Frepo$/);
  probes[0].resolve({ git: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(label.hidden, false);
  controls.get('race').checked = true;
  events.get('race:change')();
  assert.equal(label.hidden, true);
  controls.get('race').checked = false;
  const checking = events.get('race:change')();
  probes[1].resolve({ git: false });
  await checking;
  assert.equal(label.hidden, true);
});

test('browser removal retries with force only after explicit confirmation', async () => {
  const source = web('app.js');
  const handler = source.split('async function closeSession(')[1]?.split('\nfunction renderNew(')[0];
  assert.ok(handler, 'close handler exposes the explicit confirmation flow');
  for (const discard of [false, true]) {
    const replies = [true, true, discard];
    const calls = [];
    const context = { confirm: () => replies.shift(), refresh() {}, location: {}, toast: assert.fail,
      api: async (_method, path) => {
        calls.push(path);
        if (calls.length === 1) throw Object.assign(new Error('Local files'), { code: 'worktree_dirty' });
      } };
    await runInNewContext('async function closeSession(' + handler + '\ncloseSession("ses_test", {worktree: {}});', context);
    assert.deepEqual(calls, ['/v1/sessions/ses_test?worktree=remove', ...(discard ? ['/v1/sessions/ses_test?worktree=remove&force=true'] : [])]);
    assert.equal(context.location.hash, discard ? '#/' : undefined);
  }
});

test('checkout ignores a failing hook and a filter configured only on the new branch', async () => {
  const fixture = setup();
  const { root, repo, git } = fixture;
  const hooks = join(root, 'hooks'); mkdirSync(hooks);
  symlinkSync('/usr/bin/false', join(hooks, 'post-checkout'));
  git('config', 'core.hooksPath', hooks);
  writeFileSync(join(repo, '.gitattributes'), 'file.txt filter=conditional\n');
  git('add', '.gitattributes'); git('commit', '-qm', 'attribute');
  const config = join(root, 'branch-config');
  writeFileSync(config, '[filter "conditional"]\n\trequired = true\n\tsmudge = /nonexistent-cortex-test-program\n');
  git('config', 'includeIf.onbranch:conditional.path', config);
  const session = await ownSession(fixture, { branch: 'conditional' });
  assert.equal(gitAt(session.cwd, 'config', 'filter.conditional.required'), 'true');
  assert.equal(readFileSync(join(session.cwd, 'file.txt'), 'utf8'), 'original\n');
});

test('a new worktree stays under the verified host worktrees directory', async () => {
  const fixture = setup();
  const outside = join(fixture.root, 'other'); mkdirSync(outside);
  symlinkSync(outside, join(fixture.hub.store.dir, 'worktrees'));
  await assert.rejects(ownSession(fixture), reject('worktree_create_failed', 'worktree'));
  assert.equal(fixture.git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
});

test('a failure after shutdown leaves a closed session whose removal can be retried', async (t) => {
  const fixture = setup();
  const { hub, adapters } = fixture;
  const gate = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  adapters.get('edit').create = () => ({ async prompt() {}, close() { stopping.resolve(); return gate.promise; } });
  const session = await ownSession(fixture);
  const turn = hub.prompt(session.id, 'start');
  await hub.wait(session.id, { after: turn.after, timeout_s: 15 });
  const close = hub.close(session.id, { worktree: 'remove' });
  close.catch(() => {});
  t.after(() => gate.resolve());
  await Promise.race([stopping.promise, close]);
  writeFileSync(join(session.cwd, 'file.txt'), 'new local content');
  gate.resolve();
  await assert.rejects(close, reject('worktree_dirty', 'worktree'));
  assert.equal(hub.must(session.id).state, 'closed');
  assert.equal(hub.store.loadSessions().find((s) => s.id === session.id).state, 'closed');
  assert.equal(readFileSync(join(session.cwd, 'file.txt'), 'utf8'), 'new local content');
  assert.equal((await hub.close(session.id, { worktree: 'remove', force: true })).worktree_removed, true);
});

test('a rejected adapter shutdown can be retried without restarting the host', async () => {
  const fixture = setup();
  let attempts = 0;
  fixture.adapters.get('edit').create = () => ({
    async prompt() {},
    close() {
      attempts++;
      if (attempts === 1) throw new Error('fixture stop failure');
    },
  });
  const session = await ownSession(fixture);
  const turn = fixture.hub.prompt(session.id, 'start');
  await fixture.hub.wait(session.id, { after: turn.after, timeout_s: 2 });
  await assert.rejects(fixture.hub.close(session.id, { worktree: 'remove', force: true }), reject('worktree_remove_failed', 'worktree'));
  assert.equal(fixture.hub.must(session.id)._stopPending, false);
  assert.ok(existsSync(session.cwd));
  assert.equal((await fixture.hub.close(session.id, { worktree: 'remove', force: true })).worktree_removed, true);
  assert.equal(attempts, 2, 'removal requires a confirmed stop from the same adapter');
});

test('worktree removal retries unconfirmed ACP and Codex app-server stops', { skip: process.platform === 'win32' }, async (t) => {
  const acp = acpAdapter({ id: 'acp-fixture', label: 'ACP fixture' });
  for (const [adapter, name, env] of [
    [acp, 'acp-agent', {}],
    [codex, 'codex-app-server', { CORTEX_CODEX_FIXTURE_RESIST_TERM: '1' }],
  ]) {
    await t.test(adapter.id, async (t) => {
      const fixture = setup();
      t.after(() => fixture.hub.shutdown());
      fixture.adapters.set(adapter.id, adapter);
      fixture.hub.config.agents = { [adapter.id]: {
        command: fileURLToPath(new URL(`./fixtures/${name}.js`, import.meta.url)), env,
      } };
      const session = await ownSession(fixture, { agent: adapter.id, mode: 'full' });
      writeFileSync(join(session.cwd, 'greet.py'), 'def greet(name):\n    return "Hello " + name\n');
      const turn = fixture.hub.prompt(session.id, 'fixture');
      assert.equal((await fixture.hub.wait(session.id, { after: turn.after, timeout_s: 5 })).reason, 'turn_completed');

      const kill = process.kill;
      let group;
      let denied = true;
      const signal = t.mock.method(process, 'kill', (pid, sig) => {
        if (sig === 0 && pid < 0 && denied) {
          group = pid;
          throw Object.assign(new Error('The process group could not be probed.'), { code: 'EPERM' });
        }
        return kill(pid, sig);
      });
      // On macOS EPERM is ambiguous and stopChild asks ps; model a group ps still lists while probes are denied.
      const groupExited = procHooks.groupExited;
      procHooks.groupExited = async (...args) => !denied && groupExited(...args);
      const remove = () => fixture.hub.close(session.id, { worktree: 'remove', force: true });
      try {
        await assert.rejects(remove(), reject('worktree_remove_failed', 'worktree'));
        await assert.rejects(remove(), reject('worktree_remove_failed', 'worktree'));
        assert.ok(existsSync(session.cwd));
        denied = false;
        assert.equal((await remove()).worktree_removed, true);
        // The folder went only after the agent's process group was gone.
        if (process.platform === 'darwin') assert.equal(await groupExited(-group), true);
        else assert.throws(() => kill(group, 0), { code: 'ESRCH' });
        group = undefined;
      } finally {
        signal.mock.restore();
        procHooks.groupExited = groupExited;
        if (group) {
          // Cleanup only; macOS reports EPERM for a group whose members exited but are not reaped.
          try { kill(group, 'SIGKILL'); }
          catch (err) { if (err.code !== 'ESRCH' && err.code !== 'EPERM') throw err; }
        }
        await fixture.hub.shutdown();
      }
    });
  }
});

test('worktree removal stops what Codex exec or Claude Code left in its process group after exiting', { skip: process.platform === 'win32' }, async (t) => {
  // Each fake agent answers one turn, leaves a worker in its own process group, then exits.
  const leave = `require('node:child_process').spawn(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.env.MARKER, String(process.pid)); setInterval(() => {}, 1000);'], { stdio: 'ignore' }).unref();`;
  // The agent exits only after its worker has written the marker, so the host's stop cannot win that race.
  const out = 'const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");\n' +
    'process.on("exit", () => require("node:fs").writeFileSync(process.env.MARKER + ".exited", ""));\n' +
    'const exitAfterWorker = () => { try { if (require("node:fs").readFileSync(process.env.MARKER, "utf8")) return process.exit(0); } catch {} setTimeout(exitAfterWorker, 20); };';
  for (const [adapter, body] of [
    [codexLocal, `process.stdin.resume();
process.stdin.on('end', () => {
  ${leave}
  out({ type: 'thread.started', thread_id: 't1' });
  out({ type: 'turn.completed', usage: {} });
  exitAfterWorker();
});`],
    [claude, `require('node:readline').createInterface({ input: process.stdin }).once('line', () => {
  ${leave}
  out({ type: 'system', subtype: 'init', session_id: 'c1', model: 'm' });
  out({ type: 'result', subtype: 'success', session_id: 'c1', result: 'ok', usage: {} });
  exitAfterWorker();
});`],
  ]) {
    await t.test(adapter.id, async () => {
      const fixture = setup();
      const dir = tempDir('cortex-agent-');
      const marker = join(dir, 'worker.pid');
      const command = join(dir, 'agent');
      writeFileSync(command, `#!${process.execPath}\n${out}\n${body}\n`, { mode: 0o755 });
      fixture.adapters.set(adapter.id, adapter);
      fixture.hub.config.agents = { [adapter.id]: { command, env: { MARKER: marker } } };
      let pid;
      try {
        const session = await ownSession(fixture, { agent: adapter.id, mode: 'full', model: 'm' });
        const turn = fixture.hub.prompt(session.id, 'fixture');
        assert.equal((await fixture.hub.wait(session.id, { after: turn.after, timeout_s: 10 })).reason, 'turn_completed');
        const written = () => existsSync(marker) && readFileSync(marker, 'utf8') !== '';
        for (let i = 0; i < 100 && !written(); i++) await delay(50);
        pid = Number(readFileSync(marker, 'utf8'));
        assert.ok(pid > 0);
        // Close only after the agent itself has exited: a live agent's group was already stopped on close.
        for (let i = 0; i < 100 && !existsSync(marker + '.exited'); i++) await delay(50);
        assert.ok(existsSync(marker + '.exited'));
        await delay(300);
        const closed = await fixture.hub.close(session.id, { worktree: 'remove', force: true });
        assert.equal(closed.worktree_removed, true);
        assert.equal(closed.agent_stopped, true);
        assert.equal(existsSync(session.cwd), false);
        let alive = true;
        for (let i = 0; i < 40 && alive; i++) {
          try { process.kill(pid, 0); await delay(25); }
          catch (err) { assert.equal(err.code, 'ESRCH'); alive = false; }
        }
        assert.equal(alive, false, 'the worker the agent left in its group was stopped');
        pid = undefined;
      } finally {
        if (pid) {
          try { process.kill(pid, 'SIGKILL'); }
          catch (err) { if (err.code !== 'ESRCH') throw err; }
        }
        await fixture.hub.shutdown();
      }
    });
  }
});

test('close or interrupt while a turn waits for the earlier group stop starts no agent process', { skip: process.platform === 'win32' }, async (t) => {
  // HARDEN-U codex r1 F2: a turn waiting for the previous group's stop spawned its agent after close or interrupt.
  // The first run leaves a worker that ignores SIGTERM, so that stop takes until SIGKILL (1.5 s).
  const leave = `require('node:child_process').spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.env.MARKER, String(process.pid)); setInterval(() => {}, 1000);'], { stdio: 'ignore' }).unref();`;
  const out = 'const fs = require("node:fs");\n' +
    'const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");\n' +
    'fs.appendFileSync(process.env.MARKER + ".starts", "x");\n' +
    'process.on("exit", () => fs.writeFileSync(process.env.MARKER + ".exited", ""));\n' +
    'const first = !fs.existsSync(process.env.MARKER);\n' +
    'const exitAfterWorker = () => { try { if (fs.readFileSync(process.env.MARKER, "utf8")) return process.exit(0); } catch {} setTimeout(exitAfterWorker, 20); };';
  const bodies = new Map([
    [codexLocal, `process.stdin.resume();
process.stdin.on('end', () => {
  if (first) { ${leave} }
  out({ type: 'thread.started', thread_id: 't1' });
  out({ type: 'turn.completed', usage: {} });
  exitAfterWorker();
});`],
    [claude, `require('node:readline').createInterface({ input: process.stdin }).once('line', () => {
  if (first) { ${leave} }
  out({ type: 'system', subtype: 'init', session_id: 'c1', model: 'm' });
  out({ type: 'result', subtype: 'success', session_id: 'c1', result: 'ok', usage: {} });
  exitAfterWorker();
});`],
  ]);
  for (const [adapter, body] of bodies) {
    for (const action of ['close', 'interrupt']) {
      await t.test(`${adapter.id} ${action}`, async () => {
        const fixture = setup();
        const dir = tempDir('cortex-agent-');
        const marker = join(dir, 'worker.pid');
        const command = join(dir, 'agent');
        writeFileSync(command, `#!${process.execPath}\n${out}\n${body}\n`, { mode: 0o755 });
        fixture.adapters.set(adapter.id, adapter);
        fixture.hub.config.agents = { [adapter.id]: { command, env: { MARKER: marker } } };
        let pid;
        try {
          const session = await ownSession(fixture, { agent: adapter.id, mode: 'full', model: 'm' });
          const first = fixture.hub.prompt(session.id, 'one');
          assert.equal((await fixture.hub.wait(session.id, { after: first.after, timeout_s: 10 })).reason, 'turn_completed');
          for (let i = 0; i < 100 && !existsSync(marker + '.exited'); i++) await delay(20);
          pid = Number(readFileSync(marker, 'utf8'));
          assert.ok(pid > 0);
          // The earlier group's stop is still waiting for SIGKILL; the second turn waits on it.
          const second = fixture.hub.prompt(session.id, 'two');
          await delay(100);
          if (action === 'close') {
            // A remove close is refused while the turn holds the worktree, so this is a keep close.
            const closed = await fixture.hub.close(session.id);
            assert.equal(closed.agent_stopped, true);
          } else {
            fixture.hub.interrupt(session.id);
            await fixture.hub.wait(session.id, { after: second.after, timeout_s: 10 });
          }
          await delay(800);
          assert.equal(readFileSync(marker + '.starts', 'utf8'), 'x', 'no second agent process started');
          if (action === 'interrupt') await fixture.hub.close(session.id, { worktree: 'remove', force: true });
          let alive = true;
          for (let i = 0; i < 80 && alive; i++) {
            try { process.kill(pid, 0); await delay(25); }
            catch (err) { assert.equal(err.code, 'ESRCH'); alive = false; }
          }
          assert.equal(alive, false, 'the worker the first run left was stopped');
          pid = undefined;
        } finally {
          if (pid) {
            try { process.kill(pid, 'SIGKILL'); }
            catch (err) { if (err.code !== 'ESRCH') throw err; }
          }
          await fixture.hub.shutdown();
        }
      });
    }
  }
});

test('keep close waits for confirmed adapter shutdown and reports it', async () => {
  const fixture = setup();
  const gate = Promise.withResolvers();
  fixture.adapters.get('edit').create = () => ({ async prompt() {}, close: () => gate.promise });
  const session = await ownSession(fixture);
  const turn = fixture.hub.prompt(session.id, 'start');
  await fixture.hub.wait(session.id, { after: turn.after, timeout_s: 2 });
  let settled = false;
  const closing = fixture.hub.close(session.id).then((value) => { settled = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  gate.resolve();
  const result = await closing;
  assert.equal(result.agent_stopped, true);
});

test('a failed race registration starts no member turns', async () => {
  const { hub, repo, adapters } = setup();
  let started = 0;
  adapters.get('edit').create = () => { started++; return { async prompt() {}, close() {} }; };
  const write = hub.store.writeJson.bind(hub.store);
  hub.store.writeJson = (id, name, value) => {
    if (name === 'races.json') throw new Error('fixture: race save failed');
    write(id, name, value);
  };
  await assert.rejects(hub.createRace({ cwd: repo, prompt: 'compare', agents: ['edit', 'edit'], mode: 'full' }), /race save failed/);
  assert.equal(started, 0);
  assert.deepEqual(hub.listRaces(), []);
  assert.equal(hub.list({ state: 'closed' }).length, 2);
});

test('iPhone folder inspection uses its cancellable view task without changing the global failure', () => {
  const source = readFileSync(new URL('../../../apps/ios/Cortex/Views/Screens.swift', import.meta.url), 'utf8');
  const probe = source.split('.task(id: cwd) {')[1].split('\n        .task {')[0];
  assert.match(probe, /try\? await client\.send\("GET", "\/v1\/folders\/inspect"/);
  assert.match(probe, /!Task\.isCancelled && cwd == folder/);
  assert.doesNotMatch(probe, /model\.attempt|model\.failure/);
});

test('the scorecard counts worktrees in Level and qualifies non-ask races', () => {
  const source = readFileSync(new URL('../../../docs/SUPERIORITY.md', import.meta.url), 'utf8');
  const [level, belowLevel] = source.split('## Level')[1].split('## Behind today');
  const behind = belowLevel.split('## Not assessed')[0];
  assert.match(level, /^\| 23 \|.*(?:HEAD|commit).*outside.*(?:Edits|edits).*full/m);
  assert.doesNotMatch(belowLevel, /^\| 23 \|/m);
  assert.match(source, new RegExp('level on ' + level.match(/^\| \d+ \|/gm).length +
    ' and behind on ' + behind.match(/^\| \d+ \|/gm).length + '\\.'));
});

test('replacing the source repository cannot redirect an existing worktree removal', async () => {
  const fixture = setup();
  const session = await ownSession(fixture);
  renameSync(fixture.repo, fixture.repo + '-old');
  mkdirSync(fixture.repo);
  fixture.git('init', '-q');
  await assert.rejects(fixture.hub.close(session.id, { worktree: 'remove', force: true }), reject('worktree_changed', 'worktree'));
  assert.equal(readFileSync(join(session.cwd, 'file.txt'), 'utf8'), 'original\n');
});

test('retrying removal of a legacy worktree already removed by Git is idempotent', async () => {
  const fixture = setup();
  const session = await ownSession(fixture);
  const saved = { ...fixture.hub.must(session.id) };
  delete saved.worktree_identity;
  fixture.hub.store.saveSession(saved);
  fixture.git('worktree', 'remove', session.cwd);
  const restarted = new Hub({ store: fixture.hub.store, adapters: fixture.adapters });
  const reply = await restarted.close(session.id, { worktree: 'remove' });
  assert.equal(reply.worktree_removed, true);
  assert.equal(reply.branch_kept, session.worktree.branch);
});

test('a persisted removal intent reserves its checkout immediately after restart', async () => {
  const fixture = setup();
  const session = await ownSession(fixture);
  const saved = { ...fixture.hub.must(session.id) };
  saved.worktree_intent = {
    action: 'remove',
    tree: { ...saved.worktree, ...saved.worktree_identity },
    branch: saved.worktree.branch,
  };
  fixture.hub.store.saveSession(saved);
  const restarted = new Hub({ store: fixture.hub.store, adapters: fixture.adapters });
  await assert.rejects(
    restarted.createSession({ agent: 'edit', cwd: session.cwd }),
    reject('worktree_in_use', 'cwd'),
  );
});

test('worktree compatibility avoids Git options added after worktree support', () => {
  const source = readFileSync(new URL('../src/worktrees.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /--path-format=absolute/);
  assert.doesNotMatch(source, /\['worktree', 'list', '--porcelain', '-z'\]/);
});

test('destructive removal and checkout do not load live repository programs', () => {
  const source = readFileSync(new URL('../src/worktrees.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\['worktree', 'remove'/);
  assert.match(source, /isolatedCheckout/);
  assert.match(source, /rename\(tree\.path/);
});
