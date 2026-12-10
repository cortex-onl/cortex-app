import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createHost } from '../src/server.js';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { procHooks } from '../src/agents/proc.js';
import { CODEX_PATCH } from '../src/ops.js';
import { sources } from '../../../scripts/promise-sweep.mjs';

const command = fileURLToPath(new URL('./fixtures/codex-app-server.js', import.meta.url));

async function setup(t, { legacy = false, policy = {}, probeFailure = false, replaceable = false, resistTerm = false, discoverySentinel = false, incompatibleSchema = false, slowGroup = false } = {}) {
  process.env.CORTEX_HOST_MOCK = '1';
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-codex-test-')));
  const home = join(root, 'home');
  const previousHome = process.env.CORTEX_HOST_HOME;
  process.env.CORTEX_HOST_HOME = home;
  const previousPath = process.env.PATH;
  const invocationMarker = join(root, 'grok-invoked');
  if (discoverySentinel) {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const sentinel = join(bin, 'grok');
    writeFileSync(sentinel, '#!/bin/sh\ntouch "' + invocationMarker + '"\necho "fixture discovery sentinel"\nexit 2\n');
    chmodSync(sentinel, 0o755);
    process.env.PATH = `${bin}:${previousPath}`;
  }
  const probeMarker = join(root, 'probe-ready');
  const executable = join(root, 'replaceable-codex');
  const install = (old) => {
    const version = executable + '.new';
    const legacyHelp = `if (process.argv.slice(2).join(' ') === 'app-server --help') {
      console.error("error: unrecognized subcommand 'app-server'");
      process.exit(2);
    }
`;
    writeFileSync(version, `#!/usr/bin/env node
${old ? legacyHelp : ''}import(${JSON.stringify(new URL('./fixtures/codex-app-server.js', import.meta.url).href)});
`, { mode: 0o700 });
    renameSync(version, executable);
  };
  if (replaceable) install(true);
  const project = join(root, 'project');
  const traceFile = join(root, 'trace.jsonl');
  const output = join(project, 'edited.txt');
  mkdirSync(home);
  mkdirSync(project);
  const disabled = ['claude', 'codex-local', ...ACP_AGENTS.map((a) => a.id), ...ACP_REGISTRY_AGENTS.map((a) => a.id)];
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    agents: {
      ...Object.fromEntries(disabled.map((id) => [id, { command: join(root, 'disabled') }])),
      codex: { command: replaceable ? executable : command, env: {
        CORTEX_CODEX_FIXTURE_TRACE: traceFile,
        CORTEX_CODEX_FIXTURE_LEGACY: legacy ? '1' : '0',
        CORTEX_CODEX_FIXTURE_INCOMPATIBLE_SCHEMA: incompatibleSchema ? '1' : '0',
        CORTEX_CODEX_FIXTURE_POLICY: JSON.stringify(policy),
        CORTEX_CODEX_FIXTURE_RESIST_TERM: resistTerm ? '1' : '0',
        CORTEX_CODEX_FIXTURE_SLOW_GROUP: slowGroup ? '1' : '0',
        ...(probeFailure && { CORTEX_CODEX_FIXTURE_PROBE_MARKER: probeMarker }),
      } },
    },
    providers: ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' })),
  }));

  let host, base;
  const start = async () => {
    host = createHost({ home });
    await new Promise((resolve) => host.server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${host.server.address().port}`;
  };
  const stop = async () => {
    host.server.closeAllConnections();
    await new Promise((resolve) => host.server.close(resolve));
    await host.stopped;
    for (let i = 0; i < 100 && host.hub.checkpoints.active.size; i++) await delay(20);
  };
  t.after(async () => {
    await stop();
    // A fixture writer can still be finishing a file after the host stops; retry a transient ENOTEMPTY.
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.CORTEX_HOST_HOME;
    else process.env.CORTEX_HOST_HOME = previousHome;
  });
  await start();

  const call = async (method, path, body, status = 200, token = host.token) => {
    const response = await fetch(base + path, {
      method, headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const session = (mode, prompt) => call('POST', '/v1/sessions', { agent: 'codex', cwd: project, mode, prompt });
  const wait = async (id, reason, after = 0) => {
    const w = await call('GET', `/v1/sessions/${id}/wait?after=${after}&timeout_s=15`);
    assert.equal(w.reason, reason, JSON.stringify(w.session.last_error ?? w.last_message));
    return w;
  };
  const decide = (p, decision, note) => call('POST', `/v1/permissions/${p.id}`, { decision, note });
  const trace = () => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { call, session, wait, decide, trace, home, project, root, output, start, stop, probeMarker, install, base, invocationMarker };
}

const decisions = (trace) => trace.filter((m) => typeof m.id === 'string' && m.id.startsWith('approval-')).map((m) => m.result);

test('Codex ask waits for one-time approval and applies the complete in-folder patch', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'patch updated');
  const w = await h.wait(s.id, 'permission_requested');
  const [p] = w.pending_permissions;
  assert.equal(p.cwd, h.project);
  assert.deepEqual(p.decisions, ['allow', 'deny']);
  assert.deepEqual(p.input.changes, [{ path: 'edited.txt', kind: { type: 'add' }, diff: 'fixture edit\n' }]);
  assert.equal(existsSync(h.output), false);
  assert.deepEqual(decisions(h.trace()), []);
  const answer = await h.decide(p, 'allow');
  assert.equal(answer.state, 'allowed');
  assert.equal(answer.decision, 'allow');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.last_message, 'Patch accepted');
  assert.deepEqual(end.pending_permissions, []);
  assert.ok(!end.events.some((e) => e.type === 'permission.auto'));
  assert.equal(readFileSync(h.output, 'utf8'), 'fixture edit\n');
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }]);
  assert.deepEqual(end.session.usage, { input_tokens: 9, output_tokens: 4, cost_usd: 0 });
  const { events } = await h.call('GET', '/v1/sessions/' + s.id + '/events');
  assert.deepEqual(events.find((e) => e.type === 'agent.ready').data, { model: 'fixture-model' });
  assert.deepEqual(events.find((e) => e.type === 'tool.started').data.input.changes, [{ path: 'edited.txt', kind: 'add' }]);
  assert.deepEqual(events.find((e) => e.type === 'tool.completed').data, { id: 'patch', status: 'completed', output: '' });
  // Site round 21 codex F1: a fresh request joins a scan already running, so let any such scan finish before counting probes.
  await h.call('GET', '/v1/agents?fresh=true');
  const beforeRefresh = h.trace().filter((m) => m.probe === 'app-server').length;
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  const codex = agents.find((a) => a.id === 'codex');
  assert.equal(codex.transport, 'codex app-server (stdio)');
  assert.match(codex.approvals, /^Cortex requests read-only access in ask\./);
  assert.match(codex.approvals, /Full runs without Cortex approval prompts\./);
  const retired = /Cortex relays Codex approval requests it can show in full/i;
  assert.doesNotMatch(codex.approvals, retired);
  for (const file of sources) {
    assert.doesNotMatch(readFileSync(new URL('../../../' + file, import.meta.url), 'utf8'), retired, file);
  }
  // Site round 4 grok F2: the running host states the shared ask-mode patch sentence, not the older one.
  assert.ok(codex.approvals.includes(CODEX_PATCH), codex.approvals);
  assert.doesNotMatch(codex.approvals, /asks once for each in-folder patch/);
  assert.match(codex.approvals, /The exec JSON fallback records each file change Codex reports after the device and inode check and the link check, without that path check/);
  assert.equal(h.trace().filter((m) => m.probe === 'app-server').length, beforeRefresh + 1);
});

test('Codex receives a decline and finishes the turn normally', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'command');
  const w = await h.wait(s.id, 'permission_requested');
  await h.decide(w.pending_permissions[0], 'deny', 'Keep the file untouched.');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.last_message, 'Command declined');
  assert.deepEqual(decisions(h.trace()), [{ decision: 'decline' }]);
  assert.equal(existsSync(h.output), false);
  assert.equal(end.events.find((e) => e.type === 'permission.resolved').data.note, 'Keep the file untouched.');
});

test('Codex edits records a native in-folder patch and waits for a command', async (t) => {
  const h = await setup(t);
  const s = await h.session('edits', 'native edit then command');
  const w = await h.wait(s.id, 'permission_requested');
  assert.equal(readFileSync(h.output, 'utf8'), 'fixture edit\n');
  assert.equal(w.events.find((e) => e.type === 'permission.auto')?.data.tool, 'apply_patch');
  assert.deepEqual(decisions(h.trace()), []);
  const [p] = w.pending_permissions;
  assert.equal(p.tool, 'shell');
  assert.equal(p.kind, 'execute');
  assert.equal(p.input.command, 'printf fixture');
  await h.decide(p, 'allow_session');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.deepEqual(decisions(h.trace()), [{ decision: 'acceptForSession' }]);
  assert.deepEqual(end.events.find((e) => e.type === 'tool.completed').data, { id: 'command', status: 'completed', output: 'fixture', exit_code: 0 });

  const again = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'command' });
  const pending = await h.wait(s.id, 'permission_requested', again.after);
  await h.decide(pending.pending_permissions[0], 'allow');
  const repeat = await h.wait(s.id, 'turn_completed', pending.next_after);
  assert.ok(!repeat.events.some((e) => e.type === 'permission.auto'));
  assert.equal(repeat.session.usage.input_tokens, 18);
});

test('Codex edits records native workspace patches and declines requests beyond its folder', async (t) => {
  const h = await setup(t);
  symlinkSync(h.root, join(h.project, 'escape'), 'dir');
  const s = await h.session('edits', 'native edit');
  const first = await h.wait(s.id, 'turn_completed');
  assert.equal(first.events.find((e) => e.type === 'permission.auto')?.data.tool, 'apply_patch');
  const unsafePatches = ['outside', 'missing', 'grant', 'metadata', 'move', 'escalated'];
  for (const unsafe of unsafePatches) {
    const next = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: `unsafe ${unsafe}` });
    const end = await h.wait(s.id, 'turn_completed', next.after);
    assert.equal(end.last_message, 'Patch declined');
    assert.ok(!end.events.some((e) => e.type === 'permission.auto'));
  }
  const linked = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'unsafe symlink' });
  const stopped = await h.wait(s.id, 'turn_failed', linked.after);
  assert.match(stopped.session.last_error.message, /hard link or symbolic link/);
  assert.equal(existsSync(join(h.root, 'outside.txt')), false);
  assert.equal(existsSync(join(h.root, 'test.txt')), false);
  assert.deepEqual(decisions(h.trace()), Array.from({ length: unsafePatches.length }, () => ({ decision: 'decline' })));
});

test('Codex full uses unrestricted mode with no approval wait', async (t) => {
  const h = await setup(t);
  const s = await h.session('full', 'native edit');
  const w = await h.wait(s.id, 'turn_completed');
  assert.equal(w.last_message, 'Patch accepted');
  assert.deepEqual(decisions(h.trace()), []);
  assert.ok(!w.events.some((e) => e.type === 'permission.requested'));
});

test('Codex interrupts a pending approval and resumes its saved thread after a restart', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'command');
  const w = await h.wait(s.id, 'permission_requested');
  await h.call('POST', `/v1/sessions/${s.id}/interrupt`);
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.events.find((e) => e.type === 'turn.completed').data.stop_reason, 'cancelled');
  assert.equal(existsSync(h.output), false);
  assert.equal(h.trace().find((m) => m.method === 'turn/interrupt').params.turnId, 'turn-1');
  const saved = JSON.parse(readFileSync(join(h.home, 'sessions', s.id, 'session.json'), 'utf8'));
  assert.equal(saved.native.thread_id, 'fixture-thread');

  await h.stop();
  await h.start();
  const resumed = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'just reply' });
  assert.equal((await h.wait(s.id, 'turn_completed', resumed.after)).last_message, 'Resumed');
  assert.equal(h.trace().find((m) => m.method === 'thread/resume').params.threadId, 'fixture-thread');
  const resumedConfig = h.trace().find((m) => m.method === 'thread/resume').params.config;
  assert.equal(resumedConfig.web_search, 'disabled');
  assert.deepEqual(resumedConfig.mcp_servers, {});
  const startedConfig = h.trace().find((m) => m.method === 'thread/start').params.config;
  assert.equal(startedConfig.web_search, 'disabled');
  assert.deepEqual(startedConfig.mcp_servers, {});
  const last = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'command' });
  await h.wait(s.id, 'permission_requested', last.after);
  const { pid } = h.trace().findLast((m) => m.pid);
  assert.equal((await h.call('DELETE', `/v1/sessions/${s.id}`)).state, 'closed');
  assert.deepEqual((await h.call('GET', '/v1/permissions')).permissions, []);
  assert.equal(existsSync(h.output), false);
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch (err) {
      assert.equal(err.code, 'ESRCH');
      return;
    }
    await delay(20);
  }
  assert.fail('Closing the session left the stand-in process running.');
});

test('Codex without app-server support still runs and resumes through exec JSON', async (t) => {
  const h = await setup(t, { legacy: true });
  const s = await h.session('ask', 'first');
  const first = await h.wait(s.id, 'turn_completed');
  assert.equal(first.last_message, 'Legacy reply');
  assert.equal(first.session.usage.input_tokens, 7);
  const next = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'second' });
  assert.equal((await h.wait(s.id, 'turn_completed', next.after)).last_message, 'Legacy reply');
  const [initial, resume] = h.trace().filter((m) => m.exec).map((m) => m.exec);
  assert.ok(initial.includes('read-only'));
  assert.ok(initial.includes('web_search="disabled"'));
  assert.ok(initial.includes('mcp_servers={}'));
  assert.deepEqual(resume.slice(0, 3), ['exec', 'resume', 'legacy-thread']);
  assert.ok(resume.includes('sandbox_mode="read-only"'));
  assert.ok(resume.includes('web_search="disabled"'));
  assert.ok(resume.includes('mcp_servers={}'));
  const full = await h.session('full', 'first');
  await h.wait(full.id, 'turn_completed');
  const fullArgs = h.trace().filter((m) => m.exec).at(-1).exec;
  assert.ok(fullArgs.includes('danger-full-access'));
  assert.equal(fullArgs.includes('web_search="disabled"'), false);
  assert.equal(fullArgs.includes('mcp_servers={}'), false);
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  assert.equal(agents.find((a) => a.id === 'codex').transport, 'codex exec --json');
});

test('Codex ask and edits stop a web search or MCP tool call that still starts', async (t) => {
  const h = await setup(t);
  for (const mode of ['ask', 'edits']) {
    for (const type of ['webSearch', 'mcpToolCall']) {
      const s = await h.session(mode, `fixture network ${type}`);
      const end = await h.wait(s.id, 'turn_failed');
      assert.match(end.session.last_error.message, /web search or MCP tool call/);
      assert.match(end.events.find((e) => e.type === 'permission.skipped').data.note, /tries to stop the turn/);
      assert.equal(h.trace().filter((m) => m.method === 'thread/start').at(-1).params.config.web_search, 'disabled');
    }
  }
  const edits = h.trace().find((m) => m.method === 'thread/start' && m.params.sandbox === 'workspace-write').params.config;
  assert.deepEqual(edits.mcp_servers, {});
  assert.equal(edits.sandbox_workspace_write.network_access, false);
  const full = await h.session('full', 'fixture network webSearch');
  const done = await h.wait(full.id, 'turn_completed');
  assert.equal(done.last_message, 'Network item');
  assert.equal(h.trace().find((m) => m.method === 'thread/start' && m.params.sandbox === 'danger-full-access').params.config, undefined);
});

test('Codex ask stops a web search first seen at completion without logging its result', async (t) => {
  const h = await setup(t);
  for (const type of ['webSearch', 'mcpToolCall']) {
    const s = await h.session('ask', `fixture completed network ${type}`);
    const end = await h.wait(s.id, 'turn_failed');
    assert.match(end.session.last_error.message, /web search or MCP tool call/);
    assert.match(end.events.find((e) => e.type === 'permission.skipped').data.note, /tries to stop the turn/);
    assert.equal(end.events.some((e) => e.type === 'tool.started' || e.type === 'tool.completed'), false);
    assert.equal(JSON.stringify(end.events).includes('completed network result'), false);
  }
});

function notAlive(pid) {
  try { process.kill(pid, 0); return false; }
  catch (err) {
    if (err.code === 'ESRCH' || err.code === 'EPERM') return true;
    throw err;
  }
}

async function until(deadline, read) {
  let value;
  while (Date.now() < deadline) {
    value = await read();
    if (value) return value;
    await delay(50);
  }
  return value;
}

test('Codex keeps the workspace reserved until the app-server process group stops', { timeout: 20000 }, async (t) => {
  const h = await setup(t, { slowGroup: true });
  const s = await h.session('ask', 'fixture network webSearch');
  const events = async () => (await h.call('GET', `/v1/sessions/${s.id}/events`)).events;
  const skipped = await until(Date.now() + 5000, async () => (await events()).some((event) => event.type === 'permission.skipped'));
  assert.equal(skipped, true);
  const restore = await h.call('POST', `/v1/sessions/${s.id}/restore`, { turn: 1, at: 'start' }, 409);
  assert.equal(restore.error.code, 'turn_in_progress');
  const purge = await h.call('DELETE', `/v1/sessions/${s.id}/checkpoints`, undefined, 409);
  assert.equal(purge.error.code, 'turn_in_progress');
  const end = await h.wait(s.id, 'turn_failed');
  assert.match(end.session.last_error.message, /web search or MCP tool call/);
  const marker = h.trace().find((row) => row.slowGroup);
  assert.equal(typeof marker?.pid, 'number');
  assert.equal(typeof marker?.child, 'number');
  const gone = await until(Date.now() + 5000, () => notAlive(marker.pid) && notAlive(marker.child));
  assert.equal(gone, true);
});

test('Codex surfaces a failed app-server cleanup while the workspace stays reserved', { timeout: 30000 }, async (t) => {
  const h = await setup(t);
  const realKill = process.kill;
  const mocked = t.mock.method(process, 'kill', (pid, signal) => {
    if (typeof pid === 'number' && pid < 0) throw Object.assign(new Error('The process group did not exit.'), { code: 'EPERM' });
    return realKill.call(process, pid, signal);
  });
  // On macOS the host reads EPERM for a group as "maybe exited" and asks ps; model a group ps still lists.
  const groupExited = procHooks.groupExited;
  procHooks.groupExited = async () => false;
  try {
    const s = await h.session('ask', 'fixture network webSearch');
    const events = async () => (await h.call('GET', `/v1/sessions/${s.id}/events`)).events;
    // The stop gives the group 5 s before it reports failure, so wait past that deadline.
    const note = await until(Date.now() + 15000, async () => (await events()).find((event) => event.data?.id === 'codex-cleanup'));
    assert.match(note?.data.note, /Codex process cleanup failed/);
    assert.equal((await h.call('GET', `/v1/sessions/${s.id}`)).state, 'running');
    const restore = await h.call('POST', `/v1/sessions/${s.id}/restore`, { turn: 1, at: 'start' }, 409);
    assert.equal(restore.error.code, 'turn_in_progress');
  } finally {
    procHooks.groupExited = groupExited;
    mocked.mock.restore();
  }
});

test('Codex exec network stop ends a resistant process group and keeps the policy failure', { timeout: 20000 }, async (t) => {
  const h = await setup(t, { legacy: true });
  const s = await h.session('ask', 'resistant web search');
  const end = await h.wait(s.id, 'turn_failed');
  assert.match(end.session.last_error.message, /web search or MCP tool call/);
  const marker = h.trace().find((row) => row.resist);
  assert.equal(typeof marker?.pid, 'number');
  assert.equal(typeof marker?.child, 'number');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (!notAlive(marker.pid) || !notAlive(marker.child))) await delay(50);
  assert.equal(notAlive(marker.pid), true);
  assert.equal(notAlive(marker.child), true);
});

test('Codex exec fallback stops a web search or MCP tool call in ask and edits', async (t) => {
  const h = await setup(t, { legacy: true });
  for (const [mode, text] of [['ask', 'web search'], ['edits', 'mcp tool']]) {
    const s = await h.session(mode, text);
    const end = await h.wait(s.id, 'turn_failed');
    assert.match(end.session.last_error.message, /web search or MCP tool call/);
    assert.ok(end.events.some((e) => e.type === 'permission.skipped'));
    const args = h.trace().filter((m) => m.exec).at(-1).exec;
    assert.ok(args.includes('web_search="disabled"'));
    assert.ok(args.includes('mcp_servers={}'));
  }
});

const fixturePatch = (options) => `fixture patch ${JSON.stringify(options)}`;
const fixtureCommand = (options) => `fixture command ${JSON.stringify(options)}`;
const nextTurn = (h, s, text) => h.call('POST', `/v1/sessions/${s.id}/turns`, { text });
const answerPath = (p) => `/v1/permissions/${p.id}`;
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function trySessionApproval(h, p) {
  const answer = await fetch(h.base + answerPath(p), {
    method: 'POST', headers: {
      authorization: `Bearer ${readFileSync(join(h.home, 'token'), 'utf8').trim()}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ decision: 'allow_session' }),
  });
  if (answer.status === 400) {
    assert.equal((await answer.json()).error.code, 'bad_field');
    await h.decide(p, 'allow');
  }
  return answer.status;
}

