import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createECDH, createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, statSync, chmodSync, renameSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { deflateSync } from 'node:zlib';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { Devices } from '../src/devices.js';
import { OPS } from '../src/ops.js';
import { createHost } from '../src/server.js';
import { which } from '../src/util.js';

process.env.CORTEX_HOST_MOCK = '1';
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);

async function setup(t, push) {
  const home = mkdtempSync(join(tmpdir(), 'cortex-pair-'));
  const project = join(home, 'project');
  mkdirSync(project);
  const agents = Object.fromEntries(['claude', 'codex', 'codex-local', ...ACP_AGENTS.map((a) => a.id), ...ACP_REGISTRY_AGENTS.map((a) => a.id)]
    .map((id) => [id, { command: join(home, 'absent-agent') }]));
  const providers = ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, providers, push }));
  let host, base, env;
  async function start() {
    host = createHost({ home });
    host.server.listen(0, '127.0.0.1');
    await once(host.server, 'listening');
    assert.ok(host.server.address().port > 7700);
    base = `http://127.0.0.1:${host.server.address().port}`;
    env = { ...process.env, CORTEX_HOST_HOME: home, CORTEX_HOST_URL: base, CORTEX_HOST_TOKEN: host.token };
  }
  async function stop() {
    host.server.closeAllConnections();
    await new Promise((resolve) => host.server.close(resolve));
    await host.stopped;
  }
  t.after(async () => { if (host?.server.listening) await stop(); rmSync(home, { recursive: true, force: true }); });
  await start();
  async function call(method, path, body, { token = host.token, headers, raw } = {}) {
    const response = await fetch(base + path, {
      method, headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers,
      }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const type = response.headers.get('content-type');
    const data = type?.includes('application/json') ? await response.json() : await response.text();
    return { status: response.status, data };
  }
  async function ok(...args) {
    const result = await call(...args);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data;
  }
  const pair = (body = {}) => ok('POST', '/v1/devices/pairings', body);
  const claim = (code, name) => ok('POST', '/v1/pair', { code, name }, { token: null });
  const device = async (scopes) => claim((await pair({ scopes })).code);
  return {
    home, project, call, ok, pair, claim, device,
    get base() { return base; }, get env() { return env; }, get server() { return host.server; }, get hub() { return host.hub; },
    restart: async () => { await stop(); await start(); },
  };
}

async function expectRevokedStream(reader) {
  let trailing = '';
  const decoder = new TextDecoder();
  while (true) {
    let chunk;
    try { chunk = await reader.read(); }
    catch (error) {
      assert.equal(error?.cause?.code, 'UND_ERR_SOCKET', String(error));
      break;
    }
    if (chunk.done) break;
    trailing += decoder.decode(chunk.value, { stream: true });
  }
  trailing += decoder.decode();
  assert.match(trailing, /^(?:: keep-alive\n\n)*$/, 'Unexpected data on the revoked event stream');
}

test('revoking a device returns 401 on every operation with its token and closes its streams', async (t) => {
  const host = await setup(t);
  const token = null;
  const session = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: host.project });
  const device = await host.device(['read', 'approve', 'control', 'admin', 'git', 'terminal']);
  const invitation = await host.ok('POST', '/v1/devices/pairings', {}, { token: device.token });
  const readers = [];
  for (const path of ['/v1/events', `/v1/sessions/${session.id}/events`]) {
    const res = await fetch(host.base + path, {
      headers: { authorization: `Bearer ${device.token}`, accept: 'text/event-stream' }, signal: AbortSignal.timeout(5000),
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    let first = '';
    while (!first.includes(': ready')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      first += Buffer.from(chunk.value).toString();
    }
    readers.push(reader);
  }
  const revoked = await host.ok('DELETE', `/v1/devices/${device.id}`);
  assert.ok(revoked.revoked_at);
  for (const reader of readers) await expectRevokedStream(reader);
  for (const op of OPS) {
    const path = op.path.replace('{id}', session.id);
    const response = await host.call(op.method, path, op.method === 'POST' ? {} : undefined, { token: device.token });
    assert.equal(response.status, 401, op.name);
    assert.equal(response.data.error.code, 'unauthorized', op.name);
  }
  assert.equal((await host.call('POST', '/v1/pair', { code: invitation.code }, { token })).data.error.code, 'invalid_pairing_code');
  await host.restart();
  assert.equal((await host.call('GET', '/v1/sessions', undefined, { token: device.token })).status, 401);
  assert.ok((await host.ok('GET', '/v1/devices')).devices[0].revoked_at);
});

test('one host owns a home until it shuts down', async (t) => {
  const host = await setup(t);
  const competing = await exec(process.execPath, ['--input-type=module', '-e', `
    import { createHost } from './packages/host/src/server.js';
    try { createHost({ home: process.env.CORTEX_HOST_HOME }); console.log('opened'); }
    catch (error) { console.log(error.code); }
  `], { cwd: fileURLToPath(new URL('../../..', import.meta.url)), env: host.env });
  assert.equal(competing.stdout.trim(), 'host_home_in_use');
  assert.throws(() => createHost({ home: host.home }), { code: 'host_home_in_use' });
  const device = await host.device(['read']);
  await host.ok('DELETE', '/v1/devices/' + device.id);
  await host.restart();
  assert.equal((await host.call('GET', '/v1/sessions', undefined, { token: device.token })).status, 401);
});

test('revocation detaches the event listener before destroying the response', async (t) => {
  const host = await setup(t);
  const { id, token } = await host.device(['read']);
  const listenerCount = host.hub.listenerCount('event');
  let response;
  let countAtDestroy;
  const writes = [];
  host.server.prependListener('request', (req, res) => {
    if (req.url !== '/v1/events') return;
    response = res;
    const write = res.write;
    res.write = function (chunk, ...args) {
      writes.push(String(chunk));
      return write.call(this, chunk, ...args);
    };
    const destroy = res.destroy;
    res.destroy = function (...args) {
      countAtDestroy = host.hub.listenerCount('event');
      host.hub.emit('event', { type: 'turn.completed', seq: 1, data: {} });
      return destroy.apply(this, args);
    };
  });
  const res = await fetch(host.base + '/v1/events', {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
  });
  const reader = res.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /: ready/);
  assert.equal(host.hub.listenerCount('event'), listenerCount + 1);
  await host.ok('DELETE', '/v1/devices/' + id);
  assert.equal(countAtDestroy, listenerCount);
  assert.equal(response.writableEnded, false);
  assert.deepEqual(writes, [': ready\n\n']);
  await expectRevokedStream(reader);
});

test('device activity is best effort and pairing mutations fail cleanly on storage errors', async (t) => {
  const host = await setup(t);
  const clock = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const { token, id } = await host.device(['read']);
  const { code } = await host.pair();
  const file = join(host.home, 'devices.json');
  renameSync(file, file + '.saved');
  mkdirSync(file);
  t.mock.timers.setTime(clock + 1100);
  assert.equal((await host.call('GET', '/v1/sessions', undefined, { token })).status, 200);
  const claim = () => host.call('POST', '/v1/pair', { code }, { token: null });
  const revoke = () => host.call('DELETE', '/v1/devices/' + id);
  for (const call of [claim, revoke]) {
    const refused = await call();
    assert.equal(refused.status, 503);
    assert.equal(refused.data.error.code, 'device_storage_unavailable');
    assert.ok(refused.data.error.fix);
    assert.ok(!JSON.stringify(refused.data).includes(host.home));
  }
  assert.equal((await host.call('GET', '/v1/sessions', undefined, { token })).status, 200);
  rmSync(file, { recursive: true });
  renameSync(file + '.saved', file);
  assert.equal((await claim()).status, 200);
  assert.equal((await revoke()).status, 200);
  assert.equal((await host.call('GET', '/v1/sessions', undefined, { token })).status, 401);
});

