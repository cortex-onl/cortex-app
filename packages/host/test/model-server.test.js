// What a configured model server is sent, and when (site round 17 codex F3 and F5, round 18 codex F4 and F6): a
// session's conversation goes only to the address it started with, and a session named without a model picks one
// from a fresh scan.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectAgents } from '../src/agents/index.js';
import { localAdapter } from '../src/agents/local.js';
import { Hub } from '../src/hub.js';
import { pickModel } from '../src/ops.js';
import { Store } from '../src/store.js';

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

test('a session saved with history but no recorded address sends nothing', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'cortex-model-server-'));
  const seen = [];
  const server = createServer((req, res) => { seen.push(req.url); res.writeHead(500).end('fixture refusal'); });
  const port = await listen(server);
  t.after(() => { server.close(); rmSync(cwd, { recursive: true, force: true }); });
  // As an earlier version saved it: history, and no local-server.json.
  const files = new Map([['local-history.json', [
    { role: 'system', content: 'fixture system' }, { role: 'user', content: 'earlier fixture prompt' }, { role: 'assistant', content: 'earlier answer' },
  ]]]);
  const io = {
    store: {
      readJson: (id, name, fallback) => (files.has(name) ? structuredClone(files.get(name)) : fallback),
      writeJson: (id, name, value) => { files.set(name, structuredClone(value)); },
    },
    emit() {}, permission: () => ({ decision: 'allow' }), save() {},
  };
  const def = { id: 'fixture-local', label: 'Fixture model', base_url: `http://127.0.0.1:${port}/v1` };
  await assert.rejects(localAdapter(def).create({ id: 'ses_fixture', cwd, model: 'fixture-model' }, io, {}).prompt('later fixture prompt'),
    { code: 'model_server_unknown' });
  assert.deepEqual(seen, []);
  assert.equal(files.has('local-server.json'), false);
});

test('a session whose model server ID now names an agent sends nothing to that agent', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cortex-model-server-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(join(root, 'home'));
  let created = 0;
  const agent = { id: 'fixture-local', label: 'Fixture agent', transport: 'ACP',
    create: () => { created++; return { prompt: async () => ({ stop_reason: 'end_turn' }) }; } };
  const hub = new Hub({ store, adapters: new Map([[agent.id, agent]]) });
  const s = await hub.createSession({ cwd: root, agent: agent.id });
  // The conversation went to a model server under this ID before the configuration changed.
  store.writeJson(s.id, 'local-server.json', { base_url: 'http://127.0.0.1:9/v1' });
  assert.throws(() => hub.prompt(s.id, 'fixture prompt'), { code: 'model_server_changed' });
  assert.equal(created, 0);
});

test('a session named without a model picks from a fresh scan', async () => {
  const fixture = (answers) => {
    const adapter = { id: 'fixture-local', label: 'Fixture model', needs_model: true, transport: 'fixture', detects: 0,
      async detect() { return answers[Math.min(this.detects++, answers.length - 1)]; } };
    return { adapter, adapters: new Map([[adapter.id, adapter]]) };
  };
  // The cached scan names a model the server has since replaced: the fresh scan's model is used.
  const replaced = fixture([{ version: '1 model', models: ['old-model'] }, { version: '1 model', models: ['new-model'] }]);
  assert.deepEqual((await detectAgents(replaced.adapters, {})).find((a) => a.id === 'fixture-local')?.models, ['old-model']);
  assert.equal(await pickModel(replaced.adapters, {}, 'fixture-local'), 'new-model');
  assert.equal(replaced.adapter.detects, 2);
  // The model server started after the cached scan: the fresh scan finds its model.
  const late = fixture([null, { version: '1 model', models: ['fixture-model'] }]);
  await detectAgents(late.adapters, {});
  assert.equal(await pickModel(late.adapters, {}, 'fixture-local'), 'fixture-model');
  assert.equal(late.adapter.detects, 2);
  // Nothing on a fresh scan: refused.
  const none = fixture([null]);
  await assert.rejects(pickModel(none.adapters, {}, 'fixture-local'), { code: 'missing_field' });
  assert.equal(none.adapter.detects, 1);
  // A configured model is used without a scan.
  const set = fixture([null]);
  assert.equal(await pickModel(set.adapters, { agents: { 'fixture-local': { model: 'configured-model' } } }, 'fixture-local'), 'configured-model');
  assert.equal(set.adapter.detects, 0);
});
