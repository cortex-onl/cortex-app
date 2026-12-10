import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { sources } from '../../../scripts/promise-sweep.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const check = (cwd) => spawnSync(process.execPath, ['scripts/check-claims.mjs'], { cwd, encoding: 'utf8' });
const row = (n) => new RegExp(`^\\| ${n} \\|.*$`, 'm');
const cell = (line, index, value) => {
  const cells = line.split(/(?<!\\)\|/);
  cells[index + 1] = ` ${value} `;
  return cells.join('|');
};
const checkOf = (line) => line.split(/(?<!\\)\|/)[5].trim();
const table = '| # | Row | Cortex | T3 Code | Check |\n|---|---|---|---|---|\n| 34 | Extra | Fixture. | Fixture. | |\n';

// Copy the repository, change one file and run the check there. The fixture must change the file, so a test
// cannot pass because its text no longer matches the page. Each copy is the repo folder inside its own private
// parent, so prepare(temp) can add files in the copy or beside it in dirname(temp) without touching a shared path.
function changedCopy(t, file, transform, prepare) {
  const parent = mkdtempSync(join(tmpdir(), 'cortex-claims-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const temp = join(parent, 'repo');
  cpSync(repo, temp, { recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path)) });
  const changed = join(temp, file);
  const before = readFileSync(changed, 'utf8');
  const after = transform(before, temp);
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
    'Read 2026-12-01: https://github.com/pingdotgg/t3code/blob/../../../README.md',
    'Read 2026-12-01: https://github.com/pingdotgg/t3code/blob/main/docs/%2e%2e/README.md',
    'Read 2026-12-01: https://github.com/pingdotgg/t3code/blob/main/docs%2fuser/README.md',
    'See https://github.com/pingdotgg/t3code/tree/main/docs. Read 2026-12-01: https://github.com/pingdotgg/t3code/blob/main/README.md',
    'See http://example.com/t3code.md. Read 2026-12-01: https://github.com/pingdotgg/t3code/blob/main/README.md',
  ]) {
    const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 3, source)));
    assert.equal(result.status, 1, `${source}\n${result.stdout}`);
    assert.match(result.stderr, /row 8 cites T3 Code with a link that is not a T3 Code file, or without one right after the read date/);
  }
  const anchored = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 3, 'Read 2026-12-01: https://github.com/pingdotgg/t3code/blob/89ba000739860234ab35d78ea70b9084c81d23c7/apps/server/src/a.test.ts#L1-L9')));
  assert.equal(anchored.status, 0, anchored.stderr);
  const license = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 3, 'Read 2026-12-01: https://github.com/pingdotgg/t3code/blob/main/LICENSE')));
  assert.equal(license.status, 0, license.stderr);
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
  const outside = (temp) => writeFileSync(join(dirname(temp), 'cortex-claims-outside.txt'), 'outside the repository\n');
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 4, '`docs/../../cortex-claims-outside.txt`')), outside);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 8's check names a path that does not exist in this repository: docs\/\.\.\/\.\.\/cortex-claims-outside\.txt/);
  // Beside a test that exists, an absolute, parent-relative or home path is still resolved and refused.
  for (const path of ['/etc/hosts', '../cortex-claims-outside.txt', './../cortex-claims-outside.txt', '~/cortex-claims-outside.txt',
    '$HOME/cortex-claims-outside.txt', '${HOME}/cortex-claims-outside.txt', 'file:///etc/hosts']) {
    const beside = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 4, `${checkOf(line)} \`${path}\``)), outside);
    assert.equal(beside.status, 1, `${path}\n${beside.stdout}`);
    assert.ok(beside.stderr.includes(`row 8's check names a path that does not exist in this repository: ${path}`), beside.stderr);
  }
  const inside = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 4, `${checkOf(line)} \`docs/../README.md\``)));
  assert.equal(inside.status, 0, inside.stderr);
});

test('the claims check does not read tests from a test file that links outside the repository', (t) => {
  const name = 'a fixture test declared only in a file outside the repository';
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 4, `Test "${name}"`)), (temp) => {
    const outside = join(dirname(temp), 'outside.test.js');
    writeFileSync(outside, `import { test } from 'node:test';\ntest('${name}', () => {});\n`);
    symlinkSync(outside, join(temp, 'packages/host/test/zz-outside.test.js'));
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /packages\/host\/test\/zz-outside\.test\.js: the test file resolves outside this repository/);
  assert.ok(result.stderr.includes(`row 8's check names a test that does not exist: "${name}"`), result.stderr);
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
  // The file after "in" is read the way test files are indexed: any spacing, and ./ or a normalized path.
  for (const where of ['in  `packages/host/test/peers.test.js`', 'in `./packages/host/test/peers.test.js`', 'in `packages/host/src/../test/peers.test.js`']) {
    const spaced = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 4, `Test "${name}" ${where}`)));
    assert.equal(spaced.status, 1, `${where}\n${spaced.stdout}`);
    assert.ok(spaced.stderr.includes(`row 8's check names a test that is not in packages/host/test/peers.test.js: "${name}"`), spaced.stderr);
  }
  const unread = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, `Test "${name}" in \`packages/host/test/nothing.test.js\``)));
  assert.equal(unread.status, 1, unread.stdout);
  assert.match(unread.stderr, /row 8's check names tests in a test file this script cannot read: packages\/host\/test\/nothing\.test\.js/);
});

