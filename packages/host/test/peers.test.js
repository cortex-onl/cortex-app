import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { NEW_FILE_LIMIT } from '../src/changes.js';
import { callOp } from '../src/client.js';
import { serveMcp } from '../src/mcp.js';
import { OPS } from '../src/ops.js';
import { DEFAULT_DEADLINE, GIT_COMMAND_TIMEOUT, LAUNCH_STOP_TIMEOUT, Peers } from '../src/peers.js';
import { createHost } from '../src/server.js';

process.env.CORTEX_HOST_MOCK = '1';

const cleanup = new WeakMap();
const commitReceipt = { sha: 'a'.repeat(40), branch: 'main' };
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'cortex-peers-'));
  const servers = [];
  cleanup.set(t, servers);
  t.after(async () => {
    await Promise.all(servers.map(({ server, stopped }) => stop(server, stopped)));
    rmSync(root, { recursive: true, force: true });
  });
  const project = join(root, 'project');
  mkdirSync(project);
  return { root, project };
}

async function stop(server, stopped) {
  if (server.listening) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await stopped;
}

async function listen(t, server, stopped) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  assert.ok(port > 7700);
  cleanup.get(t).push({ server, stopped });
  return `http://127.0.0.1:${port}`;
}

async function start(t, home, extraConfig = {}) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const ids = ['claude', 'codex', 'codex-local', ...[...ACP_AGENTS, ...ACP_REGISTRY_AGENTS].map(({ id }) => id)];
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    agents: Object.fromEntries(ids.map((id) => [id, { command: join(home, 'no-program') }])),
    providers: ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' })),
    ...extraConfig,
  }));
  const oldHome = process.env.CORTEX_HOST_HOME;
  process.env.CORTEX_HOST_HOME = home;
  let host;
  try { host = createHost({ home: process.env.CORTEX_HOST_HOME }); }
  finally {
    if (oldHome === undefined) delete process.env.CORTEX_HOST_HOME;
    else process.env.CORTEX_HOST_HOME = oldHome;
  }
  const base = await listen(t, host.server, host.stopped);

  function request(method, path, body, { token = host.token, headers } = {}) {
    return fetch(base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
  }

  async function ok(...args) {
    const reply = await request(...args);
    const body = await reply.text();
    assert.equal(reply.status, 200, body);
    return JSON.parse(body);
  }

  async function pair(scopes) {
    const { code } = await ok('POST', '/v1/devices/pairings', { scopes });
    return ok('POST', '/v1/pair', { code }, { token: null });
  }
  return { ...host, base, request, ok, pair };
}

async function linked(t, scopes = ['read', 'control']) {
  const { root, project } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const b = await start(t, join(root, 'b'));
  const device = await b.pair(scopes);
  const add = () => a.ok('PUT', '/v1/peers/b', { url: b.base, token: device.token });
  await add();
  return { a, b, add, device, project };
}

async function refusal(reply, status, code) {
  assert.equal(reply.status, status);
  assert.equal((await reply.json()).error.code, code);
}

test('a delegated session runs on the peer and keeps its pointer across a restart', async (t) => {
  const { a, b, project } = await linked(t);
  const spec = { agent: 'mock', cwd: project, peer: 'b' };
  const made = await a.ok('POST', '/v1/sessions', spec);
  assert.equal(made.peer, 'b');
  assert.notEqual(made.id, made.remote_id);
  assert.equal((await a.ok('GET', '/v1/sessions')).sessions[0].peer, 'b');
  const prompted = await a.ok('POST', `/v1/sessions/${made.id}/turns`, { text: 'Hello from A' });
  assert.equal(prompted.session_id, made.id);
  const result = await a.ok('GET', `/v1/sessions/${made.id}/wait?timeout_s=15`);
  assert.equal(result.reason, 'turn_completed');
  assert.equal(result.last_message, 'You said: Hello from A');
  assert.equal(result.session.id, made.id);
  assert.ok(result.events.every((event) => event.session_id === made.id));
  const { events } = await a.ok('GET', `/v1/sessions/${made.id}/events`);
  assert.ok(events.some((ev) => ev.type === 'turn.completed'));
  assert.equal((await b.ok('GET', '/v1/sessions')).sessions[0].id, made.remote_id);
  assert.match(readFileSync(join(b.home, 'sessions', made.remote_id, 'events.jsonl'), 'utf8'), /You said: Hello from A/);

  assert.deepEqual((await a.ok('GET', '/v1/graph')).nodes.map(({ id }) => id), [made.id]);
  await refusal(await a.request('POST', `/v1/sessions/${made.id}/memory`), 409, 'memory_transcript_unavailable');

  await stop(a.server, a.stopped);
  const restarted = await start(t, a.home);
  assert.deepEqual((await restarted.ok('GET', '/v1/sessions')).sessions, [result.session]);
  assert.equal((await restarted.ok('GET', `/v1/sessions/${made.id}`)).remote_id, made.remote_id);
});

test('delegated creation retries one remote session after a local pointer write fails', async (t) => {
  const { a, b, project } = await linked(t);
  const save = a.hub.store.saveSession.bind(a.hub.store);
  let writes = 0;
  a.hub.store.saveSession = (session) => {
    writes++;
    if (writes === 2) throw new Error('injected pointer write failure');
    return save(session);
  };
  const body = { agent: 'mock', cwd: project, peer: 'b', request_id: 'retry-one' };
  assert.equal((await a.request('POST', '/v1/sessions', body)).status, 500);
  a.hub.store.saveSession = save;
  const made = await a.ok('POST', '/v1/sessions', body);
  assert.equal(made.peer, 'b');
  assert.equal((await b.ok('GET', '/v1/sessions')).sessions.length, 1);
});

test('delegated spawn records and returns an addressable local child pointer', async (t) => {
  const { a, b, project } = await linked(t);
  const parent = await a.ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, peer: 'b' });
  const child = await a.ok('POST', `/v1/sessions/${parent.id}/children`, { prompt: 'child task' });
  assert.notEqual(child.id, child.remote_id);
  assert.equal(child.peer, 'b');
  assert.equal(child.parent.session, parent.id);
  assert.equal((await a.ok('GET', `/v1/sessions/${child.id}`)).id, child.id);
  assert.equal((await b.ok('GET', `/v1/sessions/${child.remote_id}`)).parent.session, parent.remote_id);
  const again = await a.ok('POST', `/v1/sessions/${parent.id}/children`, { prompt: 'child task' });
  assert.notEqual(again.id, child.id);
  assert.notEqual(again.remote_id, child.remote_id);
  const claims = readFileSync(new URL('../../../docs/CLAIMS.md', import.meta.url), 'utf8');
  assert.match(claims, /^\| C189 \| Delegated creation is idempotent when the caller reuses its request_id\. Each successful delegated spawn gets a new local child pointer\./m);
});

test('revoking the peer device returns the peer 401 and body verbatim', async (t) => {
  const { a, b, device } = await linked(t);
  await a.ok('POST', '/v1/peers/b/call', { op: 'host.info', input: {} });
  await b.ok('DELETE', `/v1/devices/${device.id}`);
  const direct = await b.request('GET', '/v1', undefined, { token: device.token });
  const proxied = await a.request('POST', '/v1/peers/b/call', { op: 'host.info', input: {} });
  assert.equal(proxied.status, 401);
  assert.equal(direct.status, proxied.status);
  assert.equal(await proxied.text(), await direct.text());
  const { peers: [peer] } = await a.ok('GET', '/v1/peers');
  assert.equal(peer.last_reach.status, 401);
  assert.equal(peer.last_reach.reachable, true);
});

