import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHmac, createPublicKey, randomBytes, verify } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync, existsSync, statSync, rmSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { serveMcp } from '../src/mcp.js';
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

async function fixture(t, push = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cortex-push-test-'));
  const previousHome = process.env.CORTEX_HOST_HOME;
  process.env.CORTEX_HOST_HOME = home;
  t.after(() => {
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
  t.after(() => close(service));
  const path = '/deliver?device=fixture';
  const endpoint = origin + path;
  const agentIds = ['claude', 'codex', 'codex-local', ...[...ACP_AGENTS, ...ACP_REGISTRY_AGENTS].map((a) => a.id)];
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    agents: Object.fromEntries(agentIds.map((id) => [id, { command: join(home, 'missing-cli') }])),
    providers: ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' })),
    push: { extra_endpoints: [endpoint, origin + '/second', origin + '/redirect-target'], ...push },
  }));

  let host, base;
  async function start() {
    host = createHost({ home });
    base = await address(host.server);
  }
  await start();
  t.after(() => close(host.server));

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
    const waiting = await ok('GET', `/v1/sessions/${session.id}/wait?timeout_s=2`);
    assert.equal(waiting.reason, 'permission_requested');
    assert.equal(waiting.pending_permissions[0].title, 'write_file: demo.txt');
    return { type: 'approval_waiting', session_id: session.id, permission_id: waiting.pending_permissions[0].id };
  }
  return {
    call, ok, approval, requests, codes, endpoint, path, origin, home,
    get base() { return base; },
    async restart() { await close(host.server); await start(); },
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
  assert.deepEqual(outgoing, [f.base + '/v1/sessions', f.base + `/v1/sessions/${session_id}/wait?timeout_s=2`]);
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
  const delivery = f.ping();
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
  const f = await fixture(t, { subject: invalidSubject });
  const stored = 'fixture-invalid-key-file';
  const file = join(f.home, 'vapid.json');
  writeFileSync(file, stored);
  const key = await f.call('GET', '/v1/push/key');
  assert.equal(key.status, 500);
  assert.equal(JSON.parse(key.body).error.code, 'push_storage_error');
  assert.equal(key.body.includes(stored), false);
  rmSync(file);
  await f.sub(device());
  const delivery = await f.call('POST', '/v1/push/test');
  assert.equal(delivery.status, 500);
  assert.equal(JSON.parse(delivery.body).error.code, 'bad_push_config');
  assert.equal(delivery.body.includes(invalidSubject), false);
  assert.equal(f.requests.length, 0);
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

function fakeDatabase() {
  let value;
  const db = {
    close() {},
    transaction() {
      const tx = {
        objectStore: () => ({
          get: () => request(value),
          put: (v) => { value = v; return request(); },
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
  const click = (action) => dispatch('notificationclick', { action, notification: { data, close() {} } });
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

  await writePushState({ id: 'push_fixture', token: 'fixture-host-token' });
  await click('');
  await click('allow');
  await click('deny'); // A refused/stale action opens the session.
  assert.deepEqual(requests, ['allow', 'deny'].map((decision) => ({
    url: '/v1/permissions/perm_abcdef123456', method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer fixture-host-token', 'content-type': 'application/json' },
    body: JSON.stringify({ decision }),
  })));
  assert.deepEqual(opened, Array(2).fill('https://example.invalid/#/s/ses_0123456789ab'));
  await writePushState(null);
  await click('allow');
  assert.equal(requests.length, 2);
  assert.equal(opened.length, 3);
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
  const subscription = {
    toJSON: () => ({ endpoint: 'https://example.invalid/push-fixture', keys: client.keys }),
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
  globals(t, { window, navigator: { serviceWorker: { ready } }, matchMedia: () => ({ matches: true }),
    Notification: { permission: 'granted' }, indexedDB: fakeDatabase() });
  const api = async (...args) => {
    calls.push(args);
    switch (args[0]) {
      case 'GET': return { public_key: client.keys.p256dh };
      case 'POST': return { id: 'push_fixture' };
      case 'DELETE':
        assert.deepEqual(await readPushState(), { id: 'push_fixture' });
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
  assert.deepEqual(await readPushState(), { id: 'push_fixture', token: 'fixture-host-token' });
  assert.deepEqual(calls[1], ['POST', '/v1/push/subscriptions', subscription.toJSON()]);

  await toggle.attrs.onchange();
  assert.deepEqual(await readPushState(), { id: 'push_fixture' });
  assert.equal(current, undefined);
  assert.match(status.textContent, /try again/);
  simulateOffline = false;
  await toggle.attrs.onchange();
  assert.equal(await readPushState(), undefined);
  assert.equal(toggle.checked, false);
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
