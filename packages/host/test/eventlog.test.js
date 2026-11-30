// A session log that cannot be written (a full disk, a folder removed underneath the host) must
// not take the host down: the turn still ends, the failure is reported on stderr, and the host
// keeps answering.
//   node --test packages/host/test/eventlog.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hub } from '../src/hub.js';
import { writeIntent } from '../src/checkpoint-journal.js';
import { Store } from '../src/store.js';

process.env.CORTEX_HOST_MOCK = '1';
const { createHost } = await import('../src/server.js');

test('a turn whose log writes fail still ends, says so on stderr, and the host keeps serving', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cortex-eventlog-test-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  mkdirSync(home); mkdirSync(work);
  const host = createHost({ home });
  await new Promise((r) => host.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${host.server.address().port}`;
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  const realWrite = process.stderr.write;
  let stderr = '';
  t.after(() => {
    process.stderr.write = realWrite;
    process.off('unhandledRejection', onUnhandled);
    host.hub.shutdown();
    host.server.closeAllConnections();
    host.server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${host.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  };

  // The mock agent takes about a second over "slow"; the log breaks while it is talking.
  const s = await call('POST', '/v1/sessions', { agent: 'mock', cwd: work, mode: 'ask', prompt: 'slow one two three' });
  const realAppend = host.hub.store.append;
  host.hub.store.append = () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
  process.stderr.write = (chunk, ...rest) => { stderr += chunk; return true; };

  let view;
  for (let i = 0; i < 100; i++) {
    view = (await call('GET', `/v1/sessions/${s.id}`)).session ?? (await call('GET', `/v1/sessions/${s.id}`));
    if (view.state !== 'running') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 200)); // let any late rejection surface
  process.stderr.write = realWrite;
  assert.deepEqual(unhandled.map((e) => e.message), []);
  assert.equal(view.state, 'idle');
  assert.equal(view.last_turn, 'completed');
  assert.match(stderr, new RegExp(`could not write the log of session ${s.id}.*ENOSPC`));

  // Once the disk recovers, the same session takes another message and logs it.
  host.hub.store.append = realAppend;
  const next = await call('POST', `/v1/sessions/${s.id}/turns`, { text: 'again' });
  const w = await call('GET', `/v1/sessions/${s.id}/wait?after=${next.after}&timeout_s=15`);
  assert.equal(w.reason, 'turn_completed');
  assert.match(w.last_message, /You said: again/);
});

test('a live wait and later listeners survive an unreadable event log', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cortex-eventlog-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = createHost({ home: join(root, 'home') });
  const { hub } = host;
  const { store } = hub;
  await new Promise((resolve) => host.server.listen(0, '127.0.0.1', resolve));
  t.after(() => { host.server.closeAllConnections(); host.server.close(); });
  const s = await hub.createSession({ cwd: root, agent: 'mock' });
  const session = hub.must(s.id);
  hub.event(session, 'turn.started', { turn: 1, text: 'hello' });
  const wait = hub.wait(s.id, { after: session.seq, timeout_s: 1 });
  const log = join(store.sessionDir(s.id), 'events.jsonl');
  rmSync(log);
  mkdirSync(log);
  const realWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk) => { stderr += chunk; return true; };
  t.after(() => { process.stderr.write = realWrite; });
  let later, once = 0;
  hub.on('event', () => { throw new Error('listener I/O failed'); });
  hub.once('event', () => once++);
  hub.on('event', (ev) => { later = ev; });
  assert.doesNotThrow(() => hub.event(session, 'turn.completed', { turn: 1 }));
  const w = await wait;
  const eventURL = `http://127.0.0.1:${host.server.address().port}/v1/sessions/${s.id}/events`;
  const stream = await fetch(eventURL, {
    headers: { authorization: `Bearer ${host.token}`, accept: 'text/event-stream' },
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const { value } = await reader.read();
  assert.match(Buffer.from(value).toString(), /: ready/);
  await reader.cancel();
  assert.equal(w.reason, 'turn_completed');
  assert.equal(w.session.state, 'idle');
  assert.equal(w.events.at(-1)?.type, 'turn.completed');
  assert.equal((await hub.wait(s.id)).reason, 'turn_completed');
  assert.equal(later.type, 'turn.completed');
  hub.event(session, 'message.delta', { text: 'live' });
  assert.equal(once, 1);
  assert.equal(later.type, 'message.delta');
  assert.match(stderr, /could not read the log/);
  assert.match(stderr, /could not write the log/);
  assert.match(stderr, /session event listener failed/);
});

test('an append failure still saves the completed turn for restart', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cortex-eventlog-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const hub = new Hub({ store, adapters: new Map([['mock', { id: 'mock', label: 'Mock' }]]) });
  const s = await hub.createSession({ cwd: root, agent: 'mock' });
  const session = hub.must(s.id);
  hub.event(session, 'turn.started', { turn: 1, text: 'hello' });
  const append = store.append;
  store.append = () => { throw new Error('append failed'); };
  hub.event(session, 'turn.completed', { turn: 1 });
  store.append = append;
  const restarted = new Hub({ store, adapters: new Map() });
  assert.equal(restarted.view(restarted.must(s.id)).last_turn, 'completed');
  assert.ok(!store.readEvents(s.id).some((e) => e.data.code === 'host_restarted'));
});

test('a torn append cannot consume the next successfully written event', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cortex-eventlog-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const hub = new Hub({ store, adapters: new Map([['mock', { id: 'mock', label: 'Mock' }]]) });
  const s = await hub.createSession({ cwd: root, agent: 'mock' });
  const session = hub.must(s.id);
  const append = store.append.bind(store);
  let tear = true;
  store.append = (id, event) => {
    if (!tear) return append(id, event);
    tear = false;
    appendFileSync(join(store.sessionDir(id), 'events.jsonl'), JSON.stringify(event).slice(0, 24));
    throw new Error('partial append');
  };
  hub.event(session, 'turn.started', { turn: 1, text: 'hello' });
  hub.event(session, 'message.completed', { text: 'answer' });
  hub.event(session, 'turn.completed', { turn: 1 });
  assert.deepEqual(store.readEvents(s.id).map((event) => [event.seq, event.type]), [
    [1, 'session.created'], [3, 'message.completed'], [4, 'turn.completed'],
  ]);
});

