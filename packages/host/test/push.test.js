import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHash, createHmac, createPublicKey, randomBytes, verify } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, chownSync, mkdtempSync, writeFileSync, existsSync, statSync, mkdirSync, rmSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { serveMcp } from '../src/mcp.js';
import { Devices } from '../src/devices.js';
import { createPush } from '../src/push.js';
import { createHost } from '../src/server.js';

process.env.CORTEX_HOST_MOCK = '1';
const approvalText = 'edit with FIXTURE_PROMPT';
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function address(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const close = (server) => new Promise((resolve) => {
  server.close(resolve);
  server.closeAllConnections();
});

async function fixture(t, push = {}, codex) {
  const home = mkdtempSync(join(tmpdir(), 'cortex-push-test-'));
  const previousHome = process.env.CORTEX_HOST_HOME;
  process.env.CORTEX_HOST_HOME = home;
  let host, base;
  const stop = async () => {
    if (!host) return;
    await close(host.server);
    await host.stopped;
  };
  t.after(async () => {
    await stop();
    await close(service);
    if (previousHome === undefined) delete process.env.CORTEX_HOST_HOME;
    else process.env.CORTEX_HOST_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  const requests = [];
  const service = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, url: req.url, headers: req.headers, rawHeaders: req.rawHeaders, body: Buffer.concat(chunks) });
    const code = (await codes.get(req.url)) ?? 201;
    res.writeHead(code, code === 307 ? { location: '/redirect-target' } : {});
    res.end();
  });
  const codes = new Map();
  const origin = await address(service);
  const path = '/deliver?device=fixture';
  const endpoint = origin + path;
  const agentIds = ['claude', 'codex', 'codex-local', ...[...ACP_AGENTS, ...ACP_REGISTRY_AGENTS].map((a) => a.id)];
  const agents = Object.fromEntries(agentIds.map((id) => [id, { command: join(home, 'missing-cli') }]));
  if (codex) agents.codex = { command: codex };
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    agents,
    providers: ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' })),
    push: { extra_endpoints: [endpoint, origin + '/second', origin + '/redirect-target'], ...push },
  }));

  async function start() {
    host = createHost({ home });
    base = await address(host.server);
  }
  await start();

  async function call(method, path, body, authenticated = true) {
    const res = await fetch(base + path, {
      method,
      headers: { ...(authenticated && { authorization: `Bearer ${host.token}` }), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.text() };
  }
  async function ok(...args) {
    const response = await call(...args);
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body);
  }
  async function approval() {
    const session = await ok('POST', '/v1/sessions', { agent: 'mock', cwd: home, prompt: approvalText });
    const waiting = await ok('GET', `/v1/sessions/${session.id}/wait?timeout_s=15`);
    assert.equal(waiting.reason, 'permission_requested');
    assert.equal(waiting.pending_permissions[0].title, 'write_file: demo.txt');
    return { type: 'approval_waiting', session_id: session.id, permission_id: waiting.pending_permissions[0].id };
  }
  return {
    call, ok, approval, requests, codes, endpoint, path, origin, home,
    emit: (event) => host.hub.emit('event', event),
    get base() { return base; },
    get token() { return host.token; },
    async restart() { await stop(); await start(); },
    sub: (client, url = endpoint) => ok('POST', '/v1/push/subscriptions', { endpoint: url, keys: client.keys, name: 'Phone' }),
    list: () => ok('GET', '/v1/push/subscriptions'),
    key: () => ok('GET', '/v1/push/key'),
    ping: () => ok('POST', '/v1/push/test'),
    unsub: (id) => ok('DELETE', `/v1/push/subscriptions/${id}`),
  };
}

function device() {
  const ecdh = createECDH('prime256v1');
  const publicKey = ecdh.generateKeys();
  const auth = randomBytes(16);
  const keys = { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') };
  return { ecdh, publicKey, auth, keys };
}

function decrypt(body, client) {
  const salt = body.subarray(0, 16);
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(body[20], 65);
  const sender = body.subarray(21, 86);
  const shared = client.ecdh.computeSecret(sender);
  // Independent HKDF extract/expand using HMAC to exercise the on-wire format.
  const hmac = (key, ...chunks) => {
    const mac = createHmac('sha256', key);
    for (const chunk of chunks) mac.update(chunk);
    return mac.digest();
  };
  const expand = (key, length, ...info) => hmac(key, ...info, Buffer.of(1)).subarray(0, length);
  const ikm = expand(hmac(client.auth, shared), 32, 'WebPush: info\0', client.publicKey, sender);
  const prk = hmac(salt, ikm);
  const key = expand(prk, 16, 'Content-Encoding: aes128gcm\0');
  const nonce = expand(prk, 12, 'Content-Encoding: nonce\0');
  const decipher = createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(body.subarray(-16));
  const plain = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]);
  assert.equal(plain.at(-1), 2);
  return plain.subarray(0, -1).toString();
}

