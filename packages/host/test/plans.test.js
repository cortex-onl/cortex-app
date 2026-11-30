import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { serveMcp } from '../src/mcp.js';
import { createHost } from '../src/server.js';

process.env.CORTEX_HOST_MOCK = '1';
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const step = (id, prompt = id, after = [], mode = 'ask') => ({ id, title: id, agent: 'mock', mode, prompt, after });

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'cortex-plans-'));
  const home = join(root, 'host');
  const project = join(root, 'project');
  mkdirSync(home);
  mkdirSync(project);
  const agents = Object.fromEntries(['claude', 'codex', 'codex-local', ...ACP_AGENTS.map((a) => a.id), ...ACP_REGISTRY_AGENTS.map((a) => a.id)]
    .map((id) => [id, { command: join(root, 'absent-agent') }]));
  const providers = ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, providers }));
  process.env.CORTEX_HOST_HOME = home;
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
  }
  t.after(async () => {
    if (host?.server.listening) await stop();
    rmSync(root, { recursive: true, force: true });
  });
  await start();

  async function call(method, path, body, token = host.token) {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
    const data = path === '/llms.txt' ? await res.text() : await res.json();
    return { status: res.status, data };
  }
  async function ok(...args) {
    const { status, data } = await call(...args);
    assert.equal(status, 200, JSON.stringify(data));
    return data;
  }
  const input = (steps) => ({ title: 'Build it', steps: steps.map((s) => ({ cwd: project, ...s })) });
  const create = (steps) => ok('POST', '/v1/plans', input(steps));
  const get = (id) => ok('GET', `/v1/plans/${id}`);
  const run = (id) => ok('POST', `/v1/plans/${id}/run`);
  const graph = (id) => ok('GET', '/v1/graph' + (id ? `?plan=${id}` : ''));
  async function until(id, ready) {
    const expires = Date.now() + 15000;
    let plan;
    do {
      plan = await get(id);
      if (ready(plan)) return plan;
      await delay(15);
    } while (Date.now() < expires);
    assert.fail(`The plan did not reach the expected state: ${JSON.stringify(plan)}`);
  }
  return {
    call, ok, create, get, run, graph, until, input, home, project,
    events: () => host.hub,
    env: () => ({ ...process.env, CORTEX_HOST_URL: base, CORTEX_HOST_TOKEN: host.token }),
    restart: async () => { await stop(); await start(); },
  };
}

const byId = (plan) => Object.fromEntries(plan.steps.map((s) => [s.id, s]));
const states = (plan) => Object.fromEntries(plan.steps.map((s) => [s.id, s.state]));

async function refuse(host, request, status, code, field) {
  const r = await host.call(...request);
  assert.equal(r.status, status, JSON.stringify(r.data));
  assert.equal(r.data.error.code, code);
  if (field) assert.equal(r.data.error.field, field);
  assert.ok(r.data.error.fix);
  return r.data.error;
}

test('plan steps wait for a completed turn and the graph shows the sessions that ran', async (t) => {
  const host = await setup(t);
  const plan = await host.create([step('A', 'edit'), step('B', 'B', ['A']), step('C', 'C', ['A'])]);
  const events = [];
  host.events().on('event', (event) => events.push(event));
  assert.deepEqual(await host.graph(plan.id), { nodes: [], edges: [] });
  await Promise.all([host.run(plan.id), host.run(plan.id)]);
  const attention = await host.until(plan.id, (p) => byId(p).A.state === 'needs_attention');
  assert.deepEqual(states(attention), { A: 'needs_attention', B: 'waiting', C: 'waiting' });
  assert.equal(byId(attention).B.session_id, null);
  const graphBefore = await host.graph(plan.id);
  assert.equal(graphBefore.nodes[0].state, 'waiting');
  assert.equal(graphBefore.nodes.length, 1);
  assert.deepEqual(graphBefore.edges, []);

  const { permissions: [permission] } = await host.ok('GET', '/v1/permissions');
  assert.equal(permission.session_id, byId(attention).A.session_id);
  await host.ok('POST', `/v1/permissions/${permission.id}`, { decision: 'allow' });
  const done = await host.until(plan.id, (p) => p.status === 'done');
  assert.deepEqual(states(done), { A: 'done', B: 'done', C: 'done' });
  const { A, B, C } = byId(done);
  const ended = events.findIndex((e) => e.session_id === A.session_id && e.type === 'turn.completed');
  assert.ok(ended >= 0);
  for (const { session_id: id } of [B, C]) {
    assert.ok(events.findIndex((e) => e.session_id === id && e.type === 'session.created') > ended);
  }
  const graph = await host.graph(plan.id);
  assert.deepEqual(graph.edges, [{ from: A.session_id, to: B.session_id }, { from: A.session_id, to: C.session_id }]);
  assert.deepEqual(graph.nodes.map((s) => s.parent), [{ plan: plan.id, step: 'A' }, { plan: plan.id, step: 'B' }, { plan: plan.id, step: 'C' }]);
  assert.equal((await host.ok('GET', '/v1/sessions')).sessions.length, 3);
});