test('device, peer, terminal and chained operations are refused', async (t) => {
  const { a, b, project } = await linked(t);
  for (const op of ['devices.pair', 'peers.add', 'terminals.open', 'events.feed']) {
    await refusal(await a.request('POST', '/v1/peers/b/call', { op, input: {} }), 403, 'op_not_forwardable');
  }
  const device = await a.pair(['read', 'control']);
  await b.ok('PUT', '/v1/peers/a', { url: a.base, token: device.token });
  const spec = { agent: 'mock', cwd: project, peer: 'a' };
  const back = await b.ok('POST', '/v1/sessions', spec);
  for (const [op, input] of [['sessions.create', spec], ['sessions.get', { id: back.id }]]) {
    await refusal(await a.request('POST', '/v1/peers/b/call', { op, input }), 403, 'op_not_forwardable');
  }
  const remote = await a.ok('POST', '/v1/peers/b/call', { op: 'sessions.list', input: {} });
  assert.deepEqual(remote.sessions, []);
  assert.deepEqual(await a.ok('POST', '/v1/peers/b/call', { op: 'sessions.graph', input: {} }), { nodes: [], edges: [] });
  await refusal(await a.request('POST', '/v1/peers/b/call', { op: 'memory.propose', input: { id: back.id } }), 403, 'op_not_forwardable');
  await refusal(await a.request('POST', '/v1/peers/b/call', { op: 'missing.operation', input: {} }), 404, 'unknown_operation');
  const { peers: [peer] } = await a.ok('GET', '/v1/peers');
  assert.equal(peer.last_reach.reachable, true);
  assert.equal(peer.last_reach.status, null);
});

test('peer tokens are private, omitted from the list and removable', async (t) => {
  const { a, b, device, project, add } = await linked(t);
  const file = join(a.home, 'peers.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].token, device.token);
  const list = await a.ok('GET', '/v1/peers');
  assert.deepEqual(list, { peers: [{ name: 'b', url: b.base, last_reach: null }] });
  assert.doesNotMatch(JSON.stringify(list), new RegExp(device.token));
  const { id, remote_id: remote } = await a.ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, peer: 'b' });
  await add(); // Rotating credentials for the same registration preserves the pointer.
  assert.equal((await a.ok('GET', `/v1/sessions/${id}`)).remote_id, remote);
  assert.equal((await a.ok('DELETE', '/v1/peers/b')).removed, true);
  assert.deepEqual(await a.ok('GET', '/v1/peers'), { peers: [] });
  await add();
  await refusal(await a.request('GET', `/v1/sessions/${id}`), 404, 'unknown_peer');
});

test('peer credentials reject links and replaced host directories and clean private temp files', () => {
  const root = mkdtempSync(join(tmpdir(), 'cortex-peer-files-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home, { mode: 0o700 });
    const target = join(root, 'target.json');
    writeFileSync(target, '[]');
    chmodSync(target, 0o644);
    symlinkSync(target, join(home, 'peers.json'));
    assert.throws(() => new Peers(home, OPS));
    assert.equal(statSync(target).mode & 0o777, 0o644);
    rmSync(join(home, 'peers.json'));

    const linked = join(home, 'peers.json');
    linkSync(target, linked);
    assert.throws(() => new Peers(home, OPS));
    rmSync(linked);

    const abandoned = join(home, 'peers.json.abandoned.tmp');
    writeFileSync(abandoned, 'secret', { mode: 0o600 });
    const peers = new Peers(home, OPS);
    assert.equal(existsSync(abandoned), false);

    renameSync(home, join(root, 'old-home'));
    mkdirSync(home, { mode: 0o700 });
    assert.throws(() => peers.add({ name: 'b', url: 'http://127.0.0.1:7718', token: 'x'.repeat(43) }));
    assert.deepEqual(readdirSync(home), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a stalled peer refuses within the discovery timeout', async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const stalled = await listen(t, createServer(() => {}));
  await a.ok('PUT', '/v1/peers/stalled', { url: stalled, token: 'x'.repeat(43) });
  const startTime = performance.now();
  await refusal(await a.request('POST', '/v1/peers/stalled/call', { op: 'host.info', input: {} }), 502, 'peer_unreachable');
  assert.ok(performance.now() - startTime < 4500);
  const { peers: [peer] } = await a.ok('GET', '/v1/peers');
  assert.equal(peer.last_reach.reachable, false);
});

test('forwarded Git status and checkpoint purge can finish after four seconds', { timeout: 12_000 }, async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const status = { git: true, branch: 'main', commits: [] };
  const purge = { purged: true };
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ paths: {
      '/v1/sessions/{id}/git': { get: { operationId: 'git.status', 'x-cortex-scope': 'read' } },
      '/v1/sessions/{id}/checkpoints': { delete: { operationId: 'sessions.purge_checkpoints', 'x-cortex-scope': 'admin' } },
    } }));
    const reply = req.method === 'DELETE' ? purge : status;
    const timer = setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    }, 4000);
    res.once('close', () => clearTimeout(timer));
  }));
  await a.ok('PUT', '/v1/peers/b', { url: peer, token: 'x'.repeat(43) });
  const cases = [['git.status', status], ['sessions.purge_checkpoints', purge]];
  const replies = cases.map(([op]) => a.request('POST', '/v1/peers/b/call', { op, input: { id: 'ses_fixture' } }));
  for (const [i, [op, expected]] of cases.entries()) {
    await t.test(op, async () => {
      const res = await replies[i];
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.deepEqual(body, expected);
    });
  }
});

test('forwarding deadlines cover the bounded work of each long peer operation', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cortex-deadlines-'));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const peers = new Peers(root, OPS);
  // Stage sums are the longest serial Git runs. Timeouts and slack come from the host constants.
  const cases = [
    ['races.create', 4 + 2 * (8 + 6) + 7 + 1 + 3],
    ['races.compare', 6 + 2 * 7 + 1 + 1 + 2 * 6],
    ['races.merge', 16 + 6 + 2 * 7 + 1 + 1 + 2 * 6 + 1 + 8 + 6 + 1 + 2 + 1 + 1 + 1 + 1 + 7],
    ['races.apply', 11 + 5 + 1 + 4 + 3 + 1],
    ['permissions.decide', 5 + 4 + 4 + 3 + 1 + 2 + 1 + 1 + 4 + 1],
    ['plans.cancel', 8 + 6 + 2, LAUNCH_STOP_TIMEOUT],
    ['sessions.changes', 1 + 1 + 1 + 2 + 1 + 1 + 1 + 1 + 1 + NEW_FILE_LIMIT],
  ];
  for (const [op, stages, extra = 0] of cases) {
    const minimum = stages * GIT_COMMAND_TIMEOUT + DEFAULT_DEADLINE + extra;
    const actual = peers.operationDeadline(op, {});
    assert.ok(actual >= minimum, `${op} deadline ${actual} is below ${minimum}`);
  }
  assert.equal(peers.operationDeadline('races.list', {}), DEFAULT_DEADLINE);
});

test('a forwarded plan cancel can finish after four seconds', { timeout: 15_000 }, async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const cancelled = { id: 'plan_fixture', status: 'cancelled' };
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ paths: {
      '/v1/plans/{id}/cancel': { post: { operationId: 'plans.cancel', 'x-cortex-scope': 'control' } },
    } }));
    const timer = setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(cancelled));
    }, 4000);
    res.once('close', () => clearTimeout(timer));
  }));
  await a.ok('PUT', '/v1/peers/b', { url: peer, token: 'x'.repeat(43) });
  const started = performance.now();
  const res = await a.request('POST', '/v1/peers/b/call', { op: 'plans.cancel', input: { id: 'plan_fixture' } });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.deepEqual(body, cancelled);
  assert.ok(performance.now() - started >= 4000);
});

