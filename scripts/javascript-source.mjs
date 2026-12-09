// Lexical tokens for the proof checks. Keep source positions and treat literals as single tokens.
// The callers look for specific source forms. This scanner does not parse or run JavaScript.
const whitespace = /\s+/y;
const comment = /\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?(?:\*\/|$)/y;
// ES2019 allows U+2028 and U+2029 inside a quoted string. A raw CR or LF still ends the match, so a broken
// string is not one token. Only an unescaped matching quote ends the string.
const quoted = /'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n])*'|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n])*"/y;
const regexp = /\/(?:\\[^\r\n\u2028\u2029]|\[(?:\\[^\r\n\u2028\u2029]|[^\]\\\r\n\u2028\u2029])*\]|[^/\\[\r\n\u2028\u2029])+\/[a-z]*/iy;
const identifier = /[$_\p{ID_Start}][$\p{ID_Continue}\u200c\u200d]*/uy;
const tokenText = /\d[\w.]*(?:[eE][+-]\d+)?|=>|\+\+|--|\?\.|./y;
const regexAfterWord = /^(?:await|case|delete|in|instanceof|of|return|throw|typeof|void|yield)$/;
const control = /^(?:if|while|for|with|switch|catch)$/;

function at(pattern, source, start) {
  pattern.lastIndex = start;
  return pattern.exec(source)?.[0];
}

// Index of the character after the } that closes the interpolation opened at ${.
function interpolationClose(source, open) {
  let depth = 1;
  let end = source.length;
  for (const { text, end: next } of javascriptTokens(source, open + 2)) {
    if (text === '{') depth += 1;
    if (text === '}' && --depth === 0) { end = next; break; }
  }
  return end;
}

function templateEnd(source, start) {
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '`') return index + 1;
    if (source[index] === '\\') { index += 2; continue; }
    if (source.startsWith('${', index)) index = interpolationClose(source, index);
    else index += 1;
  }
  return source.length;
}

// Tokens of the expression inside each ${...}, including an expression nested in another template.
// Brace matching above treats a nested template as one token, so these yields do not change where a template ends.
function* interpolationTokens(source, templateStart, templateStop, yieldComments) {
  let index = templateStart + 1;
  while (index < templateStop - 1) {
    if (source[index] === '\\') { index += 2; continue; }
    if (source[index] === '`') return;
    if (source.startsWith('${', index)) {
      const close = interpolationClose(source, index);
      yield* tokensUntil(source, index + 2, close - 1, yieldComments);
      index = close;
      continue;
    }
    index += 1;
  }
}

function* tokensUntil(source, start, end, yieldComments) {
  for (const token of javascriptTokens(source, start, false, yieldComments)) {
    if (token.start >= end) return;
    yield token;
    if (token.kind === 'template') yield* interpolationTokens(source, token.start, token.end, yieldComments);
  }
}

// Pass yieldInterpolations to also walk the code inside ${...}. Test-name indexing leaves it off so a
// template literal stays one token, which is what the scorecard says.
export function* javascriptTokens(source, start = 0, yieldInterpolations = false, yieldComments = false) {
  let index = start;
  let previous;
  let acceptsRegexp = true;
  const parens = [];
  while (index < source.length) {
    const space = at(whitespace, source, index);
    if (space) { index += space.length; continue; }
    const note = at(comment, source, index);
    if (note) {
      const end = index + note.length;
      if (yieldComments) yield { text: note, kind: 'comment', start: index, end };
      index = end;
      continue;
    }
    const char = source[index];
    let text;
    let kind;
    if (char === '"' || char === "'") {
      text = at(quoted, source, index);
      kind = 'string';
    } else if (char === '`') {
      text = source.slice(index, templateEnd(source, index));
      kind = 'template';
    } else if (char === '/' && acceptsRegexp) {
      text = at(regexp, source, index);
      if (text) kind = 'regexp';
    }
    if (!text) {
      text = at(identifier, source, index);
      if (text) kind = 'identifier';
      else {
        text = at(tokenText, source, index) || char;
        kind = 'punctuation';
      }
    }
    if (text === '(') parens.push(control.test(previous));
    const end = index + text.length;
    yield { text, kind, start: index, end };
    if (yieldInterpolations && kind === 'template') yield* interpolationTokens(source, index, end, yieldComments);
    acceptsRegexp = text === ')' ? Boolean(parens.pop())
      : kind === 'identifier' ? regexAfterWord.test(text)
      : kind === 'punctuation' && /^(?:[([{,=:+*/%!&|?;~^<>-]|=>)$/.test(text);
    previous = text;
    index = end;
  }
}

export function decodeStringLiteral(literal) {
  const simple = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
  return literal.slice(1, -1).replace(/\\(\r\n|[\r\n\u2028\u2029]|u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, escape) => {
    if (/^[\r\n\u2028\u2029]/.test(escape)) return '';
    if (escape.length > 1 && escape[0] === 'u') return String.fromCodePoint(parseInt(escape.slice(1).replace(/[{}]/g, ''), 16));
    if (escape.length > 1 && escape[0] === 'x') return String.fromCharCode(parseInt(escape.slice(1), 16));
    return simple[escape] ?? escape;
  });
}
