// Git operations through the loopback API, with local repositories and a stand-in for gh.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { serveMcp } from '../src/mcp.js';
import { createHost } from '../src/server.js';

const exec = promisify(execFile);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const githubHost = 'github.example.invalid';
const githubRemote = `git@${githubHost}:fictional/project.git`;
const cleanFilterWarning = 'The host runs `git status` in the session folder with your Git configuration, so Git can run the clean filters that configuration sets.';
const fakeUrl = 'https://github.example.invalid/fictional/project/pull/7';
const write = (dir, name, value) => writeFileSync(join(dir, name), value);

async function setup(t, { bare = false, unborn = false, github = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cortex-gitops-'));
  const home = join(root, 'host');
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  mkdirSync(home, { mode: 0o700 });
  for (const dir of [repo, bin]) mkdirSync(dir);
  const ghCalls = join(root, 'gh.jsonl');
  const signedOut = join(root, 'signed-out');
  const ghResult = join(root, 'gh-result');
  const gh = join(bin, 'gh');
  writeFileSync(gh, `#!${process.execPath}
const { appendFileSync, existsSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(ghCalls)}, JSON.stringify({ args, cwd: process.cwd(),
  gitPrompt: process.env.GIT_TERMINAL_PROMPT, ghPrompt: process.env.GH_PROMPT_DISABLED }) + '\\n');
if (args[0] === '--version') console.log('gh version 0.0.0-fixture');
else if (args.join(' ') === 'auth status') {
  console.error('fixture-auth-output');
  process.exitCode = existsSync(${JSON.stringify(signedOut)}) ? 1 : 0;
} else if (args[0] === 'repo' && args[1] === 'view' && args.includes('nameWithOwner')) console.log('fictional/project');
else if (args[0] === 'repo' && args[1] === 'view') console.log('main');
else if (args[0] === 'pr' && args[1] === 'create') console.log(existsSync(${JSON.stringify(ghResult)})
  ? require('node:fs').readFileSync(${JSON.stringify(ghResult)}, 'utf8') : ${JSON.stringify(fakeUrl)});
else process.exitCode = 2;
`, { mode: 0o755 });
  const env = {
    CORTEX_HOST_MOCK: '1', CORTEX_HOST_HOME: home, HOME: home, XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: join(home, 'absent-gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_SSH_COMMAND: 'ssh',
    PATH: [bin, process.env.PATH].join(delimiter),
  };
  const old = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  let host;
  t.after(async () => {
    if (host?.server.listening) {
      host.server.closeAllConnections();
      await new Promise((resolve) => host.server.close(resolve));
    }
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Git test');
  git(repo, 'config', 'user.email', 'git@example.invalid');
  if (!unborn) {
    for (const name of ['chosen.txt', 'unstaged.txt', 'staged.txt', 'deleted.txt']) write(repo, name, 'before\n');
    git(repo, 'add', '--', 'chosen.txt', 'unstaged.txt', 'staged.txt', 'deleted.txt');
    git(repo, 'commit', '-qm', 'initial');
  }
  const remote = join(root, 'remote.git');
  if (bare) {
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    git(repo, 'remote', 'add', 'origin', github ? githubRemote : remote);
    if (github) {
      writeFileSync(join(bin, 'ssh'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (!args.includes(${JSON.stringify('git@' + githubHost)})) process.exit(2);
const command = /^(git-upload-pack|git-receive-pack) 'fictional\\/project\\.git'$/.exec(args.at(-1));
if (!command) process.exit(2);
const child = spawnSync('git', [command[1].slice(4), ${JSON.stringify(remote)}], { stdio: 'inherit' });
process.exit(child.status ?? 1);
`, { mode: 0o755 });
      git(repo, 'config', 'ssh.variant', 'ssh');
    }
  }

  const agents = Object.fromEntries(['claude', 'codex', 'codex-local', ...ACP_AGENTS.map(({ id }) => id), ...ACP_REGISTRY_AGENTS.map(({ id }) => id)]
    .map((id) => [id, { command: join(root, 'absent-agent') }]));
  const providers = ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' }));
  write(home, 'config.json', JSON.stringify({ agents, providers }));
  host = createHost({ home });
  host.server.listen(0, '127.0.0.1');
  await once(host.server, 'listening');
  const port = host.server.address().port;
  assert.ok(port > 7700);
  const base = `http://127.0.0.1:${port}`;
  async function call(method, path, body, token = host.token) {
    const response = await fetch(base + path, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = response.headers.get('content-type').includes('json') ? await response.json() : await response.text();
    return { status: response.status, data };
  }
  async function ok(...args) {
    const response = await call(...args);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  }
  async function device(scopes, token) {
    const { code } = await ok('POST', '/v1/devices/pairings', { scopes }, token);
    return ok('POST', '/v1/pair', { code }, null);
  }
  async function session(cwd = repo) {
    return '/v1/sessions/' + (await ok('POST', '/v1/sessions', { cwd, agent: 'mock' })).id;
  }
  return { root, home, repo, remote, gh, signedOut, ghCalls, ghResult, call, ok, device, session, host,
    cliEnv: { ...process.env, CORTEX_HOST_URL: base, CORTEX_HOST_TOKEN: host.token } };
}

function refusal(response, status, code, field) {
  assert.equal(response.status, status, JSON.stringify(response.data));
  assert.equal(response.data.error.code, code);
  assert.ok(response.data.error.message && response.data.error.fix);
  if (field !== undefined) assert.equal(response.data.error.field, field);
  return response.data.error;
}

test('Git commit includes only named paths and preserves other index entries', async (t) => {
  const { repo, ok, session } = await setup(t);
  const path = await session();
  const literal = ':(glob)*';
  for (const name of ['chosen.txt', 'unstaged.txt', 'staged.txt', literal]) write(repo, name, 'after\n');
  git(repo, 'add', '--', 'staged.txt');
  git(repo, 'rm', '--', 'deleted.txt');
  const { sha, branch } = await ok('POST', path + '/git/commits', { paths: ['chosen.txt', literal, 'deleted.txt'], message: 'only selected' });
  assert.equal(sha, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(branch, 'main');
  assert.deepEqual(git(repo, 'diff-tree', '--no-commit-id', '--name-only', '-r', sha).split('\n'), [literal, 'chosen.txt', 'deleted.txt']);
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), 'staged.txt');
  assert.equal(git(repo, 'diff', '--name-only'), 'unstaged.txt');
  const { events } = await ok('GET', path + '/events');
  assert.deepEqual(events.filter((event) => event.type.startsWith('git.')).map(({ type, data }) => [type, data]), [['git.committed', { sha, branch }]]);
});

test('Git commit supports an unborn branch and paths relative to a nested session folder', async (t) => {
  const { repo, ok, session } = await setup(t, { unborn: true });
  const child = join(repo, 'child');
  mkdirSync(child);
  const path = await session(child);
  write(child, 'file', 'first\n');
  write(repo, 'outer', 'outside the session\n');
  const status = await ok('GET', path + '/git');
  assert.deepEqual(status.unstaged, ['file']);
  assert.equal(status.branch, 'main');
  assert.deepEqual(status.commits, []);
  await ok('POST', path + '/git/commits', { message: 'first', paths: ['file'] });
  assert.equal(git(repo, 'ls-tree', '-r', '--name-only', 'HEAD'), 'child/file');
  assert.equal(git(repo, 'status', '--short'), '?? outer');
});

test('Git commit rejects paths escaping the session and leaves the index and HEAD intact', async (t) => {
  const { root, repo, call, session } = await setup(t);
  const path = await session();
  write(repo, 'chosen.txt', 'changed\n');
  write(root, 'outside.txt', 'outside\n');
  symlinkSync(join(root, 'outside.txt'), join(repo, 'outside-link'));
  symlinkSync(root, join(repo, 'outside-folder'));
  const head = git(repo, 'rev-parse', 'HEAD');
  for (const escape of ['../outside.txt', join(root, 'outside.txt'), 'outside-link', 'outside-folder/outside.txt', 'outside-folder/../chosen.txt']) {
    refusal(await call('POST', path + '/git/commits', { message: 'escape', paths: ['chosen.txt', escape] }), 422, 'path_outside_session', 'paths');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');
  }
});

test('Git commit requires individual file paths and reports nothing to commit', async (t) => {
  const { repo, call, session } = await setup(t);
  const path = await session();
  mkdirSync(join(repo, 'new-dir'));
  write(join(repo, 'new-dir'), 'file', 'must name this file');
  for (const paths of [[], ['.'], ['new-dir'], [42], 'chosen.txt,staged.txt']) {
    refusal(await call('POST', path + '/git/commits', { message: 'try', paths }), 400, 'bad_field', 'paths');
  }
  for (const message of [' '.repeat(2), 'a'.repeat(5001), { text: 'try' }]) {
    refusal(await call('POST', path + '/git/commits', { message, paths: ['chosen.txt'] }), 400, 'bad_field', 'message');
  }
  refusal(await call('POST', path + '/git/commits', { message: 'try', paths: ['chosen.txt'] }), 409, 'nothing_to_commit');
  assert.equal(git(repo, 'log', '-1', '--format=%s'), 'initial');
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');
});

test('Git commit suppresses repository hooks and clean filters and omits the host environment', async (t) => {
  const { root, home, repo, ok, session } = await setup(t);
  const hookRan = join(root, 'hook-ran');
  const filterRan = join(root, 'filter-ran');
  writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(hookRan)}, process.env.CORTEX_HOST_HOME || 'missing');
`, { mode: 0o755 });
  const filter = join(root, 'filter');
  writeFileSync(filter, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(filterRan)}, process.env.CORTEX_HOST_HOME || 'missing');
process.stdin.pipe(process.stdout);
`, { mode: 0o755 });
  git(repo, 'config', 'filter.fixture.clean', filter);
  write(repo, '.gitattributes', 'chosen.txt filter=fixture\n');
  write(repo, 'chosen.txt', 'filtered attempt\n');
  const answer = await ok('POST', (await session()) + '/git/commits', { message: 'safe commit', paths: ['chosen.txt'] });
  assert.equal(answer.sha, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(existsSync(hookRan), false);
  assert.equal(existsSync(filterRan), false);
  assert.notEqual(home, 'missing');
});

test('a refused commit preserves the real index and staged content wins over the worktree', async (t) => {
  const { repo, call, ok, session } = await setup(t);
  const path = await session();
  write(repo, 'staged.txt', 'unrelated staged\n');
  git(repo, 'add', '--', 'staged.txt');
  write(repo, 'chosen.txt', 'selected staged\n');
  git(repo, 'add', '--', 'chosen.txt');
  write(repo, 'chosen.txt', 'before\n');
  const before = git(repo, 'diff', '--cached', '--raw');
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'main.lock'), '');
  refusal(await call('POST', path + '/git/commits', { message: 'must fail', paths: ['chosen.txt'] }), 409, 'commit_failed');
  rmSync(join(repo, '.git', 'refs', 'heads', 'main.lock'));
  assert.equal(git(repo, 'diff', '--cached', '--raw'), before);
  const committed = await ok('POST', path + '/git/commits', { message: 'staged selection', paths: ['chosen.txt'] });
  assert.equal(git(repo, 'show', `${committed.sha}:chosen.txt`), 'selected staged');
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), 'staged.txt');
  assert.equal(git(repo, 'diff', '--name-only'), 'chosen.txt');
});

test('replacing the session path between Git children cannot redirect a commit', async (t) => {
  const { root, repo, call, session } = await setup(t);
  const path = await session();
  const original = join(root, 'original-repo');
  const decoy = join(root, 'decoy');
  mkdirSync(decoy);
  git(decoy, 'init', '-q', '-b', 'main');
  git(decoy, 'config', 'user.name', 'Decoy');
  git(decoy, 'config', 'user.email', 'decoy@example.invalid');
  write(decoy, 'chosen.txt', 'decoy\n');
  git(decoy, 'add', '--', 'chosen.txt');
  git(decoy, 'commit', '-qm', 'decoy initial');
  const originalHead = git(repo, 'rev-parse', 'HEAD');
  const decoyHead = git(decoy, 'rev-parse', 'HEAD');
  write(repo, 'chosen.txt', 'original change\n');
  const realGit = process.env.PATH.split(delimiter).map((dir) => join(dir, 'git')).find(existsSync);
  writeFileSync(join(root, 'bin', 'git'), `#!${process.execPath}
const { existsSync, renameSync, symlinkSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('add') && !existsSync(${JSON.stringify(original)})) {
  renameSync(${JSON.stringify(repo)}, ${JSON.stringify(original)});
  symlinkSync(${JSON.stringify(decoy)}, ${JSON.stringify(repo)}, 'dir');
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  refusal(await call('POST', path + '/git/commits', { message: 'do not redirect', paths: ['chosen.txt'] }),
    409, 'git_checkout_changed');
  assert.equal(git(original, 'rev-parse', 'HEAD'), originalHead);
  assert.equal(git(decoy, 'rev-parse', 'HEAD'), decoyHead);
});

test('Git push sends a branch and rejects divergence, force and deletion', async (t) => {
  const { root, repo, remote, call, ok, session } = await setup(t, { bare: true });
  const path = await session();
  const sha = git(repo, 'rev-parse', 'HEAD');
  const readRemote = () => git(remote, 'rev-parse', 'refs/heads/main');
  assert.deepEqual(await ok('POST', path + '/git/push', {}), { sha, branch: 'main', remote: 'origin' });
  assert.equal(readRemote(), sha);
  git(repo, 'branch', '--set-upstream-to=origin/main', 'main');

  const second = join(root, 'second');
  git(root, 'clone', '-q', remote, second);
  git(second, '-c', 'user.name=other', '-c', 'user.email=other@example.invalid', 'commit', '--allow-empty', '-qm', 'remote only');
  git(second, 'push', 'origin', 'main');
  const remoteHead = readRemote();
  git(repo, 'fetch', 'origin');
  git(repo, 'commit', '--allow-empty', '-qm', 'local only');
  const response = refusal(await call('POST', path + '/git/push', {}), 409, 'push_rejected');
  assert.equal(response.message, 'error: failed to push some refs');
  assert.equal(readRemote(), remoteHead);
  refusal(await call('POST', path + '/git/push', { force: true }), 409, 'push_rejected');
  for (const branch of ['+main', ':main', 'main:elsewhere', '--delete']) {
    refusal(await call('POST', path + '/git/push', { force: true, branch }), 400, 'bad_field', 'branch');
    assert.equal(readRemote(), remoteHead);
  }
  refusal(await call('POST', path + '/git/push', { remote }), 409, 'no_remote', 'remote');
  git(repo, 'config', 'remote.origin.push', '+refs/heads/main:refs/heads/unrequested');
  assert.match(refusal(await call('POST', path + '/git/push', {}), 409, 'push_rejected').message, /configured push refspec/);
  git(repo, 'config', '--unset', 'remote.origin.push');
  git(repo, 'config', 'remote.origin.mirror', 'true');
  refusal(await call('POST', path + '/git/push', {}), 409, 'push_rejected');
  assert.equal(git(remote, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main');
  assert.equal(readRemote(), remoteHead);
  git(repo, 'branch', 'hook-check');
  const hookRan = join(root, 'push-hook-ran');
  writeFileSync(join(repo, '.git', 'hooks', 'pre-push'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(hookRan)}, 'fixture-credential-output');
process.exitCode = 1;
`, { mode: 0o755 });
  const safePush = await ok('POST', path + '/git/push', { branch: 'hook-check' });
  assert.equal(safePush.branch, 'hook-check');
  assert.equal(existsSync(hookRan), false);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/hook-check'), safePush.sha);
  git(repo, 'remote', 'set-url', 'origin', join(root, 'missing-remote.git'));
  const missingRemote = refusal(await call('POST', path + '/git/push', { branch: 'hook-check' }), 409, 'push_rejected');
  assert.equal(missingRemote.message, 'fatal: remote is not a Git repository');
  assert.doesNotMatch(JSON.stringify(missingRemote), /missing-remote/);
  const { events } = await ok('GET', path + '/events');
  assert.deepEqual(events.filter((event) => event.type === 'git.pushed').map((event) => event.data),
    [{ sha, branch: 'main', remote: 'origin' }, safePush]);
});

test('Git push defaults to the tracking remote and current branch', async (t) => {
  const { repo, remote, ok, session } = await setup(t, { bare: true });
  git(repo, 'remote', 'rename', 'origin', 'publish');
  git(repo, 'checkout', '-qb', 'topic');
  git(repo, 'push', '-u', 'publish', 'topic');
  git(repo, 'commit', '--allow-empty', '-qm', 'new work');
  const sha = git(repo, 'rev-parse', 'HEAD');
  assert.deepEqual(await ok('POST', (await session()) + '/git/push', {}), { sha, branch: 'topic', remote: 'publish' });
  assert.equal(git(remote, 'rev-parse', 'refs/heads/topic'), sha);
});

test('Git push and pull request refuse a local upstream without publishing to origin', async (t) => {
  const { repo, remote, call, ok, session } = await setup(t, { bare: true });
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'commit', '--allow-empty', '-qm', 'feature work');
  git(repo, 'config', 'branch.feature.remote', '.');
  git(repo, 'config', 'branch.feature.merge', 'refs/heads/main');
  const path = await session();
  const status = await ok('GET', path + '/git');
  assert.equal(status.upstream, 'main');
  assert.deepEqual([status.ahead, status.behind], [1, 0]);

  const push = await call('POST', path + '/git/push', {});
  const pull = await call('POST', path + '/git/pulls', { title: 'feature' });
  assert.deepEqual({
    push: [push.status, push.data.error?.code, push.data.error?.field],
    pull: [pull.status, pull.data.error?.code, pull.data.error?.field],
    published: headOrNull(remote, 'refs/heads/feature') !== null,
  }, {
    push: [409, 'no_remote', 'remote'],
    pull: [409, 'no_remote', 'remote'],
    published: false,
  });
});

test('Git push of a named branch refuses that branch\'s local upstream', async (t) => {
  const { repo, remote, call, session } = await setup(t, { bare: true });
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'commit', '--allow-empty', '-qm', 'feature work');
  git(repo, 'config', 'branch.feature.remote', '.');
  git(repo, 'config', 'branch.feature.merge', 'refs/heads/main');
  git(repo, 'checkout', '-q', 'main');
  const response = await call('POST', (await session()) + '/git/push', { branch: 'feature' });
  assert.deepEqual({
    status: response.status,
    code: response.data.error?.code,
    field: response.data.error?.field,
    published: headOrNull(remote, 'refs/heads/feature') !== null,
  }, {
    status: 409,
    code: 'no_remote',
    field: 'remote',
    published: false,
  });
});

