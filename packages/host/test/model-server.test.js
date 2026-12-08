// What a configured model server is sent, and when (site round 17 codex F3 and F5): a session's conversation goes only to
// the address it started with, and a session named without a model reads the machine again before refusing.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localAdapter } from '../src/agents/local.js';
import { pickModel } from '../src/ops.js';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

test('a session keeps its model server address and sends nothing after that address changes', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'cortex-model-server-'));
  const seen = { first: [], second: [] };
  const servers = Object.keys(seen).map((name) => createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { seen[name].push(body); res.writeHead(500).end('fixture refusal'); });
  }));
  const [firstPort, secondPort] = await Promise.all(servers.map(listen));
  t.after(() => { for (const server of servers) server.close(); rmSync(cwd, { recursive: true, force: true }); });
  const files = new Map();
  const io = {
    store: {
      readJson: (id, name, fallback) => (files.has(name) ? structuredClone(files.get(name)) : fallback),
      writeJson: (id, name, value) => { files.set(name, structuredClone(value)); },
    },
    emit() {}, permission: () => ({ decision: 'allow' }), save() {},
  };
  const session = { id: 'ses_fixture', cwd, model: 'fixture-model' };
  const at = (port) => ({ id: 'fixture-local', label: 'Fixture model', base_url: `http://127.0.0.1:${port}/v1` });

  await assert.rejects(localAdapter(at(firstPort)).create(session, io, {}).prompt('first fixture prompt'), { code: 'model_error' });
  assert.equal(seen.first.length, 1);
  assert.match(seen.first[0], /first fixture prompt/);
  assert.deepEqual(files.get('local-server.json'), { base_url: `http://127.0.0.1:${firstPort}/v1` });

  // The same ID now names another address, as after a configuration change and a restart.
  await assert.rejects(localAdapter(at(secondPort)).create(session, io, {}).prompt('second fixture prompt'),
    { code: 'model_server_changed' });
  assert.deepEqual(seen.second, []);
  assert.equal(seen.first.length, 1);

  // Set back, the session continues with its own server, history included.
  await assert.rejects(localAdapter(at(firstPort)).create(session, io, {}).prompt('third fixture prompt'), { code: 'model_error' });
  assert.equal(seen.first.length, 2);
  assert.match(seen.first[1], /first fixture prompt[\s\S]*third fixture prompt/);
});

test('a session named without a model reads the machine again before refusing', async () => {
  const fixture = (answers) => {
    const adapter = { id: 'fixture-local', label: 'Fixture model', needs_model: true, transport: 'fixture', detects: 0,
      async detect() { return answers[Math.min(this.detects++, answers.length - 1)]; } };
    return { adapter, adapters: new Map([[adapter.id, adapter]]) };
  };
  // The model server started after the cached scan: the second scan finds its model.
  const late = fixture([null, { version: '1 model', models: ['fixture-model'] }]);
  assert.equal(await pickModel(late.adapters, {}, 'fixture-local'), 'fixture-model');
  assert.equal(late.adapter.detects, 2);
  // Still nothing on a second scan: refused, after two scans.
  const none = fixture([null]);
  await assert.rejects(pickModel(none.adapters, {}, 'fixture-local'), { code: 'missing_field' });
  assert.equal(none.adapter.detects, 2);
  // A configured model is used without a scan.
  const set = fixture([null]);
  assert.equal(await pickModel(set.adapters, { agents: { 'fixture-local': { model: 'configured-model' } } }, 'fixture-local'), 'configured-model');
  assert.equal(set.adapter.detects, 0);
});