test('Codex declines explicit patches and commands whose previews are too large', async (t) => {
  const h = await setup(t);
  const large = 'x'.repeat(8_001);
  const s = await h.session('ask');
  const requests = [
    ['Patch declined', fixturePatch({ change: { diff: '+' + large } })],
    ['Command declined', fixtureCommand({ command: 'echo ' + large })],
  ];
  const results = [];
  for (const [, request] of requests) {
    const turn = await nextTurn(h, s, request);
    const first = await h.call('GET', `/v1/sessions/${s.id}/wait?after=${turn.after}&timeout_s=15`);
    const [preview] = first.pending_permissions;
    if (preview) {
      assert.match(String(preview.input), /clipped/);
      await h.decide(preview, 'allow');
    }
    results.push(await h.wait(s.id, 'turn_completed', preview ? first.next_after : turn.after));
  }
  assert.deepEqual(decisions(h.trace()), [{ decision: 'decline' }, { decision: 'decline' }]);
  assert.equal(existsSync(h.output), false);
  for (const [i, result] of results.entries()) {
    assert.equal(result.last_message, requests[i][0]);
    assert.match(result.events.find((e) => e.type === 'permission.skipped').data.note, /too large/i);
  }
});

test('Codex a stale patch cannot create a session allowance or be applied', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', fixturePatch({ stale: true }));
  const w = await h.wait(s.id, 'permission_requested');
  const [p] = w.pending_permissions;
  assert.deepEqual(p.decisions, ['allow', 'deny']);
  const invalid = await h.call('POST', answerPath(p), { decision: 'allow_session' }, 400);
  assert.equal(invalid.error.code, 'bad_field');
  assert.equal((await h.decide(p, 'allow')).state, 'denied');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.last_message, 'Patch declined');
  assert.deepEqual(end.pending_permissions, []);
  assert.deepEqual(decisions(h.trace()), [{ decision: 'decline' }]);
  assert.equal(existsSync(h.output), false);
  const saved = JSON.parse(readFileSync(join(h.home, 'sessions', s.id, 'session.json'), 'utf8'));
  assert.deepEqual(saved.allow_tools, []);
  const next = await nextTurn(h, s, 'edit');
  const again = await h.wait(s.id, 'permission_requested', next.after);
  await h.decide(again.pending_permissions[0], 'deny');
  assert.equal((await h.wait(s.id, 'turn_completed', again.next_after)).last_message, 'Patch declined');
});