test('plan validation names a dependency cycle and refuses an unknown step', async (t) => {
  const host = await setup(t);
  const cycle = [step('A', 'A', ['B']), step('B', 'B', ['C']), step('C', 'C', ['A'])];
  const error = await refuse(host, ['POST', '/v1/plans', host.input(cycle)], 422, 'plan_has_cycle', 'steps');
  assert.match(error.message, /A -> C -> B -> A|B -> A -> C -> B|C -> B -> A -> C/);
  await refuse(host, ['POST', '/v1/plans', host.input([step('A', 'A', ['missing'])])], 422, 'unknown_step', 'steps');
  await refuse(host, ['POST', '/v1/plans', host.input([step('A'), step('A')])], 422, 'duplicate_step', 'steps');
  await refuse(host, ['POST', '/v1/plans', host.input([step('A', 'A', ['A'])])], 422, 'plan_has_cycle', 'steps');
  await refuse(host, ['POST', '/v1/plans', host.input([{ ...step('A'), after: 'A' }])], 400, 'bad_field', 'steps');
  await refuse(host, ['GET', '/v1/plans/not-a-plan'], 404, 'unknown_plan', 'id');
  assert.deepEqual(await host.ok('GET', '/v1/plans'), { plans: [] });
});

test('a failed or closed plan step blocks only its dependents', async (t) => {
  const host = await setup(t);
  const plan = await host.create([
    step('join', 'join', ['dependent', 'success']), step('dependent', 'dependent', ['failure']),
    step('failure', 'fail'), step('closed', 'edit'), step('other-dependent', 'other', ['closed']),
    step('unrelated'), step('success', 'success', ['unrelated']),
  ]);
  await host.run(plan.id);
  const attention = await host.until(plan.id, (p) => byId(p).closed.state === 'needs_attention');
  await host.ok('DELETE', `/v1/sessions/${byId(attention).closed.session_id}`);
  const done = await host.until(plan.id, (p) => p.status === 'done');
  assert.deepEqual(states(done), {
    failure: 'failed', closed: 'failed', unrelated: 'done', dependent: 'blocked', 'other-dependent': 'blocked', success: 'done', join: 'blocked',
  });
  assert.equal(byId(done).failure.error.code, 'mock_failure');
  assert.deepEqual((await host.graph(plan.id)).edges, [{ from: byId(done).unrelated.session_id, to: byId(done).success.session_id }]);
});

