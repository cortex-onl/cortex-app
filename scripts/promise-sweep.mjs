// List the sentences extracted from the published copies, with source locations and claim tags.
// Classify the rows so reviewers can check both the topic rules and the bounds on unconditional statements.
// `node scripts/promise-sweep.mjs` rewrites docs/PROMISE-SWEEP.md. `--check` exits 1 if it is stale or if an
// unqualified on-topic sentence lacks a claim tag or bound note, or if a bound note cites lines past a file's end.
import { readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeStringLiteral, javascriptTokens } from './javascript-source.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const output = 'docs/PROMISE-SWEEP.md';
const notesFile = 'scripts/promise-sweep-notes.tsv';

// Topics: where data goes or stays, who can read it, credentials, storage and logs, and what destructive actions
// keep or remove. Only the obligation to supply evidence depends on the topic.
export const topic = new RegExp(String.raw`\b(?:privacy|private|personal|secrets?|tokens?|passwords?|credentials?|api keys?|private keys?|ssh keys?|keychain|encrypt\w*|plain text|logs?|logged|logging|transcripts?|stor(?:e|es|ed|age)|sav(?:e|es|ed)|keeps?|kept|delet\w*|remov\w*|discard\w*|overwrit\w*|restor\w*|checkpoints?|sends?|sent|upload\w*|share[sd]?|sharing|leaves?|stays?|locally|on (?:your|this|the) (?:own )?(?:machine|computer|device|phone)|loopback|127\.0\.0\.1|localhost|network|internet|telemetry|analytics|track(?:s|ed|ing)?|cookies?|third[- ]party|cloud|sign[- ]in|signed in|permissions?|0600|readable|expos\w*|leak\w*|safe|safely|sandbox\w*|isolat\w*|proxy|relay\w*|notifications?|approv\w*|refus\w*|ignored files)`, 'i');
// A qualifier limits the sentence to a case or states a limit; an unqualified listed sentence is unconditional.
export const qualifier = /\b(?:may|might|can|could|meant to|if|unless|except|where|when|whenever|while|until|only if|depending|some|up to|at most|tries to|attempts?|is meant|are meant)\b/i;
// A verb at the start can name a decision or an operation as well as an instruction.
const additionalTopic = /\b(?:authentication|authorization|authenticates?|unauthorized|Bearer|scopes?|pairing|revok\w*|invitations?|caches?|cached|retai\w*|persist\w*|backups?|cleartext(?:Traffic(?:Permitted)?)?|plain HTTP|secure\w*|protect\w*|sensitive|redact\w*|forward\w*|deliver\w*|receives?|your data|file contents?|read[- ]only|writabl\w*|full access|undo\w*|cleanup|clean(?:s|ed)? up|reports? (?:success|failure)|den(?:y|ied|ial)|allow(?:s|ed|ance)|model servers?|listen(?:s|ing)?|go(?:es)? to (?:the|a|your) (?:agent|server|host|model)|patch (?:size|limit|says)|never|always|nothing|no one|nobody|guarantee\w*|account credentials|own account|session history|event (?:feeds?|streams?)|local address(?:es)?|license|pricing|costs nothing)\b/i;
const operationTopic = /\b(?:dispatch(?:es|ed|ing)? (?:a |the )?turn|truncat\w*|response character limit|new-file limit|Git (?:warnings|outcomes)|first model|vendor agents?|Agent Client Protocol|(?:file|symbolic|hard) links?|no model at all|where a path really leads|(?:resolve|follow)\w* (?:a |the |every )?(?:path|link|folder|workspace)|(?:follows?|follows? the host.s) (?:an? |the )?(?:event )?streams?)\b/i;

