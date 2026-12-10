import assert from 'node:assert/strict';
import childProcess, { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { createHost } from '../src/server.js';
import { darwinShellAlive, shellAlive } from '../src/terminal-processes.js';
import { removeOnExit } from './temp-cleanup.js';

const homes = new Set();
removeOnExit(homes);

function deadline(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function childExit(child, ms) {
  const budget = deadline(ms);
  return once(child, 'exit', { signal: budget.signal }).finally(() => budget.clear());
}

async function onceEvent(emitter, event, ms) {
  const budget = deadline(ms);
  try { return await once(emitter, event, { signal: budget.signal }); }
  finally { budget.clear(); }
}

async function withDeadline(promise, ms) {
  const budget = deadline(ms);
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        budget.signal.addEventListener('abort', () => reject(Object.assign(new Error('timed out'), { name: 'AbortError' })), { once: true });
      }),
    ]);
  } finally { budget.clear(); }
}

function exitedState(pid) {
  if (process.platform === 'linux') {
    try {
      const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = text.slice(text.lastIndexOf(')') + 2).trim()[0];
      return state === 'Z' || state === 'X';
    } catch { return true; }
  }
  if (process.platform === 'darwin') {
    try {
      const stdout = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], {
        encoding: 'utf8', timeout: 1000, env: { LC_ALL: 'C' },
      });
      const state = stdout.trim();
      return !state || /^[ZX]/.test(state);
    } catch { return true; }
  }
  return false;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'EPERM' && !exitedState(pid); }
  return !exitedState(pid);
}

function processRows() {
  if (process.platform === 'linux') {
    const rows = [];
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      let text;
      try { text = fs.readFileSync(`/proc/${entry}/stat`, 'utf8'); }
      catch { continue; }
      const mark = text.lastIndexOf(')');
      if (mark < 0) continue;
      const ppid = Number(text.slice(mark + 2).trim().split(/\s+/)[1]);
      if (Number.isInteger(ppid)) rows.push({ pid: Number(entry), ppid });
    }
    return rows;
  }
  const stdout = execFileSync('/bin/ps', ['-ax', '-o', 'pid=', '-o', 'ppid='], {
    encoding: 'utf8', timeout: 3000, env: { LC_ALL: 'C' }, maxBuffer: 4 * 1024 * 1024,
  });
  const rows = [];
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]) });
  }
  return rows;
}

function descendantPids(root, rows) {
  const children = new Map();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list) list.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  const pids = [];
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (!Number.isInteger(pid) || pid <= 1 || seen.has(pid)) continue;
    seen.add(pid);
    pids.push(pid);
    for (const child of children.get(pid) ?? []) stack.push(child);
  }
  return pids;
}

function killRecordedTree(root) {
  let rows = [];
  try { rows = processRows(); } catch { rows = []; }
  const pids = rows.length ? descendantPids(root, rows) : [root];
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL'); }
    catch (error) {
      if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
    }
  }
}

async function waitGone(pids, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    if (pids.every((pid) => !pidAlive(pid))) return;
    if (Date.now() >= end) return;
    await delay(50);
  }
}

async function within(promise, ms) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  try { await Promise.race([promise, limit]); }
  finally { clearTimeout(timer); }
}

async function stopManager(manager) {
  const roots = manager.supervisorPids();
  await within(Promise.resolve(manager.shutdown()), 5000);
  for (const pid of roots) if (pidAlive(pid)) killRecordedTree(pid);
  await waitGone(roots);
}

const root = '/v1/terminals';
const routes = [
  ['open', 'POST', root], ['list', 'GET', root], ['write', 'POST', root + '/{id}/input'],
  ['output', 'GET', root + '/{id}/output'], ['resize', 'POST', root + '/{id}/size'], ['close', 'DELETE', root + '/{id}'],
];

async function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'cortex-terminal-'));
  homes.add(home);
  const cwd = realpathSync(join(home, '..'));
  const project = join(realpathSync(home), 'project');
  mkdirSync(project);
  const agents = Object.fromEntries(['claude', 'codex', 'codex-local', ...ACP_AGENTS.map((a) => a.id), ...ACP_REGISTRY_AGENTS.map((a) => a.id)]
    .map((id) => [id, { command: join(home, 'absent-agent') }]));
  const providers = ['ollama', 'lmstudio'].map((id) => ({ id, base_url: 'invalid-for-test' }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, providers }));
  const env = { HOME: home, SHELL: '/bin/sh', ENV: '', BASH_ENV: '', PS1: '$ ', CORTEX_HOST_HOME: home, CORTEX_HOST_MOCK: '1' };
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const host = createHost({ home });
  host.server.listen(0, '127.0.0.1');
  const tracked = new Set();
  let released = false;
  async function release() {
    if (released) return;
    released = true;
    const roots = [...host.terminals.supervisorPids(), ...tracked];
    await within(host.terminals.shutdown(), 5000);
    if (host.server.listening) {
      host.server.closeAllConnections();
      await within(new Promise((resolve) => host.server.close(() => resolve())), 5000);
    }
    for (const pid of roots) if (pidAlive(pid)) killRecordedTree(pid);
    await waitGone(roots);
  }
  const stop = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('host close timed out')), 15000);
    host.server.close((error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
  const track = (child) => {
    if (child?.pid) tracked.add(child.pid);
    child?.once?.('exit', () => tracked.delete(child.pid));
    return child;
  };
  t.after(async () => {
    try { await release(); }
    finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(home, { recursive: true, force: true });
      homes.delete(home);
    }
  });
  await onceEvent(host.server, 'listening', 5000);
  const port = host.server.address().port;
  assert.ok(port > 7700);
  const base = `http://127.0.0.1:${port}`;
  const request = (method, path, body, token = host.token) => fetch(base + path, {
    method, signal: AbortSignal.timeout(12000),
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  async function ok(...args) {
    const res = await request(...args);
    assert.equal(res.status, 200, res.ok ? undefined : await res.text());
    return res.headers.get('content-type')?.includes('application/json') ? res.json() : res.text();
  }
  async function refuse(status, code, method, path, body, token) {
    const res = await request(method, path, body, token);
    const { error } = await res.json();
    assert.equal(res.status, status, `${method} ${path} - ${JSON.stringify(error)}`);
    assert.equal(error.code, code);
    assert.ok(error.fix);
    return error;
  }
  async function stream(id, token = host.token) {
    const res = await request('GET', `${root}/${id}/output`, undefined, token);
    assert.equal(res.status, 200, res.ok ? undefined : await res.text());
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    assert.match(res.headers.get('cache-control'), /no-store/);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '', output = '', replay, raw = Buffer.alloc(0), replayBytes, replayState;
    const decoder = new TextDecoder();
    async function readChunk() {
      const budget = deadline(20000);
      const pending = reader.read();
      let settled = false;
      try {
        return await new Promise((resolve, reject) => {
          const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            budget.clear();
            fn(value);
          };
          budget.signal.addEventListener('abort', () => {
            finish(reject, Object.assign(new Error('terminal stream read timed out'), { name: 'AbortError' }));
          }, { once: true });
          pending.then((value) => finish(resolve, value), (error) => finish(reject, error));
        });
      } catch (error) {
        if (error?.name === 'AbortError') await reader.cancel().catch(() => {});
        throw error;
      }
    }
    async function pump() {
      const { value, done } = await readChunk();
      if (done) return false;
      buffer += value;
      for (let end; (end = buffer.indexOf('\n\n')) >= 0;) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (frame === ': ready') { replay = output; replayBytes = raw; }
        else if (frame.startsWith('event: output\ndata: ')) {
          const item = JSON.parse(frame.slice('event: output\ndata: '.length));
          assert.equal(item.encoding, 'base64');
          const chunk = Buffer.from(item.data, 'base64');
          raw = Buffer.concat([raw, chunk]);
          output += decoder.decode(chunk, { stream: true });
          if (item.state) replayState = item.state;
        }
      }
      return true;
    }
    while (replay === undefined) assert.ok(await pump(), 'stream closed before replay finished');
    return {
      replay,
      replayBytes,
      replayState,
      currentBytes: () => raw,
      async until(pattern) {
        const end = Date.now() + 20000;
        while (!pattern.test(output)) {
          if (Date.now() >= end) assert.fail(`timed out waiting for ${pattern}`);
          assert.ok(await pump(), `stream closed waiting for ${pattern}`);
        }
        return output;
      },
      async ended() {
        const end = Date.now() + 20000;
        while (await pump()) {
          if (Date.now() >= end) throw new Error('terminal stream did not end');
        }
      },
      stop: () => reader.cancel(),
    };
  }
  const open = (body = { cwd: project }, token) => ok('POST', root, body, token);
  const write = (id, data) => ok('POST', `${root}/${id}/input`, { data });
  const pair = (scopes) => ok('POST', '/v1/devices/pairings', scopes ? { scopes } : {});
  const claim = (code) => ok('POST', '/v1/pair', { code }, null);
  return { home, cwd, project, base, manager: host.terminals, token: host.token, request, ok, refuse, stream, stop, open, write, pair, claim, release, track };
}