test('children inherit or tighten mode, stop at depth three and use ordinary approvals', async (t) => {
  const host = await setup(t);
  const root = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: host.project, mode: 'edits', parent: { session: 'invented' } });
  assert.equal(root.parent, undefined);
  const children = (id) => `/v1/sessions/${id}/children`;
  await refuse(host, ['POST', children(root.id), { mode: 'full' }], 403, 'mode_wider_than_parent', 'mode');
  const first = await host.ok('POST', children(root.id), { mode: 'ask', prompt: 'edit' });
  assert.deepEqual(first.parent, { session: root.id });
  assert.equal(first.mode, 'ask');
  const waiting = await host.ok('GET', `/v1/sessions/${first.id}/wait?timeout_s=15`);
  assert.equal(waiting.reason, 'permission_requested');
  const { permissions } = await host.ok('GET', '/v1/permissions');
  assert.equal(permissions[0].session_id, first.id);
  await host.ok('POST', `/v1/permissions/${permissions[0].id}`, { decision: 'allow_session' });
  await host.ok('GET', `/v1/sessions/${first.id}/wait?after=${waiting.next_after}&timeout_s=15`);
  const second = await host.ok('POST', children(first.id), { prompt: 'edit' });
  assert.equal(second.mode, 'ask');
  assert.equal(second.cwd, root.cwd);
  assert.equal(second.agent, root.agent);
  const secondWait = await host.ok('GET', `/v1/sessions/${second.id}/wait?timeout_s=15`);
  assert.equal(secondWait.reason, 'permission_requested', 'a child has its own approval grants');
  await host.ok('POST', `/v1/permissions/${secondWait.pending_permissions[0].id}`, { decision: 'deny' });
  await host.ok('GET', `/v1/sessions/${second.id}/wait?after=${secondWait.next_after}&timeout_s=15`);
  const third = await host.ok('POST', children(second.id), {});
  await refuse(host, ['POST', children(third.id), {}], 422, 'spawn_too_deep', 'id');
  assert.deepEqual((await host.graph()).edges, [
    { from: root.id, to: first.id }, { from: first.id, to: second.id }, { from: second.id, to: third.id },
  ]);
});

test('plan files and parent links survive restart and a cut-short turn blocks its branch', async (t) => {
  const host = await setup(t);
  const plan = await host.create([step('A'), step('B', 'edit', ['A']), step('C', 'C', ['B'])]);
  await host.run(plan.id);
  const before = await host.until(plan.id, (p) => byId(p).B.state === 'needs_attention');
  const { A, B } = byId(before);
  const child = await host.ok('POST', `/v1/sessions/${B.session_id}/children`, {});
  const file = join(host.home, 'plans', `${plan.id}.json`);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(stored.id, plan.id);
  assert.deepEqual(stored.steps.map((s) => s.after), [[], ['A'], ['B']]);
  const persistedParent = (id) => JSON.parse(readFileSync(join(host.home, 'sessions', id, 'session.json'), 'utf8')).parent;
  assert.deepEqual(persistedParent(B.session_id), { plan: plan.id, step: 'B' });
  assert.deepEqual(persistedParent(child.id), { session: B.session_id });
  await host.restart();
  const restored = await host.until(plan.id, (p) => p.status === 'done');
  assert.deepEqual(states(restored), { A: 'done', B: 'failed', C: 'blocked' });
  assert.equal(byId(restored).B.error.code, 'host_restarted');
  assert.equal(restored.title, stored.title);
  assert.deepEqual((await host.graph(plan.id)).edges, [{ from: A.session_id, to: B.session_id }, { from: B.session_id, to: child.id }]);
  assert.equal((await host.ok('GET', '/v1/plans')).plans[0].id, plan.id);
  assert.equal((await host.ok('GET', `/v1/sessions/${child.id}`)).parent.session, B.session_id);
});

test('cancelling a plan interrupts active steps and keeps completed steps', async (t) => {
  const host = await setup(t);
  const plan = await host.create([step('done'), step('active', 'edit', ['done']), step('later', 'later', ['active'])]);
  await host.run(plan.id);
  const attention = await host.until(plan.id, (p) => byId(p).active.state === 'needs_attention');
  const active = byId(attention).active;
  const cancelled = await host.ok('POST', `/v1/plans/${plan.id}/cancel`);
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(states(cancelled), { done: 'done', active: 'failed', later: 'blocked' });
  assert.deepEqual(await host.run(plan.id), cancelled);
  const waited = await host.ok('GET', `/v1/sessions/${active.session_id}/wait?after=1000&timeout_s=2`);
  assert.equal(waited.session.state, 'idle');
  assert.deepEqual(await host.ok('GET', '/v1/permissions'), { permissions: [] });
  assert.equal((await host.graph(plan.id)).nodes.length, 2);
});

