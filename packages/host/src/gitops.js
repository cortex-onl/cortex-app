// Scoped Git actions bind one checkout, suppress repository programs and keep the real index transactional.
import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { committedChanges } from './changes.js';
import { bindWorkspace, directoryIdentity, overlaps, signature, statIfPresent } from './checkpoint-workspace.js';
import { repository } from './worktrees.js';
import { ApiError } from './util.js';

const LOCAL_TIMEOUT = 15_000;
const REMOTE_TIMEOUT = 30_000;
const REVIEW_LIMIT = 100;
const MAX_BUFFER = 32 * 1024 * 1024;
const splitPaths = (text) => text.split('\0').filter(Boolean);
const gitSettings = [
  '--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.splitIndex=false', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'submodule.recurse=false',
  '-c', 'protocol.ext.allow=never',
];

function commandEnv(overrides = {}) {
  const path = (process.env.PATH || '/usr/bin:/bin').split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin';
  return {
    HOME: homedir(), PATH: path, LANG: 'C', LC_ALL: 'C',
    ...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
    GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GCM_INTERACTIVE: 'never',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', SSH_ASKPASS_REQUIRE: 'never',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_ATTR_NOSYSTEM: '1', GIT_PROXY_COMMAND: '',
    GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', ...overrides,
  };
}

function run(cwd, bin, args, timeout = LOCAL_TIMEOUT, overrides = {}, guard, children) {
  const env = commandEnv(overrides);
  const detached = process.platform !== 'win32';
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { cwd, env, timeout, detached, windowsHide: true,
      killSignal: 'SIGTERM', maxBuffer: MAX_BUFFER }, async (error, stdout, stderr) => {
      children?.delete(child);
      if (error && detached && child.pid && (error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The process group already exited. */ }
      }
      try { await guard?.(); } catch (changed) { return reject(changed); }
      if (error) reject(Object.assign(error, { stderr }));
      else resolve({ stdout, stderr });
    });
    children?.add(child);
    child.stdin.end();
  });
}

async function stopProcesses(active) {
  const children = [...active];
  for (const child of children) {
    try { process.kill(child.pid && process.platform !== 'win32' ? -child.pid : child.pid, 'SIGTERM'); } catch { /* exited */ }
  }
  await Promise.all(children.map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { process.kill(child.pid && process.platform !== 'win32' ? -child.pid : child.pid, 'SIGKILL'); } catch { /* exited */ }
    }, 500);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  })));
}

function changed() {
  return new ApiError(409, 'git_checkout_changed', 'The session checkout or its Git metadata changed during the operation.',
    'Choose the session folder again and inspect the repository before retrying.');
}

async function configState(path) {
  const link = await statIfPresent(path);
  if (!link) return null;
  if (!link.isSymbolicLink()) return signature(link);
  let target = null;
  try { target = await stat(path, { bigint: true }); } catch { target = null; }
  return `${signature(link)}>${target ? signature(target) : 'missing'}`;
}

function originFile(root, raw) {
  return isAbsolute(raw) ? raw : resolve(root, raw);
}

async function originPaths(cwd, repo, children) {
  let output;
  try {
    output = (await run(cwd, 'git', [...gitSettings, 'config', '--show-origin', '--includes', '-z', '--list'],
      LOCAL_TIMEOUT, { GIT_ALLOW_PROTOCOL: '' }, undefined, children)).stdout;
  } catch (error) {
    if (error.code === 1) return [];
    throw error;
  }
  const paths = [];
  for (const [index, part] of output.split('\0').entries()) {
    if (index % 2) continue;
    if (!part.startsWith('file:')) continue;
    const raw = part.slice('file:'.length);
    if (!raw || raw.includes('\0')) throw changed();
    const path = originFile(repo.repo, raw);
    if (!paths.includes(path)) paths.push(path);
  }
  return paths;
}