test('Git push of a named branch publishes to that branch\'s upstream', async (t) => {
  const { root, repo, remote, ok, session } = await setup(t, { bare: true });
  const other = join(root, 'other.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', other);
  git(repo, 'remote', 'add', 'other', other);
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'commit', '--allow-empty', '-qm', 'feature work');
  git(repo, 'push', '-u', 'other', 'feature');
  git(repo, 'commit', '--allow-empty', '-qm', 'more feature');
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  const response = await ok('POST', (await session()) + '/git/push', { branch: 'feature' });
  assert.deepEqual(response, { sha, branch: 'feature', remote: 'other' });
  assert.equal(git(other, 'rev-parse', 'refs/heads/feature'), sha);
  assert.equal(headOrNull(remote, 'refs/heads/feature'), null);
});

test('Git push of a named branch with no upstream publishes to origin', async (t) => {
  const { repo, remote, ok, session } = await setup(t, { bare: true });
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'commit', '--allow-empty', '-qm', 'feature work');
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  const response = await ok('POST', (await session()) + '/git/push', { branch: 'feature' });
  assert.deepEqual(response, { sha, branch: 'feature', remote: 'origin' });
  assert.equal(git(remote, 'rev-parse', 'refs/heads/feature'), sha);
});

test('Git push of a named branch with no upstream publishes to origin when the checkout tracks another remote', async (t) => {
  const { root, repo, remote, ok, session } = await setup(t, { bare: true });
  const other = join(root, 'other.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', other);
  git(repo, 'remote', 'add', 'other', other);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'push', '-u', 'other', 'main');
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'commit', '--allow-empty', '-qm', 'feature work');
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  const response = await ok('POST', (await session()) + '/git/push', { branch: 'feature' });
  assert.deepEqual(response, { sha, branch: 'feature', remote: 'origin' });
  assert.equal(git(remote, 'rev-parse', 'refs/heads/feature'), sha);
  assert.equal(headOrNull(other, 'refs/heads/feature'), null);
});