const operations = [
  ['plans.create', 'POST', '/v1/plans', 'control'],
  ['plans.run', 'POST', '/v1/plans/{id}/run', 'control'],
  ['plans.get', 'GET', '/v1/plans/{id}', 'read'],
  ['plans.list', 'GET', '/v1/plans', 'read'],
  ['plans.cancel', 'POST', '/v1/plans/{id}/cancel', 'control'],
  ['sessions.spawn', 'POST', '/v1/sessions/{id}/children', 'control'],
  ['sessions.graph', 'GET', '/v1/graph', 'read'],
];

test('plan and child operations enforce their device scopes', async (t) => {
  const host = await setup(t);
  async function token(scopes) {
    const { code } = await host.ok('POST', '/v1/devices/pairings', { scopes });
    return (await host.ok('POST', '/v1/pair', { code }, null)).token;
  }
  const read = await token(['read']);
  const control = await token(['control']);
  for (const [name, method, path, scope] of operations) {
    const url = path.replace('{id}', 'unused-id');
    const response = await host.call(method, url, undefined, scope === 'read' ? control : read);
    assert.equal(response.status, 403, name);
    assert.equal(response.data.error.code, 'scope_missing', name);
    assert.match(response.data.error.message, new RegExp(scope));
  }
  const plan = await host.create([step('A')]);
  assert.equal((await host.ok('GET', `/v1/plans/${plan.id}`, undefined, read)).id, plan.id);
});

test('plan schemas and child spawning are available in the generated surfaces', async (t) => {
  const host = await setup(t);
  const spec = await host.ok('GET', '/openapi.json');
  const guide = await host.ok('GET', '/llms.txt');
  const input = new PassThrough();
  const output = new PassThrough();
  serveMcp(input, output);
  const next = once(output, 'data');
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  const { result: { tools } } = JSON.parse((await next)[0]);
  for (const [name, method, path, scope] of operations) {
    assert.equal(spec.paths[path]?.[method.toLowerCase()]?.operationId, name);
    assert.equal(spec.paths[path][method.toLowerCase()]['x-cortex-scope'], scope);
    assert.ok(guide.includes(name), name);
    assert.ok(tools.some((tool) => tool.name === `cortex_${name.replace('.', '_')}`), name);
  }
  const openapiStep = spec.paths['/v1/plans'].post.requestBody.content['application/json'].schema.properties.steps.items;
  const mcpStep = tools.find((tool) => tool.name === 'cortex_plans_create').inputSchema.properties.steps.items;
  assert.deepEqual(openapiStep, mcpStep);
  assert.equal(mcpStep.properties.after.items.type, 'string');
  const { stdout } = await exec(process.execPath, [cli, 'call', 'plans.create', '--title', 'CLI plan', '--steps',
    JSON.stringify(host.input([step('A')]).steps)], { env: host.env() });
  assert.equal(JSON.parse(stdout).title, 'CLI plan');
  const root = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: host.project });
  const { stdout: spawned } = await exec(process.execPath, [cli, 'call', 'sessions.spawn', '--id', root.id], { env: host.env() });
  assert.deepEqual(JSON.parse(spawned).parent, { session: root.id });
});

