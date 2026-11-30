import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

test('the replay keeps its marker when a link contains a token fragment', () => {
  const startup = source('packages/host/web/app.js').split('async function api(')[0];
  for (const demo of [true, false]) {
    const values = new Map([['cortex.token', 'recording']]);
    runInNewContext(startup, {
      window: { CORTEX_DEMO: demo },
      document: { getElementById() {}, documentElement: { dataset: {} } },
      location: { hash: '#token=fragment-fixture', pathname: '/' },
      history: { replaceState() {} },
      localStorage: { getItem: (k) => values.get(k), setItem: (k, v) => values.set(k, v) },
      matchMedia: () => ({ matches: true }),
    });
    assert.equal(values.get('cortex.token'), demo ? 'recording' : 'fragment-fixture');
  }
});

test('denying a replay stops at the simulated refusal without contacting an agent', async () => {
  const window = { fetch: () => assert.fail('the replay contacted the network') };
  const context = {
    window, localStorage: { getItem() {}, setItem() {} },
    location: { href: 'https://example.invalid/demo/' },
    addEventListener() {}, TextEncoder, ReadableStream, Response, URL, Headers,
  };
  runInNewContext(source('site/demo/recording.js'), context);
  runInNewContext(source('site/demo/demo.js'), context);
  const create = await window.fetch('/v1/sessions', { method: 'POST', body: '{"prompt":"typed fixture"}' });
  assert.equal(create.status, 409);
  assert.equal((await create.json()).error.code, 'recording');
  const { permissions: [pending] } = await (await window.fetch('/v1/permissions')).json();
  const live = await window.fetch(`/v1/sessions/${pending.session_id}/events?after=0`, {
    headers: { accept: 'text/event-stream' },
  });
  const reader = live.body.getReader();
  try {
    assert.equal((await window.fetch(`/v1/permissions/${pending.id}`, { method: 'POST', body: '{"decision":"deny"}' })).status, 200);
    let text = '';
    while (!text.includes('event: turn.failed')) text += Buffer.from((await reader.read()).value).toString('utf8');
    assert.match(text, /The recorded session allowed this, so the recording stops here\. Nothing was sent to an agent\./);
    assert.equal((await (await window.fetch('/v1/permissions')).json()).permissions.length, 0);
    const { events } = await (await window.fetch(`/v1/sessions/${pending.session_id}/events`)).json();
    assert.equal(events.at(-1).data.code, 'recording_ends');
    assert.equal((await (await window.fetch(`/v1/sessions/${pending.session_id}/changes`)).json()).patch, '');
  } finally {
    await reader.cancel();
  }
});