test('the claims check indexes active test declarations by the names Node shows', (t) => {
  const name = 'a fixture test inside a block comment';
  const commented = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, `Test "${name}" in \`packages/host/test/memory.test.js\``)),
  (temp) => appendFileSync(join(temp, 'packages/host/test/memory.test.js'), `\n/*\ntest('${name}', () => {});\n*/\n`));
  assert.equal(commented.status, 1, commented.stdout);
  assert.ok(commented.stderr.includes(`row 8's check names a test that does not exist: "${name}"`), commented.stderr);
  const pin = "the scorecard lists the memory row as not assessed until T3 Code's session code is read";
  const shown = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, `Test "${pin}" in \`packages/host/test/memory.test.js\``)));
  assert.equal(shown.status, 0, shown.stderr);
});

test('the claims check refuses a second scored section', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('## How to change a row',
    `## Level\n\n${table}\n## How to change a row`));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the section "Level" appears 2 times/);
  const other = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('## How to change a row',
    `## Level, continued\n\n${table}\n## How to change a row`));
  assert.equal(other.status, 1, other.stdout);
  assert.match(other.stderr, /unexpected section "Level, continued"/);
});

test('the claims check reads scorecard sections as Markdown renders them', (t) => {
  const fenced = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(/^## Level\n[\s\S]*?(?=^## Behind today)/m,
    (part) => `\`\`\`markdown\n${part}\`\`\`\n\n`));
  assert.equal(fenced.status, 1, fenced.stdout);
  assert.match(fenced.stderr, /fenced code is forbidden/);
  const setext = changedCopy(t, 'docs/SUPERIORITY.md', (md) => `${md}\nLevel\n-----\n\n${table}`);
  assert.equal(setext.status, 1, setext.stdout);
  assert.match(setext.stderr, /Setext underlines are forbidden/);
  const howTo = changedCopy(t, 'docs/SUPERIORITY.md', (md) => `${md}\n${table}`);
  assert.equal(howTo.status, 1, howTo.stdout);
  assert.match(howTo.stderr, /a table outside the scored sections \(under "How to change a row"\)/);
});

test('the claims check refuses a row number used twice', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(7), (line) => `${line}\n${line.replace(
    /The host source is [\d,]+ lines and browser assets are [\d,]+ lines/, 'The host source is 0 lines and browser assets are 0 lines')}`)
    .replace(/ahead on (\d+) rows/, (_, n) => `ahead on ${Number(n) + 1} rows`));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 7 appears 2 times/);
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
  assert.equal(bare.status, 1, bare.stdout);
  assert.match(bare.stderr, /a table body row must have both outer pipes/);
});

test('the claims check counts a not assessed row in the tally sentence', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(' One row is not assessed.', ''));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /stale scorecard tally\. Expected: .* One row is not assessed\./);
});

test('the claims check reads scorecard rows as Markdown renders them', (t) => {
  const bare = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => line.replace(/^\| /, '')));
  assert.equal(bare.status, 1, bare.stdout);
  assert.match(bare.stderr, /a table body row must have both outer pipes/);
  // An escaped pipe stays inside its cell: without that rule the row has six cells and fails.
  const escaped = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => line.replace('as plain text', 'as plain text (a \\| b)')));
  assert.equal(escaped.status, 0, escaped.stderr);
  const unsourced = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(cell(line, 3, ''), 4, '')).replace(/ahead on (\d+) rows/, (_, n) => `ahead on ${n - 1} rows`));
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

test('the claims check resolves parent segments after following directory links', (t) => {
  const path = 'docs/fixture-dir/../README.md';
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, '`' + path + '`')), (temp) => {
    const outside = join(dirname(temp), 'outside');
    mkdirSync(outside);
    // Both files exist, so the refusal depends on how the parent segment is resolved.
    writeFileSync(join(temp, 'docs/README.md'), 'inside the repository\n');
    writeFileSync(join(dirname(temp), 'README.md'), 'outside the repository\n');
    symlinkSync(outside, join(temp, 'docs/fixture-dir'), 'dir');
  });
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes("row 8's check names a path that does not exist in this repository: " + path), result.stderr);
});

