// Check proof references and the annotations on the public pages. The host suite runs the tests.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const inline = new Set(['b', 'code', 'em', 'i', 'strong']);
const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function checkHtml(html, reference, missing) {
  const stack = [];
  const tokens = /<!--[\s\S]*?-->|<![^>]*>|<\/?[a-z][\w:-]*(?:"[^"]*"|'[^']*'|[^"'<>])*?>|[^<]+|</gi;
  for (const { 0: token, index } of html.matchAll(tokens)) {
    if (token.startsWith('<!')) continue;
    const tag = /^<(\/?)([\w:-]+)/.exec(token);
    if (!tag) {
      const element = stack.at(-1);
      if (element?.required && !element.claim && /\S/.test(token)) missing(index, token);
      continue;
    }
    const [, end, name] = tag;
    const lower = name.toLowerCase();
    if (end) {
      const opened = stack.findLastIndex((node) => node.name === lower);
      if (opened >= 0) stack.length = opened;
      continue;
    }
    const attr = (name) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(token)?.slice(1).find((v) => v !== undefined);
    const parent = stack.at(-1);
    const claim = attr('data-claim');
    if (claim !== undefined) reference(claim, index);
    const required = attr('data-claims') === 'required' || Boolean(parent?.required);
    if (!voidTags.has(lower)) {
      stack.push({ name: lower, required, claim: claim || (inline.has(lower) ? parent?.claim : undefined) });
    }
  }
}

