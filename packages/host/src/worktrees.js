// Git worktree operations shared by sessions and races.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, open, readFile, opendir, readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ApiError } from './util.js';

const exec = promisify(execFile);
const endLine = (value) => value.replace(/\n$/, '');
export const inside = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};
const error = (code, message, fix) => new ApiError(409, code, message, fix, 'worktree');
const changed = () => error('worktree_changed', 'The repository or worktree location changed.',
  'Check the original worktree and its Git registration before trying again.');
const createFailed = () => error('worktree_create_failed', 'Git could not create the worktree.',
  'Check the repository and the host worktree directory, then try again.');
const removeFailed = () => error('worktree_remove_failed', 'Git could not remove the worktree.',
  'Check the worktree and retry, or keep it.');
const branchExists = () => new ApiError(409, 'branch_exists', 'The branch already exists.', 'Choose a new branch name.', 'branch');

const settings = {
  'core.hooksPath': '/dev/null', 'core.fsmonitor': 'false',
  'core.attributesFile': '/dev/null', 'core.excludesFile': '/dev/null',
  'core.untrackedCache': 'false', 'core.ignoreStat': 'false',
  'core.protectHFS': 'true', 'core.protectNTFS': 'true',
  'gc.auto': '0', 'maintenance.auto': 'false', 'submodule.recurse': 'false', 'diff.ignoreSubmodules': 'all',
};
const env = {
  PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
};

async function git(cwd, args, options = {}) {
  const { gitDir, commonDir, workTree, filters = [], guard } = options;
  await guard?.();
  const entries = [...Object.entries(settings), ...filters];
  const config = { GIT_CONFIG_COUNT: String(entries.length) };
  for (const [i, [key, value]] of entries.entries()) {
    config['GIT_CONFIG_KEY_' + i] = key;
    config['GIT_CONFIG_VALUE_' + i] = value;
  }
  const flags = ['--no-pager'];
  if (gitDir) flags.push('--git-dir=' + gitDir);
  if (workTree) flags.push('--work-tree=' + workTree);
  if (commonDir) config.GIT_COMMON_DIR = commonDir;
  const { stdout } = await exec('git', [...flags, ...args], {
    cwd, env: { ...env, ...config }, encoding: 'buffer', timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
  });
  const output = stdout.toString('utf8');
  if (!Buffer.from(output).equals(stdout)) throw changed();
  return output;
}

async function filterOverrides(cwd, options) {
  let keys;
  try {
    keys = await git(cwd, ['config', '--includes', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], options);
  } catch (err) {
    if (err.code !== 1) throw err;
    return [];
  }
  return [...new Set(keys.split('\0').filter(Boolean))].map((key) => [key, key.endsWith('.required') ? 'false' : '']);
}

export function folder(cwd) {
  const path = realpathSync(resolve(cwd));
  if (!statSync(path).isDirectory()) throw new Error('not a folder');
  return path;
}

async function directory(path) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || await realpath(path) !== path) throw changed();
  return String(stat.dev) + ':' + String(stat.ino);
}

async function checkDirectory(path, id) {
  try { if (await directory(path) === id) return; } catch { /* unavailable or replaced */ }
  throw changed();
}

export async function repository(cwd) {
  const cwdId = await directory(cwd);
  const guard = () => checkDirectory(cwd, cwdId);
  const [working, bare] = (await git(cwd, ['rev-parse', '--is-inside-work-tree', '--is-bare-repository'], { guard })).split('\n');
  if (working !== 'true' && bare !== 'true') return null;
  const repo = working === 'true' ? endLine(await git(cwd, ['rev-parse', '--show-toplevel'], { guard })) : cwd;
  if (!inside(repo, cwd)) return null;
  const repoId = await directory(repo);
  const absolute = async (arg) => realpath(endLine(await git(cwd, ['rev-parse', '--path-format=absolute', arg], { guard })));
  const [common, sourceAdmin] = await Promise.all([absolute('--git-common-dir'), absolute('--absolute-git-dir')]);
  const [commonId, sourceAdminId] = await Promise.all([directory(common), directory(sourceAdmin)]);
  await guard();
  await checkDirectory(repo, repoId);
  return { repo, repoId, common, commonId, sourceAdmin, sourceAdminId, working: working === 'true' };
}

