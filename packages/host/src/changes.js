// What is different in a folder since its last commit. The review step after an agent worked.
import { execFile } from 'node:child_process';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const WORD = { M: 'modified', A: 'added', D: 'deleted', T: 'modified' };
const NEW_FILE_LIMIT = 40;

/** Run git in a folder and answer its output, or null when git refused. */
function git(cwd, args, okCodes = [0]) {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { maxBuffer: 32 * 1024 * 1024, timeout: 15000 }, (err, stdout) => {
      resolve(!err || okCodes.includes(err.code) ? String(stdout) : null);
    });
  });
}

export async function changes(cwd, maxBytes = 200_000) {
  if ((await git(cwd, ['rev-parse', '--is-inside-work-tree'])) === null) {
    return { git: false, branch: null, summary: 'This folder is not a git repository, so there is no earlier state to compare with.', files: [], patch: '', truncated: false };
  }
  // A repository with no commit yet is compared with the empty tree, so everything shows as added.
  const base = (await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])) === null ? EMPTY_TREE : 'HEAD';
  const branch = ((await git(cwd, ['branch', '--show-current'])) || '').trim() || null;
  const diff = ['diff', base, '--relative', '--no-renames', '--no-color', '--no-ext-diff'];
  const [names, counts, tracked, others] = await Promise.all([
    git(cwd, [...diff, '--name-status', '-z']), git(cwd, [...diff, '--numstat', '-z']), git(cwd, diff),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);

  const files = readFiles(names, counts);
  let patch = tracked || '';
  const fresh = (others || '').split('\0').filter(Boolean);
  let failedNew = 0;
  for (const path of fresh.slice(0, NEW_FILE_LIMIT)) {
    // Exit code 1 from `diff --no-index` means "they differ", which is the answer wanted here.
    const text = await git(cwd, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', '/dev/null', path], [0, 1]);
    if (text === null) failedNew++;
    const hasCounts = text !== null && !/^Binary files /m.test(text);
    files.set(path, { path, change: 'new', added: hasCounts ? text.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).length : null, removed: hasCounts ? 0 : null });
    patch += text || '';
  }
  for (const path of fresh.slice(NEW_FILE_LIMIT)) files.set(path, { path, change: 'new', added: null, removed: null });

  return patchAnswer({ files, patch, maxBytes, branch, since: 'since the last commit',
    omitted: Math.max(0, fresh.length - NEW_FILE_LIMIT),
    incomplete: tracked === null || names === null || counts === null || others === null || failedNew });
}

/** Compare two immutable checkpoint commits, using the same review shape and patch limits. */
export async function checkpointChanges(runGit, turn, start, end, maxBytes, shared) {
  return committedChanges(runGit, start, end, maxBytes, null, `between checkpoints for turn ${turn}`, false,
    `The comparison can include edits from outside this turn.${shared ? ' Another session overlapped this checkpoint window.' : ''}`);
}

export async function committedChanges(runGit, start, end, maxBytes, branch, since, relativePaths = false, context) {
  const read = (args) => runGit(args).catch(() => null);
  const diff = ['diff-tree', '--no-commit-id', '-r', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv',
    ...(relativePaths ? ['--relative'] : []), start, end];
  const [names, counts, tracked] = await Promise.all([
    read([...diff, '--name-status', '-z']), read([...diff, '--numstat', '-z']),
    read([...diff, '-p', '--diff-filter=a']),
  ]);
  const files = readFiles(names, counts, true);
  const fresh = [];
  for (const file of files.values()) {
    if (file.change === 'added') {
      file.change = 'new';
      fresh.push(file.path);
      if (fresh.length > NEW_FILE_LIMIT) file.added = file.removed = null;
    }
  }
  const pathspec = relativePaths ? ':(literal)' : ':(top,literal)';
  const additions = fresh.length ? await read([
    ...diff, '-p', '--diff-filter=A', '--', ...fresh.slice(0, NEW_FILE_LIMIT).map((path) => pathspec + path),
  ]) : '';
  return patchAnswer({ files, patch: (tracked || '') + (additions || ''), maxBytes, branch,
    since, context, omitted: Math.max(0, fresh.length - NEW_FILE_LIMIT),
    incomplete: names === null || counts === null || tracked === null || additions === null });
}

// Compare a scratch index, holding the racer's current files, with the original race commit.
export async function raceChanges(runGit, base, branch, maxBytes) {
  const diff = ['diff', '--cached', '--no-relative', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv',
    '--src-prefix=a/', '--dst-prefix=b/', '--submodule=short', '--unified=3'];
  const [names, counts, patch] = await Promise.all([
    runGit([...diff, '--name-status', '-z', base, '--']), runGit([...diff, '--numstat', '-z', base, '--']),
    runGit([...diff, '--binary', '--full-index', base, '--']),
  ]);
  const files = readFiles(names, counts, true);
  return patchAnswer({ files, patch, maxBytes, branch, since: 'since the race base' });
}

function readFiles(names, counts, countTabbedPaths = false) {
  const files = new Map();
  const cells = (names || '').split('\0').filter(Boolean);
  for (let i = 0; i + 1 < cells.length; i += 2) files.set(cells[i + 1], { path: cells[i + 1], change: WORD[cells[i][0]] || 'modified', added: null, removed: null });
  for (const row of (counts || '').split('\0').filter(Boolean)) {
    const [added, removed, ...path] = row.split('\t');
    const file = files.get(countTabbedPaths ? path.join('\t') : path[0]);
    if (file && added !== '-') { file.added = Number(added); file.removed = Number(removed); }
  }
  return files;
}

function patchAnswer({ files, patch, maxBytes, branch, since, context, omitted, incomplete }) {
  const list = [...files.values()];
  const added = list.reduce((n, f) => n + (f.added || 0), 0);
  const removed = list.reduce((n, f) => n + (f.removed || 0), 0);
  const limit = Math.max(1000, Math.min(Number(maxBytes) || 200_000, 2_000_000));
  const reasons = [];
  if (omitted) reasons.push(`${omitted} new ${omitted === 1 ? 'file was' : 'files were'} left out of the patch (limit: ${NEW_FILE_LIMIT} new files).`);
  if (incomplete) reasons.push('Git could not read all changes.');
  if (patch.length > limit) {
    const line = patch.lastIndexOf('\n', limit);
    patch = patch.slice(0, line >= limit / 2 ? line + 1 : limit);
    reasons.push(`The patch reached the ${limit}-character limit.`);
  }
  const summary = list.length
    ? `${list.length} ${list.length === 1 ? 'file' : 'files'} changed ${since}: ${added} ${added === 1 ? 'line' : 'lines'} added, ${removed} removed.`
    : reasons.length ? 'No changes were listed.' : `Nothing has changed ${since}.`;
  return { git: true, branch, summary: [summary, context, ...reasons].filter(Boolean).join(' '), files: list, patch, truncated: reasons.length > 0 };
}