test('forwarded deadlines distinguish an unfinished read from an uncertain write', { timeout: 12_000 }, async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  t.mock.method(Peers.prototype, 'operationDeadline', () => 600);
  const routes = {
    '/v1/sessions/git': { get: { operationId: 'git.status', 'x-cortex-scope': 'read' } },
    '/v1/sessions/checkpoints': { delete: { operationId: 'sessions.purge_checkpoints', 'x-cortex-scope': 'admin' } },
    '/v1/permissions/approval': { post: { operationId: 'permissions.decide', 'x-cortex-scope': 'approve' } },
  };
  const seen = new Set();
  const attemptedReply = new Set();
  const allRepliesAttempted = Promise.withResolvers();
  const server = createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ paths: routes }));
    seen.add(req.url);
    setTimeout(() => {
      res.end('{}');
      attemptedReply.add(req.url);
      if (attemptedReply.size === Object.keys(routes).length) allRepliesAttempted.resolve();
    }, 1200);
  });
  const peer = await listen(t, server);
  const cases = [
    ['git.status', 504, 'peer_timeout'],
    ['sessions.purge_checkpoints', 409, 'peer_outcome_unknown'],
    ['permissions.decide', 409, 'peer_outcome_unknown'],
  ];
  const replies = cases.map(async ([op], i) => {
    const name = 'peer' + i;
    await a.ok('PUT', '/v1/peers/' + name, { url: peer, token: 'x'.repeat(43) });
    return a.request('POST', '/v1/peers/' + name + '/call', { op, input: {} });
  });
  for (const [i, [op, status, code]] of cases.entries()) {
    await t.test(op, async () => {
      const res = await replies[i];
      const { error } = await res.json();
      assert.equal(res.status, status, JSON.stringify(error));
      assert.equal(error.code, code);
      assert.match(error.message, /deadline/);
      const { peers } = await a.ok('GET', '/v1/peers');
      const reach = peers.find(({ name }) => name === 'peer' + i).last_reach;
      assert.equal(reach.reachable, true);
      assert.equal(reach.status, null);
    });
  }
  await allRepliesAttempted.promise;
  assert.deepEqual(seen, new Set(Object.keys(routes)));
});

test('a peer that stops accepting requests after discovery is unreachable', { timeout: 5000 }, async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const server = createServer((req, res) => {
    if (req.url !== '/openapi.json') return res.writeHead(500).end();
    server.close();
    res.writeHead(200, { connection: 'close' }).end(JSON.stringify({ paths: {
      '/v1/sessions/{id}/git/commits': { post: { operationId: 'git.commit', 'x-cortex-scope': 'git' } },
    } }));
  });
  const peer = await listen(t, server);
  await a.ok('PUT', '/v1/peers/b', { url: peer, token: 'x'.repeat(43) });
  const reply = await a.request('POST', '/v1/peers/b/call', { op: 'git.commit', input: { id: 'ses_fixture' } });
  await refusal(reply, 502, 'peer_unreachable');
  assert.deepEqual(JSON.parse(readFileSync(join(a.home, 'peer-actions.json'), 'utf8')), []);
  const { peers: [saved] } = await a.ok('GET', '/v1/peers');
  assert.equal(saved.last_reach.reachable, false);
  assert.equal(saved.last_reach.status, null);
});

test('forwarded compressed operation replies keep the decoded body and response status', async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const body = { branch: 'main' };
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ paths: {
      '/v1/sessions/{id}/git': { get: { operationId: 'git.status', 'x-cortex-scope': 'read' } },
    } }));
    res.writeHead(202, { 'content-type': 'application/json', 'content-encoding': 'deflate, gzip' })
      .end(gzipSync(deflateRawSync(JSON.stringify(body))));
  }));
  await a.ok('PUT', '/v1/peers/b', { url: peer, token: 'x'.repeat(43) });
  const reply = await a.request('POST', '/v1/peers/b/call', { op: 'git.status', input: { id: 'ses_fixture' } });
  assert.equal(reply.status, 202);
  assert.deepEqual(await reply.json(), body);
});

test('peer discovery and replies are size bounded and forwarding concurrency is capped', async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  let oversized = 'spec';
  let active = 0;
  let discoveries = 0;
  let open = true;
  const releases = [];
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') {
      discoveries++;
      if (oversized === 'spec') return res.end(JSON.stringify({ padding: 'x'.repeat(2_100_000), paths: {} }));
      return res.end(JSON.stringify({ paths: {
        '/v1/slow': { get: { operationId: 'extra.slow', 'x-cortex-scope': 'read' } },
      } }));
    }
    if (oversized === 'reply') return res.end('x'.repeat(2_100_000));
    // A forward that arrives after the cap check must finish at once, so a late arrival cannot stall the test.
    if (!open) return res.end(JSON.stringify({ ok: true }));
    active++;
    new Promise((resolve) => releases.push(resolve)).then(() => {
      active--;
      res.end(JSON.stringify({ ok: true }));
    });
  }));
  await a.ok('PUT', '/v1/peers/bounded', { url: peer, token: 'x'.repeat(43) });
  await refusal(await a.request('POST', '/v1/peers/bounded/call', { op: 'extra.slow', input: {} }), 502, 'peer_bad_response');

  oversized = 'reply';
  await refusal(await a.request('POST', '/v1/peers/bounded/call', { op: 'extra.slow', input: {} }), 502, 'peer_bad_response');
  oversized = false;
  const before = discoveries;
  const calls = Array.from({ length: 8 }, () => a.request('POST', '/v1/peers/bounded/call', { op: 'extra.slow', input: {} }));
  const finish = () => {
    open = false;
    releases.splice(0).forEach((release) => release());
  };
  try {
    const deadline = Date.now() + 15_000;
    while (releases.length < 8 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(releases.length, 8);
    assert.equal(discoveries, before + 8);
    await refusal(await a.request('POST', '/v1/peers/bounded/call', { op: 'extra.slow', input: {} }), 429, 'peer_busy');
  } finally {
    finish();
  }
  for (const reply of await Promise.all(calls)) assert.equal(reply.status, 200);
});

test('peer operations enforce local and remote scopes', async (t) => {
  const { a, b, device } = await linked(t, ['read', 'control', 'approve']);
  const read = await a.pair(['read']);
  const control = await a.pair(['control']);
  const admin = await a.pair(['admin']);
  const caller = { token: read.token };
  assert.equal((await a.ok('GET', '/v1/peers', undefined, caller)).peers.length, 1);
  await refusal(await a.request('PUT', '/v1/peers/b', { url: b.base, token: device.token }, caller), 403, 'scope_missing');
  await refusal(await a.request('DELETE', '/v1/peers/b', undefined, caller), 403, 'scope_missing');
  await refusal(await a.request('POST', '/v1/peers/b/call', { op: 'host.info', input: {} }, caller), 403, 'scope_missing');
  await refusal(await a.request('GET', '/v1/peers', undefined, { token: admin.token }), 403, 'scope_missing');
  await refusal(await a.request('POST', '/v1/peers/b/call', { op: 'permissions.decide', input: { id: 'missing', decision: 'allow' } }, { token: control.token }), 403, 'scope_missing');
  const remoteRead = await b.pair(['read']);
  await a.ok('PUT', '/v1/peers/b', { url: b.base, token: remoteRead.token });
  const direct = await b.request('POST', '/v1/permissions/missing', { decision: 'allow' }, { token: remoteRead.token });
  const proxied = await a.request('POST', '/v1/peers/b/call', { op: 'permissions.decide', input: { id: 'missing', decision: 'allow' } });
  assert.equal(proxied.status, 403);
  assert.equal(await proxied.text(), await direct.text());
});