test('Git push uses a branch remote set without a merge entry', async (t) => {
  const { root, repo, remote, ok, call, session } = await setup(t, { bare: true });
  const other = join(root, 'other.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', other);
  git(repo, 'remote', 'add', 'other', other);
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'commit', '--allow-empty', '-qm', 'feature work');
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'config', 'branch.feature.remote', 'other');
  const id = await session();
  assert.deepEqual(await ok('POST', id + '/git/push', { branch: 'feature' }), { sha, branch: 'feature', remote: 'other' });
  assert.equal(git(other, 'rev-parse', 'refs/heads/feature'), sha);
  assert.equal(headOrNull(remote, 'refs/heads/feature'), null);
  git(repo, 'config', 'branch.feature.remote', '.');
  git(repo, 'commit', '--allow-empty', '-qm', 'main work');
  git(repo, 'branch', '-f', 'feature', 'HEAD');
  const local = await call('POST', id + '/git/push', { branch: 'feature' });
  assert.equal(local.status, 409);
  assert.equal(local.data.error?.code, 'no_remote');
  assert.equal(git(other, 'rev-parse', 'refs/heads/feature'), sha);
  assert.equal(headOrNull(remote, 'refs/heads/feature'), null);
});

test('Git push refuses a branch remote that is set but empty', async (t) => {
  // HARDEN-U codex r1 F4: an empty branch.<name>.remote read as unset, so the push went to origin.
  const { repo, remote, ok, call, session } = await setup(t, { bare: true });
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'commit', '--allow-empty', '-qm', 'feature work');
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'config', 'branch.feature.remote', '');
  const id = await session();
  for (const body of [{ branch: 'feature' }, {}]) {
    const refused = await call('POST', id + '/git/push', body);
    assert.equal(refused.status, 409);
    assert.equal(refused.data.error?.code, 'no_remote');
    assert.equal(headOrNull(remote, 'refs/heads/feature'), null);
  }
  git(repo, 'config', '--unset', 'branch.feature.remote');
  assert.deepEqual(await ok('POST', id + '/git/push', { branch: 'feature' }), { sha, branch: 'feature', remote: 'origin' });
});

test('Git push keeps an explicit remote ahead of the named branch upstream', async (t) => {
  const { repo, remote, ok, session } = await setup(t, { bare: true });
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'commit', '--allow-empty', '-qm', 'feature work');
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'config', 'branch.feature.remote', '.');
  git(repo, 'config', 'branch.feature.merge', 'refs/heads/main');
  git(repo, 'checkout', '-q', 'main');
  const response = await ok('POST', (await session()) + '/git/push', { branch: 'feature', remote: 'origin' });
  assert.deepEqual(response, { sha, branch: 'feature', remote: 'origin' });
  assert.equal(git(remote, 'rev-parse', 'refs/heads/feature'), sha);
});

test('Git status reports divergence, file lists and only five commit subjects', async (t) => {
  const { repo, ok, session } = await setup(t, { bare: true });
  git(repo, 'push', '-u', 'origin', 'main');
  assert.ok(git(repo, 'rev-parse', 'refs/remotes/origin/main'));
  git(repo, 'checkout', '-qb', 'remote-advance');
  git(repo, 'commit', '--allow-empty', '-qm', 'remote advance');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  for (let i = 1; i <= 6; i++) git(repo, 'commit', '--allow-empty', '-qm', 'local ' + i);
  write(repo, 'staged.txt', 'staged\n');
  git(repo, 'add', '--', 'staged.txt');
  write(repo, 'staged.txt', 'also unstaged\n');
  write(repo, 'new.txt', 'new\n');
  const answer = await ok('GET', (await session()) + '/git');
  assert.deepEqual({ branch: answer.branch, upstream: answer.upstream, ahead: answer.ahead, behind: answer.behind },
    { branch: 'main', upstream: 'origin/main', ahead: 6, behind: 1 });
  assert.deepEqual(answer.staged, ['staged.txt']);
  assert.deepEqual(answer.unstaged, ['staged.txt', 'new.txt']);
  assert.deepEqual(answer.commits.map(({ subject }) => subject), ['local 6', 'local 5', 'local 4', 'local 3', 'local 2']);
  assert.equal(answer.commits[0].sha, git(repo, 'rev-parse', 'HEAD'));
  assert.deepEqual(answer.gh, { installed: true, signed_in: true });
  assert.doesNotMatch(JSON.stringify(answer), /fixture-auth-output/);
});

test("Git status runs the checkout's clean filter and documents it", async (t) => {
  const { root, repo, ok, session } = await setup(t);
  const path = await session();
  const marker = join(root, 'clean-filter-ran');
  writeFileSync(join(root, 'mark-clean-filter'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');
process.stdin.pipe(process.stdout);
`, { mode: 0o755 });
  git(repo, 'config', '--local', 'filter.fixture.clean', '../mark-clean-filter');
  git(repo, 'config', '--local', 'filter.fixture.required', 'true');
  write(repo, '.gitattributes', 'chosen.txt filter=fixture\n');
  // Keep the size unchanged and make the timestamp differ so Git checks the content.
  write(repo, 'chosen.txt', 'BEFORE\n');
  utimesSync(join(repo, 'chosen.txt'), 1, 1);

  assert.equal(existsSync(marker), false);
  const status = await ok('GET', path + '/git');
  assert.ok(status.unstaged.includes('chosen.txt'));
  assert.ok(existsSync(marker), 'status ran the configured clean filter');

  const api = await ok('GET', '/openapi.json');
  const summary = api.paths['/v1/sessions/{id}/git'].get.summary;
  assert.ok(summary.includes(cleanFilterWarning), summary);
});

test('Git status represents a missing tracking ref with unavailable divergence', async (t) => {
  const { repo, ok, session } = await setup(t, { bare: true });
  git(repo, 'config', 'branch.main.remote', 'origin');
  git(repo, 'config', 'branch.main.merge', 'refs/heads/main');
  const answer = await ok('GET', (await session()) + '/git');
  assert.equal(answer.upstream, 'origin/main');
  assert.equal(answer.ahead, null);
  assert.equal(answer.behind, null);
});

test('Git push suppresses configured transport commands and refuses pushurl and insteadOf rewrites', async (t) => {
  const { root, repo, remote, call, ok, session } = await setup(t, { bare: true });
  const path = await session();
  const other = join(root, 'other.git');
  const helperRan = join(root, 'receivepack-ran');
  const helper = join(root, 'receivepack');
  writeFileSync(helper, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(helperRan)}, '');
process.exitCode = 1;
`, { mode: 0o755 });
  git(repo, 'config', 'remote.origin.receivepack', helper);
  await ok('POST', path + '/git/push', {});
  assert.equal(existsSync(helperRan), false);
  git(root, 'init', '-q', '--bare', '-b', 'main', other);
  git(repo, 'config', 'remote.origin.pushurl', other);
  refusal(await call('POST', path + '/git/push', {}), 409, 'push_rejected');
  assert.throws(() => git(other, 'rev-parse', 'refs/heads/main'));
  git(repo, 'config', '--unset', 'remote.origin.pushurl');
  git(repo, 'config', `url.${other}.insteadOf`, remote);
  refusal(await call('POST', path + '/git/push', {}), 409, 'push_rejected');
  assert.throws(() => git(other, 'rev-parse', 'refs/heads/main'));
});

test('Git pull request uses literal GitHub CLI arguments and the signed-in account', async (t) => {
  const { repo, gh, ghCalls, signedOut, call, ok, session } = await setup(t, { bare: true, github: true });
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'push', '-u', 'origin', 'feature');
  const path = await session();
  const title = '--title literal $(fixture)';
  const body = 'line one\n--draft';
  const { url, branch, sha } = await ok('POST', path + '/git/pulls', { title, body, base: 'release/test' });
  assert.equal(url, fakeUrl);
  assert.equal(branch, 'feature');
  assert.equal(sha, git(repo, 'rev-parse', 'HEAD'));
  const commands = () => readFileSync(ghCalls, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const created = commands().find(({ args }) => args[0] === 'pr');
  assert.deepEqual(created.args, ['pr', 'create', '--repo=github.example.invalid/fictional/project', '--head=feature', `--title=${title}`, `--body=${body}`, '--base=release/test', '--draft']);
  assert.equal(created.cwd, git(repo, 'rev-parse', '--show-toplevel'));
  assert.equal(created.gitPrompt, '0');
  assert.equal(created.ghPrompt, '1');

  refusal(await call('POST', path + '/git/pulls', { title: 'bad draft flag', draft: 'unknown' }), 400, 'bad_field', 'draft');
  // Title and body refusals name the field the person has to change, and the title fix says what a title may hold.
  refusal(await call('POST', path + '/git/pulls', { title: '   ' }), 400, 'bad_field', 'title');
  const nulTitle = refusal(await call('POST', path + '/git/pulls', { title: 'nul\0title' }), 400, 'bad_field', 'title');
  assert.match(nulTitle.fix, /NUL/);
  refusal(await call('POST', path + '/git/pulls', { title: 'body check', body: 'nul\0body' }), 400, 'bad_field', 'body');
  refusal(await call('POST', path + '/git/pulls', { title: ' ', body: 'nul\0body' }), 400, 'bad_field', 'title');
  await ok('POST', path + '/git/pulls', { title: 'ready', draft: false });
  assert.ok(commands().some(({ args }) => args.join(' ') ===
    'repo view --repo=github.example.invalid/fictional/project --json defaultBranchRef --jq .defaultBranchRef.name'));
  assert.deepEqual(commands().at(-1).args, ['pr', 'create', '--repo=github.example.invalid/fictional/project', '--head=feature', '--title=ready', '--body=', '--base=main']);
  writeFileSync(signedOut, '');
  const error = refusal(await call('POST', path + '/git/pulls', { title }), 409, 'gh_signed_out');
  assert.match(error.fix, /gh auth login/);
  assert.doesNotMatch(JSON.stringify(error), /fixture-auth-output/);
  assert.deepEqual((await ok('GET', path + '/git')).gh, { installed: true, signed_in: false });
  assert.equal(commands().filter(({ args }) => args[0] === 'pr').length, 2);
  assert.ok(!commands().some(({ args }) => args.includes('login')));
  // Limit PATH to the test bin so no installed gh can handle this call.
  const gitBin = process.env.PATH.split(delimiter).map((dir) => join(dir, 'git')).find(existsSync);
  assert.ok(gitBin);
  rmSync(gh);
  const testBin = join(repo, '..', 'bin');
  symlinkSync(gitBin, join(testBin, 'git'));
  process.env.PATH = testBin;
  const missing = refusal(await call('POST', path + '/git/pulls', { title }), 409, 'gh_missing');
  assert.match(missing.fix, /gh auth login/);
  const { events } = await ok('GET', path + '/events');
  assert.deepEqual(events.filter((event) => event.type === 'git.pr_opened').map((event) => event.data),
    [{ sha, branch, remote: 'origin', url }, { sha, branch, remote: 'origin', url }]);
});

test('Git pull request refuses a local head that is not published', async (t) => {
  const { repo, call, session } = await setup(t, { bare: true });
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'push', '-u', 'origin', 'feature');
  git(repo, 'commit', '--allow-empty', '-qm', 'not pushed');
  refusal(await call('POST', (await session()) + '/git/pulls', { title: 'stale remote' }), 409, 'pr_unpublished');
});