test('Codex in-folder patches do not authorize a later outside path or root grant', async (t) => {
  const h = await setup(t);
  symlinkSync(h.root, join(h.project, 'escape'), 'dir');
  const s = await h.session('ask', 'edit');
  const first = await h.wait(s.id, 'permission_requested');
  await h.decide(first.pending_permissions[0], 'allow');
  assert.equal((await h.wait(s.id, 'turn_completed', first.next_after)).last_message, 'Patch accepted');

  const unsafe = ['outside', 'grant', 'metadata', 'missing', 'move'].map((kind) => 'unsafe ' + kind);
  unsafe.push(fixturePatch({ change: { path: join(h.root, 'outside.txt') } }));
  for (const text of unsafe) {
    const next = await nextTurn(h, s, text);
    const end = await h.wait(s.id, 'turn_completed', next.after);
    assert.equal(end.last_message, 'Patch declined');
    assert.deepEqual(end.pending_permissions, []);
    assert.ok(end.events.some((e) => e.type === 'permission.skipped'));
    assert.ok(!end.events.some((e) => e.type === 'permission.requested' || e.type === 'permission.auto'));
  }
  const linked = await nextTurn(h, s, 'unsafe symlink');
  const stopped = await h.wait(s.id, 'turn_failed', linked.after);
  assert.match(stopped.session.last_error.message, /hard link or symbolic link/);
  assert.equal(existsSync(join(h.root, 'outside.txt')), false);
  assert.equal(readFileSync(h.output, 'utf8'), 'fixture edit\n');
  assert.deepEqual(decisions(h.trace()), [
    { decision: 'accept' }, ...Array.from({ length: unsafe.length }, () => ({ decision: 'decline' })),
  ]);
});