test('delegated Git writes require Git scope on both hosts and run in the remote session', async (t) => {
  const { a, b, project } = await linked(t);
  const gitEnv = { GIT_CONFIG_GLOBAL: join(a.home, 'absent-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const previous = Object.fromEntries(Object.keys(gitEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, gitEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Integration fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(project, 'chosen.txt'), 'one');
  const session = await a.ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, peer: 'b' });
  const base = `/v1/sessions/${session.id}/git`;
  const commit = { message: 'Commit on B', paths: ['chosen.txt'] };

  const caller = await a.pair(['read', 'control']);
  const writeCalls = [
    ['commit', 'commits', commit], ['push', 'push', {}], ['pr', 'pulls', { title: 'Review' }],
  ];
  for (const [name, endpoint, input] of writeCalls) {
    await refusal(await a.request('POST', `${base}/${endpoint}`, input, { token: caller.token }), 403, 'scope_missing');
    await refusal(await a.request('POST', `${base}/${endpoint}`, input), 403, 'scope_missing');
    const op = { op: 'git.' + name, input: { id: session.remote_id, ...input } };
    await refusal(await a.request('POST', '/v1/peers/b/call', op, { token: caller.token }), 403, 'scope_missing');
    await refusal(await a.request('POST', '/v1/peers/b/call', op), 403, 'scope_missing');
  }
  assert.equal(git('status', '--porcelain'), '?? chosen.txt');

  const remote = await b.pair(['read', 'control', 'git']);
  await a.ok('PUT', '/v1/peers/b', { url: b.base, token: remote.token });
  const permitted = await a.pair(['git']);
  const result = await a.ok('POST', base + '/commits', commit, { token: permitted.token });
  assert.equal(result.sha, git('rev-parse', 'HEAD'));
  const { events } = await b.ok('GET', `/v1/sessions/${session.remote_id}/events`);
  assert.ok(events.some((event) => event.type === 'git.committed' && event.data.sha === result.sha));
  assert.equal(existsSync(join(a.home, 'sessions', session.id, 'events.jsonl')), false);
  const reviewPath = base + '/review?base=main';
  await refusal(await a.request('GET', reviewPath, undefined, { token: permitted.token }), 403, 'scope_missing');
  const review = await a.ok('GET', reviewPath, undefined, { token: caller.token });
  assert.equal(review.base, 'main');
  const direct = await a.ok('POST', '/v1/peers/b/call', {
    op: 'git.review', input: { id: session.remote_id, base: 'main' },
  });
  assert.deepEqual(direct, review);
});

test('a delegated Git write uses its operation deadline instead of the discovery timeout', async (t) => {
  const { root, project } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const b = await start(t, join(root, 'b'));
  const device = await b.pair(['read', 'control', 'git']);
  await a.ok('PUT', '/v1/peers/b', { url: b.base, token: device.token });
  const realGit = process.env.PATH.split(delimiter).map((dir) => join(dir, 'git')).find(existsSync);
  const git = (...args) => execFileSync(realGit, args, { cwd: project, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Integration fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(project, 'chosen.txt'), 'one');
  const session = await a.ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, peer: 'b' });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('commit') || args.includes('commit-tree')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = [bin, previous].join(delimiter);
  t.after(() => { process.env.PATH = previous; });
  const started = performance.now();
  const answer = await a.ok('POST', `/v1/sessions/${session.id}/git/commits`,
    { message: 'slow delegated commit', paths: ['chosen.txt'] });
  assert.ok(performance.now() - started >= 3000);
  assert.equal(answer.sha, git('rev-parse', 'HEAD'));
});

test('terminal operations stay local even when a peer token holds terminal scope', async (t) => {
  const { a, b, device, project } = await linked(t, ['read', 'control', 'terminal']);
  const session = await a.ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, peer: 'b' });
  const calls = [
    ['open', 'POST', '/v1/terminals', { cwd: project }],
    ['list', 'GET', '/v1/terminals'],
    ['write', 'POST', '/v1/terminals/term-test/input', { data: '' }, { id: 'term-test' }],
    ['output', 'GET', '/v1/terminals/term-test/output', undefined, { id: 'term-test' }],
    ['resize', 'POST', '/v1/terminals/term-test/size', { cols: 80, rows: 24 }, { id: 'term-test' }],
    ['close', 'DELETE', '/v1/terminals/term-test', undefined, { id: 'term-test' }],
  ];
  for (const [name, method, path, body, params] of calls) {
    await refusal(await a.request('POST', '/v1/peers/b/call', { op: 'terminals.' + name, input: { ...body, ...params } }), 403, 'op_not_forwardable');
    await refusal(await b.request(method, path, body, { token: device.token, headers: { 'x-cortex-peer-call': '1' } }), 403, 'op_not_forwardable');
  }
  await refusal(await a.request('POST', '/v1/terminals', { session_id: session.id }), 403, 'op_not_forwardable');
  assert.deepEqual(await a.ok('GET', '/v1/terminals'), { terminals: [] });
  assert.deepEqual(await b.ok('GET', '/v1/terminals', undefined, { token: device.token }), { terminals: [] });
});

test('delegated approvals and live events retain the local session ID and bind the decision to it', async (t) => {
  const { a, b, project } = await linked(t, ['read', 'control', 'approve']);
  const spec = { agent: 'mock', cwd: project, peer: 'b' };
  const first = await a.ok('POST', '/v1/sessions', spec);
  const second = await a.ok('POST', '/v1/sessions', { ...spec, prompt: 'edit' });
  const result = await a.ok('GET', `/v1/sessions/${second.id}/wait?timeout_s=15`);
  const [approval] = result.pending_permissions;
  assert.equal(result.reason, 'permission_requested');
  assert.equal(approval.session_id, second.id);
  const eventsPath = `/v1/sessions/${second.id}/events`;
  const json = await a.request('GET', eventsPath + '?after=1');
  assert.equal(json.status, 200);
  assert.match(json.headers.get('content-type'), /application\/json/);
  const { events, next_after } = await json.json();
  assert.equal(events.find((event) => event.type === 'permission.requested').data.id, approval.id);
  assert.equal(next_after, events.at(-1).seq);
  const response = await a.request('GET', eventsPath, undefined, {
    headers: { accept: 'text/event-stream', 'last-event-id': '1' },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.getReader();
  try {
    let text = '';
    while (!text.includes(': ready')) text += Buffer.from((await reader.read()).value).toString();
    assert.doesNotMatch(text, /event: session.created/);
    assert.ok(text.includes(approval.id), text);
    assert.ok(!text.includes(second.remote_id), text);
    const frames = [...text.matchAll(/^data: (.+)$/gm)].map((match) => JSON.parse(match[1]));
    assert.deepEqual(frames, events);
  } finally { await reader.cancel(); }

  const wrong = approval.id.replace(second.id, first.id);
  await refusal(await a.request('POST', `/v1/permissions/${wrong}`, { decision: 'allow' }), 404, 'unknown_permission');
  assert.equal((await b.ok('GET', '/v1/permissions')).permissions.length, 1);
  const approve = await a.pair(['approve']);
  const answered = await a.ok('POST', `/v1/permissions/${approval.id}`, { decision: 'allow' }, { token: approve.token });
  assert.equal(answered.session_id, second.id);
  const finished = await a.ok('GET', `/v1/sessions/${second.id}/wait?after=${result.next_after}&timeout_s=15`);
  assert.equal(finished.reason, 'turn_completed');
});

test('delegated approval IDs reject path injection and SSE data without a space is rewritten', async (t) => {
  const { root, project } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const remoteId = 'ses_111111111111';
  const permissionId = 'perm_222222222222';
  const summary = (seq = 1) => ({
    id: remoteId, agent: 'mock', agent_label: 'Mock', cwd: project, mode: 'ask', title: 'Remote',
    state: 'waiting', seq, turns: 1, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 }, last_prompt: null, last_message: null,
    last_turn: null, last_error: null, pending_permissions: 1,
  });
  let malicious = true;
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ paths: {
      '/v1/sessions': { post: { operationId: 'sessions.create', 'x-cortex-scope': 'control' } },
      '/v1/sessions/{id}/wait': { get: { operationId: 'sessions.wait', 'x-cortex-scope': 'read' } },
      '/v1/sessions/{id}/events': { get: { operationId: 'sessions.events', 'x-cortex-scope': 'read',
        responses: { 200: { content: { 'application/json': {} } } } } },
    } }));
    if (req.url === '/v1/sessions') return res.end(JSON.stringify(summary()));
    if (req.url.includes('/wait')) {
      const id = malicious ? 'x/../../devices/pairings' : permissionId;
      return res.end(JSON.stringify({
        reason: 'permission_requested', session: summary(2), events: [], next_after: 2,
        pending_permissions: [{ id, session_id: remoteId, state: 'pending' }],
      }));
    }
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(`data:${JSON.stringify({ session_id: remoteId, seq: 2, type: 'permission.requested',
        data: { id: permissionId, session_id: remoteId } })}\n\n`);
    }
    res.writeHead(404).end();
  }));
  await a.ok('PUT', '/v1/peers/hostile', { url: peer, token: 'x'.repeat(43) });
  const made = await a.ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, peer: 'hostile' });
  await refusal(await a.request('GET', `/v1/sessions/${made.id}/wait`), 502, 'peer_bad_response');
  malicious = false;
  const stream = await a.request('GET', `/v1/sessions/${made.id}/events`, undefined, { headers: { accept: 'text/event-stream' } });
  const text = await stream.text();
  assert.match(text, new RegExp(`${made.id}:${permissionId}`));
  assert.doesNotMatch(text, new RegExp(`data:\\{.*"id":"${permissionId}"`));
});