function checkMarkdown(markdown, reference, missing) {
  let fenced = false;
  let offset = 0;
  const lines = markdown.split('\n');
  const divider = /^\s*\|(?:[ :|-]+)\|\s*$/;
  for (const [number, line] of lines.entries()) {
    const index = offset;
    offset += line.length + 1;
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const tags = [...line.matchAll(/<!--\s*claim:([^\s>]+)\s*-->/g)];
    for (const tag of tags) reference(tag[1], index + tag.index);
    const text = line.trim().replace(/^(?:[-*] |\d+\. )/, '').replace(/^\*\*[^*]+\*\*\.?\s*/, '');
    if (!text || /^#/.test(text) || /^\[[^\]]+\]\([^)]+\)\.?$/.test(text)) continue;
    if (text.startsWith('|')) {
      if (!divider.test(text) && !divider.test(lines[number + 1] || '') && !tags.length) missing(index, text);
      continue;
    }
    const parts = text.split(/<!--\s*claim:[^\s>]+\s*-->/);
    if (parts.pop().trim()) missing(index, text);
    for (const part of parts) {
      const plain = part.replace(/`[^`]+`|!?\[[^\]]+\]\([^)]+\)/g, 'x');
      if (/[.!?]\s+\p{L}/u.test(plain.trim())) missing(index, plain);
    }
  }
}

// Blank the comments of a JavaScript source, keeping strings, template text and regular expressions, so a
// test call inside a comment is not indexed. Offsets and line breaks stay where they were.
function activeSource(source) {
  let out = '';
  let i = 0;
  let last = '';
  const regexAfter = /[(,=:[!&|?{};+\-*%<>~^]$/;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end < 0 ? source.length : end;
      out += ' '.repeat(stop - i); i = stop; continue;
    }
    if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end < 0 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, ' '); i = stop; continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === '\\' ? 2 : 1;
      out += source.slice(i, j + 1); i = j + 1; last = c; continue;
    }
    if (c === '/' && (last === '' || regexAfter.test(last) || /\b(?:return|typeof|case|in|of)$/.test(out.trimEnd()))) {
      let j = i + 1; let klass = false;
      while (j < source.length && source[j] !== '\n' && (klass || source[j] !== '/')) {
        if (source[j] === '\\') j += 1;
        else if (source[j] === '[') klass = true;
        else if (source[j] === ']') klass = false;
        j += 1;
      }
      out += source.slice(i, j + 1); i = j + 1; last = '/'; continue;
    }
    out += c;
    if (!/\s/.test(c)) last = c;
    i += 1;
  }
  return out;
}

// The value of a quoted JavaScript string literal's body.
function decodeLiteral(body) {
  const simple = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
  return body.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, e) => {
    if (e[0] === 'u') return String.fromCodePoint(parseInt(e.replace(/[u{}]/g, ''), 16));
    if (e[0] === 'x' && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
    return simple[e] ?? (e === '\n' ? '' : e);
  });
}

// Let the filesystem resolve links before parent segments, and return the canonical in-tree path.
function repositoryPath(root, path) {
  try {
    const base = root.endsWith(sep) ? root : root + sep;
    const real = realpathSync.native(isAbsolute(path) ? path : base + path);
    if (real === root || real.startsWith(base)) return real;
  } catch {
    // Missing or unresolvable paths cannot supply evidence.
  }
}

// Test names, all together and by canonical file path.
// Only active test(...) calls with a quoted name count, decoded as Node shows them, and only from test files
// whose real path is inside this repository.
function testNames(root) {
  const dir = join(root, 'packages/host/test');
  const names = new Set();
  const byFile = new Map();
  const outside = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.test.js'))) {
    const key = `packages/host/test/${file}`;
    const path = repositoryPath(root, key);
    if (!path) { outside.push(key); continue; }
    const source = activeSource(readFileSync(path, 'utf8'));
    const own = new Set();
    for (const match of source.matchAll(/^\s*test\(\s*(['"])((?:\\[\s\S]|(?!\1)[^\\\n])*)\1\s*,/gm)) {
      const name = decodeLiteral(match[2]);
      names.add(name); own.add(name);
    }
    byFile.set(path, own);
  }
  names.byFile = byFile;
  names.outside = outside;
  return names;
}

// Match wc -l: count newline characters in the files named by scorecard row 7.
function sourceLines(root, dir, suffix = '') {
  const path = join(root, dir);
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith(suffix))
    .reduce((sum, entry) => sum + readFileSync(join(path, entry.name), 'utf8').split('\n').length - 1, 0);
}

// Read the scorecard as GitHub renders it: fenced code is not Markdown, headings are ATX (`## Level`) or Setext
// (a line underlined with `---` or `===`), and a table is a header row, a delimiter row and the rows after it up
// to a blank line or a heading. The outer pipes are optional and an escaped pipe stays inside its cell. Returns
// every heading after the title and every table with the heading it sits under.
function scorecardTables(markdown) {
  const lines = markdown.split('\n');
  const fence = /^ {0,3}(`{3,}|~{3,})/;
  let open = null;
  const text = lines.map((line) => {
    const mark = fence.exec(line)?.[1];
    if (open) { if (mark && mark[0] === open[0] && mark.length >= open.length) open = null; return ''; }
    if (mark) { open = mark; return ''; }
    return line;
  });
  const pipe = /(?<!\\)\|/;
  const delimiter = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
  const setext = /^ {0,3}(=+|-+)\s*$/;
  const cells = (line) => {
    const trimmed = line.trim();
    const parts = trimmed.split(pipe).map((cell) => cell.trim().replace(/\\\|/g, '|'));
    if (trimmed.startsWith('|')) parts.shift();
    if (pipe.test(trimmed.slice(-1)) && trimmed.length > 1 && trimmed.at(-2) !== '\\') parts.pop();
    return parts;
  };
  const headings = [];
  const tables = [];
  let section = null;
  for (let i = 0; i < text.length; i += 1) {
    const line = text[i];
    const atx = /^ {0,3}#{1,6}[ \t]+(.+?)[ \t#]*$/.exec(line);
    const under = !atx && line.trim() && !pipe.test(line) && setext.test(text[i + 1] || '') && !setext.test(line);
    if (atx || under) {
      const heading = atx ? atx[1] : line.trim();
      headings.push(heading);
      section = heading;
      if (under) i += 1;
      continue;
    }
    if (pipe.test(line) && delimiter.test(text[i + 1] || '')) {
      const rows = [];
      let j = i + 2;
      for (; j < text.length && text[j].trim() && !/^ {0,3}#/.test(text[j]) && !setext.test(text[j]); j += 1) {
        rows.push(cells(text[j]));
      }
      tables.push({ section, rows });
      i = j - 1;
    }
  }
  return { headings: headings.slice(1), tables };
}

// A T3 Code source link: https://github.com/pingdotgg/t3code/blob/<ref>/<file>[#Lx[-Ly]], with no `.` or `..`
// path segment (written or percent-encoded), and a last segment that names a file (an extension, or a capitalized
// name such as LICENSE).
function t3FileLink(url) {
  const match = /^https:\/\/github\.com\/pingdotgg\/t3code\/blob\/([^?#\s]+?)(#L\d+(?:-L\d+)?)?$/.exec(url);
  if (!match) return false;
  const segments = match[1].split('/');
  if (segments.length < 2 || segments.some((part) => !part || /^(?:\.|%2e){1,2}$/i.test(part) || /%2f|%5c|\\/i.test(part))) return false;
  const file = segments.at(-1);
  return /\.[A-Za-z0-9]+$/.test(file) || /^[A-Z][A-Z0-9_-]*$/.test(file);
}

function realDate(text) {
  const [y, m, d] = text.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d && date.getTime() <= Date.now();
}

// What is wrong with a scorecard Check cell: every quoted test name outside code must exist, and a test named
// before "in `<test file>`" must be in that file; every repository path inside code must exist inside this
// repository; and the cell must name at least one test, path or claim this script can find.
function checkCellProblems(root, cell, names, claimIds) {
  const problems = [];
  // Blank code spans to spaces of the same length so positions in prose match positions in the cell.
  const prose = cell.replace(/`[^`]*`/g, (code) => ' '.repeat(code.length));
  const quoted = [...prose.matchAll(/"([^"]+)"/g)];
  const tests = quoted.map((match) => match[1]);
  // A sentence end outside quotes, or any "in `path`", closes the run of test names before it. A run closed by
  // "in `<test file>`" belongs to that file.
  const outside = prose.replace(/"[^"]*"/g, (text) => ' '.repeat(text.length));
  const code = [...cell.matchAll(/`([^`]+)`/g)];
  const marks = [
    ...[...outside.matchAll(/[.;](?=\s|$)/g)].map((match) => ({ at: match.index })),
    ...code.filter(({ index }) => /\bin\s+$/.test(outside.slice(0, index)) && /\bin\s+$/.test(cell.slice(0, index)))
      .map((match) => ({ at: match.index, file: match[1].trim() })),
  ].sort((a, b) => a.at - b.at);
  const namedFiles = new Set();
  let from = 0;
  for (const mark of marks) {
    const run = quoted.filter((match) => match.index >= from && match.index < mark.at);
    from = mark.at;
    if (mark.file === undefined || !run.length) continue;
    namedFiles.add(mark.at);
    const path = repositoryPath(root, mark.file);
    const own = names.byFile.get(path);
    if (!own) {
      problems.push(`names tests in a test file this script cannot read: ${mark.file}`);
      continue;
    }
    for (const [, name] of run) {
      if (names.has(name) && !own.has(name)) {
        problems.push(`names a test that is not in ${relative(root, path)}: "${name}"`);
      }
    }
  }
  const paths = code.filter(({ index }) => !namedFiles.has(index))
    .flatMap((match) => match[1].match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) || [])
    .map((token) => token.replace(/^['"]+|['"]+$/g, ''))
    .filter((token) => token === 'LICENSE' || (/^(?!-)[\w./~\-]+$/.test(token)
      && (token.includes('/') || extname(token).length > 1)));
  const refs = [...prose.matchAll(/\bclaim (C\d+)\b/g)].map((match) => match[1]);
  for (const test of tests) if (!names.has(test)) problems.push(`names a test that does not exist: "${test}"`);
  for (const path of paths) {
    if (path.startsWith('~') || !repositoryPath(root, path)) problems.push(`names a path that does not exist in this repository: ${path}`);
  }
  for (const id of refs) if (!claimIds.has(id)) problems.push(`names a claim that does not exist: ${id}`);
  if (!tests.length && !paths.length && !refs.length) problems.push('names no test, repository path or claim');
  return problems;
}

export async function checkClaims(directory = repo) {
  const root = realpathSync.native(directory);
  const errors = [];
  const warnings = [];
  const claims = new Map();
  const names = testNames(root);
  const read = (file) => readFileSync(join(root, file), 'utf8');
  function proofFile(file) {
    const path = realpathSync(resolve(root, file));
    if (!path.startsWith(root + sep)) throw new Error('proof path must stay in this repository');
    return path;
  }

  const scorecard = read('docs/SUPERIORITY.md');
  const hostLines = sourceLines(root, 'packages/host/src', '.js') + sourceLines(root, 'packages/host/src/agents', '.js');
  const webLines = sourceLines(root, 'packages/host/web');
  const count = new Intl.NumberFormat('en-US');
  const lineClaim = `The host source is ${count.format(hostLines)} lines and browser assets are ${count.format(webLines)} lines by \`wc -l\`.`;
  // Each section once, and no other section, so no table escapes the tally and the source rule. Every table sits
  // under a scored section or "Not assessed", and every row number appears once.
  const sections = ['Not assessed', 'Ahead today', 'Level', 'Behind today', 'How to change a row'];
  const { headings, tables } = scorecardTables(scorecard);
  for (const heading of new Set(headings)) {
    const times = headings.filter((h) => h === heading).length;
    if (!sections.includes(heading)) errors.push(`docs/SUPERIORITY.md: unexpected section "${heading}"`);
    else if (times > 1) errors.push(`docs/SUPERIORITY.md: the section "${heading}" appears ${times} times`);
  }
  for (const heading of ['Ahead today', 'Level', 'Behind today']) {
    if (!headings.includes(heading)) errors.push(`docs/SUPERIORITY.md: the section "${heading}" is missing`);
  }
  const rowSections = ['Not assessed', 'Ahead today', 'Level', 'Behind today'];
  for (const { section } of tables) {
    if (!rowSections.includes(section)) {
      errors.push(`docs/SUPERIORITY.md: a table outside the scored sections (under ${section === null ? 'no heading' : `"${section}"`})`);
    }
  }
  const rowsUnder = (heading) => (headings.includes(heading)
    ? tables.filter((table) => table.section === heading).flatMap((table) => table.rows) : null);
  const scored = Object.fromEntries(['Ahead today', 'Level', 'Behind today'].map((h) => [h, rowsUnder(h)]));
  const unscored = rowsUnder('Not assessed') || [];
  const everyRow = [...Object.values(scored).flatMap((rows) => rows || []), ...unscored];
  const ids = everyRow.map((cells) => cells[0]);
  for (const id of new Set(ids)) {
    const times = ids.filter((other) => other === id).length;
    if (times > 1) errors.push(`docs/SUPERIORITY.md: row ${id} appears ${times} times`);
  }
  for (const file of names.outside) errors.push(`${file}: the test file resolves outside this repository, so its tests are not read`);
  // Row 7's line counts are checked in its Cortex cell, wherever the row is scored.
  const weight = everyRow.find((cells) => cells[0] === '7');
  if (!weight?.[2]?.includes(lineClaim)) errors.push(`docs/SUPERIORITY.md: stale source line counts. Expected: ${lineClaim}`);
  const [ahead, level, behind] = Object.values(scored).map((rows) => rows?.length ?? null);
  const unassessed = { 0: '', 1: ' One row is not assessed.' }[unscored.length] ?? ` ${unscored.length} rows are not assessed.`;
  const tally = `Cortex is ahead on ${ahead} rows, level on ${level} and behind on ${behind}.${unassessed}`;
  const [intro] = scorecard.split(/^## /m, 1);
  const sentences = intro.split(/(?<=[.!?])\s+/);
  const at = sentences.findIndex((sentence) => sentence.startsWith('Cortex is ahead on '));
  const said = at < 0 ? '' : [sentences[at], ...(/ not assessed\.$/.test(sentences[at + 1] || '') ? [sentences[at + 1]] : [])].join(' ');
  const summaries = sentences.filter((sentence) => sentence.startsWith('Cortex is ahead on ') || / not assessed\.$/.test(sentence));
  if (ahead === null || level === null || behind === null || summaries.length !== (unscored.length ? 2 : 1) || said !== tally) {
    errors.push(`docs/SUPERIORITY.md: stale scorecard tally. Expected: ${tally}`);
  }
  // "How to change a row": a row counts as Ahead or Level only with a T3 Code source read on a real date, the
  // date followed at once by a link to a file in T3 Code's repository (every source a file link), and a Cortex
  // check this script can find.
  const claimIds = new Set([...read('docs/CLAIMS.md').matchAll(/^\|\s*(C\d+)\b/gm)].map((match) => match[1]));
  for (const heading of ['Ahead today', 'Level']) {
    for (const cells of scored[heading] || []) {
      const row = cells[0] || '?';
      if (cells.length !== 5) { errors.push(`docs/SUPERIORITY.md: row ${row} does not have five cells`); continue; }
      const source = /Read (\d{4}-\d{2}-\d{2}): (.+)$/.exec(cells[3]);
      if (!source || !realDate(source[1])) {
        errors.push(`docs/SUPERIORITY.md: row ${row} is in ${heading} without a dated T3 Code source`);
      } else {
        // Every link in the cell, before the date as well as after it.
        const urls = (cells[3].match(/[a-z][a-z0-9+.-]*:\/\/\S+/gi) || []).map((url) => url.replace(/[.,;)]+$/, ''));
        if (!source[2].startsWith('https://') || !urls.length || urls.some((url) => !t3FileLink(url))) {
          errors.push(`docs/SUPERIORITY.md: row ${row} cites T3 Code with a link that is not a T3 Code file, or without one right after the read date`);
        }
      }
      if (!cells[4]) { errors.push(`docs/SUPERIORITY.md: row ${row} is in ${heading} without a check`); continue; }
      for (const problem of checkCellProblems(root, cells[4], names, claimIds)) {
        errors.push(`docs/SUPERIORITY.md: row ${row}'s check ${problem}`);
      }
    }
  }

  const table = read('docs/CLAIMS.md').split(/^## Claims we make\s*$/m)[1]?.split(/^## /m)[0] || '';
  for (const line of table.split('\n').filter((row) => /^\|\s*C/.test(row))) {
    const row = /^\|\s*(C\d+)( \(internal\))?\s*\|[^|]+\|\s*(.+?)\s*\|$/.exec(line);
    if (!row) { errors.push(`docs/CLAIMS.md: invalid claim row ${line}`); continue; }
    const [, id, internal, proof] = row;
    if (claims.has(id)) { errors.push(`docs/CLAIMS.md: duplicate ${id}`); continue; }
    claims.set(id, { internal, used: false });

    for (const entry of proof.split(/\s*<br>\s*/)) {
      const test = /^`test: "([^"]+)"`$/.exec(entry);
      const file = /^`file: ([^`]+)`\s+`has: ([^`]+)`$/.exec(entry);
      const command = /^`cmd: ([^`]+)`$/.exec(entry);
      try {
        if (test) {
          if (!names.has(test[1])) throw new Error(`no test named "${test[1]}"`);
        } else if (file) {
          if (!readFileSync(proofFile(file[1]), 'utf8').includes(file[2])) {
            throw new Error(`${file[1]} lacks the literal text ${file[2]}`);
          }
        } else if (command) {
          // Proof commands are deliberately read-only. Expand the allowlist when a new form is needed.
          const check = /^node --check ([\w./-]+)$/.exec(command[1]);
          if (!check) throw new Error(`unsupported read-only proof command: ${command[1]}`);
          execFileSync(process.execPath, ['--check', proofFile(check[1])], { cwd: root, stdio: 'pipe', timeout: 5000 });
        } else throw new Error(`malformed proof: ${entry}`);
      } catch (err) {
        errors.push(`docs/CLAIMS.md ${id}: ${err.message.split('\n')[0]}`);
      }
    }
  }
  if (!claims.size) errors.push('docs/CLAIMS.md: no claim rows found');

  function scan(file, check) {
    const source = read(file);
    const location = (index) => `${file}:${source.slice(0, index).split('\n').length}`;
    check(source, (id, index) => {
      const claim = claims.get(id);
      if (claim) claim.used = true;
      else errors.push(`${location(index)}: unknown claim ${id}`);
    }, (index, text) => errors.push(`${location(index)}: missing claim tag for ${text.trim().slice(0, 100)}`));
  }
  for (const file of ['site/index.html', 'site/404.html', 'site/demo/index.html']) scan(file, checkHtml);
  for (const file of ['site/index.md', 'README.md']) scan(file, checkMarkdown);

  const { SITE_GUIDE, siteLlmsTxt, llmsTxt, openapi } = await import(pathToFileURL(join(root, 'packages/host/src/docs.js')));
  for (const [id] of SITE_GUIDE) {
    const claim = claims.get(id);
    if (claim) claim.used = true;
    else errors.push(`SITE_GUIDE: unknown claim ${id}`);
  }
  for (const [file, expected] of [
    ['site/llms.txt', siteLlmsTxt()],
    ['site/cortex-host.llms.txt', llmsTxt()],
    ['site/openapi.json', `${JSON.stringify(openapi(), null, 1)}\n`],
  ]) {
    if (read(file) !== expected) errors.push(`${file}: stale. Run node scripts/build-site.mjs`);
  }
  for (const [id, claim] of claims) {
    if (!claim.internal && !claim.used) warnings.push(`docs/CLAIMS.md: ${id} is unused in public files`);
  }
  return { errors, warnings, count: claims.size };
}

// Compare real paths so the check also runs from a symlinked checkout, such as one under /var on macOS.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  const { errors, warnings, count } = await checkClaims();
  for (const warning of warnings) console.warn(`warning: ${warning}`);
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  else console.log(`claims: ${count} rows checked, ${warnings.length} warning(s)`);
}