test('Codex ignores a saved tool allowance for explicit approvals', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask');
  await h.stop();
  const savedPath = join(h.home, 'sessions', s.id, 'session.json');
  const saved = JSON.parse(readFileSync(savedPath, 'utf8'));
  writeFileSync(savedPath, JSON.stringify({ ...saved, allow_tools: ['apply_patch', 'shell'] }));
  await h.start();
  const next = await nextTurn(h, s, 'edit');
  const w = await h.wait(s.id, 'permission_requested', next.after);
  assert.ok(!w.events.some((e) => e.type === 'permission.auto'));
  assert.deepEqual(decisions(h.trace()), []);
  await h.decide(w.pending_permissions[0], 'deny', 'Keep the file untouched.');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.last_message, 'Patch declined');
  assert.equal(end.events.find((e) => e.type === 'permission.resolved').data.note, 'Keep the file untouched.');
  assert.equal(existsSync(h.output), false);
  const commandTurn = await nextTurn(h, s, 'command');
  await h.wait(s.id, 'permission_requested', commandTurn.after);
});

test('Codex command choices respect the protocol and expose the action working directory and privileges', async (t) => {
  const h = await setup(t);
  const cwd = join(h.root, 'action-folder');
  mkdirSync(cwd);
  const extra = { network: { enabled: true }, fileSystem: null };
  const network = { host: 'fixture.invalid', protocol: 'https' };
  const s = await h.session('ask', fixtureCommand({ cwd, additionalPermissions: extra, networkApprovalContext: network, availableDecisions: ['accept', 'decline'] }));
  const w = await h.wait(s.id, 'permission_requested');
  const [p] = w.pending_permissions;
  const status = await trySessionApproval(h, p);
  await h.wait(s.id, 'turn_completed', w.next_after);
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }]);
  assert.equal(status, 400);
  assert.equal(p.cwd, cwd);
  assert.deepEqual(p.input.additionalPermissions, extra);
  assert.deepEqual(p.input.networkApprovalContext, network);
  assert.deepEqual(p.decisions, ['allow', 'deny']);

  const restricted = await nextTurn(h, s, fixtureCommand({ availableDecisions: ['decline'] }));
  const denyOnly = await h.wait(s.id, 'permission_requested', restricted.after);
  assert.deepEqual(denyOnly.pending_permissions[0].decisions, ['deny']);
  await h.call('POST', answerPath(denyOnly.pending_permissions[0]), { decision: 'allow' }, 400);
  await h.decide(denyOnly.pending_permissions[0], 'deny');
  await h.wait(s.id, 'turn_completed', denyOnly.next_after);
  assert.deepEqual(decisions(h.trace()).at(-1), { decision: 'decline' });
});

test('Codex browser approval shows command context and only offers available decisions', () => {
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const renderer = app.slice(app.indexOf('function permBody('), app.indexOf('// ---- the session timeline'));
  const card = runInNewContext(renderer + '\npermCard(p, true)', {
    h: (tag, attrs, ...children) => [tag, children], folder: (cwd) => cwd.split('/').at(-1),
    p: {
      agent: 'codex', kind: 'execute', title: 'Run a command', cwd: '/work/action', decisions: ['allow', 'deny'],
      input: { command: 'echo fixture', cwd: '/work/action', kind: 'command', networkApprovalContext: { host: 'fixture.invalid' }, additionalPermissions: { network: { enabled: true } } },
    },
  }).flat(Infinity);
  for (const expected of ['/work/action', 'fixture.invalid', 'enabled']) {
    assert.ok(card.some((value) => String(value).includes(expected)), expected);
  }
  assert.ok(card.includes('Allow'));
  assert.ok(card.includes('Deny'));
  assert.ok(!card.includes('Allow for this session'));
});

test('Codex CLI shutdown reaps an app server that ignores SIGTERM', async (t) => {
  const h = await setup(t, { resistTerm: true });
  await h.stop();
  const addr = new URL(h.base);
  const proc = spawn(process.execPath, [cli, 'serve', '--port', addr.port, '--listen', '127.0.0.1'], { stdio: ['ignore', 'ignore', 'ignore'] });
  const exited = once(proc, 'exit');
  let child;
  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    if (child) { try { process.kill(child, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; } }
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(addr)).ok) break; } catch { /* wait for the test listener */ }
    await delay(20);
  }
  const s = await h.session('ask', 'command');
  await h.wait(s.id, 'permission_requested');
  child = h.trace().findLast((m) => m.pid).pid;
  proc.kill('SIGTERM');
  await exited;
  assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
  child = undefined;
});

test('Codex never chooses exec on a transient app-server probe failure and fresh discovery retries', async (t) => {
  const h = await setup(t, { probeFailure: true });
  const s = await h.session('ask', 'just reply');
  const end = await h.wait(s.id, 'turn_failed');
  assert.match(end.session.last_error.message, /app-server.*probe/i);
  assert.equal(h.trace().some((m) => m.exec), false);
  const unavailable = await h.call('GET', '/v1/agents?fresh=true');
  const undiscovered = unavailable.agents.find((a) => a.id === 'codex');
  assert.equal(undiscovered.available, false);
  assert.equal(undiscovered.transport, 'undetected');
  writeFileSync(h.probeMarker, '');
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  assert.equal(agents.find((a) => a.id === 'codex').transport, 'codex app-server (stdio)');
  const next = await nextTurn(h, s, 'just reply');
  assert.equal((await h.wait(s.id, 'turn_completed', next.after)).last_message, 'Resumed');
});

test('Codex sees a same-path executable upgrade before starting a new session', async (t) => {
  const h = await setup(t, { replaceable: true });
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  assert.equal(agents.find((a) => a.id === 'codex').transport, 'codex exec --json');
  h.install(false);
  const s = await h.session('ask', 'just reply');
  const end = await h.wait(s.id, 'turn_completed');
  assert.equal(end.last_message, 'Resumed');
  assert.ok(!h.trace().some((m) => m.exec));
  const refreshed = await h.call('GET', '/v1/agents?fresh=true');
  assert.equal(refreshed.agents.find((a) => a.id === 'codex').transport, 'codex app-server (stdio)');
});

test('Codex workspace audit accepts a delete whose file is gone or still one regular file, as the edits sentence says', async (t) => {
  const { isWorkspaceChange } = await import('../src/agents/codex-approval.js');
  const { directoryIdentity } = await import('../src/checkpoint-workspace.js');
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-codex-delete-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'dir'));
  writeFileSync(join(cwd, 'dir', 'still.txt'), 'still\n');
  writeFileSync(join(cwd, 'dir', 'twice.txt'), 'twice\n');
  linkSync(join(cwd, 'dir', 'twice.txt'), join(cwd, 'dir', 'twice-link.txt'));
  writeFileSync(join(cwd, 'moved-to.txt'), 'moved\n');
  const id = directoryIdentity(cwd);
  const change = (path, kind) => [{ path, kind, diff: '' }];

  assert.equal(isWorkspaceChange(cwd, change(join(cwd, 'dir', 'gone.txt'), { type: 'delete' }), id), true);
  assert.equal(isWorkspaceChange(cwd, change(join(cwd, 'dir', 'still.txt'), { type: 'delete' }), id), true);
  assert.equal(isWorkspaceChange(cwd, change(join(cwd, 'dir', 'twice.txt'), { type: 'delete' }), id), false);
  assert.equal(isWorkspaceChange(cwd, change(join(cwd, 'dir', 'twice.txt'), { type: 'update' }), id), false);
  assert.equal(isWorkspaceChange(cwd, change(join(cwd, 'dir', 'absent.txt'), { type: 'update' }), id), false);
  assert.equal(isWorkspaceChange(cwd, change(join(cwd, 'old-name.txt'), { type: 'update', move_path: join(cwd, 'moved-to.txt') }), id), true);
  assert.equal(isWorkspaceChange(cwd, change(join(cwd, 'moved-to.txt'), { type: 'update', move_path: join(cwd, 'never-made.txt') }), id), false);
});

