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

const command = fileURLToPath(new URL('./fixtures/codex-app-server.js', import.meta.url));

async function setup(t, { legacy = false, policy = {}, probeFailure = false, replaceable = false, resistTerm = false, discoverySentinel = false } = {}) {
  process.env.CORTEX_HOST_MOCK = '1';
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-codex-test-')));
  const home = join(root, 'home');
  const previousHome = process.env.CORTEX_HOST_HOME;
  process.env.CORTEX_HOST_HOME = home;
  const previousPath = process.env.PATH;
  if (discoverySentinel) {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const sentinel = join(bin, 'grok');
    writeFileSync(sentinel, '#!/bin/sh\necho "fixture discovery sentinel"\n');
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
        CORTEX_CODEX_FIXTURE_POLICY: JSON.stringify(policy),
        CORTEX_CODEX_FIXTURE_RESIST_TERM: resistTerm ? '1' : '0',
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
    rmSync(root, { recursive: true, force: true });
    process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.CORTEX_HOST_HOME;
    else process.env.CORTEX_HOST_HOME = previousHome;
  });
  await start();

  const call = async (method, path, body, status = 200) => {
    const response = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${host.token}`, 'content-type': 'application/json' },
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
  return { call, session, wait, decide, trace, home, project, root, output, start, stop, probeMarker, install, base };
}

const decisions = (trace) => trace.filter((m) => typeof m.id === 'string' && m.id.startsWith('approval-')).map((m) => m.result);

test('Codex ask waits for file approval with a diff and applies the approved edit', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'patch updated');
  const w = await h.wait(s.id, 'permission_requested');
  const [p] = w.pending_permissions;
  assert.equal(w.session.state, 'waiting');
  assert.equal(p.tool, 'apply_patch');
  assert.equal(p.kind, 'edit');
  assert.deepEqual(p.input.changes, [{ path: 'edited.txt', kind: { type: 'add' }, diff: 'fixture edit\n' }]);
  assert.ok(!w.events.some((e) => e.type === 'turn.completed'));
  assert.equal(existsSync(h.output), false);
  assert.deepEqual(decisions(h.trace()), []);
  await h.decide(p, 'allow');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.last_message, 'Patch accepted');
  assert.equal(readFileSync(h.output, 'utf8'), 'fixture edit\n');
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }]);
  assert.deepEqual(end.session.usage, { input_tokens: 9, output_tokens: 4, cost_usd: 0 });
  const { events } = await h.call('GET', `/v1/sessions/${s.id}/events`);
  assert.deepEqual(events.find((e) => e.type === 'agent.ready').data, { model: 'fixture-model' });
  assert.deepEqual(events.find((e) => e.type === 'tool.completed').data, { id: 'patch', status: 'completed', output: '' });
  const beforeRefresh = h.trace().filter((m) => m.probe === 'app-server').length;
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  const codex = agents.find((a) => a.id === 'codex');
  assert.equal(codex.transport, 'codex app-server (stdio)');
  assert.match(codex.approvals, /relays Codex approval requests/);
  assert.equal(h.trace().filter((m) => m.probe === 'app-server').length, beforeRefresh + 1);
});

test('Codex receives a decline and finishes the turn normally', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'edit');
  const w = await h.wait(s.id, 'permission_requested');
  await h.decide(w.pending_permissions[0], 'deny', 'Keep the file untouched.');
  const end = await h.wait(s.id, 'turn_completed', w.next_after);
  assert.equal(end.last_message, 'Patch declined');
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
  const unsafePatches = ['outside', 'symlink', 'missing', 'grant', 'metadata', 'move', 'escalated'];
  for (const unsafe of unsafePatches) {
    const next = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: `unsafe ${unsafe}` });
    const end = await h.wait(s.id, 'turn_completed', next.after);
    assert.equal(end.last_message, 'Patch declined');
    assert.ok(!end.events.some((e) => e.type === 'permission.auto'));
  }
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
  const s = await h.session('ask', 'edit');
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
  const last = await h.call('POST', `/v1/sessions/${s.id}/turns`, { text: 'edit' });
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
  assert.deepEqual(resume.slice(0, 3), ['exec', 'resume', 'legacy-thread']);
  assert.ok(resume.includes('sandbox_mode="read-only"'));
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  assert.equal(agents.find((a) => a.id === 'codex').transport, 'codex exec --json');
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

test('Codex declines an approval if its complete diff or command will not fit', async (t) => {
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
  const status = await trySessionApproval(h, p);
  await h.wait(s.id, 'turn_completed', w.next_after);
  assert.deepEqual(decisions(h.trace()), [{ decision: 'decline' }]);
  assert.equal(existsSync(h.output), false);
  const saved = JSON.parse(readFileSync(join(h.home, 'sessions', s.id, 'session.json'), 'utf8'));
  assert.deepEqual(saved.allow_tools, []);
  assert.equal(status, 400);
  const next = await nextTurn(h, s, 'edit');
  await h.wait(s.id, 'permission_requested', next.after);
});

test('Codex file consent cannot authorize a later outside path or root grant', async (t) => {
  const h = await setup(t);
  const s = await h.session('ask', 'edit');
  const w = await h.wait(s.id, 'permission_requested');
  const status = await trySessionApproval(h, w.pending_permissions[0]);
  await h.wait(s.id, 'turn_completed', w.next_after);
  const followUps = [];
  for (const text of ['unsafe outside', 'unsafe grant']) {
    const next = await nextTurn(h, s, text);
    followUps.push(await h.wait(s.id, 'turn_completed', next.after));
  }
  assert.equal(existsSync(join(h.root, 'outside.txt')), false);
  assert.equal(status, 400);
  assert.deepEqual(decisions(h.trace()), [{ decision: 'accept' }, { decision: 'decline' }, { decision: 'decline' }]);
  for (const end of followUps) {
    assert.equal(end.last_message, 'Patch declined');
    assert.ok(!end.events.some((e) => e.type === 'permission.auto'));
  }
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
  assert.equal(w.pending_permissions[0].tool, 'apply_patch');
  await h.decide(w.pending_permissions[0], 'deny');
  await h.wait(s.id, 'turn_completed', w.next_after);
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
  const s = await h.session('ask', 'edit');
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

test('Codex stand-in tests disable unrelated vendor discovery', async (t) => {
  const h = await setup(t, { discoverySentinel: true });
  const { agents } = await h.call('GET', '/v1/agents?fresh=true');
  assert.equal(agents.find((a) => a.id === 'grok').available, false);
});

test('Codex vendor resolution cancels only the corresponding pending request', async (t) => {
  const h = await setup(t);
  const other = await h.session('ask', 'edit');
  const otherWait = await h.wait(other.id, 'permission_requested');
  const marker = join(h.root, 'withdraw');
  const s = await h.session('ask', fixturePatch({ resolved: marker }));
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
  const s = await h.session('edits', fixturePatch({ change: { path: 'sub/fixture.txt' }, swapAfterReply: true }));
  const end = await h.wait(s.id, 'turn_completed');
  assert.equal(end.last_message, 'Patch declined');
  assert.equal(existsSync(join(h.root, 'fixture.txt')), false);
  assert.ok(!end.events.some((e) => e.type === 'permission.auto'));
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
  for (const mode of ['edits', 'ask']) {
    const s = await h.session(mode, fixturePatch({ change: { path: 'linked.txt' } }));
    const end = await h.wait(s.id, 'turn_completed');
    assert.equal(readFileSync(outside, 'utf8'), 'keep\n');
    assert.equal(end.last_message, 'Patch declined');
    assert.ok(!end.events.some((e) => e.type === 'permission.auto'));
  }
});

test('Codex ask rejects an approved path whose parent was replaced while waiting', async (t) => {
  const h = await setup(t);
  const sub = join(h.project, 'sub');
  for (const substitute of [() => symlinkSync(h.root, sub, 'dir'), () => mkdirSync(sub)]) {
    mkdirSync(sub);
    const s = await h.session('ask', fixturePatch({ change: { path: 'sub/fixture.txt' } }));
    const w = await h.wait(s.id, 'permission_requested');
    renameSync(sub, sub + '-old');
    substitute();
    await h.decide(w.pending_permissions[0], 'allow');
    const end = await h.wait(s.id, 'turn_completed', w.next_after);
    assert.equal(end.last_message, 'Patch declined');
    assert.equal(existsSync(join(h.root, 'fixture.txt')), false);
    assert.equal(existsSync(join(sub, 'fixture.txt')), false);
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
    const s = await h.session('ask', fixtureCommand({ kind }));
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
  assert.ok(guide.includes(mode));
  assert.equal(tools.find((x) => x.name === 'cortex_sessions_create').inputSchema.properties.mode.description, mode);
  const decision = spec.paths['/v1/permissions/{id}'].post.requestBody.content['application/json'].schema.properties.decision.description;
  assert.match(decision, /pending request’s decisions/);
  assert.ok(guide.includes(decision));
  assert.equal(tools.find((x) => x.name === 'cortex_permissions_decide').inputSchema.properties.decision.description, decision);
  const web = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(web, /Codex.*app.server.*approval/i);
});
