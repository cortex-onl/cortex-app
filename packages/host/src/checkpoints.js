// All checkpoint Git state lives in a private, per-session repository.
import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { link, mkdir, opendir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkpointChanges } from './changes.js';
import { bindWorkspace, directoryIdentity, overlaps, repositoryExcludes, statIfPresent, within } from './checkpoint-workspace.js';
import { clearIntent, readIntent, syncDirectory, workerAlive, writeIntent } from './checkpoint-journal.js';
import { conflict, planRestore } from './checkpoint-plan.js';
import { ApiError } from './util.js';

const DEFAULT_MAX_FILES = 10_000;
const DEFAULT_MAX_BYTES = 100_000_000;
const DEFAULT_MAX_HISTORY_BYTES = 500_000_000;
const limit = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;
const ref = (turn, at) => `refs/checkpoints/${turn}-${at}`;
const paths = (output) => output.split('\0').filter(Boolean);
const pathInput = (names) => names.map((name) => name + '\0').join('');
const minimalEnv = () => ({
  PATH: (process.env.PATH || '/usr/bin:/bin').split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin',
  LANG: 'C',
});

const gitSettings = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null',
  '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.fsync=committed',
];
const rawAttributes = '* -text -crlf -eol -ident -filter -working-tree-encoding !diff\n';

// The source repository's core.ignorecase, read from its config file alone (no includes, nothing run), so ignore
// rules match there and here alike (site round 18 codex F9). Unset is Git's default, false.
function sourceIgnoreCase(config) {
  return new Promise((done) => {
    execFile('git', ['config', '--no-includes', '--file', config, '--type=bool', '--get', 'core.ignorecase'],
      { env: minimalEnv(), encoding: 'utf8', timeout: 15_000 }, (error, out) => done(!error && out.trim() === 'true'));
  });
}

