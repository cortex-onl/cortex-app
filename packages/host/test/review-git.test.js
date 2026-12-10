import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { changes } from '../src/changes.js';
import { OPS } from '../src/ops.js';
import { which } from '../src/util.js';
import { sources } from '../../../scripts/promise-sweep.mjs';
const changesHref = new URL('../src/changes.js', import.meta.url).href;

function rootDir(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-review-')));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

test('a metadata file replaced by a fifo is refused before the review can block', async (t) => {
  const root = rootDir(t);
  const gitDir = join(root, 'plain.git');
  const work = join(root, 'work');
  mkdirSync(work, { mode: 0o700 });
  execFileSync('git', ['init', '-q', '--separate-git-dir', gitDir, '-b', 'main', work]);
  execFileSync('git', ['config', '--file', join(gitDir, 'config'), 'core.worktree', realpathSync(work)]);
  writeFileSync(join(work, 'note.txt'), 'before\n');
  git(work, ['add', 'note.txt']);
  git(work, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  writeFileSync(join(work, 'note.txt'), 'before\nFIFO-SECRET-EDIT\n');
  const target = join(realpathSync(work), '.git');
  const flagFile = join(root, 'flags');
  const preload = join(root, 'preload.cjs');
  const runner = join(root, 'runner.mjs');
  writeFileSync(preload, `'use strict';
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const orig = fs.promises.open;
const target = process.env.CORTEX_FIFO_TARGET;
fs.promises.open = async function (path, flags, mode) {
  if (target && String(path) === target && !process.env.CORTEX_FIFO_DONE) {
    process.env.CORTEX_FIFO_DONE = '1';
    fs.writeFileSync(process.env.CORTEX_FIFO_FLAGS, String(flags));
    fs.rmSync(path, { force: true });
    const made = spawnSync('mkfifo', [path], { encoding: 'utf8' });
    if (made.status !== 0) throw new Error(made.stderr || 'mkfifo failed');
  }
  return orig.call(this, path, flags, mode);
};
`);
  writeFileSync(runner, `import { changes } from ${JSON.stringify(changesHref)};
const result = await changes(process.env.CORTEX_REVIEW_CWD);
process.stdout.write(JSON.stringify({
  git: result.git, summary: result.summary, patch: result.patch, files: result.files, truncated: result.truncated,
}));
`);
  const started = Date.now();
  const { code, signal, stdout, stderr } = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--require', preload, runner], {
      env: {
        ...process.env,
        CORTEX_FIFO_TARGET: target,
        CORTEX_FIFO_FLAGS: flagFile,
        CORTEX_REVIEW_CWD: realpathSync(work),
      },
      timeout: 8000,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code, signal) => resolve({ code, signal, stdout: out, stderr: err }));
  });
  const elapsed = Date.now() - started;
  assert.equal(signal, null, `review did not finish (${elapsed}ms): ${stderr}`);
  assert.equal(code, 0, stderr);
  assert.ok(elapsed < 5000, `review took ${elapsed}ms`);
  const result = JSON.parse(stdout);
  assert.equal(result.git, false);
  assert.equal(result.patch, '');
  assert.deepEqual(result.files, []);
  assert.equal(JSON.stringify(result).includes('FIFO-SECRET-EDIT'), false);
  const flags = Number(readFileSync(flagFile, 'utf8'));
  assert.ok(flags & constants.O_NOFOLLOW, `flags ${flags}`);
  assert.ok(flags & constants.O_NONBLOCK, `flags ${flags}`);
});

