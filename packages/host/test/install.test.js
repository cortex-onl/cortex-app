import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import * as nodeModule from 'node:module';
// Read from the namespace: a named import fails to link where node:module has no registerHooks (Node 22.0).
const { registerHooks } = nodeModule;
import { tmpdir } from 'node:os';
import { join, posix, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { llmsTxt, openapi } from '../src/docs.js';
import { OPS } from '../src/ops.js';

const exec = promisify(execFile);
const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const host = at('../');
const installer = at('../../../scripts/install.sh');
const packager = at('../../../scripts/package.mjs');
const seaMain = at('../../../scripts/sea-main.cjs');
const readme = at('../../../README.md');
const manifest = JSON.parse(readFileSync(join(host, 'package.json'), 'utf8'));
const tarball = 'cortex-onl-host-' + manifest.version + '.tgz';
let packagerModule;
const seaSkip = (await packaging()).seaUnavailableReason() || false;
const seaSupported = !seaSkip;
const standIn = '#!/bin/sh\nprintf "stand-in\\n"\n';
const digest = createHash('sha256').update(standIn).digest('hex');

async function packaging() {
  if (!packagerModule) {
    const exitCode = process.exitCode;
    packagerModule = await import(pathToFileURL(packager).href + '?install-test');
    process.exitCode = exitCode;
  }
  return packagerModule;
}

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'cortex-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function stageGitFixture(cwd, home) {
  const env = {
    PATH: process.env.PATH, HOME: home,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
  };
  execFileSync('git', ['init', '-q', '--template='], { cwd, env });
  execFileSync('git', ['add', '--', '.'], { cwd, env });
}

function packagerFixture(root) {
  const checkout = join(root, 'checkout');
  const scripts = join(checkout, 'scripts');
  const fixtureHost = join(checkout, 'packages', 'host');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(fixtureHost, { recursive: true });
  cpSync(seaMain, join(scripts, 'sea-main.cjs'));
  cpSync(packager, join(scripts, 'package.mjs'));
  for (const name of ['LICENSE', 'README.md', 'package.json', 'src', 'web']) {
    cpSync(join(host, name), join(fixtureHost, name), { recursive: true });
  }
  stageGitFixture(checkout, root);
  return join(scripts, 'package.mjs');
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
  const env = { ...process.env, HOME: root, CORTEX_SHA256: digest, no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1' };
  delete env.CORTEX_PREFIX;
  const { stdout } = await exec('sh', [installer, 'http://127.0.0.1:' + port + '/download'], { env, cwd: root, timeout: 10000 });
  const installed = join(root, '.local', 'bin', 'cortex-host');
  assert.ok(stdout.includes(installed));
  assert.equal(execFileSync(installed, { encoding: 'utf8' }), 'stand-in\n');
});

test('the installer refuses plaintext HTTP without an independent SHA-256', async (t) => {
  const root = temporary(t);
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.end(standIn); });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { ...process.env, HOME: root, no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1' };
  delete env.CORTEX_PREFIX;
  delete env.CORTEX_SHA256;
  const error = await exec('sh', [installer, 'http://127.0.0.1:' + port + '/binary'], {
    env, cwd: root, encoding: 'utf8', timeout: 10000,
  }).then(() => null, (failure) => failure);
  assert.ok(error);
  assert.match(error.stderr, /Plain HTTP requires CORTEX_SHA256/);
  assert.equal(requests, 0);
  assert.equal(existsSync(join(root, '.local', 'bin', 'cortex-host')), false);
});

test('the installer refuses shared or linked install directories', (t) => {
  const root = temporary(t);
  const source = join(root, 'stand-in');
  writeFileSync(source, standIn);
  for (const kind of ['shared', 'linked']) {
    const prefix = join(root, kind);
    if (kind === 'shared') {
      mkdirSync(join(prefix, 'bin'), { recursive: true });
      chmodSync(prefix, 0o777);
    } else {
      const elsewhere = join(root, 'elsewhere');
      mkdirSync(elsewhere);
      symlinkSync(elsewhere, prefix);
    }
    const result = spawnSync('sh', [installer, source], {
      env: { ...process.env, CORTEX_PREFIX: prefix, CORTEX_SHA256: digest }, encoding: 'utf8',
    });
    assert.equal(result.status, 1, kind);
    assert.match(result.stderr, /private directory|symbolic link/, kind);
    assert.equal(existsSync(join(prefix, 'bin', 'cortex-host')), false, kind);
  }
});

