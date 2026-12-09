import { spawn } from 'node:child_process';
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, parse } from 'node:path';
import * as sea from 'node:sea';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ApiError, newId } from './util.js';
import { shellAlive, stopLauncherGroup, stopLinuxPty } from './terminal-processes.js';
import { TerminalReplay } from './terminal-replay.js';

const inputLimit = 64 * 1024;
const replayLimit = 256 * 1024;
const linux = process.platform === 'linux';
const mac = process.platform === 'darwin';
// Allow the worker to finish its bounded teardown before trying recovery.
export const supervisorStopMs = 8000;
const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
const macRelay = 'exec 3<&0; /bin/cat <&3 3<&- | { "$0" -q /dev/null /bin/sh -c "$1" 3<&-; s=$?; /usr/bin/pkill -P $$ -x cat 2>/dev/null; exit "$s"; }';
const unavailable = () => new ApiError(501, 'terminal_unavailable', 'The system script program could not start an interactive terminal.',
  'Use macOS with BSD script or Linux with util-linux script on PATH, then open a new terminal.');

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

const badCwd = () => new ApiError(422, 'terminal_bad_cwd', 'The terminal needs the same existing folder that the host checked.',
  'Send cwd as a folder path on this host, or send session_id for a session whose folder still exists.', 'cwd');

function checkDirectory(cwd, checked) {
  try {
    if (directoryIdentity(cwd) === checked) return;
  } catch { /* The folder was removed or became inaccessible. */ }
  throw badCwd();
}

function closeFailed(message, retry = true) {
  return new ApiError(409, 'terminal_close_failed', message, retry
    ? 'Retry terminals.close. If cleanup still cannot be verified, check the terminal jobs on the host.'
    : 'Check for remaining terminal jobs on the host. This host has no verified session to retry.', 'id');
}

async function terminate(terminal, requestStop) {
  const { child } = terminal;
  if (!child.pid) return; // spawn failed before there was a worker to stop
  if (!terminal.exited) {
    if (requestStop) child.kill('SIGTERM');
    const failed = await Promise.race([terminal.done, terminal.workerFailure.promise,
      delay(supervisorStopMs, undefined, { ref: false })]);
    if (failed && !terminal.exited) throw closeFailed('The terminal supervisor could not confirm cleanup.');
    if (!terminal.exited) await stopLauncherGroup(child);
    if (!terminal.exited) child.kill('SIGKILL');
    if (!terminal.exited) await Promise.race([terminal.done, delay(500)]);
  }
  if (!terminal.exited) throw closeFailed('Could not confirm that the terminal supervisor stopped.');
  if (child.exitCode === 0) return;
  if (!terminal.pty) throw closeFailed('Could not verify terminal cleanup after the supervisor stopped.', false);
  const failure = await stopLinuxPty(terminal.pty);
  if (failure) throw closeFailed(failure);
}

class Terminal {
  replay = Buffer.allocUnsafe(replayLimit);
  bytes = 0;
  startOffset = 0;
  replayState = new TerminalReplay();
  opened = false;
  state = 'open';
  workerClosing = false;
  listeners = new Set();
  exited = false;

  constructor(meta, child) {
    this.meta = meta;
    this.child = child;
    this.done = new Promise((resolve) => {
      child.once('exit', () => { this.exited = true; resolve(); });
      child.on('error', () => { if (!child.pid) resolve(); });
    });
    child.stdin.on('error', () => {}); // The PTY may exit while input is buffered.
    for (const pipe of child.stdio.slice(3)) pipe.on('error', () => {});
    child.stderr.resume();
  }

