// The site says Node.js 22 or later. Node 22.0 lacks URL.parse (added in 22.1), so host code must not call it
// (site round 16 codex F5).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { httpOrigin } from '../src/peers.js';

test('peer and browser origins are read without URL.parse, which Node 22.0 lacks', () => {
  const saved = URL.parse;
  URL.parse = undefined;
  try {
    assert.equal(httpOrigin('https://peer.example:8443'), 'https://peer.example:8443');
    assert.equal(httpOrigin('http://127.0.0.1:7717/'), 'http://127.0.0.1:7717');
    assert.equal(httpOrigin('not a url'), null);
    assert.equal(httpOrigin('https://user:pw@peer.example'), null);
    assert.equal(httpOrigin('https://peer.example/path'), null);
    assert.equal(httpOrigin(42), null);
  } finally {
    URL.parse = saved;
  }
  const src = new URL('../src/', import.meta.url);
  const files = readdirSync(src, { recursive: true }).filter((name) => String(name).endsWith('.js'));
  for (const name of files) assert.doesNotMatch(readFileSync(new URL(String(name), src), 'utf8'), /URL\.parse\(/, String(name));
});