export async function inspect(cwd, { bare = false } = {}) {
  try {
    const info = await repository(folder(cwd));
    if (info && (bare || info.working)) return { git: true, repo: info.repo };
  } catch { /* invalid folder or Git unavailable */ }
  return { git: false };
}

async function makeDirectory(path) {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (!(await lstat(path)).isDirectory()) throw createFailed();
  }
  return directory(path);
}

export async function prepare(cwd, home, name, branch, { base: expectedBase, source, existingBranch = false } = {}) {
  let info;
  try { info = await repository(cwd); }
  catch (err) {
    if (err instanceof ApiError) throw err;
    if (err.code !== 128) throw createFailed();
  }
  if (!info) throw error('worktree_needs_git', 'An own worktree needs a git repository.', 'Choose a git repository with a commit.');
  const { working, ...repo } = info;
  if (source && (repo.repoId !== source.repoId || repo.commonId !== source.commonId || repo.sourceAdminId !== source.sourceAdminId)) {
    throw changed();
  }
  const options = {
    gitDir: repo.sourceAdmin, commonDir: repo.common,
    guard: () => guardRepository(repo),
  };
  let base;
  try {
    base = endLine(await git(repo.repo, ['rev-parse', '--verify', '--end-of-options', `${expectedBase ?? 'HEAD'}^{commit}`], options));
    if (expectedBase !== undefined && base !== expectedBase) throw changed();
  }
  catch (err) {
    if (err instanceof ApiError) throw err;
    throw error('worktree_needs_commit', 'The repository has no HEAD commit.', 'Make a commit before creating a worktree.');
  }
  try {
    if (endLine(await git(repo.repo, ['check-ref-format', '--branch', branch], options)) !== branch) throw new Error('branch alias');
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(400, 'bad_branch', 'The branch name is invalid.', 'Choose a valid git branch name.', 'branch');
  }
  try {
    if (existingBranch) {
      const tip = endLine(await git(repo.repo, ['rev-parse', '--verify', `refs/heads/${branch}`], options));
      if (tip !== base) throw changed();
    } else if (await refExists(repo.repo, branch, options)) throw branchExists();
    const root = join(await realpath(home), 'worktrees');
    const path = join(root, name);
    if (!inside(root, path) || path === root) throw changed();
    if ((working && inside(repo.repo, path)) || inside(repo.common, path) ||
        (await registrations(repo)).some((entry) => inside(entry.path, path))) {
      throw error('worktree_inside_repo', 'The host worktree directory is inside this repository.',
        'Choose a host directory outside the checkout and its Git metadata.');
    }
    const rootId = await makeDirectory(root);
    const parent = dirname(path);
    const parentId = parent === root ? rootId : await makeDirectory(parent);
    if (await pathExists(path)) throw changed();
    return { ...repo, root, rootId, parentId, path, branch, base, ...(existingBranch && { existingBranch }) };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw createFailed();
  }
}

function commonOptions(tree, guard = () => checkDirectory(tree.common, tree.commonId)) {
  return { gitDir: tree.common, guard };
}

async function refExists(cwd, branch, options) {
  try {
    await git(cwd, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], options);
    return true;
  } catch (err) {
    if (err.code !== 1) throw err;
    return false;
  }
}

async function pathExists(path) {
  try { await lstat(path); return true; }
  catch (err) { if (err.code !== 'ENOENT') throw err; return false; }
}

async function checkParent(tree) {
  if (!inside(tree.root, tree.path) || tree.root === tree.path) throw changed();
  await checkDirectory(tree.root, tree.rootId);
  await checkDirectory(dirname(tree.path), tree.parentId);
}

async function registrations(tree) {
  const output = await git(tree.common, ['worktree', 'list', '--porcelain', '-z'], commonOptions(tree));
  return output.split('\0\0').filter(Boolean).map((record) => {
    const [path, ...fields] = record.split('\0');
    const ref = fields.find((field) => field.startsWith('branch refs/heads/'));
    return { path: path.slice('worktree '.length), branch: ref?.slice('branch refs/heads/'.length),
      head: fields.find((field) => field.startsWith('HEAD '))?.slice(5) };
  });
}

async function registration(tree) {
  return (await registrations(tree)).find((entry) => entry.path === tree.path);
}