test('a failed revoke keeps a revocation file that was already on disk', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cortex-revoke-keep-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const owner = 'owner-token';
  const devices = new Devices(home, owner, () => {});
  const identity = { id: 'owner', scopes: ['read', 'approve', 'control', 'admin', 'git', 'terminal'] };
  const { code } = devices.pair({ scopes: ['read'], ttl_s: 60 }, { base: 'http://127.0.0.1:9', identity });
  const paired = devices.claim({ code });
  const file = join(home, 'devices.json');
  const original = readFileSync(file);
  const record = join(home, `devices.revoked.${paired.id}.json`);
  writeFileSync(record, `${JSON.stringify(new Date().toISOString())}\n`, { mode: 0o600 });
  assert.equal(devices.authenticate(paired.token), null);
  assert.equal(devices.active(paired.id), false);
  renameSync(file, `${file}.saved`);
  mkdirSync(file);
  assert.throws(() => devices.revoke(paired.id), { code: 'device_storage_unavailable' });
  assert.equal(existsSync(record), true, 'a revocation file that already existed must stay after a failed revoke');
  rmSync(file, { recursive: true });
  writeFileSync(file, original, { mode: 0o600 });
  const restored = JSON.parse(readFileSync(file, 'utf8')).find((device) => device.id === paired.id);
  assert.equal(restored.revoked_at, null);
  assert.equal(typeof JSON.parse(readFileSync(record, 'utf8')), 'string');
  assert.equal(devices.authenticate(paired.token), null);
  assert.equal(devices.active(paired.id), false);
  const restarted = new Devices(home, owner, () => {});
  assert.equal(restarted.authenticate(paired.token), null);
  assert.equal(restarted.active(paired.id), false);
  const listed = restarted.list().devices.find((device) => device.id === paired.id);
  assert.equal(listed.revoked_at == null, false);
  assert.equal(listed.token, undefined);
  assert.equal(listed.token_sha256, undefined);
});

test('one unreadable revocation file marks that device only', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cortex-revoke-one-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const devices = new Devices(home, 'owner-token', () => {});
  const identity = { id: 'owner', scopes: ['read', 'approve', 'control', 'admin', 'git', 'terminal'] };
  const claim = () => devices.claim({ code: devices.pair({ scopes: ['read'], ttl_s: 60 }, { base: 'http://127.0.0.1:9', identity }).code });
  const first = claim();
  const second = claim();
  writeFileSync(join(home, `devices.revoked.${first.id}.json`), 'not-json', { mode: 0o600 });
  assert.equal(devices.authenticate(first.token), null);
  assert.equal(devices.authenticate(second.token)?.id, second.id);
  const listed = devices.list();
  const again = devices.list();
  assert.deepEqual(listed, again);
  assert.equal(listed.devices.length, 2);
  const bad = listed.devices.find((device) => device.id === first.id);
  const good = listed.devices.find((device) => device.id === second.id);
  assert.equal(bad.revoked_at, null);
  assert.equal(bad.revocation_unavailable, true);
  assert.equal(bad.token, undefined);
  assert.equal(bad.token_sha256, undefined);
  assert.equal(good.revoked_at, null);
  assert.equal(good.revocation_unavailable, undefined);
  assert.equal(good.token_sha256, undefined);
});

function privateRevocationHome(t, prefix) {
  const home = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(home, 0o700);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const devices = new Devices(home, 'owner-token', () => {});
  const identity = { id: 'owner', scopes: ['read', 'approve', 'control', 'admin', 'git', 'terminal'] };
  const claim = () => devices.claim({ code: devices.pair({ scopes: ['read'], ttl_s: 60 }, { base: 'http://127.0.0.1:9', identity }).code });
  return { home, devices, claim };
}

test('a fifo revocation marker lists as unavailable within the deadline', { timeout: 5000 }, (t) => {
  const { home, devices, claim } = privateRevocationHome(t, 'cortex-revoke-fifo-');
  const paired = claim();
  const record = join(home, `devices.revoked.${paired.id}.json`);
  const made = spawnSync('mkfifo', [record], { encoding: 'utf8' });
  if (made.error || made.status !== 0) {
    t.skip('mkfifo is not available');
    return;
  }
  assert.equal(statSync(record).isFIFO(), true);
  const started = Date.now();
  const listed = devices.list();
  const again = devices.list();
  assert.ok(Date.now() - started < 2000, 'listing a FIFO revocation marker stalled');
  assert.deepEqual(listed, again);
  const row = listed.devices.find((device) => device.id === paired.id);
  assert.equal(row.revocation_unavailable, true);
  assert.equal(row.revoked_at, null);
  assert.equal(devices.authenticate(paired.token), null);
});

test('a directory revocation marker lists as unavailable without opening it', (t) => {
  const { home, devices, claim } = privateRevocationHome(t, 'cortex-revoke-dir-');
  const paired = claim();
  const record = join(home, `devices.revoked.${paired.id}.json`);
  mkdirSync(record);
  const started = Date.now();
  const listed = devices.list();
  assert.ok(Date.now() - started < 2000, 'listing a directory revocation marker stalled');
  const row = listed.devices.find((device) => device.id === paired.id);
  assert.equal(row.revocation_unavailable, true);
  assert.equal(row.revoked_at, null);
  assert.equal(devices.authenticate(paired.token), null);
  assert.equal(statSync(record).isDirectory(), true);
});

test('revoking a corrupt revocation marker writes a valid revocation and keeps the device refused', (t) => {
  const { home, devices, claim } = privateRevocationHome(t, 'cortex-revoke-repair-');
  const paired = claim();
  const record = join(home, `devices.revoked.${paired.id}.json`);
  writeFileSync(record, 'not-json', { mode: 0o600 });
  assert.equal(devices.authenticate(paired.token), null);
  const revoked = devices.revoke(paired.id);
  assert.equal(Number.isFinite(Date.parse(revoked.revoked_at)), true);
  assert.equal(revoked.revocation_unavailable, undefined);
  assert.equal(JSON.parse(readFileSync(record, 'utf8')), revoked.revoked_at);
  assert.equal(devices.authenticate(paired.token), null);
  assert.equal(devices.active(paired.id), false);
  const restarted = new Devices(home, 'owner-token', () => {});
  assert.equal(restarted.authenticate(paired.token), null);
  assert.equal(restarted.active(paired.id), false);
  const row = restarted.list().devices.find((device) => device.id === paired.id);
  assert.equal(row.revocation_unavailable, undefined);
  assert.equal(row.revoked_at, revoked.revoked_at);
  // The saved date answers the list; the marker is read only when the device list has no date.
  writeFileSync(record, 'not-json', { mode: 0o600 });
  const again = new Devices(home, 'owner-token', () => {}).list().devices.find((device) => device.id === paired.id);
  assert.equal(again.revoked_at, revoked.revoked_at);
  assert.equal(again.revocation_unavailable, undefined);
});

test('the devices.list description makes no promise about the revocation marker', () => {
  // Site r12 cut round: operation descriptions drop error-path promises. The behaviour stays pinned by the tests above.
  const summary = OPS.find((op) => op.name === 'devices.list').summary;
  assert.equal(summary, 'List paired devices and their scopes and activity.');
});