test('the installer refuses when the destination becomes a directory during download', async (t) => {
  const root = temporary(t);
  const prefix = join(root, 'prefix');
  const destination = join(prefix, 'bin', 'cortex-host');
  let release;
  const changed = new Promise((resolve) => { release = resolve; });
  const server = createServer(async (_req, res) => {
    mkdirSync(destination);
    release();
    res.end(standIn);
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const pending = exec('sh', [installer, 'http://127.0.0.1:' + port + '/binary'], {
    env: { ...process.env, HOME: root, CORTEX_PREFIX: prefix, CORTEX_SHA256: digest,
      no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1' },
    cwd: root, timeout: 10000,
  }).then(() => null, (error) => error);
  await changed;
  const error = await pending;
  assert.ok(error);
  assert.match(error.stderr, /destination is a directory/);
  assert.deepEqual(readdirSync(destination), []);
});

test('the install example adds the default bin directory to PATH before starting', () => {
  const text = readFileSync(readme, 'utf8');
  assert.match(text, /sh scripts\/install\.sh \.\/dist\/cortex-host-linux-x64\nexport PATH="\$HOME\/\.local\/bin:\$PATH"\ncortex-host serve/);
});

test('the SEA checkpoint module loads and selects the embedded restore entry', { skip: !registerHooks && 'this Node has no module.registerHooks' }, async () => {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('cortex-sea:')) return { url: specifier, shortCircuit: true };
      if (context.parentURL?.startsWith('cortex-sea:') && /^\.\.?\//.test(specifier)) {
        return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith('cortex-sea:')) return nextLoad(url, context);
      const key = new URL(url).pathname.slice(1);
      return { format: 'module', source: readFileSync(join(host, key), 'utf8'), shortCircuit: true };
    },
  });
  const checkpoints = await import('cortex-sea:/src/checkpoints.js?install-test');
  assert.deepEqual(checkpoints.restoreWorkerArgs('/work', 'workspace-key', '/stage'),
    ['--cortex-checkpoint-restore', '/work', 'workspace-key', '/stage']);
  assert.match(readFileSync(seaMain, 'utf8'), /--cortex-checkpoint-restore/);
  const terminals = await import('cortex-sea:/src/terminals.js?install-test');
  assert.deepEqual(terminals.terminalWorkerArgs({ program: '/bin/script', args: [] }, 'cortex-sea:/src/terminals.js').slice(0, 1),
    ['--cortex-terminal-worker']);
});

// The bootstrap runs inside the single executable, which a newer Node builds; it calls module.registerHooks.
test('the SEA bootstrap dispatches both workers and passes their arguments', { skip: !registerHooks && 'this Node has no module.registerHooks' }, () => {
  // Replace only the SEA asset reader. Run the actual bootstrap with Node's SEA argv layout.
  const preload = `
    import { createRequire } from 'node:module';
    createRequire(process.cwd() + '/fixture.cjs')('node:sea').getAsset = (key) =>
      'console.log(JSON.stringify({key:' + JSON.stringify(key) + ', args:process.argv.slice(2)}))';
  `;
  for (const [flag, worker, args] of [
    ['--cortex-checkpoint-restore', 'checkpoint-restore', ['/work', 'workspace-key', '/stage']],
    ['--cortex-terminal-worker', 'terminal-worker', ['config-payload']],
    ['--version', 'cli', []],
  ]) {
    const argv = [flag, ...args];
    const result = execFileSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(preload), seaMain, ...argv,
    ], { encoding: 'utf8', timeout: 10000 });
    assert.deepEqual(JSON.parse(result), {
      key: 'src/' + worker + '.js', args: worker === 'cli' ? argv : args,
    });
  }
});

test('static source assets stay inside the web root and hide filesystem errors', (t) => {
  const root = temporary(t);
  const web = join(root, 'web');
  const secret = join(root, 'secret.txt');
  mkdirSync(web);
  writeFileSync(join(web, 'ok.txt'), 'public');
  writeFileSync(secret, 'private');
  symlinkSync(secret, join(web, 'leak.txt'));
  return import('../src/assets.js').then(({ readContainedAsset }) => {
    assert.equal(readContainedAsset(web, 'ok.txt').toString(), 'public');
    assert.equal(readContainedAsset(web, 'leak.txt'), null);
    assert.equal(readContainedAsset(web, '.'), null);
    assert.equal(readContainedAsset(web, 'missing.txt'), null);
  });
});