// Match security and data vocabulary in context where a bare word also names ordinary UI or source code.
const credentials = /\b(?:one[- ]time codes?|claim codes?|admin[- ]only|preselect\w*|Cortex accounts?|account access|grant(?:s|ed|ing)? (?:read|approve|control|admin|git|terminal|access|privileges)|device grants?|auth(?:entication|enticate[sd]?|oriz(?:ation|e[sd]?))?|identit(?:y|ies)|logins?|sign(?:ed)?[- ]out|key(?:s|ring|store)|api_key_env)\b/i;
const destinations = /\b(?:origins?|sockets?|endpoints?|https?|web search|app server|exec transport|Ollama provider|MCP (?:servers?|tools?|calls?|sessions?)|fetch|localStorage|IndexedDB|service workers?|serviceWorker|browser storage|cookies?|app shell|Content Security Policy|same[- ]origin|(?:api|v1) (?:calls?|requests?|data)|CORTEX_HOST_(?:HOME|MOCK|URL|PORT)|Cortex OS|memory (?:operations?|proposals?)|running Ollama|host headers?|allow[-_ ]hosts?|exact URLs?|host home|host folder|another host|remote hosts?|tunnels?|host[- ]account|hostname|(?:IP|numeric|local) address(?:es)?|\.local names?|name without a dot|cortex-host url|host.{0,20}ready comment|push directory|Web Push|(?:new|configured|remote) (?:server|agent)(?: or (?:server|agent))?)\b/i;
const effects = /\b(?:stopp?\w*|terminat\w*|clos(?:e[sd]?|ing|ure)|drop(?:s|ped|ping)?|preserv\w*|record\w*|limit\w*|bound(?:ed|s)?|ignor\w*|read(?:s|ing)?|writ(?:e[sn]?|ing|ten)|full mode|asking mode|shells?|alerts?|regular files?|(?:folder|directory) listings?|configuration folders?|profile folders?|working director(?:y|ies)|(?:host|process) environment|patch(?:es)?|trusted (?:Codex )?commands|without asking|peer callers?|delegated (?:sessions?|spawns?)|events (?:from|after|to return)|(?:many|of) events|event (?:cursors?|limits?)|follow(?: and answer)? (?:the same host|sessions?|requests?)|asks? about (?:edits|commands)|file I\/O|replay\w*|data|load(?:s|ed|ing)?|reachabl\w*|bind(?:s|ing)?|hash(?:es|ed|ing)?|redirect\w*|(?:hard|symbolic|sym)[ -]?links?|exfiltrat\w*|anonymous(?:ly)?|outbound|egress|scrub\w*|allowlist\w*)\b/i;
// Include the reviewers' absolute wording, decision, repository, credential and data-handling searches.
const absolutes = /\b(?:only|never|always|cannot|nothing|every|without|stays?|prevents?|excludes?|does not|nowhere)\b/i;
const decisions = /\b(?:wait(?:s|ed|ing)?|wait(?:s|ing)? (?:for|on) (?:you|your answer)|ahead|go(?:es)? ahead|allow|approve|deny|declin\w*|ask|asks before|not asked|supported decisions?|previews?|agent[- ]reported|warnings?|reports?)\b/i;
const repository = /\b(?:push(?:es|ed|ing)?|pull requests?|branch(?:es)?|whole[- ]repository|diffs?|size notice|replac\w*|GitHub CLI|hooks?|(?:Git|executable) filters?|(?:next to|since) (?:its|the) last commit|no (?:text )?chang(?:e|es|ed files)|configured remote|remote default)\b/i;
const handling = /\b(?:pair(?:s|ed|ing)?|PairingInvite\.parseOrigin|scopes?|invitations?|(?:phone|browser) links?|use one link|QR codes?|push[- ]services?|subscrib\w*|subscriptions?|push_|confirm(?:ed)? setup|registration|(?:on|to|from) disk|history|retained|persist\w*|outbound|inside|outside|cleartext\w*|encrypted|overwrite|discard|bind|PTY|(?:user.s|owner.s) own machine|ephemeral|tool (?:calls?|definitions?)|session.?s (?:folder|messages?)|configured peers?|idempotency|(?:how many were|files? (?:is|are)) left out|folder (?:the person did not mention|must exist there)|command probe|version probe|older events|screenshots? show|memory or instruction proposals|no matches)\b/i;
const dependent = /^(?:(?:while|when|if|unless) )?(?:it|its|they|their|this|that|these|those)\b|\b(?:them|that rule|those rules)\b/i;
const topics = [topic, additionalTopic, operationTopic, credentials, destinations, effects, absolutes, decisions, repository, handling];
const onTopic = (text) => topics.some((pattern) => pattern.test(text));

