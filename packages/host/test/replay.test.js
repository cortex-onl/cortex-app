import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

test('the browser, replay and iPhone session subtitles show only the mode name for every agent', () => {
  const ios = source('apps/ios/Cortex/Models.swift');
  const swift = ios.match(/var modeWord: String \{([^}]+)\}/s);
  assert.ok(swift);
  const swiftTemplate = swift[1].trim();
  assert.equal(swiftTemplate, String.raw`"\(mode) mode"`);
  assert.match(source('apps/ios/Cortex/Views/Screens.swift'), /session\.modeWord/);

  for (const file of ['packages/host/web/app.js', 'site/demo/app.js']) {
    const app = source(file);
    const formatter = app.match(/^const modeWord = .+?;/ms);
    assert.ok(formatter, file);
    assert.match(app, /\bmodeWord\(s\)/, file);
    const modeWord = runInNewContext(formatter[0] + '\nmodeWord');
    for (const agent of ['claude', 'codex', 'codex-local', 'ollama', 'acp']) {
      for (const mode of ['ask', 'edits', 'full']) {
        const label = modeWord({ agent, mode });
        assert.equal(label, swiftTemplate.slice(1, -1).replace(String.raw`\(mode)`, mode), file);
        assert.doesNotMatch(label, /\bwaits? for you\b/i, file);
      }
    }
  }
});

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
    const duplicate = await window.fetch(`/v1/permissions/${pending.id}`, { method: 'POST', body: '{"decision":"deny"}' });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).error.code, 'not_pending');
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

function replay(schedule = (fn) => queueMicrotask(fn)) {
  const window = { fetch: () => assert.fail('the replay contacted the network') };
  const context = {
    window, localStorage: { getItem() {}, setItem() {} },
    location: { href: 'https://example.invalid/demo/' },
    addEventListener() {}, TextEncoder, ReadableStream, Response, URL, Headers,
    setTimeout: schedule,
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
  const timers = [];
  const window = replay((fn) => timers.push(fn));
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
  const recording = R.events[R.edit];
  const gate = recording.find((ev) => ev.type === 'permission.requested' && ev.data.id === pending.id);
  const started = recording.findLast((ev) => ev.seq < gate.seq && ev.type === 'tool.started' && ev.data.name === pending.tool);
  const completion = recording.find((ev) => ev.seq > gate.seq && ev.type === 'tool.completed' && ev.data.id === started.data.id);
  const nextGate = recording.find((ev) => ev.seq > gate.seq && ev.type === 'permission.requested');
  const playThrough = recording.filter((ev) => ev.seq > gate.seq && ev.seq <= (nextGate?.seq ?? recording.at(-1).seq));
  const stream = await window.fetch(`/v1/sessions/${R.edit}/events?after=${gate.seq}`, { headers: { accept: 'text/event-stream' } });
  const reader = stream.body.getReader();
  const nextFrame = async () => Buffer.from((await reader.read()).value).toString('utf8');
  try {
    assert.equal(await nextFrame(), ': ready\n\n');
    const before = (await get('/v1')).counts;
    assert.equal((await decide('allow')).status, 200);
    const after = (await get('/v1')).counts;
    assert.equal(after.running, before.running + 1);
    assert.equal(after.waiting, before.waiting - 1);
    assert.equal(after.pending_permissions, before.pending_permissions - 1);
    assert.equal((await get(`/v1/sessions/${R.edit}`)).seq, gate.seq);
    for (const decision of ['allow', 'deny']) {
      const duplicate = await decide(decision);
      assert.equal(duplicate.status, 409);
      assert.equal((await duplicate.json()).error.code, 'not_pending');
    }
    assert.deepEqual((await get('/v1/permissions')).permissions, []);
    const events = [];
    for (const expected of playThrough) {
      assert.equal(timers.length, 1, 'exactly one playback timer is queued');
      timers.shift()();
      const frame = await nextFrame();
      const event = JSON.parse(/^data: (.+)$/m.exec(frame)[1]);
      events.push(event);
      assert.equal(event.seq, expected.seq);
      if (expected === completion) {
        assert.equal((await get(`/v1/sessions/${R.edit}`)).seq, completion.seq);
        assert.equal((await get(editChanges)).patch, R.changes.patch);
      }
    }
    assert.equal(timers.length, 0);
    assert.equal(events.filter((ev) => ev.type === 'permission.resolved' && ev.data.id === pending.id && ev.data.decision === 'allow').length, 1);
    assert.equal(events.filter((ev) => ev.seq === completion.seq).length, 1);
    if (nextGate) assert.deepEqual((await get('/v1/permissions')).permissions.map((p) => p.id), [nextGate.data.id]);
  } finally {
    await reader.cancel();
  }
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

test('the replay offers no live-only way to start a session or race', () => {
  // Site r8 codex F2: the replay showed New and an enabled Start form whose requests it refuses with 409.
  const app = source('site/demo/app.js');
  assert.match(app, /!demo && h\('button', \{ class: 'btn primary', title: 'New session \(n\)'/);
  assert.match(app, /!demo && h\('button', \{ class: 'btn primary', onclick: \(\) => \{ location\.hash = '#\/new'; \} \}, 'Start a session'\)/);
  assert.match(app, /else if \(r\.name === 'new' && !demo\) renderNew\(\);/);
  assert.match(app, /if \(e\.key === 'n' && !demo\)/);
  assert.match(app, /demo \? 'Pick a recorded session' : 'Pick a session, or start one'/);
  assert.equal(app.match(/location\.hash = '#\/new'/g).length, 3);
});

test('the replay offers no Close, message composer, Send or Stop for a recorded session', () => {
  // Site r9 codex F3: the replay rendered Close, the composer, Send and Stop, whose requests it refuses with 409.
  const app = source('site/demo/app.js');
  assert.match(app, /!demo && h\('button', \{ class: 'btn quiet', onclick: \(\) => closeSession\(id, s\) \}, 'Close'\)/);
  assert.match(app, /\.\.\.\(demo \? \[\] : \[h\('div', \{ class: 'composer' \}, text, send, stopBtn\)\]\)/);
  assert.equal(app.match(/closeSession\(id, s\)/g).length, 1);
  assert.equal(app.match(/class: 'composer'/g).length, 1);
});
