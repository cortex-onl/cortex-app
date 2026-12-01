import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const check = (cwd) => spawnSync(process.execPath, ['scripts/check-claims.mjs'], { cwd, encoding: 'utf8' });

function changedCopy(t, file, transform) {
  const temp = mkdtempSync(join(tmpdir(), 'cortex-claims-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  cpSync(repo, temp, { recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path)) });
  const changed = join(temp, file);
  writeFileSync(changed, transform(readFileSync(changed, 'utf8')));
  return check(temp);
}

test('the real repository has proofs for its public claims', () => {
  const result = check(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /claims: \d+ rows checked/);
});

test('the claims check refuses an untagged sentence in a required section', (t) => {
  const result = changedCopy(t, 'site/index.html', (html) => html.replace(
    '<section id="data" data-claims="required">', '<section id="data" data-claims="required"><p>Unsupported fixture claim.</p>',
  ));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /missing claim tag for Unsupported fixture claim/);
});

test('the claims check refuses a stale scorecard line count', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(/The host source is [\d,]+ lines/, 'The host source is 0 lines'));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY.md: stale source line counts/);
});

test('the claims check refuses a stale scorecard tally', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(/ahead on \d+ rows/, 'ahead on 0 rows'));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY.md: stale scorecard tally/);
});

test('the claims check refuses a trailing digit in the last scorecard count', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('behind on 8.', 'behind on 80.'));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY.md: stale scorecard tally/);
});

test('the claims check refuses an Ahead or Level row without a dated T3 Code source', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(/^(\| 30 \|.*?)Read \d{4}-\d{2}-\d{2}: \S+( and \S+)?/m, '$1Not read.'));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 30 is in Ahead today without a dated T3 Code source/);
});

const row = (n) => new RegExp(`^\\| ${n} \\|.*$`, 'm');
const cell = (line, index, value) => {
  const cells = line.split(/(?<!\\)\|/);
  cells[index + 1] = ` ${value} `;
  return cells.join('|');
};

test('the claims check refuses a Level row without a dated T3 Code source', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(31), (line) => cell(line, 3, 'Not read.')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 31 is in Level without a dated T3 Code source/);
});

test('the claims check refuses an impossible read date', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(30), (line) => line.replace(/Read \d{4}-\d{2}-\d{2}:/, 'Read 2026-13-45:')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 30 is in Ahead today without a dated T3 Code source/);
});

test('the claims check refuses a T3 Code source with no document path', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(30),
    (line) => cell(line, 3, 'Read 2026-12-01: https://github.com/pingdotgg/t3code/')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 30 cites T3 Code without a document path/);
});

test('the claims check refuses a blank or unknown check', (t) => {
  const blank = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(30), (line) => cell(line, 4, '')));
  assert.equal(blank.status, 1, blank.stdout);
  assert.match(blank.stderr, /row 30 is in Ahead today without a check/);
  const unknown = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(30),
    (line) => cell(line, 4, 'Test "nonexistent test with exact proposal-only argv" in `packages/host/test/memory.test.js`')));
  assert.equal(unknown.status, 1, unknown.stdout);
  assert.match(unknown.stderr, /row 30's check names a test that does not exist/);
  const path = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(32), (line) => cell(line, 4, '`node --test packages/host/test/nothing.test.js`')));
  assert.equal(path.status, 1, path.stdout);
  assert.match(path.stderr, /row 32's check names a path that does not exist/);
});

test('the claims check reads scorecard rows as Markdown renders them', (t) => {
  const bare = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(30), (line) => line.replace(/^\| /, '')));
  assert.equal(bare.status, 0, bare.stderr);
  const escaped = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(30), (line) => line.replace('On request', 'On request (a \\| b)')));
  assert.equal(escaped.status, 0, escaped.stderr);
  const unsourced = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(30),
    (line) => cell(cell(line, 3, ''), 4, '').replace(/^\| /, '')).replace(/ahead on (\d+) rows/, (_, n) => `ahead on ${n - 1} rows`));
  assert.equal(unsourced.status, 1, unsourced.stdout);
  assert.match(unsourced.stderr, /row 30 is in Ahead today without a dated T3 Code source/);
  assert.match(unsourced.stderr, /stale scorecard tally/);
});

test('the claims check counts scorecard rows regardless of cell spacing', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(/^\| 1 \|.+$/m,
    (line) => line.split('|').map((cell) => cell.trim()).join('|')));
  assert.equal(result.status, 0, result.stderr);
});

test('the claims check refuses a row with a test name that does not exist', (t) => {
  const result = changedCopy(t, 'docs/CLAIMS.md', (md) => md.replace(
    'test: "an approval for a local file replacement shows removals and additions"', 'test: "nonexistent fixture test"',
  ));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /C6: no test named "nonexistent fixture test"/);
});