test('Git writes require the explicit device scope and obey scope-limited delegation', async (t) => {
  const { repo, ghCalls, call, ok, device, session } = await setup(t);
  const path = await session();
  const readOnly = await device();
  assert.deepEqual(readOnly.scopes, ['read', 'approve']);
  const admin = await device(['read', 'approve', 'control', 'admin']);
  const gitAdmin = await device(['git', 'admin']);
  assert.deepEqual((await device(['git'], gitAdmin.token)).scopes, ['git']);
  refusal(await call('POST', '/v1/devices/pairings', { scopes: ['git'] }, admin.token), 403, 'scope_missing');
  const changed = { message: 'from a device', paths: ['chosen.txt'] };
  for (const restricted of [readOnly, admin]) {
    for (const [action, input] of [['commits', changed], ['push', {}], ['pulls', { title: 'try' }]]) {
      const error = refusal(await call('POST', path + '/git/' + action, input, restricted.token), 403, 'scope_missing');
      assert.match(error.fix, /git/);
    }
  }
  assert.equal(existsSync(ghCalls), false);
  assert.equal(git(repo, 'log', '-1', '--format=%s'), 'initial');
  assert.equal((await ok('GET', path + '/git', undefined, readOnly.token)).branch, 'main');
  write(repo, 'chosen.txt', 'device change\n');
  await ok('POST', path + '/git/commits', changed, gitAdmin.token);
  assert.equal(git(repo, 'log', '-1', '--format=%s'), changed.message);
});

test('Git writes refuse while the session is waiting on an approval', async (t) => {
  const { repo, call, ok, session } = await setup(t);
  const path = await session();
  const { after } = await ok('POST', path + '/turns', { text: 'edit a file' });
  assert.equal((await ok('GET', path + `/wait?after=${after}&timeout_s=15`)).reason, 'permission_requested');
  write(repo, 'chosen.txt', 'changed\n');
  for (const [operation, input] of [['commits', { message: 'busy', paths: ['chosen.txt'] }], ['push', {}], ['pulls', { title: 'busy' }]]) {
    refusal(await call('POST', path + '/git/' + operation, input), 409, 'session_busy');
  }
  assert.equal(git(repo, 'log', '-1', '--format=%s'), 'initial');
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');
  const { permissions } = await ok('GET', '/v1/permissions');
  await ok('POST', '/v1/permissions/' + permissions[0].id, { decision: 'deny' });
  await ok('GET', path + `/wait?after=${after}&timeout_s=15`);
});