test('Codex workspace audit accepts an alias above the canonical workspace', async (t) => {
  const { isWorkspaceChange } = await import('../src/agents/codex-approval.js');
  const { directoryIdentity } = await import('../src/checkpoint-workspace.js');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-codex-alias-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = join(root, 'physical');
  const alias = join(root, 'alias');
  const cwd = join(parent, 'project');
  mkdirSync(cwd, { recursive: true });
  symlinkSync(parent, alias);
  mkdirSync(join(cwd, 'dir'));
  symlinkSync(join(cwd, 'dir'), join(cwd, 'link'));
  writeFileSync(join(cwd, 'kept.txt'), 'kept\n');
  const id = directoryIdentity(cwd);
  const change = (path, type = 'add') => [{ path, kind: { type }, diff: '' }];

  assert.equal(isWorkspaceChange(cwd, change(join(alias, 'project', 'new.txt')), id), false);
  assert.equal(isWorkspaceChange(cwd, change(join(alias, 'project', 'kept.txt'), 'update'), id), true);
  assert.equal(isWorkspaceChange(cwd, change(join(alias, 'project', 'link', 'new.txt')), id), false);
  assert.equal(isWorkspaceChange(cwd, change(join(alias, 'new.txt')), id), false);
  assert.equal(isWorkspaceChange(cwd, change(join(cwd, 'dir', 'gone.txt'), 'delete'), id), true);
  assert.equal(isWorkspaceChange(cwd, change(join(cwd, 'missing-dir', 'gone.txt'), 'delete'), id), false);
  renameSync(cwd, cwd + '-old');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'kept.txt'), 'kept\n');
  assert.equal(isWorkspaceChange(cwd, change(join(cwd, 'kept.txt'), 'update'), id), false);
});

test('Codex stand-in tests disable unrelated vendor discovery', async (t) => {
  const h = await setup(t, { discoverySentinel: true });
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  assert.equal(agents.find((a) => a.id === 'grok').available, false);
  assert.equal(existsSync(h.invocationMarker), false);
});

test('Codex vendor resolution cancels only the corresponding pending request', async (t) => {
  const h = await setup(t);
  const other = await h.session('ask', 'command');
  const otherWait = await h.wait(other.id, 'permission_requested');
  const marker = join(h.root, 'withdraw');
  const s = await h.session('ask', fixtureCommand({ resolved: marker }));
  const w = await h.wait(s.id, 'permission_requested');
  writeFileSync(marker, '');
  for (let i = 0; i < 100; i++) {
    const { session } = await h.call('GET', `/v1/sessions/${s.id}/wait?after=${w.next_after}&timeout_s=1`);
    if (session.state !== 'waiting') break;
    await delay(20);
  }
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.last_message, 'Request withdrawn');
  assert.deepEqual((await h.call('GET', '/v1/permissions')).permissions.map((p) => p.id), [otherWait.pending_permissions[0].id]);
  assert.equal((await h.call('POST', answerPath(w.pending_permissions[0]), { decision: 'allow' }, 409)).error.code, 'already_decided');
  assert.equal(decisions(h.trace()).length, 0);
});

test('Codex edits does not auto-approve an explicit patch even if its path is currently inside', async (t) => {
  const h = await setup(t);
  mkdirSync(join(h.project, 'sub'));
  const patch = fixturePatch({ change: { path: 'sub/fixture.txt' }, swapAfterReply: true });
  const ask = await h.session('ask', patch);
  const waiting = await h.wait(ask.id, 'permission_requested');
  await h.decide(waiting.pending_permissions[0], 'deny');
  await h.wait(ask.id, 'turn_completed', waiting.next_after);

  const s = await h.session('edits', patch);
  const end = await h.wait(s.id, 'turn_completed');
  assert.equal(end.last_message, 'Patch declined');
  assert.equal(existsSync(join(h.root, 'fixture.txt')), false);
  assert.equal(existsSync(join(h.project, 'sub', 'fixture.txt')), false);
  assert.deepEqual(decisions(h.trace()), [{ decision: 'decline' }, { decision: 'decline' }]);
  assert.ok(!end.events.some((e) => e.type === 'permission.requested' || e.type === 'permission.auto'));
});

test('Codex full accepts explicit file and command requests without a prompt', async (t) => {
  const h = await setup(t);
  const s = await h.session('full', 'edit then command');
  const end = await h.wait(s.id, 'turn_completed');
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }, { decision: 'accept' }]);
  assert.equal(readFileSync(h.output, 'utf8'), 'fixture edit\n');
  assert.ok(!end.events.some((e) => e.type === 'permission.requested'));
});

test('Codex rejects thread settings with network, extra roots, writable temp paths or a missing user reviewer', async (t) => {
  const cases = [
    ['ask', { sandbox: { networkAccess: true } }],
    ['ask', { approvalsReviewer: null }],
    ['edits', { sandbox: { writableRoots: ['/'] } }],
    ['edits', { sandbox: { excludeSlashTmp: false } }],
    ['edits', { sandbox: { excludeTmpdirEnvVar: false } }],
  ];
  for (const [mode, policy] of cases) {
    await t.test(JSON.stringify(policy), async (sub) => {
      const h = await setup(sub, { policy });
      const s = await h.session(mode, 'just reply');
      const end = await h.wait(s.id, 'turn_failed');
      assert.match(end.session.last_error.message, /sandbox or approval settings/);
      assert.ok(!h.trace().some((m) => m.method === 'turn/start'));
    });
  }
});

test('Codex supervised edits cannot overwrite an outside sentinel through a hard link', async (t) => {
  const h = await setup(t);
  const outside = join(h.root, 'sentinel');
  writeFileSync(outside, 'keep\n');
  linkSync(outside, join(h.project, 'linked.txt'));
  symlinkSync(outside, join(h.project, 'linked-sym.txt'));
  const warning = /hard link or symbolic link/;
  for (const path of ['linked.txt', 'linked-sym.txt']) {
    for (const mode of ['edits', 'ask']) {
      const s = await h.session(mode, fixturePatch({ change: { path } }));
      const end = await h.wait(s.id, 'turn_failed');
      assert.equal(readFileSync(outside, 'utf8'), 'keep\n');
      assert.match(end.session.last_error.message, warning);
      assert.match(end.events.find((e) => e.type === 'permission.skipped').data.note, warning);
      assert.ok(!end.events.some((e) => e.type === 'permission.auto' || e.type === 'permission.requested'));
    }
  }
  const written = await h.session('edits', fixturePatch({ change: { path: 'linked.txt' }, writeBeforeStart: true }));
  const stopped = await h.wait(written.id, 'turn_failed');
  assert.equal(readFileSync(outside, 'utf8'), 'changed\n');
  assert.match(stopped.session.last_error.message, warning);
  assert.match(stopped.events.find((e) => e.type === 'permission.skipped').data.note, /may have written through that link/);
});

test('Codex refuses a replaced session folder between turns and after a transport restart', async (t) => {
  const h = await setup(t);
  const s = await h.session('edits', 'just reply');
  await h.wait(s.id, 'turn_completed');
  const sessionFile = join(h.home, 'sessions', s.id, 'session.json');
  const identity = JSON.parse(readFileSync(sessionFile, 'utf8')).checkpoint_workspace;
  assert.match(identity, /^\d+:\d+$/);
  writeFileSync(join(h.project, 'marker.txt'), 'original\n');
  renameSync(h.project, h.project + '-original');
  mkdirSync(h.project, { mode: 0o700 });
  const replacement = join(h.project, 'marker.txt');
  writeFileSync(replacement, 'replacement\n');
  const starts = () => h.trace().filter((row) => row.method === 'turn/start').length;
  const before = starts();
  assert.equal(before, 1);
  const posted = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'native edit' });
  const end = await h.wait(s.id, 'turn_failed', posted.after);
  assert.equal(end.session.last_error.code, 'workspace_changed');
  assert.equal(readFileSync(replacement, 'utf8'), 'replacement\n');
  assert.equal(existsSync(join(h.project, 'edited.txt')), false);
  for (const type of ['permission.auto', 'tool.completed', 'message.completed', 'checkpoint.created']) {
    assert.equal(end.events.some((event) => event.type === type), false, type);
  }
  assert.equal(JSON.parse(readFileSync(sessionFile, 'utf8')).checkpoint_workspace, identity);
  assert.equal(starts(), before);

  await h.stop();
  await h.start();
  const again = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'native edit' });
  const restarted = await h.wait(s.id, 'turn_failed', again.after);
  assert.equal(restarted.session.last_error.code, 'workspace_changed');
  assert.equal(readFileSync(replacement, 'utf8'), 'replacement\n');
  assert.equal(existsSync(join(h.project, 'edited.txt')), false);
  assert.equal(starts(), before);
  assert.equal(h.trace().some((row) => row.method === 'thread/resume'), false);
  assert.equal(JSON.parse(readFileSync(sessionFile, 'utf8')).checkpoint_workspace, identity);
});