test('one index read keeps the review when a stand-in changes the index between reads', async (t) => {
  const root = rootDir(t);
  const repo = join(root, 'repo');
  mkdirSync(repo, { mode: 0o700 });
  git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'note.txt'), 'before\n');
  git(repo, ['add', 'note.txt']);
  git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  writeFileSync(join(repo, 'note.txt'), 'before\nedited\n');
  const probe = spawnSync('git', ['-C', repo, 'ls-files', '-v', '--stage', '-z', '--full-name', '--', ':/'], { encoding: 'buffer' });
  if (probe.status !== 0 || probe.stdout?.[1] !== 0x20 || !probe.stdout.includes(0x09)) {
    t.skip('git ls-files -v --stage did not return a tag and a stage in one record');
    return;
  }
  const realGit = which('git');
  const bin = join(root, 'bin');
  const trace = join(root, 'git.log');
  mkdirSync(bin, { mode: 0o700 });
  writeFileSync(join(bin, 'git'), `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\\n');
const listed = args.includes('ls-files');
const stage = listed && args.includes('--stage');
const flags = listed && (args.includes('-v') || args.includes('-t'));
if (listed && stage !== flags) {
  spawnSync(${JSON.stringify(realGit)}, ['update-index', '--assume-unchanged', 'note.txt'], { stdio: 'ignore' });
  if (flags && !stage) {
    process.stdout.write('S missing-from-index.txt\\0');
    process.exit(0);
  }
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  let result;
  try {
    result = await changes(realpathSync(repo));
  } finally {
    process.env.PATH = previous;
  }
  assert.equal(result.git, true, result.summary);
  assert.equal(result.truncated, false, result.summary);
  assert.deepEqual(result.files.map((file) => file.path), ['note.txt']);
  assert.match(result.patch, /\n\+edited\n/);
  const calls = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const indexReads = calls.filter((args) => args.includes('ls-files') && (args.includes('--stage') || args.includes('-v') || args.includes('-t')));
  assert.equal(indexReads.length, 1);
  assert.ok(indexReads[0].includes('--stage'));
  assert.ok(indexReads[0].includes('-v') || indexReads[0].includes('-t'));
});

test('a nested sparse checkout reviews the edited file in the session folder', async (t) => {
  const root = rootDir(t);
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'keep'), { recursive: true, mode: 0o700 });
  mkdirSync(join(repo, 'skip'), { mode: 0o700 });
  chmodSync(repo, 0o700);
  git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'keep', 'note.txt'), 'keep\n');
  writeFileSync(join(repo, 'skip', 'note.txt'), 'skip\n');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  const sparse = spawnSync('git', ['-C', repo, 'sparse-checkout', 'set', '--cone', 'keep'], { encoding: 'utf8' });
  if (sparse.status !== 0) {
    t.skip('git sparse-checkout set --cone is not available');
    return;
  }
  writeFileSync(join(repo, 'keep', 'note.txt'), 'keep\nedited\n');
  const result = await changes(realpathSync(join(repo, 'keep')));
  assert.equal(result.git, true, result.summary);
  assert.equal(result.truncated, false, `${result.summary}\n${result.patch}`);
  assert.deepEqual(result.files.map((file) => [file.path, file.change]), [['note.txt', 'modified']]);
  assert.match(result.patch, /\n\+edited\n/);
  assert.equal(result.patch.includes('skip'), false);
});

async function separateWork(root, name) {
  const gitDir = join(root, `${name}.git`);
  const work = join(root, name);
  mkdirSync(work, { mode: 0o700 });
  execFileSync('git', ['init', '-q', '--separate-git-dir', gitDir, '-b', 'main', work]);
  writeFileSync(join(work, 'note.txt'), 'before\n');
  git(work, ['add', 'note.txt']);
  git(work, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  writeFileSync(join(work, 'note.txt'), 'before\nedited\n');
  return { gitDir, work: realpathSync(work) };
}

function assertOneEdit(result) {
  assert.equal(result.git, true, result.summary);
  assert.equal(result.truncated, false, `${result.summary}\n${result.patch}`);
  assert.deepEqual(result.files.map((file) => [file.path, file.change]), [['note.txt', 'modified']]);
  assert.match(result.patch, /\n\+edited\n/);
}

test('a plain separate Git directory is refused until core.worktree names the work folder', async (t) => {
  const { gitDir, work } = await separateWork(rootDir(t), 'plain');
  const listed = spawnSync('git', ['config', '--file', join(gitDir, 'config'), '--get', 'core.worktree'], { encoding: 'utf8' });
  assert.equal(listed.status, 1, listed.stdout);
  const unbound = await changes(work);
  assert.equal(unbound.git, false, unbound.summary);
  assert.match(unbound.summary, /separate Git directory that does not record this folder as its work tree/);
  assert.match(unbound.summary, /git --git-dir=<that directory> config core\.worktree <this folder>/);
  assert.doesNotMatch(unbound.summary, /not a git repository/);
  assert.equal(unbound.patch, '');
  execFileSync('git', ['config', '--file', join(gitDir, 'config'), 'core.worktree', work]);
  assertOneEdit(await changes(work));
});

test('a separate Git directory that names this folder only in its gitdir file is refused', async (t) => {
  // Only a registered linked worktree binds by back-reference; a standalone directory needs core.worktree
  // (site round 18 codex F7).
  const { gitDir, work } = await separateWork(rootDir(t), 'backref');
  writeFileSync(join(gitDir, 'gitdir'), `${join(work, '.git')}\n`);
  const result = await changes(work);
  assert.equal(result.git, false, result.summary);
  assert.match(result.summary, /separate Git directory that does not record this folder as its work tree/);
  assert.equal(result.patch, '');
  assert.equal(result.files.length, 0);
});

test('a file name that is not valid UTF-8 or holds a replacement character is not read and marks the patch incomplete', async (t) => {
  // Git's names are decoded as UTF-8, so such a name can stand for another file (site round 18 codex F5).
  const work = join(rootDir(t), 'names');
  mkdirSync(work, { mode: 0o700 });
  git(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'p-\uFFFD.txt'), 'VALID-NAME-CONTENT\n');
  try {
    writeFileSync(Buffer.concat([Buffer.from(join(work, 'p-')), Buffer.from([0xff]), Buffer.from('.txt')]), 'INVALID-NAME-CONTENT\n');
  } catch { /* APFS refuses a name that is not valid UTF-8; the replacement-character name still shows the rule. */ }
  const result = await changes(work);
  assert.equal(result.git, true, result.summary);
  assert.equal(result.truncated, true, result.summary);
  assert.match(result.summary, /not valid UTF-8 or contains? a replacement character/);
  assert.deepEqual(result.files.map((file) => [file.path, file.change]), [['p-\uFFFD.txt', 'new']]);
  assert.doesNotMatch(result.patch, /VALID-NAME-CONTENT|INVALID-NAME-CONTENT/);
});

test('a copied gitfile or a symlink to an unbound separate Git directory is refused', async (t) => {
  const root = rootDir(t);
  const gitDir = join(root, 'plain2.git');
  const work = join(root, 'plain2-work');
  mkdirSync(work, { mode: 0o700 });
  execFileSync('git', ['init', '-q', '--separate-git-dir', gitDir, '-b', 'main', work]);
  const marker = 'SYMLINK-SECRET';
  writeFileSync(join(work, 'secret.txt'), `${marker}\n`);
  git(work, ['add', 'secret.txt']);
  git(work, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  const copied = join(root, 'file2');
  mkdirSync(copied, { mode: 0o700 });
  writeFileSync(join(copied, '.git'), readFileSync(join(work, '.git')));
  const linked = join(root, 'link2');
  mkdirSync(linked, { mode: 0o700 });
  symlinkSync(gitDir, join(linked, '.git'));
  for (const folder of [copied, linked]) {
    const result = await changes(realpathSync(folder));
    assert.equal(result.git, false, result.summary);
    assert.match(result.summary, /separate Git directory that does not record this folder as its work tree/);
    assert.match(result.summary, /git --git-dir=<that directory> config core\.worktree <this folder>/);
    assert.doesNotMatch(result.summary, /not a git repository/);
    assert.equal(result.patch, '');
    assert.equal(result.files.length, 0);
    assert.equal(JSON.stringify(result).includes(marker), false);
  }
});

test('a session folder swapped during the diff is discarded', async (t) => {
  const root = rootDir(t);
  const repo = join(root, 'repo');
  repoWithCommit(repo, 'note.txt', 'safe-before\n');
  writeFileSync(join(repo, 'note.txt'), 'safe-after\n');
  const planted = join(root, 'planted');
  mkdirSync(planted, { mode: 0o700 });
  writeFileSync(join(planted, 'note.txt'), 'RACE-SECRET-FROM-SWAPPED-TREE\n');
  const session = realpathSync(repo);
  const away = join(root, 'away');
  const found = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  assert.equal(found.status, 0, found.stderr);
  const realGit = found.stdout.trim();
  assert.equal(realGit.startsWith('/'), true, realGit);
  const bin = join(root, 'bin');
  const flag = join(root, 'swapped');
  mkdirSync(bin, { mode: 0o700 });
  writeFileSync(join(bin, 'git'), `#!/usr/bin/env node
const { closeSync, openSync, renameSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('diff')) {
  try {
    closeSync(openSync(${JSON.stringify(flag)}, 'wx'));
    renameSync(${JSON.stringify(session)}, ${JSON.stringify(away)});
    renameSync(${JSON.stringify(planted)}, ${JSON.stringify(session)});
  } catch { /* A parallel diff already swapped the session folder. */ }
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  let result;
  try {
    result = await changes(session);
  } finally {
    process.env.PATH = previous;
  }
  assert.equal(readFileSync(flag, 'utf8'), '');
  assert.equal(readFileSync(join(session, 'note.txt'), 'utf8').includes('RACE-SECRET-FROM-SWAPPED-TREE'), true);
  assert.equal(result.patch.includes('RACE-SECRET-FROM-SWAPPED-TREE'), false, result.patch);
  assert.equal(result.git, false, result.summary);
  assert.match(result.summary, /Git metadata changed while Cortex was reading/);
  assert.equal(result.patch, '');
  assert.equal(result.files.length, 0);
});