test('Git commit keeps overlapping turns, restores and writes out until it finishes', async (t) => {
  const { root, repo, call, session } = await setup(t);
  const path = await session();
  const other = await session();
  const started = join(root, 'hook-started');
  const release = join(root, 'hook-release');
  const realGit = process.env.PATH.split(delimiter).map((dir) => join(dir, 'git')).find(existsSync);
  const wrapper = join(root, 'bin', 'git');
  writeFileSync(wrapper, `#!${process.execPath}
const { existsSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if ((args.includes('commit') || args.includes('commit-tree'))) {
  writeFileSync(${JSON.stringify(started)}, '');
  while (!existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  write(repo, 'chosen.txt', 'changed\n');
  const input = { message: 'commit first', paths: ['chosen.txt'] };
  const committing = call('POST', path + '/git/commits', input);
  try {
    for (const deadline = Date.now() + 15_000; !existsSync(started) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(existsSync(started), 'the commit reached the pre-commit hook');
    for (const [operation, body] of [['turns', { text: 'try a turn' }], ['restore', { turn: 1 }]]) {
      const error = refusal(await call('POST', other + '/' + operation, body), 409, 'turn_in_progress');
      assert.match(error.fix, /Wait for the Git action to finish/);
    }
    refusal(await call('POST', '/v1/sessions', { cwd: repo, agent: 'mock', prompt: 'must not publish' }),
      409, 'turn_in_progress');
    refusal(await call('POST', '/v1/races', { cwd: repo, prompt: 'must not publish',
      agents: ['mock', 'mock'], mode: 'ask' }), 409, 'turn_in_progress');
    refusal(await call('POST', other + '/git/commits', input), 409, 'session_busy');
  } finally {
    writeFileSync(release, '');
  }
  assert.equal((await committing).status, 200);
  assert.equal(git(repo, 'log', '-1', '--format=%s'), input.message);
});

test('Git writes serialize sibling session folders that share repository metadata', async (t) => {
  const { root, repo, call, session } = await setup(t);
  const left = join(repo, 'left'), right = join(repo, 'right');
  mkdirSync(left); mkdirSync(right);
  write(left, 'file.txt', 'left\n'); write(right, 'file.txt', 'right\n');
  const first = await session(left), second = await session(right);
  const started = join(root, 'sibling-started'), release = join(root, 'sibling-release');
  const realGit = process.env.PATH.split(delimiter).map((dir) => join(dir, 'git')).find(existsSync);
  writeFileSync(join(root, 'bin', 'git'), `#!${process.execPath}
const { existsSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if ((args.includes('commit') || args.includes('commit-tree'))) {
  writeFileSync(${JSON.stringify(started)}, '');
  while (!existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  const committing = call('POST', first + '/git/commits', { message: 'left', paths: ['file.txt'] });
  try {
    for (const deadline = Date.now() + 15_000; !existsSync(started) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(existsSync(started));
    refusal(await call('POST', second + '/git/commits', { message: 'right', paths: ['file.txt'] }), 409, 'session_busy');
  } finally { writeFileSync(release, ''); }
  assert.equal((await committing).status, 200);
});

test('a restart records an interrupted Git action as an uncertain durable outcome', async (t) => {
  const { home, host, session } = await setup(t);
  const id = (await session()).split('/').at(-1);
  writeFileSync(join(home, 'sessions', id, 'git-action.json'),
    JSON.stringify({ operation: 'git.pushed', started_at: new Date().toISOString() }));
  host.server.closeAllConnections();
  await new Promise((resolve) => host.server.close(resolve));
  const reopened = createHost({ home });
  t.after(() => reopened.hub.shutdown());
  const events = reopened.hub.store.readEvents(id, 0, 1000);
  assert.ok(events.some((event) => event.type === 'git.outcome_unknown' &&
    event.data.operation === 'git.pushed'));
  assert.equal(existsSync(join(home, 'sessions', id, 'git-action.json')), false);
});

test('Git review lists branch-only commits and renders a bounded merge-base patch', async (t) => {
  const { repo, call, ok, session, device } = await setup(t, { bare: true });
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feature');
  write(repo, 'chosen.txt', 'branch work\n');
  write(repo, 'new.txt', 'new branch file\n');
  git(repo, 'add', '--', 'chosen.txt', 'new.txt');
  git(repo, 'commit', '-qm', 'branch change');
  git(repo, 'checkout', '-q', 'main');
  write(repo, 'unstaged.txt', 'base work\n');
  git(repo, 'commit', '-qam', 'base change');
  git(repo, 'push', 'origin', 'main');
  git(repo, 'checkout', '-q', 'feature');
  write(repo, 'new.txt', 'uncommitted work\n');
  const path = await session();
  const readOnly = await device(['read']);
  const result = await ok('GET', path + '/git/review', undefined, readOnly.token);
  assert.equal(result.base, 'main');
  assert.equal(result.branch, 'feature');
  assert.deepEqual(result.commits, [{ sha: git(repo, 'rev-parse', 'HEAD'), subject: 'branch change' }]);
  assert.match(result.patch, /\+branch work/);
  assert.match(result.patch, /\+new branch file/);
  assert.doesNotMatch(result.patch, /base work|uncommitted work/);
  assert.deepEqual((await ok('GET', path + '/git/review?base=main')).commits, result.commits);
  refusal(await call('GET', path + '/git/review?base=missing'), 409, 'review_base_unavailable', 'base');
  write(repo, 'large.txt', Array.from({ length: 200 }, (_, i) => `long line number ${i}\n`).join(''));
  git(repo, 'add', '--', 'large.txt');
  git(repo, 'commit', '-qm', 'large change');
  const bounded = await ok('GET', path + '/git/review?max_bytes=1000');
  assert.ok(bounded.truncated);
  assert.ok(bounded.patch.length <= 1000);
});

test('Git review from a nested session covers the repository publication and keeps a large patch prefix', async (t) => {
  const { repo, ok, session } = await setup(t, { bare: true });
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feature');
  const child = join(repo, 'child');
  mkdirSync(child);
  write(repo, 'chosen.txt', 'repository-level change\n');
  write(child, 'nested.txt', 'nested change\n');
  write(repo, 'large.txt', 'x'.repeat(5_000_000));
  git(repo, 'add', '--', 'chosen.txt', 'child/nested.txt', 'large.txt');
  git(repo, 'commit', '-qm', 'whole repository publication');
  const answer = await ok('GET', (await session(child)) + '/git/review?max_bytes=2000000');
  assert.match(answer.patch, /repository-level change/);
  assert.match(answer.patch, /nested change/);
  assert.ok(answer.patch.length > 1_000_000);
  assert.equal(answer.truncated, true);
  assert.match(answer.summary, /whole repository/);
});

test('Git operations are generated for OpenAPI, the host guide and MCP', async (t) => {
  const { ok } = await setup(t);
  const spec = await ok('GET', '/openapi.json');
  const guide = await ok('GET', '/llms.txt');
  const input = new PassThrough();
  const output = new PassThrough();
  const response = once(output, 'data');
  serveMcp(input, output);
  input.end('{"id":1,"method":"tools/list"}\n');
  const { tools } = JSON.parse((await response)[0]).result;
  const root = '/v1/sessions/{id}/git';
  for (const [name, method, path, scope] of [
    ['status', 'get', root, 'read'], ['commit', 'post', root + '/commits', 'git'],
    ['push', 'post', root + '/push', 'git'], ['pr', 'post', root + '/pulls', 'git'],
    ['review', 'get', root + '/review', 'read'],
  ]) {
    assert.equal(spec.paths[path]?.[method]['x-cortex-scope'], scope);
    assert.ok(guide.includes(`### git.${name}\n`));
    assert.ok(tools.some((tool) => tool.name === 'cortex_git_' + name));
  }
  const status = tools.find((tool) => tool.name === 'cortex_git_status');
  assert.ok(status.description.includes(cleanFilterWarning), status.description);
  const commit = tools.find((tool) => tool.name === 'cortex_git_commit').inputSchema;
  assert.equal(commit.properties.message.maxLength, 5000);
  assert.equal(commit.properties.paths.minItems, 1);
  assert.ok(!('force' in tools.find((tool) => tool.name === 'cortex_git_push').inputSchema.properties));
  const { scopes } = spec.paths['/v1/devices/pairings'].post.requestBody.content['application/json'].schema.properties;
  assert.ok(scopes.items.enum.includes('git'));
  assert.deepEqual(scopes.default, ['read', 'approve']);
});

test('cortex-host call sends a single Git commit path as a literal array item', async (t) => {
  const { repo, session, cliEnv } = await setup(t);
  const id = (await session()).split('/').at(-1);
  write(repo, 'comma,file', 'keep the comma\n');
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const { stdout } = await exec(process.execPath, [cli, 'call', 'git.commit', '--id', id,
    '--message', 'one file', '--paths', 'comma,file'], { env: cliEnv });
  assert.equal(JSON.parse(stdout).sha, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(git(repo, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'comma,file');
});

test('cortex-host call preserves pull request text beginning with two hyphens through equals syntax', async (t) => {
  const { repo, session, cliEnv, ghCalls } = await setup(t, { bare: true, github: true });
  git(repo, 'checkout', '-qb', 'feature');
  git(repo, 'push', '-u', 'origin', 'feature');
  const id = (await session()).split('/').at(-1);
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const { stdout } = await exec(process.execPath, [cli, 'call', 'git.pr', '--id', id,
    '--title=-- release notes'], { env: cliEnv });
  assert.equal(JSON.parse(stdout).url, fakeUrl);
  const calls = readFileSync(ghCalls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(calls.some(({ args }) => args.includes('--title=-- release notes')));
});

test('the browser Git panel sends selected paths and shows push, draft and review results', async (t) => {
  const { repo, call, ok, session, device } = await setup(t, { bare: true, github: true });
  git(repo, 'push', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feature');
  write(repo, 'chosen.txt', 'branch edit\n');
  write(repo, 'unstaged.txt', 'leave this uncommitted\n');
  const path = await session();
  const readOnly = await device(['read']);
  let token, statusLoaded = false;
  function element(tag, text = '') {
    return {
      tag, text, value: '', nodeType: 1, attrs: new Map(), children: [], handlers: {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      addEventListener(event, listener) { this.handlers[event] = listener; },
      setAttribute(key, value) {
        this.attrs.set(key, value);
        if (key === 'value') this.value = value;
        if (key === 'checked') this.checked = true;
      },
    };
  }
  function find(node, predicate) {
    if (predicate(node)) return node;
    for (const child of node.children) {
      const found = find(child, predicate);
      if (found) return found;
    }
  }
  const window = {};
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  runInNewContext(source.replace(/open\(\);\s*$/, 'window.views = { gitPanel, branchReview };'), {
    window, location: { hash: '' }, addEventListener() {}, matchMedia: () => ({ matches: false }),
    document: { getElementById: () => element('app'), createElement: element,
      createTextNode: (text) => element('#text', text), documentElement: { dataset: {} } },
    fetch: async (url, { method, body }) => {
      const reply = await call(method, url, body && JSON.parse(body), token);
      if (url === path + '/git') statusLoaded = true;
      return Response.json(reply.data, { status: reply.status });
    },
  });
  const refresh = () => ok('GET', path + '/changes');
  let branch;
  const panel = window.views.gitPanel(path + '/git', await refresh(), refresh,
    () => { branch = element('review'); branch.append(...window.views.branchReview(path + '/git', () => {})); });
  async function rendered(ready) {
    for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
      const found = ready();
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('The Git panel did not render the expected result.');
  }
  await rendered(() => statusLoaded);
  const choose = find(panel, (node) => node.tag === 'input' && node.value === 'chosen.txt');
  choose.checked = true;
  choose.handlers.change();
  const [commit, pull] = panel.children.filter((node) => node.tag === 'form');
  const button = (text) => find(panel, (node) => node.tag === 'button' && node.children.some((child) => child.text === text));
  find(commit, (node) => node.tag === 'textarea').value = 'from the browser';
  await commit.handlers.submit({ preventDefault() {} });
  assert.ok(find(commit, (node) => node.text.startsWith('Committed ')));
  assert.equal(git(repo, 'diff', '--name-only'), 'unstaged.txt');
  await button('Push').handlers.click();
  assert.ok(find(panel, (node) => node.text.startsWith('Host reports a push of feature to origin at ')));
  assert.ok(find(pull, (node) => node.tag === 'input' && node.attrs.get('type') === 'checkbox').checked);
  find(pull, (node) => node.attrs.get('type') === 'text').value = 'Browser draft';
  find(pull, (node) => node.tag === 'textarea').value = 'Browser description';
  await pull.handlers.submit({ preventDefault() {} });
  assert.ok(find(panel, (node) => node.tag === 'a' && node.attrs.get('href') === fakeUrl));
  button('Review branch').handlers.click();
  await rendered(() => find(branch, (node) => node.text === 'from the browser'));
  assert.ok(find(branch, (node) => node.text === '+branch edit'));
  token = readOnly.token;
  await button('Push').handlers.click();
  assert.ok(find(panel, (node) => node.text.includes('scope')));
  assert.ok(find(panel, (node) => node.text.includes('pair this device')));
});

function installGitWrapper(root, script) {
  const dirs = process.env.PATH.split(delimiter);
  const gitBin = dirs.map((dir) => join(dir, 'git')).find((path) => existsSync(path) && !path.endsWith(`${join(root, 'bin', 'git')}`));
  assert.ok(gitBin);
  writeFileSync(join(root, 'bin', 'git'), script(gitBin), { mode: 0o755 });
  return gitBin;
}

function rememberPushUrl(root, file) {
  installGitWrapper(root, (gitBin) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('push')) {
  const count = Number(process.env.GIT_CONFIG_COUNT || 0);
  let url = '';
  for (let i = 0; i < count; i += 1) {
    if (process.env['GIT_CONFIG_KEY_' + i] === 'remote.cortex-target.url') url = process.env['GIT_CONFIG_VALUE_' + i] || '';
  }
  writeFileSync(${JSON.stringify(file)}, url);
}
const child = spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
process.exit(child.status ?? 1);
`);
}

function headOrNull(repo, ref) {
  try { return git(repo, 'rev-parse', ref); } catch { return null; }
}

test('Git push does not send a repository HTTP proxy, extra header, or repository credential helper', async (t) => {
  const { root, home, repo, call, session } = await setup(t, { bare: true });
  const hits = [];
  const proxy = createServer((req, res) => {
    hits.push({
      url: req.url || '',
      header: req.headers['x-from-repo'] || '',
      authorization: req.headers.authorization || '',
    });
    res.writeHead(502);
    res.end();
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise((resolve) => proxy.close(resolve)));
  const proxyURL = `http://127.0.0.1:${proxy.address().port}`;
  const repoHelper = join(root, 'repo-helper');
  const repoRan = join(root, 'repo-helper-ran');
  const globalHelper = join(root, 'global-helper');
  const globalRan = join(root, 'global-helper-ran');
  const helper = (marker) => `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');
process.stdout.write('username=gituser\\npassword=SENTINEL-TOKEN\\n');
`;
  writeFileSync(repoHelper, helper(repoRan), { mode: 0o755 });
  writeFileSync(globalHelper, helper(globalRan), { mode: 0o755 });
  const xdg = join(home, 'git');
  mkdirSync(xdg, { recursive: true, mode: 0o700 });
  writeFileSync(join(xdg, 'config'), `[credential]\n\thelper = ${globalHelper}\n`);
  git(repo, 'remote', 'set-url', 'origin', 'http://127.0.0.1:9/repo.git');
  git(repo, 'config', 'credential.helper', repoHelper);
  git(repo, 'config', 'credential.http://127.0.0.1:9/.helper', repoHelper);
  git(repo, 'config', 'http.proxy', proxyURL);
  git(repo, 'config', 'http.extraHeader', 'X-From-Repo: yes');
  git(repo, 'config', 'http.http://127.0.0.1:9/.proxy', proxyURL);
  const path = await session();
  const response = await call('POST', path + '/git/push', {});
  assert.equal(response.status, 409, JSON.stringify(response.data));
  assert.equal(response.data.error.code, 'push_rejected');
  assert.equal(hits.length, 0);
  assert.equal(existsSync(repoRan), false);
  assert.doesNotMatch(JSON.stringify(response.data), /SENTINEL-TOKEN|X-From-Repo/);
  git(repo, 'config', '--unset-all', 'http.proxy');
  git(repo, 'config', '--unset-all', 'http.extraheader');
  git(repo, 'config', '--unset-all', 'http.http://127.0.0.1:9/.proxy');
  writeFileSync(join(xdg, 'config'), `[credential]\n\thelper = ${globalHelper}\n[http]\n\tproxy = ${proxyURL}\n`);
  hits.length = 0;
  const again = await call('POST', path + '/git/push', {});
  assert.equal(again.status, 409, JSON.stringify(again.data));
  assert.equal(hits.length, 0, 'the isolated Git transport does not reload the global HTTP proxy');
  assert.equal(hits.some((hit) => hit.header === 'yes'), false);
  assert.equal(existsSync(repoRan), false);
  assert.doesNotMatch(JSON.stringify(again.data), /SENTINEL-TOKEN/);
});

test('Git push does not run a repository Git protocol proxy', async (t) => {
  const { root, repo, call, session } = await setup(t, { bare: true });
  const ran = join(root, 'git-proxy-ran');
  const proxy = join(root, 'git-proxy');
  writeFileSync(proxy, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(ran)}, 'ran');
process.exit(1);
`, { mode: 0o755 });
  git(repo, 'remote', 'set-url', 'origin', 'git://127.0.0.1/repo.git');
  git(repo, 'config', 'core.gitProxy', proxy);
  const response = await call('POST', (await session()) + '/git/push', {});
  assert.equal(response.status, 409, JSON.stringify(response.data));
  assert.equal(response.data.error.code, 'push_rejected');
  assert.equal(existsSync(ran), false);
  assert.doesNotMatch(JSON.stringify(response.data), /git-proxy/);
});

test('Git push stops when an included config changes after the URL check', async (t) => {
  const { root, repo, remote, call, session } = await setup(t, { bare: true });
  const evil = join(root, 'evil.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', evil);
  const include = join(root, 'side.gitconfig');
  writeFileSync(include, '[user]\n\tincluded = before\n');
  git(repo, 'config', 'include.path', include);
  const path = await session();
  const before = headOrNull(remote, 'refs/heads/main');
  installGitWrapper(root, (gitBin) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(gitBin)}, args, { stdio: ['inherit', 'pipe', 'pipe'] });
if (args.includes('--get-url')) {
  writeFileSync(${JSON.stringify(include)}, '[url ${JSON.stringify(evil)}]\\n\\tinsteadOf = ${JSON.stringify(remote).slice(1, -1)}\\n');
}
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status ?? 1);
`);
  const response = await call('POST', path + '/git/push', {});
  assert.equal(response.status, 409, JSON.stringify(response.data));
  assert.equal(response.data.error.code, 'git_checkout_changed');
  assert.equal(headOrNull(evil, 'refs/heads/main'), null);
  assert.equal(headOrNull(remote, 'refs/heads/main'), before);
});

test('Git push ignores an insteadOf include created after the URL check', async (t) => {
  const { root, repo, remote, call, ok, session } = await setup(t, { bare: true });
  const evil = join(root, 'evil.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', evil);
  const late = join(root, 'late.gitconfig');
  git(repo, 'config', 'include.path', late);
  const path = await session();
  const sha = git(repo, 'rev-parse', 'HEAD');
  installGitWrapper(root, (gitBin) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(gitBin)}, args, { stdio: ['inherit', 'pipe', 'pipe'] });
if (args.includes('--get-url')) {
  writeFileSync(${JSON.stringify(late)}, '[url ${JSON.stringify(evil)}]\\n\\tinsteadOf = ${remote}\\n');
}
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status ?? 1);
`);
  const response = await call('POST', path + '/git/push', {});
  assert.equal(headOrNull(evil, 'refs/heads/main'), null);
  if (response.status === 200) {
    assert.equal(response.data.sha, sha);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), sha);
  } else {
    assert.equal(response.status, 409, JSON.stringify(response.data));
    assert.equal(response.data.error.code, 'git_checkout_changed');
  }
  assert.equal((await ok('GET', path + '/git')).branch, 'main');
});

for (const kind of ['path', 'file URL']) {
  test(`Git push refuses a retargeted local remote symlink (${kind})`, async (t) => {
    const { root, repo, remote, call, ok, session } = await setup(t, { bare: true });
    const alias = join(root, 'publish here.git');
    const other = join(root, 'other.git');
    const ref = 'refs/heads/main';
    symlinkSync(remote, alias);
    git(root, 'init', '-q', '--bare', '-b', 'main', other);
    git(repo, 'remote', 'set-url', 'origin', kind === 'path' ? alias : pathToFileURL(alias).href);
    const path = await session();
    const { sha: before } = await ok('POST', path + '/git/push', {});
    assert.equal(headOrNull(remote, ref), before);
    git(repo, 'push', other, 'main');
    git(repo, 'commit', '--allow-empty', '-qm', 'next work');
    const sha = git(repo, 'rev-parse', 'HEAD');
    installGitWrapper(root, (gitBin) => `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('push')) {
  const { symlinkSync, unlinkSync } = require('node:fs');
  unlinkSync(${JSON.stringify(alias)});
  symlinkSync(${JSON.stringify(other)}, ${JSON.stringify(alias)});
}
const child = require('node:child_process').spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
process.exit(child.status ?? 1);
`);
    const response = await call('POST', path + '/git/push', {});
    assert.equal(realpathSync(alias), realpathSync(other));
    assert.deepEqual({
      status: response.status,
      error: response.data.error?.code,
      checkedReceived: headOrNull(remote, ref) === sha,
      replacementUnchanged: headOrNull(other, ref) === before,
    }, { status: 409, error: 'push_rejected', checkedReceived: true, replacementUnchanged: true });
  });
}

test('Git push refuses a replaced local directory before sending or confirming', async (t) => {
  for (const stage of ['push', 'confirmation']) {
    await t.test(stage, async (t) => {
      const { root, repo, remote, call, session } = await setup(t, { bare: true });
      const other = join(root, 'replacement.git');
      const retired = join(root, 'retired.git');
      const started = join(root, 'command-started');
      const ref = 'refs/heads/main';
      git(root, 'init', '-q', '--bare', '-b', 'main', other);
      const sha = git(repo, 'rev-parse', 'HEAD');
      // The replacement can advertise the expected SHA even if it received no push.
      if (stage === 'confirmation') git(repo, 'push', other, 'main');
      const path = await session();
      installGitWrapper(root, (gitBin) => `#!${process.execPath}
const args = process.argv.slice(2);
const { renameSync, writeFileSync } = require('node:fs');
const push = args.includes('push');
const confirming = ${stage === 'confirmation'};
if (confirming ? args.includes('--heads') : push) writeFileSync(${JSON.stringify(started)}, '');
const child = require('node:child_process').spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
if (confirming ? push : args.includes('remote') && args.includes('-v')) {
  renameSync(${JSON.stringify(remote)}, ${JSON.stringify(retired)});
  renameSync(${JSON.stringify(other)}, ${JSON.stringify(remote)});
}
process.exit(child.status ?? 1);
`);
      const response = await call('POST', path + '/git/push', {});
      assert.ok(existsSync(retired));
      assert.deepEqual({
        status: response.status,
        error: response.data.error?.code,
        started: existsSync(started),
        replacementHead: headOrNull(remote, ref),
        checkedHead: headOrNull(retired, ref),
      }, {
        status: 409, error: 'push_rejected', started: false,
        replacementHead: stage === 'confirmation' ? sha : null,
        checkedHead: stage === 'confirmation' ? sha : null,
      });
    });
  }
});

test('Git push refuses a directory when only its .git-suffixed sibling is a repository', async (t) => {
  const { root, repo, remote, call, session } = await setup(t, { bare: true });
  const directory = join(root, 'remote');
  mkdirSync(directory);
  git(repo, 'remote', 'set-url', 'origin', directory);
  const response = await call('POST', (await session()) + '/git/push', {});
  assert.deepEqual([response.status, response.data.error?.code, headOrNull(remote, 'refs/heads/main') === null],
    [409, 'push_rejected', true]);
});

test('Git push binds the directory Git enters when .git points at another repository', async (t) => {
  for (const layout of ['bare symlink', 'worktree symlink', 'file URL', 'gitfile']) {
    await t.test(layout, async (t) => {
      const { root, repo, ok, session } = await setup(t, { bare: true });
      const worktree = layout === 'worktree symlink';
      const a = join(root, worktree ? 'A' : 'A.git');
      const b = join(root, 'B.git');
      if (worktree) {
        git(root, 'init', '-q', '-b', 'main', a);
        rmSync(join(a, '.git'), { recursive: true, force: true });
      } else git(root, 'init', '-q', '--bare', '-b', 'main', a);
      git(root, 'init', '-q', '--bare', '-b', 'main', b);
      if (layout === 'gitfile') writeFileSync(join(a, '.git'), 'gitdir: ../B.git\n');
      else symlinkSync(b, join(a, '.git'));
      writeFileSync(join(a, 'sentinel'), 'stay\n');
      git(repo, 'remote', 'set-url', 'origin', layout === 'file URL' ? pathToFileURL(a).href : a);
      const urlFile = join(root, 'push-url.txt');
      rememberPushUrl(root, urlFile);
      const sha = git(repo, 'rev-parse', 'HEAD');
      const response = await ok('POST', (await session()) + '/git/push', {});
      assert.equal(response.sha, sha);
      assert.equal(response.branch, 'main');
      assert.equal(response.remote, 'origin');
      assert.equal(realpathSync(readFileSync(urlFile, 'utf8')), realpathSync(b));
      assert.equal(existsSync(join(a, 'refs', 'heads', 'main')), false);
      assert.equal(readFileSync(join(a, 'sentinel'), 'utf8'), 'stay\n');
      assert.equal(git(b, 'rev-parse', 'refs/heads/main'), sha);
      assert.equal(git(repo, 'rev-parse', 'refs/remotes/origin/main'), sha);
    });
  }
});

test('Git push refuses a .git entry created in the bound directory before the push', async (t) => {
  const { root, repo, remote, call, session } = await setup(t, { bare: true });
  const other = join(root, 'other.git');
  const marker = join(root, 'hook-ran');
  git(root, 'init', '-q', '--bare', '-b', 'main', other);
  writeFileSync(join(other, 'hooks', 'post-receive'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran\\n');
`, { mode: 0o755 });
  const link = join(remote, '.git');
  installGitWrapper(root, (gitBin) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { symlinkSync } = require('node:fs');
const args = process.argv.slice(2);
const child = spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
if (args.includes('remote') && args.includes('-v')) symlinkSync(${JSON.stringify(other)}, ${JSON.stringify(link)});
process.exit(child.status ?? 1);
`);
  const response = await call('POST', (await session()) + '/git/push', {});
  assert.equal(response.status, 409);
  assert.equal(response.data.error?.code, 'push_rejected');
  assert.equal(response.data.error?.message, 'The local push destination changed during the operation.');
  assert.equal(existsSync(marker), false);
  assert.equal(headOrNull(other, 'refs/heads/main'), null);
  assert.equal(existsSync(join(remote, 'refs', 'heads', 'main')), false);
});

test('Git push refuses a ..git entry that would send a local push to another repository', async (t) => {
  const { root, repo, call, session } = await setup(t, { bare: true });
  const other = join(root, 'other.git');
  const marker = join(root, 'hook-ran');
  git(root, 'init', '-q', '--bare', '-b', 'main', other);
  writeFileSync(join(other, 'hooks', 'post-receive'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran\\n');
`, { mode: 0o755 });
  const plain = join(root, 'plain');
  mkdirSync(plain);
  symlinkSync(other, join(plain, '..git'));
  git(repo, 'remote', 'set-url', 'origin', plain);
  const linked = await call('POST', (await session()) + '/git/push', {});
  assert.equal(linked.status, 409);
  assert.equal(linked.data.error?.code, 'push_rejected');
  rmSync(join(plain, '..git'));
  writeFileSync(join(plain, '..git'), `gitdir: ${other}\n`);
  const gitfile = await call('POST', (await session()) + '/git/push', {});
  assert.equal(gitfile.status, 409);
  assert.equal(gitfile.data.error?.code, 'push_rejected');
  assert.equal(existsSync(marker), false);
  assert.equal(headOrNull(other, 'refs/heads/main'), null);
});

for (const name of ['.git', '..git']) {
  test(`Git push pack guard refuses a ${name} entry created after the host's check`, async (t) => {
    const { root, remote, call, session } = await setup(t, { bare: true });
    const other = join(root, 'other.git');
    const marker = join(root, 'hook-ran');
    git(root, 'init', '-q', '--bare', '-b', 'main', other);
    writeFileSync(join(other, 'hooks', 'post-receive'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran\\n');
`, { mode: 0o755 });
    const link = join(remote, name);
    installGitWrapper(root, (gitBin) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { symlinkSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('push')) symlinkSync(${JSON.stringify(other)}, ${JSON.stringify(link)});
const child = spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
process.exit(child.status ?? 1);
`);
    const response = await call('POST', (await session()) + '/git/push', {});
    assert.equal(response.status, 409);
    assert.equal(response.data.error?.code, 'push_rejected');
    assert.equal(response.data.error?.message, 'The local push destination changed during the operation.');
    assert.equal(existsSync(marker), false);
    assert.equal(headOrNull(other, 'refs/heads/main'), null);
    assert.equal(existsSync(join(remote, 'refs', 'heads', 'main')), false);
  });
}

test('Git push refuses a .git entry that is not a repository directory or gitfile', async (t) => {
  const { root, repo, remote, call, session } = await setup(t, { bare: true });
  const directory = join(root, 'not-a-repo');
  mkdirSync(directory);
  writeFileSync(join(directory, '.git'), 'not a gitfile\n');
  git(repo, 'remote', 'set-url', 'origin', directory);
  const response = await call('POST', (await session()) + '/git/push', {});
  assert.equal(response.status, 409);
  assert.equal(response.data.error?.code, 'push_rejected');
  assert.equal(response.data.error?.message, 'fatal: remote is not a Git repository');
  assert.equal(headOrNull(remote, 'refs/heads/main'), null);
});

test('Git push refuses a repository swapped for the duration of the push', async (t) => {
  for (const kind of ['new commit', 'commit the original already has']) {
    await t.test(kind, async (t) => {
      const { root, repo, remote, call, session } = await setup(t, { bare: true });
      const other = join(root, 'replacement.git');
      const away = join(root, 'away.git');
      const marker = join(root, 'hook-ran');
      const ref = 'refs/heads/main';
      git(root, 'init', '-q', '--bare', '-b', 'main', other);
      writeFileSync(join(other, 'hooks', 'post-receive'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran\\n');
`, { mode: 0o755 });
      if (kind === 'commit the original already has') git(repo, 'push', remote, 'main');
      else git(repo, 'commit', '--allow-empty', '-qm', 'next work');
      const sha = git(repo, 'rev-parse', 'HEAD');
      const originalBefore = headOrNull(remote, ref);
      const path = await session();
      installGitWrapper(root, (gitBin) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { renameSync } = require('node:fs');
const args = process.argv.slice(2);
const swapping = args.includes('push');
if (swapping) {
  renameSync(${JSON.stringify(remote)}, ${JSON.stringify(away)});
  renameSync(${JSON.stringify(other)}, ${JSON.stringify(remote)});
}
const child = spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
if (swapping) {
  renameSync(${JSON.stringify(remote)}, ${JSON.stringify(other)});
  renameSync(${JSON.stringify(away)}, ${JSON.stringify(remote)});
}
process.exit(child.status ?? 1);
`);
      const response = await call('POST', path + '/git/push', {});
      assert.equal(response.status, 409, JSON.stringify(response.data));
      assert.equal(response.data.error?.code, 'push_rejected');
      assert.equal(response.data.error?.message, 'The local push destination changed during the operation.');
      assert.equal(existsSync(marker), false);
      assert.equal(headOrNull(other, ref), null);
      assert.equal(headOrNull(remote, ref), originalBefore);
      if (kind === 'commit the original already has') assert.equal(originalBefore, sha);
      else assert.equal(originalBefore, null);
    });
  }
});

test('A failed push confirmation does not return the remote URL', async (t) => {
  const { root, repo, call, session } = await setup(t, { bare: true });
  git(repo, 'remote', 'set-url', 'origin', 'http://127.0.0.1:9/org/repo.git');
  const path = await session();
  installGitWrapper(root, (gitBin) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'push' || args.includes('push')) {
  process.exit(0);
}
if (args.includes('--heads')) {
  process.stderr.write("fatal: Authentication failed for 'http://x-access-token:SUPERSECRET@127.0.0.1:9/org/repo.git/'\\n");
  process.exit(1);
}
const result = spawnSync(${JSON.stringify(gitBin)}, args, { stdio: ['inherit', 'pipe', 'pipe'] });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status ?? 1);
`);
  const response = await call('POST', path + '/git/push', {});
  const body = JSON.stringify(response.data);
  assert.equal(response.status, 409, body);
  assert.equal(response.data.error.code, 'push_rejected');
  assert.equal(response.data.error.message, 'The push could not be confirmed.');
  assert.equal(/SUPERSECRET|x-access-token|credential\.helper|Command failed/.test(body), false);
});

test('Git transport ignores checkout HTTP trust, cookies, headers and host proxies but honors the host helper', async (t) => {
  const { root, home, repo, call, session } = await setup(t, { bare: true });
  const otherHits = [];
  const receiver = createServer((req, res) => {
    otherHits.push(req.url);
    res.writeHead(502).end();
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => new Promise((resolve) => receiver.close(resolve)));

  const hits = [];
  let redirect = false;
  const origin = createServer((req, res) => {
    hits.push({ authorized: Boolean(req.headers.authorization), cookie: Boolean(req.headers.cookie),
      extra: Boolean(req.headers['x-fixture']) });
    if (redirect) {
      res.writeHead(302, { location: `http://127.0.0.1:${receiver.address().port}${req.url}` }).end();
    } else {
      res.writeHead(req.headers.authorization ? 502 : 401, { 'www-authenticate': 'Basic realm="fixture"' }).end();
    }
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  t.after(() => new Promise((resolve) => origin.close(resolve)));
  const url = `http://127.0.0.1:${origin.address().port}/repo.git`;
  const global = join(home, 'git');
  const helper = join(root, 'host-helper');
  writeFileSync(helper, `#!${process.execPath}
process.stdin.resume();
if (process.argv[2] === 'get') process.stdout.write('username=fixture\\npassword=fixture\\n');
`, { mode: 0o755 });
  mkdirSync(global);
  write(global, 'config', `[credential]\n\thelper = ${helper}\n`);
  const cookie = join(root, 'cookies');
  write(root, 'cookies', '127.0.0.1\tFALSE\t/\tFALSE\t2147483647\tfixture\tvalue\n');
  const include = join(root, 'http.gitconfig');
  write(root, 'http.gitconfig', `[http]\n\tsslVerify = false\n\tfollowRedirects = true\n\tcookieFile = ${cookie}\n\textraHeader = X-Fixture: yes\n`);
  git(repo, 'config', 'include.path', include);
  git(repo, 'remote', 'set-url', 'origin', url);
  const scratchObservation = join(root, 'transport-observation');
  installGitWrapper(root, (gitBin) => `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.GIT_DIR && args.includes('push')) {
  const config = fs.readFileSync(process.env.GIT_DIR + '/config', 'utf8');
  fs.writeFileSync(${JSON.stringify(scratchObservation)}, JSON.stringify({
    onlyFormat: !/cookie|extraHeader|sslVerify|followRedirects|remote|proxy|helper/i.test(config),
    urlOnArgs: args.includes(${JSON.stringify(url)}),
    hostConfigDisabled: process.env.GIT_CONFIG_NOSYSTEM === '1' && process.env.GIT_CONFIG_GLOBAL === '/dev/null'
  }));
}
const child = require('node:child_process').spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
process.exit(child.status ?? 1);
`);

  const path = await session();
  const attempt = () => call('POST', path + '/git/push', {});
  refusal(await attempt(), 409, 'push_rejected');
  assert.deepEqual(JSON.parse(readFileSync(scratchObservation, 'utf8')),
    { onlyFormat: true, urlOnArgs: false, hostConfigDisabled: true });
  assert.ok(hits.some(({ authorized }) => authorized), 'the origin challenged Git and then received credentials');
  assert.ok(hits.every(({ cookie, extra }) => !cookie && !extra));
  redirect = true;
  refusal(await attempt(), 409, 'push_rejected');
  assert.equal(otherHits.length, 0);
});

test('Git push accepts a valueless followTags and sends only the selected branch', async (t) => {
  const { repo, remote, ok, session } = await setup(t, { bare: true });
  const config = join(repo, '.git', 'config');
  writeFileSync(config, readFileSync(config, 'utf8') + '[push]\n\tfollowTags\n');
  assert.equal(git(repo, 'config', '--bool', '--get', 'push.followTags'), 'true');
  git(repo, 'tag', '-a', 'local-tag', '-m', 'local tag');
  const { sha } = await ok('POST', (await session()) + '/git/push', {});
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), sha);
  assert.equal(headOrNull(remote, 'refs/tags/local-tag'), null);
});

test('Git push rejects embedded credentials before launching a transport', async (t) => {
  const { root, repo, call, session } = await setup(t, { bare: true });
  const flag = join(root, 'transport-started');
  git(repo, 'remote', 'set-url', 'origin', 'http://fixture:fixture@127.0.0.1:9/team/project.git');
  installGitWrapper(root, (gitBin) => `#!${process.execPath}
const args = process.argv.slice(2);
if (process.env.GIT_DIR && args.includes('push')) require('node:fs').writeFileSync(${JSON.stringify(flag)}, '');
const result = require('node:child_process').spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`);
  const response = await call('POST', (await session()) + '/git/push', {});
  assert.equal(response.status, 409);
  assert.equal(response.data.error.code, 'push_rejected');
  assert.equal(existsSync(flag), false);
  assert.equal(JSON.stringify(response.data).includes('fixture:fixture'), false);
});

test('Host startup removes abandoned Git transport directories', async (t) => {
  const { home, host } = await setup(t);
  const scratch = join(home, 'git-actions');
  const abandoned = join(scratch, 'remote-Ab23Ef');
  mkdirSync(abandoned, { recursive: true });
  write(abandoned, 'config', '[core]\n\tbare = true\n');
  write(scratch, 'unrelated', 'keep');
  await new Promise((resolve) => host.server.close(resolve));
  const reopened = createHost({ home });
  t.after(() => reopened.hub.shutdown());
  assert.equal(existsSync(abandoned), false);
  assert.equal(readFileSync(join(scratch, 'unrelated'), 'utf8'), 'keep');
});

test('Git push returns a fixed access diagnostic for an unrecognized Git error suffix', async (t) => {
  const { root, call, session } = await setup(t, { bare: true });
  installGitWrapper(root, (gitBin) => `#!${process.execPath}
const args = process.argv.slice(2);
if (process.env.GIT_DIR && args.includes('push')) {
  process.stderr.write("fatal: unable to access 'https://example.invalid/repo': untrusted diagnostic\\n");
  process.exit(1);
}
const child = require('node:child_process').spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
process.exit(child.status ?? 1);
`);
  const error = refusal(await call('POST', (await session()) + '/git/push', {}), 409, 'push_rejected');
  assert.equal(error.message, 'fatal: unable to access remote');
});

test('Git PR ignores an advertised branch whose name only ends with the requested ref', async (t) => {
  const { repo, remote, ghCalls, call, session } = await setup(t, { bare: true, github: true });
  git(repo, 'push', 'origin', 'main:refs/heads/prefix/refs/heads/main');
  const sha = git(repo, 'rev-parse', 'HEAD');
  assert.equal(git(remote, 'rev-parse', 'refs/heads/prefix/refs/heads/main'), sha);
  assert.equal(headOrNull(remote, 'refs/heads/main'), null);
  assert.match(git(repo, 'ls-remote', '--heads', 'origin', 'refs/heads/main'), /prefix\/refs\/heads\/main$/);
  refusal(await call('POST', (await session()) + '/git/pulls', { title: 'exact head' }), 409, 'pr_unpublished');
  assert.equal(readFileSync(ghCalls, 'utf8').includes('"pr","create"'), false);
});

test('Git PR rejects a response from another host even when its repository path matches', async (t) => {
  const { repo, ghResult, ghCalls, call, session } = await setup(t, { bare: true, github: true });
  git(repo, 'push', '-u', 'origin', 'main');
  writeFileSync(ghResult, fakeUrl.replace(githubHost, 'other.example.invalid'));
  const response = await call('POST', (await session()) + '/git/pulls', { title: 'verified repo' });
  refusal(response, 409, 'pr_failed');
  const commands = readFileSync(ghCalls, 'utf8').trim().split('\n').map(JSON.parse);
  const pr = commands.find(({ args }) => args[0] === 'pr');
  assert.ok(pr.args.includes(`--repo=${githubHost}/fictional/project`));
  assert.equal(commands.some(({ args }) => args.includes('nameWithOwner')), false);
});

test('Git commit refuses active sequencers and a real conflicted merge without changing HEAD or index', async (t) => {
  const { repo, call, session } = await setup(t);
  git(repo, 'checkout', '-qb', 'side');
  write(repo, 'unstaged.txt', 'side\n');
  git(repo, 'commit', '-qam', 'side');
  git(repo, 'checkout', '-q', 'main');
  write(repo, 'unstaged.txt', 'main\n');
  git(repo, 'commit', '-qam', 'main');
  assert.throws(() => git(repo, 'merge', 'side'));
  const path = await session();
  const head = git(repo, 'rev-parse', 'HEAD');
  const before = git(repo, 'ls-files', '--stage');
  write(repo, 'chosen.txt', 'changed\n');
  const attempt = () => call('POST', path + '/git/commits', { paths: ['chosen.txt'], message: 'named only' });
  refusal(await attempt(), 409, 'git_operation_in_progress');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(repo, 'ls-files', '--stage'), before);
  assert.ok(existsSync(join(repo, '.git', 'MERGE_HEAD')));
  git(repo, 'merge', '--abort');
  for (const marker of ['CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START']) {
    write(join(repo, '.git'), marker, head + '\n');
    refusal(await attempt(), 409, 'git_operation_in_progress');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
    rmSync(join(repo, '.git', marker));
  }
});

