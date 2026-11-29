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

  const files = new Map();
  const cells = (names || '').split('\0').filter(Boolean);
  for (let i = 0; i + 1 < cells.length; i += 2) files.set(cells[i + 1], { path: cells[i + 1], change: WORD[cells[i][0]] || 'modified', added: null, removed: null });
  for (const row of (counts || '').split('\0').filter(Boolean)) {
    const [added, removed, path] = row.split('\t');
    const file = files.get(path);
    if (file && added !== '-') { file.added = Number(added); file.removed = Number(removed); }
  }
  let patch = tracked || '';
  const fresh = (others || '').split('\0').filter(Boolean);
  for (const path of fresh.slice(0, NEW_FILE_LIMIT)) {
    // Exit code 1 from `diff --no-index` means "they differ", which is the answer wanted here.
    const text = (await git(cwd, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', '/dev/null', path], [0, 1])) || '';
    const binary = /^Binary files /m.test(text);
    files.set(path, { path, change: 'new', added: binary ? null : text.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).length, removed: binary ? null : 0 });
    patch += text;
  }
  for (const path of fresh.slice(NEW_FILE_LIMIT)) files.set(path, { path, change: 'new', added: null, removed: null });

  const list = [...files.values()];
  const added = list.reduce((n, f) => n + (f.added || 0), 0);
  const removed = list.reduce((n, f) => n + (f.removed || 0), 0);
  const limit = Math.max(1000, Math.min(Number(maxBytes) || 200_000, 2_000_000));
  const truncated = patch.length > limit;
  if (truncated) patch = patch.slice(0, patch.lastIndexOf('\n', limit) + 1);
  return {
    git: true, branch,
    summary: list.length ? `${list.length} ${list.length === 1 ? 'file' : 'files'} changed since the last commit: ${added} ${added === 1 ? 'line' : 'lines'} added, ${removed} removed.` : 'Nothing has changed since the last commit.',
    files: list, patch, truncated,
  };
}
