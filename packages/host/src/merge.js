// A race build uses a private index for review and a linked worktree for its commit.
// Only a race permission decision can merge that commit into the original checkout.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, copyFile, lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { raceChanges } from './changes.js';
import { ApiError, newId } from './util.js';
import { bindWorkspace, overlaps } from './checkpoint-workspace.js';
import * as worktrees from './worktrees.js';

const LIMIT = 2_000_000;
const SNAPSHOT_LIMIT = 16_000_000;
const oid = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const split = (output) => output.split('\0').filter(Boolean);
const patchFiles = (patch) => patch ? patch.split(/(?=^diff --git )/m) : [];
// Read normal Git identity and ignore rules while keeping host and provider credentials out of Git.
const gitEnv = () => ({
  HOME: homedir(), PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C',
  ...(process.env.XDG_CONFIG_HOME && { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }),
  GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true',
});
const settings = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false',
  '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true', '-c', 'core.ignoreStat=false',
  '-c', 'diff.suppressBlankEmpty=false', '-c', 'submodule.recurse=false', '-c', 'rerere.enabled=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
];

function gitAt(cwd, { config = [], env = {}, guard, common, admin, workTree } = {}) {
  const location = [];
  if (admin) location.push('--git-dir=' + admin);
  if (workTree) location.push('--work-tree=' + workTree);
  const gitContext = common ? { GIT_COMMON_DIR: common } : {};
  return async (args, { input, accepts = [], env: commandEnv = {} } = {}) => {
    await guard?.();
    return new Promise((done, reject) => {
      const child = execFile('git', ['--no-pager', '-C', cwd, ...location, ...settings, ...config, ...args],
        { env: { ...gitEnv(), ...gitContext, ...env, ...commandEnv }, encoding: 'buffer', timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 }, (error, output) => {
          if (error && !accepts.includes(error.code)) return reject(error);
          const decoded = output.toString('utf8');
          if (!Buffer.from(decoded).equals(output)) return reject(new ApiError(409, 'race_patch_encoding',
            'A racer patch contains text that is not valid UTF-8.',
            'Convert that file to UTF-8 or mark it binary before comparing the race.'));
          done(decoded);
        });
      child.stdin.on('error', () => {}); // The exit status also covers Git closing stdin early.
      child.stdin.end(input);
    });
  };
}

async function gitConfig(git) {
  // Git can run configured helpers during status, add, worktree creation and merge.
  const keys = split(await git(['config', '--includes', '-z', '--name-only', '--get-regexp',
    '^(filter\..*\.(clean|smudge|process|required)|merge\..*\.driver)$'], { accepts: [1] }));
  const config = [];
  for (const key of new Set(keys)) {
    if (key.includes('=')) throw new Error('Git helper name contains an equals sign.');
    const value = key.startsWith('merge.') || key.endsWith('.required') ? 'false' : '';
    config.push('-c', `${key}=${value}`);
  }
  return config;
}

const unavailable = () => new ApiError(409, 'race_changes_unavailable', 'The race base or an independent racer worktree is unavailable.',
  'Use a race in edits or full with its original Git worktrees.');
const gitFailed = () => new ApiError(409, 'race_merge_failed', 'Git could not prepare the race merge.',
  'Check the repository, file sizes and Git configuration, then try again.');
const invalidPick = (message) => new ApiError(400, 'bad_field', message, 'Use racer session ids and paths from races.compare.', 'pick');
const busy = () => new ApiError(409, 'race_merge_busy', 'The race has a build or approval in progress.', 'Wait for it to finish or answer the pending approval.');
const recoveryPending = () => new ApiError(409, 'race_merge_busy', 'The host could not finish recovering this race merge.',
  'Finish any Git operations in the repository and retry the race request.');
const stale = () => new ApiError(409, 'race_merge_changed', 'The built branch or target checkout changed.',
  'Review the current race and checkout before requesting approval again.');
const dirty = () => new ApiError(409, 'checkout_dirty', 'The checkout has uncommitted changes or a Git operation in progress.',
  'Commit or stash changes and finish any Git operation, then request approval again.');

const checkoutConflict = (message = 'Git could not merge the race branch into the checkout.') =>
  new ApiError(409, 'checkout_merge_failed', message, 'Check for conflicting changes or ignored files in the way, then request approval again.');

