// List the sentences in every published copy that state what happens to a person's data, who can reach it, or what
// a destructive action keeps or removes, with file, line, claim tag and whether the sentence carries a qualifier.
// Review checks each listed sentence against the code; a promise this list misses is a defect of the list.
// `node scripts/promise-sweep.mjs` rewrites docs/PROMISE-SWEEP.md. `--check` exits 1 if that file is stale or if an
// unqualified sentence has neither a claim tag nor an entry in scripts/promise-sweep-notes.tsv.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeStringLiteral, javascriptTokens } from './javascript-source.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const output = 'docs/PROMISE-SWEEP.md';
const notesFile = 'scripts/promise-sweep-notes.tsv';

// Topics: where data goes or stays, who can read it, credentials, storage and logs, and what destructive actions
// keep or remove. A sentence is listed when it names one of these.
export const topic = new RegExp(String.raw`\b(?:privacy|private|personal|secrets?|tokens?|passwords?|credentials?|api keys?|private keys?|ssh keys?|keychain|encrypt\w*|plain text|logs?|logged|logging|transcripts?|stor(?:e|es|ed|age)|sav(?:e|es|ed)|keeps?|kept|delet\w*|remov\w*|discard\w*|overwrit\w*|restor\w*|checkpoints?|sends?|sent|upload\w*|share[sd]?|sharing|leaves?|stays?|locally|on (?:your|this|the) (?:own )?(?:machine|computer|device|phone)|loopback|127\.0\.0\.1|localhost|network|internet|telemetry|analytics|track(?:s|ed|ing)?|cookies?|third[- ]party|cloud|sign[- ]in|signed in|permissions?|0600|readable|expos\w*|leak\w*|safe|safely|sandbox\w*|isolat\w*|proxy|relay\w*|notifications?|approv\w*|refus\w*|ignored files)`, 'i');
// A qualifier limits the sentence to a case or states a limit; an unqualified listed sentence is unconditional.
export const qualifier = /\b(?:may|might|can|could|meant to|if|unless|except|where|when|whenever|while|until|only if|depending|some|up to|at most|tries to|attempts?|is meant|are meant)\b/i;
// A verb at the start can name a decision or an operation as well as an instruction.
const additionalTopic = /\b(?:authentication|authorization|authenticates?|unauthorized|Bearer|scopes?|pairing|revok\w*|invitations?|caches?|cached|retai\w*|persist\w*|backups?|cleartext|plain HTTP|secure\w*|protect\w*|sensitive|redact\w*|forward\w*|deliver\w*|receives?|your data|file contents?|read[- ]only|writabl\w*|full access|undo\w*|cleanup|clean(?:s|ed)? up|reports? (?:success|failure)|den(?:y|ied|ial)|allow(?:s|ed|ance)|model servers?|listen(?:s|ing)?|go(?:es)? to (?:the|a|your) (?:agent|server|host|model)|patch (?:size|limit|says)|never|always|nothing|no one|nobody|guarantee\w*|account credentials|own account|session history|event (?:feed|stream)|local address(?:es)?|license|pricing|costs nothing)\b/i;
const operationTopic = /\b(?:dispatch(?:es|ed|ing)? (?:a |the )?turn|truncat\w*|response character limit|new-file limit)\b/i;

const sources = [
  ...dir('site', /\.(?:html|md|txt|js)$/), 'README.md', 'packages/host/README.md', 'apps/android/NOTES.md',
  'docs/CLAIMS.md', 'docs/REACH.md', 'docs/SUPERIORITY.md',
  'docs/generated/cortex-host.llms.txt', 'docs/generated/openapi.json',
  'packages/host/src/docs.js', 'packages/host/src/ops.js', 'packages/host/src/cli.js',
  ...['acp', 'claude', 'codex', 'local', 'mock'].map((name) => `packages/host/src/agents/${name}.js`),
  ...dir('packages/host/web', /\.(?:js|html|webmanifest)$/), ...dir('apps/ios/Cortex', /\.swift$/),
  ...dir('apps/android/app/src/main', /\.(?:kt|xml)$/),
];

