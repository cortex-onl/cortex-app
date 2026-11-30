import { execFile } from 'node:child_process';
import { accessSync, chmodSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ApiError, newId } from './util.js';

const exec = promisify(execFile);
const capturing = new WeakSet();

function findCli() {
  // Look only on PATH. The adapter lookup also looks in extra install directories.
  for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    const file = resolve(dir, 'cortex-os');
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch { /* keep looking */ }
  }
  return null;
}

function runCli(file, args, timeout, cwd) {
  const run = exec(file, args, { timeout, cwd, killSignal: 'SIGKILL', maxBuffer: 1_000_000 });
  run.child.stdin?.end();
  return run;
}

export async function memoryStatus() {
  const cli = findCli();
  if (!cli) return { available: false, version: null };
  try {
    const { stdout, stderr } = await runCli(cli, ['--version'], 8000, homedir());
    const version = (stdout.trim() || stderr.trim()).split(/\r?\n/)[0];
    return { available: true, version: version.slice(0, 80) || null };
  } catch {
    return { available: true, version: null };
  }
}

function* transcript(events) {
  const calls = new Map();
  const row = (role, content) => JSON.stringify({ type: role, message: { role, content } }) + '\n';
  for (const { seq, type, data } of events) {
    switch (type) {
      case 'turn.started':
        calls.clear();
        yield row('user', data.text);
        break;
      case 'message.completed':
        yield row('assistant', data.text);
        break;
      case 'tool.started': {
        // Adapter IDs can be reused on retries or in a later turn.
        const id = `toolu_${seq}`;
        calls.set(data.id, id);
        yield row('assistant', [{ type: 'tool_use', id, name: data.name, input: data.input ?? {} }]);
        break;
      }
      case 'tool.completed': {
        const id = calls.get(data.id);
        if (!id) break;
        calls.delete(data.id);
        const output = data.output ?? '';
        const content = typeof output === 'string' ? output : JSON.stringify(output);
        yield row('user', [{ type: 'tool_result', tool_use_id: id, content, is_error: data.status === 'failed' }]);
        break;
      }
    }
  }
}

function saveTranscript(store, id, home) {
  const hostHome = realpathSync(store.dir);
  const fromHome = relative(home, hostHome);
  if (fromHome === '..' || fromHome.startsWith(`..${sep}`) || isAbsolute(fromHome) || basename(id) !== id) {
    throw new Error('The transcript destination must be inside the account home folder.');
  }

  const dir = join(hostHome, 'memory-out');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error('memory-out must be a real directory.');
  chmodSync(dir, 0o700);

  const file = join(dir, `${id}.jsonl`);
  const tmp = join(dir, newId('.transcript'));
  const contents = [...transcript(store.readEvents(id, 0, Infinity))].join('');
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return file;
}

export async function proposeMemory(hub, id) {
  const session = hub.must(id);
  if (session.state === 'running' || session.state === 'waiting' || hub.checkpoints.active.has(session)) {
    throw new ApiError(409, 'session_busy', 'The session has a turn in progress.',
      'Wait until the turn finishes, then call memory.propose again.');
  }
  if (capturing.has(session)) {
    throw new ApiError(409, 'memory_capture_in_progress', 'A memory proposal is already in progress for this session.',
      'Wait for the current proposal to finish.');
  }
  const cli = findCli();
  if (!cli) {
    throw new ApiError(409, 'cortex_os_missing', 'cortex-os was not found on this host’s PATH.',
      'Install the CLI from the Cortex OS source checkout and put cortex-os on the host’s PATH.');
  }

  let home, file;
  try {
    home = realpathSync(homedir());
    // The busy check and the snapshot run together before another request can start a turn.
    file = saveTranscript(hub.store, session.id, home);
  } catch {
    throw new ApiError(409, 'memory_transcript_unavailable', 'The host could not save the memory transcript inside the account home folder.',
      'Use a writable host home inside the account home folder and a regular memory-out directory.');
  }
  capturing.add(session);
  try {
    const { stdout } = await runCli(cli, ['capture', '--transcript', file, '--format', 'jsonl'], 60_000, home);
    const candidates = stdout.split(/\r?\n/).filter((line) => line.trim());
    const summary = candidates.pop() ?? null;
    return { candidates, summary };
  } catch {
    throw new ApiError(502, 'memory_capture_failed', 'The Cortex OS capture command did not complete successfully.',
      'Check the Cortex OS review queue for proposals before trying again.');
  } finally {
    capturing.delete(session);
  }
}
