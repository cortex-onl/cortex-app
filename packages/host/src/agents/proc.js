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

/** Wait for the direct child to exit before a caller removes its working folder. */
export function stopChild(child, { graceful = false } = {}) {
  if (!child?.pid) return;
  const grouped = child.cortexProcessGroup && process.platform !== 'win32';
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  // macOS answers EPERM, not ESRCH, for a group whose members have all exited but are not yet reaped. Once
  // the direct child has exited, such a group holds nothing that can still run.
  const gone = (error) => error.code === 'ESRCH' || (error.code === 'EPERM' && exited());
  const alive = () => {
    if (!grouped) return !exited();
    try { process.kill(-child.pid, 0); return true; }
    catch (error) { if (gone(error)) return false; throw error; }
  };
  if (!alive()) return;
  const signal = (name) => {
    try {
      if (grouped) process.kill(-child.pid, name);
      else child.kill(name);
    } catch (error) {
      if (!gone(error)) throw error;
    }
  };
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(kill);
      clearTimeout(deadline);
      clearInterval(check);
      child.off('exit', onExit);
      error ? reject(error) : resolve();
    };
    const stopped = () => {
      try { return !alive(); }
      catch (error) { finish(error); return false; }
    };
    const onExit = () => { if (stopped()) finish(); };
    const check = setInterval(() => { if (stopped()) finish(); }, 40);
    const kill = setTimeout(() => { try { signal('SIGKILL'); } catch (error) { finish(error); } }, 1500);
    const deadline = setTimeout(() => finish(new Error('The agent process group did not exit.')), 5000);
    child.once('exit', onExit);
    if (graceful) child.stdin.end();
    else {
      try { signal('SIGTERM'); } catch (error) { finish(error); }
    }
  });
}

// A disconnected transport may still have a live process group. Retain its child
// until a stop succeeds, and share an in-progress stop with concurrent callers.
export function retryableStop() {
  let child, pending;
  return (proc) => {
    if (proc) child = proc;
    if (!child || pending) return pending;
    pending = Promise.resolve().then(() => stopChild(child)).then(() => {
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
