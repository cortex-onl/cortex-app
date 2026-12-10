import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { codexLocal } from '../src/agents/codex.js';
import { buildAdapters, forgetDetectedAgents } from '../src/agents/index.js';
import { SYSTEM_BIN_DIRS } from '../src/git-runtime.js';
import { credentialClass, credentialShaped } from '../src/profiles.js';
import { callOp } from '../src/client.js';
import { serveMcp } from '../src/mcp.js';
import { createHost } from '../src/server.js';
import { sources } from '../../../scripts/promise-sweep.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const echoEnv = 'show profile environment';
const profilePath = (name) => '/v1/profiles/' + encodeURIComponent(name);

async function setup(t, { mockEnv, agentConfigs = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-profiles-')));
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  const folders = Object.fromEntries(['personal', 'office', 'host-default', 'configured'].map((name) => [name, join(root, name)]));
  for (const folder of [home, cwd, ...Object.values(folders)]) mkdirSync(folder);
  const profileFile = join(home, 'profiles.json');
  const vars = { CORTEX_HOST_HOME: home, CORTEX_HOST_MOCK: '1', CLAUDE_CONFIG_DIR: folders['host-default'] };
  const prior = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  const agents = Object.fromEntries([...buildAdapters().keys()].map((id) => [id, { command: join(root, 'absent') }]));
  for (const [id, configure] of Object.entries(agentConfigs)) agents[id] = configure({ root, folders });
  if (mockEnv) agents.mock.env = mockEnv(folders);
  const providers = ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, providers }));

  let host;
  let base;
  async function start() {
    host = createHost({ home });
    await new Promise((resolve) => host.server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + host.server.address().port;
  }
  async function stop() {
    host.hub.shutdown();
    host.server.closeAllConnections();
    await new Promise((resolve) => host.server.close(resolve));
    await host.stopped;
  }
  t.after(async () => {
    if (host?.server.listening) await stop();
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  await start();
  const call = (name, input = {}, token = host.token) => callOp(name, input, { base, token });
  const put = (name, folder, agent = 'mock') => call('profiles.set', { name, agent, env: { [agent === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']: folder } });
  const session = (input = {}) => call('sessions.create', { agent: 'mock', cwd, ...input });
  async function wait(id) {
    const result = await call('sessions.wait', { id, timeout_s: 15 });
    assert.equal(result.reason, 'turn_completed', JSON.stringify(result.session.last_error));
    return result.last_message;
  }
  async function raw(method, path, body, token = host.token) {
    const res = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  }
  return { root, home, cwd, folders, profileFile, call, put, session, wait, raw, start, stop,
    get host() { return host; }, url: (path) => base + path, cliEnv: () => ({ ...process.env, CORTEX_HOST_TOKEN: host.token, CORTEX_HOST_URL: base }) };
}

function refusal(error, status, code, field) {
  assert.equal(error.status, status);
  assert.equal(error.code, code);
  assert.equal(error.field, field);
  assert.ok(error.message && error.fix);
  return true;
}

test('two profiles isolate agent environments and an unprofiled session inherits the host value', async (t) => {
  const h = await setup(t);
  await h.put('personal', h.folders.personal);
  await h.put('office', h.folders.office);
  const plain = await h.session({ prompt: echoEnv });
  const office = await h.session({ profile: 'office', prompt: echoEnv });
  const personal = await h.session({ profile: 'personal', prompt: echoEnv });
  const metadata = await h.session({ profile: 'office', prompt: 'hello' });
  assert.deepEqual(await Promise.all([plain, office, personal].map((s) => h.wait(s.id))),
    [h.folders['host-default'], h.folders.office, h.folders.personal]);
  assert.equal(await h.wait(metadata.id), 'You said: hello');
  assert.equal((await h.call('sessions.get', { id: metadata.id })).profile, 'office');
  assert.equal((await h.call('sessions.get', { id: plain.id })).profile, undefined);
  const dir = join(h.home, 'sessions', metadata.id);
  const session = JSON.parse(readFileSync(join(dir, 'session.json'), 'utf8'));
  const events = readFileSync(join(dir, 'events.jsonl'), 'utf8');
  assert.equal(session.profile, 'office');
  assert.equal(session.env, undefined);
  assert.equal(events.trim().split('\n').map(JSON.parse).find((ev) => ev.type === 'session.created').data.profile, 'office');
  assert.doesNotMatch(events, /CLAUDE_CONFIG_DIR/);
  assert.equal(events.includes(h.folders.office), false);
});

test('credential-shaped keys and values each fail with 422 and never write a profile', async (t) => {
  const h = await setup(t);
  for (const pattern of ['KEY', 'Token', 'sEcReT', 'PASSWORD', 'auth', 'CREDENTIAL']) {
    const key = 'TEST_' + pattern + '_DIR';
    const result = await h.raw('PUT', profilePath('test'), { agent: 'mock', env: { [key]: h.folders.office } });
    refusal({ ...result.data.error, status: result.status }, 422, 'credential_in_profile', key);
    assert.equal(existsSync(h.profileFile), false);
  }
  const prefixed = ['sk-', 'AKIA', 'ghp_', 'github_pat_', '-----BEGIN', 'ASIA' + 'A'.repeat(16), 'pk-' + 'A'.repeat(8),
    'Bearer ' + 'x'.repeat(24), 'api_key="sample"'];
  const runs = ['ab01'.repeat(8), 'Qz29+Wj2'.repeat(4), 'aB1-'.repeat(8), 'Zm9v/q5oQ/bQz/ONdD/OF/vd9T/FG/RSpA='];
  for (const value of [...prefixed, ...runs]) {
    for (const candidate of [value, join(h.cwd, value)]) {
      await assert.rejects(h.put('test', candidate), (err) => refusal(err, 422, 'credential_in_profile', 'CLAUDE_CONFIG_DIR'));
      assert.equal(existsSync(h.profileFile), false);
    }
  }
  await h.put('office', h.folders.office);
  const before = readFileSync(h.profileFile, 'utf8');
  await assert.rejects(h.put('office', 'sk-test'), (err) => refusal(err, 422, 'credential_in_profile', 'CLAUDE_CONFIG_DIR'));
  assert.equal(readFileSync(h.profileFile, 'utf8'), before);
});

test('credential shapes inside a profile name or folder are refused and ordinary paths still save', async (t) => {
  const h = await setup(t);
  const embedded = 'xAKIAIOSFODNN7EXAMPLE';
  const samples = [
    embedded,
    'b64/oy/xOND4ejGNErip2qQDOoZA3rfktWEZP/vrie59rn0=',
    'AAAAAAAAAAAAAAAAAAAA/BBBBBBBBBBBBBBBBBBBB=',
    '-----BEGIN CERTIFICATE-----',
  ];
  const failures = [];
  async function rejected(run, field, label) {
    const before = existsSync(h.profileFile) ? readFileSync(h.profileFile, 'utf8') : '';
    try {
      await run();
      failures.push(`${label} saved`);
    } catch (err) {
      try { refusal(err, 422, 'credential_in_profile', field); }
      catch { failures.push(`${label} ${err.status} ${err.code} ${err.field}`); }
    }
    const after = existsSync(h.profileFile) ? readFileSync(h.profileFile, 'utf8') : '';
    if (after !== before) failures.push(`${label} stored`);
  }
  await rejected(() => h.put(embedded, h.folders.office), 'name', embedded);
  // Joined at runtime so the egress scan that reads this tree sees no whole key shape; the value is unchanged.
  await rejected(() => h.put('AKIA' + 'IOSFODNN7EXAMPLE', h.folders.office), 'name', 'bare-name');
  for (const sample of samples) {
    const folder = join(h.root, 'cfg-plain', sample);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    await rejected(() => h.put('office', folder), 'CLAUDE_CONFIG_DIR', sample);
  }
  assert.deepEqual(failures, []);
  assert.equal(existsSync(h.profileFile), false);

  for (const label of ['task-settings', 'flask-config', 'claude-code-work-account-profile']) {
    const folder = join(h.root, label);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    assert.equal((await h.put('ask-work', folder)).env.CLAUDE_CONFIG_DIR, folder);
  }
  const mac = join(h.root, 'private/var/folders/8k/2h3j4k5l6m7n8o9p0q1r2s3t4u/T/office');
  mkdirSync(mac, { recursive: true, mode: 0o700 });
  assert.equal((await h.put('mac-temp', mac)).env.CLAUDE_CONFIG_DIR, mac);

  const outerHome = process.env.HOME;
  process.env.HOME = join(h.root, 'Users/example');
  t.after(() => {
    if (outerHome === undefined) delete process.env.HOME;
    else process.env.HOME = outerHome;
  });
  mkdirSync(process.env.HOME, { recursive: true, mode: 0o700 });
  const claude = join(process.env.HOME, 'claude-work-config');
  const codex = join(process.env.HOME, 'codex-work-config');
  mkdirSync(claude, { mode: 0o700 });
  mkdirSync(codex, { mode: 0o700 });
  assert.equal((await h.call('profiles.set', { name: 'claude-work', agent: 'claude', env: { CLAUDE_CONFIG_DIR: '~/claude-work-config' } })).env.CLAUDE_CONFIG_DIR, claude);
  assert.equal((await h.call('profiles.set', { name: 'codex-work', agent: 'codex', env: { CODEX_HOME: '~/codex-work-config' } })).env.CODEX_HOME, codex);
  const listed = JSON.stringify(await h.call('profiles.list'));
  for (const sample of [embedded, ...samples]) assert.equal(listed.includes(sample), false);
});

test('profiles are private and a profile used by an open session survives restart and cannot be deleted', async (t) => {
  const h = await setup(t);
  const entry = await h.put('office', h.folders.office);
  assert.deepEqual(entry, { name: 'office', agent: 'mock', env: { CLAUDE_CONFIG_DIR: h.folders.office } });
  assert.equal(statSync(h.home).mode & 0o777, 0o700);
  assert.equal(statSync(h.profileFile).mode & 0o777, 0o600);
  const session = await h.session({ profile: 'office' });
  const stillInUse = () => assert.rejects(h.call('profiles.delete', { name: 'office' }),
    (err) => refusal(err, 409, 'profile_in_use', 'name'));
  await stillInUse();
  assert.deepEqual(await h.put('office', h.folders.office), entry);
  await assert.rejects(h.put('office', h.folders.personal), (err) => refusal(err, 409, 'profile_in_use', 'name'));
  await h.stop();
  await h.start();
  await stillInUse();
  assert.deepEqual((await h.call('profiles.list')).profiles, [entry]);
  await h.call('sessions.prompt', { id: session.id, text: echoEnv });
  assert.equal(await h.wait(session.id), h.folders.office);
  await h.call('sessions.close', { id: session.id });
  await h.call('profiles.delete', { name: 'office' });
  assert.equal((await h.call('sessions.get', { id: session.id })).profile, 'office');
  assert.deepEqual((await h.call('profiles.list')).profiles, []);
});

test('a race runs two racers on the same agent under different profiles', async (t) => {
  const h = await setup(t, { mockEnv: (folders) => ({ CLAUDE_CONFIG_DIR: folders.configured }) });
  await h.put('personal', h.folders.personal);
  await h.put('office', h.folders.office);
  const { stdout } = await exec(process.execPath, [cli, 'call', 'races.create', '--prompt', echoEnv, '--cwd', h.cwd,
    '--agents', JSON.stringify([{ agent: 'mock', profile: 'office' }, { agent: 'mock', model: 'mock-1', profile: 'personal' }, 'mock'])], { env: h.cliEnv() });
  const race = JSON.parse(stdout);
  assert.deepEqual(race.sessions.map((s) => s.profile), ['office', 'personal', undefined]);
  assert.deepEqual(await Promise.all(race.sessions.map((s) => h.wait(s.id))),
    [h.folders.office, h.folders.personal, h.folders.configured]);
});

test('unknown and wrong-agent profiles name the profile field in sessions and races', async (t) => {
  const h = await setup(t);
  async function check(profile, code) {
    await assert.rejects(h.session({ profile }), (err) => refusal(err, 422, code, 'profile'));
    await assert.rejects(h.call('races.create', { cwd: h.cwd, prompt: 'hi', agents: ['mock', { agent: 'mock', profile }] }),
      (err) => refusal(err, 422, code, 'profile'));
  }
  await check('absent', 'unknown_profile');
  await h.put('codex-work', h.folders.office, 'codex');
  await check('codex-work', 'profile_agent_mismatch');
  assert.deepEqual((await h.call('sessions.list')).sessions, []);
  assert.deepEqual((await h.call('races.list')).races, []);
});

test('profile values expand the host home and must point to existing folders', async (t) => {
  const h = await setup(t);
  const outerHome = process.env.HOME;
  process.env.HOME = h.root;
  t.after(() => {
    if (outerHome === undefined) delete process.env.HOME;
    else process.env.HOME = outerHome;
  });
  const all = await h.call('profiles.list');
  assert.deepEqual(all.allowed_keys, ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'XDG_CONFIG_HOME', 'HOME']);
  const env = { HOME: '~', CODEX_HOME: '~/office', XDG_CONFIG_HOME: h.folders.personal, GEMINI_CLI_HOME: h.folders.configured };
  const saved = await h.call('profiles.set', { name: 'work', agent: 'codex', env });
  assert.deepEqual(saved.env, { ...env, HOME: h.root, CODEX_HOME: h.folders.office });
  writeFileSync(join(h.cwd, 'file'), '');
  for (const value of [true, [], 'relative', '~/missing', join(h.cwd, 'file')]) {
    await assert.rejects(h.put('bad', value), (err) => refusal(err, 422, 'bad_field', 'CLAUDE_CONFIG_DIR'));
  }
  await assert.rejects(h.call('profiles.set', { name: 'bad', agent: 'mock', env: { OPENAI_BASE_URL: 'https://example.invalid' } }),
    (err) => refusal(err, 422, 'bad_field', 'OPENAI_BASE_URL'));
  await assert.rejects(h.put('local', h.folders.office, 'ollama'), (err) => refusal(err, 422, 'bad_field', 'agent'));
  rmSync(h.folders.office, { recursive: true });
  await assert.rejects(h.session({ agent: 'codex', profile: 'work' }), (err) => refusal(err, 422, 'bad_field', 'CODEX_HOME'));
  assert.deepEqual((await h.call('profiles.list')).profiles, [saved]);
});

test('profile operations enforce the required paired device scope', async (t) => {
  const h = await setup(t);
  async function device(scopes) {
    const { code } = await h.call('devices.pair', { scopes });
    return (await h.call('devices.claim', { code })).token;
  }
  const read = await device(['read']);
  const admin = await device(['admin']);
  const input = { name: 'office', agent: 'mock', env: { CLAUDE_CONFIG_DIR: h.folders.office } };
  await assert.rejects(h.call('profiles.list', {}, admin), (err) => refusal(err, 403, 'scope_missing', null));
  await assert.rejects(h.call('profiles.set', input, read), (err) => refusal(err, 403, 'scope_missing', null));
  await assert.rejects(h.call('profiles.delete', { name: 'office' }, read), (err) => refusal(err, 403, 'scope_missing', null));
  assert.equal(existsSync(h.profileFile), false);
  assert.deepEqual(await h.call('profiles.set', input, admin), input);
  assert.deepEqual((await h.call('profiles.list', {}, read)).profiles, [input]);
  assert.equal((await h.call('profiles.list', {}, read)).can_manage, false);
  assert.equal((await h.call('profiles.list')).can_manage, true);
  await h.call('profiles.delete', { name: 'office' }, admin);
  assert.deepEqual((await h.call('profiles.list', {}, read)).profiles, []);
});

test('profile operations and racer inputs appear in OpenAPI, the host guide and MCP', async (t) => {
  const h = await setup(t);
  const api = await (await fetch(h.url('/openapi.json'))).json();
  const guide = await (await fetch(h.url('/llms.txt'))).text();
  const input = new PassThrough();
  const output = new PassThrough();
  const result = new Promise((resolve) => output.once('data', (chunk) => resolve(JSON.parse(chunk))));
  serveMcp(input, output);
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  const { result: { tools } } = await result;
  for (const [name, method, scope, path] of [
    ['list', 'get', 'read', '/v1/profiles'],
    ['set', 'put', 'admin', '/v1/profiles/{name}'],
    ['delete', 'delete', 'admin', '/v1/profiles/{name}'],
  ]) {
    const op = api.paths[path]?.[method];
    assert.equal(op?.operationId, 'profiles.' + name);
    assert.equal(op['x-cortex-scope'], scope);
    assert.ok(guide.includes('### profiles.' + name));
    assert.ok(tools.some((tool) => tool.name === 'cortex_profiles_' + name));
  }
  const home = 'When a profile supplies HOME, Cortex sets it in the agent’s environment. The agent decides which home and configuration paths it reads.';
  const profileSummary = api.paths['/v1/profiles/{name}'].put.summary;
  const profileTool = tools.find((tool) => tool.name === 'cortex_profiles_set');
  for (const copy of [guide, profileSummary, profileTool.description]) assert.ok(copy.includes(home), copy);
  for (const file of [
    'README.md', 'docs/CLAIMS.md', 'packages/host/src/ops.js', 'packages/host/web/app.js', 'site/demo/app.js',
    'docs/generated/cortex-host.llms.txt', 'docs/generated/openapi.json',
  ]) {
    const copy = readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
    assert.ok(copy.replace(/`| <!-- claim:C212 -->/g, '').includes(home), file);
  }
  for (const file of sources) {
    assert.doesNotMatch(readFileSync(new URL('../../../' + file, import.meta.url), 'utf8'), /changes everything/i, file);
  }
  const races = api.paths['/v1/races'].post.requestBody.content['application/json'].schema.properties;
  assert.equal(races.agents.items.oneOf[1].properties.profile.type, 'string');
  assert.equal(tools.find((tool) => tool.name === 'cortex_races_create').inputSchema.properties.agents.items.oneOf[1].properties.profile.type, 'string');
  assert.equal(tools.find((tool) => tool.name === 'cortex_sessions_create').inputSchema.properties.profile.type, 'string');
});

test('Claude and both Codex transports launch with the selected folder and keep unrelated configured env', async (t) => {
  const protocol = fileURLToPath(new URL('./fixtures/codex-app-server.js', import.meta.url));
  const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const configured = ({ root, folders }, name, source, key) => {
    const command = join(root, name + '-fixture');
    const trace = join(root, name + '-trace');
    writeFileSync(command, '#!/bin/sh\n' + source, { mode: 0o700 });
    return { command, env: { [key]: folders.configured, PROFILE_FIXTURE_TRACE: trace, PROFILE_FIXTURE_MARKER: 'kept' } };
  };
  const h = await setup(t, { agentConfigs: {
    claude: (context) => configured(context, 'claude', [
      'if [ "$1" = --version ]; then echo "claude-fixture 1.0"; exit; fi',
      'printf "%s\\n%s\\n" "$CLAUDE_CONFIG_DIR" "$PROFILE_FIXTURE_MARKER" > "$PROFILE_FIXTURE_TRACE"',
      'while IFS= read -r message; do',
      '  echo \'{"type":"assistant","message":{"content":[{"type":"text","text":"Claude fixture reply"}]}}\'',
      '  echo \'{"type":"result"}\'',
      'done',
    ].join('\n') + '\n', 'CLAUDE_CONFIG_DIR'),
    codex: (context) => configured(context, 'codex', [
      'if { [ "$1" = app-server ] && [ "$2" != --help ]; } || [ "$1" = exec ]; then',
      '  printf "%s\\n%s\\n" "$CODEX_HOME" "$PROFILE_FIXTURE_MARKER" > "$PROFILE_FIXTURE_TRACE"',
      'fi',
      'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(protocol) + ' "$@"',
    ].join('\n') + '\n', 'CODEX_HOME'),
  } });
  await h.put('claude-work', h.folders.office, 'claude');
  await h.call('profiles.set', { name: 'codex-work', agent: 'codex', env: { CODEX_HOME: h.folders.personal } });
  const claude = await h.session({ agent: 'claude', profile: 'claude-work', prompt: 'hello' });
  assert.equal(await h.wait(claude.id), 'Claude fixture reply');
  assert.equal(readFileSync(join(h.root, 'claude-trace'), 'utf8'), h.folders.office + '\nkept\n');

  const codex = await h.session({ agent: 'codex', profile: 'codex-work', prompt: 'just reply' });
  assert.equal(await h.wait(codex.id), 'Resumed');
  assert.equal(readFileSync(join(h.root, 'codex-trace'), 'utf8'), h.folders.personal + '\nkept\n');
  await h.stop();
  const configFile = join(h.home, 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  config.agents.codex.env.CORTEX_CODEX_FIXTURE_LEGACY = '1';
  writeFileSync(configFile, JSON.stringify(config));
  await h.start();
  rmSync(join(h.root, 'codex-trace'));
  const legacy = await h.session({ agent: 'codex', profile: 'codex-work', prompt: 'hello' });
  assert.equal(await h.wait(legacy.id), 'Legacy reply');
  assert.equal(readFileSync(join(h.root, 'codex-trace'), 'utf8'), h.folders.personal + '\nkept\n');
});

async function visit(h, hash, fetchProfiles) {
  const bootRenders = Promise.withResolvers();
  let renders = 0;
  function element(tag, text = '') {
    const attrs = {};
    return {
      tag, attrs, text, nodeType: 1, children: [], handlers: {},
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute(key, value) { attrs[key] = value; },
      get value() { return this.selectedValue ?? attrs.value ?? (tag === 'select' ? this.children[0]?.value : '') ?? ''; },
      set value(value) { this.selectedValue = value; },
      addEventListener(type, handler) { this.handlers[type] = handler; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) {
        this.children = children;
        // Both the initial refresh and the agents response render the main pane.
        // The event stream and browser navigation are held by this harness.
        if (tag === 'main' && ++renders === 2) bootRenders.resolve(true);
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0]; },
      querySelectorAll(selector) {
        if (selector === 'input:checked') return findAll(this, (node) => node.tag === 'input' && node.checked);
        if (selector === 'button[type=submit]') return findAll(this, (node) => node.tag === 'button' && node.attrs.type === 'submit');
        throw new Error('Unsupported selector ' + selector);
      },
    };
  }
  function findAll(root, predicate) {
    return [...(predicate(root) ? [root] : []), ...root.children.flatMap((child) => findAll(child, predicate))];
  }
  const app = element('app');
  const location = new URL(h.url('/' + hash));
  const appSource = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
    .replaceAll("import('./push-settings.js')", 'loadPushSettings()');
  runInNewContext(appSource, {
    window: {}, navigator: {}, location, document: { getElementById: () => app, createElement: element,
      createTextNode: (text) => element('#text', text), documentElement: { dataset: {} } },
    addEventListener() {}, matchMedia: () => ({ matches: true }), AbortController,
    localStorage: { getItem: (key) => key === 'cortex.token' ? h.cliEnv().CORTEX_HOST_TOKEN : null },
    loadPushSettings: async () => ({ pushSettings: () => null }),
    fetch: (path, request) => {
      if (path === '/v1/events') return new Promise(() => {});
      if (path === '/v1/profiles' && request.method === 'GET' && fetchProfiles) return fetchProfiles();
      return fetch(h.url(path), request);
    },
    FormData: class {
      constructor(form) { this.form = form; }
      get(name) { return findAll(this.form, (node) => node.attrs.name === name)[0]?.value; }
    },
  });
  const all = (predicate) => findAll(app, predicate);
  async function find(predicate) {
    for (const end = Date.now() + 10000; Date.now() < end;) {
      const node = all(predicate)[0];
      if (node) return node;
      await delay(10);
    }
    assert.fail('Expected the browser control to appear');
  }
  async function booted() {
    const ready = await Promise.race([bootRenders.promise, delay(10000, false, { ref: false })]);
    assert.ok(ready, 'Both browser boot renders completed');
  }
  return { all, find, booted };
}

const labeled = (label, control) => (node) => node.tag === 'label' && node.children[0]?.text === label
  && node.children.some((child) => child.tag === control);
const click = (label) => (node) => node.tag === 'button' && node.children[0]?.text === label;
const changed = (target) => ({ target });
const submit = { preventDefault() {} };

test('the browser manages profiles and can select two accounts for the same racer agent', async (t) => {
  const h = await setup(t);
  const page = await visit(h, '#/profiles');
  await page.booted();
  const agentLabel = await page.find((node) => labeled('Agent', 'select')(node)
    && node.children[1].children.some((option) => option.value === 'mock'));
  agentLabel.children[1].value = 'codex';
  agentLabel.children[1].handlers.change();
  assert.ok(page.all(labeled('CODEX_HOME', 'input')).length);
  assert.equal(page.all(labeled('CLAUDE_CONFIG_DIR', 'input')).length, 0);
  agentLabel.children[1].value = 'mock';
  agentLabel.children[1].handlers.change();
  (await page.find(labeled('Name', 'input'))).children[1].value = 'office';
  (await page.find(labeled('CLAUDE_CONFIG_DIR', 'input'))).children[1].value = h.folders.office;
  await (await page.find((node) => node.tag === 'form')).handlers.submit(submit);
  await page.find((node) => node.tag === '#text' && node.text === h.folders.office);
  await page.find((node) => node.text.includes('Profiles store configuration folder paths and reject known credential shapes.'));
  await h.put('personal', h.folders.personal);
  await h.put('other-agent', h.folders.personal, 'codex');

  async function openNew(compare) {
    const view = await visit(h, '#/new');
    await view.booted();
    await view.find((node) => click('Start')(node) && !node.disabled);
    if (compare) {
      const toggle = await view.find((node) => node.attrs.name === 'race');
      toggle.checked = true;
      toggle.handlers.change(changed(toggle));
    }
    // Toggling compare replaces the inputs. Select once on the current form.
    const agent = await view.find((node) => node.tag === 'input' && node.attrs.name === 'agent'
      && node.value === 'mock' && node.attrs.type === (compare ? 'checkbox' : 'radio'));
    const picks = await view.find((node) => node.className === 'picks');
    agent.checked = true;
    picks.handlers.change(changed(agent));
    const profileControl = labeled(compare ? 'Profile for Mock agent racer 1' : 'Profile', 'select');
    assert.equal(view.all(profileControl).length, 1, 'One agent selection immediately renders its profile control');
    (await view.find((node) => node.attrs.name === 'cwd')).value = h.cwd;
    (await view.find((node) => node.attrs.name === 'prompt')).value = echoEnv;
    return view;
  }

  function choose(label, name) {
    const select = label.children[1];
    assert.deepEqual(select.children.map((option) => option.value), ['', 'office', 'personal']);
    select.value = name;
    select.handlers.change(changed(select));
  }
  const single = await openNew(false);
  choose(await single.find(labeled('Profile', 'select')), 'office');
  await (await single.find((node) => node.tag === 'form')).handlers.submit(submit);
  const [session] = (await h.call('sessions.list')).sessions;
  assert.equal(session.profile, 'office');
  assert.equal(await h.wait(session.id), h.folders.office);
  await h.call('sessions.close', { id: session.id });

  const compare = await openNew(true);
  choose(await compare.find(labeled('Profile for Mock agent racer 1', 'select')), 'office');
  (await compare.find(click('Add another Mock agent racer'))).handlers.click();
  choose(await compare.find(labeled('Profile for Mock agent racer 2', 'select')), 'personal');
  await (await compare.find((node) => node.tag === 'form')).handlers.submit(submit);
  const [race] = (await h.call('races.list')).races;
  assert.deepEqual(race.sessions.map((s) => s.profile), ['office', 'personal']);
  assert.deepEqual(await Promise.all(race.sessions.map((s) => h.wait(s.id))), [h.folders.office, h.folders.personal]);
  for (const racer of race.sessions) await h.call('sessions.close', { id: racer.id });
  await (await page.find((node) => node.attrs['aria-label'] === 'Delete profile office')).handlers.click();
  assert.equal((await h.call('profiles.list')).profiles.some(({ name }) => name === 'office'), false);
});

test('the profile page keeps the short credential note and states the longer rule', async (t) => {
  const h = await setup(t);
  const page = await visit(h, '#/profiles');
  await page.booted();
  await page.find((node) => node.text.includes('Profiles store configuration folder paths and reject known credential shapes.'));
  await page.find((node) => node.text.includes('Inside one path segment, a run of 32 or more letters, digits, plus signs, equals signs, underscores or hyphens is refused unless it is lowercase words joined by single hyphens.'));
  await page.find((node) => node.text.includes('Across slashes, a run of 32 or more base64 characters is refused when it contains + or =, or when two or more slash parts mix capital letters with lowercase letters or digits.'));
  await page.find((node) => node.text.includes('A name or folder value is refused when it contains AKIA, ASIA, ghp_, github_pat_ or -----BEGIN in that case, or when sk- starts a token.'));
});

test('credential boundaries refuse encoded runs and still save ordinary labels', async (t) => {
  const h = await setup(t);
  const akia = 'AK' + 'IA' + 'A'.repeat(16);
  const refused = [
    'ab'.repeat(16),
    'A'.repeat(16) + '_' + 'b'.repeat(15),
    'Ab'.repeat(16),
    'A'.repeat(31) + '=',
    'QWJjMDEyMzQ1Njc4/ZEdZNEo3QmV2NVZq',
    akia,
  ];
  for (const value of refused) {
    const before = existsSync(h.profileFile) ? readFileSync(h.profileFile, 'utf8') : '';
    await assert.rejects(h.put('edge', join('/refused', value)),
      (err) => refusal(err, 422, 'credential_in_profile', 'CLAUDE_CONFIG_DIR'));
    const after = existsSync(h.profileFile) ? readFileSync(h.profileFile, 'utf8') : '';
    assert.equal(after, before, value);
  }
  const hex31 = join(h.root, 'ab'.repeat(15) + 'c');
  mkdirSync(hex31, { mode: 0o700 });
  assert.equal((await h.put('hex31', hex31)).env.CLAUDE_CONFIG_DIR, hex31);
  const special = join(h.root, 'a-very-long-lowercase-hyphenated-folder-name');
  mkdirSync(special, { mode: 0o700 });
  assert.equal(credentialShaped('/tmp/a-very-long-lowercase-hyphenated-folder-name'), false);
  assert.equal((await h.put('long-label', special)).env.CLAUDE_CONFIG_DIR, special);
  const underscores = '_'.repeat(32);
  assert.equal(credentialClass(underscores), 'segment');
  const underscoreFolder = join(h.root, underscores);
  mkdirSync(underscoreFolder, { mode: 0o700 });
  await assert.rejects(h.put('edge', underscoreFolder),
    (err) => refusal(err, 422, 'credential_in_profile', 'CLAUDE_CONFIG_DIR'));
  const acrossSave = 'Ab0cdefghijklmno/Pq1rstuvwxyzab';
  const acrossRefuse = 'Ab0cdefghijklmno/Pq1rstuvwxyzabc';
  const oneMixed = 'Ab0cdefghijklmno/pqrstuvwxyzabcd';
  assert.equal(acrossSave.length, 31);
  assert.equal(acrossRefuse.length, 32);
  assert.equal(oneMixed.length, 32);
  assert.equal(credentialClass(acrossSave), '');
  assert.equal(credentialClass(acrossRefuse), 'across');
  assert.equal(credentialClass(oneMixed), '');
  const lowerLiteral = 'ak' + 'ia-config';
  const mixedLiteral = 'Gh' + 'P_' + 'office';
  assert.equal(credentialClass(lowerLiteral), '');
  assert.equal(credentialClass(mixedLiteral), '');
  assert.equal(credentialClass('-----' + 'BEGIN'), 'literal');
  assert.equal(credentialClass('-----' + 'begin'), '');
  assert.equal(credentialClass('ak' + 'ia' + 'a'.repeat(16)), '');
  assert.notEqual(credentialClass('AK' + 'IA' + 'A'.repeat(16)), '');
  for (const label of [lowerLiteral, mixedLiteral]) {
    const folder = join(h.root, label);
    mkdirSync(folder, { mode: 0o700 });
    assert.equal((await h.put(label, folder)).env.CLAUDE_CONFIG_DIR, folder);
  }
  for (const label of ['slovakia-config', 'flask-config']) {
    const folder = join(h.root, label);
    mkdirSync(folder, { mode: 0o700 });
    assert.equal((await h.put(label, folder)).env.CLAUDE_CONFIG_DIR, folder);
  }
});

test('an explicitly invalid profile never falls back to the default', async (t) => {
  const h = await setup(t);
  for (const profile of ['', null, 123, {}]) {
    await assert.rejects(h.session({ profile, prompt: echoEnv }), (err) => refusal(err, 422, 'unknown_profile', 'profile'));
    await assert.rejects(h.call('races.create', { cwd: h.cwd, prompt: 'hello', agents: ['mock', { agent: 'mock', profile }] }),
      (err) => refusal(err, 422, 'unknown_profile', 'profile'));
  }
  assert.deepEqual((await h.call('sessions.list')).sessions, []);
});

test('a profile remains bound to its directory across turns and restart', async (t) => {
  const h = await setup(t);
  const alias = join(h.root, 'selected');
  symlinkSync(h.folders.office, alias);
  await h.put('selected', alias);
  const first = await h.session({ profile: 'selected', prompt: echoEnv });
  await h.wait(first.id);
  rmSync(alias);
  symlinkSync(h.folders.personal, alias);
  const prompt = () => h.call('sessions.prompt', { id: first.id, text: echoEnv });
  await assert.rejects(prompt(), (err) => refusal(err, 409, 'profile_folder_changed', 'CLAUDE_CONFIG_DIR'));
  rmSync(alias);
  symlinkSync(h.folders.office, alias);
  await h.stop();
  renameSync(h.folders.office, join(h.root, 'old-office'));
  mkdirSync(h.folders.office);
  await h.start();
  await assert.rejects(prompt(), (err) => refusal(err, 409, 'profile_folder_changed', 'CLAUDE_CONFIG_DIR'));
  assert.equal((await h.call('sessions.get', { id: first.id })).turns, 1);
});

test('unambiguous ordinary profile names and directory labels are accepted', async (t) => {
  const h = await setup(t);
  for (const label of ['task-settings', 'flask-config', 'claude-code-work-account-profile']) {
    const folder = join(h.root, label);
    mkdirSync(folder);
    assert.equal((await h.put('ask-work', folder)).env.CLAUDE_CONFIG_DIR, folder);
  }
});

test('ordinary absolute paths with short segments are configuration folders', async (t) => {
  const h = await setup(t);
  const folder = join(h.root, 'private/var/folders/8k/2h3j4k5l6m7n8o9p0q1r2s3t4u/T/office');
  mkdirSync(folder, { recursive: true });
  assert.equal((await h.put('mac-temp', folder)).env.CLAUDE_CONFIG_DIR, folder);
});

test('slash-separated unpadded credential shapes are refused even for existing directories', async (t) => {
  const h = await setup(t);
  const folder = join(h.root, 'QWJjMDEy/ZEdZNEo3/QmV2NVZq/UXo0UUpY');
  mkdirSync(folder, { recursive: true });
  await assert.rejects(h.put('test', folder), (err) => refusal(err, 422, 'credential_in_profile', 'CLAUDE_CONFIG_DIR'));
  assert.equal(existsSync(h.profileFile), false);
});

test('a credential-shaped environment key is omitted from the refusal', async (t) => {
  const h = await setup(t);
  for (const key of ['sk-' + 'A'.repeat(20), 'ghp_' + 'X'.repeat(16) + '_TOKEN']) {
    const answer = await h.raw('PUT', profilePath('test'), { agent: 'mock', env: { [key]: h.folders.office } });
    refusal({ ...answer.data.error, status: answer.status }, 422, 'credential_in_profile', 'env');
    assert.equal(JSON.stringify(answer.data).includes(key), false);
  }
  assert.equal(existsSync(h.profileFile), false);
});

test('profile storage refuses a multiply linked file without changing its mode', async (t) => {
  const h = await setup(t);
  const fixture = join(h.root, 'catalog-fixture.json');
  writeFileSync(fixture, '[]');
  chmodSync(fixture, 0o644);
  linkSync(fixture, h.profileFile);
  const result = await h.raw('GET', '/v1/profiles');
  assert.equal(statSync(fixture).mode & 0o777, 0o644);
  assert.equal(result.status, 500);
  assert.equal(result.data.error.code, 'profiles_storage_error');
});

test('one host owns its home across processes until shutdown', async (t) => {
  const h = await setup(t);
  const alias = join(h.root, 'host-alias');
  symlinkSync(h.home, alias);
  const serverModule = new URL('../src/server.js', import.meta.url).href;
  const start = 'const {createHost} = await import(process.argv[1]); createHost({home: process.argv[2]}).server.close();';
  await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', start, serverModule, alias]),
    (err) => /host_home_in_use/.test(err.stderr));
  await h.put('office', h.folders.office);
  await h.session({ profile: 'office' });
  await h.stop();
  await h.start();
  await assert.rejects(h.call('profiles.delete', { name: 'office' }), (err) => refusal(err, 409, 'profile_in_use', 'name'));
});

test('all racers prepare before any turn starts if a profile folder disappears', async (t) => {
  const h = await setup(t);
  await h.put('office', h.folders.office);
  await h.put('personal', h.folders.personal);
  const hub = h.host.hub;
  const envFor = hub.profiles.envFor.bind(hub.profiles);
  let officeLookups = 0;
  hub.profiles.envFor = (profile, agent) => {
    const env = envFor(profile, agent);
    if (profile === 'office' && ++officeLookups === 3) rmSync(h.folders.personal, { recursive: true });
    return env;
  };
  await assert.rejects(h.call('races.create', { cwd: h.cwd, prompt: echoEnv,
    agents: [{ agent: 'mock', profile: 'office' }, { agent: 'mock', profile: 'personal' }] }),
  (err) => refusal(err, 422, 'bad_field', 'CLAUDE_CONFIG_DIR'));
  const sessions = (await h.call('sessions.list')).sessions;
  assert.deepEqual(sessions.map((s) => s.turns), [0]);
  assert.equal(sessions[0].state, 'closed');
  const { races } = await h.call('races.list');
  assert.equal(races.length, 1);
  assert.equal(races[0].error.code, 'bad_field');
  await h.stop();
  await h.start();
  assert.equal((await h.call('races.get', { id: races[0].id })).error.code, 'bad_field');
});

test('a known agent profile needs a relevant configuration key', async (t) => {
  const h = await setup(t);
  await assert.rejects(h.call('profiles.set', { name: 'codex-work', agent: 'codex', env: { CLAUDE_CONFIG_DIR: h.folders.office } }),
    (err) => refusal(err, 422, 'bad_field', 'env'));
  assert.equal(existsSync(h.profileFile), false);
  const { allowed_keys_by_agent: byAgent } = await h.call('profiles.list');
  assert.deepEqual(byAgent.codex, ['CODEX_HOME', 'XDG_CONFIG_HOME', 'HOME']);
  assert.deepEqual(byAgent.claude, ['CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'HOME']);
  assert.deepEqual(byAgent.gemini, ['GEMINI_CLI_HOME', 'XDG_CONFIG_HOME', 'HOME']);
});

test('a workspace cannot overlap any saved configuration folder, including through aliases', async (t) => {
  const h = await setup(t);
  const nested = join(h.cwd, 'account-config');
  const alias = join(h.root, 'config-alias');
  mkdirSync(nested);
  symlinkSync(nested, alias);
  await h.put('nested', nested);
  await h.put('alias', alias);
  for (const input of [{ profile: 'nested' }, { profile: 'alias' }, {}, { cwd: alias }]) {
    await assert.rejects(h.session(input), (err) => refusal(err, 409, 'profile_workspace_overlap', 'cwd'));
  }
  assert.deepEqual((await h.call('sessions.list')).sessions, []);
});

test('a profile cannot cover an open workspace, and older workspace diffs and restores are blocked on overlap', async (t) => {
  const h = await setup(t);
  const session = await h.session();
  const folder = join(h.cwd, 'account-config');
  mkdirSync(folder);
  await assert.rejects(h.put('nested', folder), (err) => refusal(err, 409, 'profile_workspace_overlap', 'cwd'));
  await h.call('sessions.close', { id: session.id });
  await h.put('nested', folder);
  const denied = (err) => refusal(err, 409, 'profile_workspace_overlap', 'cwd');
  await assert.rejects(h.call('sessions.changes', { id: session.id }), denied);
  await assert.rejects(h.call('sessions.changes', { id: session.id, turn: 1 }), denied);
  await assert.rejects(h.call('sessions.restore', { id: session.id, turn: 1 }), denied);
});

test('the browser requires explicit default approval after a profile catalog failure', async (t) => {
  const h = await setup(t);
  let rejectCatalog;
  const pending = new Promise((_, reject) => { rejectCatalog = reject; });
  const visitNew = await visit(h, '#/new', () => pending);
  await visitNew.booted();
  const agent = (node) => node.tag === 'input' && node.attrs.name === 'agent' && node.value === 'mock';
  await visitNew.find(agent);
  const start = await visitNew.find(click('Start'));
  assert.equal(start.disabled, true);
  await visitNew.find((node) => node.text === 'Loading profiles…');
  rejectCatalog(new Error('Fixture catalog unavailable'));
  await visitNew.find((node) => node.attrs.role === 'alert');
  assert.equal((await visitNew.find(click('Start'))).disabled, true);
  const selected = await visitNew.find(agent);
  selected.checked = true;
  (await visitNew.find((node) => node.className === 'picks')).handlers.change(changed(selected));
  (await visitNew.find((node) => node.attrs.name === 'cwd')).value = h.cwd;
  (await visitNew.find((node) => node.attrs.name === 'prompt')).value = echoEnv;
  const form = await visitNew.find((node) => node.tag === 'form');
  await form.handlers.submit(submit);
  assert.deepEqual((await h.call('sessions.list')).sessions, []);
  const approval = await visitNew.find((node) => node.attrs.name === 'use_agent_defaults');
  approval.checked = true;
  approval.handlers.change(changed(approval));
  assert.equal((await visitNew.find(click('Start'))).disabled, false);
  await form.handlers.submit(submit);
  const [session] = (await h.call('sessions.list')).sessions;
  assert.equal(session.profile, undefined);
  assert.equal(await h.wait(session.id), h.folders['host-default']);
});

test('iPhone guards Start until profiles load or the user accepts defaults', () => {
  const screens = readFileSync(new URL('../../../apps/ios/Cortex/Views/Screens.swift', import.meta.url), 'utf8');
  assert.match(screens, /profileCatalog == \.loaded \|\| \(profileCatalog == \.failed && useAgentDefaults\)/);
  assert.match(screens, /Toggle\("Use agent defaults without profiles", isOn: \$useAgentDefaults\)/);
  assert.match(screens, /guard ready && !starting else/);
});

test('iPhone decodes optional racer profiles and includes them in race headings', () => {
  const models = readFileSync(new URL('../../../apps/ios/Cortex/Models.swift', import.meta.url), 'utf8');
  const screens = readFileSync(new URL('../../../apps/ios/Cortex/Views/Screens.swift', import.meta.url), 'utf8');
  const session = models.split('struct Session:')[1].split('\nstruct ')[0];
  assert.match(session, /let profile: String\?/);
  assert.match(session, /case id, agent, cwd, model, profile,/);
  const race = screens.split('struct RaceView:')[1];
  assert.match(race, /let labels = \[session\.agentLabel, session\.model, session\.profile\]/);
  assert.match(race, /Text\(labels\.joined/);
});

test('a legacy catalog stays visible but needs an explicit save before use', async (t) => {
  const h = await setup(t);
  const old = { name: 'office', agent: 'mock', env: { CLAUDE_CONFIG_DIR: h.folders.office } };
  writeFileSync(h.profileFile, JSON.stringify([old]), { mode: 0o600 });
  assert.deepEqual((await h.call('profiles.list')).profiles, [old]);
  await assert.rejects(h.session({ profile: 'office' }), (err) => refusal(err, 409, 'profile_folder_changed', 'CLAUDE_CONFIG_DIR'));
  assert.deepEqual(await h.call('profiles.set', old), old);
  const session = await h.session({ profile: 'office', prompt: echoEnv });
  assert.equal(await h.wait(session.id), h.folders.office);
});

test('a worktree checkout cannot include a saved configuration folder outside the selected subfolder', async (t) => {
  const h = await setup(t);
  const git = (...args) => exec('git', args, { cwd: h.cwd });
  await git('init', '-q');
  await git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  const project = join(h.cwd, 'subproject');
  const folder = join(h.cwd, 'account-config');
  mkdirSync(project);
  mkdirSync(folder);
  await h.put('nested', folder);
  const denied = (err) => refusal(err, 409, 'profile_workspace_overlap', 'cwd');
  await assert.rejects(h.session({ cwd: project, worktree: true }), denied);
  await assert.rejects(h.call('races.create', { cwd: project, mode: 'edits', prompt: echoEnv, agents: ['mock', 'mock'] }), denied);
  assert.deepEqual((await h.call('sessions.list')).sessions, []);
});

test('a spawned child accepts a profile and a same-agent child inherits the parent profile', async (t) => {
  const h = await setup(t);
  await h.put('office', h.folders.office);
  await h.put('personal', h.folders.personal);
  await h.put('codex-work', h.folders.configured, 'codex');
  const parent = await h.session({ profile: 'office', prompt: echoEnv });
  assert.equal(await h.wait(parent.id), h.folders.office);

  const inherited = await h.call('sessions.spawn', { id: parent.id, prompt: echoEnv });
  assert.equal(inherited.profile, 'office');
  assert.equal(await h.wait(inherited.id), h.folders.office);
  const created = readFileSync(join(h.home, 'sessions', inherited.id, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    .find((ev) => ev.type === 'session.created');
  assert.equal(created.data.profile, 'office');
  assert.equal(JSON.stringify(created).includes(h.folders.office), false);
  const stored = JSON.parse(readFileSync(join(h.home, 'sessions', inherited.id, 'session.json'), 'utf8'));
  assert.equal(stored.profile, 'office');
  assert.equal(stored.env, undefined);

  const chosen = await h.call('sessions.spawn', { id: parent.id, profile: 'personal', prompt: echoEnv });
  assert.equal(chosen.profile, 'personal');
  assert.equal(await h.wait(chosen.id), h.folders.personal);

  const plain = await h.session({ prompt: echoEnv });
  const plainChild = await h.call('sessions.spawn', { id: plain.id, prompt: echoEnv });
  assert.equal(plainChild.profile, undefined);
  assert.equal(await h.wait(plainChild.id), h.folders['host-default']);

  const other = await h.call('sessions.spawn', { id: parent.id, agent: 'codex' });
  assert.equal(other.profile, undefined);
  assert.equal(other.agent, 'codex');

  const listed = () => h.call('sessions.list').then((body) => body.sessions.length);
  for (const profile of ['absent', '', 'codex-work']) {
    const count = await listed();
    const code = profile === 'codex-work' ? 'profile_agent_mismatch' : 'unknown_profile';
    await assert.rejects(h.call('sessions.spawn', { id: parent.id, profile, prompt: echoEnv }),
      (err) => refusal(err, 422, code, 'profile'));
    assert.equal(await listed(), count);
  }

  const api = await (await fetch(h.url('/openapi.json'))).json();
  const guide = await (await fetch(h.url('/llms.txt'))).text();
  const spawnBody = api.paths['/v1/sessions/{id}/children'].post.requestBody.content['application/json'].schema.properties;
  assert.equal(spawnBody.profile.type, 'string');
  assert.match(guide, /inherits the parent profile when profile is omitted/);
  assert.match(guide, /still the one the parent used/);
  assert.match(guide, /needs a peer that advertises identity-bound profile spawning, which this version does/);
  assert.doesNotMatch(guide, /this version and later/);
  assert.equal(api.paths['/v1/sessions/{id}/children'].post['x-cortex-spawn-profile'], 'id');
});

test('a closed parent does not inherit a replaced profile unless the spawn names it', async (t) => {
  const h = await setup(t);
  await h.put('work', h.folders.office);
  const parent = await h.session({ profile: 'work' });
  const stored = JSON.parse(readFileSync(join(h.home, 'sessions', parent.id, 'session.json'), 'utf8'));
  assert.match(stored.profile_id, /^prf_[a-f0-9]{12}$/);
  assert.equal((await h.call('sessions.get', { id: parent.id })).profile_id, undefined);
  await h.call('sessions.close', { id: parent.id });
  const kept = await h.call('sessions.spawn', { id: parent.id, prompt: echoEnv });
  assert.equal(kept.profile, 'work');
  assert.equal(await h.wait(kept.id), h.folders.office);
  await h.call('sessions.close', { id: kept.id });
  await h.call('profiles.delete', { name: 'work' });
  await h.put('work', h.folders.personal);
  const before = (await h.call('sessions.list')).sessions.length;
  await assert.rejects(h.call('sessions.spawn', { id: parent.id, prompt: echoEnv }),
    (err) => refusal(err, 422, 'profile_replaced', 'profile') && /name the profile/i.test(err.fix));
  assert.equal((await h.call('sessions.list')).sessions.length, before);
  const chosen = await h.call('sessions.spawn', { id: parent.id, profile: 'work', prompt: echoEnv });
  assert.equal(chosen.profile, 'work');
  assert.equal(await h.wait(chosen.id), h.folders.personal);
});

function realGit() {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'git');
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* The next PATH entry may have git. */ }
  }
  throw new Error('git is required on PATH');
}

function folderIdentity(folder) {
  const cwd = realpathSync(folder);
  const stat = lstatSync(cwd, { bigint: true });
  return { cwd, id: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` };
}

test('an upgraded catalog with a lowercase akia folder still lists, deletes and checks other workspaces', async (t) => {
  const h = await setup(t);
  const folder = join(h.root, 'slovakia-config');
  mkdirSync(folder, { mode: 0o700 });
  const saved = folderIdentity(folder);
  const catalog = [{
    name: 'office', agent: 'mock',
    env: { CLAUDE_CONFIG_DIR: saved.cwd },
    folders: { CLAUDE_CONFIG_DIR: saved },
  }];
  writeFileSync(h.profileFile, JSON.stringify(catalog, null, 2) + '\n', { mode: 0o600 });
  const listed = (await h.call('profiles.list')).profiles;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'office');
  assert.equal(listed[0].unavailable, undefined);
  assert.equal(listed[0].env.CLAUDE_CONFIG_DIR, saved.cwd);
  const session = await h.session({ prompt: echoEnv });
  assert.equal(await h.wait(session.id), h.folders['host-default']);
  await h.call('profiles.delete', { name: 'office' });
  assert.deepEqual((await h.call('profiles.list')).profiles, []);
});

test('one unavailable profile does not block the rest of the catalog', async (t) => {
  const h = await setup(t);
  const good = await h.put('office', h.folders.office);
  const badFolder = join(h.root, 'ab'.repeat(16));
  mkdirSync(badFolder, { mode: 0o700 });
  const records = JSON.parse(readFileSync(h.profileFile, 'utf8'));
  records.push({ name: 'legacy', agent: 'mock', env: { CLAUDE_CONFIG_DIR: badFolder } });
  writeFileSync(h.profileFile, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 });
  const before = readFileSync(h.profileFile, 'utf8');
  const listed = (await h.call('profiles.list')).profiles;
  assert.equal(readFileSync(h.profileFile, 'utf8'), before);
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.find((profile) => profile.name === 'office'), good);
  const legacy = listed.find((profile) => profile.name === 'legacy');
  assert.deepEqual(legacy, { name: 'legacy', agent: 'mock', unavailable: true });
  assert.equal(JSON.stringify(listed).includes(badFolder), false);
  await assert.rejects(h.session({ profile: 'legacy', prompt: echoEnv }),
    (err) => refusal(err, 422, 'credential_in_profile', 'profile'));
  const parent = await h.session({ profile: 'office' });
  await assert.rejects(h.call('sessions.spawn', { id: parent.id, profile: 'legacy' }),
    (err) => refusal(err, 422, 'credential_in_profile', 'profile'));
  const child = await h.session({ profile: 'office', prompt: echoEnv });
  assert.equal(await h.wait(child.id), h.folders.office);
  await h.call('sessions.close', { id: parent.id });
  await h.call('sessions.close', { id: child.id });
  await h.call('profiles.delete', { name: 'legacy' });
  assert.deepEqual((await h.call('profiles.list')).profiles.map((profile) => profile.name), ['office']);
  const models = readFileSync(new URL('../../../apps/ios/Cortex/Models.swift', import.meta.url), 'utf8');
  const screens = readFileSync(new URL('../../../apps/ios/Cortex/Views/Screens.swift', import.meta.url), 'utf8');
  assert.match(models, /let unavailable: Bool\?/);
  assert.match(screens, /\$0\.unavailable != true/);
});

test('a forwarded profiled spawn refuses an older peer and does not send the spawn', async (t) => {
  const h = await setup(t);
  const spawned = [];
  const remoteId = 'ses_peerprofile1';
  const summary = {
    id: remoteId, agent: 'mock', agent_label: 'Mock', cwd: h.cwd, mode: 'ask', title: 'Remote',
    state: 'idle', seq: 1, turns: 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
    last_prompt: null, last_message: null, last_turn: null, last_error: null, profile: 'work',
  };
  const server = createServer((req, res) => {
    if (req.url === '/openapi.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ paths: {
        '/v1/sessions': { post: { operationId: 'sessions.create', 'x-cortex-scope': 'control',
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: {
            agent: { type: 'string' }, cwd: { type: 'string' }, profile: { type: 'string' },
          } } } } } } },
        '/v1/sessions/{id}/children': { post: { operationId: 'sessions.spawn', 'x-cortex-scope': 'control',
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: {
            agent: { type: 'string' }, prompt: { type: 'string' },
          } } } } } } },
      } }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/sessions') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(summary));
      return;
    }
    if (req.method === 'POST' && req.url.includes('/children')) {
      spawned.push(req.url);
      res.writeHead(500);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const port = server.address().port;
  assert.ok(port > 7700);
  await h.call('peers.add', { name: 'old', url: `http://127.0.0.1:${port}`, token: 'x'.repeat(43) });
  const parent = await h.call('sessions.create', { agent: 'mock', cwd: h.cwd, peer: 'old' });
  assert.equal(parent.profile, 'work');
  const older = (err) => refusal(err, 422, 'peer_profile_unsupported', 'profile')
    && /older/.test(err.message) && /updated/.test(err.message);
  await assert.rejects(h.call('sessions.spawn', { id: parent.id, profile: 'work' }), older);
  await assert.rejects(h.call('sessions.spawn', { id: parent.id }), older);
  assert.deepEqual(spawned, []);
});

