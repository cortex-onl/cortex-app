import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { serveMcp } from '../src/mcp.js';
import { createHost } from '../src/server.js';

process.env.CORTEX_HOST_MOCK = '1';

async function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-merge-')));
  const home = join(root, 'host');
  const repo = join(root, 'repo');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(repo);
  process.env.CORTEX_HOST_HOME = home;
  const agentIds = ['claude', 'codex', 'codex-local', ...[...ACP_AGENTS, ...ACP_REGISTRY_AGENTS].map(({ id }) => id)];
  const agents = Object.fromEntries(agentIds.map((id) => [id, { command: join(root, 'absent') }]));
  const providers = ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, providers }));
  const at = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trimEnd();
  const git = (...args) => at(repo, ...args);
  const write = (cwd, file, data) => writeFileSync(join(cwd, file), data);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  write(repo, 'a.txt', 'base A\n');
  write(repo, 'b.txt', 'base B\n');
  git('add', '.');
  git('commit', '-qm', 'base');

  let host, base;
  async function start() {
    host = createHost({ home: process.env.CORTEX_HOST_HOME });
    host.server.listen(0, '127.0.0.1');
    await once(host.server, 'listening');
    assert.ok(host.server.address().port > 7700);
    base = `http://127.0.0.1:${host.server.address().port}`;
  }
  async function stop() {
    host.server.closeAllConnections();
    await new Promise((resolve) => host.server.close(resolve));
    await host.stopped;
  }
  t.after(async () => {
    if (host?.server.listening) await stop();
    rmSync(root, { recursive: true, force: true });
  });
  await start();

  // Replace the mock turn with a deterministic write in each actual racer worktree.
  const adapters = host.adapters;
  const mock = adapters.get('mock');
  let edits = [];
  adapters.set('mock', {
    ...mock, create: (session) => ({
      async prompt() { await edits[Number(session.model)]?.(session.cwd); },
      close() {},
    }),
  });

  async function call(method, path, body, token = host.token) {
    const response = await fetch(base + path, {
      method, headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      }, body: body ? JSON.stringify(body) : undefined,
    });
    const data = response.headers.get('content-type').includes('application/json') ? await response.json() : await response.text();
    return { status: response.status, data };
  }
  async function ok(...args) {
    const reply = await call(...args);
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
    return reply.data;
  }
  async function race(mode, work, cwd = repo) {
    edits = work;
    const race = await ok('POST', '/v1/races', { mode, cwd, prompt: 'Do the task', agents: ['mock:0', 'mock:1'] });
    for (const { id } of race.sessions) {
      const finished = await ok('GET', `/v1/sessions/${id}/wait?timeout_s=10`);
      assert.equal(finished.reason, 'turn_completed');
    }
    return { ...race, url: `/v1/races/${race.id}`, branch: `cortex/race-${race.id}`, ids: race.sessions.map(({ id }) => id) };
  }
  async function device(scopes) {
    const { code } = await ok('POST', '/v1/devices/pairings', { scopes });
    return (await ok('POST', '/v1/pair', { code }, null)).token;
  }
  const index = (cwd = repo) => readFileSync(resolve(cwd, at(cwd, 'rev-parse', '--git-path', 'index')));
  const state = () => [git('symbolic-ref', 'HEAD'), git('rev-parse', 'HEAD'), index()];
  const logs = (id) => readFileSync(join(home, 'races', id, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { at, git, repo, home, write, call, ok, race, state, device, logs,
    get base() { return base; }, get token() { return host.token; }, get store() { return host.hub.store; }, restart: async () => { await stop(); await start(); } };
}

function refusal(reply, status, code, field) {
  assert.equal(reply.status, status, JSON.stringify(reply.data));
  assert.equal(reply.data.error.code, code);
  if (field) assert.equal(reply.data.error.field, field);
  assert.ok(reply.data.error.message && reply.data.error.fix);
}

function oneFile(f) {
  return [(cwd) => f.write(cwd, 'a.txt', 'from racer\n'), () => {}];
}

test('race compare and merge build a whole racer or selected files without touching the checkout', async (t) => {
  const f = await setup(t);
  const base = f.git('rev-parse', 'HEAD');
  const binary = Buffer.from([0, 255, 13, 10, 0]);
  const literal = ':(glob)*\tname.txt';
  const race = await f.race('edits', [
    (cwd) => {
      f.write(cwd, 'a.txt', 'first A\n');
      f.at(cwd, 'commit', '-qam', 'racer commit');
      f.write(cwd, literal, binary);
    },
    (cwd) => { f.write(cwd, 'b.txt', 'second B\n'); f.at(cwd, 'add', 'b.txt'); },
  ]);
  // A changed and staged checkout is safe during review and branch preparation.
  f.write(f.repo, 'a.txt', 'my staged change\n');
  f.git('add', 'a.txt');
  const before = f.state();
  const racerIndexes = race.worktrees.map((cwd) => {
    const path = resolve(cwd, f.at(cwd, 'rev-parse', '--git-path', 'index'));
    return [path, readFileSync(path)];
  });
  const compare = await f.ok('GET', race.url + '/compare');
  assert.deepEqual(racerIndexes.map(([path]) => [path, readFileSync(path)]), racerIndexes);
  assert.equal(compare.base, base);
  assert.deepEqual(compare.racers.map(({ racer, files }) => [racer, files.map(({ path, added, removed }) => [path, added, removed])]),
    [[race.ids[0], [[literal, null, null], ['a.txt', 1, 1]]], [race.ids[1], [['b.txt', 1, 1]]]]);
  assert.deepEqual(compare.overlaps, [{ racers: race.ids, files: [] }]);
  assert.match(compare.racers[0].patch, /GIT binary patch/);
  assert.match(compare.racers[0].patch, /\+first A/);
  const merge = (pick, message) => f.ok('POST', race.url + '/merge', { pick, message });

  const whole = await merge([{ racer: race.ids[0] }], 'Take first racer');
  assert.deepEqual(whole.conflicts, []);
  assert.equal(whole.branch, race.branch);
  assert.equal(f.git('log', '-1', '--format=%s', race.branch), 'Take first racer');
  assert.deepEqual(f.git('diff', '--name-only', '-z', base, race.branch).split('\0').filter(Boolean), [literal, 'a.txt']);
  assert.equal(f.git('show', `${race.branch}:b.txt`), 'base B');
  assert.deepEqual(execFileSync('git', ['-C', f.repo, 'show', `${race.branch}:${literal}`]), binary);
  assert.deepEqual(f.state(), before);
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'my staged change\n');

  const combined = await merge([{ racer: race.ids[0], files: ['a.txt'] }, { racer: race.ids[1], files: ['b.txt'] }], 'Combine');
  assert.deepEqual(combined.conflicts, []);
  assert.match(combined.patch, /\+first A/);
  assert.match(combined.patch, /\+second B/);
  assert.equal(f.git('rev-parse', `${race.branch}^`), base);
  assert.equal(f.git('diff', '--name-only', base, race.branch), 'a.txt\nb.txt');
  assert.deepEqual(f.state(), before);
  assert.deepEqual(f.logs(race.id).at(-1).data, { branch: race.branch, files: ['a.txt', 'b.txt'], racers: race.ids });
});