function parentPaths(path) {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

async function protectIgnored(git, files) {
  const folding = (await git(['config', '--bool', 'core.ignorecase'], { accepts: [1] })).trim() === 'true';
  const normalize = (path) => folding ? path.normalize('NFC').toLowerCase() : path;
  const paths = files.map(normalize);
  const changed = new Set(paths);
  const parents = new Set(paths.flatMap(parentPaths));
  const ignored = split(await git(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'])).map(normalize);
  if (ignored.some((path) => changed.has(path) || parents.has(path) || parentPaths(path).some((parent) => changed.has(parent)))) {
    throw checkoutConflict('Applying this branch would overwrite an ignored path.');
  }
}

async function gitPath(git, cwd, name) {
  return resolve(cwd, (await git(['rev-parse', '--git-path', name])).replace(/\n$/, ''));
}
// Git records an in-progress merge in the MERGE_HEAD file of the Git directory. Read that file as Git reads a ref
// file (an object name, then the end or whitespace), so a branch or tag named MERGE_HEAD is not taken for a merge.
// The read opens no link, never blocks on a special file and reads only the 65 bytes an object name and its
// delimiter need (HARDEN-U codex r1 F5). A marker that is a link or not a regular file throws, so restart recovery
// keeps its intent.
const MERGE_HEAD_BYTES = 65;
async function mergeHead(git, cwd) {
  let handle;
  try { handle = await open(await gitPath(git, cwd, 'MERGE_HEAD'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  try {
    if (!(await handle.stat()).isFile()) throw new Error('MERGE_HEAD is not a regular file.');
    const bytes = Buffer.alloc(MERGE_HEAD_BYTES);
    const { bytesRead } = await handle.read(bytes, 0, MERGE_HEAD_BYTES, 0);
    // Git reads the file as a C string, so a NUL ends it as the end of the file would.
    const text = bytes.subarray(0, bytesRead).toString('latin1').split('\0')[0];
    return /^([0-9a-f]{40}|[0-9a-f]{64})(?:\s|$)/i.exec(text)?.[1].toLowerCase() ?? '';
  } finally { await handle.close(); }
}
async function exists(path) {
  try { await access(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function checkout(git, cwd) {
  const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  const operation = await Promise.all(['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
    .map(async (name) => exists(await gitPath(git, cwd, name))));
  if (status || operation.includes(true)) throw dirty();
  const ref = (await git(['symbolic-ref', '-q', 'HEAD'], { accepts: [1] })).trim();
  if (!ref.startsWith('refs/heads/')) throw new ApiError(409, 'checkout_detached', 'The checkout has no current branch.',
    'Switch to a branch before requesting approval.');
  return { cwd, branch: ref.slice('refs/heads/'.length), sha: (await git(['rev-parse', '--verify', 'HEAD'])).trim() };
}

async function branchTip(git, branch) {
  return (await git(['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { accepts: [1] })).trim();
}

async function raceRepo(race, hub) {
  const source = await worktrees.repository(race.cwd);
  if (!source || (race.repo && race.repo !== source.repo)) throw unavailable();
  const recorded = hub.must(race.session_ids[0]).worktree_identity;
  if (recorded && (source.repoId !== recorded.repoId || source.commonId !== recorded.commonId ||
      source.sourceAdminId !== recorded.sourceAdminId)) throw unavailable();
  const options = {
    common: source.common, admin: source.sourceAdmin, workTree: source.working ? source.repo : undefined,
    guard: () => worktrees.guardRepository(source),
  };
  const config = await gitConfig(gitAt(source.repo, options));
  return { ...source, git: gitAt(source.repo, { ...options, config }) };
}

async function raceSource(race, hub) {
  if (race.mode === 'ask' || race.worktrees.length !== race.session_ids.length) throw unavailable();
  try {
    const source = await raceRepo(race, hub);
    const common = await gitPath(source.git, source.repo, 'objects');
    const racers = [];
    for (const [i, id] of race.session_ids.entries()) {
      const session = hub.must(id);
      const cwd = race.worktrees[i];
      if (session.cwd !== cwd || await realpath(cwd) !== cwd) throw unavailable();
      let options;
      if (session.worktree_identity) {
        const { tree } = await worktrees.recover({ ...session.worktree, ...session.worktree_identity });
        if (!tree || tree.path !== cwd) throw unavailable();
        options = { common: tree.common, admin: tree.admin, workTree: cwd, guard: () => worktrees.guardCheckout(tree) };
      } else {
        const info = await worktrees.repository(cwd);
        if (!info?.working || info.repo !== cwd) throw unavailable();
        options = { common: info.common, admin: info.sourceAdmin, workTree: cwd, guard: () => worktrees.guardRepository(info) };
      }
      options.config = await gitConfig(gitAt(cwd, options));
      const git = gitAt(cwd, options);
      if ((await git(['rev-parse', '--show-toplevel'])).replace(/\n$/, '') !== cwd ||
          await gitPath(git, cwd, 'objects') !== common) throw unavailable();
      racers.push({ id, cwd, git, options, savedBase: session.worktree?.base,
        originalBranch: `refs/heads/cortex/${race.id}-${i + 1}-${session.agent}` });
    }
    let base = race.base;
    if (!base) {
      // Session worktree records predate race.base and retain their immutable creation commit.
      // Reflogs are only a fallback for still older records.
      const recorded = racers.map(({ savedBase }) => savedBase);
      const bases = recorded[0] && recorded.every((sha) => sha === recorded[0]) ? recorded
        : await Promise.all(racers.map(async ({ git, originalBranch }) => {
          const rows = (await git(['reflog', 'show', '--format=%H%x09%gs', originalBranch])).trimEnd().split('\n');
          const creation = /^([0-9a-f]+)\tbranch: Created from ([0-9a-f]+)$/.exec(rows.at(-1));
          return creation && creation[1] === creation[2] ? creation[1] : null;
        }));
      if (!bases[0] || !bases.every((sha) => sha === bases[0])) throw unavailable();
      base = bases[0];
    }
    if (!oid.test(base) || (await source.git(['cat-file', '-t', base])).trim() !== 'commit') throw unavailable();
    return { ...source, base, racers, common };
  } catch { throw unavailable(); }
}

async function snapshot(parent, { id, cwd, git, options }, { base, common }) {
  const dir = await mkdtemp(join(parent, 'review-'));
  try {
    const index = join(dir, 'index');
    const objects = join(dir, 'objects');
    await mkdir(objects);
    const sourceIndex = await gitPath(git, cwd, 'index');
    await copyFile(sourceIndex, index);
    const branch = (await git(['branch', '--show-current'])).trim() || null;
    const scratch = gitAt(cwd, {
      ...options, env: {
        GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(common),
      },
    });
    // Unmerged index entries should never be silently converted to ordinary file changes.
    if (await scratch(['ls-files', '--unmerged', '-z'])) throw unavailable();
    const changed = split(await scratch(['ls-files', '-m', '-o', '--exclude-standard', '-z']));
    if (changed.length > 10_000) throw new ApiError(409, 'race_snapshot_too_large',
      'A racer has too many changed files to compare safely.', 'Reduce the racer changes, then compare again.');
    let bytes = 0;
    for (const name of changed) {
      const path = resolve(cwd, name);
      const stat = await lstat(path).catch((error) => {
        if (error.code === 'ENOENT') return { size: 0 };
        throw error;
      });
      if (!path.startsWith(cwd + '/') || (bytes += Number(stat.size)) > SNAPSHOT_LIMIT) {
        throw new ApiError(409, 'race_snapshot_too_large',
          'A racer has more than 16 MB of changed file data to snapshot safely.',
          'Reduce the racer changes, then compare again.');
      }
    }
    await scratch(['add', '-A', '--', '.']);
    return { racer: id, ...await raceChanges(scratch, base, branch, LIMIT) };
  } catch (error) {
    throw error instanceof ApiError ? error : unavailable();
  } finally { await rm(dir, { recursive: true, force: true }); }
}

function select(racers, pick) {
  if (!Array.isArray(pick) || !pick.length) throw invalidPick('Pick at least one racer.');
  const paths = new Map(racers.map(({ racer, files }) => [racer, new Set(files.map(({ path }) => path))]));
  const files = new Map();
  for (const entry of pick) {
    const racer = entry?.racer;
    const names = paths.get(racer);
    if (!names || (entry.files !== undefined && (!Array.isArray(entry.files) || entry.files.some((path) => typeof path !== 'string'))))
      throw invalidPick('Each pick needs a racer id and, optionally, a list of file paths.');
    for (const path of entry.files ?? names) {
      if (!names.has(path)) throw invalidPick('A selected file has no changes from that racer.');
      const owner = files.get(path);
      if (owner && owner !== racer) throw new ApiError(409, 'file_picked_twice',
        `"${path}" was picked from two racers.`, 'Select that file from one racer.', 'pick');
      files.set(path, racer);
    }
  }
  if (!files.size) throw invalidPick('The selection has no changes.');
  const patches = [];
  for (const racer of racers) {
    const names = racer.files.map(({ path }) => path);
    const selected = (path) => files.get(path) === racer.racer;
    const chosen = names.filter(selected);
    if (!chosen.length) continue;
    const parts = patchFiles(racer.patch);
    if (racer.truncated || parts.length !== names.length) throw new ApiError(409, 'race_patch_incomplete',
      'A selected racer has an incomplete patch.', 'Reduce the racer changes and compare again.', 'pick');
    patches.push({ files: chosen, text: parts.filter((_, i) => selected(names[i])).join('') });
  }
  return { files, patches };
}

async function applyPatches(git, { files, patches }) {
  try {
    // One invocation lets Git resolve path topology for the selected tree as a whole.
    await git(['apply', '--3way', '--whitespace=nowarn', '-'], { input: patches.map(({ text }) => text).join('') });
  } catch (error) {
    if (error.code !== 1 && error.code !== 128) throw error;
    const unmerged = split(await git(['ls-files', '--unmerged', '-z'])).map((row) => row.slice(row.indexOf('\t') + 1));
    if (unmerged.length) return [...new Set(unmerged)];
    // Git can reject a file/directory collision before it creates unmerged index entries.
    const collisions = new Set();
    for (const { files: names } of patches) {
      for (const name of names) {
        for (const path of files.keys()) {
          if (path.startsWith(name + '/') || name.startsWith(path + '/')) {
            collisions.add(path);
            collisions.add(name);
          }
        }
      }
    }
    if (collisions.size) return [...collisions];
    if (error.code !== 1) throw error;
    return [...files.keys()];
  }
  return [];
}

export class RaceMerges {
  constructor(hub) {
    this.hub = hub;
    this.busy = new Set();
    this.applying = new Set();
    this.ready = this.reconcile();
  }

  async reconcile(races = this.hub.races.values()) {
    for (const race of races) {
      const merge = race.merge;
      if (!merge?.intent && !merge?.permission) continue;
      try {
        const pendingPermission = merge.permission;
        const source = await raceRepo(race, this.hub);
        let recovered = { ...merge };
        let applied;
        if (merge.intent?.kind === 'build') {
          const tree = merge.intent.worktree;
          if (tree) {
            if (await worktrees.branchCheckedOut(source, merge.branch, tree.path)) continue;
            await worktrees.remove(tree, true, merge.branch);
          }
          const tip = await branchTip(source.git, merge.branch);
          if (await worktrees.branchCheckedOut(source, merge.branch)) continue;
          if (tip && tip !== merge.base) await source.git(['update-ref', `refs/heads/${merge.branch}`, merge.base, tip]);
          recovered = { branch: merge.branch, base: merge.base };
        } else if (merge.intent?.kind === 'apply') {
          const { target, merge_sha: mergeSha } = merge.intent;
          if (!source.working || source.repo !== target.cwd || mergeSha !== merge.sha || !oid.test(mergeSha)) throw stale();
          const tip = await branchTip(source.git, target.branch);
          // Any ending Git accepts names the same commit (HARDEN-A grok r1 F1), and only the MERGE_HEAD file counts.
          const inProgress = () => mergeHead(source.git, source.repo);
          if (await inProgress() === mergeSha) {
            if (tip !== target.sha) throw stale();
            if ([...this.hub.checkpoints.active.keys()].some((session) => overlaps(target, session))) throw busy();
            const release = this.hub.checkpoints.reserveWorkspace(target);
            try {
              const ref = (await source.git(['symbolic-ref', '-q', 'HEAD'], { accepts: [1] })).trim();
              const head = (await source.git(['rev-parse', '--verify', 'HEAD'])).trim();
              if (ref !== `refs/heads/${target.branch}` || head !== target.sha) throw stale();
              await source.git(['merge', '--abort']);
            } finally { release(); }
          } else if (tip && tip !== target.sha) {
            const parents = (await source.git(['show', '-s', '--format=%P', tip])).trim().split(' ');
            if (parents.length === 2 && parents[0] === target.sha && parents[1] === mergeSha) {
              applied = tip;
              recovered.applied_sha = tip;
            }
          }
          // The recorded merge is still in progress: keep the intent so a later race write retries.
          if (await inProgress() === mergeSha) throw busy();
          delete recovered.intent;
        }
        delete recovered.permission;
        race.merge = recovered;
        try { this.hub.saveRaces(); }
        catch (error) {
          race.merge = merge;
          throw error;
        }
        if (applied) this.hub.raceEvent(race, 'race.applied', { sha: applied });
        if (pendingPermission) {
          // Before decisions were saved separately, an apply intent was the durable record of Allow.
          const allowed = pendingPermission.decision === 'allow' || merge.intent?.kind === 'apply';
          this.hub.raceEvent(race, 'permission.resolved', {
            id: pendingPermission.id, tool: 'races.apply', decision: allowed ? 'allow' : 'cancelled',
            note: allowed ? pendingPermission.note ?? 'The host restarted after the approval was allowed.'
              : 'The host restarted before this approval was answered.',
          });
        }
      } catch {
        // Keep the durable intent so a later race write can retry recovery.
      }
    }
  }

  async compare(race) {
    return this.exclusive(race, async () => {
      const source = await raceSource(race, this.hub);
      const racers = [];
      for (const racer of source.racers) racers.push(await snapshot(this.hub.store.dir, racer, source));
      const overlaps = [];
      for (const [i, left] of racers.entries()) {
        const paths = new Set(left.files.map(({ path }) => path));
        for (const right of racers.slice(i + 1)) {
          overlaps.push({ racers: [left.racer, right.racer], files: right.files.filter(({ path }) => paths.has(path)).map(({ path }) => path) });
        }
      }
      return { base: source.base, racers, overlaps };
    });
  }

  async exclusive(race, action, { recover = false } = {}) {
    await this.ready;
    if (this.busy.has(race.id) || this.hub.pending(race.id).length) throw busy();
    this.busy.add(race.id);
    try {
      if (recover && (race.merge?.intent || race.merge?.permission)) {
        await this.reconcile([race]);
        if (race.merge?.intent || race.merge?.permission) throw recoveryPending();
      }
      return await action();
    } catch (error) { throw error instanceof ApiError ? error : gitFailed(); }
    finally { this.busy.delete(race.id); }
  }

  merge(race, pick, message) {
    return this.exclusive(race, async () => {
      if (!this.hub.getRace(race.id).done) throw new ApiError(409, 'race_in_progress', 'A racer still has a turn in progress.',
        'Wait for all racers to finish, then compare and merge.');
      if (race.merge?.applied_sha) throw new ApiError(409, 'race_already_applied', 'This race has already been applied.',
        'Start a new race to build more changes.');
      const source = await raceSource(race, this.hub);
      const racers = [];
      for (const racer of source.racers.filter(({ id }) => Array.isArray(pick) && pick.some((entry) => entry?.racer === id))) {
        racers.push(await snapshot(this.hub.store.dir, racer, source));
      }
      const selection = select(racers, pick);
      const branch = `cortex/race-${race.id}`;
      const tip = await branchTip(source.git, branch);
      const expected = race.merge?.sha || race.merge?.base;
      if ((tip || expected) && tip !== expected) throw stale();

      race.merge = { branch, base: source.base, intent: { kind: 'build' } };
      this.hub.saveRaces();
      const planned = await worktrees.prepare(source.repo, this.hub.store.dir, newId('merge'), branch, {
        source, base: tip || source.base, existingBranch: Boolean(tip),
      });
      race.merge.intent.worktree = planned;
      this.hub.saveRaces();
      let registered;
      try {
        const tree = await worktrees.create(planned, (checkout) => {
          registered = checkout;
          race.merge.intent.worktree = checkout;
          this.hub.saveRaces();
        });
        const options = {
          common: tree.common, admin: tree.admin, workTree: tree.path, guard: () => worktrees.guardCheckout(tree),
        };
        const config = await gitConfig(gitAt(tree.path, options));
        const git = gitAt(tree.path, { ...options, config });
        if (tip) {
          if ((await git(['rev-parse', '--verify', 'HEAD'])).trim() !== tip) throw stale();
          await git(['reset', '--hard', source.base]);
        }
        const conflicts = await applyPatches(git, selection);
        if (conflicts.length) {
          race.merge = { branch, base: source.base };
          this.hub.saveRaces();
          return { branch, patch: '', conflicts };
        }
        const diff = await raceChanges(git, source.base, branch, LIMIT);
        if (diff.truncated) throw new ApiError(409, 'race_patch_incomplete', 'The combined patch exceeds the review limit.',
          'Select fewer files and merge again.', 'pick');
        if (diff.files.length !== selection.files.size || diff.files.some(({ path }) => !selection.files.has(path))) throw gitFailed();
        await git(['commit', '--no-gpg-sign', '--no-verify', '--cleanup=verbatim', '-m', message]);
        const sha = (await git(['rev-parse', '--verify', 'HEAD'])).trim();
        const files = diff.files.map(({ path }) => path);
        const pickedRacers = [...new Set(selection.files.values())];
        race.merge = { branch, base: source.base, sha, files, racers: pickedRacers };
        this.hub.raceEvent(race, 'race.merged', { branch, files, racers: pickedRacers });
        return { branch, patch: diff.patch, conflicts: [], sha };
      } finally {
        if (registered) await worktrees.remove(registered, true, branch);
      }
    }, { recover: true });
  }

  requestApply(race, expectedSha) {
    return this.exclusive(race, async () => {
      const merge = race.merge;
      if (!merge?.sha) throw new ApiError(409, 'race_not_merged', 'Build a conflict-free race branch before applying it.',
        'Call races.merge and review its patch first.');
      if (merge.applied_sha) throw new ApiError(409, 'race_already_applied', 'This race has already been applied.',
        'Start a new race to apply more changes.');
      if (expectedSha && expectedSha !== merge.sha) throw stale();
      const source = await raceRepo(race, this.hub);
      if (!source.working) throw new ApiError(409, 'checkout_detached', 'This race has no original working checkout.',
        'Build the branch and review it in a working checkout.');
      if (await branchTip(source.git, merge.branch) !== merge.sha) throw stale();
      const target = await checkout(source.git, source.repo);
      if (await worktrees.repositoryDirty(source)) throw dirty();
      target.checkpoint_workspace = bindWorkspace(target);
      this.hub.checkpoints.assertAvailable(target);
      if (target.branch === merge.branch) throw stale();
      const patch = await source.git(['diff', '--binary', '--full-index', '--no-renames', '--no-color', '--no-ext-diff',
        '--no-textconv', '--unified=3', merge.base, merge.sha, '--']);
      return { permission: this.hub.requestRaceMerge(race, merge, target, patch, () => this.apply(race, merge, target)) };
    }, { recover: true });
  }

  apply(race, merge, target) {
    return this.exclusive(race, async () => {
      if (this.applying.has(target.cwd)) throw busy();
      this.applying.add(target.cwd);
      let release;
      try {
        const { repo, git, working } = await raceRepo(race, this.hub);
        if (!working || repo !== target.cwd || bindWorkspace(target) !== target.checkpoint_workspace) throw stale();
        if ([...this.hub.checkpoints.active.keys()].some((session) => overlaps(target, session))) throw busy();
        release = this.hub.checkpoints.reserveWorkspace(target);
        const current = await checkout(git, repo);
        if (await worktrees.repositoryDirty(await worktrees.repository(repo))) throw dirty();
        if (repo !== target.cwd || current.branch !== target.branch || current.sha !== target.sha ||
            await branchTip(git, merge.branch) !== merge.sha) throw stale();
        await protectIgnored(git, merge.files);
        merge.intent = { kind: 'apply', target: { cwd: target.cwd, branch: target.branch, sha: target.sha }, merge_sha: merge.sha };
        this.hub.saveRaces();
        try {
          // Pin the approved commit. Disable directory renames so additions stay at reviewed paths.
          // Git splits -c at the first equals sign. A branch name can contain one.
          // Disable the union driver's automatic conflict resolution.
          await git(['-c', 'merge.union.driver=false', 'merge', '-s', 'ort', '--no-ff', '--no-edit',
            '--commit', '--no-squash', '--no-autostash', '--no-overwrite-ignore', '--no-gpg-sign',
            '-Xno-renames', '--', merge.sha], { env: {
            GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `branch.${target.branch}.mergeOptions`, GIT_CONFIG_VALUE_0: '',
          } });
        } catch {
          // A marker that cannot be read as a regular file is not this merge's (HARDEN-U codex r1 F5).
          if (await mergeHead(git, repo).catch(() => '') === merge.sha) await git(['merge', '--abort']);
          delete merge.intent;
          this.hub.saveRaces();
          throw checkoutConflict();
        }
        const sha = (await git(['rev-parse', '--verify', 'HEAD'])).trim();
        const applied = await checkout(git, repo);
        const parents = (await git(['show', '-s', '--format=%P', sha])).trim().split(' ');
        if (applied.branch !== target.branch || applied.sha !== sha ||
            parents.length !== 2 || parents[0] !== target.sha || parents[1] !== merge.sha) throw stale();
        merge.applied_sha = sha;
        delete merge.intent;
        this.hub.raceEvent(race, 'race.applied', { sha });
        return sha;
      } finally {
        release?.();
        this.applying.delete(target.cwd);
      }
    });
  }
}
