// What is different in a folder since its last commit. The review step after an agent worked.
import { reviewGit } from './review-git.js';

const WORD = { M: 'modified', A: 'added', D: 'deleted', T: 'modified' };
export const NEW_FILE_LIMIT = 40;
const REPLACEMENT = '\uFFFD';

export async function changes(cwd, maxBytes = 200_000) {
  const result = await reviewGit(cwd, async ({ base, branch, git, others, firstCommit }) => {
    const diff = ['diff', base, '--relative', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];
    const [names, counts, tracked] = await Promise.all([
      git([...diff, '--name-status', '-z', '--']), git([...diff, '--numstat', '-z', '--']), git([...diff, '--']),
    ]);

    const files = readFiles(names, counts, true);
    let patch = tracked || '';
    const fresh = (others || '').split('\0').filter(Boolean);
    let failedNew = 0;
    let nested = 0;
    for (const path of fresh.slice(0, NEW_FILE_LIMIT)) {
      // A decoded name with U+FFFD may name another file, so its contents are not read (site round 18 codex F5).
      if (path.includes(REPLACEMENT)) {
        files.set(path, { path, change: 'new', added: null, removed: null });
        continue;
      }
      // Git lists an untracked nested repository as its folder ("name/") and never its files, so the patch cannot
      // show them: list the folder and mark the patch incomplete (site round 15 codex F4).
      if (path.endsWith('/')) {
        nested++;
        files.set(path, { path, change: 'new', added: null, removed: null });
        continue;
      }
      // Exit code 1 from `diff --no-index` means "they differ", which is the answer wanted here. A real difference
      // always prints a header, so exit 1 with no output is Git failing to read the file.
      const text = await git(['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--', '/dev/null', path], { accepts: [0, 1] });
      const failed = text === null || text === '';
      if (failed) failedNew++;
      const hasCounts = !failed && !/^Binary files /m.test(text);
      files.set(path, { path, change: 'new', added: hasCounts ? text.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).length : null, removed: hasCounts ? 0 : null });
      patch += text || '';
    }
    for (const path of fresh.slice(NEW_FILE_LIMIT)) files.set(path, { path, change: 'new', added: null, removed: null });

    // Before the first commit the comparison is against an empty tree (site round 9 codex F4).
    return patchAnswer({ files, patch, maxBytes, branch, since: firstCommit ? 'against an empty tree, before the first commit' : 'since the last commit',
      omitted: Math.max(0, fresh.length - NEW_FILE_LIMIT), nested,
      incomplete: tracked === null || names === null || counts === null || others === null || failedNew });
  });
  return result ?? { git: false, branch: null, summary: 'This folder is not a git repository, so there is no earlier state to compare with.', files: [], patch: '', truncated: false };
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

function patchAnswer({ files, patch, maxBytes, branch, since, context, omitted, nested, incomplete }) {
  const list = [...files.values()];
  const added = list.reduce((n, f) => n + (f.added || 0), 0);
  const removed = list.reduce((n, f) => n + (f.removed || 0), 0);
  const limit = Math.max(1000, Math.min(Number(maxBytes) || 200_000, 2_000_000));
  const reasons = [];
  // Git prints "Binary files … differ" instead of a binary file's contents, so the patch cannot show them: say so and
  // mark the patch incomplete (site round 16 codex F3). Patch body lines start with a space, + or -, so only Git's own
  // header line can start a line with these words.
  const binary = (patch.match(/^Binary files .+ differ$/gm) || []).length;
  // Git's names are decoded as UTF-8, so a name that is not valid UTF-8 shows U+FFFD and can merge with another
  // name: such rows and their patches cannot be trusted (site round 18 codex F5).
  const unclear = list.filter((f) => f.path.includes(REPLACEMENT)).length;
  if (unclear) reasons.push(`${unclear} file ${unclear === 1 ? 'name is' : 'names are'} not valid UTF-8 or ${unclear === 1 ? 'contains' : 'contain'} a replacement character, so ${unclear === 1 ? 'its row and patch' : 'their rows and patches'} may be merged or missing.`);
  if (binary) reasons.push(`${binary} binary ${binary === 1 ? 'file is' : 'files are'} listed without ${binary === 1 ? 'its' : 'their'} contents.`);
  if (omitted) reasons.push(`${omitted} new ${omitted === 1 ? 'file was' : 'files were'} left out of the patch (limit: ${NEW_FILE_LIMIT} new files).`);
  if (nested) reasons.push(`${nested} untracked nested Git ${nested === 1 ? 'repository is' : 'repositories are'} listed as ${nested === 1 ? 'a folder' : 'folders'}, without ${nested === 1 ? 'its' : 'their'} files.`);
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