test('the claims check recognizes a root file as evidence', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, '`README.md`')));
  assert.equal(result.status, 0, result.stderr);
});

function assertMissingCheckPath(t, path) {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, checkOf(line) + ' `"' + path + '"`')));
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes("row 8's check names a path that does not exist in this repository: " + path), result.stderr);
}

test('the claims check refuses a missing root Check file beside valid evidence', (t) => {
  assertMissingCheckPath(t, 'MISSING.md');
});

test('the claims check refuses a missing Check file in a dot directory', (t) => {
  assertMissingCheckPath(t, '.github/MISSING.md');
});

test('the claims check accepts an absolute path to an indexed test file', (t) => {
  const name = 'a session runs a turn; an agent can wait for the end and read the answer';
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md, temp) => md.replace(row(8),
    (line) => cell(line, 4, 'Test "' + name + '" in `' + join(temp, 'packages/host/test/host.test.js') + '`')));
  assert.equal(result.status, 0, result.stderr);
});

test('the claims check refuses a test assigned to an existing unindexed file', (t) => {
  const name = 'a session runs a turn; an agent can wait for the end and read the answer';
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, 'Test "' + name + '" in `packages/host/src/util.js`')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /names tests in a test file this script cannot read: packages\/host\/src\/util\.js/);
});

test('the claims check refuses a Level section inside an HTML comment', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(/^## Level\n[\s\S]*?(?=^## Behind today)/m,
    (part) => '<!--\n' + part + '-->\n\n'));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY\.md:\d+: HTML is forbidden/);
});

test('the claims check refuses a four-cell delimiter', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('|---|---|---|---|---|', '|---|---|---|---|'));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY\.md:\d+: table delimiter must be exactly/);
});

test('the claims check refuses swapped table header labels', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('| # | Row | Cortex | T3 Code | Check |',
    '| # | Row | Cortex | Check | T3 Code |'));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY\.md:\d+: table header must be exactly/);
});

test('the claims check requires the exact title on line one', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('# Scorecard against T3 Code', '## Level'));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY\.md:1: first line must be exactly/);
});

test('the claims check refuses out-of-order scorecard headings', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(/^## Ahead today\n[\s\S]*?(?=^## Behind today)/m,
    (part) => part.replace(/^(## Ahead today\n[\s\S]*?)(## Level\n[\s\S]*)$/m, '$2$1')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY\.md:\d+: expected section "Ahead today" before "Level"/);
});

test('the claims check refuses indented blocks and blockquotes', (t) => {
  for (const line of ['    indented code', '\tindented code', '> quotation']) {
    const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('## Not assessed', line + '\n\n## Not assessed'));
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /docs\/SUPERIORITY\.md:\d+: (?:scorecard lines must start at the left margin|blockquotes are forbidden)/);
  }
});

const t3Blob = 'https://github.com/pingdotgg/t3code/blob/';

test('the claims check refuses a dated source hidden in an HTML comment', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 3, '<!-- Read 2026-12-01: ' + t3Blob + 'main/README.md -->')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY\.md:\d+: HTML is forbidden/);
});

test('the claims check refuses a Check citation hidden in an HTML comment', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, '<!-- ' + checkOf(line) + ' -->')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY\.md:\d+: HTML is forbidden/);
});

test('the claims check requires a bare URL after the read date', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 3, 'Read 2026-12-01: [README](' + t3Blob + 'main/README.md)')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /docs\/SUPERIORITY\.md:\d+: row 8: T3 Code source URLs must be bare/);
});

test('the claims check refuses a relative Markdown link beside a bare source', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 3, 'Read 2026-12-01: ' + t3Blob + 'main/README.md and [tree](/pingdotgg/t3code/tree/main/docs)')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 8: T3 Code source URLs must be bare/);
});

test('the claims check refuses a dated URL inside an inline code span', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 3, '`Read 2026-12-01: ' + t3Blob + 'main/README.md`')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 8: T3 Code source URLs must be bare/);
});

test('the claims check refuses an all-zero T3 Code ref', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 3, 'Read 2026-12-01: ' + t3Blob + '0'.repeat(40) + '/README.md')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 8 cites a T3 Code link with an all-zero ref/);
});

test('the claims check requires full commit refs for T3 Code application source', (t) => {
  for (const path of ['apps/server/src/a.ts', 'packages/shared/src/a.ts', '%61pps/server/src/a.ts']) {
    const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(5),
      (line) => cell(line, 3, 'Read 2026-12-01: ' + t3Blob + 'main/' + path)));
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /row 5 cites T3 Code application source without a full 40-character hexadecimal commit ref/);
  }
});

