// A session log that cannot be written (a full disk, a folder removed underneath the host) must
// not take the host down: the turn still ends, the failure is reported on stderr, and the host
// keeps answering.
//   node --test packages/host/test/eventlog.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