test('packaging uses only tracked release files', async (t) => {
  const root = temporary(t);
  const fixture = join(root, 'fixture');
  for (const dir of ['scripts', 'packages/host/src', 'packages/host/web']) mkdirSync(join(fixture, dir), { recursive: true });
  for (const [file, content] of [
    ['scripts/sea-main.cjs', 'tracked entry'],
    ['packages/host/src/cli.js', 'tracked source'],
    ['packages/host/web/index.html', 'tracked web'],
    ['packages/host/LICENSE', 'license'],
    ['packages/host/README.md', 'readme'],
    ['packages/host/package.json', '{"name":"fixture","version":"1.0.0"}'],
  ]) writeFileSync(join(fixture, file), content);
  stageGitFixture(fixture, root);
  writeFileSync(join(fixture, 'packages/host/web/private.txt'), 'must not ship');
  const { releaseFiles, stageRelease } = await packaging();
  const files = releaseFiles(fixture);
  assert.equal(files.includes('packages/host/web/private.txt'), false);
  const staged = join(root, 'staged');
  stageRelease(fixture, staged, files);
  assert.equal(readFileSync(join(staged, 'packages/host/web/index.html'), 'utf8'), 'tracked web');
  assert.equal(existsSync(join(staged, 'packages/host/web/private.txt')), false);
});

test('packaging names each platform binary and signs macOS output', async () => {
  const { binaryName, signBinary } = await packaging();
  assert.equal(binaryName('linux', 'x64'), 'cortex-host-linux-x64');
  assert.equal(binaryName('win32', 'arm64'), 'cortex-host-win32-arm64.exe');
  const calls = [];
  signBinary('/build/cortex-host-darwin-arm64', 'darwin', (...args) => calls.push(args));
  signBinary('/build/cortex-host-linux-x64', 'linux', (...args) => calls.push(args));
  assert.deepEqual(calls, [['codesign', ['--sign', '-', '/build/cortex-host-darwin-arm64'], { stdio: 'inherit' }]]);
});

test('packaging publishes a completed output directory in one switch', async (t) => {
  const root = temporary(t);
  const output = join(root, 'dist');
  const first = join(root, '.first');
  mkdirSync(first);
  writeFileSync(join(first, 'binary'), 'first binary');
  writeFileSync(join(first, 'package.tgz'), 'first package');
  const { publishOutput } = await packaging();
  publishOutput(first, output);
  assert.deepEqual(readdirSync(output).sort(), ['binary', 'package.tgz']);

  const second = join(root, '.second');
  mkdirSync(second);
  writeFileSync(join(second, 'binary'), 'second binary');
  writeFileSync(join(second, 'package.tgz'), 'second package');
  assert.throws(() => publishOutput(second, output));
  assert.equal(readFileSync(join(output, 'binary'), 'utf8'), 'first binary');
  assert.equal(readFileSync(join(output, 'package.tgz'), 'utf8'), 'first package');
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

test('the packager explains when the Node executable lacks the SEA fuse', (t) => {
  const output = join(temporary(t), 'dist');
  const noFuse = String.raw`
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    const require = createRequire(process.cwd() + '/fixture.cjs');
    const childProcess = require('node:child_process');
    const fs = require('node:fs');
    const { spawnSync } = childProcess;
    const { readFileSync } = fs;
    Object.defineProperty(process, 'config', { value: { ...process.config, variables: {
      ...process.config.variables, single_executable_application: true,
    } } });
    childProcess.spawnSync = (bin, args, options) =>
      bin === process.execPath && args[0] === '--help' ? { status: 0, stdout: '  --build-sea=...\n' }
        : bin === process.execPath && args[0] === '--build-sea' ? { status: 1 }
        : spawnSync(bin, args, options);
    fs.readFileSync = (file, ...args) =>
      file === process.execPath ? Buffer.from('Node executable without an embedded fuse') : readFileSync(file, ...args);
    syncBuiltinESMExports();
  `;
  const refused = spawnSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(noFuse), packager, '--out-dir', output,
  ], { encoding: 'utf8', timeout: 10000 });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /lacks --build-sea support: the Node executable does not contain the SEA fuse/);
  assert.match(refused.stderr, /Node\.js 26 or later/);
  assert.equal(existsSync(output), false);
});