async function checkout(tree) {
  try {
    await checkParent(tree);
    const pathId = await directory(tree.path);
    if (tree.pathId && pathId !== tree.pathId) throw changed();
    const guard = async () => {
      await checkParent(tree);
      await checkDirectory(tree.path, pathId);
      await checkDirectory(tree.common, tree.commonId);
    };
    const paths = ['--show-toplevel', '--absolute-git-dir', '--git-common-dir'];
    const [actualRoot, actualAdmin, actualCommon] = await Promise.all(paths.map(async (arg) =>
      endLine(await git(tree.path, ['rev-parse', '--path-format=absolute', arg], { guard }))));
    if (actualRoot !== tree.path || await realpath(actualCommon) !== tree.common ||
        dirname(actualAdmin) !== join(tree.common, 'worktrees')) throw changed();
    const adminId = await directory(actualAdmin);
    if (tree.admin && (actualAdmin !== tree.admin || adminId !== tree.adminId)) throw changed();
    const backlink = endLine(await readFile(join(actualAdmin, 'gitdir'), 'utf8'));
    if (resolve(actualAdmin, backlink) !== join(tree.path, '.git')) throw changed();
    await guard();
    return { pathId, admin: actualAdmin, adminId };
  } catch { throw changed(); }
}

export async function guardRepository(tree) {
  await checkDirectory(tree.repo, tree.repoId);
  await checkDirectory(tree.common, tree.commonId);
  await checkDirectory(tree.sourceAdmin, tree.sourceAdminId);
}

export async function create(tree, registered, verifyWorkspace) {
  const guard = async () => {
    await checkParent(tree);
    await guardRepository(tree);
    if (await pathExists(tree.path)) throw changed();
    verifyWorkspace?.();
  };
  try {
    // Resolve filters from the new checkout, where onbranch and gitdir includes apply.
    const checkoutArgs = tree.existingBranch ? [tree.path, tree.branch] : ['-b', tree.branch, tree.path, tree.base];
    await git(tree.repo, ['worktree', 'add', '--no-checkout', '-q', ...checkoutArgs], commonOptions(tree, guard));
    const entry = await registration(tree);
    if (entry?.branch !== tree.branch || entry.head !== tree.base) throw changed();
    const identity = await checkout(tree);
    const pending = { ...tree, ...identity };
    registered(pending);
    const options = checkoutOptions(pending);
    const filters = await filterOverrides(tree.path, options);
    await git(tree.path, ['read-tree', '--reset', '-u', '--no-recurse-submodules', tree.base], { ...options, filters });
    await checkout(pending);
    const finished = await registration(tree);
    if (finished?.branch !== tree.branch || finished.head !== tree.base) throw changed();
    return pending;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (/^fatal: (?:a branch named .* already exists|cannot lock ref .* reference already exists)$/m.test(String(err.stderr || ''))) throw branchExists();
    throw createFailed();
  }
}

export function record(tree) {
  const { repo, path, branch, base, ...identity } = tree;
  return { worktree: { repo, path, branch, base }, worktree_identity: identity };
}

export async function reattach(tree, home, name) {
  // Sessions saved before identity metadata was introduced still need the same safety checks.
  if (tree.common) return tree;
  try {
    const source = await repository(folder(tree.repo));
    if (!source) throw changed();
    const root = join(await realpath(home), 'worktrees');
    if (join(root, name) !== tree.path) throw changed();
    const rootId = await directory(root);
    const { working: _working, ...repo } = source;
    return { ...tree, ...repo, root, rootId, parentId: rootId };
  } catch { throw changed(); }
}

export async function recover(tree) {
  await checkParent(tree);
  const entry = await registration(tree);
  if (!await pathExists(tree.path)) {
    if (!entry && tree.admin && await pathExists(tree.admin)) throw changed();
    return { entry, missing: true };
  }
  if (!entry) throw changed();
  return { entry, tree: { ...tree, ...await checkout(tree) } };
}

function wantBranch() {
  return error('worktree_no_branch', 'The worktree has no checked-out branch to keep.',
    'Attach HEAD to a branch before removing the worktree, or keep the folder.');
}

export async function keptBranch(tree, { required = false } = {}) {
  const entry = await registration(tree);
  const branch = entry ? entry.branch : tree.branch;
  if (branch && await refExists(tree.common, branch, commonOptions(tree))) return branch;
  if (required) throw wantBranch();
}

