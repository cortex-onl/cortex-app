// Review a working tree through a private Git directory. Only metadata queries run in the
// source repository. The comparison uses source objects and index entries, with our own config.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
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

const WORKTREE = 'This repository\'s core.worktree points outside the work tree that contains this folder. Cortex will not review it. Unset core.worktree, or point it at this work tree, and review the folder again.';
const UNBOUND = 'This folder\'s .git names a separate Git directory that does not record this folder as its work tree. Cortex will not review it. Set core.worktree in that Git directory to this folder (for example git --git-dir=<that directory> config core.worktree <this folder>), then review the folder again.';
const EFFECTIVE = 'Git reports a different work tree or Git directory than the folder Cortex verified. Cortex will not review it. Check the .git entry and core.worktree, then review the folder again.';
const CHANGED = 'Git metadata changed while Cortex was reading this repository. Cortex discarded the review. Review the folder again.';
const LINKED = 'This linked worktree\'s commondir does not match the main repository that lists it under worktrees/. Cortex will not review it. Run git worktree repair in the main repository, or review a folder in the registered checkout.';
const ALTERNATES = 'This repository\'s objects/info/alternates names an object directory outside the repository. Cortex will not review it. Remove that alternates entry so the repository keeps its objects in its own Git directory.';
const ALTERNATES_MISSING = 'This repository\'s objects/info/alternates names an object directory that does not exist. Cortex will not review it. Remove that line, or restore the directory, and review the folder again.';
const OBJECT_LINK = 'This repository\'s object store links to a path outside the repository. Cortex will not review it. Remove the link so every object stays inside the Git directory.';
const FIFO_GIT = 'This folder\'s .git entry is a fifo, which Cortex does not review. Use a normal Git directory, a separate Git directory, or a registered linked worktree.';

class ReviewRefusal extends Error {
  constructor(summary) {
    super(summary);
    this.summary = summary;
  }
}

function inside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

const reviewRefusal = (summary) => ({ git: false, branch: null, summary, files: [], patch: '', truncated: false });

function bound(result, root, gitDir, dot) {
  if (!result || result.refusal) return result;
  return { ...result, root, gitDir, dot };
}

async function pin(path) {
  const stat = await lstat(path, { bigint: true });
  return { path, dev: stat.dev, ino: stat.ino, mode: stat.mode };
}

async function samePins(pins) {
  for (const item of pins) {
    let stat;
    try { stat = await lstat(item.path, { bigint: true }); }
    catch { return false; }
    if (stat.dev !== item.dev || stat.ino !== item.ino || stat.mode !== item.mode) return false;
  }
  return true;
}

// The handle was opened on the verified path. fstat stays on that directory if the path is swapped.
async function directoryHeld(handle, pins, path) {
  const matched = pins.filter((item) => item.path === path);
  if (!matched.length) return false;
  try {
    const current = await handle.stat({ bigint: true });
    const again = await lstat(path, { bigint: true });
    const same = (left, right) => left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
    return same(current, again) && matched.every((item) => same(current, item));
  } catch {
    return false;
  }
}

async function alternatesText(objects) {
  const altPath = join(objects, 'info', 'alternates');
  try {
    const stat = await lstat(altPath);
    if (!stat.isFile()) return { error: true };
  } catch (error) {
    if (error.code === 'ENOENT') return { text: null };
    return { error: true };
  }
  const text = await readBounded(altPath, 1_048_576);
  if (text === null) return { error: true };
  return { text };
}

async function metadataStable(pins, objects, text) {
  if (!(await samePins(pins))) return false;
  const again = await alternatesText(objects);
  return !again.error && again.text === text;
}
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
    const stat = await lstat(objects);
    if (stat.isSymbolicLink()) return refused(OBJECT_LINK);
    if (!stat.isDirectory()) return null;
    const objectsReal = await realpath(objects);
    if (!inside(objectsReal, commonReal)) return refused(OBJECT_LINK);
    return { objects: objectsReal, common: commonReal };
  } catch {
    return null;
  }
}

