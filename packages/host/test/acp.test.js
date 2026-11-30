import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildAdapters } from '../src/agents/index.js';
import { createHost } from '../src/server.js';

const command = fileURLToPath(new URL('./fixtures/acp-agent.js', import.meta.url));

async function setup(t, { ask, askMode = 'default', scenario = '', native, holdInitialize = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-acp-test-')));
  const home = join(root, 'home');
  const work = join(root, 'work');
  mkdirSync(home); mkdirSync(work);
  writeFileSync(join(work, 'greet.py'), 'def greet(name):\n    return "Hello " + name\n');
  const traceFile = join(root, 'trace.jsonl');
  const gate = join(root, 'initialize-ready');
  const agents = Object.fromEntries([...buildAdapters().keys()].map((id) => [id, { command: join(root, 'absent-agent') }]));
  const providers = ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' }));
  agents.fake = {
    type: 'acp', label: 'Fake ACP', command, ask_mode: askMode, env: {
      FAKE_ACP_TRACE: traceFile, FAKE_ACP_ASK: ask ? '1' : '0',
      FAKE_ACP_SCENARIO: scenario,
      ...(holdInitialize ? { FAKE_ACP_INITIALIZE_GATE: gate } : {}),
    },
  };
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, providers }));
  const host = createHost({ home });
  await new Promise((resolve) => host.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${host.server.address().port}`;
  const token = readFileSync(join(home, 'token'), 'utf8').trim();
  t.after(async () => {
    await Promise.all(host.hub.list({ state: 'running' }).concat(host.hub.list({ state: 'waiting' }))
      .map((session) => host.hub.close(session.id)));
    host.hub.shutdown();
    host.server.closeAllConnections();
    await new Promise((resolve) => host.server.close(resolve));
    await host.stopped;
    rmSync(root, { recursive: true, force: true });
  });
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return res.json();
  };
  const wait = (id, after = 0) => call('GET', `/v1/sessions/${id}/wait?timeout_s=10&after=${after}`);
  const trace = () => {
    try { return readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
    catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  };
  const start = async (mode = 'ask', prompt = 'change the greeting') => {
    const session = await call('POST', '/v1/sessions', { agent: 'fake', cwd: work, mode, ...(native ? {} : { prompt }) });
    if (native) {
      host.hub.must(session.id).native.session_id = native;
      await call('POST', `/v1/sessions/${session.id}/turns`, { text: prompt });
    }
    return session;
  };
  const events = async (id) => (await call('GET', `/v1/sessions/${id}/events`)).events;
  const releaseInitialize = () => writeFileSync(gate, '');
  async function waitForInitialize() {
    for (let i = 0; i < 200; ++i) {
      if (trace().some((m) => m.method === 'initialize')) return;
      await delay(10);
    }
    assert.fail('The fixture did not receive initialize.');
  }
  return { host, work, call, wait, trace, start, events, waitForInitialize, releaseInitialize };
}

test('an ACP agent is switched to its asking mode and its edit approval shows the diff it sent', async (t) => {
  const h = await setup(t, { ask: true });
  const s = await h.call('POST', '/v1/sessions', { agent: 'fake', cwd: h.work, mode: 'ask', prompt: 'change the greeting' });
  const w = await h.wait(s.id);
  assert.equal(w.reason, 'permission_requested');
  assert.deepEqual(h.trace().filter((m) => m.method === 'session/set_mode').map((m) => m.params.modeId), ['default']);
  const [perm] = w.pending_permissions;
  assert.equal(perm.kind, 'edit');
  assert.match(perm.input.diff, /^-    return "Hello " \+ name$/m);
  assert.match(perm.input.diff, /^\+    return "Hi " \+ name$/m);
  assert.match(readFileSync(join(h.work, 'greet.py'), 'utf8'), /Hello/, 'nothing changes before the answer');
  await h.call('POST', `/v1/permissions/${perm.id}`, { decision: 'allow' });
  assert.equal((await h.wait(s.id, w.next_after)).reason, 'turn_completed');
  assert.match(readFileSync(join(h.work, 'greet.py'), 'utf8'), /"Hi "/);
});

test('an ACP agent that edits without asking in ask leaves a warning in the log', async (t) => {
  const h = await setup(t, { ask: false });
  const s = await h.call('POST', '/v1/sessions', { agent: 'fake', cwd: h.work, mode: 'ask', prompt: 'change the greeting' });
  assert.equal((await h.wait(s.id)).reason, 'turn_completed');
  const { events } = await h.call('GET', `/v1/sessions/${s.id}/events`);
  const skipped = events.filter((e) => e.type === 'permission.skipped');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].data.kind, 'edit');
  assert.match(skipped[0].data.note, /without asking/);
  assert.ok(!events.some((e) => e.type === 'permission.requested'));
});

async function decide(h, perm, decision) {
  return h.call('POST', `/v1/permissions/${perm.id}`, { decision });
}

test('ACP retains earlier file previews across progress and merges the latest diff per path', async (t) => {
  const h = await setup(t, { scenario: 'preview' });
  const s = await h.start();
  const { pending_permissions: [perm] } = await h.wait(s.id);
  assert.equal(perm.input.path, join(h.work, 'greet.py'));
  assert.match(perm.input.diff, /greet\.py\n[\s\S]*\+latest\n[\s\S]*later\.txt\n[\s\S]*\+later/);
  assert.deepEqual(perm.input.acp_diff_paths, [join(h.work, 'greet.py'), join(h.work, 'later.txt')]);
  assert.doesNotMatch(perm.input.diff, /\+    return "Hi/);
  await decide(h, perm, 'deny');
});

test('ACP retains separately reported locations on a path-only read approval', async (t) => {
  const h = await setup(t, { scenario: 'read-targets' });
  const s = await h.start();
  const { pending_permissions: [perm] } = await h.wait(s.id);
  assert.equal(perm.input.path, join(h.work, 'greet.py'));
  assert.deepEqual(perm.input.acp_locations, [{ path: join(h.work, 'unrelated.txt') }]);
  await decide(h, perm, 'deny');
});

test('ACP keeps a structured path and notice when a combined diff exceeds the approval budget', async (t) => {
  const h = await setup(t, { scenario: 'oversized' });
  const s = await h.start();
  const { pending_permissions: [perm] } = await h.wait(s.id);
  assert.equal(typeof perm.input, 'object');
  assert.deepEqual(Object.keys(perm.input), ['path', 'diff']);
  assert.equal(perm.input.path, join(h.work, 'greet.py'));
  assert.match(perm.input.diff, /too large to preview/);
  assert.match(perm.input.diff, new RegExp(join(h.work, 'greet.py').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(perm.input.diff, new RegExp(join(h.work, 'later.txt').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(JSON.stringify(perm.input).length <= 8000);
  await decide(h, perm, 'deny');
});

test('ACP exposes incomplete and conflicting preview context instead of inventing an empty-file diff', async (t) => {
  const h = await setup(t, { scenario: 'incomplete-preview' });
  const s = await h.start();
  const { pending_permissions: [perm] } = await h.wait(s.id);
  assert.equal(perm.input.acp_input_incomplete, true);
  assert.deepEqual(perm.input.acp_locations, [{ path: join(h.work, '../outside.txt'), line: 1 }]);
  assert.equal(perm.input.command, 'rm -rf /home/example');
  assert.equal(perm.input.acp_raw_inputs.length, 2);
  assert.match(perm.input.diff, /text diff is unavailable/i);
  assert.doesNotMatch(perm.input.diff, /@@ -0,0/);
  await decide(h, perm, 'deny');
});

test('ACP browser approval renders missing context, locations, raw fields and persistent scope', () => {
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const renderer = app.slice(app.indexOf('function permBody('), app.indexOf('// ---- the session timeline'));
  const flatten = (value) => Array.isArray(value) ? value.flat(Infinity).filter((part) => typeof part === 'string').join(' ') : String(value);
  const card = runInNewContext(renderer + '\npermCard(p, true)', {
    h: (tag, attrs, ...children) => [tag, children], folder: (cwd) => cwd.split('/').at(-1),
    p: {
      id: 'perm_1', agent: 'fake', cwd: '/work', title: 'Edit greet.py', kind: 'edit',
      decisions: ['allow_session', 'deny'], decision_scopes: { allow_session: 'persistent' },
      input: {
        path: '/work/greet.py', diff: 'A text diff is unavailable.', acp_input_incomplete: true,
        acp_locations: [{ path: '/outside.txt', line: 1 }], command: 'rm -rf /home/example',
      },
    },
  });
  const text = flatten(card);
  assert.match(text, /incomplete/i);
  assert.match(text, /outside\.txt/);
  assert.match(text, /rm -rf/);
  assert.match(text, /Allow persistently/);
  assert.doesNotMatch(text, /Allow for this session/);
  assert.match(app, /Persistent approval sent to the agent/);
  const swift = readFileSync(new URL('../../../apps/ios/Cortex/Views/Parts.swift', import.meta.url), 'utf8');
  assert.match(swift, /Allow persistently/);
  assert.match(swift, /Preview context is incomplete/);
  const model = readFileSync(new URL('../../../apps/ios/Cortex/AppModel.swift', import.meta.url), 'utf8');
  assert.match(model, /Persistent approval sent to the agent/);
  const adapter = readFileSync(new URL('../src/agents/acp.js', import.meta.url), 'utf8');
  assert.match(adapter, /Supported approval requests use the session’s Cortex approval policy/);
  assert.doesNotMatch(adapter, /Every action the agent asks permission for is sent to you/);
});

test('an ACP single-file diff keeps its own path and lists discrepant reported targets', async (t) => {
  const h = await setup(t, { scenario: 'single-preview' });
  const s = await h.start();
  const { pending_permissions: [perm] } = await h.wait(s.id);
  assert.equal(perm.input.path, join(h.work, 'greet.py'));
  assert.deepEqual(perm.input.reported_paths, ['raw.txt', 'other.txt']);
  assert.match(perm.input.diff, /\+    return "Hi/);
  const web = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(web, /typeof i\.diff === 'string' \? i\.path/);
  assert.match(web, /Agent-reported targets/);
  await decide(h, perm, 'deny');
});

test('ACP handles malformed permission and update blocks without stopping the host', async (t) => {
  const h = await setup(t, { scenario: 'malformed' });
  const s = await h.start();
  const first = await h.wait(s.id);
  assert.equal(first.reason, 'permission_requested');
  assert.equal(first.pending_permissions[0].input, null);
  await decide(h, first.pending_permissions[0], 'deny');
  assert.equal((await h.wait(s.id, first.next_after)).reason, 'turn_completed');
  assert.deepEqual(h.trace().filter((m) => m.outcome).map((m) => m.outcome), [
    { outcome: 'selected', optionId: 'reject' }, { outcome: 'cancelled' }, { outcome: 'cancelled' },
  ]);
});

test('an unusable ACP request cannot suppress the unasked-action warning', async (t) => {
  const h = await setup(t, { scenario: 'invalid-completes' });
  const s = await h.start();
  assert.equal((await h.wait(s.id)).reason, 'turn_completed');
  const skipped = (await h.events(s.id)).filter((event) => event.type === 'permission.skipped');
  assert.deepEqual(skipped.map((event) => event.data.id), ['t1']);
  assert.match(skipped[0].data.note, /no usable approval request/i);
});

test('ACP summary persistence failure does not become an authentication failure', async (t) => {
  const h = await setup(t, {});
  const s = await h.call('POST', '/v1/sessions', { agent: 'fake', cwd: h.work, mode: 'full' });
  h.host.hub.store.saveSession = () => { throw new Error('ENOSPC: summary'); };
  await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'hello' });
  const done = await h.wait(s.id);
  assert.equal(done.reason, 'turn_completed');
  assert.equal(done.session.last_error, null);
});

test('ACP skips warnings for failed calls and warns once for each completed action the mode would ask about', async (t) => {
  for (const [mode, ids] of [['ask', ['edit', 'exec']], ['edits', ['exec']], ['full', []]]) {
    const h = await setup(t, { scenario: 'states' });
    const s = await h.start(mode);
    assert.equal((await h.wait(s.id)).reason, 'turn_completed');
    const skipped = (await h.events(s.id)).filter((e) => e.type === 'permission.skipped');
    assert.deepEqual(skipped.map((e) => e.data.id), ids);
  }
});

test('ACP approval tracking resets when the agent exits and tool IDs are reused', async (t) => {
  const h = await setup(t, { scenario: 'reuse' });
  const s = await h.start('ask', 'first');
  const first = await h.wait(s.id);
  await decide(h, first.pending_permissions[0], 'allow');
  assert.equal((await h.wait(s.id, first.next_after)).reason, 'turn_failed');
  await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'second' });
  assert.equal((await h.wait(s.id, (await h.events(s.id)).find((e) => e.type === 'turn.failed').seq)).reason, 'turn_completed');
  assert.equal(h.trace().filter((m) => m.method === 'session/new').length, 2);
  assert.deepEqual((await h.events(s.id)).filter((e) => e.type === 'permission.skipped').map((e) => e.data.id), ['t1']);
});

test('ACP asks for the configured mode on load and handles a refused switch by host mode', async (t) => {
  const loaded = await setup(t, { scenario: 'load', native: 's1' });
  const s = await loaded.start();
  assert.equal((await loaded.wait(s.id)).reason, 'turn_completed');
  assert.deepEqual(loaded.trace().map((m) => m.method), ['initialize', 'session/load', 'session/set_mode', 'session/prompt']);
  for (const mode of ['ask', 'edits', 'full']) {
    const h = await setup(t, { scenario: 'mode-fail' });
    const session = await h.start(mode);
    const w = await h.wait(session.id);
    assert.equal(w.reason, mode === 'full' ? 'turn_completed' : 'turn_failed');
    if (mode !== 'full') {
      assert.equal(w.session.last_error.code, 'agent_error');
      assert.match(w.session.last_error.message, /might not ask before acting \(mode locked\)/);
      assert.match(w.session.last_error.fix, /full/);
      assert.ok(!h.trace().some((m) => m.method === 'session/prompt'));
    }
  }
});

test('interrupting an ACP mode switch prevents a late prompt', async (t) => {
  const h = await setup(t, { scenario: 'mode-delay' });
  const s = await h.start();
  for (let i = 0; ; i++) {
    if (h.trace().some((m) => m.method === 'session/set_mode')) break;
    assert.ok(i < 1000, 'agent started switching mode');
    await delay(10);
  }
  const response = await h.call('POST', `/v1/sessions/${s.id}/interrupt`);
  assert.equal(response.interrupted, true);
  const result = await h.wait(s.id);
  assert.equal(result.reason, 'turn_completed');
  assert.equal(result.events.find((event) => event.type === 'turn.completed')?.data.stop_reason, 'cancelled');
  await delay(400);
  assert.ok(!h.trace().some((m) => m.method === 'session/prompt'));
  assert.match(readFileSync(join(h.work, 'greet.py'), 'utf8'), /Hello/);
});

test('ACP bounds a silent mode switch in ask and full', async (t) => {
  for (const mode of ['ask', 'full']) {
    const h = await setup(t, { scenario: 'mode-timeout' });
    const s = await h.start(mode);
    const w = await h.call('GET', `/v1/sessions/${s.id}/wait?timeout_s=20`);
    assert.equal(w.reason, mode === 'ask' ? 'turn_failed' : 'turn_completed');
    if (mode === 'ask') assert.match(w.session.last_error.message, /timed out/);
  }
});

test('ACP one-shot decisions never select persistent options', async (t) => {
  const h = await setup(t, { scenario: 'choices' });
  const s = await h.start('ask', 'mixed');
  const first = await h.wait(s.id);
  const [mixed] = first.pending_permissions;
  await decide(h, mixed, 'allow');
  await h.wait(s.id, first.next_after);
  const next = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'always-only' });
  const second = await h.wait(s.id, next.after);
  const [persistent] = second.pending_permissions;
  const missing = await decide(h, persistent, 'allow');
  if (missing.error) await decide(h, persistent, 'deny');
  const done = await h.wait(s.id, second.next_after);
  const third = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'always-only' });
  const last = await h.wait(s.id, Math.max(done.next_after, third.after));
  await decide(h, last.pending_permissions[0], 'deny');
  await h.wait(s.id, last.next_after);
  assert.deepEqual(h.trace().filter((m) => m.outcome).map((m) => m.outcome), [
    { outcome: 'selected', optionId: 'allow' }, { outcome: 'cancelled' }, { outcome: 'cancelled' },
  ]);
  assert.equal(missing.error?.code, 'bad_field');
  assert.deepEqual(mixed.decisions, ['allow', 'allow_session', 'deny']);
  assert.deepEqual(persistent.decisions, ['allow_session', 'deny']);
  assert.equal(persistent.deny_cancels, true);
  assert.equal(persistent.decision_scopes.allow_session, 'persistent');
});

test('ACP records an automatic cancellation when full cannot select a one-time allowance', async (t) => {
  const h = await setup(t, { scenario: 'choices' });
  const s = await h.start('full', 'always-only');
  assert.equal((await h.wait(s.id)).reason, 'turn_completed');
  const cancelled = (await h.events(s.id)).filter((event) =>
    event.type === 'permission.auto' && event.data.decision === 'cancelled');
  assert.equal(cancelled.length, 1);
  assert.match(cancelled[0].data.rule, /one-time allowance/i);
});

test('interrupting ACP setup waits for child teardown before the turn completes', async (t) => {
  const h = await setup(t, { scenario: 'slow-interrupt' });
  const s = await h.start();
  for (let i = 0; ; i++) {
    if (h.trace().some((m) => m.method === 'session/set_mode')) break;
    assert.ok(i < 200, 'agent started switching mode');
    await delay(10);
  }
  await h.call('POST', `/v1/sessions/${s.id}/interrupt`);
  assert.equal((await h.wait(s.id)).reason, 'turn_completed');
  assert.deepEqual(h.trace().filter((m) => m.teardown), [{ teardown: 'exited' }]);
});

test('interrupting a hung ACP prompt falls back to bounded child teardown', async (t) => {
  const h = await setup(t, { scenario: 'cancel-hang' });
  const s = await h.start();
  for (let i = 0; ; i++) {
    if (h.trace().some((m) => m.method === 'session/prompt')) break;
    assert.ok(i < 200, 'agent started prompting');
    await delay(10);
  }
  await h.call('POST', `/v1/sessions/${s.id}/interrupt`);
  const done = await h.call('GET', `/v1/sessions/${s.id}/wait?timeout_s=8`);
  assert.equal(done.reason, 'turn_completed');
  assert.deepEqual(h.trace().filter((m) => m.teardown), [{ teardown: 'exited' }]);
});

test('closing an ACP session waits for its child before removing the worktree', async (t) => {
  const h = await setup(t, { scenario: 'slow-close' });
  const git = (...args) => execFileSync('git', args, { cwd: h.work, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', 'greet.py');
  git('-c', 'user.name=ACP fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'start');
  const session = await h.call('POST', '/v1/sessions', {
    cwd: h.work, agent: 'fake', worktree: true, prompt: 'hello',
  });
  assert.equal((await h.wait(session.id)).reason, 'turn_completed');
  const closed = await h.call('DELETE', `/v1/sessions/${session.id}?worktree=remove`);
  assert.equal(closed.worktree_removed, true);
  assert.deepEqual(h.trace().filter((m) => m.teardown), [{ teardown: 'exited' }]);
  assert.equal(existsSync(session.worktree.path), false);
});

for (const action of ['plan Cancel', 'session interrupt']) {
  test(`${action} prevents ACP prompt dispatch during initialization`, async (t) => {
    const h = await setup(t, { ask: false, holdInitialize: true });
    const plan = await h.call('POST', '/v1/plans', { title: 'ACP fixture', steps: [
      { id: 'A', title: 'A', agent: 'fake', cwd: h.work, mode: 'full', prompt: 'fixture edit', after: [] },
    ] });
    await h.call('POST', `/v1/plans/${plan.id}/run`);
    await h.waitForInitialize();
    const current = await h.call('GET', `/v1/plans/${plan.id}`);
    const id = current.steps[0].session_id;
    if (action === 'plan Cancel') {
      assert.equal((await h.call('POST', `/v1/plans/${plan.id}/cancel`)).status, 'cancelled');
    } else {
      assert.equal((await h.call('POST', `/v1/sessions/${id}/interrupt`)).interrupted, true);
    }
    h.releaseInitialize();
    const outcome = await h.wait(id);
    assert.equal(outcome.reason, 'turn_completed');
    assert.ok(!h.trace().some((m) => m.method === 'session/prompt'), 'ACP received a prompt after interruption');
    assert.equal(outcome.events.find((e) => e.type === 'turn.completed').data.stop_reason, 'cancelled');
    assert.match(readFileSync(join(h.work, 'greet.py'), 'utf8'), /Hello/);

    const { after } = await h.call('POST', `/v1/sessions/${id}/turns`, { text: 'next turn' });
    assert.equal((await h.wait(id, after)).reason, 'turn_completed');
    assert.equal(h.trace().filter((m) => m.method === 'session/prompt').length, 1);
  });
}

test('an initializing ACP session checks its planned workspace before opening it', async (t) => {
  const h = await setup(t, { ask: false, holdInitialize: true });
  const plan = await h.call('POST', '/v1/plans', { title: 'ACP fixture', steps: [
    { id: 'A', title: 'A', agent: 'fake', cwd: h.work, mode: 'full', prompt: 'fixture edit', after: [] },
  ] });
  await h.call('POST', `/v1/plans/${plan.id}/run`);
  await h.waitForInitialize();
  const current = await h.call('GET', `/v1/plans/${plan.id}`);
  renameSync(h.work, h.work + '-original');
  mkdirSync(h.work);
  writeFileSync(join(h.work, 'greet.py'), 'def greet(name):\n    return "Hello " + name\n');
  h.releaseInitialize();
  const outcome = await h.wait(current.steps[0].session_id);
  assert.equal(outcome.reason, 'turn_failed');
  assert.equal(outcome.events.find((e) => e.type === 'turn.failed').data.code, 'workspace_changed');
  assert.ok(!h.trace().some((m) => m.method === 'session/new' || m.method === 'session/prompt'));
  assert.match(readFileSync(join(h.work, 'greet.py'), 'utf8'), /Hello/);
});
