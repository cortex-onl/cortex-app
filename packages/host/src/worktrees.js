// Git worktree operations shared by sessions and races.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, open, readFile, opendir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { systemPath } from './git-runtime.js';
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
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
};

async function git(cwd, args, options = {}) {
  const { gitDir, commonDir, workTree, indexFile, alternateObjects, filters = [], guard } = options;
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
  if (indexFile) config.GIT_INDEX_FILE = indexFile;
  if (alternateObjects) config.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(alternateObjects);
  const { stdout } = await exec('git', [...flags, ...args], {
    cwd, env: { ...env, PATH: systemPath(), ...config }, encoding: 'buffer', timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
  });
  const output = stdout.toString('utf8');
  if (!Buffer.from(output).equals(stdout)) throw changed();
  return output;
}

async function filterOverrides(cwd, options) {
  let keys;
  try {
    keys = await git(cwd, ['config', '--includes', '--null', '--name-only', '--get-regexp',
      '^filter\\..*\\.(clean|smudge|process|required)$'], options);
  } catch (err) {
    if (err.code !== 1) throw err;
    return [];
  }
  return [...new Set(keys.split('\0').filter(Boolean))]
    .map((key) => [key, key.endsWith('.required') ? 'false' : '']);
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
  const absolute = async (arg) => {
    const value = endLine(await git(cwd, ['rev-parse', arg], { guard }));
    return realpath(isAbsolute(value) ? value : resolve(cwd, value));
  };
  const [common, sourceAdmin] = await Promise.all([absolute('--git-common-dir'), absolute('--absolute-git-dir')]);
  const [commonId, sourceAdminId] = await Promise.all([directory(common), directory(sourceAdmin)]);
  let mainWorktree;
  try {
    const configured = endLine(await git(cwd, ['config', '--path', '--get', 'core.worktree'], { guard }));
    mainWorktree = await realpath(isAbsolute(configured) ? configured : resolve(common, configured));
  } catch (err) {
    if (err.code !== 1) throw err;
  }
  const mainWorktreeId = mainWorktree && await directory(mainWorktree);
  await guard();
  await checkDirectory(repo, repoId);
  return { repo, repoId, common, commonId, sourceAdmin, sourceAdminId,
    ...(mainWorktree && { mainWorktree, mainWorktreeId }), working: working === 'true' };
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
    const listed = await registrations(repo);
    if (working && listed.some((entry) => entry.path === repo.common)) {
      throw error('worktree_primary_unknown', 'Git does not identify this repository’s primary checkout.',
        'Use a repository whose primary checkout appears as a working tree in git worktree list.');
    }
    if ((working && inside(repo.repo, path)) || (repo.mainWorktree && inside(repo.mainWorktree, path)) || inside(repo.common, path) ||
        listed.some((entry) => inside(entry.path, path))) {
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
  const output = await git(tree.common, ['worktree', 'list', '--porcelain'], commonOptions(tree));
  return output.trimEnd().split('\n\n').filter(Boolean).map((record) => {
    const [path, ...fields] = record.split('\n');
    const ref = fields.find((field) => field.startsWith('branch refs/heads/'));
    return { path: unquotePath(path.slice('worktree '.length)), branch: ref?.slice('branch refs/heads/'.length),
      head: fields.find((field) => field.startsWith('HEAD '))?.slice(5) };
  });
}

function unquotePath(value) {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const bytes = [];
  for (let i = 1; i < value.length - 1; i++) {
    if (value[i] !== '\\') {
      bytes.push(...Buffer.from(value[i]));
      continue;
    }
    const next = value[++i];
    if (/[0-7]/.test(next)) {
      let octal = next;
      while (octal.length < 3 && /[0-7]/.test(value[i + 1])) octal += value[++i];
      bytes.push(Number.parseInt(octal, 8));
    } else {
      bytes.push({ a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 }[next] ?? next.charCodeAt(0));
    }
  }
  const path = Buffer.from(bytes).toString('utf8');
  if (!Buffer.from(path).equals(Buffer.from(bytes))) throw changed();
  return path;
}

async function registration(tree) {
  return (await registrations(tree)).find((entry) => entry.path === tree.path);
}

export async function branchCheckedOut(tree, branch, except) {
  return (await registrations(tree)).some((entry) => entry.branch === branch && entry.path !== except);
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
      endLine(await git(tree.path, ['rev-parse', arg], { guard }))));
    if (actualRoot !== tree.path || await realpath(isAbsolute(actualCommon) ? actualCommon : resolve(tree.path, actualCommon)) !== tree.common ||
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
  if (tree.mainWorktree) await checkDirectory(tree.mainWorktree, tree.mainWorktreeId);
}

