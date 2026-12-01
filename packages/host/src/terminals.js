import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, parse } from 'node:path';
import * as sea from 'node:sea';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ApiError, newId } from './util.js';

const exec = promisify(execFile);
const inputLimit = 64 * 1024;
const replayLimit = 256 * 1024;
const linux = process.platform === 'linux';
const mac = process.platform === 'darwin';
// stop() may run ps four times at 1.5s, then wait 80ms, 80ms and 250ms.
// SIGKILL inside that window leaves ordinary background jobs in the PTY session.
export const supervisorStopMs = 8000;
const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
const macRelay = 'exec 3<&0; /bin/cat <&3 3<&- | { "$0" -q /dev/null /bin/sh -c "$1" 3<&-; s=$?; /usr/bin/pkill -P $$ -x cat 2>/dev/null; exit "$s"; }';
const unavailable = () => new ApiError(501, 'terminal_unavailable', 'The system script program could not start an interactive terminal.',
  'Use macOS with BSD script or Linux with util-linux script on PATH, then open a new terminal.');

function running(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function signal(pid, name) {
  try { process.kill(pid, name); return true; }
  catch (error) { return error.code === 'ESRCH'; }
}

let ownSession = 0;
async function readSession(pid) {
  try {
    const { stdout } = await exec('/bin/ps', ['-o', 'sess=', '-p', String(pid)], { encoding: 'utf8', timeout: 1500 });
    const session = Number(stdout.trim());
    return Number.isInteger(session) && session > 1 ? session : null;
  } catch { return null; }
}

async function hostSession() {
  if (!ownSession) ownSession = await readSession(process.pid) || 0;
  return ownSession;
}

async function sessionRows(sessionId) {
  const { stdout } = await exec('/bin/ps', ['-ax', '-o', 'pid=', '-o', 'sess=', '-o', 'pgid=', '-o', 'stat='], {
    encoding: 'utf8', timeout: 1500, maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim().split('\n').filter(Boolean).map((line) => {
    const [pid, session, group, stat] = line.trim().split(/\s+/);
    return { pid: Number(pid), session: Number(session), group: Number(group), zombie: stat?.startsWith('Z') };
  }).filter((row) => row.session === sessionId && row.pid > 1 && row.pid !== process.pid && !row.zombie);
}

// End processes that stayed in the terminal session after the supervisor died.
// A different session, including one created with setsid, is left alone.
async function reapSession(sessionId) {
  const own = await hostSession();
  if (!sessionId || !own || sessionId === own) return false;
  for (const name of ['SIGTERM', 'SIGKILL']) {
    let rows;
    try { rows = await sessionRows(sessionId); }
    catch { return false; }
    if (!rows.length) return true;
    const groups = new Set(rows.map((row) => row.group).filter((group) => group > 1));
    if (![...groups].every((group) => signal(-group, name))) return false;
    if (!rows.every((row) => signal(row.pid, name))) return false;
    await delay(80);
  }
  try { return (await sessionRows(sessionId)).length === 0; }
  catch { return false; }
}

export function terminalWorkerArgs(config, moduleUrl = import.meta.url) {
  const payload = Buffer.from(JSON.stringify(config)).toString('base64url');
  // Same guard as assets.js: fileURLToPath rejects the single-file loader scheme.
  if (sea.isSea() || moduleUrl.startsWith('cortex-sea:')) return ['--cortex-terminal-worker', payload];
  return [fileURLToPath(new URL('./terminal-worker.js', moduleUrl)), payload];
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch { return false; }
}

function systemScripts() {
  // Resolve before changing to the project directory. Ignore relative PATH entries.
  return (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).filter(isAbsolute)
    .map((dir) => join(dir, 'script')).filter((file, index, all) => executable(file) && all.indexOf(file) === index);
}

function directoryIdentity(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error('not a directory');
  return `${stat.dev}:${stat.ino}`;
}

function physicalPath(input) {
  const absolute = isAbsolute(input) ? input : `${process.cwd()}/${input}`;
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') current = dirname(current);
    else current = realpathSync(join(current, part));
  }
  return current;
}

function shellEnv(cols, rows) {
  const env = {};
  for (const name of ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, SHELL: '/bin/sh', TERM: 'xterm-256color', COLUMNS: String(cols), LINES: String(rows) };
}

function closeFailed(session) {
  return session
    ? new ApiError(409, 'terminal_close_failed', 'The terminal stopped but a process in its session is still running.',
      'Retry terminals.close if it is still listed. A job that created its own session is left alone.', 'id')
    : new ApiError(409, 'terminal_close_failed', 'The terminal supervisor did not stop.',
      'Retry terminals.close while the terminal is still listed.', 'id');
}

async function terminate(terminal) {
  const { child } = terminal;
  if (child.pid && !terminal.exited) {
    child.kill('SIGTERM');
    await Promise.race([terminal.done, delay(supervisorStopMs)]);
    if (!terminal.exited) child.kill('SIGKILL');
    await Promise.race([terminal.done, delay(500)]);
  }
  if (!terminal.exited) throw closeFailed(false);
  const forced = child.signalCode != null || child.exitCode !== 0;
  if (terminal.sessionId) {
    if (!await reapSession(terminal.sessionId)) throw closeFailed(true);
  } else if (forced) throw closeFailed(true);
}

function consumeControl(state, byte) {
  const char = String.fromCharCode(byte);
  const cancel = byte === 0x18 || byte === 0x1a;
  if (state.mode === 'osc' || state.mode === 'string' || state.mode.endsWith('-escape')) {
    if (cancel || byte === 0x9c || (state.mode.startsWith('osc') && byte === 7)
      || (state.mode.endsWith('-escape') && char === '\\')) state.mode = 'text';
    else if (byte === 0x1b) state.mode = state.mode.startsWith('osc') ? 'osc-escape' : 'string-escape';
    else if (state.mode.endsWith('-escape')) state.mode = state.mode.split('-')[0];
    return;
  }
  if (byte === 0x1b) { state.mode = 'escape'; return; }
  if (state.mode === 'escape' && char === '[') { state.mode = 'csi'; state.sequence = ''; return; }
  if (state.mode === 'escape' && char === ']') { state.mode = 'osc'; return; }
  if (state.mode === 'escape' && 'PX^_'.includes(char)) { state.mode = 'string'; return; }
  if (state.mode === 'escape' || state.mode === 'intermediate') {
    state.mode = byte >= 0x20 && byte <= 0x2f ? 'intermediate' : 'text';
    return;
  }
  if (state.mode === 'csi' || state.mode === 'csi-discard') {
    if (byte >= 0x40 && byte <= 0x7e || cancel) {
      if (state.mode === 'csi' && !cancel) noteCursor(state, char);
      state.mode = 'text';
    } else if (state.sequence.length >= 128) state.mode = 'csi-discard';
    else if (state.mode === 'csi') state.sequence += char;
  }
}

function noteCursor(state, command) {
  if ((command !== 'h' && command !== 'l') || !/^\?(?:\d+;)*\d+$/.test(state.sequence)) return;
  if (state.sequence.slice(1).split(';').includes('1')) state.applicationCursor = command === 'h';
}

class Terminal {
  replay = Buffer.allocUnsafe(replayLimit);
  bytes = 0;
  startOffset = 0;
  replayState = { mode: 'text', sequence: '', applicationCursor: false };
  sessionId = null;
  listeners = new Set();
  exited = false;

  constructor(meta, child) {
    this.meta = meta;
    this.child = child;
    this.done = new Promise((resolve) => child.once('close', resolve));
    child.once('exit', () => { this.exited = true; });
    child.stdin.on('error', () => {}); // The PTY may exit while input is buffered.
  }

  start() {
    // The quiet script dialects differ. This marker proves both sides are a TTY
    // and identifies the shell before it runs user code.
    return new Promise((resolve, reject) => {
      let prefix = '';
      const finish = (error) => {
        clearTimeout(timer);
        this.child.off('error', finish);
        if (error) {
          this.child.stdout.off('data', read);
          this.child.stdout.resume();
          reject(unavailable());
        } else resolve();
      };
      const read = (chunk) => {
        if (this.shellPid) return this.append(chunk);
        prefix += chunk.toString('latin1');
        const match = /^cortex-pty:([1-9]\d*)\r?\n/.exec(prefix);
        if (match) {
          const pid = Number(match[1]);
          if (pid < 2 || pid > 0x7fffffff || pid === process.pid || pid === this.child.pid) return finish(unavailable());
          this.shellPid = pid;
          this.append(Buffer.from(prefix.slice(match[0].length), 'latin1'));
          prefix = '';
          // The supervisor can take longer than the window to exit after the shell does (on macOS it
          // relays through cat and lists processes first), so also ask whether the shell is still there.
          Promise.race([this.done.then(() => false), delay(350).then(() => running(pid))])
            .then((alive) => finish(alive ? undefined : unavailable()));
        } else if (prefix.length > 1024 || prefix.includes('\n')) finish(unavailable());
      };
      const timer = setTimeout(() => finish(unavailable()), 3000);
      this.child.stdout.on('data', read);
      this.child.stderr.resume();
      this.child.once('error', finish);
      this.done.then(() => { if (!this.shellPid) finish(unavailable()); });
    });
  }

  append(chunk) {
    if (!chunk.length || this.closing) return;
    let keep = chunk;
    if (chunk.length >= replayLimit) {
      this.#consumeReplay(this.bytes);
      for (const byte of chunk.subarray(0, chunk.length - replayLimit)) consumeControl(this.replayState, byte);
      this.startOffset = 0;
      this.bytes = 0;
      keep = chunk.subarray(-replayLimit);
    } else {
      const drop = Math.max(0, this.bytes + chunk.length - replayLimit);
      this.#consumeReplay(drop);
    }
    const offset = (this.startOffset + this.bytes) % replayLimit;
    const first = Math.min(keep.length, replayLimit - offset);
    keep.copy(this.replay, offset, 0, first);
    keep.copy(this.replay, 0, first);
    this.bytes += keep.length;
    for (const listener of this.listeners) listener(chunk);
  }

  #consumeReplay(count) {
    for (let i = 0; i < count; i++) consumeControl(this.replayState, this.replay[(this.startOffset + i) % replayLimit]);
    this.startOffset = (this.startOffset + count) % replayLimit;
    this.bytes -= count;
  }

  follow(send, end) {
    const listener = (chunk) => {
      if (chunk?.length) send(chunk);
      if (!chunk) end();
    };
    this.listeners.add(listener);
    if (this.bytes) {
      const state = { ...this.replayState };
      const first = Math.min(this.bytes, replayLimit - this.startOffset);
      send(this.replay.subarray(this.startOffset, this.startOffset + first), state);
      if (first < this.bytes) send(this.replay.subarray(0, this.bytes - first));
    }
    return () => this.listeners.delete(listener);
  }

  finish() {
    for (const listener of this.listeners) listener();
    this.listeners.clear();
    this.replay = null;
    this.bytes = 0;
  }
}

export class Terminals {
  #active = new Map();
  #closing = new Set();
  #defaults = { cols: 80, rows: 24 };
  #stopping = false;

  async open({ cwd, session_id, workspace, cols = this.#defaults.cols, rows = this.#defaults.rows }) {
    if (this.#stopping) throw new ApiError(503, 'terminal_stopping', 'The host is stopping.', 'Start the host again, then retry.');
    try {
      if (!cwd || !statSync(cwd).isDirectory()) throw new Error();
      cwd = physicalPath(cwd);
      const identity = directoryIdentity(cwd);
      if (workspace && workspace !== identity) throw new Error();
    } catch {
      throw new ApiError(422, 'terminal_bad_cwd', 'The terminal needs an existing folder.', 'Send cwd as a folder path on this host, or send session_id.', 'cwd');
    }
    const scripts = (linux || mac) ? systemScripts() : [];
    if (!scripts.length) throw unavailable();
    const candidate = process.env.SHELL;
    const shell = candidate && isAbsolute(candidate) && executable(candidate) ? candidate : '/bin/sh';
    const bootstrap = `test -t 0 && test -t 1 || exit 1; /bin/stty cols "$COLUMNS" rows "$LINES" || exit 1; printf 'cortex-pty:%s\\n' "$$"; export SHELL=${quote(shell)}; exec ${quote(shell)} -i`;
    for (const script of scripts) {
      // BSD script stops unless reading terminal settings from its input fails with ENOTTY, and Node's
      // pipes are sockets (EOPNOTSUPP). On macOS, cat relays input through a real pipe.
      const [program, args] = linux ? [script, ['-qfec', bootstrap, '/dev/null']]
        : ['/bin/sh', ['-c', macRelay, script, bootstrap]];
      const child = spawn(process.execPath, terminalWorkerArgs({
        program, args, identity: directoryIdentity(cwd), env: shellEnv(cols, rows),
      }), {
        cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: shellEnv(cols, rows),
      });
      const id = newId('term');
      const terminal = new Terminal({ id, cwd, shell, cols, rows, ...(session_id ? { session_id } : {}) }, child);
      this.#active.set(id, terminal);
      child.once('close', () => this.#ended(terminal));
      try {
        await terminal.start();
        terminal.sessionId = await readSession(terminal.shellPid);
        if (terminal.sessionId && terminal.sessionId === await hostSession()) terminal.sessionId = null;
        if (this.#stopping) {
          await this.#close(terminal);
          throw new ApiError(503, 'terminal_stopping', 'The host is stopping.', 'Start the host again, then retry.');
        }
        return { id, cwd, shell, pid: terminal.shellPid, cols, rows };
      } catch (error) {
        await this.#close(terminal);
        if (error instanceof ApiError && error.code === 'terminal_stopping') throw error;
      }
    }
    throw unavailable();
  }

  #must(id) {
    const terminal = this.#active.get(id);
    if (!terminal || !terminal.shellPid || terminal.exited) {
      throw new ApiError(404, 'unknown_terminal', 'That terminal is not open.', 'Call terminals.list for open terminals or terminals.open to start one.', 'id');
    }
    return terminal;
  }

  list() {
    return { terminals: [...this.#active.values()].filter((t) => t.shellPid && !t.exited)
      .map((t) => ({ ...t.meta, pid: t.shellPid })) };
  }

  write({ id, data }) {
    const bytes = Buffer.byteLength(data);
    if (bytes > inputLimit) {
      throw new ApiError(413, 'terminal_input_too_large', 'Terminal input exceeds 64 KiB.', 'Send at most 65536 UTF-8 bytes per call.', 'data');
    }
    const { stdin } = this.#must(id).child;
    if (!stdin.writable || stdin.writableLength + bytes > replayLimit) {
      throw new ApiError(429, 'terminal_input_busy', 'The terminal is not keeping up with input.', 'Wait for the shell to read its pending input before retrying.');
    }
    if (bytes) stdin.write(data);
    return { written: bytes };
  }

  output(id) { return this.#must(id); }

  resize({ id, cols, rows }) {
    this.#must(id);
    this.#defaults = { cols, rows };
    return { cols, rows };
  }

  async close(id) {
    await this.#close(this.#must(id));
    return { closed: true };
  }

  #close(terminal) {
    if (terminal.closing) return terminal.closing;
    terminal.finish();
    const closing = terminate(terminal).then(() => {
      this.#active.delete(terminal.meta.id);
    }).finally(() => this.#closing.delete(closing));
    terminal.closing = closing;
    this.#closing.add(closing);
    return closing;
  }

  #ended(terminal) {
    if (terminal.closing) return;
    const closing = (async () => {
      if (terminal.sessionId) await reapSession(terminal.sessionId);
      this.#active.delete(terminal.meta.id);
      terminal.finish();
    })().finally(() => this.#closing.delete(closing));
    terminal.closing = closing;
    this.#closing.add(closing);
  }

  shutdown() {
    this.#stopping = true;
    for (const terminal of this.#active.values()) this.#close(terminal);
    return Promise.allSettled(this.#closing);
  }
}