function assertVapid(headers, publicKey, origin, subject) {
  const auth = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(headers.authorization);
  assert.ok(auth);
  assert.equal(auth[2], publicKey);
  const point = Buffer.from(publicKey, 'base64url');
  assert.equal(point.length, 65);
  assert.equal(point[0], 4);
  const key = createPublicKey({ format: 'jwk', key: {
    kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
  } });
  const [header, payload, signature] = auth[1].split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { typ: 'JWT', alg: 'ES256' });
  assert.ok(verify('sha256', Buffer.from(`${header}.${payload}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  const claims = JSON.parse(Buffer.from(payload, 'base64url'));
  assert.equal(claims.aud, origin);
  assert.equal(claims.sub, subject);
  const now = Math.floor(Date.now() / 1000);
  assert.ok(Number.isInteger(claims.exp) && claims.exp > now && claims.exp <= now + 12 * 3600);
}

async function expectRequests(requests, count) {
  for (let i = 0; i < 100 && requests.length < count; i++) await sleep(10);
  await sleep(30);
  assert.equal(requests.length, count);
}

test('approval push sends one encrypted POST per device with only the approval identifiers', async (t) => {
  const f = await fixture(t);
  const clients = [device(), device()];
  const second = f.origin + '/second';
  const { public_key } = await f.key();
  const first = await f.sub(clients[0]);
  assert.deepEqual(first, { id: first.id, origin: f.origin, name: 'Phone' });
  assert.deepEqual(await f.sub(clients[0]), first);
  await f.sub(clients[1], second);
  assert.deepEqual((await f.list()).subscriptions[0], first);
  assert.equal((await f.list()).subscriptions.length, 2);

  const expected = await f.approval();
  await expectRequests(f.requests, 2);
  for (const [index, path] of [f.path, '/second'].entries()) {
    const request = f.requests.find((r) => r.url === path);
    assert.equal(request?.method, 'POST');
    assert.equal(request.headers['content-encoding'], 'aes128gcm');
    assert.equal(request.headers.ttl, '300');
    assert.equal(decrypt(request.body, clients[index]), JSON.stringify(expected));
    const wire = Buffer.concat([Buffer.from([request.method, request.url, ...request.rawHeaders].join('\r\n')), request.body]);
    assert.equal(wire.includes(approvalText), false);
    assert.equal(wire.includes('FIXTURE_PROMPT'), false);
    assert.equal(wire.includes(expected.session_id), false);
    assert.equal(wire.includes('demo.txt'), false);
    assert.equal(wire.includes(expected.permission_id), false);
    assertVapid(request.headers, public_key, f.origin, 'https://cortex.onl');
  }
});

test('VAPID and subscription files are private, survive a restart and support a configured VAPID subject', async (t) => {
  const subject = 'https://example.invalid/push';
  const f = await fixture(t, { subject });
  const keyFile = join(f.home, 'vapid.json');
  assert.equal(existsSync(keyFile), false);
  const key = await f.key();
  assert.deepEqual(Object.keys(key), ['public_key']);
  const jwk = JSON.parse(readFileSync(keyFile, 'utf8'));
  assert.equal(jwk.crv, 'P-256');
  assert.ok(jwk.d);
  assert.ok(!JSON.stringify(key).includes(jwk.d));
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  const client = device();
  const sub = await f.sub(client);
  assert.equal(statSync(join(f.home, 'push-subscriptions.json')).mode & 0o777, 0o600);
  await f.restart();
  assert.deepEqual(await f.key(), key);
  assert.deepEqual((await f.list()).subscriptions, [sub]);
  assert.deepEqual(await f.ping(), { sent: 1, removed: 0, failed: 0 });
  assertVapid(f.requests[0].headers, key.public_key, f.origin, subject);
  assert.equal(decrypt(f.requests[0].body, client), '{"type":"test"}');
});

test('an approval with zero push subscriptions opens no outgoing request', async (t) => {
  const f = await fixture(t);
  const outgoing = [];
  const undici = channel('undici:request:create');
  const http = channel('http.client.request.start');
  const fetchRequest = ({ request }) => outgoing.push(request.origin + request.path);
  const httpRequest = ({ request }) => outgoing.push(request.path);
  undici.subscribe(fetchRequest);
  http.subscribe(httpRequest);
  t.after(() => { undici.unsubscribe(fetchRequest); http.unsubscribe(httpRequest); });
  const { session_id } = await f.approval();
  await expectRequests(f.requests, 0);
  assert.deepEqual(outgoing, [f.base + '/v1/sessions', f.base + `/v1/sessions/${session_id}/wait?timeout_s=15`]);
  assert.equal(existsSync(join(f.home, 'vapid.json')), false);
});

test('unsubscribe stops delivery and a 404 or 410 prunes the expired subscription', async (t) => {
  const f = await fixture(t);
  const client = device();
  const { id } = await f.sub(client);
  assert.deepEqual(await f.unsub(id), { removed: true });
  assert.deepEqual(await f.unsub(id), { removed: false });
  await f.approval();
  await expectRequests(f.requests, 0);

  f.codes.set(f.path, 410);
  f.codes.set('/second', 404);
  await f.sub(client);
  await f.sub(client, f.origin + '/second');
  await f.approval();
  await expectRequests(f.requests, 2);
  assert.deepEqual(await f.list(), { subscriptions: [] });
  await f.approval();
  await expectRequests(f.requests, 2);
});

test('push refuses unlisted endpoints and malformed browser keys without echoing them', async (t) => {
  const f = await fixture(t);
  const { keys } = device();
  for (const endpoint of [
    'https://example.invalid/device', 'http://fcm.googleapis.com/device', 'https://fcm.googleapis.com:4430/device',
    'https://fcm.googleapis.com.example.invalid/device', 'https://example.invalid/?fcm.googleapis.com',
    'https://fcm.googleapis.com@127.0.0.1/device', 'https://credential@fcm.googleapis.com/device',
    'https://fcm.googleapis.com/device#', 'https://notnotify.windows.com/device', f.origin + '/unlisted',
  ]) {
    const response = await f.call('POST', '/v1/push/subscriptions', { endpoint, keys });
    assert.equal(response.status, 400, response.body);
    assert.equal(JSON.parse(response.body).error.field, 'endpoint');
    assert.equal(response.body.includes(endpoint), false);
  }
  const invalidPoint = Buffer.alloc(65, 0);
  invalidPoint[0] = 4;
  for (const [field, invalid] of [['p256dh', invalidPoint.toString('base64url')], ['auth', keys.auth + '=']]) {
    const response = await f.call('POST', '/v1/push/subscriptions', { endpoint: f.endpoint, keys: { ...keys, [field]: invalid } });
    assert.equal(response.status, 400, response.body);
    assert.equal(JSON.parse(response.body).error.field, `keys.${field}`);
    assert.equal(response.body.includes(invalid), false);
  }
  assert.deepEqual(await f.list(), { subscriptions: [] });
  assert.equal(existsSync(join(f.home, 'vapid.json')), false);
  assert.equal(f.requests.length, 0);
  for (const hostname of ['web.push.apple.com', 'fcm.googleapis.com', 'updates.push.services.mozilla.com', 'wns2-fixture.notify.windows.com']) {
    const { id, origin } = await f.sub({ keys }, `https://${hostname}/device`);
    assert.equal(origin, `https://${hostname}`);
    await f.unsub(id);
  }
  assert.equal(f.requests.length, 0);
});

test('an expired response cannot remove a subscription refreshed during delivery', async (t) => {
  const f = await fixture(t);
  const { promise, resolve } = Promise.withResolvers();
  t.after(() => resolve(410));
  f.codes.set(f.path, promise);
  const { id } = await f.sub(device());
  const peer = createPush({ home: f.home, config: { extra_endpoints: [f.endpoint] }, hub: new EventEmitter() });
  t.after(() => peer.close());
  const delivery = peer.test();
  await expectRequests(f.requests, 1);
  const refreshed = device();
  assert.equal((await f.sub(refreshed)).id, id);
  resolve(410);
  assert.deepEqual(await delivery, { sent: 0, removed: 0, failed: 1 });
  f.codes.delete(f.path);
  assert.deepEqual(await f.ping(), { sent: 1, removed: 0, failed: 0 });
  assert.equal(decrypt(f.requests[1].body, refreshed), '{"type":"test"}');
});

