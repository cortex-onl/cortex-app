// Workspace identity and read-only discovery of a project's local ignore rules.
import { constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';

export const identity = (stat) => `${stat.dev}:${stat.ino}`;
export const fileState = (stat) => `${identity(stat)}:${stat.mode}:${stat.size}:${stat.mtimeNs}`;
export const signature = (stat) => `${fileState(stat)}:${stat.ctimeNs}`;

export function directoryIdentity(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Workspace is not a directory.');
  return identity(stat);
}

// Device and inode of this directory and each real ancestor. Symlinks are resolved first,
// so two spellings of one directory share a key. A shared parent such as / is not overlap
// by itself: callers compare the two endpoints.
export function ancestryKeys(path) {
  if (typeof path !== 'string' || !path) return [];
  let current;
  try { current = realpathSync(path); } catch { return []; }
  const keys = [];
  const seen = new Set();
  while (!seen.has(current)) {
    seen.add(current);
    try {
      const stat = lstatSync(current, { bigint: true });
      if (stat.isDirectory()) keys.push(identity(stat));
    } catch { /* This component is absent. */ }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return keys;
}

export function directoriesOverlap(left, right) {
  const a = ancestryKeys(left);
  const b = ancestryKeys(right);
  if (!a.length || !b.length) return false;
  if (b.includes(a[0])) return true;
  return a.includes(b[0]);
}

export function bindWorkspace(session) {
  if (realpathSync(session.cwd) !== session.cwd) throw new Error('Workspace is not at its recorded path.');
  return directoryIdentity(session.cwd);
}

export function within(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function overlaps(a, b) {
  if (within(a.cwd, b.cwd) || within(b.cwd, a.cwd)) return true;
  return isAncestor(a.checkpoint_workspace, b.cwd) || isAncestor(b.checkpoint_workspace, a.cwd);
}

function isAncestor(key, path) {
  if (!key) return false;
  while (true) {
    try { if (directoryIdentity(path) === key) return true; } catch { /* a component may be absent */ }
    const parent = dirname(path);
    if (path === parent) return false;
    path = parent;
  }
}

export async function statIfPresent(path) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}

async function readRegular(path, maxBytes) {
  const stat = await statIfPresent(path);
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Expected a regular Git metadata file.');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat({ bigint: true });
    if (!current.isFile() || identity(current) !== identity(stat) || current.size > maxBytes) {
      throw new Error('Git metadata changed or exceeds its read limit.');
    }
    const bytes = Buffer.alloc(Number(current.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== Number(current.size) || signature(await handle.stat({ bigint: true })) !== signature(current)) {
      throw new Error('Git metadata changed while reading it.');
    }
    return bytes.subarray(0, offset);
  } finally { await handle.close(); }
}

export async function repositoryExcludes(cwd) {
  for (let root = cwd; ; root = dirname(root)) {
    const dot = join(root, '.git');
    const entry = await statIfPresent(dot);
    if (entry) {
      // A gitfile points to linked worktree metadata or a separately located Git directory.
      // Read the path records only. The repository config is never loaded.
      const pointer = entry.isFile() ? (await readRegular(dot, 16_384))?.toString().replace(/\r?\n$/, '') : null;
      if (!entry.isDirectory() && !pointer?.startsWith('gitdir: ')) throw new Error('Invalid Git directory entry.');
      const gitDir = entry.isDirectory() ? dot : await realpath(resolve(root, pointer.slice(8)));
      if (!(await statIfPresent(join(gitDir, 'HEAD')))?.isFile()) throw new Error('Invalid Git directory.');
      const common = (await readRegular(join(gitDir, 'commondir'), 16_384))?.toString().replace(/\r?\n$/, '');
      const commonDir = common ? await realpath(resolve(gitDir, common)) : gitDir;
      if (common) {
        const back = (await readRegular(join(gitDir, 'gitdir'), 16_384))?.toString().replace(/\r?\n$/, '');
        if (!back || await realpath(resolve(gitDir, back)) !== dot) throw new Error('The Git worktree metadata does not match the folder.');
      }
      if (!(await statIfPresent(join(commonDir, 'objects')))?.isDirectory()) throw new Error('Invalid Git object directory.');
      const info = join(commonDir, 'info');
      const infoStat = await statIfPresent(info);
      if (infoStat && !infoStat.isDirectory()) throw new Error('Invalid Git info directory.');
      return { root, rules: await readRegular(join(info, 'exclude'), 1_048_576), config: join(commonDir, 'config') };
    }
    if (dirname(root) === root) return { root: cwd, rules: null };
  }
}