test('the browser edits plan dependencies and links graph nodes to sessions', async (t) => {
  const host = await setup(t);
  class Element {
    nodeType = 1;
    children = [];
    attributes = new Map();
    handlers = new Map();
    classList = { toggle() {} };
    checked = false;
    text = '';

    constructor(tag, text = '') { this.tag = tag; this.text = text; }
    get textContent() { return this.text + this.children.map((child) => child.textContent).join(''); }
    set textContent(text) { this.text = text; this.children = []; }
    get value() { return this.inputValue ?? this.attributes.get('value') ?? this.children[0]?.value ?? ''; }
    set value(value) { this.inputValue = value; }
    setAttribute(key, value) { this.attributes.set(key, value); if (key === 'checked') this.checked = true; }
    addEventListener(type, handler) { this.handlers.set(type, handler); }
    append(...children) { this.children.push(...children.map((child) => typeof child === 'string' ? new Element('#text', child) : child)); }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    focus() {}
  }

  const app = new Element('app');
  const content = new Element('main');
  const make = (tag) => new Element(tag);
  const location = { hash: '#/plans/new' };
  const document = {
    getElementById: () => app, documentElement: { dataset: {} }, createElement: make,
    createElementNS: (_ns, tag) => make(tag), createTextNode: (text) => new Element('#text', text),
  };
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8').replace(/\bopen\(\);\s*$/, '');
  const render = runInNewContext(source + '\nmain = content; state.agents = agents; renderMain;', {
    document, location, content, agents: [{ id: 'mock', label: 'Mock agent', available: true }],
    window: {}, matchMedia: () => ({ matches: true }), addEventListener() {},
    fetch: (path, request) => fetch(host.env().CORTEX_HOST_URL + path, { ...request, headers: { ...request.headers, authorization: `Bearer ${host.env().CORTEX_HOST_TOKEN}` } }),
    setTimeout, clearTimeout,
  });
  t.after(() => { location.hash = '#/'; render(); });
  const find = (root, predicate) => predicate(root) ? root : root.children.map((child) => find(child, predicate)).find(Boolean);
  const field = (root, label) => find(root, (e) => e.tag === 'label' && e.children[0]?.textContent === label)?.children[1];
  render();
  assert.ok(field(content, 'Plan title'), 'the plan editor is reachable from its route');
  field(content, 'Plan title').value = 'Browser example';
  find(content, (e) => e.tag === 'button' && e.textContent === 'Add step').handlers.get('click')();
  const { children: [a, b] } = find(content, (e) => e.tag === 'ol');
  for (const [row, title] of [[a, 'A'], [b, 'B']]) {
    const titleField = field(row, 'Step title');
    titleField.value = title;
    titleField.handlers.get('input')();
    field(row, 'Prompt').value = title;
    field(row, 'Folder (optional)').value = host.project;
  }
  const prerequisite = find(b, (e) => e.tag === 'label' && e.textContent === 'A').children[0];
  prerequisite.checked = true;
  prerequisite.handlers.get('change')({ target: prerequisite });
  await find(content, (e) => e.tag === 'form').handlers.get('submit')({ preventDefault() {} });

  assert.match(location.hash, /^#\/plan\/plan_/);
  const id = location.hash.split('/').at(-1);
  assert.deepEqual((await host.get(id)).steps.map((s) => s.after), [[], ['step-1']]);
  render();
  async function rendered(predicate) {
    for (let i = 0; i < 200; i++) {
      const element = find(content, predicate);
      if (element) return element;
      await delay(10);
    }
    assert.fail('The browser did not render the expected plan element.');
  }
  const run = await rendered((e) => e.tag === 'button' && e.textContent === 'Run');
  await run.handlers.get('click')();
  const plan = await host.until(id, (p) => p.status === 'done');
  const session = byId(plan)['step-2'].session_id;
  const svg = await rendered((e) => e.tag === 'svg' && Boolean(find(e, (n) => n.attributes.get('class') === 'plan-node done'
    && n.attributes.get('href') === `#/s/${session}`)));
  assert.ok(find(svg, (e) => e.attributes.get('class') === 'plan-edge'));
});

test('cancelling during session allocation never starts that step turn', async (t) => {
  const host = await setup(t);
  const hub = host.events();
  const createSession = hub.createSession.bind(hub);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  hub.createSession = async (input, parent) => {
    entered.resolve();
    await release.promise;
    return createSession(input, parent);
  };
  const plan = await host.create([step('A'), step('B', 'B', ['A'])]);
  await host.run(plan.id);
  await entered.promise;
  const cancelled = host.ok('POST', `/v1/plans/${plan.id}/cancel`);
  try { await host.until(plan.id, (current) => current.status === 'cancelled'); }
  finally { release.resolve(); }
  const result = await cancelled;
  assert.deepEqual(states(result), { A: 'failed', B: 'blocked' });
  const session = await host.ok('GET', `/v1/sessions/${byId(result).A.session_id}`);
  assert.equal(session.state, 'closed');
  assert.equal(session.turns, 0);
  assert.equal(byId(result).B.session_id, null);
});