test('Codex emits one failed completion when a patch update is blocked after the tool started', async (t) => {
  const h = await setup(t);
  const outside = join(h.root, 'outside-link');
  writeFileSync(outside, 'kept\n');
  symlinkSync(outside, join(h.project, 'linked-sym.txt'));
  const s = await h.session('ask', 'fixture linked update');
  const end = await h.wait(s.id, 'turn_failed');
  const started = end.events.filter((e) => e.type === 'tool.started');
  const completed = end.events.filter((e) => e.type === 'tool.completed');
  assert.equal(started.length, 1);
  assert.equal(started[0].data.id, 'patch');
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0].data, { id: 'patch', status: 'failed', output: end.session.last_error.message });
  assert.match(end.session.last_error.message, /hard link or symbolic link/);
  assert.equal(readFileSync(outside, 'utf8'), 'kept\n');
});

test('Codex stops a file change when a parent inside the session folder is a symbolic link', async (t) => {
  const h = await setup(t);
  const real = join(h.project, 'real');
  mkdirSync(real, { mode: 0o700 });
  writeFileSync(join(real, 'file.txt'), 'kept\n');
  symlinkSync(real, join(h.project, 'via'), 'dir');
  const started = await h.session('ask', fixturePatch({ change: { path: 'via/file.txt' } }));
  const first = await h.wait(started.id, 'turn_failed');
  assert.match(first.session.last_error.message, /hard link or symbolic link/);
  assert.equal(readFileSync(join(real, 'file.txt'), 'utf8'), 'kept\n');
  assert.ok(!first.events.some((e) => e.type === 'permission.requested' || e.type === 'permission.auto' || e.type === 'tool.completed'));
  const completed = await h.session('edits', 'fixture completed link');
  const second = await h.wait(completed.id, 'turn_failed');
  assert.match(second.session.last_error.message, /hard link or symbolic link/);
  assert.equal(readFileSync(join(real, 'file.txt'), 'utf8'), 'kept\n');
  assert.equal(second.events.some((e) => e.type === 'tool.started' || e.type === 'tool.completed'), false);
});

test('Codex exec fallback stops a file item on a symbolic link inside the session folder', async (t) => {
  const h = await setup(t, { legacy: true });
  const real = join(h.project, 'real');
  mkdirSync(real, { mode: 0o700 });
  writeFileSync(join(real, 'file.txt'), 'kept\n');
  symlinkSync(real, join(h.project, 'via'), 'dir');
  const s = await h.session('edits', 'linked file');
  const end = await h.wait(s.id, 'turn_failed');
  assert.match(end.session.last_error.message, /hard link or symbolic link/);
  assert.equal(readFileSync(join(real, 'file.txt'), 'utf8'), 'kept\n');
  assert.equal(end.events.some((e) => e.type === 'tool.started' || e.type === 'tool.completed'), false);
});

test('Codex ask declines a pending patch if its parent becomes a link or a different directory', async (t) => {
  const h = await setup(t);
  const sub = join(h.project, 'sub');
  for (const [substitute, linked] of [[() => symlinkSync(h.root, sub, 'dir'), true], [() => mkdirSync(sub), false]]) {
    mkdirSync(sub);
    const s = await h.session('ask', fixturePatch({ change: { path: 'sub/fixture.txt' } }));
    const w = await h.wait(s.id, 'permission_requested');
    const [p] = w.pending_permissions;
    renameSync(sub, sub + '-old');
    substitute();

    const answer = await h.decide(p, 'allow');
    assert.equal(answer.state, 'denied');
    assert.equal(answer.requested_decision, 'allow');
    assert.equal(answer.decision, 'deny');
    assert.match(answer.note, /patch.*path changed/i);
    const end = linked
      ? await h.wait(s.id, 'turn_failed', w.next_after)
      : await h.wait(s.id, 'turn_completed', w.next_after);
    if (linked) assert.match(end.session.last_error.message, /hard link or symbolic link/);
    else assert.equal(end.last_message, 'Patch declined');
    assert.deepEqual(end.pending_permissions, []);
    const { events } = await h.call('GET', `/v1/sessions/${s.id}/events`);
    const resolved = events.filter((e) => e.type === 'permission.resolved');
    assert.deepEqual(resolved.map((e) => e.data), [{
      id: p.id, tool: 'apply_patch', decision: 'deny', requested_decision: 'allow', note: answer.note,
    }]);
    assert.deepEqual(decisions(h.trace()).at(-1), { decision: 'decline' });
    assert.equal(existsSync(join(h.root, 'fixture.txt')), false);
    assert.equal(existsSync(join(sub, 'fixture.txt')), false);
    assert.equal(existsSync(join(sub + '-old', 'fixture.txt')), false);
    rmSync(sub, { recursive: true });
    rmSync(sub + '-old', { recursive: true });
  }
});

test('Codex fails the turn if it reports an unexpected completed file change', async (t) => {
  const h = await setup(t);
  for (const [mode, unsafe] of [['ask', undefined], ['edits', 'outside']]) {
    const s = await h.session(mode, fixturePatch({ native: true, unsafe }));
    const end = await h.wait(s.id, 'turn_failed');
    assert.match(end.session.last_error.message, /without a matching approval or workspace change/i);
    assert.ok(end.events.some((e) => e.type === 'permission.skipped'));
    assert.ok(!end.events.some((e) => e.type === 'tool.completed' && e.data.status === 'completed'));
    const failed = end.events.find((e) => e.type === 'tool.completed' && e.data.id === 'patch')?.data;
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.output, end.session.last_error.message);
  }
  assert.equal(existsSync(h.output), true);
  assert.equal(existsSync(join(h.root, 'outside.txt')), true);
});

test('Codex relays reviewable stdin and human command requests and refuses standing extra permissions', async (t) => {
  const h = await setup(t);
  const extra = await h.session('ask', 'fixture permissions');
  const end = await h.wait(extra.id, 'turn_completed');
  assert.deepEqual(decisions(h.trace()), [{ permissions: {}, scope: 'turn' }]);
  assert.match(end.events.find((e) => e.type === 'permission.skipped').data.note, /additional permissions/i);
  for (const kind of ['writeStdin', 'humanCommand']) {
    const recipient = kind === 'writeStdin' ? { processId: 'fixture-pty', command: 'cat' } : undefined;
    const s = await h.session('ask', fixtureCommand({ kind, recipient }));
    const w = await h.wait(s.id, 'permission_requested');
    const [p] = w.pending_permissions;
    assert.equal(p.input.kind, kind);
    assert.deepEqual(p.decisions, ['allow', 'deny']);
    await h.decide(p, 'allow');
    await h.wait(s.id, 'turn_completed', w.next_after);
  }
  assert.deepEqual(decisions(h.trace()).slice(1), [{ decision: 'accept' }, { decision: 'accept' }]);
});