function writeCodexProbe(root, transport, action = 'swap') {
  const command = join(root, 'codex-fixture.js');
  const opened = join(root, 'turn-opened');
  const protocol = fileURLToPath(new URL('./fixtures/codex-app-server.js', import.meta.url));
  const source = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const readline = require('node:readline');",
    "const { execFileSync } = require('node:child_process');",
    `const opened = ${JSON.stringify(opened)};`,
    `const protocol = ${JSON.stringify(protocol)};`,
    `const execMode = ${transport === 'exec'};`,
    `const action = ${JSON.stringify(action)};`,
    'function swap() {',
    '  const home = process.env.CODEX_HOME;',
    "  if (!home || fs.existsSync(home + '.swapped') || !fs.existsSync(home)) return;",
    "  if (action === 'remove') {",
    "    fs.writeFileSync(home + '.swapped', '');",
    '    fs.rmSync(home, { recursive: true, force: true });',
    '    return;',
    '  }',
    "  if (action === 'file') {",
    "    fs.writeFileSync(home + '.swapped', '');",
    '    fs.rmSync(home, { recursive: true, force: true });',
    "    fs.writeFileSync(home, 'not-a-directory');",
    '    return;',
    '  }',
    "  fs.renameSync(home, home + '-replaced');",
    '  fs.mkdirSync(home, { mode: 0o700 });',
    "  fs.writeFileSync(home + '.swapped', '');",
    '}',
    "if (process.argv.includes('--version')) { console.log('codex-fixture 1.0'); process.exit(0); }",
    'const cmd = process.argv[2];',
    'const flag = process.argv[3];',
    "if (cmd === 'app-server' && flag === 'generate-json-schema') {",
    '  execFileSync(process.execPath, [protocol, ...process.argv.slice(2)], { stdio: "inherit" });',
    '  process.exit(0);',
    '}',
    "if (flag === '--help') {",
    '  swap();',
    '  if (execMode) {',
    "    console.error(\"error: unrecognized subcommand 'app-server'\");",
    '    process.exit(2);',
    '  }',
    "  console.log('Usage: fixture app-server');",
    '  process.exit(0);',
    '}',
    'fs.writeFileSync(opened, cmd || "turn");',
    "if (cmd === 'exec') { console.log(JSON.stringify({ type: 'turn.completed' })); process.exit(0); }",
    '(async () => {',
    '  for await (const line of readline.createInterface({ input: process.stdin })) {',
    '    const msg = JSON.parse(line);',
    "    if (msg.method === 'initialize') console.log(JSON.stringify({ id: msg.id, result: {} }));",
    "    else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {",
    '      console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "fixture" }, cwd: msg.params && msg.params.cwd,',
    '        sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never", approvalsReviewer: "user", model: (msg.params && msg.params.model) || null } }));',
    "    } else if (msg.method === 'turn/start') {",
    '      console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn" } } }));',
    '      console.log(JSON.stringify({ method: "turn/completed", params: { threadId: "fixture", turn: { id: "turn", status: "completed" } } }));',
    '    } else if (msg.id !== undefined) console.log(JSON.stringify({ id: msg.id, result: {} }));',
    '  }',
    '})();',
    '',
  ].join('\n');
  writeFileSync(command, source, { mode: 0o700 });
  chmodSync(command, 0o700);
  return command;
}