test('a terminal runs in its folder with a real TTY and streams live output', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const term = await h.open();
  assert.equal(term.cwd, h.project);
  assert.equal(term.shell, '/bin/sh');
  assert.ok(term.pid > 0);
  const out = await h.stream(term.id);
  await h.write(term.id, 'echo cortex-$((40+2))\npwd\ntest -t 0 && test -t 1 && echo tty-$((20+22))\n');
  const text = await out.until(/tty-42/);
  assert.match(text, /cortex-42/);
  assert.ok(text.split(/\r?\n/).some((line) => line.endsWith(h.project)));
  await out.stop();
});

test('terminal shells do not inherit host-only environment variables', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  process.env.CORTEX_HOST_TOKEN = 'host-secret-marker';
  process.env.CORTEX_PRIVATE_MARKER = 'private-environment-marker';
  t.after(() => {
    delete process.env.CORTEX_HOST_TOKEN;
    delete process.env.CORTEX_PRIVATE_MARKER;
  });
  const { id } = await h.open();
  const out = await h.stream(id);
  await h.write(id, 'printf "token:%s marker:%s\\n" "${CORTEX_HOST_TOKEN-unset}" "${CORTEX_PRIVATE_MARKER-unset}"\n');
  assert.match(await out.until(/token:unset marker:unset/), /token:unset marker:unset/);
});

test('the default device lacks terminal scope on every terminal operation', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const device = await h.claim((await h.pair()).code);
  assert.deepEqual(device.scopes, ['read', 'approve']);
  for (const [, method, path] of routes) {
    const error = await h.refuse(403, 'scope_missing', method, path.replace('{id}', 'term-test'), undefined, device.token);
    assert.match(error.message, /terminal/);
  }
  const admin = await h.claim((await h.pair(['admin'])).code);
  await h.refuse(403, 'scope_missing', 'POST', '/v1/devices/pairings', { scopes: ['terminal'] }, admin.token);
  const delegated = await h.claim((await h.pair(['admin', 'terminal'])).code);
  const invite = await h.ok('POST', '/v1/devices/pairings', { scopes: ['terminal'] }, delegated.token);
  const terminal = await h.claim(invite.code);
  assert.deepEqual(terminal.scopes, ['terminal']);
  assert.deepEqual(await h.ok('GET', root, undefined, terminal.token), { terminals: [] });
});

async function gone(pid) {
  for (const end = Date.now() + 5000; Date.now() < end;) {
    try { process.kill(pid, 0); }
    catch (err) { if (err.code === 'ESRCH') return; throw err; }
    await delay(20);
  }
  assert.fail(`process ${pid} still exists after terminal teardown`);
}

test('closing a terminal ends its shell, foreground job and background job', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id, pid } = await h.open();
  const out = await h.stream(id);
  await h.write(id, `sleep 1000 & printf 'back:%s\\n' $!\nsh -c 'trap "" TERM; printf "fore:%s\\n" "$$"; exec sleep 1000'\n`);
  const text = await out.until(/fore:[0-9]+/);
  const children = [/back:(\d+)/, /fore:(\d+)/].map((pattern) => Number(pattern.exec(text)?.[1]));
  for (const child of children) assert.equal(process.kill(child, 0), true);
  assert.deepEqual(await h.ok('DELETE', `${root}/${id}`), { closed: true });
  await Promise.all([out.ended(), gone(pid), ...children.map(gone)]);
  assert.deepEqual(await h.ok('GET', root), { terminals: [] });
});

test('a terminal whose shell exits on its own closes and leaves no process behind', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id, pid } = await h.open();
  const out = await h.stream(id);
  // On macOS the host relays input through cat into script; the relay must not outlive the shell.
  await h.write(id, 'exit\n');
  await Promise.all([out.ended(), gone(pid)]);
  for (const end = Date.now() + 15000; Date.now() < end && (await h.ok('GET', root)).terminals.length;) await delay(20);
  assert.deepEqual(await h.ok('GET', root), { terminals: [] });
  await h.refuse(404, 'unknown_terminal', 'POST', `${root}/${id}/input`, { data: 'echo late\n' });
});

test('terminal requests refuse bad folders and oversized or invalid input', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const cwd = await h.refuse(422, 'terminal_bad_cwd', 'POST', root, { cwd: join(h.project, 'missing') });
  assert.equal(cwd.field, 'cwd');
  const { id } = await h.open();
  const path = `${root}/${id}/input`;
  assert.equal((await h.refuse(413, 'terminal_input_too_large', 'POST', path, { data: 'é'.repeat(32769) })).field, 'data');
  assert.equal((await h.refuse(400, 'bad_field', 'POST', path, { data: [] })).field, 'data');
  assert.equal((await h.refuse(400, 'missing_field', 'POST', path + '?data=hi')).field, 'data');
  assert.deepEqual(await h.write(id, ''), { written: 0 });
  assert.equal((await h.refuse(400, 'bad_field', 'POST', `${root}/${id}/size`, { cols: 2.5, rows: 24 })).field, 'cols');
});

test('the VT100 parser handles controls, colors, cursor moves, erases and alternate screen', async () => {
  const { parseTerminal, terminalGrid } = await import('../web/terminal-grid.js');
  const blank = terminalGrid(12, 4);
  const chunks = [
    'discarded\x1b[2J\x1b[H\x1b[31;48;5;', '220mA\x1b[0mBC\bX\r',
    '\n\tT\x1b[1A\x1b[2D\x1b[2CZ\x1b[1B\x1b[2K',
    '\x1b[3;2f\x1b[94mQ\x1b[39m\x1b[3;4H\x1b[?1049h',
  ];
  const alt = chunks.reduce(parseTerminal, blank);
  assert.equal(alt.cells.flat().every((cell) => cell === null), true);
  const grid = parseTerminal(parseTerminal(alt, 'alternate\x1b[?1049l\x1b]8;;https://example.invalid'), '\x1b\\S\x1b(0\x1b[5z');
  const lines = grid.cells.map((row) => row.map((cell) => cell?.text ?? ' ').join('').trimEnd());
  assert.deepEqual(lines, ['ABX      Z', '', ' Q S', '']);
  assert.deepEqual(grid.cells[0][0], { text: 'A', fg: 1, bg: 220 });
  assert.deepEqual(grid.cells[2][1], { text: 'Q', fg: 12, bg: null });
  assert.equal(blank.cells.flat().every((cell) => cell === null), true, 'parsing leaves its input unchanged');
});

test('the VT100 parser counts combining and wide glyphs as terminal columns', async () => {
  const { parseTerminal, terminalGrid } = await import('../web/terminal-grid.js');
  const grid = parseTerminal(terminalGrid(40, 2), 'e\u0301\bX界A\x1b[1;4HX');
  assert.equal(grid.cells[0].map((cell) => cell?.text ?? '').join(''), 'X界X');
});

test('the VT100 parser cancels escape strings and tracks application cursor mode', async () => {
  const { parseTerminal, terminalGrid, terminalReplayState } = await import('../web/terminal-grid.js');
  let grid = parseTerminal(terminalGrid(40, 2), '\x1b]title\x18visible\x1bPignored\x1avisible\x1b[?1h');
  assert.equal(grid.applicationCursor, true);
  assert.match(grid.cells.flat().map((cell) => cell?.text ?? '').join(''), /visiblevisible/);
  grid = parseTerminal(grid, '\x1b[?1l');
  assert.equal(grid.applicationCursor, false);
  // Private mode 1 is one flag in the list, and alternate screen keeps it.
  for (const sequence of ['\x1b[?1h\x1b[?1049h', '\x1b[?1;1049h', '\x1b[?1049;1h']) {
    assert.equal(parseTerminal(terminalGrid(40, 2), sequence).applicationCursor, true, sequence);
  }
  grid = parseTerminal(terminalGrid(40, 2), '\x1b[?1049h\x1b[22;0;0t\x1b[?1h\x1b=');
  assert.equal(grid.applicationCursor, true);
  grid = parseTerminal(grid, '\x1b[?1049l');
  assert.equal(grid.applicationCursor, true);
  grid = parseTerminal(terminalGrid(40, 2), '\x1b[?1h\x1b[?1049h\x1b[?1l\x1b[?1049l');
  assert.equal(grid.applicationCursor, false);
  const resumed = terminalReplayState(terminalGrid(40, 2), { mode: 'text', sequence: '', applicationCursor: true });
  assert.equal(resumed.applicationCursor, true);
  assert.equal(parseTerminal(resumed, 'x').applicationCursor, true);
});

