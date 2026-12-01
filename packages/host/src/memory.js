import { spawn } from 'node:child_process';
import { accessSync, closeSync, constants, fchmodSync, fsyncSync, lstatSync, openSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { memoryDirectory, stageTranscript } from './memory-transcript.js';
import { ApiError } from './util.js';

const VERSION_TTL = 5000;
const VERSION = /^(?:cortex-os )?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const INTENT = '.capture-pending';
const cliPath = () => (process.env.PATH || '').split(delimiter).filter(isAbsolute);

function findCli(path) {
  for (const dir of path) {
    const file = join(dir, 'cortex-os');
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch { /* keep looking */ }
  }
  return null;
}

const captureFailed = () => new ApiError(502, 'memory_capture_failed', 'The Cortex OS capture command did not complete successfully.',
  'Check the Cortex OS review queue for proposals before trying again.');
const uncertain = () => new ApiError(409, 'memory_capture_uncertain', 'An earlier memory capture may have been interrupted.',
  'Check that the earlier capture has stopped and inspect the Cortex OS review queue. Then remove memory-out/.capture-pending under the host home before retrying.');

function checkIntent(dir) {
  dir.assertCurrent();
  try { lstatSync(dir.at(INTENT)); }
  catch (err) { if (err.code === 'ENOENT') return; throw err; }
  throw uncertain();
}

function reserve(dir) {
  dir.assertCurrent();
  let fd;
  try { fd = openSync(dir.at(INTENT), 'wx', 0o600); }
  catch (err) { if (err.code === 'EEXIST') throw uncertain(); throw err; }
  try {
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    fsyncSync(dir.fd);
  } finally {
    closeSync(fd);
  }
}

function clearIntent(dir) {
  dir.assertCurrent();
  unlinkSync(dir.at(INTENT));
  fsyncSync(dir.fd);
}

export class Memory {
  #capture = false;
  #stop = new AbortController();
  #version = null;
  #versionPending = null;

  constructor(hub) {
    this.hub = hub;
    hub.once('shutdown', () => this.#stop.abort());
  }

  #run(file, args, { home, path, timeout, maxBytes, signal = this.#stop.signal }) {
    signal.throwIfAborted();
    return new Promise((resolve) => {
      // The local CLI needs the account home and the tool search path. Never pass
      // through host credentials, provider keys or interpreter startup options.
      const child = spawn(file, args, {
        cwd: home, env: { HOME: home, PATH: path.join(delimiter), LANG: 'C' },
        detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const output = [];
      let bytes = 0, stopped = false;
      const stop = () => {
        stopped = true;
        if (!child.pid) return;
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (err) { if (err.code !== 'ESRCH') child.kill('SIGKILL'); }
      };
      signal.addEventListener('abort', stop, { once: true });
      const timer = setTimeout(stop, timeout);
      child.on('error', stop);
      const collect = (chunk) => {
        bytes += chunk.length;
        if (bytes > maxBytes && !stopped) stop();
        return !stopped;
      };
      child.stdout.on('data', (chunk) => { if (collect(chunk)) output.push(chunk); });
      child.stderr.on('data', collect);
      child.once('close', (code, exitSignal) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        resolve({
          success: !stopped && code === 0,
          settled: !child.pid || (!stopped && code !== null && !exitSignal),
          stdout: Buffer.concat(output).toString('utf8'),
        });
      });
    });
  }

  status() {
    if (this.#versionPending) return this.#versionPending;
    if (this.#version?.expires > Date.now()) return this.#version.value;
    this.#versionPending = this.#probe().then((value) => {
      this.#version = { value, expires: Date.now() + VERSION_TTL };
      return value;
    }).finally(() => { this.#versionPending = null; });
    return this.#versionPending;
  }

  async #probe() {
    const path = cliPath();
    const cli = findCli(path);
    if (!cli) return { available: false, version: null };
    let version = null;
    try {
      const result = await this.#run(cli, ['--version'], { home: homedir(), path, timeout: 8000, maxBytes: 4096 });
      const line = result.stdout.trim();
      if (result.success && line.length <= 80 && VERSION.test(line)) version = line;
    } catch { /* Availability is based on PATH, independently of the probe. */ }
    return { available: true, version };
  }

  #requireFinishedTurn(session) {
    if (session.state === 'running' || session.state === 'waiting' || this.hub.checkpoints.active.has(session)) {
      throw new ApiError(409, 'session_busy', 'The session has a turn in progress.',
        'Wait until the turn finishes, then call memory.propose again.');
    }
  }

  async propose(id, recheck, requestSignal) {
    const signal = requestSignal ? AbortSignal.any([this.#stop.signal, requestSignal]) : this.#stop.signal;
    const session = this.hub.must(id);
    this.#requireFinishedTurn(session);
    if (this.#capture) {
      throw new ApiError(409, 'memory_capture_in_progress', 'A memory proposal is already in progress on this host.',
        'Wait for the current proposal to finish.');
    }
    const path = cliPath();
    const cli = findCli(path);
    if (!cli) {
      throw new ApiError(409, 'cortex_os_missing', 'cortex-os was not found on this host’s PATH.',
        'Install the CLI from the Cortex OS source checkout at https://github.com/cortex-onl/cortex-os and put cortex-os on the host’s PATH.');
    }

    if (signal.aborted) throw captureFailed();
    this.#capture = true;
    let dir, staged, reserved = false, settled = true;
    try {
      let home, file;
      try {
        const location = memoryDirectory(this.hub.store, session.id, homedir());
        ({ dir, home } = location);
        checkIntent(dir);
        staged = await stageTranscript(dir, location.hostHome, session.id, signal);
        recheck?.();
        this.#requireFinishedTurn(session);
        signal.throwIfAborted();
        reserve(dir);
        reserved = true;
        file = staged.publish();
      } catch (err) {
        if (err instanceof ApiError) throw err;
        if (signal.aborted) throw captureFailed();
        throw new ApiError(409, 'memory_transcript_unavailable', 'The host could not save the memory transcript inside the account home folder.',
          'Use a writable host home inside the account home folder with private directories and a regular session log.');
      }

      // The durable intent survives host death between starting the CLI and
      // learning how it exited. A killed or timed-out command leaves it in place.
      settled = false;
      const result = await this.#run(cli, ['capture', '--transcript', file, '--format', 'jsonl'],
        { home, path, timeout: 60_000, maxBytes: 1_000_000, signal });
      settled = result.settled;
      if (!result.success) throw captureFailed();
      const candidates = result.stdout.split(/\r?\n/).filter((line) => line.trim());
      const summary = candidates.pop() ?? null;
      return { candidates, summary };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw captureFailed();
    } finally {
      try {
        if (reserved && settled) clearIntent(dir);
      } catch {
        throw captureFailed();
      } finally {
        staged?.remove();
        dir?.close();
        this.#capture = false;
      }
    }
  }
}