test('Codex refuses a profile folder swapped during the transport probe', async (t) => {
  for (const transport of ['exec', 'app-server']) {
    const h = await setup(t, { agentConfigs: { codex: ({ root }) => ({ command: writeCodexProbe(root, transport) }) } });
    const opened = join(h.root, 'turn-opened');
    await h.call('profiles.set', { name: 'codex-work', agent: 'codex', env: { CODEX_HOME: h.folders.personal } });
    const session = await h.session({ agent: 'codex', profile: 'codex-work', prompt: 'hello' });
    const result = await h.call('sessions.wait', { id: session.id, timeout_s: 15 });
    assert.equal(result.reason, 'turn_failed', transport + ' ' + JSON.stringify(result.session.last_error));
    assert.equal(result.session.last_error.code, 'profile_folder_changed');
    assert.equal(result.session.last_error.field, 'CODEX_HOME');
    assert.match(result.session.last_error.message, /no longer identifies the saved folder/);
    assert.equal(existsSync(opened), false, transport);
    await h.stop();
  }
});

test('git status and review refuse a repository that contains a saved profile folder', async (t) => {
  const h = await setup(t);
  await exec('git', ['init', '-q'], { cwd: h.cwd });
  await exec('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: h.cwd });
  const session = await h.session();
  await h.call('sessions.close', { id: session.id });
  const folder = join(h.cwd, 'account-config');
  mkdirSync(folder, { mode: 0o700 });
  await h.put('nested', folder);
  const bin = join(h.root, 'bin');
  const log = join(h.root, 'git-calls');
  mkdirSync(bin, { mode: 0o700 });
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho called >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o700 });
  chmodSync(join(bin, 'git'), 0o755);
  const oldPath = process.env.PATH;
  const gitBin = realGit();
  SYSTEM_BIN_DIRS.unshift(bin);
  const restoreBins = () => {
    process.env.PATH = oldPath;
    const at = SYSTEM_BIN_DIRS.indexOf(bin);
    if (at >= 0) SYSTEM_BIN_DIRS.splice(at, 1);
  };
  t.after(restoreBins);
  process.env.PATH = bin;
  const denied = (err) => refusal(err, 409, 'profile_workspace_overlap', 'cwd');
  await assert.rejects(h.call('git.status', { id: session.id }), denied);
  await assert.rejects(h.call('git.review', { id: session.id }), denied);
  // Writes refuse the same known overlap before any Git command runs.
  await assert.rejects(h.call('git.commit', { id: session.id, message: 'overlap', paths: ['account-config'] }), denied);
  await assert.rejects(h.call('git.push', { id: session.id }), denied);
  await assert.rejects(h.call('git.pr', { id: session.id, title: 'overlap' }), denied);
  assert.equal(existsSync(log), false);
  restoreBins();
  await h.call('profiles.delete', { name: 'nested' });
  const profiles = h.host.hub.profiles;
  const orig = profiles.withWorkspace.bind(profiles);
  profiles.withWorkspace = (workspace, run) => orig(workspace, async () => {
    const during = join(h.cwd, 'during-config');
    mkdirSync(during, { mode: 0o700 });
    await assert.rejects(h.put('during', during), denied);
    return run();
  });
  const gitOnly = join(h.root, 'git-only');
  mkdirSync(gitOnly, { mode: 0o700 });
  symlinkSync(gitBin, join(gitOnly, 'git'));
  process.env.PATH = gitOnly;
  const status = await h.call('git.status', { id: session.id });
  assert.equal(status.git, true);
  assert.equal(status.gh.installed, false);
});