test('a quoted core.worktree with an inline comment reviews the edited file', async (t) => {
  const { gitDir, work } = await separateWork(rootDir(t), 'quoted');
  const file = join(gitDir, 'config');
  const lines = readFileSync(file, 'utf8').split('\n').filter((line) => !/^\s*worktree\s*=/i.test(line));
  const out = [];
  let inserted = false;
  for (const line of lines) {
    out.push(line);
    if (!inserted && line.trim().toLowerCase() === '[core]') {
      out.push(`\tworktree = ${JSON.stringify(work)} # inline comment`);
      inserted = true;
    }
  }
  if (!inserted) out.push('[core]', `\tworktree = ${JSON.stringify(work)} # inline comment`);
  writeFileSync(file, `${out.filter((line, index, all) => line !== '' || index !== all.length - 1).join('\n')}\n`);
  assert.match(readFileSync(file, 'utf8'), /worktree = "[^"]+" # inline comment/);
  assertOneEdit(await changes(work));
});

function repoWithCommit(dir, file, body) {
  mkdirSync(dir, { mode: 0o700 });
  git(dir, ['init', '-q', '-b', 'main']);
  writeFileSync(join(dir, file), body);
  git(dir, ['add', file]);
  git(dir, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
}

test('a linked worktree whose commondir points at another repository is refused', async (t) => {
  const root = rootDir(t);
  const main = join(root, 'main');
  const other = join(root, 'other');
  repoWithCommit(main, 'keep.txt', 'keep\n');
  repoWithCommit(other, 'secret.txt', 'UNIQUE-SECRET-FROM-OTHER-REPO\n');
  const wt = join(root, 'wt');
  git(main, ['worktree', 'add', '-q', wt, '-b', 'paired']);
  const gitDir = readFileSync(join(wt, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim();
  writeFileSync(join(gitDir, 'commondir'), `${realpathSync(join(other, '.git'))}\n`);
  const result = await changes(realpathSync(wt));
  assert.equal(result.git, false, result.summary);
  assert.match(result.summary, /commondir/);
  assert.doesNotMatch(result.summary, /not a git repository/);
  assert.equal(result.patch, '');
  assert.equal(JSON.stringify(result).includes('UNIQUE-SECRET-FROM-OTHER-REPO'), false);
});

test('an alternates file that names another repository is refused', async (t) => {
  const root = rootDir(t);
  const repo = join(root, 'repo');
  const other = join(root, 'other');
  repoWithCommit(repo, 'note.txt', 'before\n');
  repoWithCommit(other, 'secret.txt', 'UNIQUE-SECRET-FROM-OTHER-REPO\n');
  const info = join(repo, '.git', 'objects', 'info');
  mkdirSync(info, { recursive: true, mode: 0o700 });
  writeFileSync(join(info, 'alternates'), `${realpathSync(join(other, '.git', 'objects'))}\n`);
  writeFileSync(join(repo, 'note.txt'), 'before\nedited\n');
  const result = await changes(realpathSync(repo));
  assert.equal(result.git, false, result.summary);
  assert.match(result.summary, /objects\/info\/alternates/);
  assert.match(result.summary, /outside the repository/);
  assert.doesNotMatch(result.summary, /not a git repository/);
  assert.equal(result.patch, '');
  assert.equal(JSON.stringify(result).includes('UNIQUE-SECRET-FROM-OTHER-REPO'), false);
});

test('an alternates line that names a missing directory is refused by name', async (t) => {
  const root = rootDir(t);
  const repo = join(root, 'repo');
  repoWithCommit(repo, 'note.txt', 'before\n');
  writeFileSync(join(repo, 'note.txt'), 'before\nedited\n');
  const info = join(repo, '.git', 'objects', 'info');
  mkdirSync(info, { recursive: true, mode: 0o700 });
  writeFileSync(join(info, 'alternates'), `${join(root, 'does-not-exist-cortex-alt')}\n`);
  const result = await changes(realpathSync(repo));
  assert.equal(result.git, false, result.summary);
  assert.match(result.summary, /objects\/info\/alternates names an object directory that does not exist/);
  assert.match(result.summary, /Remove that line, or restore the directory/);
  assert.doesNotMatch(result.summary, /outside the repository/);
  assert.doesNotMatch(result.summary, /not a git repository/);
  assert.equal(result.patch, '');
  assert.equal(result.files.length, 0);
});

test('a repository core.worktree outside the verified root is refused', async (t) => {
  const root = rootDir(t);
  const repo = join(root, 'repo');
  const outside = join(root, 'outside');
  repoWithCommit(repo, 'note.txt', 'inside\n');
  mkdirSync(outside, { mode: 0o700 });
  writeFileSync(join(outside, 'planted.txt'), 'UNIQUE-OUTSIDE-WORKTREE\n');
  git(repo, ['config', 'core.worktree', realpathSync(outside)]);
  const result = await changes(realpathSync(repo));
  assert.equal(result.git, false, result.summary);
  assert.match(result.summary, /core\.worktree/);
  assert.doesNotMatch(result.summary, /not a git repository/);
  assert.equal(result.patch, '');
  assert.equal(JSON.stringify(result).includes('UNIQUE-OUTSIDE-WORKTREE'), false);
});

test('a separate Git directory whose core.worktree points outside the work tree is refused by name', async (t) => {
  const root = rootDir(t);
  const { gitDir, work } = await separateWork(root, 'away');
  const outside = join(root, 'outside');
  mkdirSync(outside, { mode: 0o700 });
  writeFileSync(join(outside, 'planted.txt'), 'UNIQUE-OUTSIDE-SEPARATE\n');
  execFileSync('git', ['config', '--file', join(gitDir, 'config'), 'core.worktree', realpathSync(outside)]);
  const result = await changes(work);
  assert.equal(result.git, false, result.summary);
  assert.match(result.summary, /core\.worktree points outside/);
  assert.doesNotMatch(result.summary, /not a git repository/);
  assert.equal(result.patch, '');
  assert.equal(JSON.stringify(result).includes('UNIQUE-OUTSIDE-SEPARATE'), false);
});

test('a registered linked worktree reviews its edited file', async (t) => {
  const root = rootDir(t);
  const main = join(root, 'main');
  repoWithCommit(main, 'keep.txt', 'keep\n');
  const wt = join(root, 'wt');
  git(main, ['worktree', 'add', '-q', wt, '-b', 'paired']);
  writeFileSync(join(wt, 'keep.txt'), 'keep\nedited\n');
  const result = await changes(realpathSync(wt));
  assert.equal(result.git, true, result.summary);
  assert.equal(result.truncated, false, result.summary);
  assert.deepEqual(result.files.map((file) => [file.path, file.change]), [['keep.txt', 'modified']]);
  assert.match(result.patch, /\n\+edited\n/);
});

test('a fifo Git entry is refused by name', async (t) => {
  const root = rootDir(t);
  const repo = join(root, 'repo');
  mkdirSync(repo, { mode: 0o700 });
  const made = spawnSync('mkfifo', [join(repo, '.git')], { encoding: 'utf8' });
  if (made.status !== 0) {
    t.skip('mkfifo is not available');
    return;
  }
  const result = await changes(realpathSync(repo));
  assert.equal(result.git, false);
  assert.equal(result.patch, '');
  assert.deepEqual(result.files, []);
  assert.match(result.summary, /fifo/);
  assert.doesNotMatch(result.summary, /not a git repository/);
});

test('untracked files are included and a rename is a deletion and an addition', async (t) => {
  const root = rootDir(t);
  const repo = join(root, 'repo');
  repoWithCommit(repo, 'note.txt', 'kept\n');
  git(repo, ['mv', 'note.txt', 'renamed.txt']);
  writeFileSync(join(repo, 'extra.txt'), 'fresh\n');
  const result = await changes(realpathSync(repo));
  assert.equal(result.git, true, result.summary);
  assert.equal(result.truncated, false, result.summary);
  const byPath = new Map(result.files.map((file) => [file.path, file.change]));
  assert.equal(byPath.get('note.txt'), 'deleted');
  assert.equal(byPath.get('renamed.txt'), 'added');
  assert.equal(byPath.get('extra.txt'), 'new');
  assert.match(result.patch, /\n\+fresh\n/);
});

test('untracked files honor the repository ignore files but not an excludes file set in Git configuration', async (t) => {
  // HARDEN-T r1 codex F2: Cortex runs Git with core.excludesFile=/dev/null and no global config.
  const root = rootDir(t);
  const repo = join(root, 'repo');
  repoWithCommit(repo, '.gitignore', 'ignored-by-gitignore.txt\n');
  mkdirSync(join(repo, '.git', 'info'), { recursive: true });
  writeFileSync(join(repo, '.git', 'info', 'exclude'), 'ignored-by-info-exclude.txt\n');
  writeFileSync(join(root, 'configured-excludes'), 'listed-despite-config.txt\n');
  git(repo, ['config', 'core.excludesFile', join(root, 'configured-excludes')]);
  for (const name of ['ignored-by-gitignore.txt', 'ignored-by-info-exclude.txt', 'listed-despite-config.txt', 'plain.txt']) {
    writeFileSync(join(repo, name), `${name}\n`);
  }
  assert.equal(git(repo, ['ls-files', '--others', '--exclude-standard']).trim(), 'plain.txt');
  const result = await changes(realpathSync(repo));
  assert.equal(result.git, true, result.summary);
  const listed = result.files.map((file) => file.path).sort();
  assert.deepEqual(listed, ['listed-despite-config.txt', 'plain.txt']);
  assert.match(result.patch, /\+listed-despite-config\.txt\n/);
});

test('every published copy says Git status can contact GitHub and when a folder has no patch', async () => {
  // Site r9 codex F1 and F4, HARDEN-U codex r1 F7, site r10 codex F1.
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const read = (rel) => readFileSync(join(root, rel), 'utf8');
  const { llmsTxt } = await import('../src/docs.js');
  const plain = (text) => text.replace(/<\/?code>/g, '`').replace(/ <!-- claim:C\d+ -->/g, '');
  const warning = 'The browser and iPhone load Git status in the live Changes view of a Git checkout. The host runs `git status` in the session folder with your Git configuration, so Git can run the clean filters that configuration sets. When the GitHub CLI is installed, Git status can run `gh auth status`, which can make network requests.';
  const gh = 'When the GitHub CLI is installed, Git status can run `gh auth status`, which can make network requests.';
  const copies = [
    'README.md', 'site/index.md', 'site/index.html', 'docs/CLAIMS.md', 'packages/host/src/docs.js',
    'packages/host/src/ops.js', 'docs/generated/cortex-host.llms.txt', 'docs/generated/openapi.json',
  ];
  for (const [label, copy] of [...copies.map((file) => [file, read(file)]), ['live guide', llmsTxt()]]) {
    const text = plain(copy);
    assert.ok(text.includes(warning), label);
    assert.doesNotMatch(text, /signed in to with that sign-in/, label);
  }
  for (const file of sources) assert.ok(!plain(read(file)).replaceAll(warning, '').includes(gh), file);
  for (const rel of ['README.md', 'docs/CLAIMS.md']) {
    const text = read(rel);
    assert.match(text, /Without a turn, a folder outside Git has no patch\./, rel);
    assert.doesNotMatch(text.replaceAll('Without a turn, a folder outside Git has no patch.', ''), /A folder outside Git has no patch/, rel);
  }
  assert.match(read('README.md'), /`sessions\.changes` returns a bounded Git patch against the last commit, or an empty tree before the first commit, when no turn is requested; a folder outside Git returns no patch\./);
  assert.ok(OPS.find((op) => op.name === 'git.status').summary.includes(warning));
  // HARDEN-U codex r1 F1 and HARDEN-V grok r1 F1 stay open; the push copy states the remaining local-destination case.
  for (const text of [read('README.md'), read('docs/CLAIMS.md'), OPS.find((op) => op.name === 'git.push').summary]) {
    assert.match(text, /For a local destination, Cortex checks the folder before and after Git receives the push; a process that can write in that folder can still send it to another repository, and Cortex can still report the push as succeeded\./);
  }
});

test('a review before the first commit says it compares against an empty tree', async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-empty-tree-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'first.txt'), 'one\n');
  const result = await changes(repo);
  assert.equal(result.git, true, result.summary);
  assert.match(result.summary, /^1 file changed against an empty tree, before the first commit: 1 line added, 0 removed\.$/);
  assert.doesNotMatch(result.summary, /since the last commit/);
});