test('race merge refuses the same file picked from two racers even when they edit the same line', async (t) => {
  const f = await setup(t);
  const race = await f.race('edits', ['left', 'right'].map((text) => (cwd) => f.write(cwd, 'a.txt', text + '\n')));
  const compare = await f.ok('GET', race.url + '/compare');
  assert.deepEqual(compare.overlaps, [{ racers: race.ids, files: ['a.txt'] }]);
  refusal(await f.call('POST', race.url + '/merge', {
    pick: race.ids.map((racer) => ({ racer })), message: 'Overlap',
  }), 409, 'file_picked_twice', 'pick');
  assert.equal(f.git('branch', '--list', race.branch), '');
});

test('race merge reports incompatible picked paths and leaves its branch at the race base', async (t) => {
  const f = await setup(t);
  const base = f.git('rev-parse', 'HEAD');
  const race = await f.race('edits', [
    (cwd) => f.write(cwd, 'collision', 'file\n'),
    (cwd) => { mkdirSync(join(cwd, 'collision')); f.write(cwd, 'collision/child', 'child\n'); },
  ]);
  const before = f.state();
  const merge = await f.ok('POST', race.url + '/merge', { pick: race.ids.map((racer) => ({ racer })), message: 'Try both paths' });
  assert.deepEqual(new Set(merge.conflicts), new Set(['collision', 'collision/child']));
  assert.equal(merge.patch, '');
  assert.equal(f.git('rev-parse', race.branch), base);
  assert.deepEqual(f.state(), before);
  refusal(await f.call('POST', race.url + '/apply'), 409, 'race_not_merged');
  const retry = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[1] }], message: 'Retry' });
  assert.deepEqual(retry.conflicts, []);
});

test('race apply requires approval in full, preserves the checkout on deny and refuses a dirty checkout', async (t) => {
  const f = await setup(t);
  const race = await f.race('full', oneFile(f));
  const before = f.state();
  const request = () => f.ok('POST', race.url + '/apply');
  const decide = (permission, decision, token) => f.ok('POST', `/v1/permissions/${permission.id}`, { decision }, token);
  refusal(await f.call('POST', race.url + '/apply'), 409, 'race_not_merged');
  await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winning edit' });

  const first = (await request()).permission;
  assert.equal(first.race_id, race.id);
  assert.equal(first.kind, 'merge');
  assert.match(first.title, /cortex\/race-.*a\.txt/);
  assert.equal(first.cwd, f.repo);
  assert.equal(first.input.checkout, f.repo);
  assert.match(first.input.patch, /\+from racer/);
  assert.deepEqual(first.decisions, ['allow', 'deny']);
  refusal(await f.call('POST', `/v1/permissions/${first.id}`, { decision: 'allow_session' }), 400, 'bad_field', 'decision');
  assert.deepEqual((await f.ok('GET', '/v1/permissions')).permissions.map(({ id }) => id), [first.id]);
  assert.deepEqual(f.state(), before);
  await decide(first, 'deny');
  assert.deepEqual(f.state(), before);
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'base A\n');

  const old = (await request()).permission;
  f.write(f.repo, 'b.txt', 'dirty after approval was requested\n');
  refusal(await f.call('POST', `/v1/permissions/${old.id}`, { decision: 'allow' }), 409, 'checkout_dirty');
  refusal(await f.call('POST', race.url + '/apply'), 409, 'checkout_dirty');
  assert.deepEqual(f.state(), before);
  assert.equal(readFileSync(join(f.repo, 'b.txt'), 'utf8'), 'dirty after approval was requested\n');
  f.git('restore', 'b.txt');

  await f.restart();
  const permission = (await request()).permission;
  assert.deepEqual(permission.input.files, ['a.txt']);
  const saves = [];
  const saveRaces = f.store.saveRaces.bind(f.store);
  t.mock.method(f.store, 'saveRaces', (races) => {
    saveRaces(races);
    const { permission, intent } = races[race.id].merge;
    saves.push({ decision: permission?.decision, intent: intent?.kind });
  });
  const approved = await decide(permission, 'allow');
  assert.deepEqual(saves[0], { decision: 'allow', intent: undefined });
  assert.equal(approved.sha, f.git('rev-parse', 'HEAD'));
  assert.equal(f.git('rev-parse', 'HEAD^'), before[1]);
  assert.equal(f.git('rev-parse', 'HEAD^2'), f.git('rev-parse', race.branch));
  assert.equal(f.git('symbolic-ref', 'HEAD'), before[0]);
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'from racer\n');
  assert.deepEqual(f.logs(race.id).filter(({ type }) => type === 'race.applied').map(({ data }) => data), [{ sha: approved.sha }]);
});

