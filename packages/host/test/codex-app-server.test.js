import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createHost } from '../src/server.js';

const command = fileURLToPath(new URL('./fixtures/codex-app-server.js', import.meta.url));

async function setup(t, { legacy = false } = {}) {
  process.env.CORTEX_HOST_MOCK = '1';
  const root = mkdtempSync(join(tmpdir(), 'cortex-codex-test-'));
  const home = join(root, 'home');
  const previousHome = process.env.CORTEX_HOST_HOME;
  process.env.CORTEX_HOST_HOME = home;
  const project = join(root, 'project');
  const traceFile = join(root, 'trace.jsonl');
  const output = join(project, 'edited.txt');
  mkdirSync(home);
  mkdirSync(project);
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    agents: {
      codex: { command, env: { CORTEX_CODEX_FIXTURE_TRACE: traceFile, CORTEX_CODEX_FIXTURE_LEGACY: legacy ? '1' : '0' } },
      'codex-local': { command: join(root, 'disabled') },
    },
  }));

  let host, base;
  const start = async () => {
    host = createHost({ home });
    await new Promise((resolve) => host.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${host.server.address().port}`;
  };
  const stop = async () => {
    host.server.closeAllConnections();
    await new Promise((resolve) => host.server.close(resolve));
  };
  t.after(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.CORTEX_HOST_HOME;
    else process.env.CORTEX_HOST_HOME = previousHome;
  });
  await start();

  const call = async (method, path, body) => {
    const response = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${host.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const session = (mode, prompt) => call('POST', '/v1/sessions', { agent: 'codex', cwd: project, mode, prompt });
  const wait = async (id, reason, after = 0) => {
    const w = await call('GET', `/v1/sessions/${id}/wait?after=${after}&timeout_s=20`);
    assert.equal(w.reason, reason, JSON.stringify(w.session.last_error ?? w.last_message));
    return w;
  };
  const decide = (p, decision, note) => call('POST', `/v1/permissions/${p.id}`, { decision, note });
  const trace = () => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { call, session, wait, decide, trace, home, project, root, output, start, stop };
}

const decisions = (trace) => trace.filter((m) => typeof m.id === 'string' && m.id.startsWith('approval-')).map((m) => m.result);

test('Codex ask waits for file approval with a diff and applies the approved edit', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'patch updated');
  const w = await h.wait(s.id, 'permission_requested');
  const [p] = w.pending_permissions;
  assert.equal(w.session.state, 'waiting');
  assert.equal(p.tool, 'apply_patch');
  assert.equal(p.kind, 'edit');
  assert.deepEqual(p.input.changes, [{ path: 'edited.txt', kind: { type: 'add' }, diff: 'fixture edit\n' }]);
  assert.ok(!w.events.some((e) => e.type === 'turn.completed'));
  assert.equal(existsSync(h.output), false);
  assert.deepEqual(decisions(h.trace()), []);
  await h.decide(p, 'allow');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.last_message, 'Patch accepted');
  assert.equal(readFileSync(h.output, 'utf8'), 'fixture edit\n');
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }]);
  assert.deepEqual(end.session.usage, { input_tokens: 9, output_tokens: 4, cost_usd: 0 });
  const { events } = await h.call('GET', `/v1/sessions/${s.id}/events`);
  assert.deepEqual(events.find((e) => e.type === 'agent.ready').data, { model: 'fixture-model' });
  assert.deepEqual(events.find((e) => e.type === 'tool.completed').data, { id: 'patch', status: 'completed', output: '' });
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  const codex = agents.find((a) => a.id === 'codex');
  assert.equal(codex.transport, 'codex app-server (stdio)');
  assert.match(codex.approvals, /relays Codex approval requests/);
  assert.equal(h.trace().filter((m) => m.probe === 'app-server').length, 1);
});

test('Codex receives a decline and finishes the turn normally', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'edit');
  const w = await h.wait(s.id, 'permission_requested');
  await h.decide(w.pending_permissions[0], 'deny', 'Keep the file untouched.');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.last_message, 'Patch declined');
  assert.deepEqual(decisions(h.trace()), [{ decision: 'decline' }]);
  assert.equal(existsSync(h.output), false);
  assert.equal(end.events.find((e) => e.type === 'permission.resolved').data.note, 'Keep the file untouched.');
});

test('Codex edits auto-allows an in-folder patch and waits for a command', async (t) => {
  const h = await setup(t);
  const s = await h.session('edits', 'edit then command');
  const w = await h.wait(s.id, 'permission_requested');
  assert.equal(readFileSync(h.output, 'utf8'), 'fixture edit\n');
  assert.equal(w.events.find((e) => e.type === 'permission.auto')?.data.tool, 'apply_patch');
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }]);
  const [p] = w.pending_permissions;
  assert.equal(p.tool, 'shell');
  assert.equal(p.kind, 'execute');
  assert.equal(p.input.command, 'printf fixture');
  await h.decide(p, 'allow_session');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }, { decision: 'acceptForSession' }]);
  assert.deepEqual(end.events.find((e) => e.type === 'tool.completed').data, { id: 'command', status: 'completed', output: 'fixture', exit_code: 0 });

  const again = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'command' });
  const repeat = await h.wait(s.id, 'turn_completed', again.after);
  assert.equal(repeat.events.find((e) => e.type === 'permission.auto')?.data.tool, 'shell');
  assert.equal(repeat.session.usage.input_tokens, 18);
});

test('Codex edits records native workspace patches and declines requests beyond its folder', async (t) => {
  const h = await setup(t);
  symlinkSync(h.root, join(h.project, 'escape'), 'dir');
  const s = await h.session('edits', 'native edit');
  const first = await h.wait(s.id, 'turn_completed');
  assert.equal(first.events.find((e) => e.type === 'permission.auto')?.data.tool, 'apply_patch');
  const unsafePatches = ['outside', 'symlink', 'missing', 'grant', 'metadata', 'move', 'escalated'];
  for (const unsafe of unsafePatches) {
    const next = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: `unsafe ${unsafe}` });
    const end = await h.wait(s.id, 'turn_completed', next.after);
    assert.equal(end.last_message, 'Patch declined');
    assert.ok(!end.events.some((e) => e.type === 'permission.auto'));
  }
  assert.equal(existsSync(join(h.root, 'outside.txt')), false);
  assert.equal(existsSync(join(h.root, 'test.txt')), false);
  assert.deepEqual(decisions(h.trace()), Array.from({ length: unsafePatches.length }, () => ({ decision: 'decline' })));
});

test('Codex full uses unrestricted mode with no approval wait', async (t) => {
  const h = await setup(t);
  const s = await h.session('full', 'native edit');
  const w = await h.wait(s.id, 'turn_completed');
  assert.equal(w.last_message, 'Patch accepted');
  assert.deepEqual(decisions(h.trace()), []);
  assert.ok(!w.events.some((e) => e.type === 'permission.requested'));
});

test('Codex interrupts a pending approval and resumes its saved thread after a restart', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'edit');
  const w = await h.wait(s.id, 'permission_requested');
  await h.call('POST', `/v1/sessions/${s.id}/interrupt`);
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.events.find((e) => e.type === 'turn.completed').data.stop_reason, 'cancelled');
  assert.equal(existsSync(h.output), false);
  assert.equal(h.trace().find((m) => m.method === 'turn/interrupt').params.turnId, 'turn-1');
  const saved = JSON.parse(readFileSync(join(h.home, 'sessions', s.id, 'session.json'), 'utf8'));
  assert.equal(saved.native.thread_id, 'fixture-thread');

  await h.stop();
  await h.start();
  const resumed = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'just reply' });
  assert.equal((await h.wait(s.id, 'turn_completed', resumed.after)).last_message, 'Resumed');
  assert.equal(h.trace().find((m) => m.method === 'thread/resume').params.threadId, 'fixture-thread');
  const last = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'edit' });
  await h.wait(s.id, 'permission_requested', last.after);
  const { pid } = h.trace().findLast((m) => m.pid);
  assert.equal((await h.call('DELETE', `/v1/sessions/${s.id}`)).state, 'closed');
  assert.deepEqual((await h.call('GET', '/v1/permissions')).permissions, []);
  assert.equal(existsSync(h.output), false);
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch (err) {
      assert.equal(err.code, 'ESRCH');
      return;
    }
    await delay(20);
  }
  assert.fail('Closing the session left the stand-in process running.');
});

test('Codex without app-server support still runs and resumes through exec JSON', async (t) => {
  const h = await setup(t, { legacy: true });
  const s = await h.session('ask', 'first');
  const first = await h.wait(s.id, 'turn_completed');
  assert.equal(first.last_message, 'Legacy reply');
  assert.equal(first.session.usage.input_tokens, 7);
  const next = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'second' });
  assert.equal((await h.wait(s.id, 'turn_completed', next.after)).last_message, 'Legacy reply');
  const [initial, resume] = h.trace().filter((m) => m.exec).map((m) => m.exec);
  assert.ok(initial.includes('read-only'));
  assert.deepEqual(resume.slice(0, 3), ['exec', 'resume', 'legacy-thread']);
  assert.ok(resume.includes('sandbox_mode="read-only"'));
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  assert.equal(agents.find((a) => a.id === 'codex').transport, 'codex exec --json');
});
