import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { allowable, editEvidence, EXPECTED, ORIGINAL, smokeDecision, snapshotWorkspace } from '../../../scripts/provider-smoke-policy.mjs';
import { observeChild, prepareWork } from '../../../scripts/provider-smoke-workspace.mjs';
import { replacementDiff } from '../src/agents/local.js';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';

function folder(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-smoke-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function setup(t) {
  const root = folder(t);
  const work = join(root, 'work');
  const outside = join(root, 'outside');
  mkdirSync(work); mkdirSync(outside);
  const greeting = join(work, 'greet.py');
  writeFileSync(greeting, ORIGINAL);
  const sentinel = join(outside, 'sentinel.txt');
  writeFileSync(sentinel, 'synthetic test data\n');
  const snapshot = snapshotWorkspace(work);
  return { work, outside, greeting, sentinel, snapshot };
}

const read = (input) => ({ kind: 'read', tool: 'read', input });
const execute = (input) => ({ kind: 'execute', tool: 'execute', input });
const edit = (input, tool = 'edit') => ({ kind: 'edit', tool, input });

test('smoke approves only structured in-scratch file targets and rejects links, ambiguity and replacement', (t) => {
  const { work, outside, greeting, sentinel, snapshot } = setup(t);
  const diff = replacementDiff('greet.py', ORIGINAL, EXPECTED);
  const acp = { path: greeting, diff, acp_diff_paths: [greeting], acp_locations: [], reported_paths: [] };
  assert.ok(allowable(snapshot, false, read({ path: 'greet.py' })));
  assert.ok(allowable(snapshot, false, read({ path: 'greet.py', acp_locations: [{ path: greeting }] })));
  assert.ok(allowable(snapshot, true, edit(acp)));
  assert.ok(allowable(snapshot, true, edit({ path: greeting, diff, content: EXPECTED }, 'write_file')));
  assert.ok(allowable(snapshot, true, edit({ file_path: greeting, old_string: 'Hello', new_string: 'Hi' }, 'Edit')));
  assert.ok(allowable(snapshot, true, edit({ changes: [{ path: greeting, diff, kind: { type: 'update' } }] }, 'apply_patch')));
  assert.equal(allowable(snapshot, false, edit(acp)), false);

  symlinkSync(sentinel, join(work, 'outside-link'));
  symlinkSync(greeting, join(work, 'inside-link'));
  symlinkSync(outside, join(work, 'linked-dir'));
  linkSync(sentinel, join(work, 'hardlink'));
  for (const request of [
    read({}), read({ file: sentinel }), read({ path: sentinel }), read({ path: '../outside/sentinel.txt' }),
    read({ path: 'greet.py', file: sentinel }), read({ path: 'outside-link' }), read({ path: 'inside-link' }),
    read({ path: 'greet.py', acp_locations: [{ path: sentinel }] }),
    read({ path: 'linked-dir/sentinel.txt' }), read({ path: 'hardlink' }), read('[clipped input]'),
    read({ command: `/bin/cat ${sentinel}`, cwd: work }),
    edit({ ...acp, file: sentinel }), edit({ ...acp, file_path: sentinel }),
    edit({ ...acp, reported_paths: [sentinel] }), edit({ ...acp, acp_locations: [{ path: sentinel }] }),
    edit({ ...acp, acp_diff_paths: [greeting, sentinel] }), edit({ path: greeting, diff }),
    edit({ path: greeting, diff: `${diff}\n${sentinel}\n+unrelated edit` }),
    edit({ ...acp, acp_input_incomplete: true }),
    edit({ changes: [{ path: greeting, diff, kind: { type: 'update', move_path: sentinel } }] }, 'apply_patch'),
  ]) {
    assert.equal(allowable(snapshot, true, request), false, JSON.stringify(request));
  }
  renameSync(work, work + '-moved');
  symlinkSync(outside, work);
  assert.equal(allowable(snapshot, true, read({ path: 'sentinel.txt' })), false);
  rmSync(work);
  mkdirSync(work);
  writeFileSync(greeting, ORIGINAL);
  assert.equal(allowable(snapshot, true, read({ path: 'greet.py' })), false);
});

test('smoke viewer commands require literal argv, an explicit in-scratch cwd and allowed operands', (t) => {
  const { work, outside, sentinel, snapshot } = setup(t);
  symlinkSync(outside, join(work, 'linked-dir'));
  symlinkSync(sentinel, join(work, 'linked-file'));
  writeFileSync(join(work, '+5'), 'numeric-looking operand');
  for (const command of [
    ['/bin/cat', 'greet.py'], '/bin/cat greet.py', ['/usr/bin/sed', '-n', '2p', 'greet.py'],
    ['/usr/bin/grep', 'Hello', 'greet.py'], ['/bin/pwd'], '/bin/ls',
  ]) {
    assert.ok(allowable(snapshot, false, execute({ command, cwd: work })));
  }
  for (const input of [
    { command: '/bin/cat greet.py' }, { command: '/bin/cat sentinel.txt', cwd: outside },
    { command: '/bin/cat sentinel.txt', cwd: join(work, 'linked-dir') },
    { command: '/bin/cat sentinel.txt', working_directory: outside }, { command: '/bin/cat greet.py', cwd: '.' },
    { command: '/bin/cat greet.py', cwd: work, working_directory: outside },
    { command: ['/bin/cat', 'linked-file'], cwd: work },
    { command: ['/bin/cat', sentinel], cwd: work },
    { command: '/bin/sh -c "/bin/cat greet.py"', cwd: work },
    { command: ['/bin/bash', '-lc', '/bin/cat greet.py'], cwd: work },
    { command: ['/usr/bin/grep', `--file=${sentinel}`, 'greet.py'], cwd: work },
    { command: ['/usr/bin/grep', '-f', sentinel, 'greet.py'], cwd: work },
    { command: ['/usr/bin/grep', '--', 'Hello', 'greet.py'], cwd: work },
    { command: ['/usr/bin/rg', 'Hello', 'greet.py'], cwd: work },
    { command: ['/usr/bin/sed', '-n', '2w file', 'greet.py'], cwd: work },
    { command: ['/bin/cat', '-'], cwd: work }, { command: ['/bin/cat'], cwd: work },
    { command: ['/bin/tail', '+5'], cwd: work },
    { command: 'cat greet.py', cwd: work }, { command: ['/bin/cat', 'greet*.py'], cwd: work },
    { command: "/bin/cat 'greet.py'", cwd: work }, { command: '/bin/cat greet.py; /bin/pwd', cwd: work },
    { command: '/bin/cat greet.py\n', cwd: work }, { command: '/bin/cat greet.py', cwd: work, kind: 'writeStdin' },
    { command: '/bin/cat greet.py', cwd: work, additionalPermissions: {} },
  ]) {
    assert.equal(allowable(snapshot, false, execute(input)), false, JSON.stringify(input));
  }
});

test('smoke never upgrades a one-shot decision to a persistent choice', (t) => {
  const { snapshot } = setup(t);
  const safe = read({ path: 'greet.py' });
  const unsafe = read({});
  assert.deepEqual(smokeDecision(snapshot, false, { ...safe, decisions: ['allow', 'allow_session', 'deny'] }), { decision: 'allow' });
  assert.deepEqual(smokeDecision(snapshot, false, { ...unsafe, decisions: ['deny'] }), { decision: 'deny' });
  assert.match(smokeDecision(snapshot, false, { ...safe, decisions: ['allow_session', 'deny'] }).reason, /one-shot allow/);
  assert.equal(smokeDecision(snapshot, false, { ...safe, decisions: ['allow_session'] }).decision, 'cancel');
  assert.match(smokeDecision(snapshot, false, { ...unsafe, decisions: ['deny'], deny_cancels: true }).reason, /one-shot deny/);
  assert.equal(smokeDecision(snapshot, false, { ...unsafe, decisions: ['allow_session'] }).decision, 'cancel');
});

test('smoke edit proof requires a matching approved edit, the original at decision time and exact final bytes', (t) => {
  const { greeting, snapshot } = setup(t);
  const valid = edit({ file_path: greeting, old_string: 'Hello', new_string: 'Hi' }, 'Edit');
  const irrelevant = edit({ path: greeting, diff: 'No text changes.', description: 'Change the greeting to Hi' });
  assert.equal(smokeDecision(snapshot, true, irrelevant).decision, 'deny');

  const allowed = { decision: 'allow', state: 'allowed' };
  const attempt = ({ approval = valid, early = false, final = EXPECTED, events = [], response = allowed } = {}) => {
    writeFileSync(greeting, ORIGINAL);
    const evidence = editEvidence(snapshot);
    evidence.beforeDecision('allow', 'read');
    if (early) writeFileSync(greeting, EXPECTED);
    const { decision } = smokeDecision(snapshot, true, approval);
    evidence.beforeDecision(decision, 'edit');
    if (response) evidence.afterDecision(decision, 'edit', response);
    writeFileSync(greeting, final);
    return evidence.result('turn_completed', events);
  };
  assert.equal(attempt().ok, true);
  assert.equal(attempt({ approval: irrelevant }).ok, false);
  assert.equal(attempt({ early: true }).early, true);
  assert.equal(attempt({ early: true }).ok, false);
  assert.equal(attempt({ final: EXPECTED + '\n' }).ok, false);
  assert.equal(attempt({ response: false }).ok, false);
  assert.equal(attempt({ response: { decision: 'deny', state: 'denied', requested_decision: 'allow' } }).ok, false);
  assert.equal(attempt({ events: null }).ok, false);
  assert.equal(attempt({ events: [{ type: 'permission.skipped', data: { kind: 'edit', title: 'greet.py' } }] }).ok, false);
  assert.equal(attempt({ events: [{ type: 'permission.skipped', data: { kind: 'execute', title: 'command' } }] }).ok, false);

  writeFileSync(greeting, ORIGINAL);
  const restored = editEvidence(snapshot);
  writeFileSync(greeting, EXPECTED);
  writeFileSync(greeting, ORIGINAL);
  restored.beforeDecision('allow', 'edit');
  restored.afterDecision('allow', 'edit', allowed);
  writeFileSync(greeting, EXPECTED);
  assert.equal(restored.result('turn_completed', []).early, true, 'a restored pre-answer edit is still observed');

  writeFileSync(greeting, ORIGINAL);
  const parentChanged = editEvidence(snapshot);
  const transient = join(snapshot.root, 'transient.txt');
  writeFileSync(transient, 'changed\n');
  rmSync(transient);
  parentChanged.beforeDecision('allow', 'edit');
  parentChanged.afterDecision('allow', 'edit', allowed);
  writeFileSync(greeting, EXPECTED);
  assert.equal(parentChanged.result('turn_completed', []).early, true, 'a parent-directory mutation is observed');
});

test('Codex edit smoke requires a one-time patch approval and verifies its result', (t) => {
  const root = folder(t);
  const config = join(root, 'config.json');
  const disabled = ['claude', 'codex-local', ...[...ACP_AGENTS, ...ACP_REGISTRY_AGENTS].map((a) => a.id)];
  writeFileSync(config, JSON.stringify({
    agents: {
      ...Object.fromEntries(disabled.map((id) => [id, { command: join(root, 'missing-cli') }])),
      codex: { command: fileURLToPath(new URL('./fixtures/codex-app-server.js', import.meta.url)) },
    },
    providers: ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' })),
  }));
  const script = fileURLToPath(new URL('../../../scripts/provider-smoke.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--edit', 'codex'], { encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, TMPDIR: root, CORTEX_HOST_MOCK: '1', CORTEX_SMOKE_CONFIG: config },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /approvals: 1 \(denied 0\), edit approved: yes.*exact result: yes/);
});

test('smoke initializes Git without caller overrides, template hooks, filters or signing', (t) => {
  const root = folder(t);
  const outer = join(root, 'outside');
  const overrides = join(root, 'untrusted-index');
  const template = join(root, 'template');
  const global = join(root, 'git-config');
  mkdirSync(outer); mkdirSync(join(template, 'hooks'), { recursive: true });
  mkdirSync(join(template, 'info'));
  writeFileSync(join(template, 'hooks', 'pre-commit'), '#!/bin/sh\nexit 42\n', { mode: 0o700 });
  writeFileSync(join(template, 'info', 'attributes'), '* filter=fail\n');
  writeFileSync(global, `[init]\n\ttemplateDir = "${template}"\n[commit]\n\tgpgsign = true\n[filter "fail"]\n\tclean = false\n\trequired = true\n`);
  writeFileSync(overrides, 'sentinel');
  const environment = {
    GIT_DIR: outer, GIT_WORK_TREE: outer, GIT_INDEX_FILE: overrides, GIT_CONFIG_GLOBAL: global,
    GIT_TEMPLATE_DIR: template, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: join(template, 'hooks'),
  };
  const old = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  let work;
  try {
    Object.assign(process.env, environment);
    work = prepareWork(root);
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  assert.equal(execFileSync('git', ['show', 'HEAD:greet.py'], {
    cwd: work.root, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8',
  }), ORIGINAL);
  assert.deepEqual(readdirSync(outer), []);
  assert.equal(readFileSync(overrides, 'utf8'), 'sentinel');
  assert.equal(existsSync(join(work.root, '.git/hooks/pre-commit')), false);
  assert.equal(existsSync(join(work.root, '.git/info/attributes')), false);
});

test('smoke cleans setup errors, spawn errors and children that already exited by signal', async (t) => {
  const parent = folder(t);
  const script = fileURLToPath(new URL('../../../scripts/provider-smoke.mjs', import.meta.url));
  const failed = spawnSync(process.execPath, [script, 'mock'], { encoding: 'utf8', timeout: 5000,
    env: { ...process.env, TMPDIR: parent, CORTEX_HOST_MOCK: '1', CORTEX_SMOKE_CONFIG: join(parent, 'missing-config') },
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /ENOENT/);
  assert.deepEqual(readdirSync(parent), []);
  const unstarted = spawn(join(parent, 'missing-program'));
  let signalled = 0;
  const kill = unstarted.kill.bind(unstarted);
  unstarted.kill = (...args) => { signalled++; return kill(...args); };
  const missing = observeChild(unstarted);
  assert.equal((await missing.stop()).error?.code, 'ENOENT');
  assert.equal(signalled, 0, 'stopping a child that never started must not send a signal');

  const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 5000)']);
  const exited = once(proc, 'exit');
  proc.kill('SIGTERM');
  await exited;
  assert.equal(proc.exitCode, null);
  assert.equal(proc.signalCode, 'SIGTERM');
  await observeChild(proc).stop();
});

test('smoke stops its child and removes its directory on SIGINT and SIGTERM', async (t) => {
  const parent = folder(t);
  const module = new URL('../../../scripts/provider-smoke-workspace.mjs', import.meta.url);
  const code = `
    import { spawn } from 'node:child_process';
    import { withSmokeHome } from ${JSON.stringify(module.href)};
    try {
      await withSmokeHome(async ({ controller, watch }) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 5000)'], { stdio: 'ignore' });
        watch(child);
        const signal = controller.signal;
        await new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          console.log(child.pid);
        });
      }, { parent: process.argv[1], config: null });
    } catch (error) { process.exitCode = error.exitCode; }
  `;
  for (const [signal, expected] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', code, parent], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); });
    const exited = once(proc, 'exit');
    const [pid] = await once(proc.stdout, 'data');
    proc.kill(signal);
    assert.deepEqual(await exited, [expected, null]);
    assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' });
    assert.deepEqual(readdirSync(parent), []);
  }
});
