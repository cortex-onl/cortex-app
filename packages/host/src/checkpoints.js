// All checkpoint Git state lives in a private, per-session repository.
import { execFile } from 'node:child_process';
import { lstat, mkdir, opendir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkpointChanges } from './changes.js';
import { ApiError } from './util.js';

const DEFAULT_MAX_FILES = 10_000;
const DEFAULT_MAX_BYTES = 100_000_000;
const limit = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;
const ref = (turn, at) => `refs/checkpoints/${turn}-${at}`;
const paths = (output) => output.split('\0').filter(Boolean);
const pathInput = (names) => names.map((name) => name + '\0').join('');
const within = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};
const overlaps = (a, b) => within(a, b) || within(b, a);

const gitSettings = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null',
  '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
];
const rawAttributes = '* -text -crlf -eol -ident -filter -working-tree-encoding\n';

function shadowGit(directory, cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {
    GIT_DIR: directory, GIT_WORK_TREE: cwd, GIT_INDEX_FILE: join(directory, 'index'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Cortex', GIT_AUTHOR_EMAIL: 'checkpoint@localhost',
    GIT_COMMITTER_NAME: 'Cortex', GIT_COMMITTER_EMAIL: 'checkpoint@localhost',
  });
  return (args, { input, accepts = [0], init = false } = {}) => new Promise((done, reject) => {
    const options = { cwd, env, encoding: 'buffer', timeout: 15_000, maxBuffer: 32 * 1024 * 1024 };
    if (init) {
      // Git forbids a work tree for init --bare. Initialize from inside the shadow itself.
      options.cwd = directory;
      options.env = { ...env };
      delete options.env.GIT_WORK_TREE;
    }
    const child = execFile('git', [...gitSettings, ...args], options, (error, output) => {
      if (error && !accepts.includes(error.code)) return reject(error);
      const decoded = output.toString('utf8');
      if (args.includes('-z') && !Buffer.from(decoded).equals(output)) {
        return reject(new Skip('A file name is not valid UTF-8.'));
      }
      done(decoded);
    });
    child.stdin.on('error', () => {}); // Git may finish before consuming all input. Use its exit status.
    child.stdin.end(input);
  });
}

