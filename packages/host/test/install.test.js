import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, posix, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { llmsTxt, openapi } from '../src/docs.js';
import { OPS } from '../src/ops.js';

const exec = promisify(execFile);
const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const host = at('../');
const installer = at('../../../scripts/install.sh');
const packager = at('../../../scripts/package.mjs');
const manifest = JSON.parse(readFileSync(join(host, 'package.json'), 'utf8'));
const tarball = 'cortex-onl-host-' + manifest.version + '.tgz';
const seaSupported = process.config.variables.single_executable_application !== false && /^\s*--build-sea(?:[=\s]|$)/m.test(execFileSync(process.execPath, ['--help'], { encoding: 'utf8' }));
const seaSkip = seaSupported ? false : process.version + ' does not support node --build-sea';
const standIn = '#!/bin/sh\nprintf "stand-in\\n"\n';
const digest = createHash('sha256').update(standIn).digest('hex');

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'cortex-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  assert.ok(port > 7700);
  return port;
}

test('the installer checks SHA-256 before installing a local executable', (t) => {
  const root = temporary(t);
  const prefix = join(root, "with a ' quote");
  const bin = join(prefix, 'bin');
  const installed = join(bin, 'cortex-host');
  writeFileSync(join(root, 'stand in'), standIn);
  const env = { ...process.env, HOME: root, CORTEX_PREFIX: prefix };
  const install = (sha) => spawnSync('sh', [installer, './stand in'], {
    cwd: root, env: { ...env, CORTEX_SHA256: sha }, encoding: 'utf8',
  });

  const refused = install('0'.repeat(64));
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /SHA-256 mismatch/);
  assert.equal(existsSync(installed), false);
  assert.deepEqual(readdirSync(bin), []);

  const ok = install(digest.toUpperCase());
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /export PATH=/);
  assert.match(ok.stdout, /cortex-host serve/);
  assert.ok(statSync(installed).mode & 0o111);
  assert.equal(execFileSync(installed, { encoding: 'utf8' }), 'stand-in\n');

  writeFileSync(join(root, 'stand in'), 'different bytes\n');
  assert.equal(install(digest).status, 1);
  assert.equal(readFileSync(installed, 'utf8'), standIn);
  assert.deepEqual(readdirSync(bin), ['cortex-host']);
});