test('push storage and config refusals keep private contents out of API errors', async (t) => {
  const invalidSubject = 'fixture-non-url';
  const f = await fixture(t);
  const stored = 'fixture-invalid-key-file';
  const file = join(f.home, 'vapid.json');
  writeFileSync(file, stored);
  const key = await f.call('GET', '/v1/push/key');
  assert.equal(key.status, 500);
  assert.equal(JSON.parse(key.body).error.code, 'push_storage_error');
  assert.equal(key.body.includes(stored), false);
  rmSync(file);
  await f.sub(device());
  const configFile = join(f.home, 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  config.push.subject = invalidSubject;
  writeFileSync(configFile, JSON.stringify(config));
  await f.restart();
  const delivery = await f.call('POST', '/v1/push/test');
  assert.equal(delivery.status, 500);
  assert.equal(JSON.parse(delivery.body).error.code, 'bad_push_config');
  assert.equal(delivery.body.includes(invalidSubject), false);
  assert.equal(f.requests.length, 0);
});

test('push state refuses symbolic links without changing their targets and repairs regular file modes', async (t) => {
  const f = await fixture(t);
  const target = join(f.home, 'unrelated.json');
  writeFileSync(target, '[]');
  const observed = [];
  for (const [fileName, route] of [['vapid.json', '/v1/push/key'], ['push-subscriptions.json', '/v1/push/subscriptions']]) {
    const stateFile = join(f.home, fileName);
    chmodSync(target, 0o644);
    symlinkSync(target, stateFile);
    const response = await f.call('GET', route);
    observed.push([fileName, (statSync(target).mode & 0o777).toString(8), response.status]);
    if (response.status === 500) assert.equal(JSON.parse(response.body).error.code, 'push_storage_error');
    rmSync(stateFile);
  }
  assert.deepEqual(observed, [['vapid.json', '644', 500], ['push-subscriptions.json', '644', 500]]);
  await f.sub(device());
  for (const fileName of ['vapid.json', 'push-subscriptions.json']) chmodSync(join(f.home, fileName), 0o644);
  await f.restart();
  await f.key();
  await f.list();
  for (const fileName of ['vapid.json', 'push-subscriptions.json']) {
    assert.equal(statSync(join(f.home, fileName)).mode & 0o777, 0o600);
  }
});

test('a second push instance sees removal before starting another delivery', async (t) => {
  const f = await fixture(t);
  const sub = await f.sub(device());
  const peer = createPush({ home: f.home, config: { extra_endpoints: [f.endpoint] }, hub: new EventEmitter() });
  t.after(() => peer.close());
  assert.deepEqual(peer.list(), { subscriptions: [sub] });
  assert.deepEqual(await f.unsub(sub.id), { removed: true });
  assert.deepEqual(await peer.test(), { sent: 0, removed: 0, failed: 0 });
  assert.deepEqual(peer.list(), { subscriptions: [] });
  assert.equal(f.requests.length, 0);
});

test('a busy push store refuses a competing writer and permits a later retry', async (t) => {
  const f = await fixture(t);
  const client = device();
  const sub = await f.sub(client);
  const lock = join(f.home, 'push-subscriptions.lock');
  mkdirSync(lock);
  const response = await f.call('DELETE', `/v1/push/subscriptions/${sub.id}`);
  assert.equal(response.status, 503, response.body);
  assert.equal(JSON.parse(response.body).error.code, 'push_storage_busy');
  assert.deepEqual(await f.list(), { subscriptions: [sub] });
  rmSync(lock, { recursive: true });
  assert.deepEqual(await f.unsub(sub.id), { removed: true });
});

test('browser registration IDs survive retry and cannot overwrite another endpoint', async (t) => {
  const f = await fixture(t);
  const client = device();
  const registration_id = 'push_0123456789abcdef0123456789abcdef';
  const body = { endpoint: f.endpoint, keys: client.keys, registration_id };
  const post = (input) => f.call('POST', '/v1/push/subscriptions', input);
  assert.equal(JSON.parse((await post(body)).body).id, registration_id);
  assert.equal(JSON.parse((await post(body)).body).id, registration_id);
  const bad = await post({ ...body, registration_id: '../invalid' });
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(bad.body).error.field, 'registration_id');
  const clash = await post({ ...body, endpoint: f.origin + '/second' });
  assert.equal(clash.status, 409);
  assert.equal(JSON.parse(clash.body).error.code, 'push_registration_id_in_use');
  assert.deepEqual(await f.list(), { subscriptions: [{ id: registration_id, origin: f.origin, name: null }] });
  assert.deepEqual(await f.unsub(registration_id), { removed: true });
});

test('a bad VAPID contact cannot register a browser subscription', async (t) => {
  const f = await fixture(t, { subject: 'fixture-invalid-contact' });
  const response = await f.call('POST', '/v1/push/subscriptions', { endpoint: f.endpoint, keys: device().keys });
  const key = await f.call('GET', '/v1/push/key');
  for (const refusal of [response, key]) {
    assert.equal(refusal.status, 500, refusal.body);
    assert.equal(JSON.parse(refusal.body).error.code, 'bad_push_config');
    assert.equal(refusal.body.includes('fixture-invalid-contact'), false);
  }
  assert.equal(existsSync(join(f.home, 'vapid.json')), false);
  assert.deepEqual(await f.list(), { subscriptions: [] });
  assert.equal(f.requests.length, 0);
});

test('push.test describes HTTP acceptance consistently on generated surfaces', async (t) => {
  const f = await fixture(t);
  const summary = /count push-service responses/;
  assert.match((await f.ok('GET', '/openapi.json')).paths['/v1/push/test'].post.summary, summary);
  assert.match((await f.call('GET', '/llms.txt')).body, summary);
  const input = new PassThrough(), output = new PassThrough();
  serveMcp(input, output);
  const reply = once(output, 'data');
  input.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
  const { result: { tools } } = JSON.parse((await reply)[0]);
  assert.match(tools.find((tool) => tool.name === 'cortex_push_test').description, summary);
});

test('push delivery does not follow redirects or delete on other failures', async (t) => {
  const f = await fixture(t);
  f.codes.set(f.path, 307);
  await f.sub(device());
  assert.deepEqual(await f.ping(), { sent: 0, removed: 0, failed: 1 });
  assert.deepEqual(f.requests.map((r) => r.url), [f.path]);
  assert.equal((await f.list()).subscriptions.length, 1);
});

test('push operations use bearer auth and appear in the HTTP, MCP and CLI surfaces', async (t) => {
  const f = await fixture(t);
  const operations = [
    ['push.key', 'GET', '/v1/push/key'], ['push.subscribe', 'POST', '/v1/push/subscriptions'],
    ['push.list', 'GET', '/v1/push/subscriptions'], ['push.unsubscribe', 'DELETE', '/v1/push/subscriptions/{id}'],
    ['push.test', 'POST', '/v1/push/test'],
  ];
  const { paths } = await f.ok('GET', '/openapi.json');
  const llms = (await f.call('GET', '/llms.txt')).body;
  const input = new PassThrough(), output = new PassThrough();
  serveMcp(input, output);
  const reply = once(output, 'data');
  input.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
  const { result: { tools } } = JSON.parse((await reply)[0]);
  for (const [name, method, path] of operations) {
    assert.equal((await f.call(method, path.replace('{id}', 'fixture'), undefined, false)).status, 401);
    assert.equal(paths[path]?.[method.toLowerCase()]?.operationId, name);
    assert.ok(llms.includes(`### ${name}`));
    assert.ok(tools.some((tool) => tool.name === 'cortex_' + name.replace('.', '_')));
  }
  const schemaKeys = paths['/v1/push/subscriptions'].post.requestBody.content['application/json'].schema.properties.keys;
  const toolKeys = tools.find((tool) => tool.name === 'cortex_push_subscribe').inputSchema.properties.keys;
  assert.deepEqual(schemaKeys, toolKeys);
  assert.deepEqual(schemaKeys.required, ['p256dh', 'auth']);
  // An async runner leaves the loopback server free to answer the CLI.
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'call', 'push.subscribe', '--endpoint', f.endpoint,
    '--keys', JSON.stringify(device().keys)], { env: { ...process.env, CORTEX_HOST_URL: f.base, CORTEX_HOST_TOKEN: '' } });
  assert.equal(JSON.parse(stdout).origin, f.origin);
  assert.equal(JSON.parse(execFileSync(process.execPath, [cli, 'ops'], { encoding: 'utf8' }))
    .filter((op) => op.name.startsWith('push.')).length, operations.length);
});


function globals(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, name, before);
      else delete globalThis[name];
    });
  }
}