function dir(path, pattern) {
  const out = [];
  const walk = (p) => {
    let entries;
    try { entries = readdirSync(join(repo, p), { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const child = `${p}/${e.name}`;
      if (e.isDirectory()) walk(child);
      else if (pattern.test(e.name)) out.push(child);
    }
  };
  walk(path);
  return out;
}

const lineAt = (text, index) => text.slice(0, index).split('\n').length;
const clean = (s) => s.replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, '’')
  .replace(/\s+/g, ' ').trim();

function sentences(text) {
  const prose = text.replace(/`[^`\n]+`/g, (code) => code.replace(/[.!?]/g, '_'));
  const result = [];
  let start = 0;
  for (const match of prose.matchAll(/(?<=[.!?])\s+(?=[A-Z`"“(*[])/g)) {
    result.push(text.slice(start, match.index).trim());
    start = match.index + match[0].length;
  }
  result.push(text.slice(start).trim());
  return result.filter((s) => /[a-z]{3}/i.test(s));
}

const plain = (text) => text
  .replace(/^#{1,6}\s+/, '')
  .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  .replace(/`([^`]+)`/g, '$1')
  .replace(/\*\*([^*]+)\*\*/g, '$1');

function expressionEnd(source, start, open, close) {
  let depth = 1;
  for (const token of javascriptTokens(source, start)) {
    if (token.text === open) depth++;
    if (token.text === close && --depth === 0) return token.end;
  }
  return start;
}

function templateText(literal) {
  const parts = [];
  let start = 1;
  for (let i = start; i < literal.length - 1; i++) {
    if (literal[i] === '\\') { i++; continue; }
    if (!literal.startsWith('${', i)) continue;
    parts.push(literal.slice(start, i), '…');
    i = expressionEnd(literal, i + 2, '{', '}') - 1;
    start = i + 1;
  }
  parts.push(literal.slice(start, -1));
  return decodeStringLiteral('`' + parts.join('') + '`');
}

function* nativeStrings(file, source) {
  // Skip comments and treat a nested expression as one display placeholder, even when it contains quotes.
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"/g;
  let match;
  while ((match = tokens.exec(source))) {
    if (match[0] !== '"') continue;
    const start = match.index;
    const swift = file.endsWith('.swift');
    const kotlin = file.endsWith('.kt');
    let value = '';
    for (let i = start + 1; i < source.length && source[i] !== '\n'; i++) {
      const char = source[i];
      if (char === '"') {
        tokens.lastIndex = i + 1;
        yield { start, value: kotlin ? value.replace(/\$\w+/g, '…') : value };
        break;
      }
      if (swift && source.startsWith('\\(', i)) {
        i = expressionEnd(source, i + 2, '(', ')') - 1;
        value += '…';
      } else if (kotlin && source.startsWith('${', i)) {
        i = expressionEnd(source, i + 2, '{', '}') - 1;
        value += '…';
      } else if (char === '\\') {
        value += decodeStringLiteral('"' + source.slice(i, i + 2) + '"');
        i++;
      } else {
        value += char;
      }
    }
  }
}

const htmlTokens = /<!--[\s\S]*?-->|<\/?[a-z][\w-]*(?:\s+(?:"[^"]*"|'[^']*'|[^'"<>])*)?\s*\/?>/gi;
const blockTags = new Set('address article aside blockquote button caption dd div dl dt figcaption figure footer form h1 h2 h3 h4 h5 h6 header label li main nav noscript p pre section summary table tbody td th thead title tr ul ol'.split(' '));
const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const nonProseTags = new Set(['pre', 'script', 'style']);

function htmlUnits(source, firstLine, push) {
  const stack = [];
  let pieces = [];
  let cursor = 0;
  const line = (index) => firstLine + lineAt(source, index) - 1;
  const add = (end) => {
    if (stack.some(({ name }) => nonProseTags.has(name))) return;
    const raw = source.slice(cursor, end);
    pieces.push({ raw, line: line(cursor + Math.max(0, raw.search(/\S/))), tags: stack.findLast(({ tags }) => tags.length)?.tags ?? [] });
  };
  const flush = () => {
    const text = pieces.map(({ raw }) => raw).join('');
    let offset = 0;
    for (const part of sentences(text)) {
      const start = text.indexOf(part, offset);
      const end = start + part.length;
      offset = end;
      let pieceStart = 0;
      const covered = pieces.filter(({ raw }) => {
        const pieceEnd = pieceStart + raw.length;
        const overlaps = pieceEnd > start && pieceStart < end && raw.trim();
        pieceStart = pieceEnd;
        return overlaps;
      });
      if (covered.length) push(covered[0].line, part, [...new Set(covered.flatMap(({ tags }) => tags))]);
    }
    pieces = [];
  };
  for (const match of source.matchAll(htmlTokens)) {
    add(match.index);
    cursor = match.index + match[0].length;
    const name = /^<\/?([\w-]+)/.exec(match[0])?.[1].toLowerCase();
    if (!name) continue;
    if (blockTags.has(name) || name === 'br') flush();
    if (match[0].startsWith('</')) {
      const i = stack.findLastIndex((frame) => frame.name === name);
      if (i >= 0) stack.length = i;
      continue;
    }
    const tags = /\sdata-claim\s*=\s*["']([^"']+)["']/.exec(match[0])?.[1].split(/[\s,]+/) ?? [];
    for (const attr of match[0].matchAll(/\s(?:content|aria-label|title|alt|placeholder)=(?:"([^"]+)"|'([^']+)')/g)) {
      push(line(match.index + attr.index), attr[1] ?? attr[2], tags);
    }
    if (!voidTags.has(name) && !match[0].endsWith('/>')) stack.push({ name, tags });
  }
  add(source.length);
  flush();
}

// Each unit: { file, line, text, tags }.
function unitsOf(file, source) {
  const units = [];
  const push = (line, text, tags = []) => { for (const s of sentences(clean(text))) units.push({ file, line, text: plain(s), tags }); };
  if (file.endsWith('.html')) {
    htmlUnits(source, 1, push);
  } else if (/\.(?:md|txt)$/.test(file)) {
    let fence = '';
    let paragraph = [];
    const flush = () => {
      if (!paragraph.length) return;
      const line = paragraph[0].line;
      const text = paragraph.map((item) => item.text).join(' ');
      let rest = text;
      for (const m of text.matchAll(/([\s\S]*?)((?:\s*<!-- claim:(C\d+) -->)+)/g)) {
        const tags = [...m[2].matchAll(/claim:(C\d+)/g)].map((t) => t[1]);
        push(line, m[1], tags);
        rest = rest.replace(m[0], '');
      }
      if (rest.trim()) push(line, rest);
      paragraph = [];
    };
    source.split('\n').forEach((raw, i) => {
      const marker = /^\s*(`{3,}|~{3,})\s*(\w*)/.exec(raw);
      if (marker) {
        flush();
        if (fence) fence = '';
        else fence = marker[2] === 'text' || marker[2] === 'plaintext' ? 'prose' : 'code';
        return;
      }
      if (fence === 'code') return;
      if (/^\s*\|/.test(raw) && !raw.includes('<!-- claim:')) {
        flush();
        const cells = raw.trim().slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim());
        if (file === 'docs/CLAIMS.md' && /^C\d+$/.test(cells[0])) push(i + 1, cells[1], [cells[0]]);
        else for (const cell of cells) push(i + 1, cell);
        return;
      }
      if (!raw.trim()) { flush(); return; }
      const markerPrefix = /^\s*(?:#{1,6}|[>+*-]|\d+\.)\s+/;
      if (markerPrefix.test(raw) || /^\s*`(?:GET|PUT|POST|DELETE) /.test(raw)) flush();
      let text = raw.trim().replace(markerPrefix, '');
      if (file === 'docs/generated/cortex-host.llms.txt') {
        text = text.replace(/^`(?:GET|PUT|POST|DELETE) [^`]+`\s+|^`\w+` \([^)]*\):\s*/, '');
      }
      paragraph.push({ line: i + 1, text });
      if (file.endsWith('.txt') || raw.includes('<!-- claim:') || /^\s*#/.test(raw)) flush();
    });
    flush();
  } else if (/\.(?:json|webmanifest)$/.test(file)) {
    for (const m of source.matchAll(/"(?:summary|description)":\s*"((?:[^"\\]|\\.)*)"/g)) push(lineAt(source, m.index), JSON.parse(`"${m[1]}"`));
  } else if (file.endsWith('.js')) {
    for (const t of javascriptTokens(source, 0, true)) {
      if (t.kind !== 'string' && t.kind !== 'template') continue;
      if (file.includes('/src/agents/') && !/\bapprovals:\s*$/.test(source.slice(Math.max(0, t.start - 24), t.start))) continue;
      // Archived event payloads are a transcript. The recorded agent catalog also contains product copy.
      if (file === 'site/demo/recording.js' && !/"approvals":\s*$/.test(source.slice(Math.max(0, t.start - 24), t.start))) continue;
      const value = t.kind === 'string' ? decodeStringLiteral(t.text) : templateText(t.text);
      if (!/\s|[.!?]$/.test(value)) continue;
      const tail = source.slice(t.end).split('\n', 1)[0];
      const tags = [...tail.matchAll(/claim[:\s'"]+(C\d+)/g)].map((x) => x[1]);
      if (file === 'packages/host/src/cli.js' && value.startsWith('cortex-host …:')) {
        value.split('\n').forEach((line, index) => push(lineAt(source, t.start) + index, line));
        continue;
      }
      if (/^\s*<[a-z]/i.test(value)) {
        htmlUnits(value, lineAt(source, t.start), push);
        continue;
      }
      if (!/^(?:[-#>]+\s*)?(?:[\p{L}`"“(*]|\d+\.\s)/u.test(value.trim())) continue;
      push(lineAt(source, t.start), value, tags);
    }
  } else {
    for (const { start, value } of nativeStrings(file, source)) {
      if (!/\s|[.!?]$/.test(value)) continue;
      push(lineAt(source, start), value);
    }
  }
  return units;
}

export function sweep() {
  const all = sources.flatMap((file) => unitsOf(file, readFileSync(join(repo, file), 'utf8')));
  const byText = new Map();
  for (const u of all) {
    if (!topic.test(u.text) && !additionalTopic.test(u.text) && !operationTopic.test(u.text)) continue;
    // A claim cell may omit the final period. Combine its locations and tags with running-text copies.
    const key = u.text.replace(/\.$/, '');
    let row = byText.get(key);
    if (!row) {
      row = { text: u.text, where: [], tags: new Set(), qualified: qualifier.test(u.text) };
      byText.set(key, row);
    }
    if (u.text.endsWith('.')) row.text = u.text;
    const at = `${u.file}:${u.line}`;
    if (!row.where.includes(at)) row.where.push(at);
    for (const t of u.tags) row.tags.add(t);
  }
  const listed = [...byText.values()].map((r) => ({ ...r, tags: [...r.tags] }));
  return listed;
}

export function noteKey(u) { return u.text; }

export function readNotes() {
  const notes = new Map();
  let text = '';
  try { text = readFileSync(join(repo, notesFile), 'utf8'); } catch { return notes; }
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [sentence, evidence] = line.split('\t');
    notes.set(sentence, evidence);
  }
  return notes;
}

export function render(listed, notes) {
  const cell = (s) => s.replace(/\|/g, '\\|');
  const rows = listed.map((u) => `| ${u.where.join(' ')} | ${u.tags.join(' ') || '-'} | ${u.qualified ? 'qualified' : 'unqualified'} | ${cell(notes.get(noteKey(u)) ?? '')} | ${cell(u.text)} |`);
  const open = listed.filter((u) => !u.qualified && !u.tags.length);
  return [
    '# Promise sweep',
    '',
    'Generated by `node scripts/promise-sweep.mjs`; do not edit. It quotes sentences from the published copies and makes no statement of its own.',
    'Each row is a distinct sentence (with every place it appears) that names where data goes or stays, who can read it, credentials, storage and logs, or what a destructive action keeps or removes.',
    '"Qualified" means the sentence carries a qualifier from the script\'s list; review still checks it. An unqualified sentence carries a claim tag or a',
    `note in \`${notesFile}\` naming the code that bounds it. Reviewers: report any such sentence in a published copy that is missing here.`,
    '',
    `Listed: ${listed.length}. Unqualified: ${listed.filter((u) => !u.qualified).length}. Unqualified without a claim tag: ${open.length}.`,
    '',
    '| Where | Claim | Kind | Bound (untagged, unqualified) | Sentence |',
    '|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const listed = sweep();
  const notes = readNotes();
  const text = render(listed, notes);
  const missing = listed.filter((u) => !u.qualified && !u.tags.length && !notes.get(noteKey(u)));
  if (process.argv.includes('--check')) {
    let current = '';
    try { current = readFileSync(join(repo, output), 'utf8'); } catch { /* missing */ }
    let failed = false;
    if (current !== text) { console.error(`${output} is stale: run node scripts/promise-sweep.mjs`); failed = true; }
    for (const u of missing) { console.error(`no claim tag or bound note: ${u.where[0]}: ${u.text}`); failed = true; }
    if (failed) process.exit(1);
    console.log(`promise sweep: ${listed.length} sentences listed, all unqualified ones tagged or bounded`);
  } else {
    writeFileSync(join(repo, output), text);
    console.log(`${relative(process.cwd(), join(repo, output)) || output}: ${listed.length} listed, ${missing.length} unqualified without a tag or note`);
  }
}