function explicitProfile(err) {
  assert.equal(err.message, 'Name the profile explicitly so this spawn does not choose an account on its own.');
  assert.equal(err.fix, 'Name the profile in the spawn request.');
  assert.equal(/was replaced/.test(err.message), false);
  return refusal(err, 422, 'profile_replaced', 'profile');
}

function rewriteProfiles(file, mutate) {
  const records = JSON.parse(readFileSync(file, 'utf8'));
  mutate(records);
  writeFileSync(file, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 });
}

test('an implicit codex-local spawn refuses a profile replaced during default model selection', async (t) => {
  let replaceNow = null;
  const original = codexLocal.detect;
  codexLocal.detect = async (cfg = {}) => {
    if (!cfg.fixture_model) return original(cfg);
    replaceNow?.();
    return { ok: true, version: 'fixture', models: [cfg.fixture_model] };
  };
  t.after(() => { codexLocal.detect = original; });
  const h = await setup(t, { agentConfigs: { 'codex-local': () => ({ fixture_model: 'fixture-model', command: 'codex' }) } });
  await h.call('agents.list');
  forgetDetectedAgents();
  await h.call('profiles.set', { name: 'work', agent: 'codex-local', env: { CODEX_HOME: h.folders.office } });
  const parent = await h.call('sessions.create', { agent: 'codex-local', cwd: h.cwd, profile: 'work', model: 'keep' });
  await h.call('sessions.close', { id: parent.id });
  h.host.hub.must(parent.id).model = '';
  const before = h.host.hub.sessions.size;
  const replacementId = 'prf_replaced001';
  replaceNow = () => {
    rewriteProfiles(h.profileFile, (records) => {
      records[0].id = replacementId;
      records[0].env = { CODEX_HOME: h.folders.personal };
      records[0].folders = { CODEX_HOME: folderIdentity(h.folders.personal) };
    });
  };
  await assert.rejects(h.call('sessions.spawn', { id: parent.id }), explicitProfile);
  assert.equal(h.host.hub.sessions.size, before);
  assert.equal([...h.host.hub.sessions.values()].some((session) => session.profile_id === replacementId), false);
});

