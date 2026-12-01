import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS } from '../src/agents/acp.js';
import { createHost } from '../src/server.js';

const root = '/v1/terminals';
const routes = [
  ['open', 'POST', root], ['list', 'GET', root], ['write', 'POST', root + '/{id}/input'],
  ['output', 'GET', root + '/{id}/output'], ['resize', 'POST', root + '/{id}/size'], ['close', 'DELETE', root + '/{id}'],
];

async function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'cortex-terminal-'));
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
  const stop = () => new Promise((resolve, reject) => host.server.close((err) => err ? reject(err) : resolve()));
  t.after(async () => {
    if (host.server.listening) {
      host.server.closeAllConnections();
      await stop();
    }
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  await once(host.server, 'listening');
  const port = host.server.address().port;
  assert.ok(port > 7700);
  const base = `http://127.0.0.1:${port}`;
  const request = (method, path, body, token = host.token) => fetch(base + path, {
    method, signal: AbortSignal.timeout(5000),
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
    async function pump() {
      const { value, done } = await reader.read();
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
        while (!pattern.test(output)) assert.ok(await pump(), `stream closed waiting for ${pattern}`);
        return output;
      },
      async ended() { while (await pump()) { /* wait for EOF */ } },
      stop: () => reader.cancel(),
    };
  }
  const open = (body = { cwd: project }, token) => ok('POST', root, body, token);
  const write = (id, data) => ok('POST', `${root}/${id}/input`, { data });
  const pair = (scopes) => ok('POST', '/v1/devices/pairings', scopes ? { scopes } : {});
  const claim = (code) => ok('POST', '/v1/pair', { code }, null);
  return { home, cwd, project, base, token: host.token, request, ok, refuse, stream, stop, open, write, pair, claim };
}

test('a terminal runs in its folder with a real TTY and streams live output', async (t) => {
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

test('terminal shells do not inherit host-only environment variables', async (t) => {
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

test('the default device lacks terminal scope on every terminal operation', async (t) => {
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
  for (let retry = 0; retry < 50; retry++) {
    try { process.kill(pid, 0); }
    catch (err) { if (err.code === 'ESRCH') return; throw err; }
    await delay(20);
  }
  assert.fail(`process ${pid} still exists after terminal teardown`);
}

test('closing a terminal ends its shell, foreground job and background job', async (t) => {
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

test('terminal requests refuse bad folders and oversized or invalid input', async (t) => {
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

test('session-linked terminal input and output stay out of every session log', async (t) => {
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

test('a caller folder with a symlink and dot-dot opens its physical directory', async (t) => {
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

test('a replaced session folder is refused before terminal startup', async (t) => {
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

test('terminal output replays exactly the latest 256 KiB and closes on revocation', async (t) => {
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

test('terminal output transports non-UTF-8 bytes without server replacement', async (t) => {
  const h = await setup(t);
  const { id } = await h.open();
  const live = await h.stream(id);
  // Markers appear only in output, never in the echo of the typed command.
  await h.write(id, "printf '\\377\\376byte%s\\n' sentinel\n");
  await live.until(/bytesentinel/);
  assert.notEqual(live.currentBytes().indexOf(Buffer.from([0xff, 0xfe])), -1);
  await live.stop();
});

test('terminal replay carries control state when its byte window starts inside a string', async (t) => {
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

test('terminal resize sets the PTY and records dimensions for future shells without input', async (t) => {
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

test('stopping the host ends open terminals and their output connections', async (t) => {
  const h = await setup(t);
  const { id, pid } = await h.open();
  const out = await h.stream(id);
  await h.write(id, 'sleep 1000 & echo child-$!\n');
  const text = await out.until(/child-\d+/);
  const child = Number(/child-(\d+)/.exec(text)[1]);
  await h.stop();
  await Promise.all([out.ended(), gone(pid), gone(child)]);
});

test('a missing script program refuses terminal open with a fix', async (t) => {
  const h = await setup(t);
  const path = process.env.PATH;
  process.env.PATH = h.project;
  try {
    await h.refuse(501, 'terminal_unavailable', 'POST', root, { cwd: h.project });
    assert.deepEqual(await h.ok('GET', root), { terminals: [] });
  } finally { process.env.PATH = path; }
});

test('terminal startup tries a later compatible launcher', async (t) => {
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

test('terminal startup refuses a shell that exits immediately', async (t) => {
  const h = await setup(t);
  const shell = process.env.SHELL;
  const dead = join(h.home, 'dead-shell');
  writeFileSync(dead, '#!/bin/sh\nexit 17\n');
  chmodSync(dead, 0o755);
  process.env.SHELL = dead;
  try {
    await h.refuse(501, 'terminal_unavailable', 'POST', root, { cwd: h.project });
    assert.deepEqual(await h.ok('GET', root), { terminals: [] });
  } finally { process.env.SHELL = shell; }
});

test('terminal operations are documented over HTTP and callable from MCP and CLI where applicable', async (t) => {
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
  assert.equal(api.paths[root + '/{id}/output'].get.responses[200].content['text/event-stream'].schema.type, 'object');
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

test('the CLI accepts a literal terminal value beginning with two hyphens', async (t) => {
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
  assert.match(app, /Revoking this device invalidates only its device token/);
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
  assert.match(summary, /managed PTY process group/);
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

test('terminal replay keeps application cursor mode set before the retained window', async (t) => {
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

test('closing a terminal leaves a job that created its own session', { skip: setsidSkip }, async (t) => {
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
const sessionReap = process.platform === 'linux' ? false : 'the host finds a dead supervisor\'s session by id only on Linux';

test('killing the terminal supervisor still ends a normal background job', { skip: sessionReap }, async (t) => {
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
  assert.match(worker, /timeout: 1500/);
  assert.ok(supervisorStopMs >= 4 * 1500 + 80 + 80 + 250);
});

test('a killed host leaves its terminal supervisor to reap the PTY', async (t) => {
  const h = await setup(t);
  await h.stop();
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const port = new URL(h.base).port;
  const host = spawn(process.execPath, [cli, 'serve', '--port', port], {
    env: process.env, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = once(host, 'exit');
  try {
    await once(host.stdout, 'data', { signal: AbortSignal.timeout(5000) });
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
    await exited;
  }
});

test('the serve command waits for terminal teardown on SIGTERM', async (t) => {
  const h = await setup(t);
  await h.stop(); // Reuse the selected loopback port and the temporary host home.
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const port = new URL(h.base).port;
  const host = spawn(process.execPath, [cli, 'serve', '--port', port], {
    env: process.env, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = once(host, 'exit');
  try {
    await once(host.stdout, 'data', { signal: AbortSignal.timeout(5000) });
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
    await exited;
  }
});