test('peer forwarding accepts a dual-media operation and refuses an SSE-only operation', async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const entry = (operationId, content) => ({
    get: { operationId, 'x-cortex-scope': 'read', responses: { 200: { content } } },
  });
  const seen = [];
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({
      paths: {
        '/v1/both': entry('extra.both', { 'text/event-stream': {}, 'application/json': {} }),
        '/v1/stream': entry('extra.stream', { 'text/event-stream': {} }),
      },
    }));
    seen.push({ path: req.url, accept: req.headers.accept });
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  }));
  await a.ok('PUT', '/v1/peers/fixture', { url: peer, token: 'x'.repeat(43) });
  const forward = (op) => a.request('POST', '/v1/peers/fixture/call', { op, input: {} });
  await refusal(await forward('extra.stream'), 403, 'op_not_forwardable');
  const reply = await forward('extra.both');
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), { ok: true });
  assert.deepEqual(seen, [{ path: '/v1/both', accept: 'application/json' }]);
});

test('peer discovery stays at the configured origin and accepts only safe advertised routes', async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  let redirected = false;
  const other = await listen(t, createServer((_req, res) => { redirected = true; res.end(); }));
  const spec = (id, scope = 'read') => ({ get: { operationId: id, 'x-cortex-scope': scope } });
  let outgoing;
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') {
      assert.equal(req.headers.authorization, undefined);
      return res.end(JSON.stringify({ paths: {
        '/v1/extra': spec('extra.read'),
        '/v1/terminals/open': spec('extra.blocked'),
        '/v1/{id}': spec('extra.parameter'),
        '/v1/devices/{id}': spec('extra.alias'),
      } }));
    }
    outgoing = req.headers.authorization;
    res.writeHead(307, { location: other, 'content-type': 'text/plain' });
    res.end(' peer answer \n');
  }));
  await a.ok('PUT', '/v1/peers/x', { url: peer, token: 'x'.repeat(43) });
  const forward = (op, input = {}) => a.request('POST', '/v1/peers/x/call', { op, input });
  await refusal(await forward('extra.alias', { id: 'a' }), 403, 'op_not_forwardable');
  await refusal(await forward('extra.blocked'), 403, 'op_not_forwardable');
  await refusal(await forward('extra.parameter', { id: 'devices' }), 403, 'op_not_forwardable');
  await refusal(await forward('extra.parameter', { id: '..' }), 400, 'bad_field');
  assert.equal(outgoing, undefined);
  const result = await forward('extra.read');
  assert.equal(result.status, 307);
  assert.equal(result.headers.get('content-type'), 'application/octet-stream');
  assert.equal(await result.text(), ' peer answer \n');
  assert.equal(outgoing, 'Bearer ' + 'x'.repeat(43));
  await assert.rejects(callOp('peers.add', { name: 'redirect', url: a.base, token: 'x'.repeat(43) }, { base: peer, token: a.token }),
    { code: 'host_unreachable' });
  assert.equal(redirected, false);
});

test('the peer operations appear in OpenAPI, the host guide, MCP and the HTTP client', async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const guide = await (await a.request('GET', '/llms.txt')).text();
  const api = await a.ok('GET', '/openapi.json');
  const input = new PassThrough();
  const output = new PassThrough();
  serveMcp(input, output);
  const reply = once(output, 'data');
  input.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
  const [{ result: { tools } }] = (await reply).map((chunk) => JSON.parse(chunk));
  const operations = [
    ['peers.add', '/v1/peers/{name}', 'put', 'admin'],
    ['peers.list', '/v1/peers', 'get', 'read'],
    ['peers.remove', '/v1/peers/{name}', 'delete', 'admin'],
    ['peers.call', '/v1/peers/{name}/call', 'post', 'control'],
  ];
  for (const [name, path, method, scope] of operations) {
    assert.equal(api.paths[path]?.[method].operationId, name);
    assert.equal(api.paths[path][method]['x-cortex-scope'], scope);
    assert.ok(guide.includes('### ' + name));
    assert.ok(tools.some((tool) => tool.name === 'cortex_' + name.replace('.', '_')));
  }
  assert.match(api.paths['/v1/peers/{name}/call'].post.summary, /non-streaming Cortex operation/);
  const peerError = api.paths['/v1/peers/{name}/call'].post.responses.default;
  assert.match(peerError.description, /original status and body/);
  assert.match(peerError.description, /authenticated, matched routes.*413/);
  assert.deepEqual(Object.keys(peerError.content), ['application/json', 'application/octet-stream']);
  const localError = api.paths['/v1/peers'].get.responses.default;
  assert.match(localError.description, /JSON refusals.*error.*code.*message.*fix/);
  assert.deepEqual(Object.keys(localError.content), ['application/json']);
  // FIX-R5 r2 grok F1: memory.propose sits under a session path but answers locally, so it relays nothing.
  const memoryError = api.paths['/v1/sessions/{id}/memory'].post.responses.default;
  assert.deepEqual(Object.keys(memoryError.content), ['application/json']);
  assert.doesNotMatch(memoryError.description, /relayed/);
  assert.match(guide, /When Cortex relays the original reply, it retains the peer status and body and labels non-JSON bodies application\/octet-stream/);
  const options = { base: a.base, token: a.token };
  await callOp('peers.add', { name: 'here', url: a.base, token: 'x'.repeat(43) }, options);
  assert.equal((await callOp('peers.list', {}, options)).peers[0].name, 'here');
});

test('peer data and transport documentation matches the relay', () => {
  const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
  for (const text of ['folder paths, prompts and approval notes', 'observed prompt and message snippets',
    'Plain HTTP does not encrypt this connection', 'host-wide approval count, inbox, event feed and notifications cover local sessions only']) {
    assert.ok(readme.includes(text), text);
  }
});

test('cross-origin browser requests require explicit origins and the same Host and token checks', async (t) => {
  const { root } = workspace(t);
  const origin = 'https://approved.invalid';
  const a = await start(t, join(root, 'a'), { browser_origins: [origin, '*'] });
  const b = await start(t, join(root, 'b'));
  const page = await a.request('GET', '/');
  assert.ok(page.headers.get('content-security-policy').includes(`connect-src 'self' ${origin};`));
  assert.ok((await b.request('GET', '/')).headers.get('content-security-policy').includes("connect-src 'self';"));
  const allow = await a.request('OPTIONS', '/v1', undefined, { token: null, headers: { origin } });
  assert.equal(allow.status, 204);
  assert.equal(allow.headers.get('access-control-allow-origin'), origin);
  const deny = await a.request('OPTIONS', '/v1', undefined, { token: null, headers: { origin: 'https://other.invalid' } });
  assert.equal(deny.headers.get('access-control-allow-origin'), null);
  await refusal(await a.request('GET', '/v1', undefined, { token: null, headers: { origin } }), 401, 'unauthorized');
  const badHost = await new Promise((resolve, reject) => {
    get(a.base + '/v1', { headers: { origin, host: 'unlisted.invalid' } }, resolve).on('error', reject);
  });
  badHost.resume();
  assert.equal(badHost.statusCode, 421);
  assert.equal(badHost.headers['access-control-allow-origin'], undefined);
});

test('pairing links use the configured public HTTPS origin across browser origins', async (t) => {
  const { root } = workspace(t);
  const publicOrigin = 'https://cortex.example.test';
  const a = await start(t, join(root, 'a'), { public_origin: publicOrigin });
  const made = await a.ok('POST', '/v1/devices/pairings', { name: 'Phone' }, {
    headers: { origin: 'https://controller.example.test' },
  });
  assert.equal(new URL(made.browser_url).origin, publicOrigin);
  assert.equal(new URL(made.phone_url).searchParams.get('url'), publicOrigin);
});