test('session-linked terminal input and output stay out of every session log', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const sessions = await Promise.all([h.project, h.cwd].map((cwd) => h.ok('POST', '/v1/sessions', { cwd, agent: 'mock' })));
  const { id, cwd } = await h.open({ session_id: sessions[0].id, cwd: h.cwd });
  assert.equal(cwd, h.project);
  assert.equal((await h.ok('GET', root)).terminals[0].session_id, sessions[0].id);
  const readLogs = () => sessions.map((s) => readFileSync(join(h.home, 'sessions', s.id, 'events.jsonl'), 'utf8'));
  const before = readLogs();
  const out = await h.stream(id);
  await h.write(id, "printf '%s%s\\n' terminal-only- $((40+2))\n");
  await out.until(/terminal-only-42/);
  await h.ok('DELETE', `${root}/${id}`);
  assert.deepEqual(readLogs(), before);
  await out.ended();
});

test('a caller folder with a symlink and dot-dot opens its physical directory', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const actual = join(h.home, 'actual');
  const child = join(actual, 'child');
  mkdirSync(child, { recursive: true });
  symlinkSync(child, join(h.project, 'link'));
  const canonical = await h.open({ cwd: `${h.project}/link/..` });
  assert.equal(canonical.cwd, realpathSync(actual));
  const out = await h.stream(canonical.id);
  await h.write(canonical.id, 'pwd\n');
  assert.match(await out.until(new RegExp(actual.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))), new RegExp(actual));
});

test('a replaced session folder is refused before terminal startup', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const actual = join(h.home, 'actual');
  mkdirSync(actual);
  const session = await h.ok('POST', '/v1/sessions', { cwd: h.project, agent: 'mock' });
  const moved = h.project + '-moved';
  renameSync(h.project, moved);
  symlinkSync(actual, h.project);
  const error = await h.refuse(422, 'terminal_bad_cwd', 'POST', root, { session_id: session.id });
  assert.equal(error.field, 'cwd');
});

test('terminal output replays exactly the latest 256 KiB and closes on revocation', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const device = await h.claim((await h.pair(['terminal'])).code);
  const { id } = await h.open(undefined, device.token);
  const live = await h.stream(id);
  await h.write(id, "printf 'old%s\\n' '-marker'; printf '%0270000d' 0; printf '%s%s\\n' replay '-end'\n");
  await live.until(/replay-end/);
  const replay = await h.stream(id, device.token);
  assert.equal(Buffer.byteLength(replay.replay), 256 * 1024);
  assert.ok(!replay.replay.includes('old-marker'));
  assert.match(replay.replay, /replay-end/);
  await h.ok('DELETE', `/v1/devices/${device.id}`);
  await replay.ended();
  await h.refuse(401, 'unauthorized', 'GET', `${root}/${id}/output`, undefined, device.token);
  await h.write(id, "echo still-$((40+2))\n");
  await live.until(/still-42/);
  await live.stop();
});

test('terminal output transports non-UTF-8 bytes without server replacement', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id } = await h.open();
  const live = await h.stream(id);
  // Markers appear only in output, never in the echo of the typed command.
  await h.write(id, "printf '\\377\\376byte%s\\n' sentinel\n");
  await live.until(/bytesentinel/);
  assert.notEqual(live.currentBytes().indexOf(Buffer.from([0xff, 0xfe])), -1);
  await live.stop();
});

test('terminal replay carries control state when its byte window starts inside a string', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id } = await h.open();
  const live = await h.stream(id);
  await h.write(id, 'stty -echo; echo quiet-$((1+1))\n');
  await live.until(/quiet-2/);
  const command = `${JSON.stringify(process.execPath)} -e "const b=Buffer.alloc(270000,120);process.stdout.write(Buffer.concat([Buffer.from([27,93,48,59]),b,Buffer.from('hidden'),Buffer.from([27,92]),Buffer.from('visi'+'ble'),Buffer.from([10])]))"\n`;
  await h.write(id, command);
  await live.until(/visible/);
  const replay = await h.stream(id);
  assert.equal(replay.replayBytes.length, 256 * 1024);
  assert.equal(replay.replayState.mode, 'osc');
  const { parseTerminal, terminalGrid, terminalReplayState } = await import('../web/terminal-grid.js');
  let grid = terminalReplayState(terminalGrid(80, 24), replay.replayState);
  grid = parseTerminal(grid, new TextDecoder().decode(replay.replayBytes));
  const shown = grid.cells.flat().map((cell) => cell?.text ?? '').join('');
  assert.match(shown, /visible/);
  assert.doesNotMatch(shown, /hidden/);
  await Promise.all([live.stop(), replay.stop()]);
});

test('terminal resize sets the PTY and records dimensions for future shells without input', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const first = await h.open({ cwd: h.project, cols: 81, rows: 25 });
  const out = await h.stream(first.id);
  assert.deepEqual(await h.ok('POST', `${root}/${first.id}/size`, { cols: 100, rows: 40 }), { cols: 100, rows: 40 });
  assert.deepEqual((await h.ok('GET', root)).terminals.map(({ cols, rows }) => [cols, rows]), [[81, 25]]);
  const check = 'stty size; echo size-$COLUMNS,$LINES\n';
  await h.write(first.id, check);
  const oldText = await out.until(/size-81,25/);
  assert.match(oldText, /25 81/);
  assert.ok(!oldText.includes('cols 100 rows 40'));
  const second = await h.open();
  const next = await h.stream(second.id);
  await h.write(second.id, check);
  await next.until(/size-100,40/);
  assert.deepEqual((await h.ok('GET', root)).terminals.map(({ id, cols, rows }) => [id, cols, rows]),
    [[first.id, 81, 25], [second.id, 100, 40]]);
  await Promise.all([out.stop(), next.stop()]);
});

test('stopping the host ends open terminals and their output connections', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id, pid } = await h.open();
  const out = await h.stream(id);
  await h.write(id, 'sleep 1000 & echo child-$!\n');
  const text = await out.until(/child-\d+/);
  const child = Number(/child-(\d+)/.exec(text)[1]);
  await h.stop();
  await Promise.all([out.ended(), gone(pid), gone(child)]);
});

test('a missing script program refuses terminal open with a fix', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const path = process.env.PATH;
  process.env.PATH = h.project;
  try {
    await h.refuse(501, 'terminal_unavailable', 'POST', root, { cwd: h.project });
    assert.deepEqual(await h.ok('GET', root), { terminals: [] });
  } finally { process.env.PATH = path; }
});

test('terminal startup tries a later compatible launcher', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const path = process.env.PATH;
  const shell = process.env.SHELL;
  const badBin = join(h.home, 'bad-bin');
  mkdirSync(badBin);
  writeFileSync(join(badBin, 'script'), '#!/bin/sh\nexit 64\n');
  chmodSync(join(badBin, 'script'), 0o755);
  process.env.PATH = `${badBin}:/usr/bin:/bin`;
  try {
    const opened = await h.open();
    assert.ok(opened.pid > 1);
    await h.ok('DELETE', `${root}/${opened.id}`);
  } finally {
    process.env.PATH = path;
    process.env.SHELL = shell;
  }
});