test('a bare worktree race pins every racer to the first base even if HEAD advances', async (t) => {
  const f = await setup(t);
  const bare = join(dirname(f.repo), 'bare');
  f.git('clone', '--bare', '-q', '.', bare);
  f.at(bare, 'config', 'user.name', 'Test');
  f.at(bare, 'config', 'user.email', 'test@example.invalid');
  const base = f.at(bare, 'rev-parse', 'HEAD');
  const tree = f.at(bare, 'rev-parse', 'HEAD^{tree}');
  const advanced = f.at(bare, 'commit-tree', tree, '-p', base, '-m', 'Advance during setup');
  const save = f.store.saveSession.bind(f.store);
  let moved = false;
  f.store.saveSession = (session) => {
    save(session);
    if (!moved && session.race_id && session.worktree) {
      moved = true;
      f.at(bare, 'update-ref', 'HEAD', advanced, base);
    }
  };
  const race = await f.race('edits', oneFile(f), bare);
  assert.equal(f.at(bare, 'rev-parse', 'HEAD'), advanced);
  assert.deepEqual(race.worktrees.map((cwd) => f.at(cwd, 'rev-parse', 'HEAD')), [base, base]);
  assert.equal((await f.ok('GET', race.url + '/compare')).base, base);
  const merged = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winning edit' });
  assert.equal(f.at(bare, 'rev-parse', merged.sha + '^'), base);
  refusal(await f.call('POST', race.url + '/apply'), 409, 'checkout_detached');
});

test('race approval waits for an overlapping session checkpoint window', async (t) => {
  const f = await setup(t);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const race = await f.race('full', [...oneFile(f), () => held]);
  const before = f.state();
  await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winning edit' });
  const { permission } = await f.ok('POST', race.url + '/apply');
  const session = await f.ok('POST', '/v1/sessions', { agent: 'mock', model: '2', cwd: f.repo, prompt: 'Hold the turn' });
  try {
    refusal(await f.call('POST', `/v1/permissions/${permission.id}`, { decision: 'allow' }), 409, 'race_merge_busy');
    assert.deepEqual(f.state(), before);
  } finally { release(); }
  assert.equal((await f.ok('GET', `/v1/sessions/${session.id}/wait?timeout_s=10`)).reason, 'turn_completed');
  const retry = (await f.ok('POST', race.url + '/apply')).permission;
  assert.equal((await f.ok('POST', `/v1/permissions/${retry.id}`, { decision: 'allow' })).sha, f.git('rev-parse', 'HEAD'));
});

