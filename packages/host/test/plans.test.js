import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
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
import { localAdapter } from '../src/agents/local.js';
import { bindWorkspace } from '../src/checkpoint-workspace.js';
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
  mkdirSync(home, { mode: 0o700 });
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
    await host.stopped;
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
    root,
    events: () => host.hub,
    env: () => ({ ...process.env, CORTEX_HOST_URL: base, CORTEX_HOST_TOKEN: host.token }),
    restart: async (update = () => {}) => { await stop(); update(); await start(); },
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
  const openapiSteps = spec.paths['/v1/plans'].post.requestBody.content['application/json'].schema.properties.steps;
  const mcpSteps = tools.find((tool) => tool.name === 'cortex_plans_create').inputSchema.properties.steps;
  assert.equal(openapiSteps.maxItems, 64);
  assert.equal(mcpSteps.maxItems, 64);
  const mcpStep = mcpSteps.items;
  assert.deepEqual(openapiSteps.items, mcpStep);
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
  const { after } = await host.ok('POST', `/v1/sessions/${session}/turns`, { text: 'fail' });
  await host.ok('GET', `/v1/sessions/${session}/wait?after=${after}&timeout_s=2`);
  const failedNode = await rendered((e) => e.attributes.get('class') === 'plan-node failed'
    && e.attributes.get('href') === `#/s/${session}`);
  assert.equal(failedNode.attributes.get('aria-label'), 'B, Failed');
  assert.equal(byId(await host.get(id))['step-2'].state, 'done');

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

test('saved plans keep canonical workspace identities across restart and refuse replacement directories', async (t) => {
  const host = await setup(t);
  const alias = join(host.root, 'alias');
  const substitute = join(host.root, 'substitute');
  mkdirSync(substitute);
  symlinkSync(host.project, alias);
  const plan = await host.create([step('first'), { ...step('queued', 'safe fixture', ['first'], 'full'), cwd: alias }]);
  rmSync(alias);
  symlinkSync(substitute, alias);
  const defaults = await host.create([{ ...step('default'), cwd: undefined }]);
  await host.restart();
  await host.run(plan.id);
  const done = await host.until(plan.id, (p) => p.status === 'done');
  const queued = await host.ok('GET', `/v1/sessions/${byId(done).queued.session_id}`);
  assert.equal(queued.cwd, realpathSync(host.project));
  assert.equal(byId(await host.get(defaults.id)).default.cwd, realpathSync(process.cwd()));

  const replaced = await host.create([step('first', 'edit'), step('queued', 'safe fixture', ['first'], 'full')]);
  await host.run(replaced.id);
  await host.until(replaced.id, (p) => byId(p).first.state === 'needs_attention');
  renameSync(host.project, host.project + '-original');
  mkdirSync(host.project);
  const { permissions: [permission] } = await host.ok('GET', '/v1/permissions');
  await host.ok('POST', `/v1/permissions/${permission.id}`, { decision: 'allow' });
  const failed = await host.until(replaced.id, (p) => p.status === 'done');
  assert.equal(byId(failed).queued.state, 'failed');
  assert.equal(byId(failed).queued.error.code, 'workspace_changed');
  assert.equal(byId(failed).queued.session_id, null);
});

test('a child cannot inherit a replaced parent workspace', async (t) => {
  const host = await setup(t);
  const root = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: host.project, mode: 'full' });
  renameSync(host.project, host.project + '-original');
  mkdirSync(host.project);
  await refuse(host, ['POST', `/v1/sessions/${root.id}/children`, { prompt: 'safe fixture' }], 409, 'workspace_changed', 'cwd');
  assert.equal((await host.graph()).nodes.length, 1);
  const child = await host.ok('POST', `/v1/sessions/${root.id}/children`, { cwd: host.project, mode: 'ask' });
  assert.equal(child.cwd, root.cwd);
});

test('a plan checks its bound session workspace again after the start checkpoint', async (t) => {
  const host = await setup(t);
  const checkpoints = host.events().checkpoints;
  const capture = checkpoints.capture.bind(checkpoints);
  checkpoints.capture = async (session, turn, at) => {
    await capture(session, turn, at);
    if (at === 'start') {
      renameSync(host.project, host.project + '-original');
      mkdirSync(host.project);
    }
  };
  const plan = await host.create([step('A', 'safe fixture', [], 'full')]);
  await host.run(plan.id);
  const result = byId(await host.until(plan.id, (p) => p.status === 'done')).A;
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'workspace_changed');
  const { events } = await host.ok('GET', `/v1/sessions/${result.session_id}/events`);
  assert.ok(!events.some((e) => e.type === 'agent.ready'));
});