test('revoking a local caller aborts its in-flight peer request before the reply', async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  let release;
  const arrived = new Promise((resolve) => { release = resolve; });
  let answer;
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ paths: {
      '/v1/info': { get: { operationId: 'extra.info', 'x-cortex-scope': 'read' } },
    } }));
    answer = () => res.end(JSON.stringify({ secret: true }));
    release();
  }));
  await a.ok('PUT', '/v1/peers/slow', { url: peer, token: 'x'.repeat(43) });
  const caller = await a.pair(['read', 'control']);
  const pending = a.request('POST', '/v1/peers/slow/call', { op: 'extra.info', input: {} }, { token: caller.token });
  await arrived;
  await a.ok('DELETE', `/v1/devices/${caller.id}`);
  answer();
  await refusal(await pending, 401, 'unauthorized');
});

test('the browser migrates the legacy credential and adds a fragment pairing beside another host', () => {
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8').split('async function api(')[0];
  const here = 'http://localhost:7717';
  const other = { name: 'Remote', url: 'https://remote.invalid', token: 'remote-token' };
  const storage = new Map([['cortex.token', 'legacy-token']]);
  const run = (hash) => runInNewContext(source + '\nstate.token;', {
    window: {},
    document: { getElementById() {}, documentElement: { dataset: {} } },
    location: new URL(here + hash),
    URLSearchParams,
    history: { replaceState() {} },
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    matchMedia: () => ({ matches: true }),
  });
  run('');
  const key = 'cortex.hosts';
  const [original] = JSON.parse(storage.get(key));
  assert.deepEqual(original, { name: 'localhost:7717', url: here, token: 'legacy-token' });
  storage.set(key, JSON.stringify([original, other]));
  storage.set('cortex.activeHost', other.url);
  const reviewLink = '#/approval/ses_000000000001/perm_000000000001';
  assert.equal(run('/' + reviewLink), original.token);
  assert.equal(run('/?host=' + encodeURIComponent(other.url) + reviewLink), other.token);
  run('/#token=new-token');
  assert.equal(storage.get('cortex.activeHost'), here);
  assert.deepEqual(JSON.parse(storage.get(key)), [other, { ...original, token: 'new-token' }]);
});

test('browser pairing writes merge the latest storage from another tab', () => {
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8').split('async function api(')[0];
  const here = 'http://localhost:7717';
  const storage = new Map([['cortex.hosts', JSON.stringify([{ name: 'A', url: here, token: 'a' }])]]);
  const context = () => ({
    window: {}, document: { getElementById() {}, documentElement: { dataset: {} } }, location: new URL(here),
    URLSearchParams, history: { replaceState() {} },
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    matchMedia: () => ({ matches: true }),
  });
  const first = runInNewContext(source + '\nsavePairing;', context());
  const second = runInNewContext(source + '\nsavePairing;', context());
  first({ name: 'B', url: 'https://b.invalid', token: 'b' });
  second({ name: 'C', url: 'https://c.invalid', token: 'c' });
  assert.deepEqual(JSON.parse(storage.get('cortex.hosts')).map(({ name }) => name), ['A', 'B', 'C']);
});

test('clients keep delegated folders out of local defaults and mark peer approvals as remote', () => {
  const browser = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../../../apps/ios/Cortex/AppModel.swift', import.meta.url), 'utf8');
  const models = readFileSync(new URL('../../../apps/ios/Cortex/Models.swift', import.meta.url), 'utf8');
  const swift = readFileSync(new URL('../../../apps/ios/Cortex/AppModel.swift', import.meta.url), 'utf8');
  assert.match(browser, /sessions\.filter\(\(s\) => !s\.peer\).*worktree/);
  assert.match(browser, /sessions\.filter\(\(session\) => !session\.peer\).*session\.cwd/);
  assert.match(browser, /Needs you.*s\.peer/);
  assert.match(app, /sessions\.filter \{ \$0\.peer == nil \}/);
  assert.match(models, /Needs you on/);
  assert.match(browser, /permissions\/\$\{encodeURIComponent\(id\)\}/);
  assert.match(swift, /addingPercentEncoding\(withAllowedCharacters: \.alphanumerics\)/);
});

test('the browser adds a code pairing for a second host and probes both saved hosts', async () => {
  const here = 'http://localhost:7717';
  const other = 'http://127.0.0.1:7718';
  const storage = new Map([['cortex.token', 'local-token']]);
  const requests = [];
  const timeouts = [];
  let reloads = 0;
  function element(tag, text) {
    return {
      tag, text, nodeType: 1, attributes: {}, children: [], handlers: {},
      classList: { toggle() {} },
      setAttribute(key, value) { this.attributes[key] = value; },
      addEventListener(key, listener) { this.handlers[key] = listener; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
    };
  }
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
    .replaceAll("import('./push-settings.js')", 'loadPushSettings()');
  async function page(hash = '#/hosts') {
    const app = element('app');
    const location = new URL(here + '/' + hash);
    location.reload = () => { reloads++; };
    await runInNewContext(source, {
      window: {}, navigator: {}, location, URL, URLSearchParams, AbortController, addEventListener() {},
      AbortSignal: { timeout(ms) { timeouts.push(ms); return AbortSignal.timeout(ms); } },
      document: { getElementById: () => app, createElement: element, createTextNode: (text) => element('#text', text), documentElement: { dataset: {} } },
      localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
      history: { replaceState() {} },
      matchMedia: () => ({ matches: true }),
      loadPushSettings: async () => ({ pushSettings: () => null }),
      fetch: async (path, options) => {
        requests.push({ path, options });
        const { pathname, origin } = new URL(path, here);
        const remote = origin === other;
        if (pathname === '/v1/events') return new Promise(() => {});
        const replies = {
          '/v1': { counts: { pending_permissions: remote ? 2 : 1 } },
          '/v1/agents': { agents: [] }, '/v1/sessions': { sessions: [] }, '/v1/permissions': { permissions: [] },
          '/v1/pair': { token: remote ? 'remote-token' : 'new-local-token' },
        };
        return Response.json(replies[pathname]);
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    return app;
  }
  function find(node, predicate) {
    if (!node) return;
    if (predicate(node)) return node;
    return node.children.map((child) => find(child, predicate)).find(Boolean);
  }

  const first = await page();
  const form = find(first, (node) => node.tag === 'form');
  find(form, (node) => node.tag === 'input' && node.attributes.type === 'url').value = other + '/#pair=abcd';
  find(form, (node) => node.tag === 'input' && node.attributes.type === 'text').value = 'Remote lab';
  await form.handlers.submit({ preventDefault() {} });
  assert.deepEqual(JSON.parse(storage.get('cortex.hosts')), [
    { name: 'localhost:7717', url: here, token: 'local-token' },
    { name: 'Remote lab', url: other, token: 'remote-token' },
  ]);
  assert.equal(storage.get('cortex.activeHost'), other);
  const claim = requests.find(({ path }) => path === other + '/v1/pair');
  assert.equal(claim.options.headers.authorization, undefined);
  assert.equal(claim.options.redirect, 'error');
  assert.deepEqual(JSON.parse(claim.options.body), { code: 'abcd' });

  timeouts.length = 0;
  requests.length = 0;
  const second = await page();
  assert.deepEqual(timeouts, [3000, 3000]);
  assert.equal(requests.find(({ path }) => path === '/v1').options.headers.authorization, 'Bearer local-token');
  assert.equal(requests.find(({ path }) => path === other + '/v1').options.headers.authorization, 'Bearer remote-token');
  assert.ok(find(second, (node) => node.textContent === 'Reachable · 1 local pending approvals'));
  assert.ok(find(second, (node) => node.textContent === 'Reachable · 2 local pending approvals'));
  find(second, (node) => node.tag === 'button' && node.children.some((child) => child.text === 'Switch')).handlers.click();
  assert.equal(storage.get('cortex.activeHost'), here);
  assert.equal(reloads, 2);

  storage.set('cortex.activeHost', other);
  await page('#pair=local-code');
  assert.equal(storage.get('cortex.activeHost'), here);
  assert.deepEqual(JSON.parse(storage.get('cortex.hosts')), [
    { name: 'Remote lab', url: other, token: 'remote-token' },
    { name: 'localhost:7717', url: here, token: 'new-local-token' },
  ]);
  const fragmentClaim = requests.find(({ path }) => path === '/v1/pair');
  assert.equal(fragmentClaim.options.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(fragmentClaim.options.body), { code: 'local-code' });
});

test('forwarded plan actions honor read scope on both hosts', async (t) => {
  const { a, b, project } = await linked(t);
  const localControl = await a.pair(['control']);
  const token = { token: localControl.token };
  const plan = await b.ok('POST', '/v1/plans', { title: 'Private plan', steps: [
    { id: 'A', title: 'A', cwd: project, agent: 'mock', mode: 'ask', prompt: 'private edit fixture', after: [] },
  ] });
  const path = '/v1/peers/b/call';
  const call = (action, auth) => a.ok('POST', path, { op: 'plans.' + action, input: { id: plan.id } }, auth);
  await refusal(await a.request('POST', path, { op: 'plans.get', input: { id: plan.id } }, token), 403, 'scope_missing');
  assert.deepEqual(await call('run', token), { id: plan.id, status: 'running' });
  assert.equal((await call('run')).steps[0].prompt, 'private edit fixture');
  assert.deepEqual(await call('cancel', token), { id: plan.id, status: 'cancelled' });

  const remoteControl = await b.pair(['control']);
  await a.ok('PUT', '/v1/peers/b', { url: b.base, token: remoteControl.token });
  assert.deepEqual(await call('cancel'), { id: plan.id, status: 'cancelled' });
});

test('a dropped delegated Git write remains in the session log after the next status read', async (t) => {
  const { root, project } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const remoteId = 'ses_aaaaaaaaaaaa';
  const summary = () => ({
    id: remoteId, agent: 'mock', agent_label: 'Mock', cwd: project, mode: 'ask', title: 'Remote',
    state: 'idle', seq: 1, turns: 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 }, last_prompt: null, last_message: null,
    last_turn: null, last_error: null,
  });
  let hang, lastQuery;
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ paths: {
      '/v1/sessions': { post: { operationId: 'sessions.create', 'x-cortex-scope': 'control' } },
      '/v1/sessions/{id}/git': { get: { operationId: 'git.status', 'x-cortex-scope': 'read' } },
      '/v1/sessions/{id}/git/push': { post: { operationId: 'git.push', 'x-cortex-scope': 'git' } },
      '/v1/sessions/{id}/events': { get: { operationId: 'sessions.events', 'x-cortex-scope': 'read',
        responses: { 200: { content: { 'application/json': {} } } } } },
    } }));
    if (req.url === '/v1/sessions') return res.end(JSON.stringify(summary()));
    if (req.url === `/v1/sessions/${remoteId}/git/push`) { hang = res; return; }
    if (req.url === `/v1/sessions/${remoteId}/git`) {
      return res.end(JSON.stringify({
        git: true, branch: 'main', upstream: null, ahead: null, behind: null,
        staged: [], unstaged: [], commits: [], gh: { installed: false, signed_in: false },
      }));
    }
    if (req.url?.startsWith(`/v1/sessions/${remoteId}/events`)) {
      lastQuery = new URL(req.url, 'http://127.0.0.1').searchParams;
      const event = { session_id: remoteId, seq: 2, ts: new Date().toISOString(), type: 'turn.started', data: { text: 'peer event' } };
      if (req.headers.accept === 'text/event-stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end(`id: 2\nevent: turn.started\ndata: ${JSON.stringify(event)}\n\n: ready\n\n`);
      }
      return res.end(JSON.stringify({ events: [event], next_after: 2 }));
    }
    res.writeHead(404).end();
  }));
  await a.ok('PUT', '/v1/peers/b', { url: peer, token: 'x'.repeat(43) });
  const session = await a.ok('POST', '/v1/sessions', { agent: 'mock', cwd: project, peer: 'b' });
  const controller = new AbortController();
  const pending = fetch(a.base + `/v1/sessions/${session.id}/git/push`, {
    method: 'POST',
    headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json' },
    body: '{}',
    signal: controller.signal,
  });
  for (const deadline = Date.now() + 5000; !hang && Date.now() < deadline;) await delay(20);
  assert.ok(hang, 'the peer accepted the push');
  assert.equal((await a.ok('GET', `/v1/sessions/${session.id}/git`)).branch, 'main');
  const journal = join(a.home, 'peer-actions.json');
  assert.equal(JSON.parse(readFileSync(journal, 'utf8')).length, 1, 'status must keep the in-flight write');
  controller.abort();
  await pending.catch(() => {});
  hang.destroy();
  const actions = JSON.parse(readFileSync(join(a.home, 'peer-actions.json'), 'utf8'));
  assert.ok(actions.some((action) => action.session === session.id && action.operation === 'git.push'));
  const status = await a.ok('GET', `/v1/sessions/${session.id}/git`);
  assert.equal(status.branch, 'main');
  const left = JSON.parse(readFileSync(join(a.home, 'peer-actions.json'), 'utf8'));
  assert.equal(left.some((action) => action.session === session.id), false);
  const eventsPath = `/v1/sessions/${session.id}/events`;
  await t.test('delegated Git warnings paginate durably after a positive peer cursor', async () => {
    const second = { ...actions[0], id: 'action_000000000001' };
    const third = { ...actions[0], id: 'action_000000000002' };
    a.hub.store.append(session.id, { session_id: session.id, seq: 1, type: 'git.outcome_unknown', data: { action: second.id } });
    a.hub.store.append(session.id, { session_id: session.id, seq: 1, type: 'git.outcome_unknown', data: { action: second.id } });
    a.hub.store.append(session.id, { session_id: session.id, seq: 1, type: 'git.outcome_unknown', data: { action: third.id } });
    const page = await a.ok('GET', eventsPath + '?after=1&limit=1&outcome_limit=1');
    assert.equal(page.events.length, 1);
    assert.equal(page.events[0].type, 'turn.started');
    assert.equal(page.next_after, 2);
    assert.equal(page.outcomes?.length, 1, 'a positive peer cursor must still see the warning');
    assert.equal(page.outcomes[0].outcome_seq, 1);
    assert.equal(page.outcomes[0].data.operation, 'git.push');
    assert.equal(page.outcomes[0].data.action, actions[0].id);
    assert.match(page.outcomes[0].data.message, /outcome was known/);
    assert.match(page.outcomes[0].data.fix, /Inspect the branch/);
    assert.equal(lastQuery.get('after'), '1');
    assert.equal(lastQuery.has('after_outcome'), false);
    assert.equal(lastQuery.has('outcome_limit'), false);
    const again = await a.ok('GET', eventsPath + '?after=2&outcome_limit=5&after_outcome=' + page.next_after_outcome);
    assert.deepEqual(again.outcomes.map((event) => [event.outcome_seq, event.data.action]), [[2, second.id], [3, third.id]]);
    assert.equal(again.next_after_outcome, 3);
    const exhausted = await a.ok('GET', eventsPath + '?after=2&after_outcome=3');
    assert.deepEqual(exhausted.outcomes, []);
    assert.equal(exhausted.next_after_outcome, 3);
  });
  await t.test('delegated Git warnings and peer replay decode as separate browser SSE frames', async () => {
    const headers = { accept: 'text/event-stream' };
    const wrappedFetch = (url, { signal }) => fetch(a.base + url, {
      signal, headers: { ...headers, authorization: `Bearer ${a.token}` },
    });
    const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
    const window = {};
    runInNewContext(source.replace(/open\(\);\s*$/, 'window.replay = { sse, Timeline };'), {
      window, location: { hash: '' }, addEventListener() {}, matchMedia: () => ({ matches: false }),
      document: { documentElement: { dataset: {} }, getElementById() {}, createElement: () => ({ append() {}, setAttribute() {} }), createTextNode() {} },
      fetch: wrappedFetch, TextDecoder, setTimeout, clearTimeout, AbortController,
    });
    const read = async (query) => {
      const out = [];
      for await (const event of window.replay.sse(eventsPath + query, AbortSignal.timeout(5000))) out.push(event);
      return out;
    };
    const initial = await read('');
    const warning = initial.find((event) => event.type === 'git.outcome_unknown');
    const normal = initial.find((event) => event.type === 'turn.started');
    assert.equal(warning?.data.action, actions[0].id);
    assert.equal(normal?.data.text, 'peer event');
    const next = await read('?after=1&after_outcome=1');
    assert.ok(next.some((event) => event.type === 'turn.started'));
    assert.equal(next.some((event) => event.data?.action === warning.data.action), false);

    const browser = Object.create(window.replay.Timeline.prototype);
    let rendered = 0;
    Object.assign(browser, { after: 1, afterOutcome: 0, outcomes: new Set(), add: () => rendered++, onBusy() {} });
    browser.apply(warning);
    browser.apply(normal);
    browser.apply(warning);
    assert.equal(rendered, 2);
    assert.equal(browser.after, 2);
    assert.equal(browser.afterOutcome, 1);
  });
});