test('working tree review uses a raw diff with a read token', async (t) => {
  const host = await setup(t);
  const git = (...args) => exec('git', ['-C', host.project, ...args]);
  await git('init', '-q');
  writeFileSync(join(host.project, '.gitattributes'), '*.txt -diff filter=fixture\n');
  writeFileSync(join(host.project, 'tracked.txt'), 'old line\n');
  await git('add', '.');
  await git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  await git('config', 'filter.fixture.required', 'true');
  writeFileSync(join(host.project, 'tracked.txt'), 'new line\n');
  const session = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: host.project });
  const { token } = await host.device(['read']);
  const bin = join(host.home, 'review-bin');
  const trace = join(host.home, 'review-git.log');
  const realGit = which('git');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/usr/bin/env node
    const { appendFileSync } = require('node:fs');
    const { spawnSync } = require('node:child_process');
    appendFileSync(${JSON.stringify(trace)}, String('CORTEX_HOST_TOKEN' in process.env) + String.fromCharCode(10));
    process.exit(spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: 'inherit' }).status ?? 1);
  `, { mode: 0o700 });
  const { PATH, CORTEX_HOST_TOKEN } = process.env;
  process.env.PATH = bin + ':' + PATH;
  process.env.CORTEX_HOST_TOKEN = 'test fixture';
  t.after(() => {
    process.env.PATH = PATH;
    if (CORTEX_HOST_TOKEN === undefined) delete process.env.CORTEX_HOST_TOKEN;
    else process.env.CORTEX_HOST_TOKEN = CORTEX_HOST_TOKEN;
  });
  const diff = await host.ok('GET', '/v1/sessions/' + session.id + '/changes', undefined, { token });
  assert.match(diff.patch, /-old line\n\+new line/);
  assert.equal(diff.truncated, false);
  assert.match(readFileSync(trace, 'utf8'), /^(false\n)+$/);
});

test('a cone sparse checkout reports the same paths as git diff HEAD', async (t) => {
  const host = await setup(t);
  const repo = host.project;
  const git = (...args) => exec('git', ['-C', repo, ...args]);
  await git('init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'keep'));
  mkdirSync(join(repo, 'skip'));
  writeFileSync(join(repo, 'keep', 'a.txt'), 'visible\n');
  writeFileSync(join(repo, 'skip', 'b.txt'), 'hidden\n');
  await git('add', '.');
  await git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  await git('sparse-checkout', 'set', '--cone', 'keep');
  const session = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: realpathSync(repo) });
  const { token } = await host.device(['read']);
  const quiet = await host.ok('GET', `/v1/sessions/${session.id}/changes`, undefined, { token });
  assert.equal(quiet.files.map((file) => file.path).join(','), '', `${quiet.summary}\n${quiet.patch}`);
  assert.doesNotMatch(quiet.patch, /hidden/);
  writeFileSync(join(repo, 'keep', 'a.txt'), 'visible\nchanged\n');
  const edited = await host.ok('GET', `/v1/sessions/${session.id}/changes`, undefined, { token });
  const porcelain = await git('diff', 'HEAD', '--name-status');
  assert.match(porcelain.stdout, /^M\tkeep\/a\.txt$/m);
  assert.doesNotMatch(porcelain.stdout, /skip\/b\.txt/);
  assert.deepEqual(edited.files.map((file) => [file.path, file.change]), [['keep/a.txt', 'modified']]);
  assert.match(edited.patch, /\n\+changed\n/);
  assert.doesNotMatch(edited.patch, /hidden/);
});

test('a cone sparse checkout compares a skip-worktree entry by its staged contents', async (t) => {
  const host = await setup(t);
  const repo = host.project;
  const git = (...args) => exec('git', ['-C', repo, ...args]);
  await git('init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'keep'));
  mkdirSync(join(repo, 'skip'));
  writeFileSync(join(repo, 'keep', 'a.txt'), 'visible\n');
  writeFileSync(join(repo, 'skip', 'b.txt'), 'hidden\n');
  await git('add', '.');
  await git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  writeFileSync(join(repo, 'skip', 'b.txt'), 'hidden\nstaged\n');
  await git('add', 'skip/b.txt');
  await git('sparse-checkout', 'set', '--cone', 'keep');
  const listing = await git('ls-files', '-t', 'skip/b.txt');
  assert.match(listing.stdout, /^S skip\/b\.txt$/m, 'Git marks the staged path skip-worktree');
  assert.equal(existsSync(join(repo, 'skip', 'b.txt')), false);
  const session = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: realpathSync(repo) });
  const { token } = await host.device(['read']);
  const result = await host.ok('GET', `/v1/sessions/${session.id}/changes`, undefined, { token });
  assert.deepEqual(result.files.map((file) => [file.path, file.change]), [['skip/b.txt', 'modified']], `${result.summary}\n${result.patch}`);
  assert.match(result.patch, /\n\+staged\n/);
});

test('sessions.changes reads objects only from the Git directory that belongs to the work tree', async (t) => {
  const host = await setup(t);
  const root = host.home;
  const other = join(root, 'other');
  mkdirSync(other, { mode: 0o700 });
  const run = (cwd, args) => exec('git', ['-C', cwd, ...args]);
  await run(other, ['init', '-q', '-b', 'main']);
  writeFileSync(join(other, 'keep.txt'), 'UNIQUE-SECRET-FROM-OTHER-REPO\n');
  await run(other, ['add', 'keep.txt']);
  await run(other, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  const otherGit = realpathSync(join(other, '.git'));
  const { token } = await host.device(['read']);
  const refused = async (cwd, summary = /not a git repository/) => {
    const session = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: realpathSync(cwd) });
    const result = await host.ok('GET', `/v1/sessions/${session.id}/changes`, undefined, { token });
    assert.equal(result.git, false, result.summary);
    assert.match(result.summary, summary);
    assert.equal(result.patch, '');
    assert.equal(JSON.stringify(result).includes('UNIQUE-SECRET-FROM-OTHER-REPO'), false);
  };

  const hostile = join(root, 'hostile');
  mkdirSync(hostile, { mode: 0o700 });
  writeFileSync(join(hostile, '.git'), `gitdir: ${otherGit}\n`);
  const linkedDot = join(root, 'linked-dot');
  mkdirSync(linkedDot, { mode: 0o700 });
  symlinkSync(otherGit, join(linkedDot, '.git'));
  await refused(hostile);
  await refused(linkedDot);

  const sepGit = join(root, 'sep.git');
  const sepWork = join(root, 'sep-work');
  mkdirSync(sepWork, { mode: 0o700 });
  await exec('git', ['init', '-q', '--separate-git-dir', sepGit, '-b', 'main', sepWork]);
  await run(sepWork, ['config', 'core.worktree', realpathSync(sepWork)]);
  writeFileSync(join(sepWork, 'own.txt'), 'separate\n');
  await run(sepWork, ['add', 'own.txt']);
  await run(sepWork, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  writeFileSync(join(sepWork, 'own.txt'), 'separate\nedited\n');
  const impostor = join(root, 'impostor');
  mkdirSync(impostor, { mode: 0o700 });
  writeFileSync(join(impostor, '.git'), readFileSync(join(sepWork, '.git')));
  // HARDEN-E r1 F1: a gitfile whose Git directory sets core.worktree to another folder gets the named refusal.
  await refused(impostor, /core\.worktree points outside the work tree/);
  const separate = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: realpathSync(sepWork) });
  const separateDiff = await host.ok('GET', `/v1/sessions/${separate.id}/changes`, undefined, { token });
  assert.equal(separateDiff.git, true);
  assert.deepEqual(separateDiff.files.map((file) => file.path), ['own.txt']);
  assert.match(separateDiff.patch, /\n\+edited\n/);

  const worktree = join(root, 'worktree');
  await run(other, ['worktree', 'add', '-q', worktree, '-b', 'paired']);
  writeFileSync(join(worktree, 'keep.txt'), 'UNIQUE-SECRET-FROM-OTHER-REPO\nedited\n');
  const session = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: realpathSync(worktree) });
  const result = await host.ok('GET', `/v1/sessions/${session.id}/changes`, undefined, { token });
  assert.equal(result.git, true);
  assert.deepEqual(result.files.map((file) => [file.path, file.change]), [['keep.txt', 'modified']]);
  assert.match(result.patch, /\n\+edited\n/);
});

test('read alone lists sessions and cannot approve, control or administer devices', async (t) => {
  const host = await setup(t);
  const { token } = await host.device(['read']);
  assert.deepEqual(await host.ok('GET', '/v1/sessions', undefined, { token }), { sessions: [] });
  for (const [method, path, scope] of [
    ['POST', '/v1/permissions/req_test', 'approve'],
    ['POST', '/v1/sessions', 'control'],
    ['POST', '/v1/sessions/ses_test/restore', 'control'],
    ['POST', '/v1/push/subscriptions', 'approve'],
    ['DELETE', '/v1/push/subscriptions/push_test', 'approve'],
    ['POST', '/v1/push/test', 'approve'],
    ['GET', '/v1/devices', 'admin'],
  ]) {
    const response = await host.call(method, path, undefined, { token });
    assert.equal(response.status, 403);
    assert.equal(response.data.error.code, 'scope_missing');
    assert.match(response.data.error.message, new RegExp(scope));
    assert.match(response.data.error.fix, new RegExp(scope));
    assert.equal(response.data.error.field, null);
  }
});

test('pairing codes are single use, expire, and carry both links', async (t) => {
  const host = await setup(t);
  const time = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: time });
  const pair = await host.pair({ name: 'Invitation label' });
  assert.match(pair.code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(Date.parse(pair.expires_at) - time, 600_000);
  const phone = new URL(pair.phone_url);
  assert.equal(phone.protocol, 'cortex:');
  assert.equal(phone.hostname, 'pair');
  assert.equal(phone.searchParams.get('url'), host.base);
  assert.equal(phone.searchParams.get('code'), pair.code);
  assert.equal(pair.browser_url, `${host.base}/#pair=${pair.code}`);
  const { qrMatrix, qrSvg } = await import('../src/qr.js');
  assert.equal(pair.qr_svg, qrSvg(qrMatrix(pair.phone_url)));

  const results = await Promise.all(Array.from({ length: 2 }, () =>
    host.call('POST', '/v1/pair', { code: pair.code.toLowerCase().replace('-', ''), name: 'Phone' }, { token: null })));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 400]);
  const accepted = results.find((result) => result.status === 200);
  assert.deepEqual(accepted.data.scopes, ['read', 'approve']);
  assert.match(accepted.data.token, /^[A-Za-z0-9_-]{43}$/);
  const refused = results.find((result) => result.status === 400);
  assert.equal(refused.data.error.code, 'invalid_pairing_code');
  assert.match(refused.data.error.fix, /new pairing link/);
  assert.equal((await host.ok('GET', '/v1/devices')).devices[0].name, 'Phone');

  const expiring = await host.pair({ ttl_s: 1, name: 'Expiry' });
  t.mock.timers.setTime(time + 1000);
  const expired = await host.call('POST', '/v1/pair', { code: expiring.code }, { token: null });
  assert.equal(expired.status, 400);
  assert.equal(expired.data.error.code, 'invalid_pairing_code');
  const invalid = await host.call('POST', '/v1/devices/pairings', { ttl_s: 3601 });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.field, 'ttl_s');
  const badScope = await host.call('POST', '/v1/devices/pairings', { scopes: ['write'] });
  assert.equal(badScope.status, 400);
  assert.equal(badScope.data.error.field, 'scopes');
});