test('race apply pins the reviewed source and target and aborts a conflicting checkout merge', async (t) => {
  const f = await setup(t);
  const race = await f.race('full', oneFile(f));
  await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
  const { sha } = (await f.ok('GET', race.url)).merge;
  const { permission } = await f.ok('POST', race.url + '/apply', { sha });
  refusal(await f.call('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'While pending' }), 409, 'race_merge_busy');
  f.git('switch', '-qc', 'different-target');
  refusal(await f.call('POST', `/v1/permissions/${permission.id}`, { decision: 'allow' }), 409, 'race_merge_changed');
  f.git('switch', 'main');
  refusal(await f.call('POST', race.url + '/apply', { sha: f.git('rev-parse', 'HEAD') }), 409, 'race_merge_changed');

  f.write(f.repo, 'a.txt', 'conflicting checkout commit\n');
  f.git('commit', '-qam', 'Checkout change');
  const head = f.git('rev-parse', 'HEAD');
  const pending = (await f.ok('POST', race.url + '/apply', { sha })).permission;
  refusal(await f.call('POST', `/v1/permissions/${pending.id}`, { decision: 'allow' }), 409, 'checkout_merge_failed');
  assert.equal(f.git('rev-parse', 'HEAD'), head);
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'conflicting checkout commit\n');
  assert.equal((await f.ok('GET', race.url)).merge.intent, undefined);
});

test('race operations use the generated surfaces and enforce pairing scopes', async (t) => {
  const f = await setup(t);
  const race = await f.race('edits', oneFile(f));
  const [read, control, approve] = await Promise.all([f.device(['read']), f.device(['control']), f.device(['approve'])]);
  await f.ok('GET', race.url + '/compare', undefined, read);
  refusal(await f.call('GET', race.url + '/compare', undefined, control), 403, 'scope_missing');
  refusal(await f.call('POST', race.url + '/merge', {}, read), 403, 'scope_missing');
  refusal(await f.call('POST', race.url + '/apply', undefined, read), 403, 'scope_missing');
  const pick = [{ racer: race.ids[0] }];
  await f.ok('POST', race.url + '/merge', { pick, message: 'Winner' }, control);
  const { permission } = await f.ok('POST', race.url + '/apply', undefined, control);
  const decision = `/v1/permissions/${permission.id}`;
  refusal(await f.call('POST', decision, { decision: 'allow' }, control), 403, 'scope_missing');
  await f.ok('POST', decision, { decision: 'deny' }, approve);

  const openapi = await f.ok('GET', '/openapi.json');
  const guide = await f.ok('GET', '/llms.txt');
  const input = new PassThrough();
  const output = new PassThrough();
  const reply = once(output, 'data');
  serveMcp(input, output);
  input.write('{"id":1,"method":"tools/list"}\n');
  const tools = JSON.parse((await reply)[0]).result.tools;
  for (const [operation, method, scope] of [['compare', 'get', 'read'], ['merge', 'post', 'control'], ['apply', 'post', 'control']]) {
    assert.equal(openapi.paths[`/v1/races/{id}/${operation}`][method]['x-cortex-scope'], scope);
    assert.ok(guide.includes(`### races.${operation}\n\n`));
    assert.match(guide.split(`### races.${operation}`)[1].split('### ')[0], new RegExp(`Required scope: \`${scope}\``));
    assert.ok(tools.some(({ name }) => name === `cortex_races_${operation}`));
  }
  const tool = tools.find(({ name }) => name === 'cortex_races_merge');
  const pickSchema = openapi.paths['/v1/races/{id}/merge'].post.requestBody.content['application/json'].schema.properties.pick;
  assert.deepEqual(pickSchema.items, tool.inputSchema.properties.pick.items);
  assert.deepEqual(pickSchema.items.properties.files, { type: 'array', items: { type: 'string' } });
});

test('race compare recovers the original base from legacy worktree branch creation', async (t) => {
  const f = await setup(t);
  f.git('config', 'core.logAllRefUpdates', 'true');
  const base = f.git('rev-parse', 'HEAD');
  const race = await f.race('edits', [(cwd) => {
    f.write(cwd, 'a.txt', 'committed racer edit\n');
    f.at(cwd, 'commit', '-qam', 'Racer commit');
  }, () => {}]);
  f.write(f.repo, 'b.txt', 'checkout moved\n');
  f.git('commit', '-qam', 'New checkout commit');
  const path = join(f.home, 'races.json');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  delete stored[race.id].base;
  delete stored[race.id].repo;
  writeFileSync(path, JSON.stringify(stored));
  await f.restart();

  const compare = await f.ok('GET', race.url + '/compare');
  assert.equal(compare.base, base);
  assert.deepEqual(compare.racers[0].files.map(({ path }) => path), ['a.txt']);
  assert.deepEqual(compare.racers[1].files, []);
});

test('race compare uses saved legacy worktree bases after reflogs expire', async (t) => {
  const f = await setup(t);
  const base = f.git('rev-parse', 'HEAD');
  const race = await f.race('edits', oneFile(f));
  const path = join(f.home, 'races.json');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  delete stored[race.id].base;
  delete stored[race.id].repo;
  writeFileSync(path, JSON.stringify(stored));
  f.git('reflog', 'expire', '--expire=now', '--all');
  await f.restart();
  assert.equal((await f.ok('GET', race.url + '/compare')).base, base);
});

test('race merge applies a compatible file and directory selection as one tree', async (t) => {
  const f = await setup(t);
  f.write(f.repo, 'existing', 'parent\n');
  f.git('add', 'existing');
  f.git('commit', '-qm', 'Add parent');
  const race = await f.race('edits', [
    (cwd) => { unlinkSync(join(cwd, 'existing')); mkdirSync(join(cwd, 'existing')); f.write(cwd, 'existing/child', 'child\n'); },
    (cwd) => unlinkSync(join(cwd, 'existing')),
  ]);
  const merged = await f.ok('POST', race.url + '/merge', {
    pick: [{ racer: race.ids[0], files: ['existing/child'] }, { racer: race.ids[1], files: ['existing'] }],
    message: 'Compatible topology',
  });
  assert.deepEqual(merged.conflicts, []);
  assert.equal(f.git('show', `${race.branch}:existing/child`), 'child');
});

test('race machine patches keep context despite repository diff preferences', async (t) => {
  const f = await setup(t);
  f.write(f.repo, 'context.txt', 'one\ntwo\nthree\n');
  f.git('add', 'context.txt');
  f.git('commit', '-qm', 'Add context');
  f.git('config', 'diff.context', '0');
  const race = await f.race('edits', [(cwd) => f.write(cwd, 'context.txt', 'one\nchanged\nthree\n'), () => {}]);
  const compared = await f.ok('GET', race.url + '/compare');
  assert.match(compared.racers[0].patch, / one\n-two\n\+changed\n three/);
  const merged = await f.ok('POST', race.url + '/merge', {
    pick: [{ racer: race.ids[0] }], message: 'Context-safe patch',
  });
  assert.deepEqual(merged.conflicts, []);
});

test('race patch renderers retain content that resembles headers and patch metadata', async () => {
  const element = (tag, value) => ({
    tag, value, nodeType: 1, children: [], attrs: {}, handlers: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute(name, value) { this.attrs[name] = value; if (name === 'value') this.value = value; },
    addEventListener(type, handler) { this.handlers[type] = handler; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
  });
  const app = element('div');
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
    .replaceAll("import('./push-settings.js')", 'loadPushSettings()') + '\nglobalThis.testDiffView = diffView;';
  const context = {
    document: { getElementById: () => app, createElement: element, createTextNode: (value) => element('#text', value), documentElement: { dataset: {} } },
    window: {}, navigator: {}, location: new URL('http://127.0.0.1/'), matchMedia: () => ({ matches: true }),
    addEventListener() {}, AbortController, localStorage: { getItem: () => null },
    loadPushSettings: () => Promise.resolve({ pushSettings: () => null }), fetch: () => new Promise(() => {}),
  };
  runInNewContext(source, context);
  const patch = 'diff --git a/a b/a\nold mode 100644\nnew mode 100755\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n--- removed\n+++ added\n\\ No newline at end of file\n';
  const rendered = context.testDiffView(patch, true);
  const flatten = (node) => [node, ...(node.children || []).flatMap(flatten)];
  const text = flatten(rendered).map(({ value }) => value);
  assert.ok(text.includes('old mode 100644'));
  assert.ok(text.includes('new mode 100755'));
  assert.ok(text.includes('--- removed'));
  assert.ok(text.includes('+++ added'));
  assert.ok(text.includes('\\ No newline at end of file'));
  const swift = readFileSync(new URL('../../../apps/ios/Cortex/Models.swift', import.meta.url), 'utf8');
  assert.match(swift, /var inHunk = false/);
  assert.doesNotMatch(swift, /let skipped = \[[^\]]*"old mode"/);
});

test('race apply detects hidden checkout edits', async (t) => {
  const f = await setup(t);
  const race = await f.race('full', oneFile(f));
  await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
  f.git('update-index', '--assume-unchanged', 'b.txt');
  f.write(f.repo, 'b.txt', 'hidden edit\n');
  refusal(await f.call('POST', race.url + '/apply'), 409, 'checkout_dirty');
  f.git('update-index', '--no-assume-unchanged', 'b.txt');
  f.git('restore', 'b.txt');
});

test('race apply ignores branch mergeOptions and uses the reviewed tree', async (t) => {
  const f = await setup(t);
  const race = await f.race('full', oneFile(f));
  await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
  f.git('config', 'branch.main.mergeOptions', '-s ours');
  const { permission } = await f.ok('POST', race.url + '/apply');
  await f.ok('POST', `/v1/permissions/${permission.id}`, { decision: 'allow' });
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'from racer\n');
});

test('race apply ignores mergeOptions for a branch containing an equals sign', async (t) => {
  const f = await setup(t);
  f.git('branch', '-m', 'main=review');
  f.git('config', 'branch.main=review.mergeOptions', '-s ours');
  const race = await f.race('full', oneFile(f));
  const merged = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
  const target = f.git('rev-parse', 'HEAD');
  const { permission } = await f.ok('POST', race.url + '/apply');
  const allowed = await f.ok('POST', `/v1/permissions/${permission.id}`, { decision: 'allow' });
  assert.equal(f.git('show', '-s', '--format=%P', 'HEAD'), `${target} ${merged.sha}`);
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'from racer\n');
  assert.deepEqual(f.logs(race.id).filter(({ type }) => type === 'race.applied').map(({ data }) => data), [{ sha: allowed.sha }]);
});