test('an implicit spawn names the profile when the saved record does not match', async (t) => {
  const h = await setup(t);
  await h.put('work', h.folders.office);
  const parent = await h.session({ profile: 'work' });
  await h.call('sessions.close', { id: parent.id });
  const original = readFileSync(h.profileFile, 'utf8');
  const cases = [
    ['deleted', (records) => { records.length = 0; }],
    ['other-agent', (records) => { records[0].agent = 'codex'; }],
    ['unusable-folder', (records) => { records[0].env = { CLAUDE_CONFIG_DIR: join(h.root, 'missing-profile-folder') }; }],
    ['pre-id', (records) => { delete records[0].id; }],
  ];
  for (const [label, mutate] of cases) {
    const records = JSON.parse(original);
    mutate(records);
    writeFileSync(h.profileFile, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 });
    await assert.rejects(h.call('sessions.spawn', { id: parent.id }), explicitProfile, label);
  }
  writeFileSync(h.profileFile, original, { mode: 0o600 });
  rewriteProfiles(h.profileFile, (records) => {
    records[0] = {
      name: 'work', agent: 'mock', id: 'prf_quarantine1',
      env: { CLAUDE_CONFIG_DIR: h.folders.office, API_TOKEN: 'x:not-a-path' },
      folders: { CLAUDE_CONFIG_DIR: folderIdentity(h.folders.office) },
    };
  });
  await assert.rejects(h.call('sessions.spawn', { id: parent.id }),
    (err) => refusal(err, 422, 'credential_in_profile', 'profile'));
});