async function isolatedCheckout(tree) {
  const gitDir = join(tree.root, `.checkout-${randomBytes(12).toString('hex')}`);
  await mkdir(join(gitDir, 'objects'), { recursive: true, mode: 0o700 });
  await mkdir(join(gitDir, 'refs'), { mode: 0o700 });
  const objectFormat = tree.base.length === 64 ? '\n[extensions]\n\tobjectFormat = sha256' : '';
  await writeFile(join(gitDir, 'config'), `[core]\n\trepositoryformatversion = ${objectFormat ? 1 : 0}\n\tbare = false${objectFormat}\n`, { mode: 0o600 });
  await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/checkout\n', { mode: 0o600 });
  try {
    await git(tree.path, ['read-tree', '--reset', '-u', '--no-recurse-submodules', tree.base], {
      gitDir, workTree: tree.path, indexFile: join(tree.admin, 'index'),
      alternateObjects: join(tree.common, 'objects'), guard: () => guardCheckout(tree),
    });
  } finally {
    await rm(gitDir, { recursive: true, force: true });
  }
}

export async function create(tree, registered, verifyWorkspace) {
  let pending;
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
    pending = { ...tree, ...identity };
    registered(pending);
    await isolatedCheckout(pending);
    await checkout(pending);
    const finished = await registration(tree);
    if (finished?.branch !== tree.branch || finished.head !== tree.base) throw changed();
    return pending;
  } catch (err) {
    if (pending && !tree.existingBranch) {
      try {
        await remove(pending, true, tree.branch);
        await git(tree.common, ['update-ref', '-d', `refs/heads/${tree.branch}`, tree.base], commonOptions(tree));
      } catch { /* Preserve an ambiguous registration or ref for recovery. */ }
    }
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
    const hash = createHash(algorithm).update('blob ' + stat.size + '\0');
    if (mode === '120000') hash.update(await readlink(path, { encoding: 'buffer' }));
    else {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const actual = await file.stat();
        if (!actual.isFile() || actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size) return true;
        const data = Buffer.alloc(Math.min(Math.max(stat.size, 1), 1024 * 1024));
        let total = 0;
        for (;;) {
          const { bytesRead } = await file.read(data);
          if (!bytesRead) break;
          hash.update(data.subarray(0, bytesRead));
          total += bytesRead;
        }
        const after = await file.stat();
        if (total !== stat.size || after.dev !== actual.dev || after.ino !== actual.ino ||
            after.size !== actual.size || after.mtimeMs !== actual.mtimeMs || after.ctimeMs !== actual.ctimeMs) return true;
      } finally { await file.close(); }
    }
    return hash.digest('hex') !== ref;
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

export async function bind(tree) {
  await guardCheckout(tree);
  return tree.pathId;
}

function checkoutOptions(tree, guard = () => guardCheckout(tree)) {
  return { gitDir: tree.admin, commonDir: tree.common, workTree: tree.path, guard };
}

async function checkClean(tree) {
  const options = checkoutOptions(tree);
  const entries = await git(tree.path, ['ls-files', '--stage', '-z'], options);
  const indexed = new Map();
  let dirty = false;
  for (const entry of entries.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, oid, stage] = entry.slice(0, tab).split(' ');
    const name = entry.slice(tab + 1);
    const file = join(tree.path, name);
    if (!inside(tree.path, file) || file === tree.path) throw changed();
    if (stage !== '0' || indexed.has(name)) dirty = true;
    indexed.set(name, { mode, oid });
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
  const committed = new Map();
  for (const entry of (await git(tree.path, ['ls-tree', '-r', '-z', 'HEAD'], options)).split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, , oid] = entry.slice(0, tab).split(' ');
    committed.set(entry.slice(tab + 1), { mode, oid });
  }
  if (committed.size !== indexed.size) dirty = true;
  for (const [name, entry] of indexed) {
    const head = committed.get(name);
    if (!head || head.mode !== entry.mode || head.oid !== entry.oid) dirty = true;
  }
  if (await hasUntracked(tree.path, indexed)) dirty = true;
  if (dirty) {
    throw error('worktree_dirty', 'The worktree has local changes or files.',
      'Save any changes and local files, keep the worktree, or set force to true.', 'worktree');
  }
}