test('a plan refuses Codex when its folder changes during transport startup', async (t) => {
  for (const stage of ['help', 'initialize']) {
    await t.test(stage, async (t) => {
      const host = await setup(t);
      const ready = join(host.root, 'ready');
      const released = join(host.root, 'released');
      const opened = join(host.root, 'opened');
      const executable = join(host.root, 'codex-fixture');
      const protocol = fileURLToPath(new URL('./fixtures/codex-app-server.js', import.meta.url));
      writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const [cmd, flag] = process.argv.slice(2);
async function pause() {
  fs.writeFileSync(${JSON.stringify(ready)}, '');
  for (const deadline = Date.now() + 7000; !fs.existsSync(${JSON.stringify(released)}) && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
async function run() {
  if (cmd === 'app-server' && flag === 'generate-json-schema') {
    require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(protocol)}, ...process.argv.slice(2)], { stdio: 'inherit' });
    return;
  }
  if (flag === '--help') {
    if (${stage === 'help'}) {
      await pause();
      console.error("error: unrecognized subcommand 'app-server'");
      process.exitCode = 2;
    } else {
      console.log('Usage: fixture app-server');
    }
    return;
  }
  function mark() { fs.writeFileSync(${JSON.stringify(opened)}, process.cwd()); }
  if (cmd === 'exec') {
    mark();
    console.log(JSON.stringify({ type: 'turn.completed' }));
    return;
  }
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') {
      await pause();
      console.log(JSON.stringify({ id, result: {} }));
    } else if (method === 'thread/start' || method === 'thread/resume') {
      mark();
      console.log(JSON.stringify({ id, result: { thread: { id: 'fixture' }, cwd: params.cwd,
        sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } }));
    } else if (method === 'turn/start') {
      console.log(JSON.stringify({ id, result: { turn: { id: 'turn' } } }));
      console.log(JSON.stringify({ method: 'turn/completed', params: { threadId: 'fixture', turn: { id: 'turn', status: 'completed' } } }));
    }
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
`, { mode: 0o700 });
      const hub = host.events();
      hub.config.agents = { ...hub.config.agents, codex: { command: executable } };
      const plan = await host.create([{ ...step('A', 'fixture', [], 'full'), agent: 'codex' }]);
      await host.run(plan.id);
      try {
        for (const deadline = Date.now() + 5000; !existsSync(ready) && Date.now() < deadline;) await delay(20);
        assert.ok(existsSync(ready), 'Codex reached ' + stage);
        renameSync(host.project, host.project + '-original');
        mkdirSync(host.project);
      } finally {
        writeFileSync(released, '');
      }
      const attempt = byId(await host.until(plan.id, (p) => p.status === 'done')).A;
      assert.equal(attempt.state, 'failed');
      assert.equal(attempt.error.code, 'workspace_changed');
      assert.equal(existsSync(opened), false);
    });
  }
});

test('a plan refuses a local tool after the model or edit approval waits', async (t) => {
  for (const mode of ['full', 'ask']) {
    await t.test(mode, { timeout: 20000 }, async (t) => {
      const host = await setup(t);
      const hub = host.events();
      const adapter = localAdapter({ id: 'fixture-local', label: 'Fixture model' });
      adapter.needs_model = false; // The completion fixture does not discover a model server.
      const create = adapter.create;
      const called = Promise.withResolvers();
      const release = Promise.withResolvers();
      t.after(release.resolve);
      adapter.create = (...args) => {
        const run = create(...args);
        let first = true;
        run.complete = async () => {
          if (!first) return { content: 'done', calls: [] };
          first = false;
          called.resolve();
          await release.promise;
          return {
            content: '', calls: [{ id: 'edit-fixture', function: {
              name: 'write_file', arguments: JSON.stringify({ path: 'marker.txt', content: 'fixture' }),
            } }],
          };
        };
        return run;
      };
      hub.adapters.set(adapter.id, adapter);
      const plan = await host.create([{ ...step('A', 'fixture', [], mode), agent: adapter.id }]);
      await host.run(plan.id);
      await Promise.race([called.promise, delay(5000, undefined, { ref: false }).then(() => {
        assert.fail('The local fixture did not reach completion');
      })]);
      if (mode === 'ask') {
        release.resolve();
        await host.until(plan.id, (p) => byId(p).A.state === 'needs_attention');
      }
      renameSync(host.project, host.project + '-original');
      mkdirSync(host.project);
      release.resolve();
      if (mode === 'ask') {
        const { permissions: [permission] } = await host.ok('GET', '/v1/permissions');
        await host.ok('POST', '/v1/permissions/' + permission.id, { decision: 'allow' });
      }
      const attempt = byId(await host.until(plan.id, (p) => p.status === 'done')).A;
      assert.equal(attempt.state, 'failed');
      assert.equal(attempt.error.code, 'workspace_changed');
      assert.equal(existsSync(join(host.project, 'marker.txt')), false);
    });
  }
});

test('built-in file tools refuse a workspace replaced between path resolution and I/O', async (t) => {
  for (const [name, args, preview] of [
    ['read_file', { path: 'notes.txt' }],
    ['list_dir', { path: '.' }],
    ['search', { path: '.', pattern: 'fixture' }],
    ['write_file', { path: 'new/notes.txt', content: 'updated fixture' }],
    ['write_file', { path: 'notes.txt', content: 'updated fixture' }, true],
  ]) {
    await t.test(preview ? 'write preview' : name, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-local-workspace-')));
      try {
        const cwd = join(root, 'project');
        const next = join(root, 'replacement');
        mkdirSync(cwd);
        mkdirSync(next);
        writeFileSync(join(cwd, 'notes.txt'), 'original fixture');
        writeFileSync(join(next, 'notes.txt'), 'replacement fixture');
        const parent = ['list_dir', 'search'].includes(name) ? undefined : { plan: 'fixture-plan' };
        let previewObserved = false;
        const run = localAdapter({}).create({ cwd, parent, checkpoint_workspace: bindWorkspace({ cwd }) }, {
          store: { readJson: () => null },
          emit() {},
          permission(request) {
            if (preview) {
              void request.input;
              previewObserved = true;
            }
            return { decision: 'allow' };
          },
        });
        const inside = run.inside.bind(run);
        let swapped = false;
        run.inside = (path) => {
          const resolved = inside(path);
          if (!swapped) {
            renameSync(cwd, join(root, 'original'));
            renameSync(next, cwd);
            swapped = true;
          }
          return resolved;
        };
        await assert.rejects(run.tool({ id: 'file-fixture', function: { name, arguments: JSON.stringify(args) } }),
          { code: 'workspace_changed' });
        assert.ok(swapped);
        assert.equal(previewObserved, false, 'the replacement folder should not supply the preview');
        assert.equal(readFileSync(join(cwd, 'notes.txt'), 'utf8'), 'replacement fixture');
        assert.equal(existsSync(join(cwd, 'new')), false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('failed Run persistence leaves the plan retryable', async (t) => {
  const host = await setup(t);
  const plan = await host.create([step('A')]);
  const file = join(host.home, 'plans', plan.id + '.json');
  renameSync(file, file + '.saved');
  mkdirSync(file);
  await refuse(host, ['POST', `/v1/plans/${plan.id}/run`], 500, 'host_error');
  assert.equal((await host.get(plan.id)).status, 'ready');
  assert.equal((await host.graph(plan.id)).nodes.length, 0);
  rmSync(file, { recursive: true });
  renameSync(file + '.saved', file);
  await host.run(plan.id);
  assert.equal(byId(await host.until(plan.id, (p) => p.status === 'done')).A.state, 'done');
});

test('failed Cancel persistence still interrupts every active step and a retry records cancellation', async (t) => {
  const host = await setup(t);
  const plan = await host.create([step('A', 'edit'), step('B', 'edit'), step('C', 'C', ['A'])]);
  await host.run(plan.id);
  const before = await host.until(plan.id, (p) => ['A', 'B'].every((id) => byId(p)[id].state === 'needs_attention'));
  const file = join(host.home, 'plans', plan.id + '.json');
  renameSync(file, file + '.saved');
  mkdirSync(file);
  await refuse(host, ['POST', `/v1/plans/${plan.id}/cancel`], 500, 'host_error');
  assert.deepEqual(await host.ok('GET', '/v1/permissions'), { permissions: [] });
  assert.equal((await host.get(plan.id)).status, 'running');
  assert.equal(byId(await host.get(plan.id)).C.session_id, null);
  rmSync(file, { recursive: true });
  renameSync(file + '.saved', file);
  const cancelled = await host.ok('POST', `/v1/plans/${plan.id}/cancel`);
  assert.deepEqual(states(cancelled), { A: 'failed', B: 'failed', C: 'blocked' });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'cancelled');
  for (const key of ['A', 'B']) {
    const { session } = await host.ok('GET', `/v1/sessions/${byId(before)[key].session_id}/wait?after=1000&timeout_s=2`);
    assert.equal(session.state, 'idle');
  }
});

test('Cancel attempts every interrupt even if one fails and retries the unsent interrupt', async (t) => {
  const host = await setup(t);
  const plan = await host.create([step('A', 'edit'), step('B', 'edit')]);
  await host.run(plan.id);
  const before = await host.until(plan.id, (p) => p.steps.every((s) => s.state === 'needs_attention'));
  const hub = host.events();
  const interrupt = hub.interrupt.bind(hub);
  const calls = [];
  hub.interrupt = (id) => {
    calls.push(id);
    if (calls.length === 1) throw new Error('Interrupted dispatch fixture');
    return interrupt(id);
  };
  await refuse(host, ['POST', `/v1/plans/${plan.id}/cancel`], 500, 'host_error');
  const ids = before.steps.map((s) => s.session_id);
  assert.deepEqual(calls, ids);
  assert.equal((await host.get(plan.id)).status, 'running');
  await host.ok('POST', `/v1/plans/${plan.id}/cancel`);
  assert.deepEqual(calls, [...ids, ids[0]]);
});

test('only normal stop reasons release dependents, including during restart recovery', async (t) => {
  const host = await setup(t);
  const adapters = host.events().adapters;
  adapters.set('mock', { ...adapters.get('mock'), create: () => ({
    async prompt(text) { return { stop_reason: text }; },
    close() {},
  }) });
  const reasons = ['max_steps', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled', 'unknown_reason', 'stop_sequence', 'end_turn'];
  const blocked = reasons.slice(0, 6);
  const plan = await host.create(reasons.flatMap((r) => [step(r), step(r + '-child', 'end_turn', [r])]));
  await host.run(plan.id);
  const ended = await host.until(plan.id, (p) => p.status === 'done');
  for (const reason of reasons) {
    const root = byId(ended)[reason];
    const { events } = await host.ok('GET', `/v1/sessions/${root.session_id}/events`);
    assert.equal(events.find((e) => e.type === 'turn.completed').data.stop_reason, reason);
  }

  // Restore the persisted view from just before the plan observed the root's terminal event.
  const recover = await host.create([step('root', 'max_tokens'), step('child', 'end_turn', ['root'])]);
  await host.run(recover.id);
  const result = await host.until(recover.id, (p) => p.status === 'done');
  const file = join(host.home, 'plans', recover.id + '.json');
  const { root, child } = byId(result);
  Object.assign(root, { state: 'running', error: undefined });
  if (child.session_id) rmSync(join(host.home, 'sessions', child.session_id), { recursive: true });
  Object.assign(child, { state: 'waiting', session_id: null });
  writeFileSync(file, JSON.stringify({ ...result, status: 'running' }));
  await host.restart();
  const restored = await host.until(recover.id, (p) => p.status === 'done');
  assert.deepEqual(states(restored), { root: 'failed', child: 'blocked' });
  for (const reason of reasons) {
    assert.equal(byId(ended)[reason].state, blocked.includes(reason) ? 'failed' : 'done', reason);
    assert.equal(byId(ended)[reason + '-child'].state, blocked.includes(reason) ? 'blocked' : 'done', reason);
  }
});

test('a control-only token gets action receipts and cannot read saved plan data', async (t) => {
  const host = await setup(t);
  const plan = await host.create([step('A', 'private fixture prompt with edit')]);
  const { code } = await host.ok('POST', '/v1/devices/pairings', { scopes: ['control'] });
  const { token } = await host.ok('POST', '/v1/pair', { code }, null);
  const path = `/v1/plans/${plan.id}`;
  await refuse(host, ['GET', path, undefined, token], 403, 'scope_missing');
  for (const action of ['run', 'run', 'cancel', 'cancel', 'run']) {
    const actionStatus = action === 'cancel' || (await host.get(plan.id)).status === 'cancelled' ? 'cancelled' : 'running';
    assert.deepEqual(await host.ok('POST', path + '/' + action, undefined, token), { id: plan.id, status: actionStatus });
  }
  assert.equal(byId(await host.get(plan.id)).A.prompt, 'private fixture prompt with edit');
});

test('a second host process cannot recover the same home, and a dead writer is reclaimable', async (t) => {
  const host = await setup(t);
  const env = { ...process.env, CORTEX_HOST_HOME: join(host.root, 'exclusive') };
  mkdirSync(env.CORTEX_HOST_HOME);
  writeFileSync(join(env.CORTEX_HOST_HOME, 'config.json'), readFileSync(join(host.home, 'config.json')));
  const port = () => new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
  const start = async () => {
    const p = await port();
    assert.ok(p > 7700);
    const child = spawn(process.execPath, [cli, 'serve', '--port', String(p)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exit = once(child, 'exit');
    t.after(async () => { child.kill('SIGKILL'); await exit; });
    let error = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { error += chunk; });
    // Drain stdout without recording the browser address, which includes the fixture owner token.
    const ready = new Promise((resolve) => {
      child.stdout.setEncoding('utf8').on('data', (chunk) => { if (chunk.includes('cortex-host ')) resolve(true); });
    });
    return { child, exit, listening: await Promise.race([ready, exit.then(() => false)]), error: () => error, p };
  };
  const first = await start();
  assert.equal(first.listening, true, first.error());
  const root = `http://127.0.0.1:${first.p}`;
  const headers = { authorization: 'Bearer ' + readFileSync(join(env.CORTEX_HOST_HOME, 'token'), 'utf8').trim(),
    'content-type': 'application/json' };
  const created = await fetch(root + '/v1/plans', { method: 'POST', headers, body: JSON.stringify(host.input([step('A', 'edit'), step('B', 'B', ['A'])])) });
  assert.equal(created.status, 200);
  const { id } = await created.json();
  const second = await start();
  assert.equal(second.listening, false, 'a second process started against the same plan store');
  assert.match(second.error(), /host_home_in_use/);
  const run = await fetch(root + `/v1/plans/${id}/run`, { method: 'POST', headers });
  assert.equal(run.status, 200);
  await run.json();
  for (let i = 0; i < 200; i++) {
    const sessions = await fetch(root + '/v1/sessions', { headers }).then((r) => r.json());
    if (sessions.sessions.some((s) => s.state === 'waiting')) break;
    assert.notEqual(i, 199, 'first writer did not reach approval');
    await delay(10);
  }
  first.child.kill('SIGKILL');
  await first.exit;
  const replacement = await start();
  assert.equal(replacement.listening, true, replacement.error());
  const recovered = await fetch(`http://127.0.0.1:${replacement.p}/v1/plans/${id}`, { headers }).then((r) => r.json());
  assert.deepEqual(states(recovered), { A: 'failed', B: 'blocked' });
});

test('shutdown before the start checkpoint completes never dispatches the plan prompt', async (t) => {
  const host = await setup(t);
  const hub = host.events();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  hub.checkpoints.capture = async (_session, _turn, at) => {
    if (at === 'start') {
      entered.resolve();
      await release.promise;
    }
  };
  let started = false;
  hub.adapters.set('mock', { ...hub.adapters.get('mock'), create: () => ({
    async prompt() { started = true; return { stop_reason: 'end_turn' }; },
    close() {},
  }) });
  const plan = await host.create([step('A')]);
  await host.run(plan.id);
  await entered.promise;
  const stopping = hub.shutdown();
  release.resolve();
  await stopping;
  await new Promise(setImmediate);
  assert.equal(started, false);
});

test('new plans refuse more than 64 steps', async (t) => {
  const host = await setup(t);
  const oversized = host.input(Array.from({ length: 65 }, (_, index) => step('step-' + index)));
  await refuse(host, ['POST', '/v1/plans', oversized], 422, 'plan_too_large', 'steps');
});

test('active plan turns are bounded across plans', async (t) => {
  const host = await setup(t);
  const steps = Array.from({ length: 6 }, (_, index) => step('step-' + index, 'edit'));
  const plans = await Promise.all([host.create(steps), host.create(steps)]);
  await Promise.all(plans.map((plan) => host.run(plan.id)));
  const count = async (expected, message) => {
    for (let i = 0; i < 200; ++i) {
      const { permissions } = await host.ok('GET', '/v1/permissions');
      if (permissions.length >= expected) return permissions;
      await delay(10);
    }
    assert.fail(message);
  };
  const [permission] = await count(4, 'The first four turns did not reach approval.');
  const { sessions } = await host.ok('GET', '/v1/sessions');
  assert.equal(sessions.length, 4);
  const run = host.events().runs.get(permission.session_id);
  const close = run.close.bind(run);
  const exit = Promise.withResolvers();
  const entered = Promise.withResolvers();
  t.after(exit.resolve);
  run.close = () => { close(); entered.resolve(); return exit.promise; };
  const closing = host.ok('DELETE', `/v1/sessions/${permission.session_id}`);
  try {
    await entered.promise;
    assert.equal((await host.ok('GET', '/v1/sessions')).sessions.length, 4, 'a closing adapter still occupies its slot');
  } finally { exit.resolve(); }
  await closing;
  for (let i = 0; i < 200; ++i) {
    const { sessions: running } = await host.ok('GET', '/v1/sessions');
    if (running.length === 5) break;
    assert.notEqual(i, 199, 'A waiting step did not use the released slot.');
    await delay(10);
  }
  assert.equal((await count(4, 'The next turn did not reach approval.')).length, 4);
  for (const plan of plans) await host.ok('POST', `/v1/plans/${plan.id}/cancel`);
  const remaining = await host.ok('GET', '/v1/permissions');
  assert.deepEqual(remaining.permissions, []);
});

test('plan saves leave a pre-existing temporary symlink and its target untouched', async (t) => {
  const host = await setup(t);
  const plan = await host.create([step('A')]);
  const file = join(host.home, 'plans', plan.id + '.json');
  const target = join(host.root, 'outside-plan-store');
  writeFileSync(target, 'keep this fixture\n', { mode: 0o644 });
  symlinkSync(target, file + '.tmp');
  await host.run(plan.id);
  await host.until(plan.id, (p) => p.status === 'done');
  assert.equal(readFileSync(target, 'utf8'), 'keep this fixture\n');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(host.home, 'plans')).mode & 0o777, 0o700);
});