test('the sixth wrong pairing code is rate limited across clients', async (t) => {
  const host = await setup(t);
  const invitation = await host.pair();
  for (let i = 1; i <= 6; i++) {
    const response = await host.call('POST', '/v1/pair', { code: 'bad!' }, {
      token: null, headers: { 'x-forwarded-for': `192.0.2.${i}` },
    });
    assert.equal(response.status, i < 6 ? 400 : 429);
    assert.equal(response.data.error.code, i < 6 ? 'invalid_pairing_code' : 'too_many_attempts');
    assert.match(response.data.error.fix, i < 6 ? /new pairing link/ : /Wait one minute/);
  }
  assert.equal((await host.call('POST', '/v1/pair', { code: invitation.code }, { token: null })).status, 429);
});

test('pairing codes are accepted only in a JSON body on an allowed host name', async (t) => {
  const host = await setup(t);
  const { code } = await host.pair();
  const form = await host.call('POST', '/v1/pair', undefined, { token: null, raw: JSON.stringify({ code }), headers: { 'content-type': 'text/plain' } });
  assert.equal(form.status, 415);
  assert.equal(form.data.error.code, 'json_required');
  assert.match(form.data.error.fix, /application\/json/);
  const query = await host.call('POST', `/v1/pair?code=${code}`, {}, { token: null });
  assert.equal(query.status, 400);
  assert.equal(query.data.error.code, 'missing_field');
  const wrongHost = await new Promise((resolve, reject) => {
    const req = request(`${host.base}/v1/pair`, { method: 'POST', headers: { host: 'wrong.example', 'content-type': 'application/json' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ code }));
  });
  assert.equal(wrongHost, 421);
  await host.claim(code);
  const withOrigin = await host.ok('POST', '/v1/devices/pairings', {}, { headers: { origin: host.base.replace('http:', 'https:') } });
  assert.match(withOrigin.browser_url, /^https:\/\/127\.0\.0\.1:/);
  const otherOrigin = await host.ok('POST', '/v1/devices/pairings', {}, { headers: { origin: 'https://wrong.example' } });
  assert.ok(otherOrigin.browser_url.startsWith(host.base));
});

test('the device file is private and contains hashes while the list omits them', async (t) => {
  const host = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { code } = await host.pair({ name: 'Browser', scopes: ['read'] });
  const device = await host.claim(code);
  const file = join(host.home, 'devices.json');
  assert.equal(statSync(host.home).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const text = readFileSync(file, 'utf8');
  assert.ok(!text.includes(device.token));
  assert.ok(!text.includes(code));
  assert.ok(!text.includes(host.env.CORTEX_HOST_TOKEN));
  const digest = createHash('sha256').update(device.token).digest('hex');
  assert.deepEqual(JSON.parse(text), [{
    id: device.id, name: 'Browser', scopes: ['read'], token_sha256: digest,
    created_at: new Date().toISOString(), last_seen_at: new Date().toISOString(), revoked_at: null,
  }]);
  chmodSync(file, 0o644);
  await host.restart();
  assert.equal(statSync(file).mode & 0o777, 0o600);
  t.mock.timers.tick(2000);
  await host.ok('GET', '/v1/sessions', undefined, { token: device.token });
  const listed = await host.ok('GET', '/v1/devices');
  assert.deepEqual(listed.devices, [{
    id: device.id, name: 'Browser', scopes: ['read'],
    created_at: new Date(Date.now() - 2000).toISOString(), last_seen_at: new Date().toISOString(), revoked_at: null,
  }]);
});

test('owner keeps all scopes and devices can delegate only scopes they hold', async (t) => {
  const host = await setup(t);
  const { token: admin } = await host.device(['admin']);
  const { token: delegator } = await host.device(['admin', 'read', 'approve']);
  const omitted = await host.call('POST', '/v1/devices/pairings', {}, { token: admin });
  assert.equal(omitted.status, 403);
  assert.equal(omitted.data.error.code, 'scope_missing');
  const defaults = await host.ok('POST', '/v1/devices/pairings', {}, { token: delegator });
  assert.deepEqual((await host.claim(defaults.code)).scopes, ['read', 'approve']);
  const { token: approver } = await host.device(['approve']);
  const { token: controller } = await host.device(['control']);
  const forbidden = await host.call('POST', '/v1/devices/pairings', { scopes: ['control'] }, { token: admin });
  assert.equal(forbidden.status, 403);
  assert.match(forbidden.data.error.fix, /control/);
  assert.deepEqual((await host.claim((await host.ok('POST', '/v1/devices/pairings', { scopes: ['admin'] }, { token: admin })).code)).scopes, ['admin']);

  const create = { agent: 'mock', cwd: host.project, prompt: 'edit a file' };
  const ownerSession = await host.ok('POST', '/v1/sessions', create);
  const controlSession = await host.ok('POST', '/v1/sessions', create, { token: controller });
  for (const [session, auth] of [[ownerSession, {}], [controlSession, { token: approver }]]) {
    const result = await host.ok('GET', `/v1/sessions/${session.id}/wait?timeout_s=15`);
    assert.equal(result.reason, 'permission_requested');
    const id = (await host.ok('GET', '/v1/permissions')).permissions.find((p) => p.session_id === session.id).id;
    await host.ok('POST', `/v1/permissions/${id}`, { decision: 'deny' }, auth);
  }
  await host.ok('DELETE', `/v1/sessions/${ownerSession.id}`);
  const devices = await host.ok('GET', '/v1/devices');
  const missing = await host.call('DELETE', '/v1/devices/dev_absent');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.code, 'device_not_found');
  assert.match(missing.data.error.fix, /devices.list/);
  for (const device of devices.devices) await host.ok('DELETE', `/v1/devices/${device.id}`);
});