async function objectsOf(gitDir, dot) {
  const text = await readBounded(join(gitDir, 'commondir'), 16_384);
  const relative = text?.split('\n', 1)[0]?.replace(/\r$/, '').trim();
  if (!relative) return objectsInside(gitDir);
  let common;
  try { common = await realpath(resolve(gitDir, relative)); }
  catch { return refused(LINKED); }
  const entry = join(common, 'worktrees', basename(gitDir));
  let stat;
  try { stat = await lstat(entry); }
  catch { return refused(LINKED); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return refused(LINKED);
  try {
    if (await realpath(entry) !== gitDir) return refused(LINKED);
  } catch { return refused(LINKED); }
  const back = (await readBounded(join(entry, 'gitdir'), 16_384))?.split('\n', 1)[0]?.replace(/\r$/, '').trim();
  if (!back) return refused(LINKED);
  try {
    if (await realpath(resolve(entry, back)) !== await realpath(dot)) return refused(LINKED);
  } catch { return refused(LINKED); }
  return objectsInside(common);
}

// Objects are used only when this directory is the work tree of its Git directory:
// the parent of a normal .git directory, core.worktree naming this folder, or a
// linked worktree gitdir file. A separate Git directory with no such record is
// refused by name, unless it is another folder's .git directory.
async function ownedObjects(dir, dot, stat) {
  const root = await realpath(dir);
  if (stat.isDirectory()) {
    const gitDir = await realpath(dot);
    const worktree = await configuredWorktree(gitDir);
    if (worktree.error) return null;
    if (worktree.missing || (worktree.path && worktree.path !== root)) return refused(WORKTREE);
    return bound(await objectsInside(gitDir), root, gitDir, dot);
  }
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
  // Only a linked worktree's directory (one with commondir, checked against its registration in objectsOf) binds
  // by back-reference; a standalone directory needs core.worktree (site round 18 codex F7).
  const linked = Boolean((await readBounded(join(gitDir, 'commondir'), 16_384))?.trim());
  if (back && linked) {
    try {
      if (await realpath(resolve(gitDir, back)) === await realpath(dot)) return bound(await objectsOf(gitDir, dot), root, gitDir, dot);
    } catch { /* The back-pointer is not usable, so try the other bindings. */ }
  }
  const worktree = await configuredWorktree(gitDir);
  if (worktree.error) return null;
  if (worktree.path === root) return bound(await objectsOf(gitDir, dot), root, gitDir, dot);
  if (worktree.missing) return refused(BROKEN_WORKTREE);
  if (worktree.path) return refused(WORKTREE);
  if (basename(gitDir) === '.git' && dirname(gitDir) !== root) return null;
  return refused(UNBOUND);
}

async function findWorktreeObjects(cwd) {
  let dir = await realpath(cwd);
  const session = dir;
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
    const owned = await ownedObjects(dir, dot, stat);
    if (!owned || owned.refusal) return owned;
    return { ...owned, session };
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

function parseAlternateLines(text) {
  const lines = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line) continue;
    if (line.length >= 2 && line.startsWith('"') && line.endsWith('"')) {
      lines.push(line.slice(1, -1).replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
    } else lines.push(line);
  }
  return lines;
}

async function collectObjectDirs(objectsReal, commonReal) {
  const dirs = [];
  const seen = new Set();
  async function add(dir) {
    let real;
    try { real = await realpath(dir); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return refused(ALTERNATES_MISSING);
      return refused(ALTERNATES);
    }
    if (seen.has(real)) return null;
    seen.add(real);
    if (!inside(real, commonReal)) return refused(ALTERNATES);
    const altPath = join(real, 'info', 'alternates');
    let stat;
    try { stat = await lstat(altPath); }
    catch (error) {
      if (error.code !== 'ENOENT') return refused(ALTERNATES);
      dirs.push(real);
      return null;
    }
    if (!stat.isFile()) return refused(ALTERNATES);
    const text = await readBounded(altPath, 1_048_576);
    if (text === null) return refused(ALTERNATES);
    dirs.push(real);
    for (const line of parseAlternateLines(text)) {
      const nested = await add(isAbsolute(line) ? line : resolve(real, line));
      if (nested?.refusal) return nested;
    }
    return null;
  }
  const failed = await add(objectsReal);
  if (failed?.refusal) return failed;
  return { dirs };
}

async function placeFile(src, dest) {
  try { await link(src, dest); }
  catch (error) {
    if (error.code === 'EEXIST') return;
    if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    await copyFile(src, dest, constants.COPYFILE_FICLONE);
  }
}

async function copyEntry(src, dest, bound) {
  const stat = await lstat(src);
  if (stat.isSymbolicLink()) {
    const real = await realpath(src);
    if (!inside(real, bound)) throw new ReviewRefusal(OBJECT_LINK);
    const target = await lstat(real);
    if (target.isDirectory()) return copyObjectTree(real, dest, bound, false);
    return placeFile(real, dest);
  }
  if (stat.isDirectory()) {
    await mkdir(dest, { recursive: true, mode: 0o700 });
    for (const name of await readdir(src)) await copyEntry(join(src, name), join(dest, name), bound);
    return;
  }
  if (!stat.isFile()) throw new ReviewRefusal(OBJECT_LINK);
  await placeFile(src, dest);
}

async function copyInfo(src, dest, bound) {
  let stat;
  try { stat = await lstat(src); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (stat.isSymbolicLink()) {
    const real = await realpath(src);
    if (!inside(real, bound)) throw new ReviewRefusal(OBJECT_LINK);
    return copyInfo(real, dest, bound);
  }
  if (!stat.isDirectory()) return;
  await mkdir(dest, { recursive: true, mode: 0o700 });
  for (const name of await readdir(src)) {
    if (name === 'alternates' || name === 'http-alternates') continue;
    await copyEntry(join(src, name), join(dest, name), bound);
  }
}

async function copyObjectTree(src, dest, bound, isRoot) {
  await mkdir(dest, { recursive: true, mode: 0o700 });
  for (const name of await readdir(src)) {
    if (isRoot && name === 'info') {
      await copyInfo(join(src, name), join(dest, name), bound);
      continue;
    }
    await copyEntry(join(src, name), join(dest, name), bound);
  }
}

async function snapshotObjects(dirs, dest, bound) {
  await mkdir(dest, { recursive: true, mode: 0o700 });
  for (const dir of dirs) await copyObjectTree(dir, dest, bound, true);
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
  if (owned.refusal) return reviewRefusal(owned.refusal);
  const collected = await collectObjectDirs(owned.objects, owned.common);
  if (collected.refusal) return reviewRefusal(collected.refusal);
  let pins;
  let altText;
  try {
    pins = [];
    for (const path of [owned.dot, owned.gitDir, owned.common, owned.objects, owned.root, owned.session]) {
      pins.push(await pin(path));
    }
    const alt = await alternatesText(owned.objects);
    if (alt.error) return reviewRefusal(CHANGED);
    altText = alt.text;
  } catch { return reviewRefusal(CHANGED); }
  const env = { ...gitEnv(), GIT_NO_LAZY_FETCH: '1', GIT_ALTERNATE_OBJECT_DIRECTORIES: '' };
  const discover = runGit(owned.session, env);
  const [inside, top, gitDirText] = await Promise.all([
    discover(['rev-parse', '--is-inside-work-tree']),
    discover(['rev-parse', '--show-toplevel']),
    discover(['rev-parse', '--absolute-git-dir']),
  ]);
  let topReal = null;
  let gitReal = null;
  try {
    if (top && gitDirText) {
      topReal = await realpath(top.replace(/\n$/, ''));
      gitReal = await realpath(gitDirText.replace(/\n$/, ''));
    }
  } catch { topReal = null; gitReal = null; }
  if (inside?.trim() !== 'true' || topReal !== owned.root || gitReal !== owned.gitDir) return reviewRefusal(EFFECTIVE);
  const sourceEnv = { ...env, GIT_DIR: owned.gitDir, GIT_WORK_TREE: owned.root };
  const metadata = runGit(owned.session, sourceEnv);
  const sourceRoot = runGit(owned.root, sourceEnv);
  const [objects, format, head, branchName, others] = await Promise.all([
    sourceRoot(['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
    sourceRoot(['rev-parse', '--show-object-format']),
    sourceRoot(['rev-parse', '--verify', '-q', 'HEAD']),
    sourceRoot(['branch', '--show-current']),
    metadata(['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const indexRecords = await readCombinedIndex(sourceRoot);
  const branch = branchName?.trim() || null;
  const incomplete = () => compare({ branch, git: async () => null, others });
  const objectFormat = format?.trim();
  let reported = null;
  try { if (objects) reported = await realpath(objects.replace(/\n$/, '')); }
  catch { reported = null; }
  if (reported !== owned.objects) return null;
  if (!['sha1', 'sha256'].includes(objectFormat) || !indexRecords) return incomplete();
  if (!(await metadataStable(pins, owned.objects, altText))) return reviewRefusal(CHANGED);
  const entries = Buffer.concat(indexRecords.map((record) => record.info));

  const directory = await mkdtemp(join(tmpdir(), 'cortex-review-')).catch(() => null);
  if (!directory) return incomplete();
  let sessionHandle;
  let rootHandle;
  try {
    const init = runGit(directory, env);
    // Index paths from ls-files --full-name are relative to the repository root.
    // Mark them there, then diff with the session directory so --relative stays in that folder.
    const privateEnv = {
      ...env, GIT_DIR: directory, GIT_WORK_TREE: owned.root,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '',
    };
    const atRoot = runGit(owned.root, privateEnv);
    const atSession = runGit(owned.session, privateEnv);
    const initialized = await init(['init', '--bare', '--template=', '--object-format=' + objectFormat, '-q', directory]);
    if (initialized === null) return incomplete();
    await rm(join(directory, 'objects'), { recursive: true, force: true });
    await snapshotObjects(collected.dirs, join(directory, 'objects'), owned.common);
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
    if (!(await metadataStable(pins, owned.objects, altText))) return reviewRefusal(CHANGED);
    // Both paths come from realpath, so a symlink swapped in at the last component is refused.
    const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    try {
      sessionHandle = await open(owned.session, directoryFlags);
      rootHandle = await open(owned.root, directoryFlags);
    } catch { return reviewRefusal(CHANGED); }
    const reviewed = await compare({ branch, base, git: atSession, others, firstCommit: !head?.trim() });
    if (!(await directoryHeld(sessionHandle, pins, owned.session))) return reviewRefusal(CHANGED);
    if (!(await directoryHeld(rootHandle, pins, owned.root))) return reviewRefusal(CHANGED);
    if (!(await metadataStable(pins, owned.objects, altText))) return reviewRefusal(CHANGED);
    return reviewed;
  } catch (error) {
    if (error instanceof ReviewRefusal) return reviewRefusal(error.summary);
    return null;
  } finally {
    if (sessionHandle) await sessionHandle.close().catch(() => {});
    if (rootHandle) await rootHandle.close().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
}