function fakeDatabase(value) {
  const db = {
    close() {},
    transaction() {
      const tx = {
        objectStore: () => ({
          get: () => request(structuredClone(value)),
          put: (v) => { value = structuredClone(v); return request(); },
          delete: () => { value = undefined; return request(); },
        }),
      };
      const request = (result) => {
        queueMicrotask(() => tx.oncomplete());
        return { result };
      };
      return tx;
    },
  };
  return { open() {
    const request = { result: db };
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
}

test('the worker shows fixed notification text and sends only explicit allow or deny to the host', async (t) => {
  const listeners = new Map(), notifications = [], opened = [], requests = [];
  const worker = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    registration: { showNotification: async (title, options) => notifications.push({ title, options }) },
    location: new URL('https://example.invalid/sw.js'),
    clients: { matchAll: async () => [], openWindow: async (url) => opened.push(url) },
    Notification: { maxActions: 2 },
  };
  globals(t, { self: worker, indexedDB: fakeDatabase() });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    return { ok: requests.length !== 2 };
  });
  const { writePushState } = await import('../web/push-state.js');
  await import('../web/sw.js');
  const data = { type: 'approval_waiting', session_id: 'ses_0123456789ab', permission_id: 'perm_abcdef123456' };
  const dispatch = async (type, init) => {
    let work;
    listeners.get(type)({ ...init, waitUntil: (promise) => { work = promise; } });
    await work;
  };
  const click = (action, data = notifications[0]?.options.data) =>
    dispatch('notificationclick', { action, notification: { data, close() {} } });
  await dispatch('push', { data: { json: () => data } });
  assert.equal(notifications.length, 0, 'no local opt-in');
  for (const phase of ['enabling', 'removing']) {
    await writePushState({ id: 'push_fixture', phase });
    await dispatch('push', { data: { json: () => data } });
    await dispatch('push', { data: { json: () => ({ type: 'test' }) } });
    assert.equal(notifications.length, 0, phase);
  }
  const active = { id: 'push_fixture', token: 'fixture-host-token', directAllow: true };
  await writePushState(active);
  await dispatch('push', { data: { json: () => data } });
  const shown = notifications[0];
  assert.equal(shown.title, 'Approval waiting');
  assert.equal(shown.options.body, undefined);
  assert.deepEqual(shown.options.actions, [{ action: 'allow', title: 'Allow' }, { action: 'deny', title: 'Deny' }]);
  worker.Notification.maxActions = 0;
  await dispatch('push', { data: { json: () => data } });
  assert.deepEqual(notifications[1].options.actions, []);
  await dispatch('push', { data: { json: () => ({ type: 'test' }) } });
  assert.equal(notifications[2].title, 'Cortex test notification');
  await dispatch('push', { data: { json: () => ({ ...data, permission_id: '../sessions' }) } });
  assert.equal(notifications.length, 3);

  await click('');
  await click('allow');
  await click('deny'); // A refused/stale action opens the session.
  assert.deepEqual(requests, ['allow', 'deny'].map((decision) => ({
    url: '/v1/permissions/perm_abcdef123456', method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer fixture-host-token', 'content-type': 'application/json' },
    body: JSON.stringify({ decision }),
  })));
  assert.deepEqual(opened, Array(2).fill('https://example.invalid/#/s/ses_0123456789ab'));
  const review = 'https://example.invalid/#/approval/ses_0123456789ab/perm_abcdef123456';
  await writePushState({ ...active, directAllow: false });
  await click('allow'); // A previously displayed Allow cannot bypass the revised setting.
  await writePushState({ ...active, id: 'push_replacement' });
  await click('allow'); // A notification from the previous subscription cannot authorize the new one.
  await writePushState(null);
  await click('allow');
  assert.equal(requests.length, 2);
  assert.deepEqual(opened.slice(2), [review, review, review]);
});

test('Allow opens the exact approval by default without sending a decision', async (t) => {
  const data = { type: 'approval_waiting', session_id: 'ses_0123456789ab', permission_id: 'perm_abcdef123456' };
  const listeners = new Map(), shown = [], requests = [], opened = [];
  const worker = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    registration: { showNotification: async (_title, options) => shown.push(options) },
    location: new URL('https://example.invalid/sw.js'),
    clients: { matchAll: async () => [], openWindow: async (url) => opened.push(url) },
  };
  globals(t, { self: worker, indexedDB: fakeDatabase({ id: 'push_fixture', token: 'fixture-host-token' }) });
  t.mock.method(globalThis, 'fetch', async (...args) => { requests.push(args); return { ok: true }; });
  await import('../web/sw.js?review');
  const dispatch = async (type, init) => {
    let work;
    listeners.get(type)({ ...init, waitUntil: (promise) => { work = promise; } });
    await work;
  };
  await dispatch('push', { data: { json: () => data } });
  await dispatch('notificationclick', { action: 'allow', notification: { data: shown[0].data, close() {} } });
  assert.equal(requests.length, 0);
  assert.deepEqual(opened, ['https://example.invalid/#/approval/ses_0123456789ab/perm_abcdef123456']);
});

const element = (tag, attrs, ...children) => ({
  tag, attrs, children, append(...items) { this.children.push(...items); },
});

test('the installed web app subscribes by choice and clears the worker token when turned off', async (t) => {
  const { pushSettings } = await import('../web/push-settings.js');
  const { readPushState } = await import('../web/push-state.js');
  const client = device();
  const calls = [];
  let current;
  let simulateOffline = true;
  const endpoint = 'https://example.invalid/push-fixture';
  let registrationId;
  const subscription = {
    endpoint,
    toJSON: () => ({ endpoint, keys: client.keys }),
    unsubscribe: async () => { current = undefined; return true; },
  };
  const registration = { pushManager: {
    subscribe: async (opts) => {
      assert.deepEqual(opts, { userVisibleOnly: true, applicationServerKey: Uint8Array.from(client.publicKey) });
      return (current = subscription);
    },
    getSubscription: async () => current,
  } };
  const ready = Promise.resolve(registration);
  const window = { isSecureContext: true, PushManager: {}, Notification: {}, indexedDB: true };
  globals(t, { window, navigator: { serviceWorker: { ready }, locks: browserLocks() }, matchMedia: () => ({ matches: true }),
    Notification: { permission: 'granted' }, indexedDB: fakeDatabase() });
  const api = async (...args) => {
    calls.push(args);
    switch (args[0]) {
      case 'GET': return { public_key: client.keys.p256dh };
      case 'POST':
        registrationId = args[2].registration_id;
        assert.match(registrationId, /^push_[a-f0-9]{32}$/);
        assert.deepEqual(await readPushState(), {
          id: registrationId, phase: 'enabling', endpoint,
          credential: createHash('sha256').update('fixture-host-token').digest('hex'),
        });
        return { id: registrationId };
      case 'DELETE':
        assert.deepEqual(await readPushState(), { id: registrationId, phase: 'removing', endpoint });
        assert.equal(args[3], 'fixture-host-token');
        if (simulateOffline) throw new Error('Offline');
        return { removed: true };
    }
  };
  const section = pushSettings({ h: element, api, token: 'fixture-host-token', worker: ready });
  const [label, status] = section.children;
  const [toggle, title] = label.children;
  assert.equal(title, 'Notify me when an approval is waiting');
  assert.equal(toggle.attrs.role, 'switch');
  await sleep(0);
  assert.deepEqual(calls, [['GET', '/v1/push/key']]);
  assert.equal(toggle.checked, false);
  assert.equal(await readPushState(), undefined);

  await toggle.attrs.onchange();
  assert.equal(toggle.checked, true);
  assert.deepEqual(await readPushState(), { id: registrationId, endpoint, token: 'fixture-host-token' });
  assert.deepEqual(calls[1], ['POST', '/v1/push/subscriptions', { ...subscription.toJSON(), registration_id: registrationId }]);
  const [direct] = section.children[2].children;
  assert.equal(direct.checked, false);
  direct.checked = true;
  await direct.attrs.onchange();
  assert.equal((await readPushState()).directAllow, true);

  await toggle.attrs.onchange();
  assert.deepEqual(await readPushState(), { id: registrationId, endpoint, phase: 'removing' });
  assert.equal(current, undefined);
  assert.equal(toggle.checked, false);
  assert.match(status.textContent, /try again/);
  simulateOffline = false;
  await section.children[3].attrs.onclick();
  assert.equal(await readPushState(), undefined);
  assert.equal(toggle.checked, false);
});

function browserLocks() {
  let queue = Promise.resolve();
  return { request(name, action) {
    assert.equal(name, 'cortex-push-settings');
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  } };
}