test('the claims check allows the T3 Code server manifest only in row 7', (t) => {
  for (const [id, path] of [[6, 'apps/server/package.json'], [14, 'apps/server/%70ackage.json']]) {
    const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(id),
      (line) => cell(line, 3, 'Read 2026-12-01: ' + t3Blob + 'main/' + path)));
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes('row ' + id + ' cites the T3 Code server manifest, which is allowed only for row 7'), result.stderr);
  }
});

test('the claims check does not index a test-shaped line inside a template literal', (t) => {
  const name = 'a fixture test inside template text';
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 4, 'Test "' + name + '"')),
    (temp) => writeFileSync(join(temp, 'packages/host/test/template.test.js'),
      ['const template = `', "test('" + name + "', () => {});", '`;', ''].join('\n')));
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes('names a test that does not exist: "' + name + '"'), result.stderr);
});

test('the claims check skips test-shaped text in nested templates', (t) => {
  const name = 'a fixture test inside nested template text';
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8), (line) => cell(line, 4, 'Test "' + name + '"')),
    (temp) => writeFileSync(join(temp, 'packages/host/test/template.test.js'),
      ['const template = `outer ${{ value: `inner', "test('" + name + "', () => {});", '`}.value}`;', ''].join('\n')));
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes('names a test that does not exist: "' + name + '"'), result.stderr);
});

test('the claims check indexes a CRLF-continued test name as Node shows it', (t) => {
  assertContinuedName(t, '\r\n');
});

test('the claims check decodes the other JavaScript line continuations too', (t) => {
  for (const continuation of ['\r', '\u2028', '\u2029', '\n']) assertContinuedName(t, continuation);
});

function assertContinuedName(t, continuation) {
  const file = 'packages/host/test/continuation.test.js';
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, 'Test "joinedname" in `' + file + '`')), (temp) => {
    writeFileSync(join(temp, file), "import { test } from 'node:test';\n" + "test('joined\\" + continuation + "name', () => {});\n");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const actual = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { cwd: temp, env, encoding: 'utf8' });
    assert.equal(actual.status, 0, actual.stderr);
    assert.match(actual.stdout, /ok 1 - joinedname/);
  });
  assert.equal(result.status, 0, result.stderr);
}

test('the claims check refuses a claim outside the Claims we make registry', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, 'See claim C999.')), (temp) => {
    appendFileSync(join(temp, 'docs/CLAIMS.md'),
      '\n## Fixture appendix\n\n| C999 | Fixture prose | `file: README.md` `has: Cortex` |\n');
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 8's check names a claim that does not exist: C999/);
});

test('the claims check refuses an outside test directory before listing its names', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md + '\n', (temp) => {
    const outside = join(dirname(temp), 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'outside-listing-sentinel.test.js'), '');
    const tests = join(temp, 'packages/host/test');
    rmSync(tests, { recursive: true });
    symlinkSync(outside, tests, 'dir');
  });
  assert.equal(result.status, 1, result.stdout);
  assert.doesNotMatch(result.stderr, /outside-listing-sentinel/);
  assert.match(result.stderr, /packages\/host\/test: the test directory must resolve inside this repository before its tests are listed/);
});

test('the claims check refuses a non-regular test file', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md + '\n',
    (temp) => mkdirSync(join(temp, 'packages/host/test/directory.test.js')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /packages\/host\/test\/directory\.test\.js: could not read a verified regular test file/);
});

test('the claims check refuses a dated URL inside double-backtick code', (t) => {
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 3, '``Read 2026-12-01: ' + t3Blob + 'main/README.md ``')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 8: T3 Code source URLs must be bare/);
});

test('the claims check refuses test text hidden in link markup', (t) => {
  const name = 'a session runs a turn; an agent can wait for the end and read the answer';
  const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
    (line) => cell(line, 4, '[check](README.md "' + name + '")')));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /row 8's check must use prose and balanced single-backtick code spans/);
});

// The separators are written as escapes so this file stays ASCII. The fixture source contains the raw characters.
function lineSeparatorSource(separator, body) {
  return 'import { test } from "node:test";\n' + body(separator);
}

function runFixtureTest(temp, file) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const actual = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { cwd: temp, env, encoding: 'utf8' });
  assert.equal(actual.status, 0, actual.stderr);
  return actual.stdout;
}

test('the claims check does not index a test call inside a string that contains U+2028 or U+2029', (t) => {
  const file = 'packages/host/test/line-separator.test.js';
  for (const separator of ['\u2028', '\u2029']) {
    const source = lineSeparatorSource(separator, (mark) =>
      'const s = "hello' + mark + 'test(\'phantom-ls\', () => {})";\n' + "test('real-one', () => {});\n");
    const hidden = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
      (line) => cell(line, 4, 'Test "phantom-ls" in `' + file + '`')), (temp) => {
      writeFileSync(join(temp, file), source);
      const stdout = runFixtureTest(temp, file);
      assert.match(stdout, /ok 1 - real-one/);
      assert.doesNotMatch(stdout, /phantom-ls/);
    });
    assert.equal(hidden.status, 1, hidden.stdout + hidden.stderr);
    assert.match(hidden.stderr, /row 8's check names a test that does not exist: "phantom-ls"/);
    const shown = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
      (line) => cell(line, 4, 'Test "real-one" in `' + file + '`')), (temp) => writeFileSync(join(temp, file), source));
    assert.equal(shown.status, 0, shown.stderr);
  }
});