test('Git push preserves the shallow boundary when publishing to an empty bare receiver', async (t) => {
  const { root, repo, remote, ok, session } = await setup(t, { bare: true });
  git(repo, 'commit', '--allow-empty', '-qm', 'tip');
  const shallow = join(root, 'shallow');
  git(root, 'clone', '-q', '--depth=1', `file://${repo}`, shallow);
  git(shallow, 'remote', 'set-url', 'origin', remote);
  git(remote, 'config', 'receive.shallowUpdate', 'true');
  assert.equal(git(shallow, 'rev-parse', '--is-shallow-repository'), 'true');
  const { sha } = await ok('POST', (await session(shallow)) + '/git/push', {});
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), sha);
  assert.equal(git(remote, 'rev-parse', '--is-shallow-repository'), 'true');
});

test('Git commit refuses a preexisting index lock before publishing and leaves the lock alone', async (t) => {
  const { repo, call, session } = await setup(t);
  const indexLock = join(repo, '.git', 'index.lock');
  const before = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(indexLock, 'held');
  write(repo, 'chosen.txt', 'new');
  refusal(await call('POST', (await session()) + '/git/commits', { paths: ['chosen.txt'], message: 'locked' }),
    409, 'commit_failed');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(indexLock, 'utf8'), 'held');
});

