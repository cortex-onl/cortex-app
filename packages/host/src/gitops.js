// Scoped Git actions bind one checkout, suppress repository programs and keep the real index transactional.
import { execFile } from 'node:child_process';
import { constants, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { chmod, copyFile, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { committedChanges } from './changes.js';
import { bindWorkspace, directoryIdentity, identity, overlaps, signature, statIfPresent } from './checkpoint-workspace.js';
import { DESTINATION_CHANGED } from './git-pack-guard.js';
import { repository } from './worktrees.js';
import { ApiError, newId } from './util.js';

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

async function sourceConfig(cwd, repo, children, bound = []) {
  let output;
  try {
    output = (await run(cwd, 'git', [...bound, ...gitSettings, 'config', '--show-origin', '--show-scope', '--includes', '-z', '--list'],
      LOCAL_TIMEOUT, { GIT_ALLOW_PROTOCOL: '' }, undefined, children)).stdout;
  } catch (error) {
    if (error.code === 1) return { paths: [], entries: [] };
    throw error;
  }
  const paths = new Set();
  const entries = [];
  const fields = output.split('\0');
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [scope, origin, entry] = fields.slice(i, i + 3);
    if (origin.startsWith('file:')) paths.add(originFile(repo.repo, origin.slice(5)));
    const split = entry.indexOf('\n');
    // A bare Git config key has no value separator. Git treats it as true
    // when queried as a Boolean.
    entries.push({ scope, key: split < 0 ? entry : entry.slice(0, split), value: split < 0 ? null : entry.slice(split + 1) });
  }
  return { paths, entries };
}

async function isolateRemoteGit(ctx, home, target, ref, sha) {
  const scratchRoot = join(home, 'git-actions');
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(scratchRoot, 'remote-'));
  try {
    await chmod(dir, 0o700);
    const info = join(dir, 'objects', 'info');
    await mkdir(info, { recursive: true, mode: 0o700 });
    const source = await realpath(join(ctx.common, 'objects'));
    if (source.includes('\n')) throw changed();
    await writeFile(join(info, 'alternates'), source + '\n', { mode: 0o600 });
    await writeFile(join(dir, 'HEAD'), `ref: ${ref}\n`, { mode: 0o600 });
    await mkdir(join(dir, 'refs'), { mode: 0o700 });
    if (sha) {
      const refFile = join(dir, ref);
      await mkdir(dirname(refFile), { recursive: true, mode: 0o700 });
      await writeFile(refFile, sha + '\n', { mode: 0o600 });
    }
    const format = (await git(ctx, ['rev-parse', '--show-object-format'])).trim();
    if (!['sha1', 'sha256'].includes(format)) throw changed();
    const formatVersion = ctx.configEntries.findLast(({ scope, key }) => scope === 'local' &&
      key === 'core.repositoryformatversion')?.value ?? '0';
    if (!['0', '1'].includes(formatVersion)) throw changed();
    const config = `[core]\n\tbare = true\n\trepositoryFormatVersion = ${formatVersion}\n` +
      (format === 'sha256' ? '[extensions]\n\tobjectFormat = sha256\n' : '');
    await writeFile(join(dir, 'config'), config, { mode: 0o600 });

    const shallowArgs = ['rev-parse', '--path-format=absolute', '--git-path', 'shallow'];
    const shallow = (await git(ctx, shallowArgs)).replace(/\n$/, '');
    const before = await statIfPresent(shallow);
    if (before) {
      if (!before.isFile()) throw changed();
      const file = await open(shallow, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let boundary;
      try {
        if (!sameStat(before, await file.stat({ bigint: true }))) throw changed();
        boundary = await file.readFile('utf8');
      } finally { await file.close(); }
      const width = format === 'sha256' ? 64 : 40;
      const oid = new RegExp(`^[a-f0-9]{${width}}$`);
      if (!boundary.endsWith('\n') || !boundary.slice(0, -1).split('\n').every((id) => oid.test(id)) ||
          !sameStat(before, await statIfPresent(shallow))) throw changed();
      await writeFile(join(dir, 'shallow'), boundary, { mode: 0o600 });
    }

    // Git receives the checked URL and host helpers in its environment. The
    // on-disk config contains no destination or authentication settings.
    const entries = [
      ['remote.cortex-target.url', target.url],
      ['http.followRedirects', 'false'],
      ...target.helpers.map((helper) => ['credential.helper', helper]),
    ];
    const env = {
      GIT_ALLOW_PROTOCOL: 'file:https:http:ssh:git', GIT_DIR: dir,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_COUNT: String(entries.length),
    };
    entries.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    const effective = await git(ctx, ['ls-remote', '--get-url', '--', 'cortex-target'], { env });
    const destinations = await git(ctx, ['remote', '-v'], { env });
    if (effective !== target.url + '\n' || destinations !==
        `cortex-target\t${target.url} (fetch)\ncortex-target\t${target.url} (push)\n`) throw changed();
    return { dir, env, localDestination: target.localDestination };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

function discoveryChanged() {
  return new ApiError(409, 'git_checkout_changed',
    'Git discovery did not confirm one stable top-level checkout.',
    'Choose the session folder again and inspect the repository before retrying.');
}

function markerRoot(cwd) {
  let dir;
  try { dir = realpathSync(cwd); } catch { return { kind: 'absent' }; }
  const seen = new Set();
  while (!seen.has(dir)) {
    seen.add(dir);
    try {
      lstatSync(join(dir, '.git'));
      try { return { kind: 'found', root: dir, id: directoryIdentity(dir) }; }
      catch { return { kind: 'ambiguous' }; }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return { kind: 'ambiguous' };
    }
    const parent = dirname(dir);
    if (parent === dir) return { kind: 'absent' };
    dir = parent;
  }
  return { kind: 'ambiguous' };
}

function boundGitArgs(repo) {
  return [`--git-dir=${repo.sourceAdmin}`, `--work-tree=${repo.repo}`];
}

async function bindCheckout(session, children, discovery) {
  try {
    if (bindWorkspace(session) !== session.checkpoint_workspace) throw new Error('workspace identity');
    const repo = await repository(session.cwd);
    if (discovery) {
      const markerId = discovery.kind === 'found' ? discovery.id : null;
      const gitId = repo?.working ? repo.repoId : null;
      if (discovery.kind === 'ambiguous' || markerId !== gitId) throw discoveryChanged();
    }
    if (!repo?.working) throw new Error('not a worktree');
    const bound = boundGitArgs(repo);
    const index = resolve(session.cwd, (await run(session.cwd, 'git',
      [...bound, ...gitSettings, 'rev-parse', '--path-format=absolute', '--git-path', 'index'],
      LOCAL_TIMEOUT, { GIT_ALLOW_PROTOCOL: '' }, undefined, children)).stdout.trim());
    const configPaths = [
      join(repo.common, 'config'), join(repo.sourceAdmin, 'config.worktree'),
      join(homedir(), '.gitconfig'),
      join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'config'),
    ];
    const { paths, entries } = await sourceConfig(session.cwd, repo, children, bound);
    for (const path of paths) {
      if (!configPaths.includes(path)) configPaths.push(path);
    }
    const configStates = await Promise.all(configPaths.map((path) => configState(path)));
    return {
      session, cwd: session.cwd, ...repo, index,
      workspaceId: session.checkpoint_workspace, indexParentId: directoryIdentity(dirname(index)),
      lock: `${repo.commonId}:${repo.sourceAdminId}`, configPaths, configStates, configEntries: entries, children,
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

async function git(ctx, args, { literal = true, timeout = LOCAL_TIMEOUT, env = {}, config = [], guardAfter = true, localDestination } = {}) {
  const guard = async () => {
    await guardCheckout(ctx);
    if (localDestination) await guardPushDestination(localDestination);
  };
  await guard();
  const literalArgs = literal ? ['--literal-pathspecs'] : [];
  const bound = env.GIT_DIR ? [] : [`--git-dir=${ctx.sourceAdmin}`, `--work-tree=${ctx.repo}`];
  return (await run(ctx.cwd, 'git', [...bound, ...literalArgs, ...gitSettings, ...config, ...args],
    timeout, { GIT_ALLOW_PROTOCOL: '', ...env }, guardAfter ? guard : undefined, ctx.children)).stdout;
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
  const components = new Map([[cwd, await statIfPresent(cwd)]]);
  for (const [index, part] of parts.entries()) {
    if (part.toLowerCase() === '.git') throw badPath();
    file = part === '..' ? dirname(file) : join(file, part);
    if (!within(cwd, file) || (part === '..' && index === 0)) throw outside();
    try { info = await statIfPresent(file); } catch { throw badPath(); }
    components.set(file, info);
    if (info?.isSymbolicLink()) {
      const target = await realpath(file).catch(() => null);
      if (!target || !within(cwd, target)) throw outside();
    }
    if (info && !info.isDirectory() && index !== parts.length - 1) throw badPath();
  }
  if (file === cwd || (info && !info.isFile() && !info.isSymbolicLink())) throw badPath();
  return { path: relative(cwd, file), exists: Boolean(info), input, components };
}

function within(root, path) {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

function sameStat(before, after) {
  return before && after ? signature(before) === signature(after) : before === after;
}

async function guardSelection(cwd, file) {
  try {
    const current = await namedFile(cwd, file.input);
    for (const [path, info] of file.components) {
      if (!sameStat(info, current.components.get(path))) throw changed();
    }
  } catch { throw changed(); }
}

async function checkCommitState(ctx) {
  const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD',
    'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START', 'BISECT_LOG'];
  for (const marker of markers) {
    if (await statIfPresent(join(ctx.sourceAdmin, marker))) {
      throw new ApiError(409, 'git_operation_in_progress', 'A Git operation is already in progress in this checkout.',
        'Finish or abort the merge, rebase, cherry-pick, revert or bisect on the host before committing.');
    }
  }
}

async function commit(ctx, { message, paths }, home, remember) {
  const repo = await checkout(ctx);
  const { cwd } = ctx;
  if (!message.trim() || message.includes('\0') || [...message].length > 5000) {
    throw new ApiError(400, 'bad_field', 'The commit message must have 1 to 5000 characters.', 'Send a nonblank commit message.', 'message');
  }
  if (!paths.length) throw badPath();
  await checkCommitState(ctx);
  const files = new Map();
  for (const input of paths) {
    const file = await namedFile(cwd, input);
    files.set(file.path, file);
  }
  const selected = [...files.keys()];
  const scratchRoot = join(home, 'git-actions');
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(scratchRoot, 'commit-'));
  const indexEnv = { GIT_INDEX_FILE: join(scratch, 'index') };
  const nextIndex = join(scratch, 'next-index');
  const lockPath = ctx.index + '.lock';
  let lock, lockId;
  const stillOwnLock = async () => {
    const entry = await statIfPresent(lockPath);
    return entry && identity(entry) === lockId;
  };
  try {
    await guardCheckout(ctx);
    lock = await open(lockPath, 'wx', 0o600);
    lockId = identity(await lock.stat({ bigint: true }));
    remember({ index_lock: { path: lockPath, id: lockId, parent: ctx.indexParentId } });
    const before = await statIfPresent(ctx.index);
    if (before && !before.isFile()) throw changed();
    await checkCommitState(ctx);
    const config = await filterConfig(ctx);
    if (await git(ctx, ['ls-files', '--full-name', '--unmerged', '--', ':/'], { literal: false, config })) {
      throw new Error('unmerged index');
    }
    if (repo.head) await git(ctx, ['read-tree', repo.head], { env: indexEnv, config });
    else await git(ctx, ['read-tree', '--empty'], { env: indexEnv, config });
    const staged = new Set(splitPaths(await git(ctx,
      ['diff', '--cached', '--name-only', '--no-renames', '--relative', '-z', '--', ...selected], { config })));
    for (const file of files.values()) {
      const { path, exists } = file;
      if (!staged.has(path)) {
        if (!exists && !(await git(ctx, ['ls-files', '-z', '--', path], { config }))) throw badPath();
        await guardSelection(cwd, file);
        try { await git(ctx, ['add', '--', path], { env: indexEnv, config }); }
        finally { await guardSelection(cwd, file); }
        continue;
      }
      const entries = splitPaths(await git(ctx, ['ls-files', '--full-name', '--stage', '-z', '--', path], { config }));
      if (entries.length) {
        const [metadata, indexPath] = entries[0].split(/\t(.*)/s);
        const [mode, sha, stage] = metadata.split(' ');
        if (entries.length !== 1 || stage !== '0' || indexPath !== relative(ctx.repo, join(cwd, path))) throw changed();
        await git(ctx, ['-C', ctx.repo, 'update-index', '--add', '--cacheinfo', mode, sha, indexPath], { env: indexEnv, config });
      } else {
        await git(ctx, ['update-index', '--force-remove', '--', path], { env: indexEnv, config });
      }
    }
    const delta = splitPaths(await git(ctx, ['diff', '--cached', '--name-only', '--no-renames', '-z'], { env: indexEnv, config }));
    if (!delta.length) throw new ApiError(409, 'nothing_to_commit', 'The selected files have no changes to commit.', 'Select changed files and try again.');
    const expected = new Set(selected.map((path) => relative(ctx.repo, join(cwd, path))));
    if (delta.some((path) => !expected.has(path))) throw changed();

    // Prepare both the commit and the replacement index before publishing the ref.
    // The original index stays readable and locked throughout.
    const tree = (await git(ctx, ['write-tree'], { env: indexEnv, config })).trim();
    const parents = repo.head ? ['-p', repo.head] : [];
    const sha = (await git(ctx, ['commit-tree', tree, ...parents, '-m', message], { config })).trim();
    if (before) await copyFile(ctx.index, nextIndex);
    await git(ctx, ['reset', '-q', sha, '--', ...selected], { env: { GIT_INDEX_FILE: nextIndex }, config });
    if (before) await lock.chmod(Number(before.mode & 0o777n));
    await lock.writeFile(await readFile(nextIndex));

    for (const file of files.values()) await guardSelection(cwd, file);
    await checkCommitState(ctx);
    if (!(await stillOwnLock()) || !sameStat(before, await statIfPresent(ctx.index))) throw changed();
    const currentRef = await optionalGit(ctx, ['symbolic-ref', '--quiet', 'HEAD']);
    const ref = repo.branch ? `refs/heads/${repo.branch}` : '';
    if (currentRef !== ref) throw changed();
    const answer = { sha, branch: repo.branch };
    try {
      await git(ctx, ['update-ref', '--no-deref', '-m', 'commit: ' + message.trim().split('\n')[0],
        ref || 'HEAD', sha, repo.head || '0'.repeat(sha.length)], { guardAfter: false, config });
    } catch (error) {
      // An interrupted child can report failure after Git has made the ref visible.
      if (await optionalGit(ctx, ['rev-parse', '--verify', ref || 'HEAD']) !== sha) throw error;
    }
    const incomplete = { ...answer, index_updated: false,
      message: 'The commit was created, but the index update could not be confirmed.',
      fix: 'Check git status and the index on the host before committing again.' };
    try {
      remember({ outcome: incomplete });
      await guardCheckout(ctx);
      if (!(await stillOwnLock()) || !sameStat(before, await statIfPresent(ctx.index))) throw changed();
      await lock.close();
      await rename(lockPath, ctx.index);
    } catch {
      return incomplete;
    }
    return answer;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(409, 'commit_failed', 'Git could not commit the selected files.', 'Check git status and Git commit configuration on the host.');
  } finally {
    // Cleanup must not hide a successful ref update or remove someone else's lock.
    await lock?.close().catch(() => {});
    if (lockId && await stillOwnLock().catch(() => false)) await rm(lockPath, { force: true }).catch(() => {});
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

async function branchRef(ctx, branch, field = 'branch') {
  const ref = `refs/heads/${branch}`;
  if (!branch || /^[+-]/.test(branch) || branch.includes('\0') ||
      await optionalGit(ctx, ['check-ref-format', '--normalize', ref]) !== ref) {
    throw new ApiError(400, 'bad_field', `"${field}" must be a branch name.`, 'Send a plain Git branch name.', field);
  }
  return ref;
}

// The remote Git would push the branch to: its branch.<name>.remote setting, read with or without a merge entry.
// Only a missing setting (git config exits 1) leaves the choice to origin; a setting that is empty or cannot be read
// is refused, so the push never falls back to a remote the person did not set (HARDEN-U codex r1 F4).
async function branchUpstreamRemote(ctx, branch) {
  const unusable = () => new ApiError(409, 'no_remote', `The branch.${branch}.remote setting is empty or could not be read.`,
    `Set branch.${branch}.remote to a configured remote, remove the setting, or choose a remote.`, 'remote');
  let raw;
  try { raw = await git(ctx, ['config', '--null', '--get', `branch.${branch}.remote`]); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    if (error.code === 1) return undefined;
    throw unusable();
  }
  const name = raw.replace(/\0$/, '');
  if (!name) throw unusable();
  return name;
}

async function remoteName(ctx, repo, given) {
  const remote = given ?? (repo.remote || 'origin');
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
  if (first?.startsWith('fatal: unable to access ')) return 'fatal: unable to access remote';
  if (first?.startsWith('fatal: could not read Username for ')) return 'fatal: could not read credentials for remote';
  if (first?.includes('does not appear to be a git repository')) return 'fatal: remote is not a Git repository';
  if (first?.startsWith('fatal: repository ')) return 'fatal: remote repository was not found';
  if (first === 'fatal: Could not read from remote repository.' || first === 'fatal: the remote end hung up unexpectedly') return first;
  return 'Git refused the push.';
}

async function gitfileDirectory(gitFile, configured) {
  const handle = await open(gitFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > 8192n) throw new Error('gitfile');
    const text = await handle.readFile('utf8');
    if (text.includes('\0')) throw new Error('gitfile');
    const line = text.endsWith('\n') ? text.slice(0, -1) : text;
    if (line.includes('\n') || !line.startsWith('gitdir: ')) throw new Error('gitfile');
    const spec = line.slice('gitdir: '.length).trim();
    if (!spec) throw new Error('gitfile');
    return await realpath(isAbsolute(spec) ? spec : resolve(configured, spec));
  } finally {
    await handle.close();
  }
}

// Git enters <path>/.git before <path>. Bind the directory it will enter.
async function bindLocalRepository(localPath) {
  const configured = await realpath(localPath);
  if (configured.includes('\n') || configured.includes('\0')) throw new Error('path');
  const gitPath = join(configured, '.git');
  const entry = await statIfPresent(gitPath);
  let canonical = configured;
  if (entry) {
    if (entry.isSymbolicLink() || entry.isDirectory()) canonical = await realpath(gitPath);
    else if (entry.isFile()) canonical = await gitfileDirectory(gitPath, configured);
    else throw new Error('git entry');
  }
  if (canonical.includes('\n') || canonical.includes('\0')) throw new Error('path');
  // Git also tries <dir>/..git when <dir> is not a repository, so neither entry may exist.
  if (await statIfPresent(join(canonical, '.git')) || await statIfPresent(join(canonical, '..git'))) throw new Error('nested git');
  return { path: localPath, canonical, configured, id: directoryIdentity(canonical) };
}

async function guardPushDestination({ path, canonical, configured, id }) {
  try {
    // The configured spelling must still name the checked directory. The bound
    // directory is the one Git enters, and a new .git entry would send it elsewhere.
    if (await realpath(path) === configured &&
        await realpath(canonical) === canonical &&
        directoryIdentity(canonical) === id &&
        !(await statIfPresent(join(canonical, '.git'))) &&
        !(await statIfPresent(join(canonical, '..git')))) return;
  } catch { /* The destination disappeared or became inaccessible. */ }
  throw new ApiError(409, 'push_rejected', DESTINATION_CHANGED,
    'Inspect the configured local remote and its branch before retrying.');
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function localPackCommand(pack, id) {
  const match = /^(\d+):(\d+)$/.exec(String(id));
  if ((pack !== 'git-receive-pack' && pack !== 'git-upload-pack') || !match) throw new Error('pack identity');
  const script = fileURLToPath(new URL('./git-pack-guard.js', import.meta.url));
  return `${shellQuote(process.execPath)} ${shellQuote(script)} ${match[1]} ${match[2]} ${pack}`;
}

function destinationChanged(stderr = '') {
  return String(stderr).split(/\r?\n/).includes(DESTINATION_CHANGED);
}

async function destination(ctx, remote, { push = false } = {}) {
  const values = (key) => ctx.configEntries.filter((entry) => entry.key === `remote.${remote}.${key}`).map(({ value }) => value);
  const rejected = (message, fix) => new ApiError(409, 'push_rejected', message, fix);
  if (push && values('push').length) {
    throw rejected('The remote has a configured push refspec.', 'Choose a remote without a push refspec.');
  }
  if (values('pushurl').length) {
    throw rejected('The remote has a separate pushurl destination.', 'Remove pushurl entries and use one remote URL for fetch and push.');
  }
  const urls = values('url');
  if (urls.length !== 1 || !urls[0] || /[\u0000-\u001f\u007f]/.test(urls[0])) {
    throw rejected('The remote does not have one fixed push destination.', 'Configure exactly one remote URL and remove pushurl entries before pushing.');
  }
  const raw = urls[0];
  // Git uses the longest matching rewrite prefix (the first match wins a tie).
  // A checkout rewrite is grounds for refusal, even though the transport
  // would ignore it. A host rewrite is also refused to keep one explicit URL.
  for (const kind of ['insteadof', 'pushinsteadof']) {
    let match;
    for (const { key, value } of ctx.configEntries) {
      if (value && key.startsWith('url.') && key.endsWith('.' + kind) && raw.startsWith(value) &&
          (!match || value.length > match.value.length)) match = { key, value };
    }
    if (match && match.key.slice(4, -(kind.length + 1)) + raw.slice(match.value.length) !== raw) {
      throw rejected('Git configuration rewrites the remote destination.', 'Remove pushurl and insteadOf rewrites, then retry with one explicit remote URL.');
    }
  }
  const invalid = () => rejected('The remote URL is unsupported or contains credentials.',
    'Use a local path or a Git URL without embedded credentials, and set up authentication on the host.');
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)?.[1].toLowerCase();
  let url = raw;
  let localPath;
  let github = null;
  let helpers = [];
  if (scheme) {
    if (!['http', 'https', 'ssh', 'git', 'file'].includes(scheme)) throw invalid();
    let parsed;
    try { parsed = new URL(raw); } catch { throw invalid(); }
    if (parsed.password || (parsed.username && scheme !== 'ssh') || parsed.search || parsed.hash ||
        (/^https?:$/.test(parsed.protocol) && /^[^/]*@/.test(raw.slice(raw.indexOf('://') + 3)))) throw invalid();
    // Keep Git and the URL parser in agreement about the authority and path.
    if (raw.includes('\\') || (scheme !== 'file' && !/^[^/@]*(?:@[^/@]+)?\//.test(raw.slice(raw.indexOf('://') + 3)))) throw invalid();
    if (push && raw.startsWith('file://')) {
      // Git decodes the URL before dropping the authority. Preserve literal
      // percent signs and %00, which Git does not decode to a NUL byte.
      let decoded;
      try { decoded = decodeURIComponent(raw.slice(7).replace(/%(?![\da-f]{2})|%(?=00)/gi, '%25')); }
      catch { throw invalid(); }
      const slash = decoded.indexOf('/');
      if (slash === -1) throw invalid();
      localPath = decoded.slice(slash);
    }
    if (['http', 'https', 'ssh'].includes(scheme)) github = githubRepo(scheme === 'ssh' ? parsed.hostname : parsed.host, parsed.pathname);
    if (scheme === 'http' || scheme === 'https') {
      helpers = ctx.configEntries.filter(({ scope, key }) => ['system', 'global'].includes(scope) && key === 'credential.helper')
        .map(({ value }) => value ?? '');
    }
  } else if (!isAbsolute(raw) && /^[^/]+:/.test(raw)) {
    if (/^[a-z][a-z0-9+.-]*::/i.test(raw) || raw.startsWith('-')) throw invalid();
    const scp = /^(?:[a-zA-Z0-9_.-]+@)?([a-zA-Z0-9._-]+|\[[a-fA-F0-9:.]+\]):(.+)$/.exec(raw);
    if (!scp) throw invalid();
    github = githubRepo(scp[1], scp[2]);
  } else {
    // With an ordinary checkout Git interprets file paths from the worktree root.
    url = isAbsolute(raw) ? raw : ctx.repo + sep + raw;
    localPath = url;
  }
  if (push && localPath) {
    try {
      const bound = await bindLocalRepository(localPath);
      // The pack guard runs Git inside this directory and refuses a .git or ..git entry there before and after the pack.
      return { url: bound.canonical, github, helpers, localDestination: bound };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw rejected('fatal: remote is not a Git repository', 'Check the remote and reconcile any divergent commits before pushing again.');
    }
  }
  return { url, github, helpers };
}

function githubRepo(host, path) {
  const name = /^\/?([a-z\d-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(path);
  if (!name || ['.', '..'].includes(name[2])) return null;
  return { host: host.toLowerCase(), repo: `${name[1]}/${name[2]}` };
}

async function publishedHead(ctx, transport, ref) {
  const upload = transport.localDestination
    ? [`--upload-pack=${localPackCommand('git-upload-pack', transport.localDestination.id)}`]
    : [];
  const output = await git(ctx, ['ls-remote', '--heads', ...upload, '--', 'cortex-target', ref],
    { timeout: REMOTE_TIMEOUT, env: transport.env, localDestination: transport.localDestination });
  const suffix = '\t' + ref;
  const exact = output.split('\n').filter((line) => line.endsWith(suffix) && line.indexOf('\t') === line.length - suffix.length);
  if (exact.length !== 1) return null;
  const [sha] = exact[0].split('\t');
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ? sha : null;
}

async function push(ctx, input, home) {
  const repo = await checkout(ctx);
  const branch = input.branch ?? repo.branch;
  const ref = await branchRef(ctx, branch);
  // The branch pushes to its branch.<name>.remote, or to origin when none is set (the checked-out branch when omitted).
  const requested = input.remote ?? (await branchUpstreamRemote(ctx, branch)) ?? 'origin';
  const remote = await remoteName(ctx, repo, requested);
  const sha = await optionalGit(ctx, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (!sha) throw new ApiError(400, 'bad_field', 'The branch has no local commit to push.', 'Choose an existing local branch with a commit.', 'branch');
  const rejected = (message, fix) => new ApiError(409, 'push_rejected', message, fix);
  const target = await destination(ctx, remote, { push: true });
  let transport;
  try {
    try { transport = await isolateRemoteGit(ctx, home, target, ref, sha); }
    catch (error) {
      if (error instanceof ApiError) throw error;
      throw rejected('Git could not prepare the push.', 'Check the repository configuration on the host.');
    }
    try {
      const receivePack = transport.localDestination
        ? localPackCommand('git-receive-pack', transport.localDestination.id)
        : 'git-receive-pack';
      await git(ctx, ['push', '--no-verify', '--no-force', '--no-follow-tags', '--recurse-submodules=no',
        `--receive-pack=${receivePack}`, '--', 'cortex-target', ref],
      { timeout: REMOTE_TIMEOUT, env: transport.env, localDestination: transport.localDestination });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (transport.localDestination && destinationChanged(error.stderr)) {
        throw new ApiError(409, 'push_rejected', DESTINATION_CHANGED,
          'Inspect the configured local remote and its branch before retrying.');
      }
      throw rejected(pushError(error.stderr), 'Check the remote and reconcile any divergent commits before pushing again.');
    }
    try {
      if (await publishedHead(ctx, transport, ref) !== sha) {
        throw rejected('The remote did not confirm the pushed commit.', 'Inspect the remote branch before retrying.');
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (transport.localDestination && destinationChanged(error.stderr)) {
        throw new ApiError(409, 'push_rejected', DESTINATION_CHANGED,
          'Inspect the configured local remote and its branch before retrying.');
      }
      throw rejected('The push could not be confirmed.', 'Inspect the remote branch before retrying.');
    }
    const answer = { sha, remote, branch };
    try {
      const tracking = `refs/remotes/${remote}/${branch}`;
      const previous = await optionalGit(ctx, ['rev-parse', '--verify', tracking]);
      await git(ctx, ['update-ref', tracking, sha, previous || '0'.repeat(sha.length)]);
    } catch {
      return { ...answer, tracking_updated: false,
        message: 'The remote confirmed the push, but the local tracking ref update could not be confirmed.',
        fix: 'Check the local tracking ref on the host before pushing again.' };
    }
    return answer;
  } finally {
    if (transport) await rm(transport.dir, { recursive: true, force: true });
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
  if (!title.trim() || title.includes('\0')) {
    throw new ApiError(400, 'bad_field', 'A pull request needs a nonblank title without NUL characters.', 'Send a nonblank pull request title without NUL characters.', 'title');
  }
  if (body.includes('\0')) {
    throw new ApiError(400, 'bad_field', 'The pull request body cannot contain NUL characters.', 'Remove NUL characters from the pull request body.', 'body');
  }
  if (base) await branchRef(ctx, base, 'base');
  try {
    const remote = await remoteName(ctx, repo);
    const target = await destination(ctx, remote);
    const ref = await branchRef(ctx, branch);
    const transport = await isolateRemoteGit(ctx, home, target, ref, sha);
    let advertised;
    try { advertised = await publishedHead(ctx, transport, ref); }
    finally { await rm(transport.dir, { recursive: true, force: true }); }
    if (advertised !== sha) {
      throw new ApiError(409, 'pr_unpublished', 'The current commit is not the published branch head.',
        'Push this branch, confirm the remote head, then open the pull request.');
    }
    if (!target.github) {
      throw new ApiError(409, 'pr_failed', 'The verified remote does not identify a GitHub host and repository.',
        'Use the GitHub HTTPS or SSH remote URL for the branch, then retry.');
    }
    const { host, repo: name } = target.github;
    const repository = `${host}/${name}`;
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
        answerUrl.host !== host || answerUrl.pathname.toLowerCase() !== `/${name.toLowerCase()}/pull/${answerUrl.pathname.split('/').at(-1)}` ||
        !/^\d+$/.test(answerUrl.pathname.split('/').at(-1))) throw new Error('invalid pull request URL');
    return { sha, branch, remote, url: answerUrl.href };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(409, 'pr_failed', 'GitHub CLI did not confirm a pull request for the verified repository.', 'Check the repository and base in GitHub CLI and make sure the current branch is pushed.');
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

  constructor(hub) {
    this.#hub = hub;
    const dir = join(hub.store.dir, 'git-actions');
    let entries;
    try {
      if (!lstatSync(dir).isDirectory()) return;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && /^remote-[a-zA-Z0-9]{6}$/.test(entry.name)) {
        rmSync(join(dir, entry.name), { recursive: true, force: true });
      }
    }
  }

  isWriting(session) { return [...this.#writing].some((entry) => overlaps(session, entry.session)); }

  // Writes refuse a known profile overlap before any Git command runs, as reads do.
  #write(session, action, event, input) {
    return this.#guarded(session, (discovery) => this.#writeBound(session, action, event, input, discovery));
  }

  async #writeBound(session, action, event, input, discovery) {
    const checkpoints = this.#hub.checkpoints;
    if ([...checkpoints.active.keys()].some((other) => overlaps(session, other)) ||
        this.#hub.pending(session.id).length || session.state === 'running' || session.state === 'waiting') throw busy();
    const ctx = await bindCheckout(session, this.#children, discovery);
    if ([...this.#writing].some((entry) => entry.lock === ctx.lock || overlaps(session, entry.session))) throw busy();
    let release;
    try { release = checkpoints.reserveWorkspace(session); }
    catch (error) {
      if (error instanceof ApiError) throw busy();
      throw error;
    }
    const entry = { session, lock: ctx.lock };
    this.#writing.add(entry);
    let intent = { id: newId('action'), operation: event, started_at: new Date().toISOString() };
    let retainIntent = false;
    const remember = (details) => {
      const next = { ...intent, ...details };
      this.#hub.store.writeJson(session.id, 'git-action.json', next, { atomic: true });
      intent = next;
    };
    try {
      remember({});
      const answer = await action(ctx, input, this.#hub.store.dir, remember);
      // Either the session log or the intent can retain the completed write.
      // An error writing one must not turn the completed write into a refusal.
      try { remember({ outcome: answer, event_seq: session.seq + 1 }); } catch { /* Try the log. */ }
      this.#hub.event(session, event, answer, { onLogFailure: () => { retainIntent = true; } });
      return answer;
    } finally {
      if (!retainIntent) await rm(join(this.#hub.store.sessionDir(session.id), 'git-action.json'), { force: true }).catch(() => {});
      this.#writing.delete(entry);
      release();
    }
  }

  reconcile(session) {
    const intent = this.#hub.store.readJson(session.id, 'git-action.json', null);
    if (!intent) return;
    const lock = intent.index_lock;
    if (lock && isAbsolute(lock.path) && lock.path.endsWith('/index.lock')) {
      try {
        const file = lstatSync(lock.path, { bigint: true });
        if (file.isFile() && identity(file) === lock.id && directoryIdentity(dirname(lock.path)) === lock.parent) {
          rmSync(lock.path);
        }
      } catch { /* The lock was removed or can be inspected on the host. */ }
    }
    let retainIntent = false;
    const options = { onLogFailure: () => { retainIntent = true; } };
    if (intent.outcome && typeof intent.operation === 'string') {
      const logged = Number.isSafeInteger(intent.event_seq) &&
        this.#hub.replay(session.id, intent.event_seq - 1, 1).some((ev) =>
          ev.seq === intent.event_seq && ev.type === intent.operation && ev.data?.sha === intent.outcome.sha);
      if (!logged) this.#hub.event(session, intent.operation, intent.outcome, options);
    } else this.#hub.event(session, 'git.outcome_unknown', {
      operation: intent.operation || 'git action',
      action: intent.id,
      message: 'The host restarted before it recorded whether this Git action completed.',
      fix: 'Inspect the branch, remote and pull requests before retrying.',
    }, options);
    if (!retainIntent) rmSync(join(this.#hub.store.sessionDir(session.id), 'git-action.json'), { force: true });
  }

  async #guarded(session, read) {
    const discovery = markerRoot(session.cwd);
    if (discovery.kind === 'ambiguous') throw discoveryChanged();
    const run = () => read(discovery);
    if (discovery.kind !== 'found') return run();
    this.#hub.profiles.assertWorkspace({ cwd: discovery.root });
    return this.#hub.profiles.withWorkspace({ cwd: discovery.root }, run);
  }

  async status(session) { return this.#guarded(session, async (discovery) => status(await bindCheckout(session, this.#children, discovery))); }
  async review(session, input) { return this.#guarded(session, async (discovery) => review(await bindCheckout(session, this.#children, discovery), input)); }
  commit(session, input) { return this.#write(session, commit, 'git.committed', input); }
  push(session, input) { return this.#write(session, push, 'git.pushed', input); }
  pull(session, input) { return this.#write(session, pull, 'git.pr_opened', input); }
  shutdown() { return stopProcesses(this.#children); }
}