export const sources = [
  ...dir('site', /\.(?:html|md|txt|js|css|svg)$/), 'README.md', 'packages/host/README.md', 'apps/android/NOTES.md',
  'docs/CLAIMS.md', 'docs/REACH.md', 'docs/SUPERIORITY.md',
  'docs/generated/cortex-host.llms.txt', 'docs/generated/openapi.json',
  'packages/host/src/docs.js', 'packages/host/src/ops.js', 'packages/host/src/cli.js', 'packages/host/src/mcp.js',
  ...['acp', 'claude', 'codex', 'local', 'mock'].map((name) => `packages/host/src/agents/${name}.js`),
  ...dir('packages/host/web', /\.(?:js|html|webmanifest|css|svg)$/), ...dir('apps/ios/Cortex', /\.swift$/),
  ...dir('apps/android/app/src/main', /\.(?:kt|xml)$/),
];

function dir(path, pattern) {
  const out = [];
  const walk = (p) => {
    let entries;
    try { entries = readdirSync(join(repo, p), { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => (a.name > b.name) - (a.name < b.name))) {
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
  for (const match of prose.matchAll(/(?<=[.!?])\s+(?=[\p{L}`"“(*\[])/gu)) {
    result.push(text.slice(start, match.index).trim());
    start = match.index + match[0].length;
  }
  result.push(text.slice(start).trim());
  return result.filter((s) => /\p{L}{2}/u.test(s));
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

function* nativeTokens(file, source, start = 0, close = '') {
  // Walk native interpolation expressions recursively. The outer literal keeps a placeholder, while
  // strings and comments inside the expression retain their own locations.
  const kotlin = file.endsWith('.kt');
  const tokens = /\/\/[^\r\n]*|\/\*|'(?:\\.|[^'\\\r\n])'|#*(?:"""|")|[{}()]/g;
  tokens.lastIndex = start;
  let depth = 1;
  let match;
  while ((match = tokens.exec(source))) {
    const opening = match[0];
    if (close && opening === (close === '}' ? '{' : '(')) depth++;
    if (close && opening === close && --depth === 0) return tokens.lastIndex;
    if (opening.startsWith('//')) {
      yield { kind: 'comment', start: match.index, end: tokens.lastIndex, text: opening };
      continue;
    }
    if (opening === '/*') {
      let commentDepth = 1;
      const delimiters = /\/\*|\*\//g;
      delimiters.lastIndex = tokens.lastIndex;
      for (let next; commentDepth && (next = delimiters.exec(source));) commentDepth += next[0] === '/*' ? 1 : -1;
      tokens.lastIndex = commentDepth ? source.length : delimiters.lastIndex;
      yield { kind: 'comment', start: match.index, end: tokens.lastIndex, text: source.slice(match.index, tokens.lastIndex) };
      continue;
    }
    const quote = /^(#*)("""|")$/.exec(opening);
    if (!quote) continue;
    const [, hashes, quotes] = quote;
    const closing = quotes + hashes;
    const escape = '\\' + hashes;
    const interpolation = kotlin ? '${' : escape + '(';
    let value = '';
    for (let i = tokens.lastIndex; i < source.length && (quotes.length === 3 || source[i] !== '\n'); i++) {
      if (source.startsWith(closing, i)) {
        tokens.lastIndex = i + closing.length;
        yield { kind: 'string', start: match.index, value };
        break;
      }
      if (source.startsWith(interpolation, i)) {
        i = (yield* nativeTokens(file, source, i + interpolation.length, kotlin ? '}' : ')')) - 1;
        value += '…';
        continue;
      }
      const variable = kotlin && source[i] === '$' && /^\$\w+/.exec(source.slice(i));
      if (variable) {
        value += '…';
        i += variable[0].length - 1;
      } else if (source.startsWith(escape, i) && !(kotlin && quotes.length === 3)) {
        const rest = source.slice(i + escape.length);
        const escaped = /^(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|.)/.exec(rest)?.[0] ?? '';
        value += decodeStringLiteral('"\\' + escaped + '"');
        i += escape.length + escaped.length - 1;
      } else {
        value += source[i];
      }
    }
  }
  return source.length;
}

const literalProse = (value) => /\s|[.!?]$/.test(value.trim()) || /^\p{L}{2,}…?$/u.test(value.trim());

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
    const context = {};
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
      if (covered.length) push(covered[0].line, part, [...new Set(covered.flatMap(({ tags }) => tags))], context);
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

function commentUnits(source, comments, push) {
  let block = [];
  const flush = () => {
    if (!block.length) return;
    const context = {};
    const firstLine = block[0].line;
    const body = block.map(({ text }) => text).join('\n');
    let offset = 0;
    for (const sentence of sentences(body)) {
      const start = body.indexOf(sentence, offset);
      push(firstLine + lineAt(body, start) - 1, sentence, [], context);
      offset = start + sentence.length;
    }
    block = [];
  };
  let previous;
  for (const comment of comments) {
    const line = lineAt(source, comment.start);
    const single = comment.text.startsWith('//');
    const adjacent = single && previous?.text.startsWith('//') && /^\r?\n[\t ]*$/.test(source.slice(previous.end, comment.start));
    if (!adjacent) flush();
    const body = single ? comment.text.replace(/^\/{2,}[!]?\s*/, '')
      : comment.text.replace(/^(?:\/\*+!?|<!--)|(?:\*\/|-->)$/g, '').replace(/^[\t ]*\*+ ?/gm, '');
    body.split('\n').forEach((text, i) => {
      if (text.trim() && !/^claim:C\d+$/.test(text.trim())) block.push({ line: line + i, text });
      else flush();
    });
    previous = comment;
    if (!single) flush();
  }
  flush();
}

const markupComments = /<!--[\s\S]*?-->/g;
function commentMatches(source, pattern) {
  return Array.from(source.matchAll(pattern), (m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
}

// Each unit is a listed sentence with its source location and any claim tags.
export function unitsOf(file, source) {
  const units = [];
  const push = (line, text, tags = [], context = {}) => {
    for (const sentence of sentences(clean(text))) {
      const prose = plain(sentence);
      // A pronoun or demonstrative can carry the immediately preceding sentence's topic forward.
      // Keep that context across inline claim tags, but reset it at each paragraph or literal.
      context.onTopic = onTopic(prose) || Boolean(context.onTopic && dependent.test(prose));
      units.push({ file, line, text: prose, tags, onTopic: context.onTopic });
    }
  };
  if (/\.(?:html|svg|xml)$/.test(file)) {
    commentUnits(source, commentMatches(source, markupComments), push);
    htmlUnits(source, 1, push);
  } else if (/\.(?:md|txt)$/.test(file)) {
    commentUnits(source, commentMatches(source, markupComments), push);
    let fence = '';
    let paragraph = [];
    const markdown = (line, text) => {
      const context = {};
      let offset = 0;
      // A claim comment labels its preceding prose. Emphasis should not hide a sentence boundary.
      const prose = text.replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/<!--(?! claim:C\d+ -->)[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
      const emit = (end, tags) => {
        for (const sentence of sentences(prose.slice(offset, end))) {
          const start = prose.indexOf(sentence, offset);
          push(line + lineAt(prose, start) - 1, sentence, tags, context);
          offset = start + sentence.length;
        }
      };
      for (const match of prose.matchAll(/(?:\s*<!-- claim:C\d+ -->)+/g)) {
        const tags = Array.from(match[0].matchAll(/claim:(C\d+)/g), (tag) => tag[1]);
        emit(match.index, tags);
        offset = match.index + match[0].length;
      }
      emit(prose.length, []);
    };
    const flush = () => {
      if (!paragraph.length) return;
      markdown(paragraph[0].line, paragraph.map((item) => item.text).join('\n'));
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
      if (/^\s*\|/.test(raw)) {
        flush();
        const cells = raw.trim().slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim());
        if (file === 'docs/CLAIMS.md' && /^C\d+$/.test(cells[0])) push(i + 1, cells[1], [cells[0]]);
        else {
          // Some Works tables put the proof tag in the status column.
          const tags = cells.at(-1).match(/<!-- claim:C\d+ -->/g);
          for (const cell of cells) {
            markdown(i + 1, tags && !cell.includes('<!-- claim:') ? cell + ' ' + tags.join(' ') : cell);
          }
        }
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
      if (file === 'docs/generated/cortex-host.llms.txt' || /^\s*#/.test(raw)) flush();
    });
    flush();
  } else if (/\.(?:json|webmanifest)$/.test(file)) {
    for (const m of source.matchAll(/"(?:summary|description)":\s*"((?:[^"\\]|\\.)*)"/g)) push(lineAt(source, m.index), JSON.parse(`"${m[1]}"`));
  } else if (file.endsWith('.js')) {
    const comments = [];
    for (const t of javascriptTokens(source, 0, true, true)) {
      if (t.kind === 'comment') { comments.push(t); continue; }
      if (t.kind !== 'string' && t.kind !== 'template') continue;
      // Archived event payloads are a transcript. The recorded agent catalog also contains product copy.
      if (file === 'site/demo/recording.js' && !/"approvals":\s*$/.test(source.slice(Math.max(0, t.start - 24), t.start))) continue;
      const value = t.kind === 'string' ? decodeStringLiteral(t.text) : templateText(t.text);
      if (!literalProse(value)) continue;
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
      if (!/^(?:[-#>]+\s*)?(?:[\p{L}`"“(*…]|\d+\.\s)/u.test(value.trim())) continue;
      push(lineAt(source, t.start), value, tags);
    }
    commentUnits(source, comments, push);
  } else if (file.endsWith('.css')) {
    commentUnits(source, commentMatches(source, /\/\*[\s\S]*?\*\//g), push);
  } else {
    const comments = [];
    for (const token of nativeTokens(file, source)) {
      if (token.kind === 'comment') comments.push(token);
      else if (literalProse(token.value)) push(lineAt(source, token.start), token.value);
    }
    commentUnits(source, comments, push);
  }
  return units;
}

export function sweep() {
  const all = sources.flatMap((file) => unitsOf(file, readFileSync(join(repo, file), 'utf8')));
  const byText = new Map();
  for (const u of all) {
    // A claim cell may omit the final period. Combine its locations and tags with running-text copies.
    const key = u.text.replace(/\.$/, '');
    let row = byText.get(key);
    if (!row) {
      row = { text: u.text, where: [], tags: new Set(), qualified: qualifier.test(u.text), onTopic: false };
      byText.set(key, row);
    }
    if (u.text.endsWith('.')) row.text = u.text;
    row.onTopic ||= u.onTopic;
    const at = `${u.file}:${u.line}`;
    if (!row.where.includes(at)) row.where.push(at);
    for (const t of u.tags) row.tags.add(t);
  }
  const listed = [...byText.values()].map((r) => ({ ...r, tags: [...r.tags] }));
  return listed;
}

export function noteKey(u) { return u.text; }

function evidenceLineCount(root, file) {
  try {
    const path = realpathSync(join(root, file));
    if (!path.startsWith(root + sep) || !statSync(path).isFile()) return null;
    const text = readFileSync(path, 'utf8');
    return text ? text.split('\n').length - Number(text.endsWith('\n')) : 0;
  } catch {
    return null;
  }
}

export function readNotes(rangeErrors) {
  const notes = new Map();
  let text = '';
  try { text = readFileSync(join(repo, notesFile), 'utf8'); } catch { return notes; }
  const root = rangeErrors && realpathSync(repo);
  const lineCounts = new Map();
  // Bound notes cite repo-relative files as path:line, with optional ranges and comma-separated spans.
  const citation = /(?:^|[\s`(])([\w./-]+):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)\b/g;
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [sentence, evidence] = line.split('\t');
    notes.set(sentence, evidence);
    if (!root || !evidence) continue;
    for (const [, file, ranges] of evidence.matchAll(citation)) {
      if (!lineCounts.has(file)) lineCounts.set(file, evidenceLineCount(root, file));
      const count = lineCounts.get(file);
      const at = `${notesFile}:${index + 1}: ${file}:${ranges}`;
      if (count === null) rangeErrors.push(`${at} does not cite a readable file inside the repository`);
      else if (ranges.split(/[-,]/).some((line) => Number(line) > count)) rangeErrors.push(`${at} exceeds ${count} lines`);
    }
  }
  return notes;
}

export function render(listed, notes) {
  const cell = (s) => s.replace(/\|/g, '\\|');
  const table = (rows) => [
    '| Where | Claim | Kind | Bound (untagged, unqualified) | Sentence |',
    '|---|---|---|---|---|',
    ...rows.map((u) => `| ${u.where.join(' ')} | ${u.tags.join(' ') || '-'} | ${u.qualified ? 'qualified' : 'unqualified'} | ${cell(notes.get(noteKey(u)) ?? '')} | ${cell(u.text)} |`),
    '',
  ];
  const relevant = listed.filter((u) => u.onTopic);
  const other = listed.filter((u) => !u.onTopic);
  const open = relevant.filter((u) => !u.qualified && !u.tags.length);
  return [
    '# Promise sweep',
    '',
    'Generated by `node scripts/promise-sweep.mjs`; do not edit. It quotes sentences from the published copies and makes no statement of its own.',
    'Each row groups the locations where the extractor found the same sentence or label. A rendered sentence can have additional source locations when a template inserts shared text. “Qualified” means the sentence carries a qualifier from the script’s list.',
    `An unqualified on-topic sentence needs a claim tag or a note in \`${notesFile}\` naming the code that bounds it.`,
    '',
    `Listed: ${listed.length}. On-topic: ${relevant.length}. Off-topic: ${other.length}. Unqualified: ${listed.filter((u) => !u.qualified).length}. On-topic unqualified without a claim tag: ${open.length}. Bound notes used: ${open.filter((u) => notes.get(noteKey(u))).length}.`,
    '',
    '## On-topic',
    '',
    'At least one occurrence matches the topic vocabulary or refers to the previous on-topic sentence in its prose unit.',
    '',
    ...table(relevant),
    '## Off-topic',
    '',
    'For each row below, none of its occurrences matched the topic vocabulary or referred to the preceding on-topic sentence under the pronoun and demonstrative rule.',
    '',
    ...table(other),
  ].join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const listed = sweep();
  const check = process.argv.includes('--check');
  const rangeErrors = [];
  const notes = readNotes(check ? rangeErrors : undefined);
  const text = render(listed, notes);
  const missing = listed.filter((u) => u.onTopic && !u.qualified && !u.tags.length && !notes.get(noteKey(u)));
  if (check) {
    let current = '';
    try { current = readFileSync(join(repo, output), 'utf8'); } catch { /* missing */ }
    for (const error of rangeErrors) console.error(error);
    let failed = rangeErrors.length > 0;
    if (current !== text) { console.error(`${output} is stale: run node scripts/promise-sweep.mjs`); failed = true; }
    for (const u of missing) { console.error(`no claim tag or bound note: ${u.where[0]}: ${u.text}`); failed = true; }
    if (failed) process.exit(1);
    console.log(`promise sweep: ${listed.length} sentences listed, all unqualified on-topic sentences tagged or bounded`);
  } else {
    writeFileSync(join(repo, output), text);
    console.log(`${relative(process.cwd(), join(repo, output)) || output}: ${listed.length} listed, ${missing.length} unqualified without a tag or note`);
  }
}