class Skip extends Error {}
const reasonOf = (error) => {
  if (error instanceof Skip) return error.message;
  if (error.code === 'ENOENT' && error.syscall === 'spawn git') return 'Git is unavailable on this host.';
  if (error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'Git reached the time or output limit.';
  return 'The host could not read the folder or its shadow repository.';
};
const unavailable = (reason) => new ApiError(409, 'checkpoint_unavailable', reason,
  'Check Git, the session folder, the host directory and the configured checkpoint limits.');
const missing = (turn, at) => new ApiError(404, 'checkpoint_not_found', `There is no ${at} checkpoint for ${turn}.`,
  'Call sessions.checkpoints for available checkpoints. A per-turn diff needs both the start and the end.', 'turn');
const conflict = () => new ApiError(409, 'checkpoint_conflict',
  'Restore would overwrite an ignored or untracked path, or the folder changed during preparation.',
  'Keep the conflicting files in a separate folder or choose another checkpoint, then try again.');

async function statIfPresent(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function checkWorkspace(cwd) {
  if (await realpath(cwd) !== cwd || !(await lstat(cwd)).isDirectory()) {
    throw new Skip('The session folder moved or was replaced.');
  }
}

function fileName(bytes) {
  const name = bytes.toString('utf8');
  if (!Buffer.from(name).equals(bytes)) throw new Skip('A file name is not valid UTF-8.');
  return name;
}

// Git reports embedded worktrees as single directory entries. Expand their ordinary files
// without consulting their Git metadata, using the shadow to apply the same ignore rules.
async function* nestedFiles(git, cwd, root) {
  const directories = [root];
  while (directories.length) {
    const parent = directories.pop();
    const dir = await opendir(join(cwd, parent), { encoding: 'buffer' });
    let pending = [];
    async function* unignored() {
      const ignored = new Set(paths(await git(['check-ignore', '--no-index', '-z', '--stdin'],
        { input: pathInput(pending), accepts: [0, 1] })));
      for (const path of pending) {
        if (ignored.has(path)) continue;
        if (path.endsWith('/')) directories.push(path.slice(0, -1));
        else yield path;
      }
    }
    for await (const entry of dir) {
      const name = fileName(entry.name);
      if (name.toLowerCase() === '.git') continue;
      pending.push(`${parent}/${name}${entry.isDirectory() ? '/' : ''}`);
      if (pending.length === 256) {
        yield* unignored();
        pending = [];
      }
    }
    if (pending.length) yield* unignored();
  }
}

async function guardMetadata(cwd, names) {
  // Bare and separately located Git directories can have names other than .git.
  const checked = new Set();
  for (const name of names) {
    let directory = dirname(name);
    while (!checked.has(directory)) {
      checked.add(directory);
      const path = join(cwd, directory);
      if ((await statIfPresent(join(path, 'HEAD')))?.isFile() &&
          ((await statIfPresent(join(path, 'objects')))?.isDirectory() ||
           (await statIfPresent(join(path, 'commondir')))?.isFile())) {
        throw new Skip('The folder contains Git metadata outside a .git entry.');
      }
      directory = dirname(directory);
    }
  }
}

async function checkReplaceDirectory(cwd, name, current) {
  for await (const entry of await opendir(join(cwd, name), { encoding: 'buffer' })) {
    const part = fileName(entry.name);
    const child = `${name}/${part}`;
    if (part.toLowerCase() === '.git') throw conflict();
    if (entry.isDirectory()) await checkReplaceDirectory(cwd, child, current);
    else if (!current.has(child)) throw conflict();
  }
}

async function checkNewPaths(git, cwd, current, target, saving) {
  const added = paths(await git(['diff-tree', '--no-commit-id', '-r', '--diff-filter=A', '--name-only', '-z', saving, target]));
  const directories = new Set();
  for (const name of added) {
    const parts = name.split('/');
    let path = '';
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      if (directories.has(path)) continue;
      // Git removes a captured file or symlink before creating a directory at that path.
      if (current.has(path)) break;
      const entry = await statIfPresent(join(cwd, path));
      if (!entry) break;
      if (!entry.isDirectory()) throw conflict();
      if (path === name) await checkReplaceDirectory(cwd, path, current);
      else directories.add(path);
    }
  }
}

export class Checkpoints {
  constructor(home, config, emit) {
    this.home = resolve(home);
    this.maxFiles = limit(config?.max_files, DEFAULT_MAX_FILES);
    this.maxBytes = limit(config?.max_bytes, DEFAULT_MAX_BYTES);
    this.emit = emit;
    this.opening = new Map();
    this.active = new Set();
    this.restoring = new Set();
  }

  isRestoring(session) { return [...this.restoring].some((s) => overlaps(s.cwd, session.cwd)); }

  async #open(session) {
    if (this.opening.has(session.id)) return this.opening.get(session.id);
    const setup = this.#init(session);
    this.opening.set(session.id, setup);
    try { return await setup; }
    catch (error) { this.opening.delete(session.id); throw error; }
  }

  async #init({ id, cwd }) {
    const home = await realpath(this.home);
    const root = join(home, 'checkpoints');
    const hostStorage = within(cwd, home) || (within(home, cwd) && !within(join(home, 'worktrees'), cwd));
    if (hostStorage || cwd.split(sep).some((part) => part.toLowerCase() === '.git')) {
      throw new Skip('The session folder overlaps host storage or Git metadata.');
    }
    await checkWorkspace(cwd);
    const directory = join(root, id + '.git');
    for (const path of [root, directory]) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      if (!(await lstat(path)).isDirectory()) throw new Skip('The shadow repository path is not a private directory.');
    }
    const git = shadowGit(directory, cwd);
    if (!await statIfPresent(join(directory, 'HEAD'))) {
      await mkdir(join(directory, 'info'), { recursive: true, mode: 0o700 });
      await writeFile(join(directory, 'info', 'attributes'), rawAttributes, { mode: 0o600 });
      await git(['init', '--bare', '--template=', '-q'], { init: true });
    }
    return git;
  }

  #checkBytes(bytes) {
    if (bytes > this.maxBytes) throw new Skip(`The folder exceeds the ${this.maxBytes}-byte checkpoint limit.`);
  }

  async #snapshot(git, session, turn, at) {
    await checkWorkspace(session.cwd);
    await git(['read-tree', '--empty']);
    const found = paths(await git(['ls-files', '--others', '--exclude-standard', '-z']));
    const names = [];
    const checkCount = (count) => {
      if (count > this.maxFiles) throw new Skip(`The folder exceeds the ${this.maxFiles}-file checkpoint limit.`);
    };
    checkCount(found.filter((name) => !name.endsWith('/')).length);
    for (const name of found) {
      if (name.endsWith('/')) {
        for await (const file of nestedFiles(git, session.cwd, name.slice(0, -1))) {
          names.push(file);
          checkCount(names.length);
        }
      } else {
        names.push(name);
        checkCount(names.length);
      }
    }
    await guardMetadata(session.cwd, names);
    const current = new Set(names);
    let bytes = 0;
    for (const name of names) {
      const entry = await lstat(join(session.cwd, name));
      if (!entry.isFile() && !entry.isSymbolicLink()) throw new Skip('The folder contains an unsupported file type.');
      bytes += entry.size;
      this.#checkBytes(bytes);
    }

    if (names.length) await git(['update-index', '--add', '-z', '--stdin'], { input: pathInput(names) });
    const tree = (await git(['write-tree'])).trim();
    const rows = paths(await git(['ls-tree', '-rlz', tree]));
    if (rows.length !== names.length) throw new Skip('The folder changed while taking a checkpoint.');
    bytes = 0;
    for (const row of rows) {
      const tab = row.indexOf('\t');
      const [mode, , , size] = row.slice(0, tab).trim().split(/ +/);
      if (!['100644', '100755', '120000'].includes(mode) || !current.has(row.slice(tab + 1))) {
        throw new Skip('The folder changed while taking a checkpoint.');
      }
      bytes += Number(size);
      this.#checkBytes(bytes);
    }
    const files = names.length;
    const sha = (await git(['commit-tree', tree, '-m', `${files} ${turn} ${at}`])).trim();
    await git(['update-ref', ref(turn, at), sha, '']);
    this.emit(session, 'checkpoint.created', { turn, at, sha, files });
    return { sha, current };
  }

  async capture(session, turn, at) {
    try { await this.#snapshot(await this.#open(session), session, turn, at); }
    catch (error) { this.emit(session, 'checkpoint.skipped', { turn, reason: reasonOf(error) }); }
  }

  async #entries(git) {
    const rows = await git(['for-each-ref', '--format=%(refname:strip=2) %(objectname) %(creatordate:iso-strict) %(contents:subject)', 'refs/checkpoints/']);
    return rows.trim().split('\n').filter(Boolean).map((row) => {
      const [name, sha, created_at, files] = row.split(' ');
      const [, turn, at] = /^(-?\d+)-(start|end)$/.exec(name);
      return { turn: Number(turn), at, sha, created_at, files: Number(files) };
    }).sort((a, b) => a.turn - b.turn || (a.at === 'start' ? -1 : 1));
  }

  async list(session) {
    try {
      const checkpoints = await this.#entries(await this.#open(session));
      return { checkpoints, enabled: true, reason: null };
    } catch (error) {
      return { checkpoints: [], enabled: false, reason: reasonOf(error) };
    }
  }

  async changes(session, turn, maxBytes) {
    const { checkpoints, enabled, reason } = await this.list(session);
    if (!enabled) throw unavailable(reason);
    const start = checkpoints.find((c) => c.turn === turn && c.at === 'start');
    const end = checkpoints.find((c) => c.turn === turn && c.at === 'end');
    if (!start || !end) throw missing(turn, start ? 'end' : 'start');
    return checkpointChanges(await this.#open(session), turn, start.sha, end.sha, maxBytes);
  }

  async restore(session, turn, at) {
    if (this.isRestoring(session) || [...this.active].some((s) => overlaps(s.cwd, session.cwd))) {
      throw new ApiError(409, 'turn_in_progress', 'A turn or restore is in progress in this folder.',
        'Wait for work in the folder to finish before restoring a checkpoint.');
    }
    this.restoring.add(session);
    try {
      const listed = await this.list(session);
      if (!listed.enabled) throw unavailable(listed.reason);
      const target = listed.checkpoints.find((c) => c.turn === turn && c.at === at);
      if (!target) throw missing(turn, at);
      const saved_as = Math.min(0, listed.checkpoints[0]?.turn ?? 0) - 1;
      const git = await this.#open(session);
      let saved;
      try { saved = await this.#snapshot(git, session, saved_as, 'start'); }
      catch (error) {
        const reason = reasonOf(error);
        this.emit(session, 'checkpoint.skipped', { turn: saved_as, reason });
        throw unavailable(reason);
      }
      const checkout = ['read-tree', '-m', '-u', '--no-recurse-submodules'];
      try {
        await checkWorkspace(session.cwd);
        await checkNewPaths(git, session.cwd, saved.current, target.sha, saved.sha);
        await git([...checkout, '--dry-run', saved.sha, target.sha]);
      } catch { throw conflict(); }
      try { await git([...checkout, saved.sha, target.sha]); }
      catch {
        throw new ApiError(500, 'checkpoint_restore_failed', 'Git could not finish restoring the folder.',
          `Check the folder permissions and available disk space. Its pre-restore checkpoint is ${saved_as} at start.`);
      }
      const result = { turn, at, sha: target.sha, saved_as };
      this.emit(session, 'checkpoint.restored', result);
      return result;
    } finally {
      this.restoring.delete(session);
    }
  }
}