test('forwarded Git writes keep prior journal entries across a host restart', async (t) => {
  const { root } = workspace(t);
  const home = join(root, 'a');
  mkdirSync(home, { mode: 0o700 });
  const file = join(home, 'peer-actions.json');
  const prior = { id: 'action_0123456789ab', peer: 'b', session: null, operation: 'git.push',
    started_at: '2026-01-01T00:00:00.000Z' };
  writeFileSync(file, JSON.stringify([prior]), { mode: 0o600 });
  const a = await start(t, home);
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ paths: {
      '/v1/sessions/{id}/git/commits': { post: { operationId: 'git.commit', 'x-cortex-scope': 'git' } },
    } }));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(commitReceipt));
  }));
  await a.ok('PUT', '/v1/peers/b', { url: peer, token: 'x'.repeat(43) });
  assert.deepEqual(await a.ok('POST', '/v1/peers/b/call', { op: 'git.commit', input: { id: 'ses_fixture' } }), commitReceipt);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [prior]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('an unsafe peer-action journal blocks a Git write and preserves the journal', async (t) => {
  const { root } = workspace(t);
  const home = join(root, 'a');
  mkdirSync(home, { mode: 0o700 });
  const target = join(root, 'target.json');
  writeFileSync(target, '[{"fixture":true}]', { mode: 0o600 });
  const file = join(home, 'peer-actions.json');
  symlinkSync(target, file);
  const a = await start(t, home);
  let invoked = false;
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ paths: {
      '/v1/sessions/{id}/git/commits': { post: { operationId: 'git.commit', 'x-cortex-scope': 'git' } },
    } }));
    invoked = true;
    res.end('{}');
  }));
  await a.ok('PUT', '/v1/peers/b', { url: peer, token: 'x'.repeat(43) });
  await refusal(await a.request('POST', '/v1/peers/b/call', { op: 'git.commit', input: { id: 'ses_fixture' } }),
    503, 'peer_action_journal_unavailable');
  assert.equal(invoked, false);
  assert.equal(readFileSync(file, 'utf8'), '[{"fixture":true}]');
});