test('the installer fetches a URL and uses the default bin directory', async (t) => {
  const root = temporary(t);
  const server = createServer((req, res) => {
    if (req.url === '/download') {
      res.writeHead(302, { location: '/binary' });
      res.end();
    } else if (req.url === '/binary') res.end(standIn);
    else {
      res.writeHead(404);
      res.end();
    }
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { ...process.env, HOME: root, no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1' };
  delete env.CORTEX_PREFIX;
  delete env.CORTEX_SHA256;
  const { stdout } = await exec('sh', [installer, 'http://127.0.0.1:' + port + '/download'], { env, cwd: root, timeout: 10000 });
  const installed = join(root, '.local', 'bin', 'cortex-host');
  assert.ok(stdout.includes(installed));
  assert.equal(execFileSync(installed, { encoding: 'utf8' }), 'stand-in\n');
});

test('the packager explains when Node lacks the built-in SEA builder', { skip: seaSupported }, (t) => {
  const output = join(temporary(t), 'dist');
  const refused = spawnSync(process.execPath, [packager, '--out-dir', output], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.ok(refused.stderr.includes('Node.js ' + process.version + ' lacks --build-sea'));
  assert.match(refused.stderr, /Node\.js 26 or later/);
  assert.equal(existsSync(output), false);
});

test('the packager explains when this Node.js build has single executable applications turned off', (t) => {
  const output = join(temporary(t), 'dist');
  // Present this Node.js as a build with single executable applications turned off, whatever it really is.
  const off = 'Object.defineProperty(process, "config", { value: { ...process.config, variables: '
    + '{ ...process.config.variables, single_executable_application: false } } });';
  const refused = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(off), packager, '--out-dir', output], { encoding: 'utf8' });
  assert.equal(refused.status, 1, refused.stderr);
  assert.ok(refused.stderr.includes('Node.js ' + process.version + ' lacks --build-sea support'));
  assert.match(refused.stderr, /this build of Node\.js has single executable applications turned off/);
  assert.match(refused.stderr, /Node\.js 26 or later build that has them, such as the one from nodejs\.org/);
  assert.equal(existsSync(output), false);
});

test('the single executable serves the host and its embedded client and docs', { skip: seaSkip, timeout: 120000 }, async (t) => {
  const root = temporary(t);
  const output = join(root, 'dist');
  const home = join(root, 'host-home');
  const binaryName = 'cortex-host-' + process.platform + '-' + process.arch;
  const binary = join(output, binaryName);
  await exec(process.execPath, [packager, '--out-dir', output], { cwd: root, timeout: 90000 });
  assert.deepEqual(readdirSync(output).sort(), [binaryName, tarball].sort());

  const env = { ...process.env, HOME: root, CORTEX_HOST_HOME: home, CORTEX_HOST_MOCK: '1' };
  const run = (args, options) => execFileSync(binary, args, { cwd: root, env, encoding: 'utf8', timeout: 10000, ...options });
  assert.equal(run(['--version']).trim(), manifest.version);

  mkdirSync(home);
  const agents = Object.fromEntries(['claude', 'codex', 'codex-local', ...ACP_AGENTS.map((a) => a.id), ...ACP_REGISTRY_AGENTS.map((a) => a.id)]
    .map((id) => [id, { command: join(root, 'absent-agent') }]));
  const providers = ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, providers }));
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(binary, ['serve', '--listen', '127.0.0.1', '--port', String(port)], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    const banner = once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    const started = await Promise.race([banner.then(() => true), closed.then(() => false)]);
    assert.ok(started, stderr);
    const token = readFileSync(join(home, 'token'), 'utf8').trim();
    const request = (path, options = {}) => fetch(base + path, { signal: AbortSignal.timeout(5000), ...options });
    const auth = (value) => ({ authorization: 'Bearer ' + value });
    const info = await request('/v1', { headers: auth(token) });
    assert.equal(info.status, 200);
    assert.equal((await info.json()).version, manifest.version);

    const web = join(host, 'web');
    for (const entry of readdirSync(web, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const asset = relative(web, file).split(sep).join('/');
      const response = await request(asset === 'index.html' ? '/' : '/' + asset);
      assert.equal(response.status, 200, asset);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(file), asset);
    }
    const missing = await request('/missing-static-file');
    assert.equal(missing.status, 404);
    await missing.text();
    const guide = await request('/llms.txt');
    assert.equal(guide.status, 200);
    assert.equal(await guide.text(), llmsTxt(base));
    const api = await request('/openapi.json');
    assert.equal(api.status, 200);
    assert.deepEqual(await api.json(), openapi());
    const mcp = JSON.parse(run(['mcp'], { input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n' }));
    assert.deepEqual(mcp.result.tools.map(({ name }) => name),
      OPS.filter((op) => !op.streamOnly).map((op) => 'cortex_' + op.name.replace('.', '_')));

    const post = (path, body, headers) => request(path, {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers },
    });
    const pair = await post('/v1/devices/pairings', { scopes: ['approve'] }, auth(token));
    assert.equal(pair.status, 200);
    const claim = await post('/v1/pair', { code: (await pair.json()).code });
    assert.equal(claim.status, 200);
    const refused = await request('/v1', { headers: auth((await claim.json()).token) });
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).error.code, 'scope_missing');
  } finally {
    child.kill();
    await closed;
  }
});

test('npm pack lists only host source, web assets and package metadata', (t) => {
  const root = temporary(t);
  const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--offline', '--ignore-scripts', '--no-workspaces', '--no-update-notifier'], {
    cwd: host, encoding: 'utf8', shell: process.platform === 'win32',
    env: { ...process.env, npm_config_pack_destination: root, npm_config_cache: join(root, 'npm-cache') },
  });
  assert.equal(result.status, 0, result.stderr);
  const packs = JSON.parse(result.stdout);
  assert.equal(packs.length, 1);
  assert.equal(packs[0].filename, tarball);
  const paths = packs[0].files.map(({ path }) => path);
  for (const path of paths) {
    assert.equal(path, posix.normalize(path));
    assert.doesNotMatch(path, /\\|(?:^|\/)(?:\.{1,2}|tests?|home)(?:\/|$)/);
  }
  assert.deepEqual([...new Set(paths.map((path) => path.split('/')[0]))].sort(),
    ['LICENSE', 'README.md', 'package.json', 'src', 'web']);
  assert.ok(paths.includes('src/cli.js'));
  assert.ok(paths.includes('web/index.html'));
});