function settingsFixture(t, saved, initial, ids = []) {
  const client = device();
  const subscriptions = new Map(ids.map((id) => [id, initial]));
  let current = initial, nextId = ids.length;
  const registration = { pushManager: {
    async getSubscription() { return current; },
    async subscribe() {
      if (!current) {
        const endpoint = `https://example.invalid/browser-${nextId + 1}`;
        current = { endpoint, toJSON: () => ({ endpoint, keys: client.keys }),
          async unsubscribe() { current = undefined; return true; } };
      }
      return current;
    },
  } };
  const worker = Promise.resolve(registration);
  const calls = [];
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === '/v1/push/key') return { public_key: client.keys.p256dh };
    if (method === 'GET') return { subscriptions: [...subscriptions.keys()].map((id) => ({ id })) };
    if (method === 'DELETE') return { removed: subscriptions.delete(path.split('/').at(-1)) };
    const existing = [...subscriptions].find(([, sub]) => sub.endpoint === body.endpoint);
    if (existing) return { id: existing[0] };
    nextId++;
    const id = body.registration_id || `push_fixture_${nextId}`;
    subscriptions.set(id, current);
    return { id };
  };
  globals(t, { window: { isSecureContext: true, PushManager: {}, Notification: {}, indexedDB: true },
    navigator: { serviceWorker: { ready: worker, getRegistration: () => worker }, locks: browserLocks() },
    matchMedia: () => ({ matches: true }), Notification: { permission: 'granted' }, indexedDB: fakeDatabase(saved) });
  return { api, calls, subscriptions, worker, current: () => current, token: 'fixture-host-token' };
}

async function settingsView({ api, worker, token }) {
  const { pushSettings } = await import('../web/push-settings.js');
  const section = pushSettings({ h: element, api, token, worker });
  const [label, status] = section.children;
  for (let i = 0; i < 100 && status.textContent === 'Updating notifications…'; i++) await sleep(5);
  assert.notEqual(status.textContent, 'Updating notifications…');
  return { toggle: label.children[0], status, section };
}

test('an untracked browser subscription is discarded on startup without opting in', async (t) => {
  const endpoint = 'https://example.invalid/leftover';
  let unsubscribed = false;
  const f = settingsFixture(t, undefined, { endpoint, async unsubscribe() { unsubscribed = true; return true; } }, ['push_old']);
  const { toggle } = await settingsView(f);
  assert.equal(toggle.checked, false);
  assert.equal(unsubscribed, true);
  assert.equal(f.calls.some(({ method }) => method === 'POST'), false);
});

test('settings recover after the host saves the subscription but its response is lost', async (t) => {
  const f = settingsFixture(t);
  const { readPushState } = await import('../web/push-state.js');
  const page = await settingsView({ ...f, api: async (...args) => {
    const result = await f.api(...args);
    if (args[0] === 'POST') throw new Error('Response lost');
    return result;
  } });
  await page.toggle.attrs.onchange();
  assert.equal(page.toggle.checked, false);
  assert.equal(f.subscriptions.size, 1);
  assert.equal((await readPushState()).phase, 'enabling');
  assert.equal((await readPushState()).token, undefined);
  const browser = f.current();
  const id = [...f.subscriptions.keys()][0];
  const reloaded = await settingsView(f);
  assert.equal(reloaded.toggle.checked, true);
  assert.equal(f.current(), browser);
  assert.deepEqual([...f.subscriptions.keys()], [id]);
  assert.equal((await readPushState()).id, id);
  assert.equal(f.calls.filter(({ method }) => method === 'POST').length, 1);
  assert.ok(f.calls.some(({ method, path }) => method === 'GET' && path === '/v1/push/subscriptions'));
  await reloaded.toggle.attrs.onchange();
  assert.equal(f.subscriptions.size, 0);
});

test('settings clean up the known host ID when an interrupted enrollment loses its browser subscription', async (t) => {
  const f = settingsFixture(t);
  const page = await settingsView({ ...f, api: async (...args) => {
    const result = await f.api(...args);
    if (args[0] === 'POST') throw new Error('Response lost');
    return result;
  } });
  await page.toggle.attrs.onchange();
  assert.equal(f.subscriptions.size, 1);
  await f.current().unsubscribe();
  const reloaded = await settingsView(f);
  assert.equal(reloaded.toggle.checked, false);
  assert.match(reloaded.status.textContent, /subscription is gone/);
  assert.equal(f.subscriptions.size, 0);
  assert.equal(f.calls.filter(({ method }) => method === 'POST').length, 1);
});

test('settings surface a bad VAPID contact and leave notifications off', async (t) => {
  const f = settingsFixture(t);
  const refusal = Object.assign(new Error('The VAPID contact is invalid.'), {
    status: 500, code: 'bad_push_config', fix: 'Set push.subject in the host config.',
  });
  const { readPushState } = await import('../web/push-state.js');
  const view = await settingsView({ ...f, api: async (...args) => {
    if (args[0] === 'POST') throw refusal; // The configuration can also have changed since loading the key.
    return f.api(...args);
  } });
  await view.toggle.attrs.onchange();
  assert.equal(view.toggle.checked, false);
  assert.match(view.status.textContent, /VAPID contact is invalid.*push.subject/);
  assert.equal(f.current(), undefined);
  assert.equal(await readPushState(), undefined);

  const onLoad = await settingsView({ ...f, api: async () => { throw refusal; } });
  assert.equal(onLoad.toggle.disabled, true);
  assert.equal(onLoad.toggle.checked, false);
  assert.match(onLoad.status.textContent, /VAPID contact is invalid.*push.subject/);
  assert.equal(f.current(), undefined);
});

test('a stale settings window cannot delete a replacement browser subscription', async (t) => {
  const f = settingsFixture(t);
  const channels = [], messages = [];
  globalThis.window.BroadcastChannel = class {
    constructor() { channels.push(this); }
    postMessage() { messages.push(this); }
  };
  const first = await settingsView(f);
  await first.toggle.attrs.onchange();
  const second = await settingsView(f);
  assert.equal(second.toggle.checked, true);
  await first.toggle.attrs.onchange();
  await first.toggle.attrs.onchange();
  assert.equal(f.subscriptions.size, 1);
  const replacement = f.current();
  await second.toggle.attrs.onchange();
  assert.equal(f.current(), replacement);
  assert.equal(second.toggle.checked, true);
  await second.toggle.attrs.onchange();
  assert.equal(f.current(), undefined);
  assert.deepEqual([...f.subscriptions.keys()], []);
  assert.ok(messages.includes(channels[1]));
  channels[0].onmessage();
  for (let i = 0; i < 100 && first.toggle.checked; i++) await sleep(5);
  assert.equal(first.toggle.checked, false);
});

test('settings detect an expired host subscription and require an explicit re-enable', async (t) => {
  const f = settingsFixture(t);
  const first = await settingsView(f);
  await first.toggle.attrs.onchange();
  f.subscriptions.clear(); // Host removal or a push-service 410.
  const reloaded = await settingsView(f);
  assert.equal(reloaded.toggle.checked, false);
  assert.match(reloaded.status.textContent, /no longer|gone/);
  assert.equal(f.current(), undefined);
  assert.deepEqual([...f.subscriptions], []);
  await reloaded.toggle.attrs.onchange();
  assert.equal(f.subscriptions.size, 1);
});