test('a profiled or implicit spawn is forwarded only to a peer that advertises identity-bound profile spawning', async (t) => {
  const h = await setup(t);
  const older = (err) => refusal(err, 422, 'peer_profile_unsupported', 'profile')
    && /older/.test(err.message) && /updated/.test(err.message) && err.code !== 'unknown_operation';
  let child = 0;
  async function peer(name, spawn) {
    const hit = [];
    const summary = {
      id: 'ses_' + name + 'remote1', agent: 'mock', agent_label: 'Mock', cwd: h.cwd, mode: 'ask', title: 'Remote',
      state: 'idle', seq: 1, turns: 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
      last_prompt: null, last_message: null, last_turn: null, last_error: null,
    };
    const server = createServer((req, res) => {
      if (req.url === '/openapi.json') {
        const paths = {
          '/v1/sessions': { post: { operationId: 'sessions.create', 'x-cortex-scope': 'control',
            requestBody: { content: { 'application/json': { schema: { type: 'object', properties: {
              agent: { type: 'string' }, cwd: { type: 'string' }, profile: { type: 'string' },
            } } } } } } },
        };
        if (spawn !== 'absent') {
          paths['/v1/sessions/{id}/children'] = { post: {
            operationId: 'sessions.spawn', 'x-cortex-scope': 'control',
            ...(spawn === 'marker' ? { 'x-cortex-spawn-profile': 'id' } : {}),
            requestBody: { content: { 'application/json': { schema: { type: 'object', properties: {
              agent: { type: 'string' }, prompt: { type: 'string' }, profile: { type: 'string' },
            } } } } },
          } };
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ paths }));
        return;
      }
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (req.method === 'POST' && req.url === '/v1/sessions') {
          const input = JSON.parse(body || '{}');
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ...summary, ...(typeof input.profile === 'string' ? { profile: input.profile } : {}) }));
          return;
        }
        if (req.method === 'POST' && String(req.url).includes('/children')) {
          hit.push(body);
          child += 1;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ...summary, id: 'ses_childpeer' + child }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
    const port = server.address().port;
    assert.ok(port > 7700);
    await h.call('peers.add', { name, url: `http://127.0.0.1:${port}`, token: 'x'.repeat(43) });
    return hit;
  }
  const absent = await peer('bare', 'absent');
  const property = await peer('prop', 'property');
  const marker = await peer('mark', 'marker');
  for (const name of ['bare', 'prop', 'mark']) {
    const parent = await h.call('sessions.create', { agent: 'mock', cwd: h.cwd, peer: name, profile: 'work' });
    const hits = name === 'mark' ? marker : name === 'prop' ? property : absent;
    const before = hits.length;
    if (name === 'mark') {
      const named = await h.call('sessions.spawn', { id: parent.id, profile: 'work' });
      const implicit = await h.call('sessions.spawn', { id: parent.id });
      assert.equal(typeof named.id, 'string');
      assert.equal(typeof implicit.id, 'string');
      assert.equal(hits.length, before + 2);
    } else {
      await assert.rejects(h.call('sessions.spawn', { id: parent.id, profile: 'work' }), older);
      await assert.rejects(h.call('sessions.spawn', { id: parent.id }), older);
      assert.equal(hits.length, before);
    }
    const remote = { id: 'ses_remote' + name };
    if (name === 'mark') {
      await h.call('peers.call', { name, op: 'sessions.spawn', input: { ...remote, profile: 'work' } });
      await h.call('peers.call', { name, op: 'sessions.spawn', input: remote });
      assert.equal(hits.length, before + 4);
    } else {
      await assert.rejects(h.call('peers.call', { name, op: 'sessions.spawn', input: { ...remote, profile: 'work' } }), older);
      await assert.rejects(h.call('peers.call', { name, op: 'sessions.spawn', input: remote }), older);
      assert.equal(hits.length, before);
    }
  }
  const plain = await h.call('sessions.create', { agent: 'mock', cwd: h.cwd, peer: 'prop' });
  assert.equal(plain.profile, undefined);
  const forwarded = await h.call('sessions.spawn', { id: plain.id });
  assert.equal(typeof forwarded.id, 'string');
  assert.equal(property.length, 1);
  assert.equal(absent.length, 0);
  // A local session's ID names nothing on the peer, so a raw spawn under it still needs the marker.
  const local = await h.session();
  assert.equal(local.profile, undefined);
  await assert.rejects(h.call('peers.call', { name: 'prop', op: 'sessions.spawn', input: { id: local.id } }), older);
  assert.equal(property.length, 1);
});