test('Codex public mode and decision descriptions reach the host guide, OpenAPI and MCP', async (t) => {
  const h = await setup(t);
  const spec = await h.call('GET', '/openapi.json');
  const guide = await (await fetch(h.base + '/llms.txt')).text();
  const mcp = spawnSync(process.execPath, [cli, 'mcp'], {
    input: JSON.stringify({ id: 1, method: 'tools/list' }) + '\n', encoding: 'utf8',
  });
  assert.equal(mcp.status, 0, mcp.stderr);
  const tools = JSON.parse(mcp.stdout).result.tools;
  const mode = spec.paths['/v1/sessions'].post.requestBody.content['application/json'].schema.properties.mode.description;
  assert.match(mode, /Codex.*exec JSON/);
  assert.match(mode, /offers one-time approval for supported Codex patch requests with a complete preview and verified in-folder targets/);
  assert.match(mode, /Existing targets must be regular files without links/);
  assert.match(mode, /Cortex refuses other patch requests in ask/);
  assert.match(mode, /Cortex rechecks the paths when you allow/);
  assert.match(mode, /A process that can already write there could still change the paths after that check/);
  assert.match(mode, /Local Codex settings and configured arguments can override it/);
  assert.match(mode, /asks Codex to turn web search off and to start no MCP servers/);
  // Site r12 codex F3: the stop after a web search, MCP tool or link item can fail with its cleanup, so the copy no longer promises it.
  assert.doesNotMatch(mode, /stops the turn/);
  assert.doesNotMatch(mode, /sets Codex web search to disabled/);
  assert.doesNotMatch(mode, /MCP servers turned off/);
  assert.match(mode, /no approval for an MCP tool call/);
  assert.match(mode, /Full keeps Codex's web search and MCP server defaults/);
  assert.match(mode, /device and inode saved when the session was created/);
  // Site round 4 grok F1: the recorded-change sentence says what each transport checks.
  assert.match(mode, /the app server records a completed file change only when/);
  assert.match(mode, /a deleted path \(for a move, its old path\) is either gone or still a regular file with one link/);
  assert.match(mode, /The exec JSON fallback records each file change Codex reports after the device and inode check and the link check, without that path check/);
  assert.doesNotMatch(mode, /absent only as the final name/);
  assert.match(mode, /before the Codex transport starts, before each turn, and when recording an edit/);
  assert.match(mode, /does not replace that saved identity/);
  assert.ok(guide.includes(mode));
  assert.equal(tools.find((x) => x.name === 'cortex_sessions_create').inputSchema.properties.mode.description, mode);
  const decision = spec.paths['/v1/permissions/{id}'].post.requestBody.content['application/json'].schema.properties.decision.description;
  assert.match(decision, /pending request’s decisions/);
  assert.ok(guide.includes(decision));
  assert.equal(tools.find((x) => x.name === 'cortex_permissions_decide').inputSchema.properties.decision.description, decision);
  for (const doc of ['README.md', 'docs/CLAIMS.md']) {
    const text = readFileSync(new URL('../../../' + doc, import.meta.url), 'utf8');
    assert.match(text, /Cortex declines the separate request for additional permissions for the turn/);
    assert.match(text, /Approval of an individual command can authorize the additional permissions shown in its request/);
  }
  const web = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(web, /Codex.*app.server.*approval/i);
});

test('Codex ask rechecks every pending patch target including move destinations', async (t) => {
  const h = await setup(t);
  const first = join(h.project, 'first');
  const moved = join(h.project, 'moved');
  mkdirSync(first);
  mkdirSync(moved);
  const s = await h.session('ask', fixturePatch({
    change: { path: 'first/first.txt' },
    extraChanges: [{ path: 'second.txt', kind: { type: 'update', move_path: 'moved/second.txt' }, diff: 'preview' }],
  }));
  const w = await h.wait(s.id, 'permission_requested');
  const [p] = w.pending_permissions;
  assert.equal(p.input.changes.length, 2);
  renameSync(moved, moved + '-old');
  mkdirSync(moved);
  assert.equal((await h.decide(p, 'allow')).decision, 'deny');
  await h.wait(s.id, 'turn_completed', w.next_after);
  assert.deepEqual(decisions(h.trace()), [{ decision: 'decline' }]);
  assert.equal(existsSync(join(first, 'first.txt')), false);
});

test('Codex stale patch never appears allowed in approval API or replay', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', fixturePatch({ stale: true }));
  const w = await h.wait(s.id, 'permission_requested');
  const [p] = w.pending_permissions;
  const answer = await h.decide(p, 'allow');
  await h.wait(s.id, 'turn_completed', w.next_after);
  const { events } = await h.call('GET', '/v1/sessions/' + s.id + '/events');
  assert.deepEqual(decisions(h.trace()), [{ decision: 'decline' }]);
  assert.equal(answer.state, 'denied');
  assert.equal(answer.decision, 'deny');
  assert.equal(answer.requested_decision, 'allow');
  assert.match(answer.note, /proposed patch changed/i);
  const resolution = events.find((e) => e.type === 'permission.resolved' && e.data.id === p.id);
  assert.equal(resolution?.data.note, answer.note);
  assert.ok(!events.some((e) => e.type === 'permission.resolved' && e.data.decision === 'allow'));
  assert.equal(existsSync(h.output), false);

  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const renderer = app.slice(app.indexOf('class Timeline'), app.indexOf('// ---- screens'));
  let text;
  const card = {
    classList: { remove() {} },
    querySelector: () => ({ replaceWith: (node) => { text = node; } }),
  };
  runInNewContext(renderer + '\nTimeline.prototype.apply.call(timeline, resolution)', {
    h: (_tag, _attrs, content) => content,
    resolution,
    timeline: { after: 0, root: { querySelector: (selector) => selector === `[data-perm="${p.id}"]` ? card : null } },
  });
  assert.equal(text, 'Declined by Cortex. ' + answer.note);
});

test('Codex fails a completed tool and turn when an approved patch reports an extra path', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', fixturePatch({
    extraReportedChange: { path: '../outside.txt', kind: { type: 'add' }, diff: 'unexpected' },
  }));
  const w = await h.wait(s.id, 'permission_requested');
  assert.equal((await h.decide(w.pending_permissions[0], 'allow')).decision, 'allow');
  const end = await h.wait(s.id, 'turn_failed', w.next_after);
  assert.equal(end.session.last_error.code, 'agent_error');
  assert.match(end.session.last_error.message, /without a matching approval or workspace change/i);
  assert.equal(end.events.find((e) => e.type === 'tool.completed' && e.data.id === 'patch')?.data.output,
    end.session.last_error.message);
  assert.equal(end.events.find((e) => e.type === 'tool.completed' && e.data.id === 'patch')?.data.status, 'failed');
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }]);
});

test('Codex fails a turn and its tool on an unexpected write during interrupt', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'write on interrupt');
  const w = await h.wait(s.id, 'permission_requested');
  await h.call('POST', '/v1/sessions/' + s.id + '/interrupt');
  const end = await h.wait(s.id, 'turn_failed', w.next_after);
  assert.match(end.session.last_error.message, /without a matching approval or workspace change/i);
  const tool = end.events.find((e) => e.type === 'tool.completed' && e.data.id === 'unexpected')?.data;
  assert.equal(tool?.status, 'failed');
  assert.equal(tool?.output, end.session.last_error.message);
  assert.equal(readFileSync(join(h.project, 'unexpected.txt'), 'utf8'), 'fixture edit\n');
});

test('Codex replay cancels a request left waiting when the host exited', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'command');
  const w = await h.wait(s.id, 'permission_requested');
  const [approval] = w.pending_permissions;
  const sessionDir = join(h.home, 'sessions', s.id);
  const saved = readFileSync(join(sessionDir, 'session.json'));
  const log = readFileSync(join(sessionDir, 'events.jsonl'));
  await h.stop();
  // Restore the files as they were when the host was still waiting, before orderly shutdown.
  writeFileSync(join(sessionDir, 'session.json'), saved);
  writeFileSync(join(sessionDir, 'events.jsonl'), log);
  await h.start();
  const replay = await h.wait(s.id, 'turn_failed');
  assert.deepEqual(replay.pending_permissions, []);
  const resolution = replay.events.find((e) => e.type === 'permission.resolved');
  assert.equal(resolution?.data.id, approval.id);
  assert.equal(resolution?.data.decision, 'cancelled');
  assert.ok(resolution.seq < replay.events.find((e) => e.type === 'turn.failed').seq);
});

test('Codex refuses a positive-only offer without trapping a paired approver', async (t) => {
  const h = await setup(t);
  const { code } = await h.call('POST', '/v1/devices/pairings', { scopes: ['read', 'approve'] });
  const { token } = await h.call('POST', '/v1/pair', { code }, 200, null);
  const s = await h.session('ask', fixtureCommand({ availableDecisions: ['accept'] }));
  const first = await h.call('GET', '/v1/sessions/' + s.id + '/wait?timeout_s=3');
  const pending = await h.call('GET', '/v1/permissions', undefined, 200, token);
  assert.deepEqual(pending.permissions.map(({ decisions }) => decisions), []);
  assert.equal(first.reason, 'turn_completed');
  assert.equal(h.trace().find((m) => m.id === 'approval-1')?.error?.code, -32602);
});

test('Codex discovery reports a help-advertising binary with an incompatible schema', async (t) => {
  const h = await setup(t, { incompatibleSchema: true });
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  const agent = agents.find((a) => a.id === 'codex');
  assert.equal(agent.available, false);
  assert.match(agent.diagnostic, /app-server.*protocol/i);
  const s = await h.session('ask', 'just reply');
  const end = await h.wait(s.id, 'turn_failed');
  assert.match(end.session.last_error.message, /app-server.*protocol/i);
  assert.ok(!h.trace().some((m) => m.exec || m.method === 'turn/start'));
});

test('Codex exec passes initial and resumed option-looking prompts through stdin', async (t) => {
  const h = await setup(t, { legacy: true });
  const prompt = '--dangerously-bypass-approvals-and-sandbox';
  const s = await h.session('ask', prompt);
  await h.wait(s.id, 'turn_completed');
  const next = await nextTurn(h, s, prompt);
  await h.wait(s.id, 'turn_completed', next.after);
  const runs = h.trace().filter((m) => m.exec);
  assert.deepEqual(runs.map((m) => m.exec.slice(-2)), [['--', '-'], ['--', '-']]);
  for (const { exec, stdin } of runs) {
    assert.ok(!exec.includes(prompt));
    assert.equal(stdin, prompt);
  }
});

