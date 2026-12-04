// Shared process plumbing for adapters that drive a vendor's own CLI.
import { spawn, execFile } from 'node:child_process';
import { which } from '../util.js';

/** Probe an installed CLI for its banner and exit status. Return null if it is missing. */
export function cliVersion(bin, args = ['--version']) {
  const path = which(bin);
  if (!path) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(path, args, { timeout: 8000 }, (err, stdout, stderr) => {
      const line = String(stdout || stderr || '').trim().split('\n')[0] || '';
      resolve({ path, version: line.slice(0, 80) || 'installed', ok: !err });
    });
  });
}

/** Spawn a CLI in a folder and keep the last lines of stderr for error messages. */
export function start(bin, args, { cwd, env } = {}) {
  const path = which(bin);
  if (!path) {
    const err = new Error(`"${bin}" is not installed on this machine.`);
    err.code = 'agent_not_installed'; err.fix = `Install ${bin} and make sure it runs from a terminal, then try again.`;
    throw err;
  }
  const grouped = process.platform !== 'win32';
  const child = spawn(path, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: grouped });
  child.cortexProcessGroup = grouped;
  child.stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { child.stderrTail = (child.stderrTail + chunk).slice(-1500); });
  child.stdin.on('error', () => { /* the agent exited; the exit handler reports it */ });
  return child;
}

// Darwin can return EPERM for unreaped zombies. Inspect the whole group because the
// leader's exit alone tells us nothing about descendants.
function darwinGroupExited(pid, signal) {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-ax', '-o', 'pgid=', '-o', 'stat='], { timeout: 1000, signal }, (error, stdout) => {
      if (error || !stdout.trim()) return resolve(false);
      resolve(stdout.trim().split('\n').every((line) => {
        const row = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
        return row && (Number(row[1]) !== pid || row[2].startsWith('Z'));
      }));
    });
  });
}

// Tests replace groupExited to model a Darwin group that ps still lists; the host never changes it.
export const procHooks = { groupExited: darwinGroupExited };

/** Wait for the agent process group to stop before a caller removes its working folder. */
export function stopChild(child, { graceful = false, platform = process.platform, groupKill = process.kill,
  pidKill = process.kill, groupExited = procHooks.groupExited } = {}) {
  if (!child?.pid) return;
  const grouped = child.cortexProcessGroup && platform !== 'win32';
  const darwinGroup = grouped && platform === 'darwin';
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  // A process ID is not reused while a process group with that ID exists. Once the leader has exited, a live
  // process with its number (or EPERM for it) means the group has ended, so the number is no longer the agent's.
  // Checked before every group signal, including after an asynchronous inspection (HARDEN-U codex r1 F3).
  const reused = () => {
    if (!grouped || !exited()) return false;
    try {
      pidKill(child.pid, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  };
  if (reused()) return;
  let permissionError;
  const signal = (name) => {
    if (reused()) return false;
    try {
      if (grouped) groupKill(-child.pid, name);
      else child.kill(name);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      if (!darwinGroup || error.code !== 'EPERM') throw error;
      permissionError = error;
      return null;
    }
  };
  const probe = () => grouped ? signal(0) : !exited();
  if (probe() === false) return;
  return new Promise((resolve, reject) => {
    let finished = false, inspecting = false;
    const inspection = new AbortController();
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(kill);
      clearTimeout(deadline);
      clearInterval(check);
      child.off('exit', checkGroup);
      inspection.abort();
      error ? reject(error) : resolve();
    };
    const checkGroup = async () => {
      if (finished || inspecting || (permissionError && !exited())) return;
      try {
        const state = probe();
        if (state === false) return finish();
        if (state !== null || !exited()) return;
        inspecting = true;
        if (await groupExited(child.pid, inspection.signal) && !finished && probe() !== true) finish();
      } catch (error) {
        finish(error);
      } finally { inspecting = false; }
    };
    const check = setInterval(checkGroup, darwinGroup ? 200 : 40);
    const kill = setTimeout(() => { try { signal('SIGKILL'); } catch (error) { finish(error); } }, 1500);
    // The deadline always reports agent_stop_failed with its fix; a macOS EPERM seen on the way is kept as the cause.
    const deadline = setTimeout(() => finish(Object.assign(new Error('The agent process group did not exit.', permissionError ? { cause: permissionError } : undefined), {
      code: 'agent_stop_failed',
      fix: 'A process from the earlier agent run is still running in its process group. End that process, then send the message again.',
    })), 5000);
    child.once('exit', checkGroup);
    // An exited leader cannot read its input, so the rest of its group gets SIGTERM.
    if (graceful && !exited()) child.stdin.end();
    else {
      try { signal('SIGTERM'); } catch (error) { finish(error); }
    }
    if (permissionError && exited()) void checkGroup();
  });
}

// A disconnected transport may still have a live process group. Retain its child
// until a stop succeeds, and share an in-progress stop with concurrent callers.
export function retryableStop(options) {
  let child, pending;
  return (proc) => {
    if (proc) child = proc;
    if (!child || pending) return pending;
    pending = Promise.resolve().then(() => stopChild(child, options)).then(() => {
      child = null;
    }).finally(() => { pending = null; });
    pending.catch(() => {}); // A transport event can initiate the stop.
    return pending;
  };
}

/** Classify a tool name into the kinds the approval rules understand. */
export function kindOf(name = '') {
  const n = name.toLowerCase();
  if (/(write|edit|patch|create|delete|move|rename|notebook)/.test(n)) return 'edit';
  if (/(bash|shell|exec|command|terminal|run)/.test(n)) return 'execute';
  if (/(fetch|web|http|browser|search_web)/.test(n)) return 'fetch';
  if (/(read|glob|grep|list|search|ls|find|think)/.test(n)) return 'read';
  return 'other';
}

/** A one-line human title for a tool call. */
export function titleOf(name, input = {}) {
  const v = input.command || input.file_path || input.path || input.pattern || input.url || input.query || input.description;
  return v ? `${name}: ${String(v).split('\n')[0].slice(0, 160)}` : name;
}