test('regular hidden tabs offer Alerts and fall back to the existing approval notification', async () => {
  const dom = (tag, label) => ({ tag, label, nodeType: 1, children: [], handlers: {},
    classList: { add() {}, toggle() {} },
    addEventListener(name, f) { this.handlers[name] = f; }, setAttribute() {},
    append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; } });
  const app = dom('app'), alerts = [];
  let pushActive = false;
  class Notification {
    static permission = 'default';
    static async requestPermission() { return this.permission = 'granted'; }
    constructor(title, options) { alerts.push({ title, ...options }); }
  }
  const document = { getElementById: () => app, createElement: dom, createTextNode: (text) => dom('#', text),
    documentElement: { dataset: {} }, hidden: true };
  const fixture = { document, window: { Notification }, Notification, navigator: {},
    location: new URL('https://example.invalid/'), matchMedia: () => ({ matches: true }), addEventListener() {},
    localStorage: { getItem: () => 'fixture-host-token' }, setTimeout: () => 0, clearTimeout() {},
    fetch: async (path) => ({ ok: true, json: async () => ({
      '/v1/sessions': { sessions: [] }, '/v1/permissions': { permissions: [] },
    }[path] || {}) }),
    loadSettings: async () => ({ pushSettings: () => null, pushActive: async () => pushActive }),
  };
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
    .replaceAll("import('./push-settings.js')", 'loadSettings()')
    .replace(/open\(\);\s*$/, 'follow = (_path, deliver) => { globalThis.deliver = deliver; }; boot();');
  await runInNewContext(source, fixture);
  const header = app.children[0].children[0];
  const button = header.children.find((node) => node.children.some((child) => child.label === 'Alerts'));
  assert.ok(button);
  await button.handlers.click();
  const event = { type: 'permission.requested', data: { title: 'Fixture action' } };
  fixture.deliver(event);
  await sleep(0);
  assert.deepEqual(alerts, [{ title: 'An agent needs you', body: 'Fixture action' }]);
  pushActive = true;
  fixture.deliver(event);
  await sleep(0);
  assert.equal(alerts.length, 1, 'active push suppresses the tab alert');
  pushActive = false;
  document.hidden = false;
  fixture.deliver(event);
  await sleep(0);
  assert.equal(alerts.length, 1, 'a visible tab has no tab alert');
  document.hidden = true;
  const grantedHeader = app.children[0].children[0];
  const grantedButton = grantedHeader.children.find((node) => node.children.some((child) => child.label === 'Alerts'));
  assert.ok(grantedButton, 'the Alerts setting remains available with browser permission granted');
  await grantedButton.handlers.click();
  fixture.deliver(event);
  await sleep(0);
  assert.equal(alerts.length, 1, 'browser permission alone does not enable tab alerts');
});

test('the browser explains when notifications need HTTPS, installation or Web Push support', async (t) => {
  const { pushSettings } = await import('../web/push-settings.js');
  const window = { isSecureContext: false };
  globals(t, { window, navigator: { serviceWorker: {} }, matchMedia: () => ({ matches: false }) });
  const reason = () => pushSettings({ h: element }).children[0].children[0];
  assert.match(reason(), /HTTPS/);
  window.isSecureContext = true;
  assert.match(reason(), /Install Cortex/);
  globalThis.matchMedia = () => ({ matches: true });
  assert.match(reason(), /does not support Web Push/);
});

test('VAPID contact rejects a mailto without a mailbox and a non-absolute HTTPS form', async (t) => {
  const f = await fixture(t);
  const configFile = join(f.home, 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  for (const subject of ['mailto:notifications', 'mailto:user%40', 'https:/example.invalid']) {
    config.push.subject = subject;
    writeFileSync(configFile, JSON.stringify(config));
    await f.restart();
    for (const [method, route, body] of [
      ['GET', '/v1/push/key'],
      ['POST', '/v1/push/subscriptions', { endpoint: f.endpoint, keys: device().keys }],
    ]) {
      const result = await f.call(method, route, body);
      assert.equal(result.status, 500, subject);
      assert.equal(JSON.parse(result.body).error.code, 'bad_push_config');
      assert.equal(result.body.includes(subject), false);
    }
  }
  assert.equal(existsSync(join(f.home, 'vapid.json')), false);
});

test('expiration cleanup retries a briefly busy push store', async (t) => {
  const f = await fixture(t);
  const sub = await f.sub(device());
  let respond;
  f.codes.set(f.path, new Promise((resolve) => { respond = resolve; }));
  const result = f.ping();
  await expectRequests(f.requests, 1);
  const lock = join(f.home, 'push-subscriptions.lock');
  mkdirSync(lock);
  try {
    respond(410);
    await sleep(65);
    assert.deepEqual(await f.list(), { subscriptions: [sub] });
  } finally { rmSync(lock, { recursive: true }); }
  assert.deepEqual(await result, { sent: 0, removed: 1, failed: 0 });
  assert.deepEqual(await f.list(), { subscriptions: [] });
});

test('push lists only subscriptions eligible under the current endpoint configuration', async (t) => {
  const f = await fixture(t);
  const { id } = await f.sub(device());
  const configFile = join(f.home, 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  config.push.extra_endpoints = [];
  writeFileSync(configFile, JSON.stringify(config));
  await f.restart();
  assert.deepEqual(await f.list(), { subscriptions: [{ id, origin: f.origin, name: 'Phone', eligible: false }] });
  assert.deepEqual(await f.ping(), { sent: 0, removed: 0, failed: 0 });
  assert.deepEqual(await f.unsub(id), { removed: true });
  assert.equal(f.requests.length, 0);
});

test('a peer push store reflects the current paired-device lifecycle', async (t) => {
  const f = await fixture(t);
  const identity = { scopes: ['read', 'approve', 'control', 'admin'] };
  const devices = new Devices(f.home, f.token, () => {});
  const peerDevices = new Devices(f.home, f.token, () => {});
  const peer = createPush({ home: f.home, config: { extra_endpoints: [f.endpoint] }, hub: new EventEmitter(),
    deviceActive: (id) => peerDevices.active(id) });
  t.after(() => peer.close());
  const { code } = devices.pair({ scopes: ['read', 'approve'], ttl_s: 600 }, { base: f.base, identity });
  const paired = devices.claim({ code });
  const sub = peer.subscribe({ endpoint: f.endpoint, keys: device().keys }, paired.id);
  assert.deepEqual(peer.list(), { subscriptions: [sub] });
  const observer = new Devices(f.home, f.token, () => {});
  const cached = observer.authenticate(paired.token);
  assert.ok(cached);
  devices.revoke(paired.id);
  assert.equal(observer.active(paired.id), false);
  assert.deepEqual(peer.list(), { subscriptions: [] });
  // Activity from a previously authenticated request can finish after revocation.
  cached.last_seen_at = new Date(0).toISOString();
  observer.seen(cached);
  assert.equal(peerDevices.active(paired.id), false);
  assert.equal(observer.authenticate(paired.token), null);
  assert.deepEqual(await peer.test(), { sent: 0, removed: 0, failed: 0 });
  assert.equal(f.requests.length, 0);
});

test('push storage requires a private host directory', async (t) => {
  const f = await fixture(t);
  chmodSync(f.home, 0o750);
  try {
    const response = await f.call('GET', '/v1/push/key');
    assert.equal(response.status, 500);
    assert.equal(JSON.parse(response.body).error.code, 'push_storage_error');
    assert.equal(existsSync(join(f.home, 'vapid.json')), false);
  } finally { chmodSync(f.home, 0o700); }
  // A sticky bit makes an ancestor acceptable, never the push directory itself.
  chmodSync(f.home, 0o1777);
  try {
    const response = await f.call('GET', '/v1/push/key');
    assert.equal(response.status, 500);
    assert.equal(JSON.parse(response.body).error.code, 'push_storage_error');
    assert.equal(existsSync(join(f.home, 'vapid.json')), false);
  } finally { chmodSync(f.home, 0o700); }
  await f.key();
});

test('push works in a private host directory beneath an owner-primary-group parent', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'cortex-push-parent-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  chownSync(parent, process.geteuid(), process.getegid());
  chmodSync(parent, 0o775);
  const home = join(parent, 'host');
  mkdirSync(home, { mode: 0o700 });
  const push = createPush({ home, hub: new EventEmitter() });
  t.after(() => push.close());
  assert.ok(push.key().public_key);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, 'vapid.json')).mode & 0o777, 0o600);

  chmodSync(parent, 0o777);
  assert.throws(() => push.key(), { code: 'push_storage_error' });
});