test('a plan records its worktree allocation before Git and does not reallocate it on restart', async (t) => {
  const host = await setup(t);
  const git = (args) => exec('git', args, {
    cwd: host.project, env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  await git(['init', '-q']);
  await git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'seed']);
  const plan = await host.create([{ ...step('A', 'edit'), worktree: true }]);
  const hub = host.events();
  const save = hub.store.saveSession.bind(hub.store);
  let allocation;
  hub.store.saveSession = (session) => {
    const intent = session.worktree_intent;
    if (!allocation && intent?.action === 'create') {
      allocation = structuredClone(session);
      assert.equal(existsSync(intent.tree.path), false);
    }
    save(session);
  };
  await host.run(plan.id);
  const waiting = await host.until(plan.id, (p) => byId(p).A.state === 'needs_attention');
  assert.deepEqual(allocation.parent, { plan: plan.id, step: 'A' });
  assert.equal(allocation.id, byId(waiting).A.session_id);
  const file = join(host.home, 'plans', plan.id + '.json');
  writeFileSync(file, JSON.stringify({ ...waiting, steps: waiting.steps.map((s) => ({ ...s, session_id: null, state: 'running' })) }));
  // Rewind only the session metadata to the durable state just before Git started.
  await host.restart(() => save(allocation));
  const done = await host.until(plan.id, (p) => p.status === 'done');
  assert.equal(byId(done).A.state, 'failed');
  assert.equal(byId(done).A.session_id, allocation.id);
  assert.equal((await host.graph(plan.id)).nodes.length, 1);
  assert.ok((await git(['show-ref', '--verify', 'refs/heads/' + allocation.worktree_intent.tree.branch])).stdout);
});

test('the plan row is Level against T3 Code workflows and outside Ahead', () => {
  const scorecard = readFileSync(new URL('../../../docs/SUPERIORITY.md', import.meta.url), 'utf8');
  const section = (name) => scorecard.split(`## ${name}\n`)[1].split('\n## ')[0];
  const ahead = section('Ahead today');
  assert.doesNotMatch(ahead, /^\| 31 \|/m);
  assert.ok(scorecard.includes(`ahead on ${ahead.match(/^\| \d+ \|/gm).length} rows`));
  assert.match(section('Level'),
    /^\| 31 \| A plan you can watch run \|.*Read \d{4}-\d{2}-\d{2}: https:\/\/github\.com\/pingdotgg\/t3code\/blob\/main\/docs\/user\/workflows\.md/m);
});