test('Codex historical patch cards show the full base in the inbox and timeline', () => {
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const renderer = app.slice(app.indexOf('function permBody('), app.indexOf('// ---- the session timeline'));
  const cwd = '/work/one/project';
  const cards = runInNewContext(renderer + '\n[permCard(p, true), permCard(p, false)]', {
    h: (tag, attrs, ...children) => [tag, children], folder: (path) => path.split('/').at(-1),
    p: { agent: 'codex', kind: 'edit', tool: 'apply_patch', title: 'edit: src/index.js', cwd,
      input: { changes: [{ path: 'src/index.js', kind: { type: 'update' }, diff: '+fixture' }] } },
  });
  assert.equal(cards.length, 2);
  for (const card of cards) assert.ok(card.flat(Infinity).some((value) => String(value).includes(cwd)));
});

test('Codex CLI TTY follow shows the full input and only offers listed choices', async (t) => {
  const h = await setup(t);
  const input = fixtureCommand({ command: 'printf full-review-data', cwd: h.root, availableDecisions: ['decline'] });
  const tty = 'data:text/javascript,Object.defineProperty(process.stdout,"isTTY",%7Bvalue:true%7D)';
  const child = spawn(process.execPath, ['--import', tty, cli, 'run', 'codex', input, '--cwd', h.project], {
    env: { ...process.env, CORTEX_HOST_URL: h.base }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let text = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
  const exit = once(child, 'close');
  t.after(() => child.kill('SIGKILL'));
  for (let i = 0; i < 100 && !text.includes('cortex-host deny'); i++) await delay(20);
  const [pending] = (await h.call('GET', '/v1/permissions')).permissions;
  await h.decide(pending, 'deny');
  assert.deepEqual(await exit, [0, null], text);
  assert.match(text, /"command": "printf full-review-data"/);
  assert.ok(text.includes(JSON.stringify(h.root)));
  assert.ok(text.includes('cortex-host deny ' + pending.id));
  assert.ok(!text.includes('cortex-host approve'));
});

test('Codex requests and relays a reason-only human checkpoint', async (t) => {
  const h = await setup(t);
  for (const decision of ['allow', 'deny']) {
    const s = await h.session('ask', 'human checkpoint');
    const w = await h.wait(s.id, 'permission_requested');
    const [approval] = w.pending_permissions;
    assert.equal(approval.input.kind, 'humanCommand');
    assert.equal(approval.input.description, 'Checkpoint before deploy');
    assert.deepEqual(approval.decisions, ['allow', 'deny']);
    await h.decide(approval, decision);
    await h.wait(s.id, 'turn_completed', w.next_after);
  }
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }, { decision: 'decline' }]);
});

test('Codex stdin preview identifies its recipient and refuses unbound input', async (t) => {
  const h = await setup(t);
  const recipient = { command: 'cat > received.txt', processId: 'fixture-pty-1' };
  const s = await h.session('ask', fixtureCommand({ kind: 'writeStdin', command: 'literal stdin', recipient }));
  const w = await h.wait(s.id, 'permission_requested');
  const [p] = w.pending_permissions;
  assert.equal(p.input.command, 'literal stdin');
  assert.deepEqual(p.input.recipient, { ...recipient, cwd: h.project });
  assert.deepEqual(p.decisions, ['allow', 'deny']);
  await h.decide(p, 'allow');
  await h.wait(s.id, 'turn_completed', w.next_after);
  const next = await nextTurn(h, s, fixtureCommand({ kind: 'writeStdin', command: 'literal stdin' }));
  const end = await h.wait(s.id, 'turn_completed', next.after);
  assert.equal(end.last_message, 'Command declined');
  assert.deepEqual(end.pending_permissions, []);
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }, { decision: 'decline' }]);
});

test('Codex records a requested allow separately when the terminal has exited', async (t) => {
  const h = await setup(t);
  const marker = join(h.root, 'retire-terminal');
  const s = await h.session('ask', fixtureCommand({
    kind: 'writeStdin', command: 'literal stdin', recipient: { processId: 'fixture-pty', command: 'cat' }, retireRecipient: marker,
  }));
  const w = await h.wait(s.id, 'permission_requested');
  const [p] = w.pending_permissions;
  const eventsPath = '/v1/sessions/' + s.id + '/events';
  writeFileSync(marker, '');
  let retired = false;
  for (let i = 0; i < 100 && !retired; i++) {
    retired = (await h.call('GET', eventsPath)).events.some((e) => e.type === 'tool.completed' && e.data.id === 'command');
    if (!retired) await delay(10);
  }
  assert.ok(retired);
  const answer = await h.decide(p, 'allow');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(answer.state, 'denied');
  assert.equal(answer.requested_decision, 'allow');
  assert.equal(answer.decision, 'deny');
  const resolution = end.events.find((e) => e.type === 'permission.resolved')?.data;
  assert.equal(resolution.id, p.id);
  assert.equal(resolution.requested_decision, 'allow');
  assert.equal(resolution.decision, 'deny');
  assert.equal(resolution.note, answer.note);
  assert.match(resolution.note, /terminal.*changed/);
  assert.deepEqual(decisions(h.trace()), [{ decision: 'decline' }]);
});

test('the iPhone mode help says what the browser says about each mode', () => {
  const swift = readFileSync(new URL('../../../apps/ios/Cortex/Views/Screens.swift', import.meta.url), 'utf8');
  const web = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const replay = readFileSync(new URL('../../../site/demo/app.js', import.meta.url), 'utf8');
  for (const mode of ['ask', 'edits', 'full']) {
    const phone = new RegExp(`\\("${mode}", "[^"]+", "([^"]*)"\\)`).exec(swift)?.[1];
    const browser = new RegExp(`\\['${mode}', '[^']+', '([^']*)'\\]`).exec(web)?.[1];
    assert.ok(phone && browser, `${mode} help is present on both clients`);
    assert.equal(phone, browser, `${mode} help`);
    assert.ok(replay.includes(browser), `${mode} help in the replay`);
  }
  const ask = new RegExp('\\("ask", "[^"]+", "([^"]*)"\\)').exec(swift)[1];
  assert.ok(ask.startsWith('The local tool loop asks about edits and commands unless you allowed that tool for this session.'));
  assert.match(ask, /one-time approval for supported patches with a complete preview and verified in-folder targets, and rechecks the paths on Allow/);
  assert.match(ask, /ask Codex to turn web search off and to start no MCP servers/);
  assert.match(ask, /tries to stop the turn when it sees a web search or MCP tool item/);
  assert.doesNotMatch(ask, /stops the turn/);
  assert.match(ask, /file change reported by Codex in either transport/);
  assert.match(ask, /any path component inside the session folder/);
  const edits = new RegExp('\\("edits", "[^"]+", "([^"]*)"\\)').exec(swift)[1];
  assert.match(edits, /device and inode saved when the session was created/);
  assert.match(edits, /a deleted path \(for a move, its old path\) is gone or still a regular file with one link/);
  assert.match(edits, /The exec JSON fallback records reported edits after the folder and link checks/);
  assert.doesNotMatch(edits, /deleted name is missing only/);
  assert.doesNotMatch(edits, /from thread start/);
  assert.doesNotMatch(edits, /captured at thread start/);
});

test('every public copy of the Codex link sentence is scoped to ask and edits, where the link check stops the turn', () => {
  // Full mode returns before the link stop in both transports, so the sentence must not read as unconditional.
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const files = ['README.md', 'docs/CLAIMS.md', 'docs/SUPERIORITY.md', 'site/index.md', 'site/index.html', 'site/llms.txt',
    'docs/generated/cortex-host.llms.txt', 'docs/generated/openapi.json', 'packages/host/src/agents/codex.js', 'packages/host/src/docs.js', 'packages/host/src/ops.js'];
  let seen = 0;
  for (const file of files) {
    const text = readFileSync(join(repo, file), 'utf8').replace(/<\/?code>/g, '');
    for (const match of text.matchAll(/(.{0,40})[Ii]f a file change reported by Codex in either transport names a hard link/g)) {
      seen += 1;
      assert.match(match[1], /In ask and edits, $/, `${file}: ${match[0]}`);
    }
  }
  // Site r12 cut round: the published copies dropped the sentence; the agent list's approvals text keeps it.
  assert.ok(seen >= 1, `found ${seen} copies`);
});