test('a terminal open that fails before its shell starts leaves no launcher process behind', { timeout: 60000 }, async (t) => {
  // Desk R85: a failed open stopped only the launcher's first process, so on macOS BSD script, its input relay and the
  // shell stayed in the launcher's process group, each holding a PTY. This stand-in never prints the startup line and
  // leaves a child in that group. After the refusal, no process of the group may remain.
  const h = await setup(t);
  const bin = join(h.home, 'silent-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'script'), '#!/bin/sh\n/bin/sleep 60 &\necho "$!" > "${0%/*}/child.pid"\nwait\n');
  chmodSync(join(bin, 'script'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = bin;
  try {
    await h.refuse(501, 'terminal_unavailable', 'POST', root, { cwd: h.project });
    assert.deepEqual(await h.ok('GET', root), { terminals: [] });
  } finally { process.env.PATH = path; }
  const child = Number(readFileSync(join(bin, 'child.pid'), 'utf8'));
  assert.ok(child > 1);
  await gone(child);
  assert.deepEqual(await launcherProcesses(bin), []);
});

test('a failed terminal open with a stopped worker leaves no launcher group behind', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const bin = join(h.home, 'stopped-worker-bin');
  const pidFile = join(bin, 'fixture.pids');
  mkdirSync(bin);
  // On macOS the stand-in runs under the relay. The group leader's parent is the worker on both platforms.
  writeFileSync(join(bin, 'script'), [
    '#!/bin/sh',
    'set -- $(/bin/ps -o pgid= -p "$$")',
    'worker=$(/bin/ps -o ppid= -p "$1")',
    '/bin/sleep 60 &',
    'printf "%s %s %s\\n" "$worker" "$1" "$!" > "${0%/*}/fixture.pids"',
    'wait',
    '',
  ].join('\n'), { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = bin;
  const end = Date.now() + 3000;
  const opening = fetch(h.base + root, {
    method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: h.project }),
  });
  opening.catch(() => {}); // The response may arrive while the fixture is still being set up.
  let worker, launcher, child;
  try {
    while (Date.now() < end) {
      const pids = fs.existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : '';
      if (pids.endsWith('\n')) {
        [worker, launcher, child] = pids.trim().split(/\s+/).map(Number);
        break;
      }
      await delay(20);
    }
    assert.ok([worker, launcher, child].every((pid) => Number.isInteger(pid) && pid > 1), 'fixture did not report its PIDs before startup timed out');
    assert.ok(h.manager.supervisorPids().includes(worker));
    assert.ok(Date.now() < end, 'worker must be stopped before startup times out');
    assert.equal(process.kill(worker, 'SIGSTOP'), true);
    const response = await opening;
    assert.equal(response.status, 501);
    const { error } = await response.json();
    assert.equal(error.code, 'terminal_unavailable');
    assert.ok(error.fix);
    assert.deepEqual(await h.ok('GET', root), { terminals: [] });
    await waitGone([child, launcher]);
    assert.equal(pidAlive(child), false, 'the launcher background child survived the refusal');
    assert.deepEqual(await launcherProcesses(bin), []);
  } finally {
    try {
      if (worker && h.manager.supervisorPids().includes(worker)) signalFixture(worker, 'SIGCONT');
      await opening.catch(() => {});
      // On the old host the launcher is already orphaned when the refusal arrives.
      if (launcher > 1 && (pidAlive(launcher) || (await launcherProcesses(bin).catch(() => [])).length)) {
        signalFixture(-launcher, 'SIGKILL');
      }
      if (child > 1 && pidAlive(child)) signalFixture(child, 'SIGKILL');
      await waitGone([launcher, child].filter((pid) => pid > 1));
    } finally { process.env.PATH = path; }
  }
});

async function launcherProcesses(marker) {
  const { stdout } = await promisify(execFile)('/bin/ps', ['-A', '-o', 'pid=,stat=,args='],
    { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
  return stdout.split('\n').filter((line) => line.includes(marker) && !/^\s*\d+\s+Z/.test(line)).map((line) => line.trim());
}

test('terminal startup refuses a shell that exits immediately', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const shell = process.env.SHELL;
  const dead = join(h.home, 'dead-shell');
  writeFileSync(dead, '#!/bin/sh\nexit 17\n');
  chmodSync(dead, 0o755);
  // macOS can hold the first run of a newly written executable for over 100 ms, which can outlast the host's
  // startup check under load. Run it once here so the open below sees a shell that exits at once.
  assert.equal(spawnSync(dead, { timeout: 10000 }).status, 17);
  process.env.SHELL = dead;
  try {
    await h.refuse(501, 'terminal_unavailable', 'POST', root, { cwd: h.project });
    assert.deepEqual(await h.ok('GET', root), { terminals: [] });
  } finally { process.env.SHELL = shell; }
});

function cCompiler() {
  for (const name of ['gcc', 'clang', 'cc']) {
    const probe = spawnSync(name, ['-dumpmachine'], { encoding: 'utf8', timeout: 5000 });
    if (probe.status === 0 && probe.stdout.trim()) return name;
  }
  return '';
}

test('the shell liveness check treats an unreaped zombie as dead and a running process as alive', { timeout: 60000 }, async () => {
  // The background `head` exits only when the test writes to fd 3, and the test writes only after the shell has
  // become `sleep 10`, which never waits for it. So it stays a zombie that kill(pid, 0) still reaches, the state
  // a launcher that is slow to reap leaves a shell in. The shell cannot reap it first.
  const child = spawn('/bin/sh', ['-c', 'head -c 1 <&3 >/dev/null & echo $!; exec sleep 10'],
    { stdio: ['ignore', 'pipe', 'ignore', 'pipe'] });
  try {
    const [line] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    const zombie = Number(String(line).trim());
    assert.ok(zombie > 0, String(line));
    const execDeadline = Date.now() + 10000;
    // Each process-table query is bounded by the time left and starts only while time is left, and a query that
    // fails, is killed or exits nonzero fails the test (HARDEN-T r1 F7, HARDEN-U codex r1 F6).
    const parentCommand = () => {
      const left = execDeadline - Date.now();
      assert.ok(left > 0, 'the shell must become sleep before the background process is released');
      const probe = spawnSync('ps', ['-o', 'comm=', '-p', String(child.pid)], { encoding: 'utf8', timeout: left });
      assert.ok(!probe.error && probe.signal === null && probe.status === 0,
        `ps did not answer: ${probe.error?.message ?? probe.signal ?? `exit ${probe.status} ${probe.stderr.trim()}`}`);
      return probe.stdout.trim().split('/').pop();
    };
    while (parentCommand() !== 'sleep') {
      assert.ok(Date.now() < execDeadline, 'the shell must become sleep before the background process is released');
      await delay(20);
    }
    child.stdio[3].end('x');
    const deadline = Date.now() + 8000;
    let alive = true;
    while (alive && Date.now() < deadline) {
      alive = await shellAlive(zombie);
      if (alive) await delay(50);
    }
    assert.equal(alive, false, 'an exited, unreaped process must read as dead');
    assert.doesNotThrow(() => process.kill(zombie, 0), 'the process must still be an unreaped zombie');
    assert.equal(await shellAlive(child.pid), true);
  } finally {
    child.stdio[3].destroy();
    child.kill('SIGKILL');
  }
});

test('on macOS a shell is alive only when ps confirms it, and a ps that times out twice refuses the shell', async () => {
  const timedOut = () => Object.assign(new Error('ps timed out'), { killed: true, signal: 'SIGTERM' });
  const replies = (...steps) => {
    const calls = [];
    const run = async (file, args, options) => {
      calls.push({ file, args, timeout: options.timeout });
      const step = steps.shift();
      if (step instanceof Error) throw step;
      return { stdout: step, stderr: '' };
    };
    return { run, calls };
  };
  let ps = replies(timedOut(), timedOut());
  assert.equal(await darwinShellAlive(4321, ps.run), false, 'two timed-out ps runs must not fall back to kill(pid, 0)');
  assert.equal(ps.calls.length, 2);
  assert.deepEqual(ps.calls[0], { file: '/bin/ps', args: ['-o', 'stat=', '-p', '4321'], timeout: 1000 });
  ps = replies(timedOut(), 'Ss\n');
  assert.equal(await darwinShellAlive(4321, ps.run), true, 'a second ps that answers decides');
  ps = replies(timedOut(), 'Z+\n');
  assert.equal(await darwinShellAlive(4321, ps.run), false, 'a second ps that reports a zombie decides');
  ps = replies('Z\n');
  assert.equal(await darwinShellAlive(4321, ps.run), false);
  assert.equal(ps.calls.length, 1);
  ps = replies('');
  assert.equal(await darwinShellAlive(4321, ps.run), false, 'a process ps no longer lists is dead');
  ps = replies(Object.assign(new Error('ps failed'), { code: 1 }));
  assert.equal(await darwinShellAlive(4321, ps.run), false, 'a ps that fails without a timeout is not retried');
  assert.equal(ps.calls.length, 1);
});

// The stand-in is compiled from C at test time; a machine with no C compiler skips this one test with that reason.
// Its way of seeing that the worker has published the startup record is reliable only on Linux; on macOS the zombie
// decision is covered by the shell liveness test above.
const unreapedCompiler = cCompiler();
const unreapedSkip = process.platform !== 'linux'
  ? 'the stand-in detects the worker startup record only on Linux; the zombie check is covered by the liveness test'
  : unreapedCompiler ? false : 'no C compiler (gcc, clang or cc) to build the unreaped-shell stand-in';
test('terminal startup refuses a shell that exits and stays unreaped', { timeout: 60000, skip: unreapedSkip }, async (t) => {
  const h = await setup(t);
  const compiler = unreapedCompiler;
  const bin = join(h.home, 'bin');
  mkdirSync(bin);
  const source = fileURLToPath(new URL('./terminal-unreaped-standin.c', import.meta.url));
  const output = join(bin, 'script');
  let built;
  for (const link of [['-lutil'], []]) {
    built = spawnSync(compiler, ['-O2', '-o', output, source, ...link], { encoding: 'utf8', timeout: 20000 });
    if (built.status === 0) break;
  }
  assert.equal(built.status, 0, built.stderr || built.stdout);
  chmodSync(output, 0o755);
  const path = process.env.PATH;
  process.env.PATH = bin;
  try {
    await h.refuse(501, 'terminal_unavailable', 'POST', root, { cwd: h.project });
    assert.deepEqual(await h.ok('GET', root), { terminals: [] });
  } finally { process.env.PATH = path; }
});

test('teardown after a failed terminal body leaves no supervisor or shell', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const term = await h.open();
  const out = await h.stream(term.id);
  await h.write(term.id, 'sleep 1000 & echo child-$!\n');
  const text = await out.until(/child-\d+/);
  const child = Number(/child-(\d+)/.exec(text)[1]);
  const supervisor = await supervisorPid(term.pid);
  let failed = false;
  try {
    throw new Error('simulated failure');
  } catch (error) {
    assert.equal(error.message, 'simulated failure');
    failed = true;
  }
  assert.equal(failed, true);
  await out.stop().catch(() => {});
  await h.release();
  await gone(supervisor);
  await gone(term.pid);
  await gone(child);
});

test('terminal operations are documented over HTTP and callable from MCP and CLI where applicable', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const api = await h.ok('GET', '/openapi.json');
  const guide = await h.ok('GET', '/llms.txt');
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const env = { ...process.env, CORTEX_HOST_URL: h.base, CORTEX_HOST_TOKEN: h.token };
  const mcp = spawnSync(process.execPath, [cli, 'mcp'], {
    env, encoding: 'utf8', timeout: 5000, input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
  });
  assert.equal(mcp.status, 0, mcp.stderr);
  const tools = JSON.parse(mcp.stdout).result.tools;
  for (const [name, method, path] of routes) {
    const spec = api.paths[path]?.[method.toLowerCase()];
    assert.equal(spec?.operationId, `terminals.${name}`);
    assert.equal(spec['x-cortex-scope'], 'terminal');
    assert.ok(guide.includes(`### terminals.${name}\n`));
    assert.equal(tools.some((tool) => tool.name === `cortex_terminals_${name}`), name !== 'output');
  }
  const output = api.paths[root + '/{id}/output'].get.responses[200];
  assert.deepEqual(Object.keys(output.content), ['text/event-stream']);
  assert.equal(output.content['text/event-stream'].schema.type, 'string');
  const scopes = api.paths['/v1/devices/pairings'].post.requestBody.content['application/json'].schema.properties.scopes;
  assert.ok(scopes.items.enum.includes('terminal'));
  assert.deepEqual(scopes.default, ['read', 'approve']);
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'call', 'terminals.list'], { env, timeout: 5000 });
  assert.deepEqual(JSON.parse(stdout), { terminals: [] });
  const terminal = await h.open();
  const literal = await promisify(execFile)(process.execPath,
    [cli, 'call', 'terminals.write', '--id', terminal.id, '--data=--help'], { env, timeout: 5000 });
  assert.deepEqual(JSON.parse(literal.stdout), { written: 6 });
  await h.ok('DELETE', `${root}/${terminal.id}`);
});

