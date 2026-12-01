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

function replay() {
  const window = { fetch: () => assert.fail('the replay contacted the network') };
  const context = {
    window, localStorage: { getItem() {}, setItem() {} },
    location: { href: 'https://example.invalid/demo/' },
    addEventListener() {}, TextEncoder, ReadableStream, Response, URL, Headers,
    setTimeout: (fn) => queueMicrotask(fn),
  };
  runInNewContext(source('site/demo/recording.js'), context);
  runInNewContext(source('site/demo/demo.js'), context);
  return window;
}

test('replay refuses fetches outside its recorded API without using the network', async () => {
  const window = replay();
  const { edit } = window.CORTEX_RECORDING;
  for (const target of ['/missing', '//elsewhere.invalid/v1', 'https://elsewhere.invalid/v1/events',
    '/v1/agents/unknown', '/v1/races/unknown', `/v1/sessions/${edit}/events/extra`]) {
    const response = await window.fetch(target);
    assert.ok(!response.ok, `unexpected success for ${target}`);
  }
  assert.equal((await window.fetch('/v1')).status, 200);
  assert.equal((await window.fetch(`/v1/races/${window.CORTEX_RECORDING.race.id}`)).status, 200);
});

test('replay offers Allow and Deny and scopes the recorded patch to the edit session', async () => {
  const window = replay();
  const R = window.CORTEX_RECORDING;
  const app = source('site/demo/app.js');
  const buttons = runInNewContext(
    app.slice(app.indexOf('function permCard('), app.indexOf('// ---- the session timeline')) +
      "permCard({ kind: 'edit', title: 'fixture' }, false).flat(Infinity).filter((el) => el?.tag === 'button').map((el) => el.text);",
    { window, h: (tag, _attrs, ...kids) => tag === 'button' ? { tag, text: kids[0] } : kids, permBody() {} },
  );
  assert.deepEqual([...buttons], ['Allow', 'Deny']);
  const get = async (path) => (await window.fetch(path)).json();
  const { permissions: [pending] } = await get('/v1/permissions');
  const decide = (decision) => window.fetch(`/v1/permissions/${pending.id}`, { method: 'POST', body: JSON.stringify({ decision }) });
  assert.equal((await decide('allow_session')).status, 409);
  const editChanges = `/v1/sessions/${R.edit}/changes`;
  const raceChanges = `/v1/sessions/${R.sessions.find((s) => s.id !== R.edit).id}/changes`;
  const before = await get(editChanges);
  assert.equal(before.patch, '');
  assert.match(before.summary, /reconstructed/i);
  assert.equal((await decide('allow')).status, 200);
  const expected = R.events[R.edit].find((ev) => ev.type === 'tool.completed').seq;
  for (let step = 0; step < 50 && (await get(`/v1/sessions/${R.edit}`)).seq < expected; step++) await Promise.resolve();
  assert.equal((await get(editChanges)).patch, R.changes.patch);
  assert.equal((await get(raceChanges)).patch, '');
  assert.match((await get(raceChanges)).summary, /no changes snapshot was recorded/i);
});

test('browser checkpoint review opens the selected window and restore requires confirmation', async () => {
  class Element {
    nodeType = 1;
    children = [];
    handlers = new Map();
    classes = new Set();
    set className(names) { this.classes = new Set(names.split(' ')); }
    classList = {
      add: (name) => this.classes.add(name),
      remove: (name) => this.classes.delete(name),
      toggle: (name, value) => value ? this.classes.add(name) : this.classes.delete(name),
    };
    constructor(tag, text = '') { this.tag = tag; this.text = text; }
    setAttribute(name, value) { if (name === 'disabled') this.disabled = true; }
    addEventListener(name, handler) { this.handlers.set(name, handler); }
    append(child) { this.children.push(child); child.parentElement = this; }
    replaceChildren(...children) { this.children = []; children.forEach((child) => this.append(child)); }
    get textContent() { return this.text + this.children.map((child) => child.textContent).join(''); }
    set textContent(value) { this.text = value; this.children = []; }
    find(match) {
      if (match(this)) return this;
      for (const child of this.children) {
        const found = child.find(match);
        if (found) return found;
      }
    }
    click() {
      assert.ok(!this.disabled);
      return this.handlers.get('click')({ currentTarget: this });
    }
  }

  const main = new Element('main');
  let onEvent, confirmed = false;
  const requests = [], questions = [];
  const app = source('packages/host/web/app.js').split('function renderNew()')[0];
  runInNewContext(app + `
    follow = (_path, onEvent) => { bindEvents(onEvent); return () => {}; };
    main = fixtureMain;
    renderSession('ses_fixture');
  `, {
    fixtureMain: main, bindEvents: (handler) => { onEvent = handler; },
    window: {}, location: { hash: '' },
    document: {
      getElementById: () => main,
      documentElement: { dataset: {} },
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => new Element('#text', text),
    },
    matchMedia: () => ({ matches: true }),
    confirm: (message) => { questions.push(message); return confirmed; },
    fetch: async (path, { method, body }) => {
      requests.push({ path, method, body: body && JSON.parse(body) });
      return {
        ok: true,
        json: async () => ({ files: [], patch: '', summary: 'The comparison can include edits from outside this turn.' }),
      };
    },
  });
  for (const [index, at] of ['start', 'end'].entries()) {
    onEvent({ type: 'checkpoint.created', seq: index + 1, data: { turn: 7, at } });
  }
  onEvent({ type: 'turn.completed', seq: 3, data: { turn: 7 } });
  const button = (label) => main.find((node) => node.tag === 'button' && node.textContent === label);
  const review = button('Changes between checkpoints') || button('Changes in this turn');
  assert.ok(review);
  await review.click();
  assert.deepEqual(requests, [{ path: '/v1/sessions/ses_fixture/changes?turn=7', method: 'GET', body: undefined }]);
  assert.match(main.textContent, /can include edits from outside this turn/);
  const restore = button('Restore to before this turn');
  await restore.click();
  assert.equal(requests.length, 1);
  assert.match(questions[0], /turn 7.*overwrite.*delete/);
  confirmed = true;
  await restore.click();
  assert.deepEqual(requests[1], {
    path: '/v1/sessions/ses_fixture/restore', method: 'POST', body: { turn: 7, at: 'start' },
  });
  assert.equal(review.textContent, 'Changes between checkpoints');
});