test('the packaging and claims scripts run when started through a symlinked path', (t) => {
  const root = temporary(t);
  const link = join(root, 'scripts-link');
  symlinkSync(at('../../../scripts'), link);
  const usage = spawnSync(process.execPath, [join(link, 'package.mjs'), '--out-dir'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(usage.status, 1, usage.stderr);
  assert.match(usage.stderr, /Usage: node scripts\/package\.mjs/);
  const claims = spawnSync(process.execPath, [join(link, 'check-claims.mjs')], { encoding: 'utf8', timeout: 60000 });
  assert.match(claims.stdout + claims.stderr, /claims: \d+ rows checked|docs\/|row \d+/);
});

test('the packager embeds the relative live OpenAPI document', (t) => {
  const root = temporary(t);
  const fixturePackager = packagerFixture(root);
  const output = join(root, 'dist');
  const capture = String.raw`
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    const require = createRequire(process.cwd() + '/fixture.cjs');
    const childProcess = require('node:child_process');
    const fs = require('node:fs');
    const { spawnSync } = childProcess;
    const { readFileSync } = fs;
    Object.defineProperty(process, 'config', { value: { ...process.config, variables: {
      ...process.config.variables, single_executable_application: true,
    } } });
    fs.readFileSync = (file, ...args) => file === process.execPath
      ? Buffer.from('NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:0') : readFileSync(file, ...args);
    childProcess.spawnSync = (bin, args, options) => {
      if (bin === process.execPath && args[0] === '--help') return { status: 0, stdout: '  --build-sea=...\n' };
      if (bin === process.execPath && args[0] === '--build-sea') {
        const { assets } = JSON.parse(readFileSync(args[1], 'utf8'));
        console.log(readFileSync(assets['docs/openapi.json'], 'utf8'));
        return { status: 1 }; // Stop after capturing the actual build input.
      }
      return spawnSync(bin, args, options);
    };
    syncBuiltinESMExports();
  `;
  const result = spawnSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(capture), fixturePackager, '--out-dir', output,
  ], { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.match(result.stderr, /--build-sea failed/);
  const document = JSON.parse(result.stdout);
  assert.equal(document.servers[0].url, '/');
  assert.deepEqual(document, openapi({ live: true }));
});

test('the single executable serves the host and its embedded client and docs', { skip: seaSkip, timeout: 120000 }, async (t) => {
  const root = temporary(t);
  const output = join(root, 'dist');
  const home = join(root, 'host-home');
  const binaryName = 'cortex-host-' + process.platform + '-' + process.arch + (process.platform === 'win32' ? '.exe' : '');
  const binary = join(output, binaryName);
  const env = { ...process.env, HOME: root, CORTEX_HOST_HOME: home, CORTEX_HOST_MOCK: '1' };
  await exec(process.execPath, [packagerFixture(root), '--out-dir', output], { cwd: root, env, timeout: 90000 });
  assert.deepEqual(readdirSync(output).sort(), [binaryName, tarball].sort());

  const run = (args, options) => execFileSync(binary, args, { cwd: root, env, encoding: 'utf8', timeout: 10000, ...options });
  assert.equal(run(['--version']).trim(), manifest.version);

  mkdirSync(home, { mode: 0o700 });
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
    const document = await api.json();
    assert.equal(document.servers[0].url, '/');
    assert.equal(new URL(document.servers[0].url, base + '/openapi.json').href, base + '/');
    assert.deepEqual(document, openapi({ live: true }));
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

test('the session events JSON schema names the delegated outcome fields', () => {
  // Site round 9 codex F2: the schema omitted outcomes and next_after_outcome, which delegated replies carry.
  const events = openapi().paths['/v1/sessions/{id}/events'].get;
  const schema = events.responses['200'].content['application/json'].schema;
  assert.deepEqual(schema.required, ['events', 'next_after']);
  assert.equal(schema.properties.outcomes.type, 'array');
  assert.equal(schema.properties.next_after_outcome.type, 'integer');
  assert.match(events.responses['200'].description, /for a delegated session also outcomes and next_after_outcome/);
});