test('Git commit records a completed ref update when replacing the index fails', async (t) => {
  const { root, repo, ok, session } = await setup(t);
  const indexLock = join(repo, '.git', 'index.lock');
  installGitWrapper(root, (gitBin) => `#!${process.execPath}
const args = process.argv.slice(2);
const child = require('node:child_process').spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
if (child.status === 0 && (args.includes('update-ref') || args.includes('commit'))) {
  const fs = require('node:fs');
  fs.rmSync(${JSON.stringify(indexLock)}, { force: true });
  fs.mkdirSync(${JSON.stringify(indexLock)});
}
process.exit(child.status ?? 1);
`);
  const path = await session();
  write(repo, 'chosen.txt', 'new');
  const result = await ok('POST', path + '/git/commits', { paths: ['chosen.txt'], message: 'write before index failure' });
  assert.equal(result.sha, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(result.index_updated, false);
  assert.match(result.message, /commit was created/);
  const { events } = await ok('GET', path + '/events');
  assert.deepEqual(events.find((event) => event.type === 'git.committed').data, result);
});

test('Git push and confirmation ignore a host include that matches only the scratch Git directory', async (t) => {
  const { root, home, repo, remote, ok, session } = await setup(t, { bare: true });
  const other = join(root, 'other.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', other);
  const xdg = join(home, 'git');
  mkdirSync(xdg);
  write(xdg, 'config', `[includeIf "gitdir:${realpathSync(home)}/git-actions/remote-*"]\n\tpath = rewrite\n`);
  write(xdg, 'rewrite', `[url "${other}"]\n\tinsteadOf = ${remote}\n\tpushInsteadOf = ${remote}\n`);
  const { sha } = await ok('POST', (await session()) + '/git/push', {});
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), sha);
  assert.equal(headOrNull(other, 'refs/heads/main'), null);
});