test('the claims check names the unescaped pipe rule for a paragraph', (t) => {
  const paragraph = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('## Not assessed',
    'A paragraph with a pipe | in it.\n\n## Not assessed'));
  assert.equal(paragraph.status, 1, paragraph.stdout);
  assert.match(paragraph.stderr, /docs\/SUPERIORITY\.md:\d+: a line outside a table must not contain an unescaped \|/);
  assert.doesNotMatch(paragraph.stderr, /table header must be exactly/);
  for (const line of ['A paragraph with a pipe `|` in it.', 'A paragraph with a pipe \\| in it.']) {
    const allowed = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace('## Not assessed', line + '\n\n## Not assessed'));
    assert.equal(allowed.status, 0, line + '\n' + allowed.stderr);
  }
});

test('the scorecard publishes the unescaped pipe rule', () => {
  const md = readFileSync(join(repo, 'docs/SUPERIORITY.md'), 'utf8');
  assert.match(md, /A line outside a table must not contain an unescaped `\|`/);
});

test('the claims check refuses a missing Check file outside Ahead today and Level', (t) => {
  for (const id of [14, 30]) {
    const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(id),
      (line) => cell(line, 4, '`MISSING-NOT-A-FILE.md`')));
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, new RegExp("row " + id + "'s check names a path that does not exist in this repository: MISSING-NOT-A-FILE.md"));
  }
});

test('the claims check indexes a test name that contains U+2028 or U+2029', (t) => {
  const file = 'packages/host/test/line-separator-name.test.js';
  for (const separator of ['\u2028', '\u2029']) {
    const name = 'hello' + separator + 'world';
    const source = lineSeparatorSource(separator, (mark) => 'test("hello' + mark + 'world", () => {});\n');
    const result = changedCopy(t, 'docs/SUPERIORITY.md', (md) => md.replace(row(8),
      (line) => cell(line, 4, 'Test "' + name + '" in `' + file + '`')), (temp) => {
      writeFileSync(join(temp, file), source);
      const stdout = runFixtureTest(temp, file);
      assert.ok(stdout.includes('ok 1 - ' + name), stdout);
    });
    assert.equal(result.status, 0, result.stderr);
  }
});

const sweepCheck = (cwd) => spawnSync(process.execPath, ['scripts/promise-sweep.mjs', '--check'], { cwd, encoding: 'utf8' });
const generateSweep = (cwd) => spawnSync(process.execPath, ['scripts/promise-sweep.mjs'], { cwd, encoding: 'utf8' });

test('the promise sweep list is current and every unqualified data sentence has a claim tag or a bound note', () => {
  // Site round 22 checkpoint: each round found one more unconditional privacy sentence the last sweep had not listed.
  const result = sweepCheck(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /all unqualified on-topic sentences tagged or bounded/);
});

test('the promise sweep refuses a new unqualified data sentence that has no tag or bound note', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'cortex-sweep-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const temp = join(parent, 'repo');
  cpSync(repo, temp, { recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path)) });
  const file = join(temp, 'site/index.md');
  appendFileSync(file, '\nThe fixture paints a blue button.\n');
  const offTopic = sweepCheck(temp);
  assert.equal(offTopic.status, 1, offTopic.stdout);
  assert.match(offTopic.stderr, /PROMISE-SWEEP\.md is stale/);
  assert.doesNotMatch(offTopic.stderr, /no claim tag or bound note/);
  assert.equal(generateSweep(temp).status, 0);
  assert.equal(sweepCheck(temp).status, 0);

  appendFileSync(file, '\nThe fixture token never leaves this machine.\n');
  const result = sweepCheck(temp);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /PROMISE-SWEEP\.md is stale/);
  assert.match(result.stderr, /no claim tag or bound note: site\/index\.md:\d+: The fixture token never leaves this machine\./);
  const generated = generateSweep(temp);
  assert.equal(generated.status, 0, generated.stderr);
  const current = sweepCheck(temp);
  assert.equal(current.status, 1, current.stdout);
  assert.doesNotMatch(current.stderr, /is stale/);
  assert.match(current.stderr, /no claim tag or bound note: site\/index\.md:\d+: The fixture token never leaves this machine\./);
});