function shadowGit(directory, { cwd = directory, workTree, index = join(directory, 'index'), objects, settings = [] } = {}) {
  const env = {
    ...minimalEnv(), GIT_DIR: directory, GIT_INDEX_FILE: index,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Cortex', GIT_AUTHOR_EMAIL: 'checkpoint@localhost',
    GIT_COMMITTER_NAME: 'Cortex', GIT_COMMITTER_EMAIL: 'checkpoint@localhost',
  };
  if (workTree) env.GIT_WORK_TREE = workTree;
  if (objects) {
    env.GIT_OBJECT_DIRECTORY = objects;
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(join(directory, 'objects'));
  }
  return (args, { input, accepts = [0] } = {}) => new Promise((done, reject) => {
    const options = { cwd, env, encoding: 'buffer', timeout: 15_000, maxBuffer: 32 * 1024 * 1024 };
    const child = execFile('git', [...gitSettings, ...settings, ...args], options, (error, output) => {
      if (error?.code === 'ENOENT' && error.syscall === 'spawn git') {
        statIfPresent(cwd).then((directory) => reject(directory ? error : new Skip('The Git command’s folder is missing.')), reject);
        return;
      }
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
  if (error instanceof Skip || error.code === 'profile_workspace_overlap') return error.message;
  if (error.code === 'ENOENT' && error.syscall === 'spawn git') return 'Git is unavailable on this host.';
  if (error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'Git reached the time or output limit.';
  return 'The host could not read the folder or its shadow repository.';
};
const unavailable = (reason) => new ApiError(409, 'checkpoint_unavailable', reason,
  'Check Git, the session folder, the host directory and the configured checkpoint limits.');
const missing = (turn, at) => new ApiError(404, 'checkpoint_not_found', `There is no ${at} checkpoint for ${turn}.`,
  'Call sessions.checkpoints for available checkpoints. A per-turn diff needs both the start and the end.', 'turn');
const busy = () => new ApiError(409, 'turn_in_progress', 'A turn or workspace update is in progress in this folder.',
  'Wait for work in the folder to finish before updating it.');
const recoveryRequired = (session, { saved_as }) => new ApiError(409, 'checkpoint_recovery_required',
  'A restore in this workspace was interrupted.',
  saved_as === undefined ? 'Check the restore journal in the host checkpoint directory before resuming.'
    : `After any restore write has stopped, call sessions.restore for session ${session.id} with turn ${saved_as} and at start.`);

function checkWorkspace(session) {
  try { if (session.checkpoint_workspace && bindWorkspace(session) === session.checkpoint_workspace) return; }
  catch { /* the path may have been removed */ }
  throw new Skip('The session folder moved, was replaced, or has no recorded identity.');
}

function fileName(bytes) {
  const name = bytes.toString('utf8');
  if (!Buffer.from(name).equals(bytes)) throw new Skip('A file name is not valid UTF-8.');
  return name;
}

// Git reports embedded worktrees as single directory entries. Expand their ordinary files
// without consulting their Git metadata, using the shadow to apply the same ignore rules.
async function* nestedFiles(git, cwd, root, rememberIgnored) {
  const directories = [root];
  while (directories.length) {
    const parent = directories.pop();
    const dir = await opendir(join(cwd, parent), { encoding: 'buffer' });
    let pending = [];
    async function* unignored() {
      const ignored = new Set(paths(await git(['check-ignore', '--no-index', '-z', '--stdin'],
        { input: pathInput(pending), accepts: [0, 1] })));
      for (const path of pending) {
        if (ignored.has(path)) { rememberIgnored?.(path); continue; }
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

async function objectFiles(directory, prefix = '') {
  const files = [];
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    const name = join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...await objectFiles(directory, name));
    else if (entry.isFile()) {
      const stat = await statIfPresent(join(directory, name));
      files.push([name, Math.max(Number(stat.size), Number(stat.blocks) * 512)]);
    }
  }
  return files;
}

function treeEntries(rows, modes) {
  const entries = new Map();
  for (const row of rows) {
    const tab = row.indexOf('\t');
    const [gitMode, , oid, size] = row.slice(0, tab).trim().split(/ +/);
    const name = row.slice(tab + 1);
    if (!['100644', '100755', '120000'].includes(gitMode)) throw new Skip('The checkpoint contains an unsupported file type.');
    entries.set(name, { kind: gitMode === '120000' ? 'link' : 'file', oid, mode: modes.get(name), size: Number(size) });
  }
  return entries;
}

export function restoreWorkerArgs(cwd, workspace, stage, moduleUrl = import.meta.url) {
  const input = [cwd, workspace, stage];
  return moduleUrl.startsWith('cortex-sea:')
    ? ['--cortex-checkpoint-restore', ...input]
    : [fileURLToPath(new URL('./checkpoint-restore.js', moduleUrl)), ...input];
}

async function runRestoreWorker(session, stage, plan, ready) {
  let child;
  // Keep launch/exit errors handled while the parent fsyncs the journal.
  const finished = new Promise((done) => {
    child = execFile(process.execPath, restoreWorkerArgs(session.cwd, session.checkpoint_workspace, stage),
      { cwd: session.cwd, env: minimalEnv(), timeout: 60_000 }, (error) => done(error));
  });
  child.stdin.on('error', () => {});
  try {
    if (child.pid) {
      await ready(child.pid);
      child.stdin.end(JSON.stringify(plan));
    }
  } catch (error) {
    child.stdin.destroy();
    await finished;
    throw error;
  }
  const error = await finished;
  if (error) throw error;
}

export class Checkpoints {
  constructor(home, config, emit, assertWorkspace) {
    this.home = resolve(home);
    this.maxFiles = limit(config?.max_files, DEFAULT_MAX_FILES);
    this.maxBytes = limit(config?.max_bytes, DEFAULT_MAX_BYTES);
    this.maxHistoryBytes = limit(config?.max_history_bytes, DEFAULT_MAX_HISTORY_BYTES);
    this.emit = emit;
    this.assertWorkspace = assertWorkspace;
    this.active = new Map();
    this.reserved = new Set();
    this.interrupted = new Map();
    this.reading = new Map();
    this.purging = new Set();
  }

  #directory(session) { return join(this.home, 'checkpoints', session.id + '.git'); }

  register(session) {
    let intent;
    try { intent = readIntent(this.#directory(session)); }
    catch { intent = {}; } // An unreadable journal blocks writes too.
    if (intent) {
      this.interrupted.set(session, intent);
      this.emit(session, 'checkpoint.restore_interrupted', { saved_as: intent.saved_as });
    }
  }

  assertAvailable(session, recovery = false) {
    if ([...this.reserved].some((s) => overlaps(s, session))) throw busy();
    for (const [owner, intent] of this.interrupted) {
      if (overlaps(owner, session) && !(recovery && owner === session && !workerAlive(intent.pid))) {
        throw recoveryRequired(owner, intent);
      }
    }
  }

  reserveWorkspace(session) {
    this.assertAvailable(session);
    this.reserved.add(session);
    return () => this.reserved.delete(session);
  }

  startTurn(session) {
    const window = { shared: false };
    for (const [other, active] of this.active) {
      if (!overlaps(session, other)) continue;
      active.shared = window.shared = true;
    }
    this.active.set(session, window);
  }

  async #storageRoot(session) {
    const { cwd } = session;
    const home = await realpath(this.home);
    const worktree = within(join(home, 'worktrees'), cwd);
    if ((!worktree && overlaps(session, { cwd: home, checkpoint_workspace: directoryIdentity(home) })) ||
        cwd.split(sep).some((part) => part.toLowerCase() === '.git')) {
      throw new Skip('The session folder overlaps host storage or Git metadata.');
    }
    return join(home, 'checkpoints');
  }

  async #init(session) {
    const root = await this.#storageRoot(session);
    const directory = join(root, session.id + '.git');
    for (const path of [root, directory]) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      if (!(await statIfPresent(path))?.isDirectory()) throw new Skip('The shadow repository path is not a private directory.');
    }
    const git = shadowGit(directory);
    if (!await statIfPresent(join(directory, 'HEAD'))) await git(['init', '--bare', '--template=', '-q']);
    await mkdir(join(directory, 'info'), { recursive: true, mode: 0o700 });
    await writeFile(join(directory, 'info', 'attributes'), rawAttributes, { mode: 0o600 });
    return directory;
  }

  #checkBytes(bytes) {
    if (bytes > this.maxBytes) throw new Skip(`The folder exceeds the ${this.maxBytes}-byte checkpoint limit.`);
  }

  async #snapshot(directory, session, turn, at) {
    const { cwd } = session;
    if (this.assertWorkspace) this.assertWorkspace(session);
    checkWorkspace(session);
    const rootMode = Number((await statIfPresent(cwd)).mode & 0o7777n);
    const { root, rules, config } = await repositoryExcludes(cwd);
    const ignoreCase = config ? ['-c', `core.ignorecase=${await sourceIgnoreCase(config)}`] : [];
    await writeFile(join(directory, 'info', 'exclude'), rules || '', { mode: 0o600 });
    const pending = join(directory, 'pending');
    await rm(pending, { recursive: true, force: true });
    await mkdir(pending, { mode: 0o700 });
    try {
      const index = join(directory, 'index');
      const ignoreIndex = join(pending, 'ignore-index');
      const ignoreGit = shadowGit(directory, { cwd, workTree: root, index: ignoreIndex, settings: ignoreCase });
      const checkIgnored = async (names) => names.length ? paths(await ignoreGit(
        ['check-ignore', '--no-index', '-z', '--stdin'], { input: pathInput(names), accepts: [0, 1] })) : [];
      const found = paths(await ignoreGit(['ls-files', '--others', '--exclude-standard', '-z']));
      const ignored = turn < 0 ? paths(await ignoreGit(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])) : [];
      const rememberIgnored = turn < 0 ? (name) => ignored.push(name) : undefined;
      const names = [];
      const checkCount = (count) => {
        if (count > this.maxFiles) throw new Skip(`The folder exceeds the ${this.maxFiles}-file checkpoint limit.`);
      };
      checkCount(found.filter((name) => !name.endsWith('/')).length);
      for (const name of found) {
        if (name.endsWith('/')) {
          for await (const file of nestedFiles(ignoreGit, cwd, name.slice(0, -1), rememberIgnored)) {
            names.push(file);
            checkCount(names.length);
          }
        } else {
          names.push(name);
          checkCount(names.length);
        }
      }
      await guardMetadata(cwd, names);
      const stats = new Map();
      let bytes = 0;
      for (const name of names) {
        const entry = await statIfPresent(join(cwd, name));
        if (!entry || !entry.isFile() && !entry.isSymbolicLink()) throw new Skip('The folder contains an unsupported file type.');
        stats.set(name, entry);
        bytes += Number(entry.size);
        this.#checkBytes(bytes);
        for (let parent = dirname(name); parent !== '.' && !stats.has(parent); parent = dirname(parent)) {
          const dir = await statIfPresent(join(cwd, parent));
          if (!dir?.isDirectory()) throw new Skip('The folder changed while taking a checkpoint.');
          stats.set(parent, dir);
        }
      }

      if (turn < 0 && [...stats.values()].some((entry) => !entry.isSymbolicLink() && entry.mode & 0o7000n)) {
        throw new Skip('A file or directory in the current folder has special permission bits.');
      }
      const staging = join(pending, 'objects');
      await mkdir(staging);
      const git = shadowGit(directory, { cwd, workTree: cwd, index, objects: staging });
      await git(['read-tree', '--empty']);
      if (this.assertWorkspace) this.assertWorkspace(session);
      if (names.length) await git(['update-index', '--add', '-z', '--stdin'], { input: pathInput(names) });
      const tree = (await git(['write-tree'])).trim();
      const rows = paths(await git(['ls-tree', '-rlz', tree]));
      const modes = new Map();
      for (const [name, entry] of stats) {
        if ((entry.isDirectory() || entry.isFile()) && !(entry.mode & 0o7000n)) modes.set(name, Number(entry.mode & 0o777n));
      }
      const entries = treeEntries(rows, modes);
      if (entries.size !== names.length) throw new Skip('The folder changed while taking a checkpoint.');
      bytes = 0;
      for (const [name, entry] of entries) {
        const original = stats.get(name);
        if (!original || original.isSymbolicLink() !== (entry.kind === 'link')) throw new Skip('The folder changed while taking a checkpoint.');
        bytes += entry.size;
        this.#checkBytes(bytes);
      }
      checkWorkspace(session);
      if (this.assertWorkspace) this.assertWorkspace(session);
      const files = names.length;
      const metadata = JSON.stringify({ rootMode, modes: [...modes], ignored, shared: Boolean(this.active.get(session)?.shared) });
      if (Buffer.byteLength(metadata) > 16 * 1024 * 1024) throw new Skip('The checkpoint metadata exceeds its size limit.');
      const sha = (await git(['commit-tree', tree], { input: `${files} ${turn} ${at}\n\n${metadata}\n` })).trim();
      const objects = join(directory, 'objects');
      const retained = new Map(await objectFiles(objects));
      const additions = (await objectFiles(staging)).filter(([name]) => !retained.has(name));
      const total = [...retained.values(), ...additions.map(([, size]) => size)].reduce((sum, size) => sum + size, 0);
      if (total > this.maxHistoryBytes) throw new Skip(`The session exceeds the ${this.maxHistoryBytes}-byte checkpoint history limit.`);
      const fanout = new Set();
      for (const [name] of additions) {
        const parent = dirname(join(objects, name));
        if (!fanout.has(parent)) {
          await mkdir(parent, { recursive: true });
          fanout.add(parent);
        }
        await link(join(staging, name), join(objects, name));
      }
      for (const path of fanout) await syncDirectory(path);
      if (fanout.size) await syncDirectory(objects);
      await shadowGit(directory)(['update-ref', ref(turn, at), sha, '']);
      await syncDirectory(join(directory, 'refs', 'checkpoints'));
      await syncDirectory(join(directory, 'refs'));
      this.emit(session, 'checkpoint.created', { turn, at, sha, files });
      return { sha, rootMode, stats, entries, checkIgnored };
    } finally {
      await rm(pending, { recursive: true, force: true });
    }
  }

  async capture(session, turn, at) {
    try { await this.#snapshot(await this.#init(session), session, turn, at); }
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

  async #history(session, use) {
    if (this.purging.has(session)) throw busy();
    const count = this.reading.get(session) || 0;
    this.reading.set(session, count + 1);
    try {
      const directory = this.#directory(session);
      const git = shadowGit(directory, { index: join(directory, 'read-only-index') });
      if (await statIfPresent(join(directory, 'HEAD'))) return await use(await this.#entries(git), git);
      await this.#storageRoot(session);
      await shadowGit(this.home)(['--version']);
      return await use([], git);
    } finally {
      const remaining = this.reading.get(session) - 1;
      if (remaining) this.reading.set(session, remaining);
      else this.reading.delete(session);
    }
  }

  async list(session) {
    try {
      return await this.#history(session, (checkpoints) => ({ checkpoints, enabled: true, reason: null }));
    } catch (error) {
      return { checkpoints: [], enabled: false, reason: reasonOf(error) };
    }
  }

  async #metadata(git, sha) {
    const body = (await git(['show', '-s', '--format=%b', sha])).trim();
    return body ? JSON.parse(body) : null;
  }

  async changes(session, turn, maxBytes) {
    return this.#history(session, async (checkpoints, git) => {
      const start = checkpoints.find((c) => c.turn === turn && c.at === 'start');
      const end = checkpoints.find((c) => c.turn === turn && c.at === 'end');
      if (!start || !end) throw missing(turn, start ? 'end' : 'start');
      const metadata = await this.#metadata(git, end.sha);
      return checkpointChanges(git, turn, start.sha, end.sha, maxBytes, metadata?.shared);
    }).catch((error) => { throw error instanceof ApiError ? error : unavailable(reasonOf(error)); });
  }

  async purge(session) {
    this.assertAvailable(session);
    if (this.active.has(session) || this.reading.has(session)) throw busy();
    this.purging.add(session);
    this.reserved.add(session);
    try {
      await rm(this.#directory(session), { recursive: true, force: true });
      this.emit(session, 'checkpoint.purged');
      return { purged: true };
    } finally {
      this.purging.delete(session);
      this.reserved.delete(session);
    }
  }

  async restore(session, turn, at) {
    if (this.assertWorkspace) this.assertWorkspace(session);
    const interrupted = this.interrupted.get(session);
    const recovery = Boolean(interrupted && interrupted.saved_as === turn && at === 'start');
    this.assertAvailable(session, recovery);
    if ([...this.active.keys()].some((s) => overlaps(s, session))) throw busy();
    this.reserved.add(session);
    try {
      const listed = await this.list(session);
      if (!listed.enabled) throw unavailable(listed.reason);
      const target = listed.checkpoints.find((c) => c.turn === turn && c.at === at);
      if (!target) throw missing(turn, at);
      // An old signed undo number must not start pointing at a different snapshot after a purge.
      let saved_as;
      do { saved_as = -randomInt(1, 2 ** 48 - 1); }
      while (listed.checkpoints.some((checkpoint) => checkpoint.turn === saved_as));
      const directory = this.#directory(session);
      const git = shadowGit(directory);
      const metadata = await this.#metadata(git, target.sha);
      if (!metadata) throw unavailable('This checkpoint predates recorded file permissions. Choose a newer checkpoint.');
      let saved;
      try {
        checkWorkspace(session);
        await this.#init(session);
        saved = await this.#snapshot(directory, session, saved_as, 'start');
      } catch (error) {
        const reason = reasonOf(error);
        this.emit(session, 'checkpoint.skipped', { turn: saved_as, reason });
        throw unavailable(reason);
      }

      const modes = new Map(metadata.modes);
      const entries = treeEntries(paths(await git(['ls-tree', '-rlz', target.sha])), modes);
      for (const [name, entry] of entries) {
        if (entry.kind === 'file' && entry.mode === undefined) throw unavailable('The checkpoint contains a file with special permission bits.');
        for (let parent = dirname(name); parent !== '.' && !entries.has(parent); parent = dirname(parent)) {
          if (!modes.has(parent)) throw unavailable('The checkpoint contains a directory with special permission bits.');
          entries.set(parent, { kind: 'dir', mode: modes.get(parent) });
        }
      }
      const checkout = ['read-tree', '-m', '-u', '--no-recurse-submodules'];
      let plan;
      try {
        checkWorkspace(session);
        if (saved.rootMode !== metadata.rootMode) throw conflict();
        plan = await planRestore(session.cwd, saved, { entries, ignored: metadata.ignored }, saved.checkIgnored);
        await shadowGit(directory, { cwd: session.cwd, workTree: session.cwd })([
          ...checkout, '--dry-run', saved.sha, target.sha,
        ]);
      } catch { throw conflict(); }

      const stage = join(directory, 'restore-stage');
      await rm(stage, { recursive: true, force: true });
      await mkdir(stage, { mode: 0o700 });
      try {
        const files = join(stage, 'files');
        await mkdir(files, { mode: 0o700 });
        const load = shadowGit(directory, { cwd: files, workTree: files, index: join(stage, 'index') });
        await load(['read-tree', target.sha]);
        await load(['checkout-index', '--all', `--prefix=${files}/`]);
        checkWorkspace(session);
        if (this.assertWorkspace) this.assertWorkspace(session);
        const intent = { turn, at, saved_as: interrupted?.saved_as ?? saved_as };
        await runRestoreWorker(session, files, { plan, rootMode: metadata.rootMode }, async (pid) => {
          const record = { ...intent, pid };
          this.interrupted.set(session, record);
          await writeIntent(directory, record);
        });
        await clearIntent(directory);
        this.interrupted.delete(session);
      } catch (error) {
        const intent = this.interrupted.get(session);
        if (!intent && error instanceof ApiError) throw error;
        if (!intent && error instanceof Skip) throw unavailable(error.message);
        if (intent) this.emit(session, 'checkpoint.restore_interrupted', { saved_as: intent.saved_as });
        throw new ApiError(500, 'checkpoint_restore_failed', 'The host could not finish restoring the folder.',
          `Check that the original folder is accessible. Its pre-restore checkpoint is ${intent?.saved_as ?? saved_as} at start.`);
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
      const result = { turn, at, sha: target.sha, saved_as };
      this.emit(session, 'checkpoint.restored', result);
      return result;
    } finally { this.reserved.delete(session); }
  }
}