  start() {
    return new Promise((resolve, reject) => {
      let prefix = '';
      let waiting = true;
      const finish = (error) => {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timer);
        this.child.off('error', onError);
        if (error) {
          this.child.stdout.off('data', read);
          this.child.stdout.resume();
          reject(error);
        } else resolve();
      };
      const read = (chunk) => {
        if (this.shellPid) return this.append(chunk);
        prefix += chunk.toString('latin1');
        const newline = prefix.indexOf('\n');
        if (newline < 0 && prefix.length <= 1024) return;
        const marker = 'cortex-pty:';
        if (!prefix.startsWith(marker) || newline < 0 || newline > 1024) return finish(unavailable());
        let startup;
        try { startup = JSON.parse(prefix.slice(marker.length, newline)); }
        catch { return finish(unavailable()); }
        if (!startup || !Number.isInteger(startup.pid) || startup.pid < 2 || startup.pid > 0x7fffffff) return finish(unavailable());
        this.shellPid = startup.pid;
        this.pty = startup.pty;
        this.append(Buffer.from(prefix.slice(newline + 1), 'latin1'));
        prefix = '';
        // An interactive shell that has exited, including one its parent has not reaped, is a failed open.
        Promise.race([
          this.done.then(() => false),
          delay(350).then(() => shellAlive(this.shellPid)).catch(() => false),
        ]).then((alive) => finish(alive && !this.exited && !this.workerClosing ? undefined : unavailable()));
      };
      const onError = () => finish(unavailable());
      const timer = setTimeout(() => finish(unavailable()), 3000);
      this.child.stdout.on('data', read);
      this.child.once('error', onError);
      this.done.then(() => finish(this.child.exitCode === 72 ? badCwd() : unavailable()));
    });
  }

  append(chunk) {
    if (!chunk.length || this.state !== 'open') return;
    let keep = chunk;
    if (chunk.length >= replayLimit) {
      this.#consumeReplay(this.bytes);
      this.replayState.consume(chunk.subarray(0, chunk.length - replayLimit));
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
    const first = Math.min(count, replayLimit - this.startOffset);
    this.replayState.consume(this.replay.subarray(this.startOffset, this.startOffset + first));
    if (first < count) this.replayState.consume(this.replay.subarray(0, count - first));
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
      const state = this.replayState.state();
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
    let identity;
    try {
      if (!cwd || !statSync(cwd).isDirectory()) throw new Error();
      cwd = physicalPath(cwd);
      identity = directoryIdentity(cwd);
      if (workspace && workspace !== identity) throw new Error();
    } catch {
      throw badCwd();
    }
    const scripts = (linux || mac) ? systemScripts() : [];
    checkDirectory(cwd, identity);
    if (!scripts.length) throw unavailable();
    const candidate = process.env.SHELL;
    const shell = candidate && isAbsolute(candidate) && executable(candidate) ? candidate : '/bin/sh';
    const keepSession = linux
      ? `trap '' HUP INT QUIT TERM TSTP; (IFS= read -r word <&3 || :; IFS= read -r word <&4 || :) </dev/null >/dev/null 2>&1 & keeper=$!; trap - HUP INT QUIT TERM TSTP; exec 3>&- 4>&-; `
      : '';
    const marker = linux ? `printf 'cortex-pty:%s:%s\\n' "$$" "$keeper"` : `printf 'cortex-pty:%s\\n' "$$"`;
    const bootstrap = `test -t 0 && test -t 1 || exit 1; /bin/stty cols "$COLUMNS" rows "$LINES" || exit 1; ${keepSession}${marker}; export SHELL=${quote(shell)}; exec ${quote(shell)} -i`;
    for (const script of scripts) {
      // BSD script stops unless reading terminal settings from its input fails with ENOTTY, and Node's
      // pipes are sockets (EOPNOTSUPP). On macOS, cat relays input through a real pipe.
      const [program, args] = linux ? [script, ['-qfec', bootstrap, '/dev/null']]
        : ['/bin/sh', ['-c', macRelay, script, bootstrap]];
      checkDirectory(cwd, identity);
      const env = shellEnv(cols, rows);
      const child = spawn(process.execPath, terminalWorkerArgs({ program, args, identity, env }), {
        cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe', ...(linux ? ['pipe'] : [])], env,
      });
      const id = newId('term');
      const terminal = new Terminal({ id, cwd, shell, cols, rows, ...(session_id ? { session_id } : {}) }, child);
      this.#active.set(id, terminal);
      const workerClosing = () => {
        terminal.workerClosing = true;
        if (terminal.opened && terminal.state === 'open') this.#close(terminal, false).catch(() => {});
      };
      child.once('exit', workerClosing);
      child.stdio.at(-1).on('data', (chunk) => {
        for (const status of chunk.toString('ascii')) {
          if (status === 'C') workerClosing();
          else if (status === 'F') terminal.workerFailure?.resolve(true);
        }
      });
      try {
        await terminal.start();
        checkDirectory(cwd, identity);
      } catch (error) {
        // A failed launch never publishes a terminal ID or a close error.
        await this.#close(terminal).catch(() => {});
        this.#active.delete(id);
        for (const pipe of terminal.child.stdio.slice(3)) pipe.destroy();
        if (error.code === 'terminal_bad_cwd') throw error;
        checkDirectory(cwd, identity);
        continue;
      }
      if (this.#stopping) {
        await this.#close(terminal).catch(() => {});
        this.#active.delete(id);
        for (const pipe of terminal.child.stdio.slice(3)) pipe.destroy();
        throw new ApiError(503, 'terminal_stopping', 'The host is stopping.', 'Start the host again, then retry.');
      }
      terminal.opened = true;
      return { id, cwd, shell, pid: terminal.shellPid, cols, rows };
    }
    throw unavailable();
  }

  #must(id) {
    const terminal = this.#active.get(id);
    if (!terminal?.opened) {
      throw new ApiError(404, 'unknown_terminal', 'That terminal is not open.', 'Call terminals.list or terminals.open.', 'id');
    }
    return terminal;
  }

  #interactive(id) {
    const terminal = this.#must(id);
    if (terminal.state !== 'open' || terminal.exited) {
      if (terminal.failure) throw terminal.failure;
      throw new ApiError(409, 'terminal_closing', 'The terminal is closing.', 'Wait for terminals.close to finish, or call terminals.list to check its state.', 'id');
    }
    return terminal;
  }

  list() {
    return { terminals: [...this.#active.values()].filter((t) => t.opened)
      .map((t) => ({ ...t.meta, pid: t.shellPid, state: t.state,
        ...(t.failure ? { error: t.failure.toJSON().error } : {}) })) };
  }

  write({ id, data }) {
    const bytes = Buffer.byteLength(data);
    if (bytes > inputLimit) {
      throw new ApiError(413, 'terminal_input_too_large', 'Terminal input exceeds 64 KiB.', 'Send at most 65536 UTF-8 bytes per call.', 'data');
    }
    const { stdin } = this.#interactive(id).child;
    if (!stdin.writable || stdin.writableLength + bytes > replayLimit) {
      throw new ApiError(429, 'terminal_input_busy', 'The terminal is not keeping up with input.', 'Wait for the shell to read its pending input before retrying.');
    }
    if (bytes) stdin.write(data);
    return { written: bytes };
  }

  output(id) { return this.#interactive(id); }

  resize({ id, cols, rows }) {
    this.#interactive(id);
    this.#defaults = { cols, rows };
    return { cols, rows };
  }

  async close(id) {
    await this.#close(this.#must(id));
    return { closed: true };
  }

  #close(terminal, requestStop = true) {
    if (terminal.closing) return terminal.closing;
    terminal.state = 'closing';
    terminal.failure = null;
    terminal.finish();
    terminal.workerFailure = Promise.withResolvers();
    const closing = terminate(terminal, requestStop).then(() => {
      for (const pipe of terminal.child.stdio.slice(3)) pipe.destroy();
      this.#active.delete(terminal.meta.id);
    }).catch((error) => {
      terminal.state = 'close_failed';
      terminal.failure = error instanceof ApiError ? error : closeFailed('Could not verify terminal cleanup.');
      throw terminal.failure;
    }).finally(() => {
      terminal.closing = null;
      this.#closing.delete(closing);
    });
    terminal.closing = closing;
    this.#closing.add(closing);
    return closing;
  }

  supervisorPids() {
    const pids = [];
    for (const terminal of this.#active.values()) {
      const pid = terminal.child.pid;
      if (Number.isInteger(pid) && pid > 1) pids.push(pid);
    }
    return pids;
  }

  shutdown() {
    this.#stopping = true;
    for (const terminal of this.#active.values()) this.#close(terminal).catch(() => {});
    return Promise.allSettled(this.#closing);
  }
}