function assertSweepRows(list, findings) {
  const rows = list.split('\n');
  for (const [sentence, ...files] of findings) {
    const row = rows.find((line) => line.endsWith(` | ${sentence} |`));
    assert.ok(row, sentence);
    const locations = row.split(' | ')[0].slice(2).split(' ');
    for (const file of files) assert.ok(locations.some((location) => location.startsWith(file + ':')), `${file}: ${sentence}`);
  }
}

test('the promise sweep lists the round 23 findings in their published copies', () => {
  const list = readFileSync(join(repo, 'docs/PROMISE-SWEEP.md'), 'utf8');
  const findings = [
    ['Cortex requests that the agent stop.', 'site/demo/app.js', 'packages/host/web/app.js', 'apps/ios/Cortex/Views/Screens.swift'],
    ['In a Git checkout, see the session folder’s changes since the last commit, or against an empty tree before the first commit, as a bounded patch.', 'site/index.html', 'site/index.md', 'README.md'],
    ['Return a bounded patch.', 'packages/host/src/ops.js', 'docs/generated/cortex-host.llms.txt', 'docs/generated/openapi.json'],
    ['Review a bounded patch of the changes in a Git checkout since its last commit, as described under Review', 'site/index.html', 'site/index.md'],
    ['The claim call POST /v1/pair accepts a one-time code in the JSON body.', 'site/index.html', 'site/index.md', 'README.md'],
    ['CORTEX_HOST_HOME changes the host folder.', 'site/index.html', 'site/index.md'],
    ['They go ahead in full.', 'site/index.html', 'site/index.md'],
    ['The site configuration sets a Content Security Policy with a same-origin default.', 'site/index.html', 'site/index.md', 'docs/CLAIMS.md'],
    ['The local tool loop asks about edits and commands unless you allowed that tool for this session.', 'site/demo/app.js', 'packages/host/web/app.js', 'apps/ios/Cortex/Views/Screens.swift'],
    ['Control grants host-account trust.', 'site/demo/app.js', 'packages/host/web/app.js'],
    ['Terminal runs a shell as the host account.', 'site/demo/app.js', 'packages/host/web/app.js'],
    ['Ask and edits ask Codex to turn web search off and to start no MCP servers.', 'site/demo/app.js', 'packages/host/web/app.js', 'apps/ios/Cortex/Views/Screens.swift'],
    ['The exec JSON fallback records reported edits after the folder and link checks.', 'site/demo/app.js', 'packages/host/web/app.js', 'apps/ios/Cortex/Views/Screens.swift'],
    ['The choice is kept in this browser and nowhere else.', 'site/site.js'],
    ['Live event feeds use HTTP.', 'site/index.html', 'site/index.md', 'README.md'],
    ['Use HTTP for live event feeds.', 'site/llms.txt', 'packages/host/src/docs.js'],
    ['The host rechecks the recorded folder’s identity before file I/O.', 'README.md', 'packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt'],
    ['Every ancestor of the push directory is checked.', 'packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt'],
    ['That request carries the method id.', 'packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt'],
    ['If you change what that ID names, a resumed session’s next turn can go to the new server or agent.', 'site/index.html', 'site/index.md', 'README.md', 'docs/CLAIMS.md', 'packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt'],
    ['Replay the saved session in this page.', 'site/demo/demo.js'],
    ['The browser app’s /v1 calls are answered here.', 'site/demo/demo.js'],
    ['Deny events are simulated in the page.', 'site/demo/demo.js'],
    ['The recorded person allowed this, so the recording has nothing after a refusal.', 'site/demo/demo.js'],
    ['Web Push opens a session link on the origin that sent the notification.', 'site/demo/app.js', 'packages/host/web/app.js'],
    ['Keep the current pairing for a malformed link.', 'site/demo/app.js', 'packages/host/web/app.js'],
    ['onClean commits the new token only after the old worker record is disarmed or gone.', 'site/demo/app.js', 'packages/host/web/app.js'],
    ['A failed disarm write throws before that and leaves the page token unchanged.', 'site/demo/app.js', 'packages/host/web/app.js'],
    ['Never caches /v1 data.', 'packages/host/web/sw.js'],
    ["The installed app and its worker share one record in the origin's IndexedDB.", 'packages/host/web/push-state.js'],
    ['The token lives in the keychain.', 'apps/ios/Cortex/HostClient.swift'],
  ];
  assertSweepRows(list, findings);
});