async function hasUntracked(root, indexed) {
  const directories = [''];
  while (directories.length) {
    const relativeDir = directories.pop();
    const directory = await opendir(join(root, relativeDir));
    try {
      for await (const entry of directory) {
        const name = join(relativeDir, entry.name);
        if (!relativeDir && entry.name === '.git') continue;
        const tracked = indexed.get(name);
        if (entry.isDirectory() && tracked?.mode !== '160000') directories.push(name);
        else if (!tracked) return true;
      }
    } finally { await directory.close().catch(() => {}); }
  }
  return false;
}

// Ordinary status can hide assume-unchanged, skip-worktree and file-mode edits. Race application
// uses this conservative check for the person's primary checkout before it asks and before it acts.
export async function repositoryDirty(tree) {
  const options = {
    gitDir: tree.sourceAdmin, commonDir: tree.common, workTree: tree.repo,
    guard: () => guardRepository(tree),
  };
  const entries = await git(tree.repo, ['ls-files', '-v', '--stage', '-z'], options);
  for (const entry of entries.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [flag, mode, oid] = entry.slice(0, tab).split(' ');
    if (mode === '160000' || flag !== 'S' && flag !== flag.toLowerCase()) continue;
    const file = join(tree.repo, entry.slice(tab + 1));
    if (!inside(tree.repo, file) || file === tree.repo ||
        await realpath(dirname(file)).catch(() => undefined) !== dirname(file) ||
        await hiddenEdit(file, oid, mode, oid.length === 64 ? 'sha256' : 'sha1')) return true;
  }
  const filters = await filterOverrides(tree.repo, options);
  return Boolean(await git(tree.repo,
    ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], { ...options, filters }));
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
    if (!current.missing) await checkLocks(current.tree);
    if (!current.missing && !force) await checkClean(current.tree);
    return { tree: current.tree || tree, branch };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw error('worktree_inspect_failed', 'Git could not inspect the worktree.',
      'Check that the worktree is accessible, or keep it.');
  }
}

async function checkLocks(tree) {
  const directory = await opendir(tree.admin);
  try {
    for await (const entry of directory) {
      if (entry.name === 'locked' || entry.name.endsWith('.lock')) {
        throw error('worktree_locked', 'Git has locked the worktree.',
          'Finish the Git operation or unlock the worktree, then try again.');
      }
    }
  } finally { await directory.close().catch(() => {}); }
}

export async function remove(tree, force, expectedBranch) {
  try {
    const current = await recover(tree);
    if (current.missing && !current.entry) return keptBranch({ ...tree, branch: expectedBranch });
    if (await keptBranch(tree, { required: true }) !== expectedBranch) throw changed();
    const active = current.tree || tree;
    if (!current.missing) {
      await checkLocks(active);
      if (!force) await checkClean(active);
    }
    if (!active.admin || !active.adminId) throw changed();
    const adminParent = dirname(active.admin);
    const adminParentId = await directory(adminParent);
    const suffix = randomBytes(12).toString('hex');
    const parkedPath = join(tree.root, `.remove-${suffix}`);
    const parkedAdmin = join(adminParent, `.remove-${suffix}`);
    let movedPath = false;
    try {
      if (!current.missing) {
        await guardCheckout(active);
        await rename(tree.path, parkedPath);
        movedPath = true;
        await checkDirectory(parkedPath, active.pathId);
      }
      await checkDirectory(adminParent, adminParentId);
      await checkDirectory(active.admin, active.adminId);
      await rename(active.admin, parkedAdmin);
      await checkDirectory(parkedAdmin, active.adminId);
    } catch (err) {
      if (movedPath && !await pathExists(tree.path)) {
        try { await checkDirectory(parkedPath, active.pathId); await rename(parkedPath, tree.path); } catch { /* Recovery retains the intent. */ }
      }
      throw err;
    }
    await rm(parkedPath, { recursive: true, force: true });
    await rm(parkedAdmin, { recursive: true, force: true });
    if ((await recover(tree)).entry) throw removeFailed();
    return await keptBranch({ ...tree, branch: expectedBranch });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw removeFailed();
  }
}