test('the published Review sentences are upper bounds in every copy', async () => {
  // Desk R70 (site round 19 checkpoint): the Review card, data section and decide reply state upper bounds the code holds,
  // and the case sentences that drew findings in site rounds 16 to 19 are cut from every public copy.
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const read = (rel) => readFileSync(join(root, rel), 'utf8');
  const { llmsTxt } = await import('../src/docs.js');
  const plain = (text) => text.replace(/<\/?code>/g, '`').replace(/ <!-- claim:C\d+ -->/g, '').replace(/<[^>]+>/g, '');
  const claims = read('docs/CLAIMS.md').split('\n');
  const cell = (id) => claims.find((line) => line.startsWith(`| ${id} |`)).split(' | ')[1];
  const summary = OPS.find((op) => op.name === 'sessions.changes').summary;
  const review = [summary, cell('C7'), ...['README.md', 'site/index.md', 'site/index.html'].map(read).map(plain)];
  for (const text of review) {
    assert.match(text, /The host runs Git with some settings of its own, so the list and the patch can differ from `?git status`? and `?git diff`?: some files are listed without their contents, some repository layouts are refused with a reason, and an unusual file name, index state or setting can change how a file is shown or leave it out\./);
    assert.match(text, /The review summary identifies truncation at the response character limit or the new-file limit/);
  }
  const copies = [...review, cell('C26'), cell('C200'), cell('C203'), llmsTxt()];
  for (const text of copies) {
    for (const old of [/cone sparse/, /skip-worktree/, /kept on disk/, /replacement character/, /info\/exclude ignore them/,
      /marked when incomplete/, /A rename is shown/, /Completions go only/, /records that server/, /fresh=true/,
      /unless a configured model server or ACP agent uses the ID/, /Restoring it brings/, /Restore protects/, /sends a Deny instead/,
      /model ID names/, /contact only the peer origins/, /decision the agent received/, /Git status runs `gh/]) {
      assert.doesNotMatch(text, old);
    }
  }
  for (const text of [read('README.md'), read('site/index.md'), plain(read('site/index.html')), cell('C200'), llmsTxt()]) {
    assert.match(text, /Restore can overwrite, recreate or delete files in the session folder to match a checkpoint, and can overwrite, recreate or delete an ignored file/);
  }
  // Site round 21 codex F2: mode 0600 holds only where the file system enforces POSIX file modes; on Windows the host does not limit access.
  for (const text of [read('README.md'), read('site/index.md'), read('site/index.html'), llmsTxt()].map(plain)) {
    assert.match(text, /The host stores only SHA-256 hashes of tokens it issues to paired devices in `devices\.json`\. Where the file system enforces POSIX file modes, the owner token file and `devices\.json` are mode 0600\. On Windows the host does not limit who can read these files; Windows permissions decide that\./);
    assert.match(text, /The calling host stores the peer’s full device token in `peers\.json`, which is mode 0600 where the file system enforces POSIX file modes\. On Windows the host does not limit who can read that file; Windows permissions decide that\./);
  }
  assert.match(cell('C25'), /Where the file system enforces POSIX file modes, the owner and device files are mode 0600; on Windows the host does not limit who can read them$/);
  assert.match(cell('C187'), /mode 0600 where the file system enforces POSIX file modes; on Windows the host does not limit who can read it\./);
  for (const text of [read('README.md'), read('site/index.md'), read('site/index.html'), llmsTxt(), cell('C25'), cell('C187')].map(plain)) {
    for (const old of [/The owner token file is mode 0600\./, /also mode 0600\./, /in mode 0600 `peers/, /verified mode-0600/, /The owner file is mode 0600/]) {
      assert.doesNotMatch(text, old);
    }
  }
  // Site round 20 codex F7: requests can pass through a proxy Node is set to use; the peer sentence says so.
  for (const text of [read('README.md'), read('site/index.md'), plain(read('site/index.html')), cell('C26'), llmsTxt()]) {
    assert.match(text, /If Node is set to use a proxy from the environment \(`NODE_USE_ENV_PROXY`\), the host’s HTTP requests, to model servers, peers and the push service included, can go through that proxy, and the proxy can read any request sent over plain HTTP\./);
  }
  for (const text of [read('README.md'), read('site/index.md'), plain(read('site/index.html')), cell('C191'), llmsTxt()]) {
    assert.match(text, /Peer operations send their requests to the peer origins you add, through a proxy if Node is set to use one\./);
  }
  for (const text of [read('site/index.md'), plain(read('site/index.html'))]) {
    assert.match(text, /The reply gives the decision the host recorded, which can be a Deny where the answer was Allow\./);
  }
});