function suppressedConfigKey(key) {
  const name = key.toLowerCase();
  if (name === 'core.worktree' || name === 'core.bare' || name === 'extensions.worktreeconfig' || name === 'core.gitproxy' || name === 'core.sshcommand') return true;
  if (/^remote\..+\.(receivepack|uploadpack)$/.test(name)) return true;
  if (name === 'credential.helper' || /^credential\..+\.helper$/.test(name)) return true;
  if (name === 'include.path' || /^includeif\..+\.path$/.test(name)) return true;
  if (name === 'http.proxy' || /^http\..+\.proxy$/.test(name)) return true;
  if (name === 'http.extraheader' || /^http\..+\.extraheader$/.test(name)) return true;
  return /^url\..+\.(?:pushinsteadof|insteadof)$/.test(name);
}

async function localEntries(ctx) {
  let output;
  try { output = await git(ctx, ['config', '--local', '--includes', '-z', '--list']); }
  catch (error) {
    if (error.code === 1) return [];
    throw error;
  }
  const entries = [];
  for (const part of output.split('\0')) {
    if (!part) continue;
    const split = part.indexOf('\n');
    if (split <= 0) throw changed();
    const key = part.slice(0, split);
    if (key.startsWith('-') || /[\s=]/.test(key)) throw changed();
    entries.push({ key, value: part.slice(split + 1) });
  }
  return entries;
}

async function writeSanitizedConfig(ctx, file) {
  for (const { key, value } of await localEntries(ctx)) {
    if (suppressedConfigKey(key)) continue;
    await git(ctx, ['config', '--file', file, '--add', '--', key, value]);
  }
}

