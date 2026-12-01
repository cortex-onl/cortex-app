import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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
