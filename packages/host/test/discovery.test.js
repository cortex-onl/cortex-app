// Which addresses model discovery contacts (site round 16 codex F2): a configured ACP agent or model server that uses a
// built-in ID replaces that built-in entry, and the Codex local check asks Ollama only after the Codex CLI answers.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildAdapters } from '../src/agents/index.js';
import { codexLocal } from '../src/agents/codex.js';

test('a configured ACP agent or model server with a built-in ID replaces that built-in discovery', () => {
  const builtIn = buildAdapters();
  for (const id of ['ollama', 'lmstudio']) assert.equal(builtIn.get(id).transport, 'OpenAI-compatible chat completions');
  assert.equal(builtIn.get('codex-local').transport, 'codex exec --json --oss');
  const adapters = buildAdapters({
    agents: { ollama: { type: 'acp', command: '/nonexistent/cortex-acp-agent' } },
    providers: [{ id: 'codex-local', base_url: 'http://127.0.0.1:9/v1' }],
  });
  assert.equal(adapters.get('ollama').transport, 'Agent Client Protocol');
  assert.equal(adapters.get('codex-local').transport, 'OpenAI-compatible chat completions');
  assert.equal(adapters.get('lmstudio').transport, 'OpenAI-compatible chat completions');
});

test('the Codex local check contacts Ollama only after the Codex CLI answers its version check', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cortex-discovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const failing = join(dir, 'codex');
  writeFileSync(failing, '#!/bin/sh\nexit 3\n');
  chmodSync(failing, 0o755);
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); throw new Error('this test makes no requests'); };
  try {
    assert.equal(await codexLocal.detect({ command: join(dir, 'absent-codex') }), null);
    assert.equal(await codexLocal.detect({ command: failing }), null);
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(calls, []);
});