test('race apply refuses a checkout conflict on a union-marked path', async (t) => {
  const f = await setup(t);
  f.write(f.repo, '.gitattributes', 'a.txt merge=union\n');
  f.git('add', '.gitattributes');
  f.git('commit', '-qm', 'Mark file for union');
  const race = await f.race('full', oneFile(f));
  const merged = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
  assert.match(merged.patch, /\+from racer/);
  f.write(f.repo, 'a.txt', 'from checkout\n');
  f.git('commit', '-qam', 'Edit the same line');
  const target = f.git('rev-parse', 'HEAD');
  const index = f.git('write-tree');
  const { permission } = await f.ok('POST', race.url + '/apply');
  refusal(await f.call('POST', `/v1/permissions/${permission.id}`, { decision: 'allow' }), 409, 'checkout_merge_failed');
  assert.equal(f.git('rev-parse', 'HEAD'), target);
  assert.equal(f.git('write-tree'), index);
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'from checkout\n');
  assert.ok(!f.logs(race.id).some(({ type }) => type === 'race.applied'));
});

test('race compare bounds snapshots and serializes overlapping comparisons', async (t) => {
  const f = await setup(t);
  const race = await f.race('edits', [(cwd) => f.write(cwd, 'large.bin', Buffer.alloc(17_000_000, 1)), () => {}]);
  refusal(await f.call('GET', race.url + '/compare'), 409, 'race_snapshot_too_large');

  const small = await f.race('edits', oneFile(f));
  const replies = await Promise.all([f.call('GET', small.url + '/compare'), f.call('GET', small.url + '/compare')]);
  assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 409]);
  assert.equal(replies.find(({ status }) => status === 409).data.error.code, 'race_merge_busy');
});