test('restart replays the newer log before saving a summary or assigning recovery sequences', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cortex-eventlog-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const hub = new Hub({ store, adapters: new Map([['mock', { id: 'mock', label: 'Mock' }]]) });
  const closedTurn = await hub.createSession({ cwd: root, agent: 'mock' });
  const openTurn = await hub.createSession({ cwd: root, agent: 'mock' });
  for (const s of [closedTurn, openTurn]) hub.event(hub.must(s.id), 'turn.started', { turn: 1, text: 'new prompt' });
  const save = store.saveSession;
  store.saveSession = () => { throw new Error('summary failed'); };
  for (const s of [closedTurn, openTurn]) {
    const session = hub.must(s.id);
    hub.event(session, 'usage', { input_tokens: 7 });
    hub.event(session, 'message.completed', { text: 'new answer' });
  }
  hub.event(hub.must(closedTurn.id), 'turn.completed', { turn: 1 });
  store.saveSession = save;
  const restarted = new Hub({ store, adapters: new Map() });
  const seqs = store.readEvents(openTurn.id).map((e) => e.seq);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6]);
  const finished = restarted.must(closedTurn.id);
  assert.equal(finished.last_turn, 'completed');
  assert.equal(finished.last_message, 'new answer');
  assert.equal(finished.last_prompt, 'new prompt');
  assert.equal(finished.usage.input_tokens, 7);
  assert.equal(restarted.must(openTurn.id).last_error.code, 'host_restarted');
  assert.equal(new Hub({ store, adapters: new Map() }).must(closedTurn.id).usage.input_tokens, 7);
});

test('restart replays new events before registering an interrupted checkpoint restore', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cortex-eventlog-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const hub = new Hub({ store, adapters: new Map([['mock', { id: 'mock', label: 'Mock' }]]) });
  const session = await hub.createSession({ cwd: root, agent: 'mock' });
  const directory = join(root, 'checkpoints', session.id + '.git');
  mkdirSync(directory, { recursive: true });
  await writeIntent(directory, { saved_as: 5 });
  store.append(session.id, {
    session_id: session.id, seq: session.seq + 1, ts: new Date().toISOString(),
    type: 'message.completed', data: { text: 'new answer' },
  });
  const restarted = new Hub({ store, adapters: new Map() });
  assert.equal(restarted.must(session.id).last_message, 'new answer');
  const events = store.readEvents(session.id);
  assert.deepEqual(events.map(({ seq, type }) => [seq, type]), [
    [1, 'session.created'], [2, 'message.completed'], [3, 'checkpoint.restore_interrupted'],
  ]);
  assert.throws(() => restarted.prompt(session.id, 'again'), { code: 'checkpoint_recovery_required' });
});