test('pairing operations are generated for OpenAPI, the host guide, MCP and the CLI', async (t) => {
  const host = await setup(t);
  const openapi = await host.ok('GET', '/openapi.json');
  const guide = await host.ok('GET', '/llms.txt');
  const list = spawnSync(process.execPath, [cli, 'mcp'], {
    env: host.env, encoding: 'utf8', timeout: 5000, input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
  });
  assert.equal(list.status, 0, list.stderr);
  const { tools } = JSON.parse(list.stdout).result;
  for (const op of OPS) {
    assert.ok(['read', 'approve', 'control', 'admin', 'git', 'terminal'].includes(op.scope), op.name);
    const shape = openapi.paths[op.path][op.method.toLowerCase()];
    if (op.name === 'devices.claim') {
      assert.equal(Object.hasOwn(shape, 'x-cortex-scope'), false);
      assert.match(shape.description, /pairing code in the JSON body/);
    } else assert.equal(shape['x-cortex-scope'], op.scope);
    assert.deepEqual(shape.security, op.name === 'devices.claim' ? [] : [{ bearer: [] }]);
    if (!op.name.startsWith('devices.')) continue;
    assert.match(guide, new RegExp(`### ${op.name.replace('.', '\\.')}\n`));
    assert.ok(tools.some((tool) => tool.name === `cortex_${op.name.replace('.', '_')}`));
  }
  const pairingScopes = openapi.paths['/v1/devices/pairings'].post.requestBody.content['application/json'].schema.properties.scopes;
  assert.deepEqual(pairingScopes.default, ['read', 'approve']);
  assert.deepEqual(pairingScopes.items.enum, ['read', 'approve', 'control', 'admin', 'git', 'terminal']);
  assert.equal(openapi.paths['/v1/devices/pairings'].post.requestBody.content['application/json'].schema.properties.ttl_s.maximum, 3600);
  const { stdout } = await exec(process.execPath, [cli, 'pair', '--scopes', 'read', '--name', 'From CLI'], { env: host.env });
  const [phone, browser, ...qr] = stdout.split('\n');
  const { qrMatrix, qrTerminal } = await import('../src/qr.js');
  assert.equal(qr.join('\n'), qrTerminal(qrMatrix(phone)) + '\n');
  assert.match(qr.join(''), /[▀▄]/);
  const code = new URL(phone).searchParams.get('code');
  assert.equal(new URL(browser).hash, `#pair=${code}`);
  const claim = await exec(process.execPath, [cli, 'call', 'devices.claim', '--code', code], { env: host.env });
  assert.deepEqual(JSON.parse(claim.stdout).scopes, ['read']);
  assert.equal((await host.ok('GET', '/v1/devices')).devices[0].name, 'From CLI');
});

test('every operation has a valid scope and the server denies an invalid scope even for the owner', async (t) => {
  const host = await setup(t);
  for (const [name, method, path] of [
    ['sessions.list', 'GET', '/v1/sessions'],
    ['devices.claim', 'POST', '/v1/pair'],
  ]) {
    const body = name === 'devices.claim' ? { code: (await host.pair()).code } : undefined;
    const op = OPS.find((op) => op.name === name);
    const scope = op.scope;
    try {
      for (const invalid of [undefined, null, 'unexpected']) {
        if (invalid === undefined) delete op.scope;
        else op.scope = invalid;
        const refusal = await host.call(method, path, body);
        assert.equal(refusal.status, 403);
        assert.equal(refusal.data.error.code, 'scope_missing');
        assert.equal(refusal.data.error.field, null);
        if (name === 'devices.claim') {
          assert.equal((await host.call(method, path, body, { token: null })).status, 403);
        }
      }
    } finally { op.scope = scope; }
  }

  const valid = ['read', 'approve', 'control', 'admin', 'git', 'terminal'];
  const scopes = Object.fromEntries(OPS.map(({ name, scope }) => [name, scope]));
  for (const [name, scope] of Object.entries(scopes)) assert.ok(valid.includes(scope), name);
  for (const name of ['folders.inspect', 'sessions.checkpoints', 'sessions.changes', 'push.key', 'push.list']) {
    assert.equal(scopes[name], 'read', name);
  }
  for (const name of ['permissions.decide', 'push.subscribe', 'push.unsubscribe', 'push.test']) {
    assert.equal(scopes[name], 'approve', name);
  }
  assert.equal(scopes['sessions.restore'], 'control');
});

async function browser(host, url, saved = '', settings) {
  const app = element('app');
  const location = new URL(url);
  const storage = new Map([['cortex.token', saved]]);
  const requests = [];
  function element(tag, text = '') {
    const attrs = new Map();
    return {
      tag, text, attrs, nodeType: 1, children: [], handlers: {},
      classList: { toggle() {}, add() {} },
      setAttribute(key, value) { attrs.set(key, value); if (key === 'value') this.value = value; if (key === 'checked') this.checked = true; },
      addEventListener(type, listener) { this.handlers[type] = listener; },
      append(...children) { this.children.push(...children); },
      prepend(...children) { this.children.unshift(...children); },
      replaceChildren(...children) { this.children = children; },
    };
  }
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
    .replaceAll("import('./push-settings.js')", 'loadPushSettings()');
  await runInNewContext(source, {
    document: { getElementById: () => app, createElement: element, createTextNode: (text) => element('#text', text), documentElement: { dataset: {} },
      querySelector: (selector) => selector === '.mainpane .scroll' ? find(app, (node) => node.attrs.get('class')?.split(' ').includes('scroll')) : null },
    setTimeout: settings?.setTimeout,
    window: settings?.window || {}, navigator: settings?.navigator || {}, location, addEventListener() {},
    matchMedia: () => ({ matches: true }), AbortController, AbortSignal,
    loadPushSettings: settings?.loadPushSettings || (() => settings ? import('../web/push-settings.js') : Promise.resolve({ pushSettings: () => null })),
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    history: { replaceState: (_, __, path) => { location.href = new URL(path, location).href; } },
    fetch: (path, request) => {
      requests.push({ path, request });
      if (path === '/v1/events') return new Promise(() => {});
      return fetch(host.base + path, request);
    },
  });
  function find(node, predicate) {
    if (predicate(node)) return node;
    for (const child of node.children) {
      const found = find(child, predicate);
      if (found) return found;
    }
  }
  async function waitFor(predicate) {
    const deadline = Date.now() + 5000;
    while (Date.now() <= deadline) {
      const found = find(app, predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail('The browser view did not render the expected element.');
  }
  return { requests, location, storage, waitFor };
}

test('the browser view wait keeps looking until a several-second deadline', async (t) => {
  const host = await setup(t);
  const view = await browser(host, `${host.base}/`, host.env.CORTEX_HOST_TOKEN);
  const started = Date.now();
  const found = await view.waitFor(() => Date.now() - started >= 1500);
  assert.ok(found);
  assert.ok(Date.now() - started >= 1500);
  assert.ok(Date.now() - started < 5000);
});

test('the browser claims a fragment without the saved token and stores the new device token', async (t) => {
  const host = await setup(t);
  const invite = await host.pair();
  const view = await browser(host, invite.browser_url, host.env.CORTEX_HOST_TOKEN);
  const { path, request } = view.requests[0];
  assert.equal(path, '/v1/pair');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(request.body), { code: invite.code });
  assert.equal(view.location.hash, '');
  const token = view.storage.get('cortex.token');
  assert.notEqual(token, host.env.CORTEX_HOST_TOKEN);
  assert.equal((await host.call('GET', '/v1/sessions', undefined, { token })).status, 200);
});

test('browser pairing keeps the saved credential when notification storage fails', async (t) => {
  const host = await setup(t);
  const invite = await host.pair();
  const owner = host.env.CORTEX_HOST_TOKEN;
  const view = await browser(host, invite.browser_url, owner, {
    window: { indexedDB: {} },
    setTimeout: () => {},
    loadPushSettings: async () => ({
      resetPushSettings: async () => { throw new Error('IndexedDB unavailable'); },
      pushSettings: () => null,
    }),
  });
  await view.waitFor((node) => node.text === 'IndexedDB unavailable' || node.text === 'Pairing saved. Open notification settings to reconnect notifications.');
  const token = view.storage.get('cortex.token');
  assert.equal(token, owner);
  assert.equal((await host.call('GET', '/v1/sessions', undefined, { token: owner })).status, 200);
  assert.ok(view.requests.some(({ path, request }) => path === '/v1' && request.headers.authorization === 'Bearer ' + owner));
  await view.waitFor((node) => node.text === 'IndexedDB unavailable');
});

function quotaExceededDatabase(record) {
  const state = { value: structuredClone(record) };
  const db = {
    close() {},
    transaction(_name, mode) {
      const tx = {
        error: null,
        abort() {},
        objectStore() {
          return {
            get: () => ({ result: state.value && structuredClone(state.value) }),
            put: () => {
              tx.error = new DOMException('QuotaExceededError', 'QuotaExceededError');
              queueMicrotask(() => tx.onabort?.());
              return {};
            },
            delete: () => {
              tx.error = new DOMException('QuotaExceededError', 'QuotaExceededError');
              queueMicrotask(() => tx.onabort?.());
              return {};
            },
          };
        },
      };
      if (mode !== 'readwrite') queueMicrotask(() => tx.oncomplete?.());
      return tx;
    },
  };
  return { state, open() { const request = { result: db }; queueMicrotask(() => request.onsuccess?.()); return request; } };
}

test('a failed disarm keeps the old browser token and the armed worker record', async (t) => {
  const host = await setup(t);
  const invite = await host.pair();
  const owner = host.env.CORTEX_HOST_TOKEN;
  const armed = { id: 'push_fixture', endpoint: 'https://example.invalid/push', token: owner, directAllow: true };
  const db = quotaExceededDatabase(armed);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, writable: true, value: { open: () => db.open() } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous);
    else delete globalThis.indexedDB;
  });
  const { pushEnabled } = await import('../web/push-state.js');
  const view = await browser(host, invite.browser_url, owner, {
    window: { indexedDB: {} },
    setTimeout: () => {},
  });
  await view.waitFor((node) => node.text === 'QuotaExceededError' || node.text === 'Pairing saved. Open notification settings to reconnect notifications.');
  assert.equal(view.storage.get('cortex.token'), owner);
  await view.waitFor((node) => node.text === 'QuotaExceededError');
  assert.equal(pushEnabled(db.state.value, owner), true);
  assert.equal(db.state.value.token, owner);
  assert.equal(db.state.value.phase ?? null, null);
  const savedHosts = JSON.parse(view.storage.get('cortex.hosts'));
  assert.deepEqual(savedHosts.map((pairing) => pairing.token), [owner]);
});

