import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHost } from '../src/server.js';

const command = fileURLToPath(new URL('./fixtures/acp-agent.js', import.meta.url));

async function setup(t, { ask, askMode = 'default' }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-acp-test-')));
  const home = join(root, 'home');
  const work = join(root, 'work');
  mkdirSync(home); mkdirSync(work);
  writeFileSync(join(work, 'greet.py'), 'def greet(name):\n    return "Hello " + name\n');
  const traceFile = join(root, 'trace.jsonl');
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents: { fake: {
    type: 'acp', label: 'Fake ACP', command, ask_mode: askMode, env: { FAKE_ACP_TRACE: traceFile, FAKE_ACP_ASK: ask ? '1' : '0' },
  } } }));
  const host = createHost({ home });
  await new Promise((resolve) => host.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${host.server.address().port}`;
  const token = readFileSync(join(home, 'token'), 'utf8').trim();
  t.after(async () => {
    host.hub.shutdown();
    host.server.closeAllConnections();
    await new Promise((resolve) => host.server.close(resolve));
  });
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return res.json();
  };
  const wait = (id, after = 0) => call('GET', `/v1/sessions/${id}/wait?timeout_s=10&after=${after}`);
  const trace = () => readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { work, call, wait, trace };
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