test('the promise sweep lists the round 24 findings and their published replacements as on-topic', () => {
  const list = readFileSync(join(repo, 'docs/PROMISE-SWEEP.md'), 'utf8');
  const [onTopic] = list.split('\n## Off-topic\n');
  assertSweepRows(onTopic, [
    ['Edits go ahead.', 'README.md'],
    ['Push and branch review cover the whole repository', 'site/demo/app.js', 'packages/host/web/app.js'],
    ['The warning relies on the agent’s reports.', 'README.md', 'packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt'],
    ['The host does not contact push services until a device is subscribed.', 'README.md'],
    ['A larger diff is replaced by a size notice.', 'README.md', 'packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt', 'docs/CLAIMS.md'],
    ['The replay works out session status and counts from the events shown so far and the visitor’s answers.',
      'site/demo/index.html', 'site/llms.txt', 'README.md', 'packages/host/src/docs.js', 'site/404.html', 'docs/CLAIMS.md'],
    ['To pair an iPhone, issue an invitation with read scope from Devices or with the CLI.',
      'site/index.html', 'site/index.md', 'site/llms.txt', 'packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt'],
  ]);
  assertSweepRows(list, [['… mode', 'packages/host/web/app.js', 'site/demo/app.js', 'apps/ios/Cortex/Models.swift']]);
  assert.doesNotMatch(list, /\bwaits? for you\b|Pair a phone from Devices, or with the CLI\./i);
  for (const file of [...sources, 'scripts/record-demo.mjs']) {
    assert.doesNotMatch(readFileSync(join(repo, file), 'utf8'), /events shown so far(?! and the visitor’s answers)/i, file);
  }
});

test('the promise sweep follows nearby data references and reads comments without mistaking a URL for one', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'cortex-sweep-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const temp = join(parent, 'repo');
  cpSync(repo, temp, { recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path)) });
  for (const [file, source] of [
    ['site/fixture.js', 'const url = "https://fixture.invalid/never";\n// The browser records the fixture.\n// It goes there.\n\n// They do so separately.'],
    ['apps/ios/Cortex/SweepFixture.swift', 'let url = #"https://fixture.invalid/never"#\n/// The Swift fixture ignores the result.\n/// That one stays.'],
    ['apps/android/app/src/main/SweepFixture.kt', 'val url = """https://fixture.invalid/never"""\n/* The Kotlin fixture closes the stream.\n * That one goes away. */'],
    ['site/fixture.html', '<!-- The HTML fixture reads a credential. --><p>They do so elsewhere.</p>'],
    ['site/fixture.md', 'The fixture sends the data. <!-- claim:C25 -->\nThat one goes there.\n\nIt goes elsewhere.'],
  ]) writeFileSync(join(temp, file), source);
  const result = generateSweep(temp);
  assert.equal(result.status, 0, result.stderr);
  const list = readFileSync(join(temp, 'docs/PROMISE-SWEEP.md'), 'utf8');
  const [onTopic, offTopic] = list.split('\n## Off-topic\n');
  for (const sentence of ['The browser records the fixture.', 'It goes there.', 'The Swift fixture ignores the result.',
    'That one stays.', 'The Kotlin fixture closes the stream.', 'That one goes away.',
    'The HTML fixture reads a credential.', 'That one goes there.']) {
    assert.ok(onTopic.includes(` | ${sentence} |`), sentence);
  }
  assert.match(onTopic, /site\/fixture\.js:3 .* It goes there\./);
  for (const sentence of ['They do so separately.', 'They do so elsewhere.', 'It goes elsewhere.']) {
    assert.ok(offTopic.includes(` | ${sentence} |`), sentence);
    assert.ok(!onTopic.includes(` | ${sentence} |`), sentence);
  }
  assert.doesNotMatch(list, /fixture\.invalid\/never/);
});

test('the promise sweep reads label fragments in JS, Swift and Kotlin interpolation branches', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'cortex-sweep-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const temp = join(parent, 'repo');
  cpSync(repo, temp, { recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path)) });
  const files = [
    'site/fixture.js', 'apps/ios/Cortex/SweepFixture.swift', 'apps/android/app/src/main/SweepFixture.kt',
  ];
  const labels = ['nothing waits for you', 'commands wait for you', 'edits and commands wait for you', 'Go'];
  const [full, edits, ask, short] = labels.map((label) => JSON.stringify(label));
  const branches = `mode == "full" ? ${full} : mode == "edits" ? ${edits} : ok ? ${ask} : ${short}`;
  const kotlinBranches = `if (mode == "full") ${full} else if (mode == "edits") ${edits} else if (ok) ${ask} else ${short}`;
  const fixtures = [
    'const label = `Label: ${\n  ' + branches + '\n}`;',
    'let label = """\nLabel: \\(\n  ' + branches + '\n)\n"""',
    'val label = """Label: ${\n  ' + kotlinBranches + '\n}"""',
  ];
  files.forEach((file, index) => writeFileSync(join(temp, file), fixtures[index]));
  const oldPairing = 'Pair a phone from Devices, or with the CLI.';
  writeFileSync(join(temp, 'site/fixture.md'), oldPairing);
  const generated = generateSweep(temp);
  assert.equal(generated.status, 0, generated.stderr);
  const list = readFileSync(join(temp, 'docs/PROMISE-SWEEP.md'), 'utf8');
  const [onTopic, offTopic] = list.split('\n## Off-topic\n');
  assertSweepRows(onTopic, labels.slice(0, 3).map((label) => [label, ...files]));
  assertSweepRows(onTopic, [[oldPairing, 'site/fixture.md']]);
  assertSweepRows(offTopic, [['Go', ...files], ['Label: …', ...files]]);
  assert.match(onTopic, /site\/fixture\.js:2 .* commands wait for you \|/);
});

