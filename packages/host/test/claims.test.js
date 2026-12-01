import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const check = (cwd) => spawnSync(process.execPath, ['scripts/check-claims.mjs'], { cwd, encoding: 'utf8' });
const row = (n) => new RegExp(`^\\| ${n} \\|.*$`, 'm');
const cell = (line, index, value) => {
  const cells = line.split(/(?<!\\)\|/);
  cells[index + 1] = ` ${value} `;
  return cells.join('|');
};

// Copy the repository, change one file and run the check there. The fixture must change the file, so a test
// cannot pass because its text no longer matches the page. prepare(temp) can add files around the copy.
function changedCopy(t, file, transform, prepare) {
  const temp = mkdtempSync(join(tmpdir(), 'cortex-claims-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  cpSync(repo, temp, { recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path)) });
  const changed = join(temp, file);
  const before = readFileSync(changed, 'utf8');
  const after = transform(before);
  assert.notEqual(after, before, `the fixture changed ${file}`);
  writeFileSync(changed, after);
  prepare?.(temp);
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
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 3, 'Not read.')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 8 is in Ahead today without a dated T3 Code source/);
});

test('the claims check refuses a Level row without a dated T3 Code source', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(31), (line) => cell(line, 3, 'Not read.')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 31 is in Level without a dated T3 Code source/);
});

test('the claims check refuses an impossible read date', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => line.replace(/Read \d{4}-\d{2}-\d{2}:/, 'Read 2026-13-45:')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 8 is in Ahead today without a dated T3 Code source/);
});

test('the claims check refuses a T3 Code source that is not a file link right after the read date', (t) => {
  for (const source of [
    'Read 2026-12-01: https://github.com/pingdotgg/t3code/',
    'Read 2026-12-01: pending; https://github.com/pingdotgg/t3code/blob/main/README.md',
    'Read 2026-12-01: https://github.com/pingdotgg/t3code/tree/main/docs',
    'Read 2026-12-01: https://github.com/pingdotgg/t3code/blob/main/README.md and https://github.com/pingdotgg/t3code/blob/main/docs',
  ]) {
    const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 3, source)));
    assert.equal(result.status, 1, `${source}\n${result.stdout}`);
    assert.match(result.stderr, /row 8 cites T3 Code without a file link right after the read date/);
  }
  const anchored = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 3, 'Read 2026-12-01: https://github.com/pingdotgg/t3code/blob/89ba000/apps/server/src/a.test.ts#L1-L9')));
  assert.equal(anchored.status, 0, anchored.stderr);
});

test('the claims check refuses a blank or unknown check', (t) => {
  const blank = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 4, '')));
  assert.equal(blank.status, 1, blank.stdout);
  assert.match(blank.stderr, /row 8 is in Ahead today without a check/);
  const unknown = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, 'Test "nonexistent test with exact proposal-only argv" in `packages/host/test/memory.test.js`')));
  assert.equal(unknown.status, 1, unknown.stdout);
  assert.match(unknown.stderr, /row 8's check names a test that does not exist/);
  const path = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(32), (line) => cell(line, 4, '`node --test packages/host/test/nothing.test.js`')));
  assert.equal(path.status, 1, path.stdout);
  assert.match(path.stderr, /row 32's check names a path that does not exist/);
});

test('the claims check refuses a check path outside the repository', (t) => {
  let outside;
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 4, '`docs/../../cortex-claims-outside.txt`')),
    (temp) => {
      outside = join(dirname(temp), 'cortex-claims-outside.txt');
      writeFileSync(outside, 'outside the repository\n');
    });
  t.after(() => rmSync(outside, { force: true }));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 8's check names a path that does not exist in this repository: docs\/\.\.\/\.\.\/cortex-claims-outside\.txt/);
});

test('the claims check refuses a test named in the wrong test file', (t) => {
  const name = 'a session runs a turn; an agent can wait for the end and read the answer';
  const wrong = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, `Test "${name}" in \`packages/host/test/peers.test.js\``)));
  assert.equal(wrong.status, 1, wrong.stdout);
  assert.match(wrong.stderr, new RegExp(`row 8's check names a test that is not in packages/host/test/peers.test.js: "${name}"`));
  const right = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, `Test "${name}" in \`packages/host/test/host.test.js\``)));
  assert.equal(right.status, 0, right.stderr);
});

test('the claims check refuses a second scored section', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('## How to change a row',
    '## Level\n\n| # | Row | Cortex | T3 Code | Check |\n|---|---|---|---|---|\n| 34 | Extra | Fixture. | Fixture. | |\n\n## How to change a row'));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the section "Level" appears 2 times/);
  const other = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('## How to change a row',
    '## Level, continued\n\n| # | Row | Cortex | T3 Code | Check |\n|---|---|---|---|---|\n| 34 | Extra | Fixture. | Fixture. | |\n\n## How to change a row'));
  assert.equal(other.status, 1, other.stdout);
  assert.match(other.stderr, /unexpected section "Level, continued"/);
});

test('the claims check reads the row 7 line counts from its Cortex cell', (t) => {
  const moved = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(7), (line) => {
    const counts = /The host source is [\d,]+ lines and browser assets are [\d,]+ lines by `wc -l`\./.exec(line)[0];
    const zero = line.replace(counts, 'The host source is 0 lines and browser assets are 0 lines by `wc -l`.');
    return cell(zero, 4, `${counts} \`node scripts/check-claims.mjs\` checks the line counts.`);
  }));
  assert.equal(moved.status, 1, moved.stdout);
  assert.match(moved.stderr, /stale source line counts/);
  const bare = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(7), (line) => line.replace(/^\| /, '')));
  assert.equal(bare.status, 0, bare.stderr);
});

test('the claims check counts a not assessed row in the tally sentence', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(' One row is not assessed.', ''));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /stale scorecard tally\. Expected: .* One row is not assessed\./);
});

test('the claims check reads scorecard rows as Markdown renders them', (t) => {
  const bare = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => line.replace(/^\| /, '')));
  assert.equal(bare.status, 0, bare.stderr);
  // An escaped pipe stays inside its cell: without that rule the row has six cells and fails.
  const escaped = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => line.replace('as plain text', 'as plain text (a \\| b)')));
  assert.equal(escaped.status, 0, escaped.stderr);
  const unsourced = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(cell(line, 3, ''), 4, '').replace(/^\| /, '')).replace(/ahead on (\d+) rows/, (_, n) => `ahead on ${n - 1} rows`));
  assert.equal(unsourced.status, 1, unsourced.stdout);
  assert.match(unsourced.stderr, /row 8 is in Ahead today without a dated T3 Code source/);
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