test('race compare identifies non-UTF-8 patch text instead of reporting a missing race', async (t) => {
  const f = await setup(t);
  const race = await f.race('edits', [(cwd) => f.write(cwd, 'latin.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])), () => {}]);
  refusal(await f.call('GET', race.url + '/compare'), 409, 'race_patch_encoding');
});

test('restart reconciles an interrupted race build and cancels its durable approval', async (t) => {
  const f = await setup(t);
  const race = await f.race('full', oneFile(f));
  const merged = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
  await f.ok('POST', race.url + '/apply');
  const path = join(f.home, 'races.json');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  stored[race.id].merge.intent = { kind: 'build' };
  writeFileSync(path, JSON.stringify(stored));
  await f.restart();
  assert.equal((await f.ok('GET', '/v1/permissions')).permissions.length, 0);
  assert.equal(f.git('rev-parse', race.branch), stored[race.id].merge.base);
  assert.equal((await f.ok('GET', race.url)).merge.sha, undefined);
  assert.ok(f.logs(race.id).some(({ type, data }) => type === 'permission.resolved' && data.decision === 'cancelled'));
  assert.notEqual(merged.sha, stored[race.id].merge.base);
});

test('restart records an interrupted race application that moved the exact target', async (t) => {
  const f = await setup(t);
  const race = await f.race('full', oneFile(f));
  const merged = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
  await f.ok('POST', race.url + '/apply');
  const old = f.git('rev-parse', 'HEAD');
  f.git('merge', '--no-ff', '--no-edit', merged.sha);
  const applied = f.git('rev-parse', 'HEAD');
  const path = join(f.home, 'races.json');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  stored[race.id].merge.intent = { kind: 'apply', target: { cwd: f.repo, branch: 'main', sha: old }, merge_sha: merged.sha };
  writeFileSync(path, JSON.stringify(stored));
  await f.restart();
  assert.equal((await f.ok('GET', race.url)).merge.applied_sha, applied);
  assert.deepEqual(f.logs(race.id).filter(({ type }) => type === 'race.applied').map(({ data }) => data), [{ sha: applied }]);
});

test('restart aborts a recorded conflicted race application and preserves the approval decision', async (t) => {
  for (const locked of [false, true]) {
    const name = locked ? 'an index lock keeps apply recovery pending until a retry' : 'startup aborts the exact merge';
    await t.test(name, async (subtest) => {
      const f = await setup(subtest);
      const race = await f.race('full', oneFile(f));
      const merged = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
      f.write(f.repo, 'a.txt', 'from checkout\n');
      f.git('commit', '-qam', 'Diverge');
      const tip = f.git('rev-parse', 'HEAD');
      const { permission } = await f.ok('POST', race.url + '/apply');
      assert.throws(() => f.git('merge', '--no-ff', '--no-edit', merged.sha), { status: 1 });
      assert.equal(f.git('rev-parse', 'MERGE_HEAD'), merged.sha);
      assert.equal(f.git('status', '--porcelain'), 'UU a.txt');
      assert.match(readFileSync(join(f.repo, 'a.txt'), 'utf8'), /^<<<<<<< /m);

      const saved = join(f.home, 'races.json');
      const stored = JSON.parse(readFileSync(saved, 'utf8'));
      stored[race.id].merge.intent = { kind: 'apply', target: { cwd: f.repo, branch: 'main', sha: tip }, merge_sha: merged.sha };
      writeFileSync(saved, JSON.stringify(stored));
      const mergeHead = resolve(f.repo, f.git('rev-parse', '--git-path', 'MERGE_HEAD'));
      const lock = resolve(f.repo, f.git('rev-parse', '--git-path', 'index.lock'));
      if (locked) writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
      await f.restart();
      const recovered = (await f.ok('GET', race.url)).merge;
      if (locked) {
        assert.equal(recovered.intent?.kind, 'apply');
        assert.equal(f.git('rev-parse', 'MERGE_HEAD'), merged.sha);
        refusal(await f.call('POST', race.url + '/apply'), 409, 'race_merge_busy');
        unlinkSync(lock);
        await f.ok('POST', race.url + '/apply');
      }
      assert.equal(f.git('status', '--porcelain'), '');
      assert.equal(f.git('rev-parse', 'HEAD'), tip);
      assert.throws(() => readFileSync(mergeHead), { code: 'ENOENT' });
      assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'from checkout\n');
      const current = (await f.ok('GET', race.url)).merge;
      assert.equal(current.intent, undefined);
      assert.equal(current.applied_sha, undefined);
      const resolutions = f.logs(race.id).filter(({ type, data }) => type === 'permission.resolved' && data.id === permission.id);
      assert.deepEqual(resolutions.map(({ data }) => data.decision), ['allow']);
      assert.ok(!f.logs(race.id).some(({ type }) => type === 'race.applied'));
    });
  }
});

test('restart aborts a recorded conflicted race application whatever line ending Git accepts in MERGE_HEAD', async (t) => {
  // HARDEN-A grok r1 F1: recovery compared MERGE_HEAD's bytes with "<sha>\n", so another ending Git still reads
  // as the same commit dropped the intent and left the conflict in the checkout.
  for (const [label, ending] of [['no newline', ''], ['CRLF', '\r\n'], ['two newlines', '\n\n']]) {
    await t.test(label, async (subtest) => {
      const f = await setup(subtest);
      const race = await f.race('full', oneFile(f));
      const merged = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
      f.write(f.repo, 'a.txt', 'from checkout\n');
      f.git('commit', '-qam', 'Diverge');
      const tip = f.git('rev-parse', 'HEAD');
      await f.ok('POST', race.url + '/apply');
      assert.throws(() => f.git('merge', '--no-ff', '--no-edit', merged.sha), { status: 1 });
      const saved = join(f.home, 'races.json');
      const stored = JSON.parse(readFileSync(saved, 'utf8'));
      stored[race.id].merge.intent = { kind: 'apply', target: { cwd: f.repo, branch: 'main', sha: tip }, merge_sha: merged.sha };
      writeFileSync(saved, JSON.stringify(stored));
      const mergeHead = resolve(f.repo, f.git('rev-parse', '--git-path', 'MERGE_HEAD'));
      writeFileSync(mergeHead, merged.sha + ending);
      assert.equal(f.git('rev-parse', '-q', '--verify', 'MERGE_HEAD'), merged.sha);
      assert.equal(f.git('status', '--porcelain'), 'UU a.txt');
      await f.restart();
      assert.equal((await f.ok('GET', race.url)).merge.intent, undefined);
      assert.equal(f.git('status', '--porcelain'), '');
      assert.equal(f.git('rev-parse', 'HEAD'), tip);
      assert.throws(() => readFileSync(mergeHead), { code: 'ENOENT' });
      assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'from checkout\n');
    });
  }
});

test('restart recovery ignores a branch or tag named MERGE_HEAD', async (t) => {
  // HARDEN-O r2 codex F1 / r3 grok F1: recovery read the name MERGE_HEAD, which also resolves refs/heads/MERGE_HEAD
  // and refs/tags/MERGE_HEAD, so it kept the intent after the merge was aborted or completed.
  // HARDEN-U grok r1 F2: Git still reads a MERGE_HEAD whose object name is followed by a NUL as the merge.
  for (const [label, kind] of [['conflicted, with a branch', 'branch'], ['completed, with a tag', 'tag'], ['conflicted, MERGE_HEAD ending in a NUL', 'nul']]) {
    await t.test(label, async (subtest) => {
      const f = await setup(subtest);
      const race = await f.race('full', oneFile(f));
      const merged = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
      f.write(f.repo, 'a.txt', 'from checkout\n');
      f.git('commit', '-qam', 'Diverge');
      const tip = f.git('rev-parse', 'HEAD');
      await f.ok('POST', race.url + '/apply');
      const saved = join(f.home, 'races.json');
      const stored = JSON.parse(readFileSync(saved, 'utf8'));
      stored[race.id].merge.intent = { kind: 'apply', target: { cwd: f.repo, branch: 'main', sha: tip }, merge_sha: merged.sha };
      writeFileSync(saved, JSON.stringify(stored));
      if (kind === 'branch') {
        assert.throws(() => f.git('merge', '--no-ff', '--no-edit', merged.sha), { status: 1 });
        f.git('branch', 'MERGE_HEAD', merged.sha);
      } else if (kind === 'nul') {
        assert.throws(() => f.git('merge', '--no-ff', '--no-edit', merged.sha), { status: 1 });
        writeFileSync(resolve(f.repo, f.git('rev-parse', '--git-path', 'MERGE_HEAD')), merged.sha + '\0');
        assert.equal(f.git('rev-parse', '--verify', 'MERGE_HEAD'), merged.sha);
      } else {
        f.write(f.repo, 'a.txt', 'from checkout\n');
        f.git('merge', '-q', '--no-ff', '--no-edit', '-X', 'ours', merged.sha);
        f.git('tag', 'MERGE_HEAD', merged.sha);
      }
      const applied = f.git('rev-parse', 'HEAD');
      await f.restart();
      const recovered = (await f.ok('GET', race.url)).merge;
      assert.equal(recovered.intent, undefined);
      assert.equal(f.git('status', '--porcelain'), '');
      assert.throws(() => readFileSync(resolve(f.repo, f.git('rev-parse', '--git-path', 'MERGE_HEAD'))), { code: 'ENOENT' });
      if (kind !== 'tag') {
        assert.equal(f.git('rev-parse', 'HEAD'), tip);
        assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'from checkout\n');
        assert.equal(recovered.applied_sha, undefined);
      } else {
        assert.notEqual(applied, tip);
        assert.equal(recovered.applied_sha, applied);
      }
    });
  }
});