test('a rejected disarm shows the switch error when the old token is refused', async (t) => {
  const host = await setup(t);
  const invite = await host.pair();
  const saved = 'rejected-token';
  const view = await browser(host, invite.browser_url, saved, {
    window: { indexedDB: {} },
    setTimeout: () => {},
    loadPushSettings: async () => ({
      resetPushSettings: async () => { throw new Error('Token switch failed'); },
      pushSettings: () => null,
    }),
  });
  await view.waitFor((node) => node.text === 'Token switch failed');
  assert.equal(view.storage.get('cortex.token'), saved);
  assert.equal((await host.call('GET', '/v1/sessions', undefined, { token: saved })).status, 401);
});

test('a rejected disarm shows the switch error when the old token is limited in scope', async (t) => {
  const host = await setup(t);
  const invite = await host.pair();
  const limited = await host.device(['admin']);
  const view = await browser(host, invite.browser_url, limited.token, {
    window: { indexedDB: {} },
    setTimeout: () => {},
    loadPushSettings: async () => ({
      resetPushSettings: async () => { throw new Error('Limited switch failed'); },
      pushSettings: () => null,
    }),
  });
  await view.waitFor((node) => node.text === 'Limited switch failed');
  assert.equal(view.storage.get('cortex.token'), limited.token);
  assert.equal((await host.call('GET', '/v1', undefined, { token: limited.token })).status, 403);
  assert.equal((await host.call('GET', '/v1/devices', undefined, { token: limited.token })).status, 200);
});

test('a rejected disarm shows the switch error in the Hosts view', async (t) => {
  const host = await setup(t);
  const saved = 'rejected-token';
  const view = await browser(host, `${host.base}/#/hosts`, saved, {
    window: { indexedDB: {} },
    setTimeout: () => {},
    loadPushSettings: async () => ({
      resetPushSettings: async () => new Error('Hosts switch failed'),
      pushSettings: () => null,
    }),
  });
  await view.waitFor((node) => node.text === 'Hosts switch failed');
  assert.equal(view.storage.get('cortex.token'), saved);
});

test('public pairing guidance describes HTTPS and the authority of a scoped device', () => {
  const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
  const cliSource = readFileSync(cli, 'utf8');
  const defaults = 'When pairing scopes are omitted, the host uses read and approve if the issuer holds both.';
  const devices = 'The admin-only Devices screen preselects admin.';
  for (const file of ['README.md', 'docs/CLAIMS.md', 'docs/REACH.md', 'site/index.html', 'site/index.md',
    'site/llms.txt', 'packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt']) {
    const copy = readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
    assert.ok(copy.includes(defaults), file);
    assert.ok(copy.includes(devices), file);
    assert.doesNotMatch(copy, /The default scopes are read and approve|Device pairing defaults to read and approve/, file);
  }
  for (const file of ['packages/host/src/ops.js', 'docs/generated/openapi.json']) {
    const copy = readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
    assert.ok(copy.includes(defaults), file);
  }
  assert.match(readme, /Use HTTPS when pairing over a network/);
  assert.match(readme, /HTTP sends the pairing code, device token and host traffic in plaintext/);
  assert.match(readme, /preserve the public Host and Origin/);
  assert.match(readme, /Treat `control` as trust in the host account/);
  assert.match(cliSource, /device token with control can start agents.*Approve can allow requested agent actions/);
});

test('published iPhone pairing instructions require read scope', () => {
  const instructions = 'To pair an iPhone, issue an invitation with read scope from Devices or with the CLI.';
  const source = (path) => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8');
  for (const file of ['site/index.html', 'site/index.md', 'site/llms.txt',
    'packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt']) {
    assert.ok(source(file).includes(instructions), file);
    assert.doesNotMatch(source(file), /Pair a phone from Devices, or with the CLI\./, file);
  }
  assert.match(source('README.md'), /An iPhone invitation must include `read`\./);
  assert.match(source('docs/REACH.md'), /For an invitation with read scope, scan the QR with the iPhone Camera app/);
  assert.match(source('apps/ios/Cortex/Views/Screens.swift'), /For an invitation with read scope, scan the QR with the Camera app/);
  assert.match(source('apps/ios/Cortex/HostClient.swift'), /guard scopes\.contains\("read"\) else/);
});

test('Codex approval copy identifies the app server, fallback and full mode', async (t) => {
  const host = await setup(t);
  const guide = await host.ok('GET', '/llms.txt');
  const api = await host.ok('GET', '/openapi.json');
  const mode = api.paths['/v1/sessions'].post.requestBody.content['application/json'].schema.properties.mode.description;
  const files = ['README.md', 'site/index.html', 'site/index.md', 'docs/SUPERIORITY.md'];
  const publicText = files.map((file) => readFileSync(new URL('../../../' + file, import.meta.url), 'utf8'));
  for (const copy of [guide, mode, ...publicText]) {
    assert.match(copy, /Cortex shows supported Codex app-server command approvals and human checkpoints/);
    assert.match(copy, /The exec JSON fallback runs without Cortex approval prompts/);
    assert.match(copy, /Full runs without an approval wait/);
  }
});

