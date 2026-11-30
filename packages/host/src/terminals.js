import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ApiError, newId } from './util.js';

const exec = promisify(execFile);
const inputLimit = 64 * 1024;
const replayLimit = 256 * 1024;
const linux = process.platform === 'linux';
const mac = process.platform === 'darwin';
const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
const macRelay = 'exec 3<&0; /bin/cat <&3 3<&- | { "$0" -q /dev/null /bin/sh -c "$1" 3<&-; s=$?; /usr/bin/pkill -P $$ -x cat 2>/dev/null; exit "$s"; }';
const unavailable = () => new ApiError(501, 'terminal_unavailable', 'The system script program could not start an interactive terminal.',
  'Use macOS with BSD script or Linux with util-linux script on PATH, then open a new terminal.');

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch { return false; }
}

function systemScript() {
  // Resolve before changing to the project directory. Ignore relative PATH entries.
  return (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).filter(isAbsolute)
    .map((dir) => join(dir, 'script')).find(executable);
}

function signal(pid, name) {
  try { process.kill(pid, name); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

async function terminalProcesses({ child, shellPid, exited }) {
  const fields = ['pid=', 'ppid=', 'pgid=', ...(linux ? ['sid='] : []), 'stat='];
  const { stdout } = await exec('/bin/ps', ['-ax', ...fields.flatMap((field) => ['-o', field])], {
    encoding: 'utf8', timeout: 1500, maxBuffer: 4 * 1024 * 1024,
  });
  const rows = stdout.trim().split('\n').map((line) => {
    const [pid, parent, group, ...rest] = line.trim().split(/\s+/);
    return { pid: Number(pid), parent: Number(parent), group: Number(group),
      session: linux ? Number(rest[0]) : null, zombie: rest.at(-1)?.startsWith('Z') };
  });
  const pids = new Set(shellPid ? [shellPid] : []);
  if (!exited) pids.add(child.pid);
  // Job control puts jobs in separate groups. On Linux, the PTY session also
  // identifies jobs that have been reparented after the shell exits.
  for (const row of rows) {
    if (shellPid && (row.session === shellPid || row.group === shellPid)) pids.add(row.pid);
  }
  for (let size = -1; size !== pids.size;) {
    size = pids.size;
    for (const row of rows) if (pids.has(row.parent)) pids.add(row.pid);
  }
  return rows.filter((row) => pids.has(row.pid) && !row.zombie);
}

async function terminate(terminal) {
  const { child } = terminal;
  if (!child.pid) return;
  try {
    // Stop jobs first so their parents can reap them. Keep script alive to reap the shell.
    for (const name of ['SIGTERM', 'SIGKILL']) {
      const rows = await terminalProcesses(terminal);
      const parents = new Map(rows.map(({ pid, parent }) => [pid, parent]));
      const wrappers = new Set([child.pid, terminal.shellPid]);
      // BSD script can have a separate PTY relay parenting the shell.
      for (let pid = parents.get(terminal.shellPid); parents.has(pid) && !wrappers.has(pid); pid = parents.get(pid)) {
        wrappers.add(pid);
      }
      const jobs = rows.filter(({ pid }) => !wrappers.has(pid));
      if (!jobs.length) break;
      const groups = new Set(rows.filter(({ pid }) => wrappers.has(pid)).map(({ group }) => group));
      const targets = new Set(jobs.map(({ pid, group }) => name === 'SIGKILL' && group > 1 && !groups.has(group) ? -group : pid));
      for (const target of targets) signal(target, name);
      await delay(60);
    }
  } finally {
    try {
      if (terminal.shellPid) {
        signal(-terminal.shellPid, 'SIGKILL');
        signal(terminal.shellPid, 'SIGKILL');
      }
    } finally {
      if (terminal.shellPid && !terminal.exited) await Promise.race([terminal.done, delay(250)]);
      if (!terminal.exited) {
        signal(-child.pid, 'SIGKILL');
        await Promise.race([terminal.done, delay(250)]);
      }
    }
  }
}

class Terminal {
  replay = Buffer.allocUnsafe(replayLimit);
  bytes = 0;
  offset = 0;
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
          finish();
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
    const keep = chunk.subarray(-replayLimit);
    const first = Math.min(keep.length, replayLimit - this.offset);
    keep.copy(this.replay, this.offset, 0, first);
    keep.copy(this.replay, 0, first);
    this.offset = (this.offset + keep.length) % replayLimit;
    this.bytes = Math.min(this.bytes + keep.length, replayLimit);
    for (const listener of this.listeners) listener(chunk);
  }

  follow(send, end) {
    const decoder = new StringDecoder('utf8');
    const listener = (chunk) => {
      const text = chunk ? decoder.write(chunk) : decoder.end();
      if (text) send(text);
      if (!chunk) end();
    };
    this.listeners.add(listener);
    if (this.bytes === replayLimit) {
      listener(this.replay.subarray(this.offset));
      if (this.offset) listener(this.replay.subarray(0, this.offset));
    } else if (this.bytes) {
      listener(this.replay.subarray(0, this.bytes));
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

  async open({ cwd, session_id, cols = this.#defaults.cols, rows = this.#defaults.rows }) {
    if (this.#stopping) throw new ApiError(503, 'terminal_stopping', 'The host is stopping.', 'Start the host again, then retry.');
    try {
      if (!cwd || !statSync(cwd).isDirectory()) throw new Error();
      cwd = resolve(cwd);
    } catch {
      throw new ApiError(422, 'terminal_bad_cwd', 'The terminal needs an existing folder.', 'Send cwd as a folder path on this host, or send session_id.', 'cwd');
    }
    const script = (linux || mac) && systemScript();
    if (!script) throw unavailable();
    const candidate = process.env.SHELL;
    const shell = candidate && isAbsolute(candidate) && executable(candidate) ? candidate : '/bin/sh';
    const bootstrap = `test -t 0 && test -t 1 || exit 1; printf 'cortex-pty:%s\\n' "$$"; export SHELL=${quote(shell)}; exec ${quote(shell)} -i`;
    // BSD script stops unless reading terminal settings from its input fails with ENOTTY, and Node's
    // pipes are sockets (EOPNOTSUPP). On macOS, cat relays input through a real pipe and is stopped
    // when script exits, so the host sees the terminal close.
    const [program, args] = linux ? [script, ['-qfec', bootstrap, '/dev/null']]
      : ['/bin/sh', ['-c', macRelay, script, bootstrap]];
    const child = spawn(program, args, { cwd, detached: true, env: {
      ...process.env, SHELL: '/bin/sh', TERM: 'xterm-256color', COLUMNS: String(cols), LINES: String(rows),
    } });
    const id = newId('term');
    const terminal = new Terminal({ id, cwd, shell, cols, rows, ...(session_id ? { session_id } : {}) }, child);
    this.#active.set(id, terminal);
    child.once('close', () => this.#close(terminal).catch(() => {}));
    try { await terminal.start(); }
    catch (error) {
      await this.#close(terminal).catch(() => {});
      throw error;
    }
    if (this.#stopping) throw new ApiError(503, 'terminal_stopping', 'The host is stopping.', 'Start the host again, then retry.');
    return { id, cwd, shell, pid: terminal.shellPid };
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
    Object.assign(this.#must(id).meta, { cols, rows });
    this.#defaults = { cols, rows };
    return { cols, rows };
  }

  async close(id) {
    await this.#close(this.#must(id));
    return { closed: true };
  }

  #close(terminal) {
    if (terminal.closing) return terminal.closing;
    this.#active.delete(terminal.meta.id);
    terminal.finish();
    const closing = terminate(terminal).finally(() => this.#closing.delete(closing));
    terminal.closing = closing;
    this.#closing.add(closing);
    return closing;
  }

  shutdown() {
    this.#stopping = true;
    for (const terminal of this.#active.values()) this.#close(terminal);
    return Promise.allSettled(this.#closing);
  }
}