test('the CLI accepts a literal terminal value beginning with two hyphens', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const terminal = await h.open();
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const env = { ...process.env, CORTEX_HOST_URL: h.base, CORTEX_HOST_TOKEN: h.token };
  const literal = await promisify(execFile)(process.execPath,
    [cli, 'call', 'terminals.write', '--id', terminal.id, '--data=--help'], { env, timeout: 5000 });
  assert.deepEqual(JSON.parse(literal.stdout), { written: 6 });
});

test('the pairing view warns that terminal is host-account access', () => {
  const app = readFileSync(fileURLToPath(new URL('../web/app.js', import.meta.url)), 'utf8');
  const readme = readFileSync(fileURLToPath(new URL('../../../README.md', import.meta.url)), 'utf8');
  assert.match(app, /Terminal runs a shell as the host account/);
  assert.match(app, /Revoking this device invalidates its device token/);
  assert.match(readme, /owner credentials/);
});

test('the iPhone terminal cancels strings and follows application cursor mode', () => {
  const swift = readFileSync(fileURLToPath(new URL('../../../apps/ios/Cortex/Views/TerminalView.swift', import.meta.url)), 'utf8');
  const client = readFileSync(fileURLToPath(new URL('../../../apps/ios/Cortex/HostClient.swift', import.meta.url)), 'utf8');
  assert.match(swift, /code == 0x18 \|\| code == 0x1a/);
  assert.match(swift, /applicationCursor = code == 0x68/);
  assert.match(swift, /split\(separator: ";"\)/);
  assert.match(swift, /contains\("1"\)/);
  assert.match(swift, /applicationCursor \? "O" : "\["/);
  assert.match(client, /Data\(base64Encoded: encoded\)/);
  assert.match(client, /\["applicationCursor"\]/);
});

test('terminal close documents its managed-process limit', async () => {
  const { summary } = (await import('../src/ops.js')).OPS.find(({ name }) => name === 'terminals.close');
  assert.match(summary, /managed PTY processes stopped/);
  assert.match(summary, /independent session may outlive/);
});

