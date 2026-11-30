// Scoped Git actions use the real checkout and the host user's Git configuration.
import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { committedChanges } from './changes.js';
import { ApiError } from './util.js';

const LOCAL_TIMEOUT = 15_000;
const REMOTE_TIMEOUT = 30_000;
const REVIEW_LIMIT = 100;
const REPOSITORY_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_NAMESPACE',
  'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'];
const splitPaths = (text) => text.split('\0').filter(Boolean);

function run(cwd, bin, args, timeout = LOCAL_TIMEOUT, overrides = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GCM_INTERACTIVE: 'never',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', SSH_ASKPASS_REQUIRE: 'never',
    GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', LC_ALL: 'C', ...overrides };
  for (const name of REPOSITORY_ENV) delete env[name];
  const detached = process.platform !== 'win32';
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { cwd, env, timeout, detached, windowsHide: true,
      killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && detached && child.pid && (error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The process group already exited. */ }
      }
      if (error) reject(Object.assign(error, { stderr }));
      else resolve({ stdout });
    });
    child.stdin.end();
  });
}

async function git(cwd, args, { literal = true } = {}) {
  const settings = literal ? ['--literal-pathspecs', '-c', 'core.fsmonitor=false'] : ['-c', 'core.fsmonitor=false'];
  return (await run(cwd, 'git', [...settings, ...args], LOCAL_TIMEOUT, { GIT_ALLOW_PROTOCOL: '' })).stdout;
}

async function optionalGit(cwd, args) {
  try { return (await git(cwd, args)).trim(); } catch { return ''; }
}