test('the registry adapter status shows Untested in both site tables and the README', () => {
  const label = 'Untested';
  for (const [file, rowName] of [
    ['site/index.html', /Thirteen more adapters from the public Agent Client Protocol registry/],
    ['site/index.md', /Thirteen more adapters from the public Agent Client Protocol registry/],
    ['README.md', /Thirteen registry adapters/],
    ['docs/CLAIMS.md', /^\| C13 \|/],
  ]) {
    const rows = readFileSync(join(repo, file), 'utf8').split('\n').filter((line) => rowName.test(line));
    assert.ok(rows.length, file);
    for (const row of rows) assert.ok(row.includes(label), file);
  }
});

test('the browser URL instructions state the token selection and fallback', () => {
  const wording = 'The `url` command prints the browser address with a `#token=` fragment. It uses `CORTEX_HOST_TOKEN` when nonempty. Otherwise it uses the trimmed contents of the host token file, with an empty value if the file cannot be read.';
  for (const file of ['README.md', 'docs/REACH.md', 'docs/CLAIMS.md', 'packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt']) {
    const copy = readFileSync(join(repo, file), 'utf8').replace(/ <!-- claim:C40 -->/g, '');
    assert.ok(copy.includes(wording), file);
  }
  const readme = readFileSync(join(repo, 'README.md'), 'utf8');
  assert.ok(readme.includes('That address carries `CORTEX_HOST_TOKEN` when it is set, and otherwise the host token from its file when the file can be read. To connect with the link, the token must be valid for the target host. Show it to me and to nobody else.'));
  for (const file of sources) {
    const copy = readFileSync(join(repo, file), 'utf8').replace(/`|<\/?code>/g, '');
    assert.doesNotMatch(copy, /url command prints the browser address with the host token|That address carries the host token/i, file);
  }
});

test('the host guide tells readers to read the turn’s completed messages in order', () => {
  const wording = 'Read the turn’s `message.completed` events in order.';
  for (const file of ['packages/host/src/docs.js', 'docs/generated/cortex-host.llms.txt']) {
    assert.ok(readFileSync(join(repo, file), 'utf8').includes(wording), file);
  }
  for (const file of sources) {
    const copy = readFileSync(join(repo, file), 'utf8').replace(/`|<\/?code>/g, '');
    assert.doesNotMatch(copy, /Read the last message\.completed event for the full answer/i, file);
  }
});

test('the promise sweep describes the limits of its source locations', () => {
  const list = readFileSync(join(repo, 'docs/PROMISE-SWEEP.md'), 'utf8');
  assert.ok(list.includes('Each row groups the locations where the extractor found the same sentence or label. A rendered sentence can have additional source locations when a template inserts shared text.'));
  assert.doesNotMatch(list, /with all its locations/i);
});

test('the promise sweep refuses note citations beyond the end of a file', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'cortex-sweep-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const temp = join(parent, 'repo');
  cpSync(repo, temp, { recursive: true, filter: (path) => !['.git', 'node_modules'].includes(basename(path)) });
  writeFileSync(join(temp, 'range-fixture.txt'), 'one\r\ntwo\r\nthree');
  const notes = join(temp, 'scripts/promise-sweep-notes.tsv');
  appendFileSync(notes, 'A fixture note.\trange-fixture.txt:1,2-3 valid through the last line\n');
  const valid = sweepCheck(temp);
  assert.equal(valid.status, 0, valid.stderr);

  appendFileSync(notes, 'A fixture range.\trange-fixture.txt:1,2-4 extends beyond the file\n' +
    'A fixture line.\trange-fixture.txt:4 cites a nonexistent line\n');
  const invalid = sweepCheck(temp);
  assert.equal(invalid.status, 1, invalid.stdout);
  assert.match(invalid.stderr, /scripts\/promise-sweep-notes\.tsv:\d+: range-fixture\.txt:1,2-4 exceeds 3 lines/);
  assert.match(invalid.stderr, /scripts\/promise-sweep-notes\.tsv:\d+: range-fixture\.txt:4 exceeds 3 lines/);
  assert.doesNotMatch(invalid.stderr, /PROMISE-SWEEP\.md is stale/);
});