test('terminal teardown targets its supervisor handle instead of a reaped shell PID', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/terminals.js', import.meta.url)), 'utf8');
  assert.match(source, /child\.kill\('SIGTERM'\)/);
  assert.doesNotMatch(source, /signal\(-?terminal\.shellPid/);
  assert.doesNotMatch(source, /child\.once\('close', \(\) => this\.#close/);
});

test('the browser terminal uses its PTY size and application cursor keys', async (t) => {
  const { terminalView } = await import('../web/terminal-view.js');
  function h(tag, attrs = {}, ...children) {
    return { tag, attrs: attrs || {}, children: children.flat(Infinity).filter(Boolean), style: {}, handlers: {}, value: '',
      replaceChildren(...items) { this.children = items; },
      addEventListener(name, handler) { this.handlers[name] = handler; } };
  }
  const browser = { document: { createTextNode: (text) => text }, requestAnimationFrame: setImmediate,
    cancelAnimationFrame: clearImmediate, matchMedia: () => ({ matches: false }) };
  for (const [key, value] of Object.entries(browser)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const calls = [];
  const id = 'term_test';
  const sessionId = 'ses_test';
  async function api(method, path, body) {
    calls.push({ method, path, body });
    if (method === 'GET') return { terminals: [] };
    if (path === root) return { id, cwd: '/working', shell: '/bin/sh', pid: 100, cols: 13, rows: 4 };
    return {};
  }
  let streamSignal;
  async function* sse(path, signal) {
    assert.equal(path, `${root}/${id}/output`);
    streamSignal = signal;
    yield { type: '_ready' };
    const text = '\x1b[?1h\x1b[31mready\x1b[0m';
    yield { encoding: 'base64', data: Buffer.from(text).toString('base64') };
  }
  const view = terminalView({ h, api, sse, sessionId, signal: ctl.signal });
  const [open, , , screen, input, buttons] = view.children;
  const event = { preventDefault() {}, stopPropagation() {} };
  await open.attrs.onsubmit(event);
  await new Promise(setImmediate);
  assert.deepEqual(calls[1], { method: 'POST', path: root, body: { session_id: sessionId } });
  assert.equal(screen.children[0].children[0], 'ready');
  assert.equal(screen.children[0].style.color, 'var(--danger)');
  assert.equal(screen.children.filter((child) => child === '\n').length, 3);

  const key = (value, extra) => screen.handlers.keydown({ ...event, key: value, ...extra });
  key('q'); key('Enter'); key('Backspace'); key('Tab'); key('ArrowUp');
  key('c', { ctrlKey: true }); key('d', { ctrlKey: true }); key('Tab', { shiftKey: true });
  buttons.children[0].attrs.onclick(); // Esc
  buttons.children[4].attrs.onclick(); // application Up
  input.children[0].value = 'echo hello';
  input.attrs.onsubmit(event);
  await new Promise(setImmediate);
  const writes = calls.slice(2);
  assert.ok(writes.every(({ method, path }) => method === 'POST' && path === `${root}/${id}/input`));
  assert.deepEqual(writes.map(({ body }) => body.data), ['q', '\r', '\x7f', '\t', '\x1bOA', '\x03', '\x04', '\x1b', '\x1bOA', 'echo hello\r']);
  assert.equal(input.children[0].value, '');
  ctl.abort();
  assert.equal(streamSignal.aborted, true);
});

async function supervisorPid(shellPid) {
  let pid = shellPid;
  for (let hop = 0; hop < 8 && pid > 1; hop++) {
    const { stdout } = await promisify(execFile)('/bin/ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8', timeout: 1500 });
    const match = /^\s*(\d+)\s+([\s\S]*)$/.exec(stdout);
    assert.ok(match, `ps did not report ${pid}`);
    if (match[2].includes('terminal-worker.js') || match[2].includes('--cortex-terminal-worker')) return pid;
    pid = Number(match[1]);
  }
  assert.fail('terminal supervisor was not in the shell parent chain');
}

test('terminal replay keeps application cursor mode set before the retained window', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id } = await h.open();
  const live = await h.stream(id);
  await h.write(id, 'stty -echo; echo quiet-$((1+1))\n');
  await live.until(/quiet-2/);
  await h.write(id, "printf '\\033[?1h'; printf '%0270000d' 0; printf 'cursor-end\\n'\n");
  await live.until(/cursor-end/);
  const replay = await h.stream(id);
  assert.equal(replay.replayState.applicationCursor, true);
  const { parseTerminal, terminalGrid, terminalReplayState } = await import('../web/terminal-grid.js');
  const grid = parseTerminal(terminalReplayState(terminalGrid(80, 24), replay.replayState), new TextDecoder().decode(replay.replayBytes));
  assert.equal(grid.applicationCursor, true);
  assert.doesNotMatch(new TextDecoder().decode(replay.replayBytes), /\x1b\[\?1h/);
  await Promise.all([live.stop(), replay.stop()]);
});

const setsidProbe = spawnSync('setsid', ['true']);
const setsidSkip = setsidProbe.error || setsidProbe.status !== 0 ? 'setsid is not available' : false;

test('closing a terminal leaves a job that created its own session', { timeout: 60000, skip: setsidSkip }, async (t) => {
  const h = await setup(t);
  let child = 0;
  t.after(() => { if (child) { try { process.kill(child, 'SIGKILL'); } catch { /* already gone */ } } });
  const { id } = await h.open();
  const out = await h.stream(id);
  await h.write(id, "setsid sh -c 'echo own-$$; exec sleep 1000'\n");
  child = Number(/own-(\d+)/.exec(await out.until(/own-\d+/))[1]);
  assert.equal(process.kill(child, 0), true);
  assert.deepEqual(await h.ok('DELETE', `${root}/${id}`), { closed: true });
  assert.equal(process.kill(child, 0), true);
  await out.ended().catch(() => {});
});

// macOS ps has no session id column (`ps -o sess=` prints 0), so the host cannot find a dead supervisor's
// session there; README, CLAIMS C194 and terminals.close say this is Linux only.
const sessionReap = process.platform === 'linux' ? false : 'BSD ps cannot identify the original PTY session after the shell or supervisor exits';

test('killing the terminal supervisor still ends a normal background job', { timeout: 60000, skip: sessionReap }, async (t) => {
  const h = await setup(t);
  let child = 0;
  t.after(() => { if (child) { try { process.kill(child, 'SIGKILL'); } catch { /* already gone */ } } });
  const { id, pid } = await h.open();
  const out = await h.stream(id);
  await h.write(id, 'sleep 1000 & echo child-$!\n');
  child = Number(/child-(\d+)/.exec(await out.until(/child-\d+/))[1]);
  assert.equal(process.kill(child, 0), true);
  assert.equal(process.kill(await supervisorPid(pid), 'SIGKILL'), true);
  await Promise.all([out.ended().catch(() => {}), gone(pid), gone(child)]);
  child = 0;
  await waitFor(async () => (await h.ok('GET', root)).terminals.length === 0, 'terminal to leave the list');
  assert.deepEqual(await h.ok('GET', root), { terminals: [] });
});

test('the terminal supervisor loads through the single-file Node entry', async () => {
  const { terminalWorkerArgs, supervisorStopMs } = await import('../src/terminals.js');
  const worker = readFileSync(fileURLToPath(new URL('../src/terminal-worker.js', import.meta.url)), 'utf8');
  const seaMain = readFileSync(fileURLToPath(new URL('../../../scripts/sea-main.cjs', import.meta.url)), 'utf8');
  const normal = terminalWorkerArgs({ program: '/bin/script', args: ['-q'] });
  assert.equal(normal[0].endsWith(`${join('src', 'terminal-worker.js')}`), true);
  assert.equal(JSON.parse(Buffer.from(normal[1], 'base64url').toString()).program, '/bin/script');
  const packaged = terminalWorkerArgs({ program: '/usr/bin/script' }, 'cortex-sea:/src/terminals.js');
  assert.deepEqual(packaged.slice(0, 1), ['--cortex-terminal-worker']);
  assert.equal(JSON.parse(Buffer.from(packaged[1], 'base64url').toString()).program, '/usr/bin/script');
  assert.match(seaMain, /--cortex-terminal-worker/);
  assert.match(seaMain, /cortex-sea:\/src\/terminal-worker\.js/);
  assert.match(worker, /from '\.\/terminal-processes\.js'/);
  const processes = readFileSync(fileURLToPath(new URL('../src/terminal-processes.js', import.meta.url)), 'utf8');
  assert.match(processes, /timeout: Math.min\(1500/);
  assert.ok(supervisorStopMs >= 4 * 1500 + 80 + 80 + 250);
});

test('a killed host leaves its terminal supervisor to reap the PTY', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  await h.stop();
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const port = new URL(h.base).port;
  const host = h.track(spawn(process.execPath, [cli, 'serve', '--port', port], {
    env: process.env, stdio: ['ignore', 'pipe', 'ignore'],
  }));
  const exited = childExit(host, 30000);
  try {
    await onceEvent(host.stdout, 'data', 5000);
    host.stdout.resume();
    const { id, pid } = await h.open();
    const out = await h.stream(id);
    await h.write(id, 'sleep 1000 & echo child-$!\n');
    const child = Number(/child-(\d+)/.exec(await out.until(/child-\d+/))[1]);
    assert.equal(host.kill('SIGKILL'), true);
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    await Promise.all([out.ended().catch(() => {}), gone(pid), gone(child)]);
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
    await withDeadline(exited.catch(() => {}), 5000).catch(() => {});
  }
});

test('the serve command waits for terminal teardown on SIGTERM', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  await h.stop(); // Reuse the selected loopback port and the temporary host home.
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const port = new URL(h.base).port;
  const host = h.track(spawn(process.execPath, [cli, 'serve', '--port', port], {
    env: process.env, stdio: ['ignore', 'pipe', 'ignore'],
  }));
  const exited = childExit(host, 30000);
  try {
    await onceEvent(host.stdout, 'data', 5000);
    host.stdout.resume();
    const { id, pid } = await h.open();
    const out = await h.stream(id);
    await h.write(id, 'sleep 1000 & echo child-$!\n');
    const text = await out.until(/child-\d+/);
    const child = Number(/child-(\d+)/.exec(text)[1]);
    assert.equal(host.kill('SIGTERM'), true);
    assert.deepEqual(await exited, [0, null]);
    await Promise.all([out.ended(), gone(pid), gone(child)]);
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGTERM');
    await withDeadline(exited.catch(() => {}), 5000).catch(() => {});
  }
});

async function waitFor(condition, description) {
  for (const end = Date.now() + 5000; Date.now() < end;) {
    const result = await condition();
    if (result) return result;
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

function mockBuiltin(t, object, key, method) {
  const mock = t.mock.method(object, key, method);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

function signalFixture(pid, name) {
  try { process.kill(pid, name); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

test('closing stays listed, ends streams, refuses new I/O and shares concurrent DELETE', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id, pid } = await h.open();
  const path = `${root}/${id}`;
  const outputs = await Promise.all([h.stream(id), h.stream(id)]);
  const worker = await supervisorPid(pid);
  process.kill(worker, 'SIGSTOP');
  const secondArrived = Promise.withResolvers();
  const close = h.manager.close.bind(h.manager);
  let calls = 0;
  t.mock.method(h.manager, 'close', (terminalId) => {
    const result = close(terminalId);
    if (++calls === 2) secondArrived.resolve();
    return result;
  });
  const first = h.request('DELETE', path);
  let second;
  try {
    await Promise.all(outputs.map((out) => out.ended()));
    const late = await h.request('GET', path + '/output');
    if (late.ok) await late.body.cancel();
    assert.equal(late.status, 409);
    assert.equal((await late.json()).error.code, 'terminal_closing');
    assert.equal((await h.ok('GET', root)).terminals[0].state, 'closing');
    assert.equal(process.kill(pid, 0), true);
    await h.refuse(409, 'terminal_closing', 'POST', path + '/input', { data: 'echo late\n' });
    await h.refuse(409, 'terminal_closing', 'POST', path + '/size', { cols: 80, rows: 24 });
    second = h.request('DELETE', path);
    await Promise.race([secondArrived.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('Second DELETE did not reach the manager.'))]);
  } finally {
    signalFixture(worker, 'SIGCONT');
    for (const reply of await Promise.all([first, ...(second ? [second] : [])])) {
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), { closed: true });
    }
  }
  await gone(pid);
  assert.deepEqual(await h.ok('GET', root), { terminals: [] });
});