test('restart recovery keeps the apply intent when MERGE_HEAD is a link or a special file', { skip: process.platform === 'win32' }, async (t) => {
  // HARDEN-U codex r1 F5: the marker read followed links, blocked on a FIFO and read the whole file.
  for (const kind of ['link', 'fifo']) {
    await t.test(kind, async (subtest) => {
      const f = await setup(subtest);
      const race = await f.race('full', oneFile(f));
      const merged = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
      f.write(f.repo, 'a.txt', 'from checkout\n');
      f.git('commit', '-qam', 'Diverge');
      const tip = f.git('rev-parse', 'HEAD');
      await f.ok('POST', race.url + '/apply');
      const saved = join(f.home, 'races.json');
      const stored = JSON.parse(readFileSync(saved, 'utf8'));
      stored[race.id].merge.intent = { kind: 'apply', target: { cwd: f.repo, branch: 'main', sha: tip }, merge_sha: merged.sha };
      writeFileSync(saved, JSON.stringify(stored));
      assert.throws(() => f.git('merge', '--no-ff', '--no-edit', merged.sha), { status: 1 });
      const marker = resolve(f.repo, f.git('rev-parse', '--git-path', 'MERGE_HEAD'));
      rmSync(marker);
      if (kind === 'link') {
        writeFileSync(marker + '-target', merged.sha + '\n');
        symlinkSync(marker + '-target', marker);
      } else execFileSync('mkfifo', [marker]);
      await f.restart();
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('recovery did not finish')), 10_000); });
      try {
        const recovered = (await Promise.race([f.ok('GET', race.url), late])).merge;
        // Not read as this merge, and not cleared: the intent stays for a later retry.
        assert.equal(recovered.intent?.kind, 'apply');
      } finally { clearTimeout(timer); }
      assert.equal(f.git('rev-parse', 'HEAD'), tip);
      rmSync(marker);
    });
  }
});

test('a race write retries startup reconciliation after a Git ref lock clears', async (t) => {
  const f = await setup(t);
  const race = await f.race('full', oneFile(f));
  const merged = await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Winner' });
  await f.ok('POST', race.url + '/apply');
  const path = join(f.home, 'races.json');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  stored[race.id].merge.intent = { kind: 'build' };
  writeFileSync(path, JSON.stringify(stored));
  const lock = resolve(f.repo, f.git('rev-parse', '--git-path', `refs/heads/${race.branch}.lock`));
  writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
  await f.restart();
  assert.equal((await f.ok('GET', race.url)).merge.intent.kind, 'build');
  assert.equal(f.git('rev-parse', race.branch), merged.sha);
  const blocked = await f.call('POST', race.url + '/apply');
  unlinkSync(lock);
  const reader = await f.device(['read']);
  refusal(await f.call('POST', race.url + '/apply', undefined, reader), 403, 'scope_missing');
  await f.ok('GET', race.url + '/compare', undefined, reader);
  assert.equal(f.git('rev-parse', race.branch), merged.sha);
  const recovered = await f.call('POST', race.url + '/apply');
  assert.equal(f.git('rev-parse', race.branch), stored[race.id].merge.base);
  refusal(blocked, 409, 'race_merge_busy');
  refusal(recovered, 409, 'race_not_merged');
  assert.equal((await f.ok('GET', race.url)).merge.intent, undefined);
  assert.equal((await f.ok('GET', '/v1/permissions')).permissions.length, 0);
  assert.ok(f.logs(race.id).some(({ type, data }) => type === 'permission.resolved' && data.decision === 'cancelled'));
});