test('partial or oversized peer Git replies retain the journal until a complete reply', async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const file = join(a.home, 'peer-actions.json');
  const partial = Promise.withResolvers();
  let mode = 'partial';
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.writeHead(202).end(JSON.stringify({ paths: {
      '/v1/sessions/{id}/git/commits': { post: { operationId: 'git.commit', 'x-cortex-scope': 'git' } },
    } }));
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'oversize') return res.end('x'.repeat(2_100_000));
    if (mode === 'invalid') return res.end('{"sha":');
    if (mode === 'success') return res.end(JSON.stringify(commitReceipt));
    res.write('{"sha":"');
    partial.resolve(res);
  }));
  await a.ok('PUT', '/v1/peers/b', { url: peer, token: 'x'.repeat(43) });
  const commit = () => a.request('POST', '/v1/peers/b/call', { op: 'git.commit', input: { id: 'ses_fixture' } });
  const pending = commit();
  const res = await partial.promise;
  const deadline = Date.now() + 5000;
  let reach;
  try {
    do {
      reach = (await a.ok('GET', '/v1/peers')).peers[0].last_reach;
      if (reach?.status === 200) break;
      await delay(20);
    } while (Date.now() < deadline);
    assert.equal(reach.status, 200);
  } finally {
    res.destroy();
  }
  const response = await pending;
  assert.equal(response.status, 409);
  const { error } = await response.json();
  const [saved] = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(saved, 'the uncertain action is still in the journal');
  assert.equal(error.code, 'peer_outcome_unknown');
  assert.ok(error.fix.includes(saved.id));
  assert.equal((await a.ok('GET', '/v1/peers')).peers[0].last_reach.status, 200);
  mode = 'oversize';
  await refusal(await commit(), 502, 'peer_bad_response');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 2);
  await t.test('an invalid complete body cannot clear the write journal', async () => {
    mode = 'invalid';
    await refusal(await commit(), 502, 'peer_bad_response');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 3);
    mode = 'success';
    assert.equal((await commit()).status, 200);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 3);
  });
});

test('a dropped Git reply has no operation status and keeps the uncertain action', { timeout: 5000 }, async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.writeHead(200).end(JSON.stringify({ paths: {
      '/v1/sessions/{id}/git/commits': { post: { operationId: 'git.commit', 'x-cortex-scope': 'git' } },
    } }));
    req.socket.destroy();
  }));
  await a.ok('PUT', '/v1/peers/b', { url: peer, token: 'x'.repeat(43) });
  const reply = await a.request('POST', '/v1/peers/b/call', { op: 'git.commit', input: { id: 'ses_fixture' } });
  assert.equal(reply.status, 409);
  const { error } = await reply.json();
  assert.equal(error.code, 'peer_outcome_unknown');
  const actions = JSON.parse(readFileSync(join(a.home, 'peer-actions.json'), 'utf8'));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].operation, 'git.commit');
  assert.ok(error.fix.includes(actions[0].id));
  const { peers: [saved] } = await a.ok('GET', '/v1/peers');
  assert.equal(saved.last_reach.reachable, true);
  assert.equal(saved.last_reach.status, null);
});

test('slow forwarded session writes can finish after three seconds and report interrupted outcomes', async (t) => {
  const { root } = workspace(t);
  const a = await start(t, join(root, 'a'));
  const operations = { create: 'post', close: 'delete', spawn: 'post', restore: 'post' };
  const held = Promise.withResolvers();
  let wait = false;
  const peer = await listen(t, createServer((req, res) => {
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ paths: Object.fromEntries(
      Object.entries(operations).map(([name, method]) => [
        '/v1/sessions/' + name, { [method]: { operationId: 'sessions.' + name, 'x-cortex-scope': 'control' } },
      ]),
    ) }));
    if (wait) return held.resolve();
    setTimeout(() => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ operation: req.url.split('/').at(-1) }));
    }, 3200).unref();
  }));
  await a.ok('PUT', '/v1/peers/b', { url: peer, token: 'x'.repeat(43) });
  const forward = (name, input = {}) => a.request('POST', '/v1/peers/b/call', { op: 'sessions.' + name, input });
  await Promise.all(Object.keys(operations).filter((name) => name !== 'spawn').map(async (name) => {
    const response = await forward(name);
    assert.equal(response.status, 200, name);
    assert.deepEqual(await response.json(), { operation: name });
  }));
  const spawn = await forward('spawn');
  assert.equal(spawn.status, 422, 'spawn');
  assert.equal((await spawn.json()).error.code, 'peer_profile_unsupported');
  wait = true;
  const pending = forward('create');
  await held.promise;
  await a.ok('DELETE', '/v1/peers/b');
  await refusal(await pending, 409, 'peer_outcome_unknown');
});