test('the notifications section states when a push directory parent may be group-writable', () => {
  const sentences = [
    'Every ancestor of the push directory is checked.',
    'A non-sticky group-writable ancestor is accepted only when it is owned by the host account, its group is the effective group of the host process, and it is not world-writable, so members of that group are trusted.',
    'A sticky ancestor is accepted when it is owned by the host account or by root, without a group or world write check.',
    'The push directory itself must be owned by the host account and have no group or world permissions.',
  ];
  const retired = 'The host folder\u2019s parent may be group-writable when its group is the host account\u2019s primary group.';
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const readme = read('../../../README.md');
  const passages = [
    readme.split('## Notifications')[1].split('\n## ')[0],
    read('../../../docs/CLAIMS.md'),
    read('../../../site/index.html'),
    read('../../../site/index.md'),
    read('../src/docs.js'),
    read('../../../site/llms.txt'),
    read('../../../site/cortex-host.llms.txt'),
  ];
  for (const passage of passages) {
    for (const sentence of sentences) assert.equal(passage.includes(sentence), true, sentence);
    assert.equal(passage.includes(retired), false);
  }
  assert.equal(passages[0].includes('protected from writes by untrusted local accounts'), false);
});

test('a credential cap counts every stored subscription and refuses the ninth', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cortex-push-cap-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const urls = Array.from({ length: 10 }, (_, i) => `http://127.0.0.1:9/push-${i}`);
  const { keys } = device();
  const opened = [];
  const open = (extra_endpoints) => {
    const push = createPush({ home, config: { extra_endpoints }, hub: new EventEmitter(), deviceActive: () => true });
    opened.push(push);
    return push;
  };
  t.after(() => { for (const push of opened) push.close(); });
  const stored = () => JSON.parse(readFileSync(join(home, 'push-subscriptions.json'), 'utf8'))
    .filter((row) => row.device_id === 'cred');
  const first = open(urls.slice(0, 8));
  for (let i = 0; i < 8; i++) first.subscribe({ endpoint: urls[i], keys }, 'cred');
  assert.equal(stored().length, 8);
  assert.throws(() => first.subscribe({ endpoint: urls[8], keys }, 'cred'), { code: 'bad_field', field: 'endpoint' });
  const hidden = open([]);
  const hiddenRows = hidden.list('cred').subscriptions;
  assert.equal(hiddenRows.length, 8);
  assert.deepEqual(hiddenRows.map((row) => row.eligible), Array(8).fill(false));
  assert.equal(stored().length, 8);
  const partial = open(urls.slice(8));
  let ninth = 'accepted';
  try { partial.subscribe({ endpoint: urls[8], keys }, 'cred'); }
  catch (err) { ninth = err.code; }
  try { partial.subscribe({ endpoint: urls[9], keys }, 'cred'); }
  catch { /* Both late enrollments are over the stored cap. */ }
  const restored = open(urls);
  assert.equal(ninth, 'push_subscription_limit');
  assert.notEqual(ninth, 'bad_field');
  assert.equal(stored().length, 8);
  assert.equal(restored.list('cred').subscriptions.length, 8);
});

test('a credential above eight stored rows cannot refresh until it returns to the limit', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cortex-push-over-'));
  chmodSync(home, 0o700);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { keys } = device();
  const allowed = Array.from({ length: 8 }, (_, i) => `http://127.0.0.1:9/kept-${i}`);
  const hiddenEndpoint = 'http://127.0.0.1:9/hidden-row';
  const otherEndpoint = 'http://127.0.0.1:9/other-credential';
  const row = (n, endpoint, device_id) => ({
    id: `push_${n.toString(16).padStart(12, '0')}`, endpoint, keys, name: null, revision: `rev_${n}`, device_id,
  });
  const stored = [
    ...allowed.map((endpoint, i) => row(i + 1, endpoint, 'cred')),
    row(9, hiddenEndpoint, 'cred'),
    row(10, otherEndpoint, 'other'),
  ];
  const file = join(home, 'push-subscriptions.json');
  writeFileSync(file, JSON.stringify(stored) + '\n', { mode: 0o600 });
  const before = readFileSync(file);
  const push = createPush({
    home, config: { extra_endpoints: allowed }, hub: new EventEmitter(), deviceActive: () => true,
  });
  t.after(() => push.close());
  assert.throws(() => push.subscribe({ endpoint: allowed[0], keys }, 'cred'), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'push_subscription_limit');
    assert.match(err.fix, /push\.list/);
    assert.match(err.fix, /push\.unsubscribe/);
    assert.match(err.fix, /not eligible/);
    return true;
  });
  assert.deepEqual(readFileSync(file), before);
  const listed = push.list('cred').subscriptions;
  assert.equal(listed.length, 9);
  assert.equal(listed.some((entry) => entry.id === stored[9].id), false);
  const hidden = listed.find((entry) => entry.id === stored[8].id);
  assert.equal(hidden.eligible, false);
  assert.equal(listed.filter((entry) => entry.eligible === false).length, 1);
  assert.deepEqual(push.unsubscribe(stored[8].id, 'cred'), { removed: true });
  const refreshed = push.subscribe({ endpoint: allowed[0], keys }, 'cred');
  assert.equal(refreshed.id, stored[0].id);
  const credRows = JSON.parse(readFileSync(file, 'utf8')).filter((entry) => entry.device_id === 'cred');
  assert.equal(credRows.length, 8);
  assert.equal(credRows.some((entry) => entry.endpoint === allowed[0]), true);
});

test('subscription limits reserve space across credentials and let existing registrations refresh', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cortex-push-limits-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const endpoints = Array.from({ length: 65 }, (_, i) => `http://127.0.0.1:8000/browser-${i}`);
  const push = createPush({ home, config: { extra_endpoints: endpoints }, hub: new EventEmitter(),
    deviceActive: () => true });
  t.after(() => push.close());
  const { keys } = device();
  const enroll = (i, credential) => push.subscribe({ endpoint: endpoints[i], keys }, credential);
  const first = enroll(0, 'device-0');
  for (let i = 1; i < 8; i++) enroll(i, 'device-0');
  assert.throws(() => enroll(8, 'device-0'), { status: 409, code: 'push_subscription_limit' });
  for (let i = 8; i < 64; i++) enroll(i, `device-${Math.floor(i / 8)}`);
  assert.throws(() => enroll(64, 'device-new'), { status: 409, code: 'push_subscription_limit' });
  assert.deepEqual(enroll(0, 'device-0'), first);
  assert.deepEqual(push.unsubscribe(first.id, 'device-0'), { removed: true });
  assert.ok(enroll(64, 'device-new').id);
});

