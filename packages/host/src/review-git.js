// Review a working tree through a private Git directory. Only metadata queries run in the
// source repository. The comparison uses source objects and index entries, with our own config.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { gitEnv, gitSettings, rawAttributes } from './git-runtime.js';

const GITDIR_PREFIX = 'gitdir: ';

function runGit(cwd, env) {
  return (args, { input, accepts = [0], encoding = 'utf8' } = {}) => new Promise((resolve) => {
    const child = execFile('git', [...gitSettings, ...args], {
      cwd, env, encoding, maxBuffer: 32 * 1024 * 1024, timeout: 15000,
    }, (error, output) => resolve(!error || accepts.includes(error.code) ? output : null));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function readBounded(path, max) {
  let handle;
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile() || stat.size > max) return null;
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const current = await handle.stat({ bigint: true });
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size) return null;
    const bytes = Buffer.alloc(Number(current.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    return bytes.toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

const refused = (summary) => ({ refusal: summary });

const FIFO_GIT = 'This folder\'s .git entry is a fifo, which Cortex does not review. Use a normal Git directory, a separate Git directory, or a registered linked worktree.';
const ODD_GIT = 'This folder\'s .git entry is not a Git directory or a gitfile, which Cortex does not review. Use a normal Git directory, a separate Git directory, or a registered linked worktree.';
const BROKEN_WORKTREE = 'This separate Git directory sets core.worktree to a path Cortex cannot resolve. Cortex will not review it. Point core.worktree at this work tree, or unset it, and review the folder again.';

// Git parses quotes and inline comments. A hand-written scan does not.
async function configuredWorktree(gitDir) {
  const git = runGit(gitDir, { ...gitEnv(), GIT_NO_LAZY_FETCH: '1' });
  const value = await git(['config', '--file', join(gitDir, 'config'), '--no-includes', '--get', 'core.worktree'], { accepts: [0, 1] });
  if (value === null) return { error: true };
  const raw = value.trim();
  if (!raw) return { path: null };
  try { return { path: await realpath(isAbsolute(raw) ? raw : resolve(gitDir, raw)) }; }
  catch { return { missing: true }; }
}

async function objectsInside(common) {
  try {
    const commonReal = await realpath(common);
    const objects = join(commonReal, 'objects');
    if (!(await lstat(objects)).isDirectory()) return null;
    const objectsReal = await realpath(objects);
    return objectsReal.startsWith(commonReal + sep) ? objectsReal : null;
  } catch {
    return null;
  }
}

async function objectsOf(gitDir) {
  const text = await readBounded(join(gitDir, 'commondir'), 16_384);
  const relative = text?.split('\n', 1)[0]?.replace(/\r$/, '').trim();
  const common = relative ? await realpath(resolve(gitDir, relative)) : await realpath(gitDir);
  return objectsInside(common);
}

// Objects are used only when this directory is the work tree of its Git directory:
// the parent of a normal .git directory, core.worktree, a linked worktree gitdir file,
// or a plain separate Git directory that is not another folder's .git.
async function ownedObjects(dir, dot, stat) {
  const root = await realpath(dir);
  if (stat.isDirectory()) return objectsInside(dot);
  if (stat.isFIFO()) return refused(FIFO_GIT);
  let gitDir;
  if (stat.isSymbolicLink()) {
    try { gitDir = await realpath(dot); }
    catch { return null; }
  } else if (stat.isFile()) {
    const line = (await readBounded(dot, 16_384))?.split('\n', 1)[0]?.replace(/\r$/, '');
    if (!line?.startsWith(GITDIR_PREFIX)) return null;
    const named = line.slice(GITDIR_PREFIX.length).trim();
    if (!named) return null;
    try { gitDir = await realpath(resolve(root, named)); }
    catch { return null; }
  } else return refused(ODD_GIT);
  try { if (!(await lstat(gitDir)).isDirectory()) return null; }
  catch { return null; }
  const back = (await readBounded(join(gitDir, 'gitdir'), 16_384))?.split('\n', 1)[0]?.replace(/\r$/, '').trim();
  if (back) {
    try {
      if (await realpath(resolve(gitDir, back)) === await realpath(dot)) return objectsOf(gitDir);
    } catch { /* The back-pointer is not usable, so try the other bindings. */ }
  }
  const worktree = await configuredWorktree(gitDir);
  if (worktree.error) return null;
  if (worktree.path === root) return objectsOf(gitDir);
  if (worktree.missing) return refused(BROKEN_WORKTREE);
  if (worktree.path) return null;
  if (basename(gitDir) === '.git' && dirname(gitDir) !== root) return null;
  return objectsOf(gitDir);
}

async function findWorktreeObjects(cwd) {
  let dir = await realpath(cwd);
  for (;;) {
    const dot = join(dir, '.git');
    let stat;
    try { stat = await lstat(dot); }
    catch (error) {
      if (error.code !== 'ENOENT') return null;
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
      continue;
    }
    // A .git entry that does not belong to this directory hides any parent repository.
    return ownedObjects(dir, dot, stat);
  }
}

// One `ls-files -v --stage` record is `TAG SPACE mode SPACE hash SPACE stage TAB path NUL`.
// The tag and the stage come from that same record, so a flag cannot be applied to another snapshot.
function parseCombinedIndex(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  const records = [];
  let start = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i !== buf.length && buf[i] !== 0) continue;
    const entry = buf.subarray(start, i);
    start = i + 1;
    if (!entry.length) continue;
    if (entry.length < 4 || entry[1] !== 0x20) return null;
    const tag = entry[0];
    const letter = (tag >= 0x41 && tag <= 0x5a) || (tag >= 0x61 && tag <= 0x7a) || tag === 0x3f;
    if (!letter) return null;
    const info = entry.subarray(2);
    const tab = info.indexOf(0x09);
    if (tab <= 0) return null;
    const path = info.subarray(tab + 1);
    if (!path.length) return null;
    records.push({ tag, info: Buffer.concat([info, Buffer.from([0])]), path });
  }
  return records;
}

async function readCombinedIndex(git) {
  for (const flag of ['-v', '-t']) {
    const buf = await git(['ls-files', flag, '--stage', '-z', '--full-name', '--', ':/'], { encoding: 'buffer' });
    if (buf === null) continue;
    const parsed = parseCombinedIndex(buf);
    if (parsed) return parsed;
  }
  return null;
}

function skipPaths(records) {
  const paths = [];
  const seen = new Set();
  for (const record of records) {
    if (record.tag !== 0x53 && record.tag !== 0x73) continue;
    const key = record.path.toString('latin1');
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push(record.path);
  }
  return paths;
}

export async function reviewGit(cwd, compare) {
  let owned;
  try { owned = await findWorktreeObjects(cwd); }
  catch { return null; }
  if (!owned) return null;
  if (owned.refusal) return { git: false, branch: null, summary: owned.refusal, files: [], patch: '', truncated: false };
  const env = { ...gitEnv(), GIT_NO_LAZY_FETCH: '1' };
  const metadata = runGit(cwd, env);
  const inside = await metadata(['rev-parse', '--is-inside-work-tree']);
  if (inside?.trim() !== 'true') return null;
  const [root, objects, format, head, branchName, others] = await Promise.all([
    metadata(['rev-parse', '--show-toplevel']),
    metadata(['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
    metadata(['rev-parse', '--show-object-format']),
    metadata(['rev-parse', '--verify', '-q', 'HEAD']),
    metadata(['branch', '--show-current']),
    metadata(['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const indexRecords = await readCombinedIndex(metadata);
  const branch = branchName?.trim() || null;
  const incomplete = () => compare({ branch, git: async () => null, others });
  const objectFormat = format?.trim();
  let reported = null;
  try { if (objects) reported = await realpath(objects.replace(/\n$/, '')); }
  catch { reported = null; }
  if (reported !== owned) return null;
  if (!root || !['sha1', 'sha256'].includes(objectFormat) || !indexRecords) return incomplete();
  const entries = Buffer.concat(indexRecords.map((record) => record.info));

  const directory = await mkdtemp(join(tmpdir(), 'cortex-review-')).catch(() => null);
  if (!directory) return incomplete();
  try {
    const init = runGit(directory, env);
    // Index paths from ls-files --full-name are relative to the repository root.
    // Mark them there, then diff with the session directory so --relative stays in that folder.
    const worktree = root.replace(/\n$/, '');
    const privateEnv = {
      ...env, GIT_DIR: directory, GIT_WORK_TREE: worktree,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(owned),
    };
    const atRoot = runGit(worktree, privateEnv);
    const atSession = runGit(cwd, privateEnv);
    const initialized = await init(['init', '--bare', '--template=', '--object-format=' + objectFormat, '-q', directory]);
    if (initialized === null) return incomplete();
    // Disabling templates also omits info/ on some Git versions.
    try {
      await mkdir(join(directory, 'info'), { recursive: true, mode: 0o700 });
      await writeFile(join(directory, 'info', 'attributes'), rawAttributes, { mode: 0o600 });
    } catch { return incomplete(); }
    const index = await atRoot(['update-index', '-z', '--index-info'], { input: entries });
    const skipped = skipPaths(indexRecords);
    const marked = skipped.length
      ? await atRoot(['update-index', '--skip-worktree', '-z', '--stdin'], { input: Buffer.concat(skipped.map((path) => Buffer.concat([path, Buffer.from([0])]))) })
      : '';
    const base = head?.trim() || (await atRoot(['hash-object', '-w', '-t', 'tree', '--stdin']))?.trim();
    if (index === null || marked === null || !base) return incomplete();
    return await compare({ branch, base, git: atSession, others });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