test('restart preserves a checked-out race branch until build recovery is safe', async (t) => {
  for (const linked of [false, true]) {
    await t.test(linked ? 'linked worktree' : 'main checkout', async (subtest) => {
      const f = await setup(subtest);
      const race = await f.race('full', oneFile(f));
      const pick = [{ racer: race.ids[0] }];
      const merged = await f.ok('POST', race.url + '/merge', { pick, message: 'Winner' });
      const cwd = linked ? join(dirname(f.repo), 'linked worktree') : f.repo;
      if (linked) f.git('worktree', 'add', cwd, race.branch);
      else f.git('checkout', '-q', race.branch);
      f.write(cwd, 'notes.txt', 'keep these notes\n');
      const state = () => [
        f.at(cwd, 'symbolic-ref', 'HEAD'), f.at(cwd, 'rev-parse', 'HEAD'),
        readFileSync(resolve(cwd, f.at(cwd, 'rev-parse', '--git-path', 'index'))),
        f.at(cwd, '--no-optional-locks', 'status', '--porcelain'),
      ];
      const before = state();
      const primary = f.state();
      const saved = join(f.home, 'races.json');
      const stored = JSON.parse(readFileSync(saved, 'utf8'));
      stored[race.id].merge.intent = { kind: 'build' };
      writeFileSync(saved, JSON.stringify(stored));
      await f.restart();
      const recovered = (await f.ok('GET', race.url)).merge;
      assert.equal(f.git('rev-parse', race.branch), merged.sha, 'startup recovery must preserve the checked-out branch tip');
      assert.equal(recovered.intent?.kind, 'build');
      refusal(await f.call('POST', race.url + '/merge', { pick, message: 'Try again' }), 409, 'race_merge_busy');
      refusal(await f.call('POST', race.url + '/apply'), 409, 'race_merge_busy');
      assert.deepEqual(state(), before);
      assert.deepEqual(f.state(), primary);
      assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), 'from racer\n');
      assert.equal(readFileSync(join(cwd, 'notes.txt'), 'utf8'), 'keep these notes\n');

      f.at(cwd, 'checkout', '-q', '--detach');
      refusal(await f.call('POST', race.url + '/apply'), 409, 'race_not_merged');
      assert.equal(f.git('rev-parse', race.branch), stored[race.id].merge.base);
      assert.equal(f.at(cwd, 'rev-parse', 'HEAD'), merged.sha);
      assert.equal(f.at(cwd, '--no-optional-locks', 'status', '--porcelain'), '?? notes.txt');
      assert.equal((await f.ok('GET', race.url)).merge.intent, undefined);
    });
  }
});

test('race approval preserves ignored checkout files when a selected file would overwrite them', async (t) => {
  const f = await setup(t);
  const race = await f.race('edits', [(cwd) => f.write(cwd, 'private.txt', 'selected\n'), () => {}]);
  await f.ok('POST', race.url + '/merge', { pick: [{ racer: race.ids[0] }], message: 'Add file' });
  f.write(f.repo, '.git/info/exclude', 'private.txt\n');
  f.write(f.repo, 'private.txt', 'keep this ignored data\n');
  const before = f.state();
  const { permission } = await f.ok('POST', race.url + '/apply');
  refusal(await f.call('POST', `/v1/permissions/${permission.id}`, { decision: 'allow' }), 409, 'checkout_merge_failed');
  assert.deepEqual(f.state(), before);
  assert.equal(readFileSync(join(f.repo, 'private.txt'), 'utf8'), 'keep this ignored data\n');
});

test('the browser selects racer files, reviews the built patch and shows the apply approval', async (t) => {
  const f = await setup(t);
  const race = await f.race('edits', [(cwd) => f.write(cwd, 'a.txt', 'left\n'), (cwd) => f.write(cwd, 'b.txt', 'right\n')]);
  const element = (tag, value) => ({
    tag, value, nodeType: 1, children: [], attrs: {}, handlers: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute(name, value) { this.attrs[name] = value; if (name === 'value') this.value = value; },
    addEventListener(type, handler) { this.handlers[type] = handler; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
  });
  const app = element('div');
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
    .replaceAll("import('./push-settings.js')", 'loadPushSettings()');
  await runInNewContext(source, {
    document: { getElementById: () => app, createElement: element, createTextNode: (value) => element('#text', value), documentElement: { dataset: {} } },
    window: {}, navigator: {}, location: new URL(`${f.base}/#/race/${race.id}`),
    matchMedia: () => ({ matches: true }), addEventListener() {}, AbortController,
    localStorage: { getItem: (key) => key === 'cortex.token' ? f.token : null },
    loadPushSettings: () => Promise.resolve({ pushSettings: () => null }),
    fetch: (path, options) => path === '/v1/events' ? new Promise(() => {}) : fetch(f.base + path, options),
  });
  const flatten = (node) => [node, ...node.children.flatMap(flatten)];
  const label = (node) => node.children.map((child) => child.value).join('');
  async function find(predicate) {
    for (let i = 0; i < 100; i++) {
      const found = flatten(app).find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('Expected browser control did not appear');
  }
  const button = (text) => find((node) => node.tag === 'button' && label(node) === text);
  await (await button('Compare')).handlers.click();
  const a = await find((node) => node.attrs['aria-label']?.startsWith('Select a.txt from'));
  const b = await find((node) => node.attrs['aria-label']?.startsWith('Select b.txt from'));
  await find((node) => node.tag === '#text' && node.value === 'No change listed');
  a.checked = true; a.handlers.change();
  b.checked = true; b.handlers.change();
  const form = await find((node) => node.tag === 'form' && node.className === 'race-compare');
  await form.handlers.submit({ preventDefault() {} });
  await find((node) => node.tag === '#text' && node.value === race.branch);
  await (await button('Apply')).handlers.click();
  const approval = await find((node) => node.attrs['data-perm']);
  assert.ok(label(approval.children[0]).includes(race.branch));
  assert.equal(flatten(approval).some((node) => label(node) === 'Allow for this session'), false);
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'base A\n');
  const allow = flatten(approval).find((node) => node.tag === 'button' && label(node) === 'Allow');
  await allow.handlers.click({ currentTarget: allow });
  await find((node) => node.tag === '#text' && node.value.startsWith('Applied at'));
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'left\n');
  assert.equal(readFileSync(join(f.repo, 'b.txt'), 'utf8'), 'right\n');
});