test('push sends at most four requests at a time and throttles repeated tests', async (t) => {
  const f = await fixture(t);
  const endpoints = Array.from({ length: 6 }, (_, i) => `/browser-${i}`);
  const configFile = join(f.home, 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  config.push.extra_endpoints = endpoints.map((path) => f.origin + path);
  writeFileSync(configFile, JSON.stringify(config));
  await f.restart();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const client = device();
  for (const path of endpoints) {
    await f.sub(client, f.origin + path);
    f.codes.set(path, held);
  }
  const result = f.ping();
  try {
    await expectRequests(f.requests, 4);
    const repeat = await f.call('POST', '/v1/push/test');
    assert.equal(repeat.status, 429);
    assert.equal(JSON.parse(repeat.body).error.code, 'push_test_rate_limit');
    assert.equal(f.requests.length, 4);
  } finally { release(201); }
  assert.deepEqual(await result, { sent: 6, removed: 0, failed: 0 });
});

test('browser alert suppression requires a current host registration', async (t) => {
  const f = settingsFixture(t);
  const { pushActive } = await import('../web/push-settings.js');
  const page = await settingsView(f);
  await page.toggle.attrs.onchange();
  assert.equal(await pushActive(f.token, f.api), true);
  f.subscriptions.clear();
  assert.equal(await pushActive(f.token, f.api), false);
});

test('Retry notification setup reuses the same ID after a pre-registration connection failure', async (t) => {
  const f = settingsFixture(t);
  const attempts = [];
  const page = await settingsView({ ...f, api: async (...args) => {
    if (args[0] === 'POST') {
      attempts.push(args[2].registration_id);
      if (attempts.length === 1) throw new Error('Host unreachable');
    }
    return f.api(...args);
  } });
  await page.toggle.attrs.onchange();
  const browser = f.current();
  assert.equal(page.toggle.checked, false);
  assert.equal(f.subscriptions.size, 0);
  await page.section.children[3].attrs.onclick();
  assert.equal(page.toggle.checked, true);
  assert.equal(f.current(), browser);
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.deepEqual([...f.subscriptions.keys()], [attempts[0]]);
});

test('credential changes retire the worker enrollment and retry cleanup with the old token', async (t) => {
  const endpoint = 'https://example.invalid/old-browser';
  const id = 'push_0123456789abcdef0123456789abcdef';
  let browserRemoved = false, offline = true;
  const initial = { endpoint, async unsubscribe() { browserRemoved = true; return true; } };
  const f = settingsFixture(t, { id, endpoint, token: 'previous-token', directAllow: true }, initial, [id]);
  const { readPushSettingsState, readPushState, pushEnabled } = await import('../web/push-state.js');
  const { resetPushSettings } = await import('../web/push-settings.js');
  const api = async (...args) => {
    if (args[0] === 'DELETE') {
      assert.equal(args[3], 'previous-token');
      assert.equal(pushEnabled(await readPushState()), false);
      assert.equal((await readPushState()).cleanupToken, undefined);
      if (offline) throw new Error('Host unreachable');
    }
    return f.api(...args);
  };
  const options = { api, currentToken: 'previous-token', keepToken: '', isCurrent: () => true };
  assert.match((await resetPushSettings(options)).message, /turning off notifications/);
  assert.ok(browserRemoved);
  assert.deepEqual(await readPushSettingsState(), { id, endpoint, phase: 'removing', cleanupToken: 'previous-token' });
  offline = false;
  assert.equal(await resetPushSettings({ ...options, currentToken: 'new-token', keepToken: 'new-token' }), undefined);
  assert.equal(f.subscriptions.size, 0);
  assert.equal(await readPushState(), undefined);
});

test('Codex patch push carries only review identifiers and opens the full patch and folder', async (t) => {
  const f = await fixture(t, {}, fileURLToPath(new URL('./fixtures/codex-app-server.js', import.meta.url)));
  const client = device();
  await f.sub(client);
  mkdirSync(join(f.home, 'project'));
  const cwd = realpathSync(join(f.home, 'project'));
  const change = { path: 'edited.txt', kind: { type: 'add' }, diff: 'private fixture preview' };
  const session = await f.ok('POST', '/v1/sessions', {
    agent: 'codex', mode: 'ask', cwd, prompt: 'fixture patch ' + JSON.stringify({ change, update: true }),
  });
  const session_id = session.id;
  const { reason, pending_permissions } = await f.ok('GET', `/v1/sessions/${session_id}/wait?timeout_s=15`);
  assert.equal(reason, 'permission_requested');
  const [{ id: permission_id }] = pending_permissions;
  const { permissions } = await f.ok('GET', '/v1/permissions');
  await expectRequests(f.requests, 1);
  const payload = JSON.parse(decrypt(f.requests[0].body, client));
  const listeners = new Map(), shown = [], requests = [], opened = [];
  globals(t, {
    indexedDB: fakeDatabase({ id: 'push_fixture', token: 'fixture-host-token', directAllow: true }),
    self: {
      addEventListener: (type, fn) => listeners.set(type, fn),
      registration: { showNotification: async (_title, options) => shown.push(options) },
      location: new URL('https://example.invalid/sw.js'),
      clients: { matchAll: async () => [], openWindow: async (url) => opened.push(url) },
      Notification: { maxActions: 2 },
    },
  });
  t.mock.method(globalThis, 'fetch', async (...args) => { requests.push(args); return { ok: true }; });
  await import('../web/sw.js?codexReview');
  const dispatch = async (type, init) => {
    let work;
    listeners.get(type)({ ...init, waitUntil: (promise) => { work = promise; } });
    await work;
  };
  await dispatch('push', { data: { json: () => payload } });
  assert.deepEqual(shown[0].actions, [{ action: 'review', title: 'Review' }]);
  for (const action of ['', 'review', 'allow', 'deny']) {
    await dispatch('notificationclick', { action, notification: { data: shown[0].data, close() {} } });
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(opened, Array(4).fill('https://example.invalid/#/approval/' + session_id + '/' + permission_id));
  assert.deepEqual(payload, { type: 'approval_review', session_id, permission_id });

  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const [, route, id, permission] = new URL(opened[0]).hash.split('/');
  assert.equal(route, 'approval');
  const renderer = app.slice(app.indexOf('function permBody('), app.indexOf('// ---- the session timeline'))
    + app.slice(app.indexOf('function renderApproval('), app.indexOf('function changeDetails('));
  let review;
  runInNewContext(renderer + '\nrenderApproval(session, permission)', {
    h: (tag, attrs, ...children) => [tag, attrs, children],
    folder: (path) => path.split('/').at(-1),
    state: { permissions }, session: id, permission, main: { replaceChildren: (...nodes) => { review = nodes; } },
  });
  const text = review.flat(Infinity).join(' ');
  assert.ok(text.includes(cwd));
  assert.ok(text.includes(change.path));
  assert.ok(text.includes(change.diff));
  assert.match(text, /Allow .*Deny/);
  assert.doesNotMatch(text, /Allow for this session/);
});

test('approvals inside a racer are pushed and a race merge request is not', async (t) => {
  const f = await fixture(t);
  const client = device();
  await f.sub(client);
  f.emit({
    type: 'permission.requested', race_id: 'race_0123456789ab', session_id: 'race_0123456789ab',
    data: { id: 'perm_merge000001', agent: 'Cortex' },
  });
  f.emit({
    type: 'permission.requested', session_id: 'ses_0123456789ab',
    data: { id: 'perm_inside00001', agent: 'mock' },
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && f.requests.length < 1) await sleep(50);
  assert.equal(f.requests.length, 1);
  const payload = JSON.parse(decrypt(f.requests[0].body, client));
  assert.deepEqual(payload, {
    type: 'approval_waiting', session_id: 'ses_0123456789ab', permission_id: 'perm_inside00001',
  });
  const sentences = [
    'Racer approvals go through the ordinary best-effort Web Push queue to eligible subscriptions, which can be absent, full, or fail.',
    'Race-merge requests are not sent by Web Push and are approved in the browser or the iPhone app.',
    'The iPhone Race view shows their approval card.',
  ];
  const retired = 'Approvals inside a racer are pushed; the request to merge a race\u2019s winner is not, and waits in the browser.';
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const readme = read('../../../README.md');
  const passages = [
    readme.split('## Notifications')[1].split('\n## ')[0],
    readme.split('## What the host does with your data')[1].split('\n## ')[0],
    read('../../../docs/CLAIMS.md'),
    read('../../../site/index.html'),
    read('../../../site/index.md'),
    read('../src/docs.js'),
    read('../../../site/llms.txt'),
    read('../../../site/cortex-host.llms.txt'),
  ];
  for (const passage of passages) {
    for (const sentence of sentences) assert.equal(passage.includes(sentence), true, sentence);
    assert.equal(passage.includes(retired), false);
  }
});