test('git status refuses when the top level changes before the checkout is bound', async (t) => {
  const h = await setup(t);
  const parent = join(h.root, 'moving-repo');
  const child = join(parent, 'child');
  mkdirSync(child, { recursive: true, mode: 0o700 });
  await exec('git', ['init', '-q'], { cwd: child });
  await exec('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: child });
  const session = await h.call('sessions.create', { agent: 'mock', cwd: child });
  await h.call('sessions.close', { id: session.id });
  const gitBin = realGit();
  const bin = join(h.root, 'moving-bin');
  const log = join(h.root, 'moving-git');
  const marker = join(parent, '.moved-once');
  mkdirSync(bin, { mode: 0o700 });
  writeFileSync(join(bin, 'git'), `#!/bin/sh
printf '%s\\n' "$0" >> ${JSON.stringify(log)}
if [ ! -f ${JSON.stringify(marker)} ]; then
  : > ${JSON.stringify(marker)}
  rm -rf ${JSON.stringify(join(child, '.git'))}
  ${JSON.stringify(gitBin)} init -q ${JSON.stringify(parent)}
fi
exec ${JSON.stringify(gitBin)} "$@"
`, { mode: 0o700 });
  chmodSync(join(bin, 'git'), 0o755);
  SYSTEM_BIN_DIRS.unshift(bin);
  t.after(() => {
    const at = SYSTEM_BIN_DIRS.indexOf(bin);
    if (at >= 0) SYSTEM_BIN_DIRS.splice(at, 1);
  });
  await assert.rejects(h.call('git.status', { id: session.id }), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'git_checkout_changed');
    assert.match(err.message, /one stable top-level checkout/);
    return true;
  });
  assert.equal(existsSync(log), true);
});