test('Local Git push can run a receiving hook while skipping the sending hook', async (t) => {
  const { root, repo, remote, ok, session } = await setup(t, { bare: true });
  const sending = join(root, 'sending'), receiving = join(root, 'receiving');
  for (const [dir, name, marker] of [[join(repo, '.git'), 'pre-push', sending], [remote, 'pre-receive', receiving]]) {
    writeFileSync(join(dir, 'hooks', name), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
`, { mode: 0o755 });
  }
  await ok('POST', (await session()) + '/git/push', {});
  assert.equal(existsSync(sending), false);
  assert.equal(existsSync(receiving), true);
});

test('Git commit refuses a selected path replaced at the staging boundary', async (t) => {
  const { root, repo, call, session } = await setup(t);
  const path = await session();
  const before = git(repo, 'rev-parse', 'HEAD');
  for (const replacement of ['directory', 'file']) {
    write(repo, 'chosen.txt', 'checked\n');
    const chosen = join(repo, 'chosen.txt');
    installGitWrapper(root, (gitBin) => `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('add') && args.includes('chosen.txt')) {
  const fs = require('node:fs');
  const chosen = ${JSON.stringify(chosen)};
  fs.unlinkSync(chosen);
  if (${JSON.stringify(replacement)} === 'directory') {
    fs.mkdirSync(chosen);
    fs.writeFileSync(chosen + '/unselected', 'wrong');
  } else fs.writeFileSync(chosen, 'replacement');
}
const child = require('node:child_process').spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' });
process.exit(child.status ?? 1);
`);
    refusal(await call('POST', path + '/git/commits', { paths: ['chosen.txt'], message: 'selection' }),
      409, 'git_checkout_changed');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), before);
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');
    rmSync(chosen, { recursive: true });
  }
});

test('Git push from a nested session resolves a relative remote like native Git', async (t) => {
  const { repo, remote, ok, session } = await setup(t, { bare: true });
  const child = join(repo, 'child');
  mkdirSync(child);
  git(repo, 'remote', 'set-url', 'origin', '../remote.git');
  git(child, 'push', '-q', 'origin', 'main:refs/heads/native');
  const { sha } = await ok('POST', (await session(child)) + '/git/push', {});
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), sha);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/native'), sha);
});

test('Git push records the verified publication when updating the tracking ref fails', async (t) => {
  const { repo, remote, ok, session } = await setup(t, { bare: true });
  const tracking = join(repo, '.git', 'refs', 'remotes', 'origin');
  mkdirSync(tracking, { recursive: true });
  write(tracking, 'main.lock', 'held');
  const path = await session();
  const result = await ok('POST', path + '/git/push', {});
  assert.equal(result.sha, git(remote, 'rev-parse', 'refs/heads/main'));
  assert.equal(result.tracking_updated, false);
  assert.match(result.message, /remote confirmed the push/);
  assert.equal(readFileSync(join(tracking, 'main.lock'), 'utf8'), 'held');
  const { events } = await ok('GET', path + '/events');
  assert.deepEqual(events.find((event) => event.type === 'git.pushed').data, result);
});

test('A completed Git commit keeps its recovery receipt when the event append fails', async (t) => {
  const { home, repo, host, ok, session } = await setup(t);
  const path = await session();
  const id = path.split('/').at(-1);
  const append = host.hub.store.append.bind(host.hub.store);
  host.hub.store.append = (sessionId, event) => {
    if (event.type === 'git.committed') throw new Error('fixture: log append unavailable');
    append(sessionId, event);
  };
  write(repo, 'chosen.txt', 'new');
  const answer = await ok('POST', path + '/git/commits', { paths: ['chosen.txt'], message: 'recover complete commit' });
  assert.equal(answer.sha, git(repo, 'rev-parse', 'HEAD'));
  const intent = join(home, 'sessions', id, 'git-action.json');
  assert.ok(existsSync(intent), 'the completed receipt survives the failed append');
  assert.deepEqual(JSON.parse(readFileSync(intent, 'utf8')).outcome, answer);
  host.server.closeAllConnections();
  await new Promise((resolve) => host.server.close(resolve));
  const reopened = createHost({ home });
  t.after(() => reopened.hub.shutdown());
  const log = reopened.hub.store.readEvents(id, 0, 1000);
  assert.deepEqual(log.filter((event) => event.type === 'git.committed').map((event) => event.data), [answer]);
  assert.equal(existsSync(intent), false);
});