test('an untracked nested repository is listed as its folder and marks the patch incomplete', async (t) => {
  // Site round 15 codex F4: Git lists an untracked nested repository as "nested/" and never its files.
  const work = join(rootDir(t), 'outer');
  mkdirSync(work, { mode: 0o700 });
  git(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'base.txt'), 'base\n');
  git(work, ['add', 'base.txt']);
  git(work, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  mkdirSync(join(work, 'nested'));
  git(join(work, 'nested'), ['init', '-q']);
  writeFileSync(join(work, 'nested', 'note.txt'), 'inside\n');
  writeFileSync(join(work, 'plain.txt'), 'plain\n');
  const result = await changes(work);
  assert.equal(result.git, true, result.summary);
  assert.deepEqual(result.files.map((file) => [file.path, file.change, file.added]), [['nested/', 'new', null], ['plain.txt', 'new', 1]]);
  assert.equal(result.truncated, true, result.summary);
  assert.match(result.summary, /1 untracked nested Git repository is listed as a folder, without its files\./);
  assert.doesNotMatch(result.patch, /inside/);
  assert.match(result.patch, /\n\+plain\n/);
});

test('binary changes are listed without their contents and mark the patch incomplete', async (t) => {
  // Site round 16 codex F3: Git prints only "Binary files … differ" for a binary file, so the patch lacks its contents.
  const work = join(rootDir(t), 'bin');
  mkdirSync(work, { mode: 0o700 });
  git(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'image.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
  writeFileSync(join(work, 'notes.txt'), 'one\n');
  git(work, ['add', 'image.bin', 'notes.txt']);
  git(work, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  writeFileSync(join(work, 'image.bin'), Buffer.from([0, 9, 9, 9, 0, 255]));
  writeFileSync(join(work, 'fresh.bin'), Buffer.from([0, 7, 0, 7]));
  const result = await changes(work);
  assert.equal(result.git, true, result.summary);
  assert.deepEqual(result.files.map((file) => [file.path, file.change, file.added]), [['image.bin', 'modified', null], ['fresh.bin', 'new', null]]);
  assert.equal(result.truncated, true, result.summary);
  assert.match(result.summary, /2 binary files are listed without their contents\./);
  assert.match(result.patch, /^Binary files /m);

  writeFileSync(join(work, 'image.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
  rmSync(join(work, 'fresh.bin'));
  writeFileSync(join(work, 'notes.txt'), 'Binary files are not here, they differ\n');
  const text = await changes(work);
  assert.equal(text.truncated, false, text.summary);
  assert.doesNotMatch(text.summary, /binary/);
});

test('a file removed from the index but kept on disk is listed as new, and the patch shows it deleted and added', async (t) => {
  const work = join(rootDir(t), 'cached');
  mkdirSync(work, { mode: 0o700 });
  git(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'keep.txt'), 'kept\n');
  git(work, ['add', 'keep.txt']);
  git(work, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  git(work, ['rm', '-q', '--cached', 'keep.txt']);
  const result = await changes(work);
  assert.equal(result.git, true, result.summary);
  assert.deepEqual(result.files.map((file) => [file.path, file.change]), [['keep.txt', 'new']]);
  assert.match(result.patch, /deleted file mode[\s\S]*\n-kept\n/);
  assert.match(result.patch, /new file mode[\s\S]*\n\+kept\n/);
});

test('a file removed from the index and then ignored is listed as deleted', async (t) => {
  // Site round 17 codex F1: an ignore rule hides the kept copy from the untracked list, so only the deletion shows.
  const work = join(rootDir(t), 'cached-ignored');
  mkdirSync(work, { mode: 0o700 });
  git(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'keep.txt'), 'kept\n');
  git(work, ['add', 'keep.txt']);
  git(work, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  git(work, ['rm', '-q', '--cached', 'keep.txt']);
  writeFileSync(join(work, '.git', 'info', 'exclude'), 'keep.txt\n');
  const result = await changes(work);
  assert.equal(result.git, true, result.summary);
  assert.deepEqual(result.files.map((file) => [file.path, file.change]), [['keep.txt', 'deleted']]);
  assert.match(result.patch, /deleted file mode[\s\S]*\n-kept\n/);
  assert.doesNotMatch(result.patch, /new file mode/);
});

test('a file removed from the index and named only by a configured excludes file is still listed as new', async (t) => {
  // Site round 18 Grok F3: Cortex runs Git with core.excludesFile=/dev/null, so only the repository's ignore files hide the kept copy.
  const root = rootDir(t);
  const work = join(root, 'cached-configured');
  mkdirSync(work, { mode: 0o700 });
  git(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'keep.txt'), 'kept\n');
  git(work, ['add', 'keep.txt']);
  git(work, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  git(work, ['rm', '-q', '--cached', 'keep.txt']);
  writeFileSync(join(root, 'configured-excludes'), 'keep.txt\n');
  git(work, ['config', 'core.excludesFile', join(root, 'configured-excludes')]);
  assert.equal(git(work, ['ls-files', '--others', '--exclude-standard']).trim(), '');
  const result = await changes(realpathSync(work));
  assert.equal(result.git, true, result.summary);
  assert.deepEqual(result.files.map((file) => [file.path, file.change]), [['keep.txt', 'new']]);
  assert.match(result.patch, /deleted file mode[\s\S]*\n-kept\n/);
  assert.match(result.patch, /new file mode[\s\S]*\n\+kept\n/);
});

test('a file whose binary bytes come after the start Git checks is shown as text in the patch', async (t) => {
  // Site round 17 codex F12: Git looks for binary content only in a file's first 8,000 bytes.
  const work = join(rootDir(t), 'late-binary');
  mkdirSync(work, { mode: 0o700 });
  git(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'notes.txt'), 'one\n');
  git(work, ['add', 'notes.txt']);
  git(work, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  writeFileSync(join(work, 'late.dat'), Buffer.concat([Buffer.from('a'.repeat(9000) + '\n'), Buffer.from([0, 1, 2, 0, 10])]));
  const result = await changes(work);
  assert.equal(result.git, true, result.summary);
  assert.deepEqual(result.files.map((file) => [file.path, file.change]), [['late.dat', 'new']]);
  assert.doesNotMatch(result.patch, /^Binary files /m);
  assert.ok(result.patch.includes('\0'), 'the bytes after the checked start reach the patch');
});

test('a clone made with git clone --shared is refused because its objects live outside it', async (t) => {
  const root = rootDir(t);
  const source = join(root, 'source');
  mkdirSync(source, { mode: 0o700 });
  git(source, ['init', '-q', '-b', 'main']);
  writeFileSync(join(source, 'a.txt'), 'a\n');
  git(source, ['add', 'a.txt']);
  git(source, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  const clone = join(root, 'clone');
  execFileSync('git', ['clone', '-q', '--shared', source, clone]);
  writeFileSync(join(clone, 'a.txt'), 'changed\n');
  const result = await changes(clone);
  assert.equal(result.git, false);
  assert.match(result.summary, /objects\/info\/alternates names an object directory outside the repository/);
  assert.deepEqual(result.files, []);
});