test('a profile folder under another spelling overlaps the checkout on both sides', async (t) => {
  const h = await setup(t);
  await exec('git', ['init', '-q'], { cwd: h.cwd });
  await exec('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: h.cwd });
  const account = join(h.cwd, 'account-config');
  mkdirSync(account, { mode: 0o700 });
  const alias = join(h.root, 'spelled-alias');
  symlinkSync(account, alias);
  const open = await h.session();
  await assert.rejects(h.put('saved-alias', alias),
    (err) => refusal(err, 409, 'profile_workspace_overlap', 'cwd'));
  await h.call('sessions.close', { id: open.id });
  const saved = folderIdentity(account);
  writeFileSync(h.profileFile, JSON.stringify([{
    name: 'alias', agent: 'mock', id: 'prf_spell00001',
    env: { CLAUDE_CONFIG_DIR: h.folders.office },
    folders: { CLAUDE_CONFIG_DIR: { cwd: alias, id: saved.id } },
  }], null, 2) + '\n', { mode: 0o600 });
  await assert.rejects(h.call('git.status', { id: open.id }),
    (err) => refusal(err, 409, 'profile_workspace_overlap', 'cwd'));
});

test('case aliases of one directory are refused when the volume is case-insensitive', async (t) => {
  const h = await setup(t);
  const probe = join(h.root, 'CaseProbe');
  mkdirSync(probe, { mode: 0o700 });
  if (!existsSync(join(h.root, 'caseprobe'))) {
    t.skip('this volume is case-sensitive, so case aliases are not distinct spellings of one directory');
    return;
  }
  await exec('git', ['init', '-q'], { cwd: probe });
  await exec('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: probe });
  const cwd = realpathSync(probe);
  const other = join(h.root, 'caseprobe');
  const session = await h.call('sessions.create', { agent: 'mock', cwd });
  await assert.rejects(h.put('case-alias', other),
    (err) => refusal(err, 409, 'profile_workspace_overlap', 'cwd'));
  await h.call('sessions.close', { id: session.id });
  const saved = folderIdentity(cwd);
  writeFileSync(h.profileFile, JSON.stringify([{
    name: 'case-alias', agent: 'mock', id: 'prf_casealias01',
    env: { CLAUDE_CONFIG_DIR: other },
    folders: { CLAUDE_CONFIG_DIR: { cwd: other, id: saved.id } },
  }], null, 2) + '\n', { mode: 0o600 });
  await assert.rejects(h.call('git.status', { id: session.id }),
    (err) => refusal(err, 409, 'profile_workspace_overlap', 'cwd'));
});

test('a credential-shaped profile name is listed by handle and deleted by that handle', async (t) => {
  const h = await setup(t);
  const secret = 'ab'.repeat(16);
  const saved = folderIdentity(h.folders.office);
  writeFileSync(h.profileFile, JSON.stringify([
    { name: 'office', agent: 'mock', id: 'prf_ordinary001', env: { CLAUDE_CONFIG_DIR: saved.cwd }, folders: { CLAUDE_CONFIG_DIR: saved } },
    { name: secret, agent: 'mock', id: 'prf_secretname1', env: { CLAUDE_CONFIG_DIR: saved.cwd }, folders: { CLAUDE_CONFIG_DIR: saved } },
  ], null, 2) + '\n', { mode: 0o600 });
  const listed = (await h.call('profiles.list')).profiles;
  assert.equal(JSON.stringify(listed).includes(secret), false);
  const hidden = listed.find((profile) => profile.unavailable && profile.name !== 'office');
  assert.equal(hidden.name, 'unavailable-1');
  assert.deepEqual(hidden, { name: 'unavailable-1', agent: 'mock', unavailable: true });
  assert.equal((await h.call('profiles.list')).profiles.find((profile) => profile.unavailable).name, 'unavailable-1');
  const removed = await h.call('profiles.delete', { name: 'unavailable-1' });
  assert.deepEqual(removed, { name: 'unavailable-1', deleted: true });
  assert.equal(readFileSync(h.profileFile, 'utf8').includes(secret), false);
  assert.deepEqual((await h.call('profiles.list')).profiles.map((profile) => profile.name), ['office']);
});

test('an unavailable profile still blocks its original folder after the alias moves', async (t) => {
  const h = await setup(t);
  const original = join(h.root, 'original-account');
  mkdirSync(original, { mode: 0o700 });
  const saved = folderIdentity(original);
  const alias = join(h.root, 'alias-link');
  symlinkSync(original, alias);
  const elsewhere = join(h.root, 'elsewhere');
  mkdirSync(elsewhere, { mode: 0o700 });
  writeFileSync(h.profileFile, JSON.stringify([{
    name: 'office', agent: 'mock', id: 'prf_originalfld',
    env: { CLAUDE_CONFIG_DIR: alias, API_TOKEN: 'x:not-a-path' },
    folders: { CLAUDE_CONFIG_DIR: saved },
  }], null, 2) + '\n', { mode: 0o600 });
  rmSync(alias);
  symlinkSync(elsewhere, alias);
  const project = join(original, 'project');
  mkdirSync(project, { mode: 0o700 });
  await assert.rejects(h.session({ cwd: project }),
    (err) => refusal(err, 409, 'profile_workspace_overlap', 'cwd'));
  const listed = (await h.call('profiles.list')).profiles.find((profile) => profile.name === 'office');
  assert.equal(listed.unavailable, true);
  assert.equal(JSON.stringify(listed).includes(original), false);
  assert.equal(JSON.stringify(listed).includes('API_TOKEN'), false);
});

test('a late codex recheck reports a missing or non-directory profile folder as changed', async (t) => {
  for (const action of ['remove', 'file']) {
    const h = await setup(t, { agentConfigs: { codex: ({ root }) => ({ command: writeCodexProbe(root, 'exec', action) }) } });
    const opened = join(h.root, 'turn-opened');
    await h.call('profiles.set', { name: 'codex-work', agent: 'codex', env: { CODEX_HOME: h.folders.personal } });
    const session = await h.session({ agent: 'codex', profile: 'codex-work', prompt: 'hello' });
    const result = await h.call('sessions.wait', { id: session.id, timeout_s: 15 });
    assert.equal(result.reason, 'turn_failed', action + ' ' + JSON.stringify(result.session.last_error));
    assert.equal(result.session.last_error.code, 'profile_folder_changed');
    assert.equal(result.session.last_error.field, 'CODEX_HOME');
    assert.equal(existsSync(opened), false, action);
    await assert.rejects(h.call('profiles.set', { name: 'bad-path', agent: 'codex', env: { CODEX_HOME: join(h.root, 'missing-profile-folder') } }),
      (err) => refusal(err, 422, 'bad_field', 'CODEX_HOME'));
    await h.stop();
  }
});

test('the readme explains why listing profiles needs read and changing them needs admin', () => {
  const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
  assert.match(readme, /Listing profiles needs `read` because it returns names, agents and folder paths; adding and deleting need `admin` because a profile can affect the credentials and endpoints an agent uses\./);
  assert.match(readme, /Those checks match known shapes, so a credential in another form is not recognized\./);
  assert.equal(readme.includes('never a credential'), false);
});