test('failed fallback stays listed and can retry after supervisor exit', { timeout: 60000, skip: sessionReap }, async (t) => {
  const h = await setup(t);
  const { id, pid } = await h.open();
  const path = `${root}/${id}`;
  const out = await h.stream(id);
  await h.write(id, 'sleep 1000 & echo child-$!\n');
  let child = Number(/child-(\d+)/.exec(await out.until(/child-\d+/))[1]);
  t.after(() => { if (child) signalFixture(child, 'SIGKILL'); });
  let refuseEnumeration = true;
  const read = fs.readdirSync;
  mockBuiltin(t, fs, 'readdirSync', (path, ...args) => {
    if (path === '/proc' && refuseEnumeration) throw Object.assign(new Error('fixture proc enumeration failure'), { code: 'EIO' });
    return read(path, ...args);
  });
  process.kill(await supervisorPid(pid), 'SIGKILL');
  await out.ended();
  const failed = (await h.ok('GET', root)).terminals.find((terminal) => terminal.id === id);
  assert.equal(failed?.state, 'close_failed');
  assert.equal(failed.error.code, 'terminal_close_failed');
  assert.match(failed.error.message, /could not confirm/i);
  assert.deepEqual(await h.refuse(409, 'terminal_close_failed', 'DELETE', path), failed.error);
  await h.refuse(409, 'terminal_close_failed', 'GET', path + '/output');
  assert.equal(process.kill(child, 0), true);
  refuseEnumeration = false;
  assert.deepEqual(await h.ok('DELETE', path), { closed: true });
  await Promise.all([gone(pid), gone(child)]);
  child = undefined;
  assert.deepEqual(await h.ok('GET', root), { terminals: [] });
});

test('fallback rechecks membership and process identity immediately before signaling', { timeout: 60000, skip: sessionReap }, async (t) => {
  const h = await setup(t);
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 5000)'], { detached: true, stdio: 'ignore' });
  const ended = childExit(unrelated, 10000);
  t.after(async () => {
    if (unrelated.exitCode === null && unrelated.signalCode === null) unrelated.kill('SIGKILL');
    await withDeadline(ended.catch(() => {}), 5000).catch(() => {});
  });
  const realExec = childProcess.execFile;
  const promisedExec = promisify(realExec);
  let shell;
  // Feed the same stale candidate to the base's ps scan and the current proc scan.
  const exec = (...args) => realExec(...args);
  Object.defineProperty(exec, promisify.custom, { value: async (file, args, options) => {
    const result = await promisedExec(file, args, options);
    if (file === '/bin/ps' && args.includes('-ax') && args.includes('sess=')) {
      result.stdout += `\n${unrelated.pid} ${shell} ${unrelated.pid} S\n`;
    }
    return result;
  } });
  childProcess.execFile = exec;
  syncBuiltinESMExports();
  t.after(() => { childProcess.execFile = realExec; syncBuiltinESMExports(); });
  const { Terminals } = await import('../src/terminals.js?pid-reuse-fixture');
  const manager = new Terminals();
  t.after(() => stopManager(manager));
  ({ pid: shell } = await manager.open({ cwd: h.project }));

  const read = fs.readFileSync;
  const statFile = `/proc/${unrelated.pid}/stat`;
  let reads = 0;
  mockBuiltin(t, fs, 'readFileSync', (path, ...args) => {
    const value = read(path, ...args);
    if (path !== statFile || ++reads !== 1) return value;
    const end = value.lastIndexOf(')') + 2;
    const fields = value.slice(end).trim().split(/\s+/);
    fields[3] = String(shell);
    fields[19] = String(BigInt(fields[19]) - 1n);
    return value.slice(0, end) + fields.join(' ');
  });
  const kill = process.kill;
  const staleSignals = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    if (Math.abs(pid) !== unrelated.pid || !signal) return kill(pid, signal);
    staleSignals.push(`${pid < 0 ? 'group' : 'pid'} ${signal}`);
    return true;
  });
  process.kill(await supervisorPid(shell), 'SIGKILL');
  await waitFor(() => staleSignals.length || (reads > 1 && !manager.list().terminals.length), 'fallback verification');
  assert.deepEqual(staleSignals, []);
  assert.ok(reads > 1, 'the fallback must re-read the candidate after enumeration');
  assert.equal(process.kill(unrelated.pid, 0), true);
  await gone(shell);
});

test('a supervisor that reports unconfirmed cleanup can retry while still running', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const realSpawn = childProcess.spawn;
  let worker;
  mockBuiltin(t, childProcess, 'spawn', (...args) => {
    const child = realSpawn(...args);
    if (args[1][0]?.endsWith('/terminal-worker.js')) worker = child;
    return child;
  });
  const { id, pid } = await h.open();
  assert.ok(worker);
  const realKill = worker.kill.bind(worker);
  let attempts = 0;
  t.mock.method(worker, 'kill', (name) => {
    if (name === 'SIGTERM' && ++attempts === 1 && worker.stdio.length > 3) {
      // Use the worker's private status channel to force a retryable result.
      queueMicrotask(() => worker.stdio.at(-1).emit('data', Buffer.from('CF')));
      return true;
    }
    return realKill(name);
  });
  const path = `${root}/${id}`;
  await h.refuse(409, 'terminal_close_failed', 'DELETE', path);
  assert.equal((await h.ok('GET', root)).terminals[0].state, 'close_failed');
  assert.equal(process.kill(pid, 0), true);
  assert.deepEqual(await h.ok('DELETE', path), { closed: true });
  assert.equal(attempts, 2);
  await gone(pid);
});

test('a folder swapped after validation gets the structured cwd refusal', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const session = await h.ok('POST', '/v1/sessions', { cwd: h.project, agent: 'mock' });
  const access = fs.accessSync;
  let swapped = false;
  mockBuiltin(t, fs, 'accessSync', (path, ...args) => {
    if (!swapped && path.endsWith('/script')) {
      swapped = true;
      renameSync(h.project, h.project + '-original');
      mkdirSync(h.project);
    }
    return access(path, ...args);
  });
  const response = await h.request('POST', root, { session_id: session.id });
  // Clean up a successful launch on the old implementation too.
  const body = await response.json();
  if (response.ok) await h.ok('DELETE', `${root}/${body.id}`);
  assert.equal(response.status, 422);
  assert.equal(body.error?.code, 'terminal_bad_cwd');
  assert.equal(body.error?.field, 'cwd');
  assert.deepEqual(await h.ok('GET', root), { terminals: [] });
});

test('a folder substituted between spawn and worker launch is a cwd refusal', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const spawnReal = childProcess.spawn;
  let swapped = false;
  mockBuiltin(t, childProcess, 'spawn', (program, args, options) => {
    if (!swapped && args[0]?.endsWith('/terminal-worker.js')) {
      swapped = true;
      renameSync(h.project, h.project + '-original');
      mkdirSync(h.project);
    }
    return spawnReal(program, args, options);
  });
  const response = await h.request('POST', root, { cwd: h.project });
  const body = await response.json();
  if (response.ok) await h.ok('DELETE', `${root}/${body.id}`);
  assert.equal(response.status, 422);
  assert.equal(body.error?.code, 'terminal_bad_cwd');
  assert.equal(body.error?.field, 'cwd');
  assert.deepEqual(await h.ok('GET', root), { terminals: [] });
});

test('a worker that never spawned is a failed open with the launcher refusal', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const spawnReal = childProcess.spawn;
  mockBuiltin(t, childProcess, 'spawn', (program, args, options) =>
    spawnReal(program, args, args[0]?.endsWith('/terminal-worker.js')
      ? { ...options, cwd: join(h.home, 'missing-at-spawn') }
      : options));
  await h.refuse(501, 'terminal_unavailable', 'POST', root, { cwd: h.project });
  assert.deepEqual(await h.ok('GET', root), { terminals: [] });
});