test('the browser shows an unreadable revocation as unavailable and still offers revoke', async (t) => {
  const host = await setup(t);
  const device = await host.claim((await host.pair({ name: 'Unreadable device' })).code);
  writeFileSync(join(host.home, `devices.revoked.${device.id}.json`), 'not-json', { mode: 0o600 });
  const view = await browser(host, `${host.base}/#/devices`, host.env.CORTEX_HOST_TOKEN);
  await view.waitFor((node) => node.text === 'Revocation unavailable');
  const revoke = await view.waitFor((node) => node.tag === 'button' && node.children.some((child) => child.text === 'Revoke'));
  await revoke.handlers.click();
  const listed = (await host.ok('GET', '/v1/devices')).devices.find(({ id }) => id === device.id);
  assert.equal(listed.revocation_unavailable, undefined);
  assert.equal(Number.isFinite(Date.parse(listed.revoked_at)), true);
  assert.equal((await host.call('GET', '/v1/sessions', undefined, { token: device.token })).status, 401);
});

test('the browser Devices view lists, displays the pairing QR and revokes', async (t) => {
  const host = await setup(t);
  const device = await host.claim((await host.pair({ name: 'Existing device' })).code);
  const current = await host.device(['admin']);
  const view = await browser(host, `${host.base}/#/devices`, current.token);
  await view.waitFor((node) => node.text === 'Existing device');
  const form = await view.waitFor((node) => node.tag === 'form' && node.hidden === false);
  const terminalScope = await view.waitFor((node) => node.tag === 'input' && node.attrs.get('name') === 'scope' && node.value === 'terminal');
  assert.ok(!terminalScope.checked);
  await form.handlers.submit({ preventDefault() {} });
  const qr = await view.waitFor((node) => node.tag === 'img' && node.attrs.get('alt') === 'Phone pairing QR');
  assert.match(decodeURIComponent(qr.attrs.get('src')), /^data:image\/svg\+xml,<svg /);
  const browserLink = await view.waitFor((node) => node.tag === 'input' && node.value?.includes('#pair='));
  assert.deepEqual((await host.claim(new URL(browserLink.value).hash.slice('#pair='.length))).scopes, ['admin']);
  const revoke = await view.waitFor((node) => node.tag === 'button' && node.children.some((child) => child.text === 'Revoke'));
  await revoke.handlers.click();
  assert.equal((await host.ok('GET', '/v1/devices')).devices.find(({ id }) => id === device.id).revoked_at !== null, true);
});