// Remote Git reads this directory instead of the checkout config, so a repository include,
// URL rewrite, HTTP proxy, extra header, credential helper, or gitProxy cannot redirect the push.
async function isolateRemoteGit(ctx, home, ref, sha) {
  const scratchRoot = join(home, 'git-actions');
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(scratchRoot, 'remote-'));
  try {
    await chmod(dir, 0o700);
    const objects = join(dir, 'objects');
    const info = join(objects, 'info');
    await mkdir(info, { recursive: true, mode: 0o700 });
    await chmod(objects, 0o700);
    await chmod(info, 0o700);
    const source = await realpath(join(ctx.common, 'objects'));
    if (source.includes('\n')) throw changed();
    await writeFile(join(info, 'alternates'), source + '\n', { mode: 0o600 });
    await writeFile(join(dir, 'HEAD'), `ref: ${ref || 'refs/heads/main'}\n`, { mode: 0o600 });
    if (ref && sha) {
      const refFile = join(dir, ref);
      await mkdir(dirname(refFile), { recursive: true, mode: 0o700 });
      await writeFile(refFile, sha + '\n', { mode: 0o600 });
    }
    const config = join(dir, 'config');
    await writeFile(config, '', { mode: 0o600 });
    await writeSanitizedConfig(ctx, config);
    await git(ctx, ['config', '--file', config, 'core.bare', 'true']);
    await chmod(config, 0o600);
    return dir;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function bindCheckout(session, children) {
  try {
    if (bindWorkspace(session) !== session.checkpoint_workspace) throw new Error('workspace identity');
    const repo = await repository(session.cwd);
    if (!repo?.working) throw new Error('not a worktree');
    const index = resolve(session.cwd, (await run(session.cwd, 'git',
      [...gitSettings, 'rev-parse', '--path-format=absolute', '--git-path', 'index'],
      LOCAL_TIMEOUT, { GIT_ALLOW_PROTOCOL: '' }, undefined, children)).stdout.trim());
    const configPaths = [
      join(repo.common, 'config'), join(repo.sourceAdmin, 'config.worktree'),
      join(homedir(), '.gitconfig'),
      join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'config'),
    ];
    for (const path of await originPaths(session.cwd, repo, children)) {
      if (!configPaths.includes(path)) configPaths.push(path);
    }
    const configStates = await Promise.all(configPaths.map((path) => configState(path)));
    return {
      session, cwd: session.cwd, ...repo, index,
      workspaceId: session.checkpoint_workspace, indexParentId: directoryIdentity(dirname(index)),
      lock: `${repo.commonId}:${repo.sourceAdminId}`, configPaths, configStates, children,
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(409, 'git_unavailable', 'The session folder is not an accessible Git checkout.',
      'Choose a session in a Git checkout.');
  }
}

async function guardCheckout(ctx) {
  try {
    if (bindWorkspace(ctx.session) !== ctx.workspaceId ||
        directoryIdentity(ctx.repo) !== ctx.repoId ||
        directoryIdentity(ctx.common) !== ctx.commonId ||
        directoryIdentity(ctx.sourceAdmin) !== ctx.sourceAdminId ||
        directoryIdentity(dirname(ctx.index)) !== ctx.indexParentId) throw new Error('identity');
    for (const [index, path] of ctx.configPaths.entries()) {
      if (await configState(path) !== ctx.configStates[index]) throw new Error('config');
    }
  } catch { throw changed(); }
}

async function git(ctx, args, { literal = true, timeout = LOCAL_TIMEOUT, env = {}, config = [] } = {}) {
  await guardCheckout(ctx);
  const literalArgs = literal ? ['--literal-pathspecs'] : [];
  return (await run(ctx.cwd, 'git', [...literalArgs, ...gitSettings, ...config, ...args],
    timeout, { GIT_ALLOW_PROTOCOL: '', ...env }, () => guardCheckout(ctx), ctx.children)).stdout;
}

async function optionalGit(ctx, args, options) {
  try { return (await git(ctx, args, options)).trim(); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    return '';
  }
}

async function filterConfig(ctx) {
  let output;
  try {
    output = await git(ctx, ['config', '--includes', '-z', '--name-only', '--get-regexp',
      '^(filter\\..*\\.(clean|smudge|process|required)|credential\\.helper)$']);
  } catch (error) {
    if (error.code === 1) return [];
    throw error;
  }
  const config = [];
  for (const key of new Set(splitPaths(output))) {
    if (key.includes('=')) throw changed();
    config.push('-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`);
  }
  return config;
}

async function checkout(ctx) {
  const ref = await optionalGit(ctx, ['symbolic-ref', '--quiet', 'HEAD']);
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
  const head = await optionalGit(ctx, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const upstream = branch && head && await optionalGit(ctx, ['for-each-ref', '--format=%(upstream:short)%00%(upstream:remotename)', ref]);
  const [tracking, remote] = (upstream || '').split('\0');
  return { branch, head: head || null, upstream: tracking || null, remote: remote || null };
}

async function ghAuth(ctx) {
  try { await run(ctx.cwd, 'gh', ['--version'], LOCAL_TIMEOUT, {}, () => guardCheckout(ctx), ctx.children); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'EACCES') return { installed: false, signed_in: false }; }
  try {
    await run(ctx.cwd, 'gh', ['auth', 'status'], LOCAL_TIMEOUT, {}, () => guardCheckout(ctx), ctx.children);
    return { installed: true, signed_in: true };
  } catch { return { installed: true, signed_in: false }; }
}

function parseCommits(output) {
  const cells = output.split('\0');
  const commits = [];
  for (let i = 0; i + 1 < cells.length; i += 2) commits.push({ sha: cells[i], subject: cells[i + 1] });
  return commits;
}

async function status(ctx) {
  const [repo, gh] = await Promise.all([checkout(ctx), ghAuth(ctx)]);
  const answer = { git: true, branch: repo.branch, upstream: repo.upstream,
    ahead: null, behind: null, staged: [], unstaged: [], commits: [], gh };
  try {
    const [prefixLine, files, log, counts] = await Promise.all([
      git(ctx, ['rev-parse', '--show-prefix']),
      git(ctx, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', '.']),
      repo.head ? git(ctx, ['log', '-5', '-z', '--format=%H%x00%s', repo.head, '--']) : '',
      repo.upstream && repo.head ? optionalGit(ctx, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}', '--']) : '',
    ]);
    const prefix = prefixLine.replace(/\n$/, '');
    for (const record of splitPaths(files)) {
      const path = record.slice(3);
      if (!path.startsWith(prefix)) continue;
      const file = path.slice(prefix.length);
      if (record[0] !== ' ' && record[0] !== '?') answer.staged.push(file);
      if (record[1] !== ' ') answer.unstaged.push(file);
    }
    answer.commits = parseCommits(log);
    if (counts) [answer.ahead, answer.behind] = counts.split(/\s+/).map(Number);
    return answer;
  } catch {
    throw new ApiError(409, 'git_status_failed', 'Git could not read the session status.', 'Check the checkout with git status on the host.');
  }
}

function outside() {
  return new ApiError(422, 'path_outside_session', 'A path resolves outside the session folder.', 'Choose a file inside the session folder.', 'paths');
}

function badPath() {
  return new ApiError(400, 'bad_field', 'Commit paths must name individual files in the session folder.',
    'Send a nonempty list of file paths from the changes view.', 'paths');
}

async function namedFile(cwd, input) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw badPath();
  if (isAbsolute(input) && !input.startsWith(cwd === sep ? sep : cwd + sep)) throw outside();
  const parts = (isAbsolute(input) ? input.slice(cwd === sep ? 1 : cwd.length + 1) : input).split(sep)
    .filter((part) => part && part !== '.');
  let file = cwd;
  let info;
  for (const [index, part] of parts.entries()) {
    if (part.toLowerCase() === '.git') throw badPath();
    file = part === '..' ? dirname(file) : join(file, part);
    if (!within(cwd, file) || (part === '..' && index === 0)) throw outside();
    info = await lstat(file).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw badPath();
    });
    if (info?.isSymbolicLink()) {
      const target = await realpath(file).catch(() => null);
      if (!target || !within(cwd, target)) throw outside();
    }
    if (info && !info.isDirectory() && index !== parts.length - 1) throw badPath();
  }
  if (file === cwd || info?.isDirectory()) throw badPath();
  return { path: relative(cwd, file), exists: Boolean(info) };
}