function within(root, path) {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

const overlaps = (a, b) => within(a.cwd, b.cwd) || within(b.cwd, a.cwd);

async function checkout(cwd) {
  // Session creation canonicalizes cwd. A replacement symlink must not redirect later writes.
  if (await realpath(cwd).catch(() => null) !== cwd || await optionalGit(cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') return null;
  const ref = await optionalGit(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
  const head = await optionalGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const upstream = branch && head && await optionalGit(cwd, ['for-each-ref', '--format=%(upstream:short)%00%(upstream:remotename)', ref]);
  const [tracking, remote] = (upstream || '').split('\0');
  return { branch, head: head || null, upstream: tracking || null, remote: remote || null };
}

async function requireCheckout(cwd) {
  const repo = await checkout(cwd);
  if (!repo) throw new ApiError(409, 'git_unavailable', 'The session folder is not an accessible Git checkout.', 'Choose a session in a Git checkout.');
  return repo;
}

async function ghAuth(cwd) {
  try { await run(cwd, 'gh', ['--version']); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'EACCES') return { installed: false, signed_in: false }; }
  try {
    await run(cwd, 'gh', ['auth', 'status']);
    return { installed: true, signed_in: true };
  } catch { return { installed: true, signed_in: false }; }
}

function parseCommits(output) {
  const cells = output.split('\0');
  const commits = [];
  for (let i = 0; i + 1 < cells.length; i += 2) commits.push({ sha: cells[i], subject: cells[i + 1] });
  return commits;
}

async function status(cwd) {
  const [repo, gh] = await Promise.all([checkout(cwd), ghAuth(cwd)]);
  const answer = { git: Boolean(repo), branch: repo?.branch ?? null, upstream: repo?.upstream ?? null,
    ahead: 0, behind: 0, staged: [], unstaged: [], commits: [], gh };
  if (!repo) return answer;
  try {
    const [prefixLine, files, log, counts] = await Promise.all([
      git(cwd, ['rev-parse', '--show-prefix']),
      git(cwd, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', '.']),
      repo.head ? git(cwd, ['log', '-5', '-z', '--format=%H%x00%s', repo.head, '--']) : '',
      repo.upstream && repo.head ? optionalGit(cwd, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}', '--']) : '',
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

async function commit(cwd, { message, paths }) {
  const repo = await requireCheckout(cwd);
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
  const toAdd = [];
  try {
    const missing = [...files.values()].filter((file) => !file.exists).map((file) => file.path);
    const [tracked, deleted] = missing.length ? await Promise.all([
      git(cwd, ['ls-files', '-z', '--', ...missing]),
      git(cwd, ['diff', '--cached', '--name-only', '--diff-filter=D', '--no-renames', '--relative', '-z', '--', ...missing]),
    ]).then((results) => results.map((result) => new Set(splitPaths(result)))) : [new Set(), new Set()];
    for (const { path, exists } of files.values()) {
      if (exists || tracked.has(path)) toAdd.push(path);
      else if (!deleted.has(path)) throw badPath();
    }
    if (toAdd.length) await git(cwd, ['add', '--', ...toAdd]);
    const changed = await git(cwd, ['diff', '--cached', '--name-only', '--no-renames', '--relative', '-z', '--', ...selected]);
    if (!changed) throw new ApiError(409, 'nothing_to_commit', 'The selected files have no changes to commit.', 'Select changed files and try again.');
    await git(cwd, ['commit', '-m', message, '--only', '--', ...selected]);
    return { sha: (await git(cwd, ['rev-parse', 'HEAD'])).trim(), branch: repo.branch };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(409, 'commit_failed', 'Git could not commit the selected files.', 'Check git status and Git commit configuration on the host.');
  }
}

async function branchRef(cwd, branch, field = 'branch') {
  const ref = `refs/heads/${branch}`;
  if (!branch || /^[+-]/.test(branch) || branch.includes('\0') ||
      await optionalGit(cwd, ['check-ref-format', '--normalize', ref]) !== ref) {
    throw new ApiError(400, 'bad_field', `"${field}" must be a branch name.`, 'Send a plain Git branch name.', field);
  }
  return ref;
}

async function remoteName(cwd, repo, given) {
  const remote = given ?? (repo.remote === '.' ? 'origin' : repo.remote || 'origin');
  const remotes = (await optionalGit(cwd, ['remote'])).split('\n');
  const ref = `refs/remotes/${remote}/HEAD`;
  if (remote.includes('=') || !remotes.includes(remote) || await optionalGit(cwd, ['check-ref-format', '--normalize', ref]) !== ref) {
    throw new ApiError(409, 'no_remote', 'The selected Git remote is not configured.', 'Configure a remote on the host or choose a configured remote name.', 'remote');
  }
  return remote;
}

function pushError(stderr = '') {
  // Helpers and hooks can print arbitrary text. Only return recognized Git diagnostics.
  const first = stderr.split(/\r?\n/).find((line) => /^(?:error|fatal): /.test(line));
  if (first?.startsWith('error: failed to push some refs to ')) return 'error: failed to push some refs';
  if (first?.startsWith('fatal: Authentication failed for ')) return 'fatal: Authentication failed';
  if (first === 'fatal: Could not read from remote repository.' || first === 'fatal: the remote end hung up unexpectedly') return first;
  return 'Git refused the push.';
}

async function push(cwd, input) {
  const repo = await requireCheckout(cwd);
  const branch = input.branch ?? repo.branch;
  const ref = await branchRef(cwd, branch);
  const remote = await remoteName(cwd, repo, input.remote);
  const sha = await optionalGit(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (!sha) throw new ApiError(400, 'bad_field', 'The branch has no local commit to push.', 'Choose an existing local branch with a commit.', 'branch');
  const rejected = (message, fix) => new ApiError(409, 'push_rejected', message, fix);
  // With a source-only ref, Git can use a configured push mapping as the destination.
  try {
    await git(cwd, ['config', '--get-all', `remote.${remote}.push`]);
    throw rejected('The remote has a configured push refspec.', 'Choose a remote without a push refspec.');
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error.code !== 1) throw rejected('Git could not read the remote configuration.', 'Check the remote configuration on the host.');
  }
  try {
    await run(cwd, 'git', ['-c', `remote.${remote}.mirror=false`, 'push',
      '--no-force', '--no-follow-tags', '--recurse-submodules=no', '--', remote, ref], REMOTE_TIMEOUT);
  } catch (error) {
    throw rejected(pushError(error.stderr), 'Check the remote and reconcile any divergent commits before pushing again.');
  }
  return { sha, remote, branch };
}

async function pull(cwd, { title, body, base, draft }) {
  const { branch, head: sha } = await requireCheckout(cwd);
  const gh = await ghAuth(cwd);
  if (!gh.installed || !gh.signed_in) {
    throw new ApiError(409, gh.installed ? 'gh_signed_out' : 'gh_missing',
      gh.installed ? 'GitHub CLI is not signed in.' : 'GitHub CLI is not installed.',
      'Install GitHub CLI if needed, then run gh auth login on the host.');
  }
  if (!branch || !sha) throw new ApiError(409, 'pr_needs_branch', 'A pull request needs a checked-out branch with a commit.', 'Check out the branch to publish and push it first.');
  if (!title.trim() || title.includes('\0') || body.includes('\0')) {
    throw new ApiError(400, 'bad_field', 'A pull request needs a nonblank title and text without NUL characters.', 'Check the pull request title and body.');
  }
  if (base) await branchRef(cwd, base, 'base');
  try {
    if (!base) {
      const { stdout } = await run(cwd, 'gh', ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'], REMOTE_TIMEOUT);
      base = stdout.trim();
      await branchRef(cwd, base, 'base');
    }
    // An explicit head makes gh use the published branch without an implicit push or fork.
    const args = ['pr', 'create', `--head=${branch}`, `--title=${title}`, `--body=${body}`, `--base=${base}`];
    if (draft) args.push('--draft');
    const { stdout } = await run(cwd, 'gh', args, REMOTE_TIMEOUT);
    const url = new URL(stdout.trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        !/^\/[\w-]+\/[\w.-]+\/pull\/\d+$/.test(url.pathname)) throw new Error('invalid pull request URL');
    return { sha, branch, url: url.href };
  } catch {
    throw new ApiError(409, 'pr_failed', 'GitHub CLI did not return a pull request URL.', 'Check the repository and base in GitHub CLI and make sure the current branch is pushed.');
  }
}

async function review(cwd, { base, max_bytes: maxBytes }) {
  const repo = await requireCheckout(cwd);
  const remote = repo.remote && repo.remote !== '.' ? repo.remote : 'origin';
  const tracking = `refs/remotes/${remote}/`;
  if (!base) {
    const remoteHead = await optionalGit(cwd, ['symbolic-ref', '--quiet', `${tracking}HEAD`]);
    if (remoteHead.startsWith(tracking)) base = remoteHead.slice(tracking.length);
  }
  const unavailable = () => new ApiError(409, 'review_base_unavailable', 'Git could not compare this branch with the base.',
    'Name a base branch available in the local checkout or update the remote-tracking branches on the host.', 'base');
  if (!base) throw unavailable();
  const local = await branchRef(cwd, base, 'base');
  const ref = await optionalGit(cwd, ['rev-parse', '--verify', `${tracking}${base}^{commit}`]) ||
    await optionalGit(cwd, ['rev-parse', '--verify', `${local}^{commit}`]);
  const start = repo.head && ref && await optionalGit(cwd, ['merge-base', ref, repo.head]);
  if (!start) throw unavailable();
  try {
    const [log, diff] = await Promise.all([
      git(cwd, ['log', `-${REVIEW_LIMIT + 1}`, '-z', '--format=%H%x00%s', `${ref}..${repo.head}`, '--']),
      committedChanges((args) => git(cwd, args, { literal: false }), start, repo.head, maxBytes,
        repo.branch, 'against the base', true),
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

  constructor(hub) { this.#hub = hub; }

  isWriting(session) { return [...this.#writing].some((other) => overlaps(session, other)); }

  async #write(session, action, event, input) {
    const checkpoints = this.#hub.checkpoints;
    if ([...checkpoints.active.keys()].some((other) => overlaps(session, other)) ||
        this.#hub.pending(session.id).length || session.state === 'running' || session.state === 'waiting') throw busy();
    let release;
    try { release = checkpoints.reserveWorkspace(session); }
    catch (error) {
      if (error instanceof ApiError) throw busy();
      throw error;
    }
    this.#writing.add(session);
    try {
      const answer = await action(session.cwd, input);
      this.#hub.event(session, event, answer);
      return answer;
    } finally {
      this.#writing.delete(session);
      release();
    }
  }

  status(session) { return status(session.cwd); }
  review(session, input) { return review(session.cwd, input); }
  commit(session, input) { return this.#write(session, commit, 'git.committed', input); }
  push(session, input) { return this.#write(session, push, 'git.pushed', input); }
  pull(session, input) { return this.#write(session, pull, 'git.pr_opened', input); }
}