test('QR error correction matches a published Reed-Solomon vector', async () => {
  const { reedSolomon } = await import('../src/qr.js');
  // Thonky's HELLO WORLD, version 1-M, shows the data and correction codewords.
  const words = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(reedSolomon(words, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test('QR byte-mode matrices match libqrencode at versions 1, 5 and 8', async () => {
  const { qrMatrix } = await import('../src/qr.js');
  // libqrencode 4.1.1, QR_MODE_8, QR_ECLEVEL_M, QRcode_encodeMask.
  assert.equal(qrMatrix('Hello, world!', 3).map((row) => row.join('')).join('\n'), [
    '111111101000101111111', '100000101000101000001', '101110100101001011101',
    '101110101000001011101', '101110100001001011101', '100000100001101000001',
    '111111101010101111111', '000000001111100000000', '101101110001101001011',
    '000110011000110011101', '101001100011010100011', '101111000101000011010',
    '110111101000101100001', '000000001101110010101', '111111101000001010000',
    '100000101010110101110', '101110100000010111110', '101110101100110001110',
    '101110101111101100100', '100000100111011110001', '111111101011111100100',
  ].join('\n'));
  for (const [text, mask, size, sha256] of [
    ['cortex://pair?url=http%3A%2F%2Foffice.local%3A7717&code=0123-ABCD', 5, 37, '4e3f9519d7b8bc32c3cc1c8f9df5da3a34e327fc96bcf704e0ee01fd5eed5b4c'],
    [`cortex://pair?url=https%3A%2F%2F${'a'.repeat(63)}.${'b'.repeat(20)}.example%3A7717&code=0123-ABCD`, 2, 49, 'b195d22fa571e493acb06295e171817bc6bfed4d4ed82e603937d3169a0c04b6'],
  ]) {
    const matrix = qrMatrix(text, mask);
    assert.equal(matrix.length, size);
    assert.equal(createHash('sha256').update(matrix.map((row) => row.join('')).join('')).digest('hex'), sha256);
  }
});

test('QR finders, timing, format and quiet zone are present', async () => {
  const { qrMatrix, qrSvg } = await import('../src/qr.js');
  const matrix = qrMatrix('Cortex', 0);
  const size = matrix.length;
  const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
  for (const [x, y] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    assert.deepEqual(matrix.slice(y, y + 7).map((row) => row.slice(x, x + 7).join('')), finder);
  }
  assert.equal(matrix[6].slice(8, size - 8).join(''), '10101');
  assert.equal(matrix.slice(8, size - 8).map((row) => row[6]).join(''), '10101');
  const bit = (x, y) => matrix[y][x];
  const format = [...Array.from({ length: 6 }, (_, i) => bit(8, i)), bit(8, 7), bit(8, 8), bit(7, 8),
    ...Array.from({ length: 6 }, (_, i) => bit(5 - i, 8))].reverse().join('');
  const copy = [...Array.from({ length: 8 }, (_, i) => bit(size - 1 - i, 8)),
    ...Array.from({ length: 7 }, (_, i) => bit(8, size - 7 + i))].reverse().join('');
  assert.equal(format, '101010000010010'); // Level M, mask 0.
  assert.equal(copy, format);
  assert.equal(bit(8, size - 8), 1);
  assert.match(qrSvg(matrix), /viewBox="0 0 29 29".*d="M4 4h1v1h-1z/);
});

function grayscalePng(matrix) {
  const scale = 6, size = (matrix.length + 8) * scale;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // Eight bits per gray pixel.
  const pixels = Buffer.alloc(size * (size + 1));
  for (let y = 0; y < size; y++) {
    const row = matrix[Math.floor(y / scale) - 4];
    for (let x = 0; x < size; x++) pixels[y * (size + 1) + x + 1] = row?.[Math.floor(x / scale) - 4] ? 0 : 255;
  }
  function chunk(type, data) {
    const content = Buffer.concat([Buffer.from(type), data]);
    let crc = -1;
    for (const byte of content) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    checksum.writeUInt32BE((~crc) >>> 0);
    return Buffer.concat([size, content, checksum]);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

test('zbarimg decodes a rendered phone pairing QR', async (t) => {
  if (spawnSync('zbarimg', ['--version']).error?.code === 'ENOENT') return t.skip('zbarimg is not installed');
  const dir = mkdtempSync(join(tmpdir(), 'cortex-qr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { qrMatrix } = await import('../src/qr.js');
  const link = 'cortex://pair?url=http%3A%2F%2Foffice.local%3A7717&code=0123-ABCD';
  const file = join(dir, 'pair.png');
  writeFileSync(file, grayscalePng(qrMatrix(link)));
  const { stdout } = await exec('zbarimg', ['--quiet', '--raw', file], { timeout: 5000 });
  assert.equal(stdout.trim(), link);
});

test('paired push uses the device token for worker approvals and stops at revocation', async (t) => {
  const deliveries = [];
  const pushService = createServer(async (req, res) => {
    for await (const chunk of req) { assert.ok(chunk.length); }
    deliveries.push(req.url);
    res.writeHead(201).end();
  });
  pushService.listen(0, '127.0.0.1');
  await once(pushService, 'listening');
  t.after(() => new Promise((resolve) => pushService.close(resolve)));
  const origin = `http://127.0.0.1:${pushService.address().port}`;
  const oldEndpoint = origin + '/previous';
  const endpoint = origin + '/paired';
  const ownerEndpoint = origin + '/owner-current';
  const host = await setup(t, { extra_endpoints: [oldEndpoint, endpoint, ownerEndpoint] });
  const ecdh = createECDH('prime256v1');
  const keys = { p256dh: ecdh.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  const subscribe = (endpoint, auth) => host.ok('POST', '/v1/push/subscriptions', { endpoint, keys }, auth);
  const ownerRegistrationId = 'push_abcdef1234567890abcdef1234567890';
  const ownerSubscription = await host.ok('POST', '/v1/push/subscriptions', {
    endpoint: ownerEndpoint, keys, registration_id: ownerRegistrationId,
  });
  const previous = await subscribe(oldEndpoint);
  const owner = host.env.CORTEX_HOST_TOKEN;

  // Seed notification state from the owner app, then run the installed app and worker
  // with a shared IndexedDB stub and real requests to the host and loopback push service.
  let workerState = { id: previous.id, token: owner };
  let unsubscribed = false;
  let current = { unsubscribe: async () => { current = undefined; unsubscribed = true; } };
  const registration = {
    pushManager: {
      getSubscription: async () => current,
      subscribe: async () => {
        assert.equal(current, undefined);
        return (current = { endpoint, toJSON: () => ({ endpoint, keys }) });
      },
    },
  };
  const settings = {
    window: { isSecureContext: true, PushManager: {}, Notification: {}, indexedDB: true },
    navigator: { serviceWorker: { ready: Promise.resolve(registration), register: async () => registration, getRegistration: async () => registration },
      locks: { request: (_name, action) => action() } },
  };
  const indexedDB = {
    open() {
      const open = { result: {
        close() {},
        transaction() {
          const tx = {
            abort() { queueMicrotask(() => tx.onabort()); },
            objectStore: () => ({
              get: () => result(workerState),
              put: (value) => { workerState = value; return result(); },
              delete: () => { workerState = undefined; return result(); },
            }),
          };
          const result = (value) => {
            queueMicrotask(() => tx.oncomplete());
            return { result: value };
          };
          return tx;
        },
      } };
      queueMicrotask(() => open.onsuccess());
      return open;
    },
  };
  const events = new Map(), opened = [];
  const worker = {
    location: new URL(host.base),
    addEventListener: (event, cb) => events.set(event, cb),
    clients: { matchAll: async () => [], openWindow: async (url) => opened.push(url) },
  };
  for (const [name, value] of Object.entries({
    ...settings, indexedDB, self: worker, matchMedia: () => ({ matches: true }), Notification: { permission: 'granted' },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  await import('../web/sw.js');
  const invite = await host.pair();
  const view = await browser(host, invite.browser_url, owner, settings);
  const toggle = await view.waitFor((node) => node.attrs.get('role') === 'switch' && node.disabled === false);
  const token = view.storage.get('cortex.token');
  assert.notEqual(token, owner);
  assert.equal(workerState, undefined);
  assert.ok(unsubscribed);
  assert.deepEqual((await host.ok('GET', '/v1/push/subscriptions')).subscriptions, [ownerSubscription]);
  const cleanup = view.requests.find(({ path }) => path === `/v1/push/subscriptions/${previous.id}`);
  assert.equal(cleanup.request.method, 'DELETE');
  assert.equal(cleanup.request.headers.authorization, `Bearer ${owner}`);
  const { writePushState } = await import('../web/push-state.js');
  await assert.rejects(writePushState({ id: previous.id, token: owner },
    () => view.storage.get('cortex.token') === owner));
  assert.equal(workerState, undefined);
  await toggle.handlers.change();
  assert.equal(toggle.checked, true);
  const direct = await view.waitFor((node) => node.tag === 'label' &&
    node.children.some((child) => child.text === 'Allow from notifications without reviewing the action'));
  direct.children[0].checked = true;
  await direct.children[0].handlers.change();
  assert.equal(workerState?.token, token);
  const pairedSub = workerState.id;
  const paired = { token };
  const pairedDevice = (await host.ok('GET', '/v1/devices')).devices[0];
  assert.deepEqual(pairedDevice.scopes, ['read', 'approve']);
  assert.deepEqual((await host.ok('GET', '/v1/push/subscriptions', undefined, paired)).subscriptions.map(({ id }) => id), [pairedSub]);
  assert.deepEqual(await host.ok('DELETE', `/v1/push/subscriptions/${ownerSubscription.id}`, undefined, paired), { removed: false });
  assert.equal((await host.call('POST', '/v1/push/subscriptions', { endpoint: ownerEndpoint, keys }, paired)).data.error.code, 'push_subscription_in_use');
  const collision = await host.call('POST', '/v1/push/subscriptions', {
    endpoint, keys, registration_id: ownerRegistrationId,
  }, paired);
  assert.equal(collision.status, 409);
  assert.equal(collision.data.error.code, 'push_registration_id_in_use');
  assert.deepEqual(await host.ok('POST', '/v1/push/test', {}, paired), { sent: 1, removed: 0, failed: 0 });
  assert.deepEqual(deliveries, ['/paired']);

  const session = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: host.project, prompt: 'edit one file' });
  assert.equal((await host.ok('GET', `/v1/sessions/${session.id}/wait?timeout_s=15`)).reason, 'permission_requested');
  const [permission] = (await host.ok('GET', '/v1/permissions')).permissions;
  const route = `/#/approval/${session.id}/${permission.id}`;
  const review = await browser(host, host.base + route, token, settings);
  await review.waitFor((node) => node.tag === 'div' && node.attrs.get('data-perm') === permission.id);
  assert.equal(review.requests.some(({ path }) => path === `/v1/permissions/${permission.id}`), false);
  const unrelated = await browser(host, host.base + route.replace(session.id, 'ses_000000000000'), token, settings);
  await unrelated.waitFor((node) => node.text === 'This approval is no longer waiting.');
  const readOnly = { token: (await host.device(['read'])).token };
  for (const [path, body] of [[`/v1/permissions/${permission.id}`, { decision: 'allow' }], ['/v1/push/subscriptions', { endpoint, keys }]]) {
    const refused = await host.call('POST', path, body, readOnly);
    assert.equal(refused.status, 403);
    assert.equal(refused.data.error.code, 'scope_missing');
  }
  const fetchLoopback = globalThis.fetch;
  const workerRequests = [];
  t.mock.method(globalThis, 'fetch', (path, options) => {
    if (typeof path === 'string' && path.startsWith('/v1/')) {
      workerRequests.push({ path, options });
      return fetchLoopback(host.base + path, options);
    }
    return fetchLoopback(path, options);
  });
  let answered;
  events.get('notificationclick')({
    action: 'allow',
    notification: { data: { type: 'approval_waiting', session_id: session.id, permission_id: permission.id,
      subscription: pairedSub, directAllow: true }, close() {} },
    waitUntil: (promise) => { answered = promise; },
  });
  await answered;
  assert.equal(workerRequests[0]?.options.headers.authorization, `Bearer ${token}`);
  assert.equal(workerRequests[0]?.path, `/v1/permissions/${permission.id}`);
  assert.deepEqual(opened, []);
  assert.deepEqual((await host.ok('GET', '/v1/permissions')).permissions, []);
  // The positive approval notification must reach the paired endpoint before testing revocation.
  for (let i = 0; i < 100 && deliveries.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(deliveries.slice(1).sort(), ['/owner-current', '/paired']);

  // The worker decision can return before the final session event reaches the live stream.
  assert.equal((await host.ok('GET', `/v1/sessions/${session.id}/wait?timeout_s=15`)).reason, 'turn_completed');
  const stream = await fetch(host.base + '/v1/events', {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /: ready/);
  await host.ok('DELETE', `/v1/devices/${pairedDevice.id}`);
  await expectRevokedStream(reader);
  await host.restart();
  assert.deepEqual(await host.ok('POST', '/v1/push/test', {}), { sent: 1, removed: 0, failed: 0 });

  const later = await host.ok('POST', '/v1/sessions', { agent: 'mock', cwd: host.project, prompt: 'edit again' });
  assert.equal((await host.ok('GET', `/v1/sessions/${later.id}/wait?timeout_s=15`)).reason, 'permission_requested');
  for (let i = 0; i < 100 && deliveries.length < 5; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(deliveries.slice(3), ['/owner-current', '/owner-current']);
  assert.deepEqual((await host.ok('GET', '/v1/push/subscriptions')).subscriptions.map(({ id }) => id), [ownerSubscription.id]);
});