test('worker backpressure reaches the host with a stopped PTY launcher', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id, pid } = await h.open();
  const { stdout } = await promisify(execFile)('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { timeout: 3000 });
  const launcher = Number(stdout.toString().trim());
  assert.ok(launcher > 1);
  process.kill(launcher, 'SIGSTOP');
  try {
    let rejection;
    const payload = { data: 'x'.repeat(64 * 1024) };
    const deadline = Date.now() + 5000;
    for (let sent = 0; sent < 64 && Date.now() < deadline; sent++) {
      const res = await h.request('POST', `${root}/${id}/input`, payload);
      const body = await res.json();
      if (res.status === 429) { rejection = body.error; break; }
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.written, 64 * 1024);
    }
    assert.equal(rejection?.code, 'terminal_input_busy');
  } finally {
    signalFixture(launcher, 'SIGCONT');
  }
});

test('worker reaps a PTY job after the shell exits and the host dies', { timeout: 60000, skip: sessionReap }, async (t) => {
  const h = await setup(t);
  await h.stop();
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const port = new URL(h.base).port;
  const host = h.track(spawn(process.execPath, [cli, 'serve', '--port', port], {
    env: process.env, stdio: ['ignore', 'pipe', 'ignore'],
  }));
  const exited = childExit(host, 30000);
  let worker, child;
  try {
    await onceEvent(host.stdout, 'data', 5000);
    host.stdout.resume();
    const { id, pid } = await h.open();
    const out = await h.stream(id);
    await h.write(id, 'sleep 1000 </dev/null >/dev/null 2>&1 & echo child-$!\n');
    child = Number(/child-(\d+)/.exec(await out.until(/child-\d+/))[1]);
    // Queue an exit that the shell can execute without any more worker I/O.
    const release = join(h.home, 'exit-shell');
    await h.write(id, 'echo gate-$((1+1)); while test ! -f ../exit-shell; do sleep 0.05; done; exit\n');
    await out.until(/gate-2/);
    worker = await supervisorPid(pid);
    process.kill(worker, 'SIGSTOP');
    writeFileSync(release, '');
    await gone(pid);
    assert.equal(process.kill(child, 0), true);
    assert.equal(host.kill('SIGKILL'), true);
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    process.kill(worker, 'SIGCONT');
    await gone(worker);
    worker = undefined;
    await gone(child);
    child = undefined;
  } finally {
    if (worker) signalFixture(worker, 'SIGCONT');
    if (child) signalFixture(child, 'SIGKILL');
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
    await withDeadline(exited.catch(() => {}), 5000).catch(() => {});
  }
});

test('UTF-8 in an evicted OSC never changes the replayed arrow mode', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id } = await h.open();
  const live = await h.stream(id);
  await h.write(id, 'stty -echo; echo quiet-$((1+1))\n');
  await live.until(/quiet-2/);
  await h.write(id, "printf '\\033]0;\\304\\234\\033[?1h\\007'; printf '%0270000d' 0; printf 'utf8-end\\n'\n");
  await live.until(/utf8-end/);
  const replay = await h.stream(id);
  const { parseTerminal, terminalGrid, terminalReplayState } = await import('../web/terminal-grid.js');
  const continuouslyAttached = parseTerminal(terminalGrid(), new TextDecoder().decode(live.currentBytes()));
  const reconnected = parseTerminal(terminalReplayState(terminalGrid(), replay.replayState), replay.replay);
  assert.equal(continuouslyAttached.applicationCursor, false);
  assert.equal(reconnected.applicationCursor, continuouslyAttached.applicationCursor);
  await Promise.all([live.stop(), replay.stop()]);
});

test('replay carries an unfinished UTF-8 control across the byte window boundary', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id } = await h.open();
  const live = await h.stream(id);
  await h.write(id, 'stty -echo; echo quiet-$((1+1))\n');
  await live.until(/quiet-2/);
  const code = "process.stdout.write('\u009b?1h'.padEnd(262135, 'x') + 'split-end');process.stdin.resume()";
  await h.write(id, JSON.stringify(process.execPath) + ' -e ' + JSON.stringify(code) + '\n');
  await live.until(/split-end/);
  const replay = await h.stream(id);
  assert.equal(replay.replayBytes.length, 256 * 1024);
  assert.equal(replay.replayBytes[0], 0x9b);
  assert.equal(replay.replayState.utf8Prefix, Buffer.from([0xc2]).toString('base64'));
  const { parseTerminal, terminalGrid, terminalReplayState } = await import('../web/terminal-grid.js');
  const decoder = new TextDecoder();
  assert.equal(decoder.decode(Buffer.from(replay.replayState.utf8Prefix, 'base64'), { stream: true }), '');
  const grid = parseTerminal(terminalReplayState(terminalGrid(), replay.replayState), decoder.decode(replay.replayBytes));
  assert.equal(grid.applicationCursor, true);
  await Promise.all([live.stop(), replay.stop()]);
});

test('reconnecting in alternate screen discards its replayed text on leave', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id } = await h.open();
  const live = await h.stream(id);
  await h.write(id, 'stty -echo; echo quiet-$((1+1))\n');
  await live.until(/quiet-2/);
  await h.write(id, "printf '\\033[?1049h'; printf '%0270000d' 0; printf '\\r\\nalt-only\\r\\n'\n");
  await live.until(/alt-only/);
  const replay = await h.stream(id);
  const { parseTerminal, terminalGrid, terminalReplayState } = await import('../web/terminal-grid.js');
  let grid = parseTerminal(terminalReplayState(terminalGrid(), replay.replayState), replay.replay);
  const cells = () => grid.cells.flat().map((cell) => cell?.text).join('');
  assert.match(cells(), /alt-only/);
  assert.equal(replay.replayState.alternate, true);
  await h.write(id, "printf '\\033[?1049lback-on-main\\n'\n");
  const bytes = await replay.until(/back-on-main/);
  grid = parseTerminal(grid, bytes.slice(replay.replay.length));
  assert.match(cells(), /back-on-main/);
  assert.doesNotMatch(cells(), /alt-only/);
  await Promise.all([live.stop(), replay.stop()]);
});

test('iPhone replay restores CSI discard and validates private-mode parameters', () => {
  const swift = readFileSync(new URL('../../../apps/ios/Cortex/Views/TerminalView.swift', import.meta.url), 'utf8');
  assert.match(swift, /"csi-discard": \.csiDiscard/);
  assert.match(swift, /case \.csi, \.csiDiscard:/);
  assert.match(swift, /if mode == \.csi, \(code == 0x68 \|\| code == 0x6c\)/);
  assert.match(swift, /sequence\.range\(of: #".*\[0-9\]\+;.*\[0-9\]\+.*"#, options: \.regularExpression\)/);
  assert.match(swift, /sequence\.utf16\.count >= 128/);
});

test('terminal resize leaves an in-terminal stty size live and lists the opening dimensions', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const { id } = await h.open({ cwd: h.project, cols: 81, rows: 25 });
  const out = await h.stream(id);
  await h.write(id, "stty cols 93 rows 31; printf 'before:%s\\n' \"$(stty size)\"\n");
  await out.until(/before:31 93/);
  await h.ok('POST', `${root}/${id}/size`, { cols: 100, rows: 40 });
  await h.write(id, "printf 'after:%s\\n' \"$(stty size)\"\n");
  await out.until(/after:31 93/);
  assert.deepEqual((await h.ok('GET', root)).terminals.map(({ cols, rows }) => [cols, rows]), [[81, 25]]);
  const spec = (await h.ok('GET', '/openapi.json')).paths[`${root}/{id}/size`].post;
  assert.match(spec.summary, /live PTY is unchanged/);
  assert.match(spec.summary, /List reports the opening dimensions/);
  await out.stop();
});

test('public terminal words qualify close and macOS recovery across the site', { timeout: 60000 }, async (t) => {
  const h = await setup(t);
  const api = await h.ok('GET', '/openapi.json');
  const guide = await h.ok('GET', '/llms.txt');
  const close = api.paths[`${root}/{id}`].delete.summary;
  assert.ok(guide.includes(close));
  // Site r12 cut round: the landing page, index.md and llms.txt dropped the terminal sentences, and the operation
  // description dropped its retry promise. The README, claims and scorecard keep the qualified close. The generated
  // reference copies (in docs/generated/ since CUT-G5) keep the macOS sentence only.
  for (const path of ['README.md', 'docs/CLAIMS.md', 'docs/SUPERIORITY.md', 'docs/generated/openapi.json', 'docs/generated/cortex-host.llms.txt']) {
    const source = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
    assert.match(source, /on macOS, a background job can outlive (?:a|its) supervisor/i, path);
    if (!path.startsWith('docs/generated/')) assert.match(source, /cleanup cannot be confirmed/i, path);
  }
});