async function hiddenEdit(path, ref, mode, algorithm) {
  try {
    const stat = await lstat(path);
    if (mode === '120000' ? !stat.isSymbolicLink() : !stat.isFile()) return true;
    if (mode !== '120000' && Boolean(stat.mode & 0o100) !== (mode === '100755')) return true;
    // Hash raw bytes. A conversion that changes the bytes is conservatively treated as dirty.
    if (stat.size > 16 * 1024 * 1024) return true;
    let data;
    if (mode === '120000') data = await readlink(path, { encoding: 'buffer' });
    else {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const actual = await file.stat();
        if (!actual.isFile() || actual.dev !== stat.dev || actual.ino !== stat.ino) return true;
        data = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await file.read(data, 0, data.length);
        data = data.subarray(0, bytesRead);
      } finally { await file.close(); }
    }
    return createHash(algorithm).update('blob ' + data.length + '\0').update(data).digest('hex') !== ref;
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    throw err;
  }
}

export async function guardCheckout(tree) {
  await checkParent(tree);
  await checkDirectory(tree.common, tree.commonId);
  await checkDirectory(tree.path, tree.pathId);
  await checkDirectory(tree.admin, tree.adminId);
}

function checkoutOptions(tree, guard = () => guardCheckout(tree)) {
  return { gitDir: tree.admin, commonDir: tree.common, workTree: tree.path, guard };
}

async function checkClean(tree) {
  const options = checkoutOptions(tree);
  const entries = await git(tree.path, ['ls-files', '-v', '--stage', '-z'], options);
  let dirty = false;
  for (const entry of entries.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [flag, mode, oid] = entry.slice(0, tab).split(' ');
    const file = join(tree.path, entry.slice(tab + 1));
    if (!inside(tree.path, file) || file === tree.path) throw changed();
    if (mode !== '160000' && flag !== 'S' && flag !== flag.toLowerCase()) continue;
    if (await realpath(dirname(file)).catch(() => undefined) !== dirname(file)) {
      dirty = true;
      continue;
    }
    if (mode === '160000') {
      if (await pathExists(file) && await populated(file)) {
        throw error('worktree_has_submodules', 'The worktree contains a populated submodule folder.',
          'Keep the worktree, or set force to true to discard the folder and its local files.');
      }
    } else if (await hiddenEdit(file, oid, mode, oid.length === 64 ? 'sha256' : 'sha1')) {
      dirty = true;
    }
  }
  const filters = await filterOverrides(tree.path, options);
  if (dirty || await git(tree.path, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=all'], { ...options, filters })) {
    throw error('worktree_dirty', 'The worktree has local changes or files.',
      'Save any changes and local files, keep the worktree, or set force to true.', 'worktree');
  }
}

async function populated(path) {
  if (!(await lstat(path)).isDirectory()) return true;
  const directory = await opendir(path);
  try { return Boolean(await directory.read()); }
  finally { await directory.close(); }
}

export async function planRemoval(tree, force) {
  try {
    const current = await recover(tree);
    const branch = await keptBranch(tree, { required: true });
    if (!current.missing && !force) await checkClean(current.tree);
    return { tree: current.tree || tree, branch };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw error('worktree_inspect_failed', 'Git could not inspect the worktree.',
      'Check that the worktree is accessible, or keep it.');
  }
}

export async function remove(tree, force, expectedBranch) {
  try {
    const current = await recover(tree);
    if (current.missing && !current.entry) return keptBranch({ ...tree, branch: expectedBranch });
    if (await keptBranch(tree, { required: true }) !== expectedBranch) throw changed();
    if (!current.missing && !force) await checkClean(current.tree);
    const guard = async () => {
      await checkDirectory(tree.common, tree.commonId);
      await checkParent(tree);
      if (current.missing) {
        if (await pathExists(tree.path)) throw changed();
      } else {
        await checkDirectory(tree.path, current.tree.pathId);
        await checkDirectory(current.tree.admin, current.tree.adminId);
      }
    };
    // Git runs its own cleanliness check for non-force removal.
    const options = commonOptions(tree, guard);
    const filters = current.missing ? [] : await filterOverrides(tree.path, checkoutOptions(current.tree, guard));
    await git(tree.common, ['worktree', 'remove', ...(force ? ['--force'] : []), tree.path], { ...options, filters });
    if ((await recover(tree)).entry) throw removeFailed();
    return await keptBranch({ ...tree, branch: expectedBranch });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw removeFailed();
  }
}