function within(root, path) {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

async function commit(ctx, { message, paths }, home) {
  const repo = await checkout(ctx);
  const { cwd } = ctx;
  if (!message.trim() || message.includes('\0') || [...message].length > 5000) {
    throw new ApiError(400, 'bad_field', 'The commit message must have 1 to 5000 characters.', 'Send a nonblank commit message.', 'message');
  }
  if (!paths.length) throw badPath();
  const files = new Map();
  for (const input of paths) {
    const file = await namedFile(cwd, input);
    files.set(file.path, file);
  }
  const selected = [...files.keys()];
  const scratchRoot = join(home, 'git-actions');
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(scratchRoot, 'commit-'));
  const index = join(scratch, 'index');
  const indexEnv = { GIT_INDEX_FILE: index };
  try {
    const missing = [...files.values()].filter((file) => !file.exists).map((file) => file.path);
    const [tracked, deleted] = missing.length ? await Promise.all([
      git(ctx, ['ls-files', '-z', '--', ...missing]),
      git(ctx, ['diff', '--cached', '--name-only', '--diff-filter=D', '--no-renames', '--relative', '-z', '--', ...missing]),
    ]).then((results) => results.map((result) => new Set(splitPaths(result)))) : [new Set(), new Set()];
    const toAdd = [];
    for (const { path, exists } of files.values()) {
      if (exists || tracked.has(path)) toAdd.push(path);
      else if (!deleted.has(path)) throw badPath();
    }
    if (repo.head) await git(ctx, ['read-tree', repo.head], { env: indexEnv });
    else await git(ctx, ['read-tree', '--empty'], { env: indexEnv });
    const staged = new Set(splitPaths(await git(ctx,
      ['diff', '--cached', '--name-only', '--no-renames', '--relative', '-z', '--', ...selected])));
    const config = await filterConfig(ctx);
    for (const path of selected) {
      if (!staged.has(path)) {
        await git(ctx, ['add', '--', path], { env: indexEnv, config });
        continue;
      }
      const entry = await git(ctx, ['ls-files', '--stage', '-z', '--', path]);
      if (entry) {
        const [mode, sha] = entry.slice(0, entry.indexOf('\t')).split(' ');
        await git(ctx, ['update-index', '--add', '--cacheinfo', mode, sha, path], { env: indexEnv });
      } else {
        await git(ctx, ['update-index', '--force-remove', '--', path], { env: indexEnv });
      }
    }
    const changedPaths = await git(ctx, ['diff', '--cached', '--name-only', '--no-renames', '--relative', '-z'],
      { env: indexEnv });
    if (!changedPaths) throw new ApiError(409, 'nothing_to_commit', 'The selected files have no changes to commit.', 'Select changed files and try again.');
    await git(ctx, ['commit', '-m', message], { env: indexEnv, config });
    const sha = (await git(ctx, ['rev-parse', 'HEAD'])).trim();
    await git(ctx, ['reset', '-q', sha, '--', ...selected], { config });
    return { sha, branch: repo.branch };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(409, 'commit_failed', 'Git could not commit the selected files.', 'Check git status and Git commit configuration on the host.');
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function branchRef(ctx, branch, field = 'branch') {
  const ref = `refs/heads/${branch}`;
  if (!branch || /^[+-]/.test(branch) || branch.includes('\0') ||
      await optionalGit(ctx, ['check-ref-format', '--normalize', ref]) !== ref) {
    throw new ApiError(400, 'bad_field', `"${field}" must be a branch name.`, 'Send a plain Git branch name.', field);
  }
  return ref;
}

async function remoteName(ctx, repo, given) {
  const remote = given ?? (repo.remote === '.' ? 'origin' : repo.remote || 'origin');
  const remotes = (await optionalGit(ctx, ['remote'])).split('\n');
  const ref = `refs/remotes/${remote}/HEAD`;
  if (remote.includes('=') || !remotes.includes(remote) || await optionalGit(ctx, ['check-ref-format', '--normalize', ref]) !== ref) {
    throw new ApiError(409, 'no_remote', 'The selected Git remote is not configured.', 'Configure a remote on the host or choose a configured remote name.', 'remote');
  }
  return remote;
}

function pushError(stderr = '') {
  // Return recognized, destination-free Git diagnostics. Repository programs are disabled.
  const first = stderr.split(/\r?\n/).find((line) => /^(?:error|fatal): /.test(line));
  if (first?.startsWith('error: failed to push some refs to ')) return 'error: failed to push some refs';
  if (first?.startsWith('fatal: Authentication failed for ')) return 'fatal: Authentication failed';
  if (first?.startsWith('fatal: unable to access ')) {
    const reason = first.slice(first.lastIndexOf("': ") + 3);
    return `fatal: unable to access remote${reason && reason !== first ? `: ${reason}` : ''}`;
  }
  if (first?.startsWith('fatal: could not read Username for ')) return 'fatal: could not read credentials for remote';
  if (first?.includes('does not appear to be a git repository')) return 'fatal: remote is not a Git repository';
  if (first?.startsWith('fatal: repository ')) return 'fatal: remote repository was not found';
  if (first === 'fatal: Could not read from remote repository.' || first === 'fatal: the remote end hung up unexpectedly') return first;
  return 'Git refused the push.';
}

async function destination(ctx, remote) {
  const pushUrls = splitPaths((await optionalGit(ctx, ['config', '-z', '--get-all', `remote.${remote}.pushurl`])) || '');
  if (pushUrls.length) {
    throw new ApiError(409, 'push_rejected', 'The remote has a separate pushurl destination.',
      'Remove pushurl entries and use one remote URL for fetch and push.');
  }
  const urls = splitPaths((await optionalGit(ctx, ['config', '-z', '--get-all', `remote.${remote}.url`])) || '');
  const effective = (await optionalGit(ctx, ['remote', 'get-url', '--push', '--all', remote])).split('\n').filter(Boolean);
  if (urls.length !== 1 || effective.length !== 1) {
    throw new ApiError(409, 'push_rejected', 'The remote does not have one fixed push destination.',
      'Configure exactly one remote URL and remove pushurl entries before pushing.');
  }
  const rewritten = await optionalGit(ctx, ['ls-remote', '--get-url', urls[0]]);
  if (!rewritten || rewritten !== urls[0] || effective[0] !== urls[0]) {
    throw new ApiError(409, 'push_rejected', 'Git configuration rewrites the remote destination.',
      'Remove pushurl and insteadOf rewrites, then retry with one explicit remote URL.');
  }
  return urls[0];
}

async function remoteConfig(ctx, remote) {
  let helpers = '';
  try { helpers = await git(ctx, ['config', '--global', '-z', '--get-all', 'credential.helper']); }
  catch (error) { if (error.code !== 1) throw error; }
  return [
    '-c', 'core.sshCommand=ssh', '-c', 'credential.helper=',
    ...splitPaths(helpers).flatMap((helper) => ['-c', `credential.helper=${helper}`]),
    '-c', `remote.${remote}.receivepack=git-receive-pack`,
    '-c', `remote.${remote}.uploadpack=git-upload-pack`,
  ];
}

const remoteEnv = (gitDir) => ({
  GIT_ALLOW_PROTOCOL: 'file:https:http:ssh:git', GIT_PROXY_COMMAND: '', GIT_DIR: gitDir,
});

async function publishedHead(ctx, destinationUrl, ref, remote, home, gitDir) {
  const query = async (dir) => {
    const config = await remoteConfig(ctx, remote);
    const output = await git(ctx, ['ls-remote', '--heads', '--', destinationUrl, ref],
      { timeout: REMOTE_TIMEOUT, config, env: remoteEnv(dir) });
    return output.trim().split(/\s+/)[0] || null;
  };
  if (gitDir) return query(gitDir);
  const dir = await isolateRemoteGit(ctx, home, ref);
  try { return await query(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

async function push(ctx, input, home) {
  const repo = await checkout(ctx);
  const branch = input.branch ?? repo.branch;
  const ref = await branchRef(ctx, branch);
  const remote = await remoteName(ctx, repo, input.remote);
  const sha = await optionalGit(ctx, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (!sha) throw new ApiError(400, 'bad_field', 'The branch has no local commit to push.', 'Choose an existing local branch with a commit.', 'branch');
  const rejected = (message, fix) => new ApiError(409, 'push_rejected', message, fix);
  // With a source-only ref, Git can use a configured push mapping as the destination.
  try {
    await git(ctx, ['config', '--get-all', `remote.${remote}.push`]);
    throw rejected('The remote has a configured push refspec.', 'Choose a remote without a push refspec.');
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error.code !== 1) throw rejected('Git could not read the remote configuration.', 'Check the remote configuration on the host.');
  }
  const url = await destination(ctx, remote);
  let isolated;
  try {
    try { isolated = await isolateRemoteGit(ctx, home, ref, sha); }
    catch (error) {
      if (error instanceof ApiError) throw error;
      throw rejected('Git could not prepare the push.', 'Check the repository configuration on the host.');
    }
    try {
      const config = await remoteConfig(ctx, remote);
      await git(ctx, ['push', '--no-verify', '--no-force', '--no-follow-tags', '--recurse-submodules=no',
        '--receive-pack=git-receive-pack', '--', url, `${ref}:${ref}`],
      { timeout: REMOTE_TIMEOUT, config: ['-c', `remote.${remote}.mirror=false`, ...config],
        env: remoteEnv(isolated) });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw rejected(pushError(error.stderr), 'Check the remote and reconcile any divergent commits before pushing again.');
    }
    try {
      if (await publishedHead(ctx, url, ref, remote, home, isolated) !== sha) {
        throw rejected('The remote did not confirm the pushed commit.', 'Inspect the remote branch before retrying.');
      }
      const tracking = `refs/remotes/${remote}/${branch}`;
      const previous = await optionalGit(ctx, ['rev-parse', '--verify', tracking]);
      await git(ctx, ['update-ref', tracking, sha, previous]);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw rejected('The push could not be confirmed.', 'Inspect the remote branch before retrying.');
    }
    return { sha, remote, branch };
  } finally {
    if (isolated) await rm(isolated, { recursive: true, force: true });
  }
}

async function pull(ctx, { title, body, base, draft }, home) {
  const repo = await checkout(ctx);
  const { branch, head: sha } = repo;
  const gh = await ghAuth(ctx);
  if (!gh.installed || !gh.signed_in) {
    throw new ApiError(409, gh.installed ? 'gh_signed_out' : 'gh_missing',
      gh.installed ? 'GitHub CLI is not signed in.' : 'GitHub CLI is not installed.',
      'Install GitHub CLI if needed, then run gh auth login on the host.');
  }
  if (!branch || !sha) throw new ApiError(409, 'pr_needs_branch', 'A pull request needs a checked-out branch with a commit.', 'Check out the branch to publish and push it first.');
  if (!title.trim() || title.includes('\0') || body.includes('\0')) {
    throw new ApiError(400, 'bad_field', 'A pull request needs a nonblank title and text without NUL characters.', 'Check the pull request title and body.');
  }
  if (base) await branchRef(ctx, base, 'base');
  try {
    const remote = await remoteName(ctx, repo);
    const url = await destination(ctx, remote);
    const ref = await branchRef(ctx, branch);
    if (await publishedHead(ctx, url, ref, remote, home) !== sha) {
      throw new ApiError(409, 'pr_unpublished', 'The current commit is not the published branch head.',
        'Push this branch, confirm the remote head, then open the pull request.');
    }
    const repository = (await run(ctx.cwd, 'gh',
      ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
      REMOTE_TIMEOUT, {}, () => guardCheckout(ctx), ctx.children)).stdout.trim();
    if (!/^[\w-]+\/[\w.-]+$/.test(repository)) throw new Error('invalid repository');
    if (!base) {
      const { stdout } = await run(ctx.cwd, 'gh',
        ['repo', 'view', `--repo=${repository}`, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'],
        REMOTE_TIMEOUT, {}, () => guardCheckout(ctx), ctx.children);
      base = stdout.trim();
      await branchRef(ctx, base, 'base');
    }
    // An explicit head makes gh use the published branch without an implicit push or fork.
    const args = ['pr', 'create', `--repo=${repository}`, `--head=${branch}`, `--title=${title}`, `--body=${body}`, `--base=${base}`];
    if (draft) args.push('--draft');
    const { stdout } = await run(ctx.cwd, 'gh', args, REMOTE_TIMEOUT, {}, () => guardCheckout(ctx), ctx.children);
    const answerUrl = new URL(stdout.trim());
    if (!['https:', 'http:'].includes(answerUrl.protocol) || answerUrl.username || answerUrl.password || answerUrl.search || answerUrl.hash ||
        answerUrl.pathname !== `/${repository}/pull/${answerUrl.pathname.split('/').at(-1)}` ||
        !/^\d+$/.test(answerUrl.pathname.split('/').at(-1))) throw new Error('invalid pull request URL');
    return { sha, branch, remote, url: answerUrl.href };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(409, 'pr_failed', 'GitHub CLI did not return a pull request URL.', 'Check the repository and base in GitHub CLI and make sure the current branch is pushed.');
  }
}

async function review(ctx, { base, max_bytes: maxBytes }) {
  const repo = await checkout(ctx);
  const remote = repo.remote && repo.remote !== '.' ? repo.remote : 'origin';
  const tracking = `refs/remotes/${remote}/`;
  if (!base) {
    const remoteHead = await optionalGit(ctx, ['symbolic-ref', '--quiet', `${tracking}HEAD`]);
    if (remoteHead.startsWith(tracking)) base = remoteHead.slice(tracking.length);
  }
  const unavailable = () => new ApiError(409, 'review_base_unavailable', 'Git could not compare this branch with the base.',
    'Name a base branch available in the local checkout or update the remote-tracking branches on the host.', 'base');
  if (!base) throw unavailable();
  const local = await branchRef(ctx, base, 'base');
  const ref = await optionalGit(ctx, ['rev-parse', '--verify', `${tracking}${base}^{commit}`]) ||
    await optionalGit(ctx, ['rev-parse', '--verify', `${local}^{commit}`]);
  const start = repo.head && ref && await optionalGit(ctx, ['merge-base', ref, repo.head]);
  if (!start) throw unavailable();
  try {
    const [log, diff] = await Promise.all([
      git(ctx, ['log', `-${REVIEW_LIMIT + 1}`, '-z', '--format=%H%x00%s', `${ref}..${repo.head}`, '--']),
      committedChanges((args) => git(ctx, args, { literal: false }), start, repo.head, maxBytes,
        repo.branch, 'against the base', false, 'The review covers the whole repository branch, including files outside the session folder.'),
    ]);
    const commits = parseCommits(log);
    return { ...diff, base, commits: commits.slice(0, REVIEW_LIMIT), commits_truncated: commits.length > REVIEW_LIMIT };
  } catch { throw unavailable(); }
}

function busy() {
  return new ApiError(409, 'session_busy', 'A turn, approval or folder update is in progress.',
    'Wait for the work to finish or resolve the pending approval, then try again.');
}

export class GitOps {
  #hub;
  #writing = new Set();
  #children = new Set();

  constructor(hub) { this.#hub = hub; }

  isWriting(session) { return [...this.#writing].some((entry) => overlaps(session, entry.session)); }

  async #write(session, action, event, input) {
    const checkpoints = this.#hub.checkpoints;
    if ([...checkpoints.active.keys()].some((other) => overlaps(session, other)) ||
        this.#hub.pending(session.id).length || session.state === 'running' || session.state === 'waiting') throw busy();
    const ctx = await bindCheckout(session, this.#children);
    if ([...this.#writing].some((entry) => entry.lock === ctx.lock || overlaps(session, entry.session))) throw busy();
    let release;
    try { release = checkpoints.reserveWorkspace(session); }
    catch (error) {
      if (error instanceof ApiError) throw busy();
      throw error;
    }
    const entry = { session, lock: ctx.lock };
    this.#writing.add(entry);
    const intent = { operation: event, started_at: new Date().toISOString() };
    try {
      this.#hub.store.writeJson(session.id, 'git-action.json', intent, { atomic: true });
      const answer = await action(ctx, input, this.#hub.store.dir);
      this.#hub.store.writeJson(session.id, 'git-action.json', { ...intent, outcome: answer }, { atomic: true });
      this.#hub.event(session, event, answer);
      return answer;
    } finally {
      await rm(join(this.#hub.store.sessionDir(session.id), 'git-action.json'), { force: true });
      this.#writing.delete(entry);
      release();
    }
  }

  reconcile(session) {
    const intent = this.#hub.store.readJson(session.id, 'git-action.json', null);
    if (!intent) return;
    if (intent.outcome && typeof intent.operation === 'string') this.#hub.event(session, intent.operation, intent.outcome);
    else this.#hub.event(session, 'git.outcome_unknown', {
      operation: intent.operation || 'git action',
      message: 'The host restarted before it recorded whether this Git action completed.',
      fix: 'Inspect the branch, remote and pull requests before retrying.',
    });
    rmSync(join(this.#hub.store.sessionDir(session.id), 'git-action.json'), { force: true });
  }

  async status(session) { return status(await bindCheckout(session, this.#children)); }
  async review(session, input) { return review(await bindCheckout(session, this.#children), input); }
  commit(session, input) { return this.#write(session, commit, 'git.committed', input); }
  push(session, input) { return this.#write(session, push, 'git.pushed', input); }
  pull(session, input) { return this.#write(session, pull, 'git.pr_opened', input); }
  shutdown() { return stopProcesses(this.#children); }
}
