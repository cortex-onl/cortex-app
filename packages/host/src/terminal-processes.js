// The Linux PTY session witness is a shell built-in blocked on two pipes. It
// stays in the session while either the worker or the host can clean it up.
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const validPid = (pid) => Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
const sameProcess = (row, saved) => row && row.pid === saved?.pid && row.started === saved.started;
const live = (row) => row && !row.zombie;
const unverifiedSession = new Error('Could not confirm the original PTY session.');

function signal(pid, name) {
  try { process.kill(pid, name); }
  catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error; }
  // Check for remaining live processes independently. BSD may return EPERM
  // when a group contains only exited, unreaped children.
}

async function until(check, ms) {
  const end = Date.now() + ms;
  do {
    if (await check()) return true;
    await delay(25);
  } while (Date.now() < end);
  return false;
}

// A shell the launcher has not reaped is still visible to kill(pid, 0). State Z or X is dead.
export async function shellAlive(pid) {
  if (!validPid(pid)) return false;
  let signaled = false;
  try {
    process.kill(pid, 0);
    signaled = true;
  } catch (error) {
    if (error.code !== 'EPERM') return false;
    signaled = true;
  }
  if (process.platform === 'linux') {
    try {
      const row = linuxProcess(pid);
      return !!row && !row.zombie;
    } catch {
      return false;
    }
  }
  if (process.platform === 'darwin') return darwinShellAlive(pid);
  return signaled;
}

// kill(pid, 0) also reaches an unreaped zombie, so on macOS only ps can confirm a live shell. A ps that times out
// is tried once more; if that one also times out, the shell is not confirmed and the open is refused.
export async function darwinShellAlive(pid, run = exec) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { stdout } = await run('/bin/ps', ['-o', 'stat=', '-p', String(pid)], {
        encoding: 'utf8', timeout: 1000, maxBuffer: 1024, env: { LC_ALL: 'C' },
      });
      const state = String(stdout).trim();
      return !!state && !/^[ZX]/.test(state);
    } catch (error) {
      if (!error?.killed) return false;
    }
  }
  return false;
}

export function linuxProcess(pid) {
  if (!validPid(pid)) return null;
  let stat;
  try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
  // comm can contain spaces and parentheses. Field 22 is the start tick.
  const [state, parent, group, session, ...rest] = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  if (!/^\d+$/.test(rest[15] ?? '')) throw new Error('Could not read process identity.');
  return { pid, parent: Number(parent), group: Number(group), session: Number(session),
    started: rest[15], zombie: state === 'Z' || state === 'X' };
}

export function captureLinuxPty(launcherPid, shellPid, keeperPid) {
  const launcher = linuxProcess(launcherPid);
  const shell = linuxProcess(shellPid);
  const keeper = linuxProcess(keeperPid);
  if (!live(launcher) || launcher.parent !== process.pid || launcher.session !== launcherPid
    || !live(shell) || shell.parent !== launcherPid || shell.session !== shellPid
    || !live(keeper) || keeper.parent !== shellPid || keeper.session !== shellPid) return null;
  return { launcher, shell, keeper };
}

function requireKeeper(pty) {
  const row = linuxProcess(pty.keeper.pid);
  if (!live(row) || !sameProcess(row, pty.keeper) || row.session !== pty.shell.session) {
    throw unverifiedSession;
  }
}

function sessionMembers(pty) {
  requireKeeper(pty);
  const rows = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const row = linuxProcess(Number(entry));
    if (live(row) && row.session === pty.shell.session && row.pid !== pty.keeper.pid) rows.push(row);
  }
  requireKeeper(pty);
  return rows;
}

function signalSessionMember(pty, target, name) {
  requireKeeper(pty);
  const row = linuxProcess(target.pid);
  if (live(row) && sameProcess(row, target) && row.session === pty.shell.session) {
    requireKeeper(pty);
    signal(row.pid, name);
  }
}

function exactLive(target) {
  const row = linuxProcess(target.pid);
  return live(row) && sameProcess(row, target);
}

export async function stopLinuxPty(pty) {
  try {
    // Keep the shell and launcher around to reap their children where possible.
    const jobs = () => sessionMembers(pty).filter(({ pid }) => pid !== pty.shell.pid);
    if (!pty.releasing) {
      for (const [name, ms] of [['SIGTERM', 100], ['SIGKILL', 600]]) {
        for (const row of jobs()) signalSessionMember(pty, row, name);
        if (await until(() => jobs().length === 0, ms)) break;
      }
      if (jobs().length) return 'Could not confirm cleanup because a job is still in the PTY session.';
      signalSessionMember(pty, pty.shell, 'SIGKILL');
      if (!await until(() => sessionMembers(pty).length === 0, 600)) return 'Could not confirm that the PTY session stopped.';
      const launcherGone = () => !exactLive(pty.launcher);
      if (!await until(launcherGone, 100)) {
        if (exactLive(pty.launcher)) signal(pty.launcher.pid, 'SIGKILL');
        if (!await until(launcherGone, 600)) return 'Could not confirm that the PTY launcher stopped.';
      }
      signalSessionMember(pty, pty.keeper, 'SIGKILL');
      pty.releasing = true;
    }
    if (await until(() => !exactLive(pty.keeper), 600)) return null;
    return 'Could not confirm that the PTY session keeper stopped.';
  } catch (error) {
    return error === unverifiedSession ? error.message : 'Could not confirm cleanup because terminal processes could not be inspected.';
  }
}

async function psProcesses(end = Date.now() + 1500, selection = ['-ax']) {
  if (Date.now() >= end) throw new Error('Timed out verifying terminal processes.');
  const { stdout } = await exec('/bin/ps', [...selection, '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'tty=', '-o', 'lstart='], {
    encoding: 'utf8', timeout: Math.min(1500, Math.max(1, end - Date.now())), maxBuffer: 4 * 1024 * 1024, env: { LC_ALL: 'C' },
  });
  const rows = new Map();
  for (const line of stdout.trim().split('\n')) {
    const [pid, parent, group, state, tty, ...started] = line.trim().split(/\s+/);
    if (validPid(Number(pid)) && started.length) {
      rows.set(Number(pid), { pid: Number(pid), parent: Number(parent), group: Number(group),
        tty, started: started.join(' '), zombie: /^[ZX]/.test(state), stopped: state.startsWith('T') });
    }
  }
  return rows;
}

export async function stopLauncherGroup(worker) {
  if (process.platform === 'win32' || !validPid(worker.pid)) return;
  try {
    if (!worker.kill('SIGSTOP')) return;
    const end = Date.now() + 1500;
    // Confirm SIGSTOP took effect before listing children. The stopped worker cannot
    // reap a listed launcher, so that launcher's PID remains reserved through the signal.
    let stopped;
    while (!stopped) {
      const row = (await psProcesses(end, ['-p', String(worker.pid)])).get(worker.pid);
      if (row?.parent !== process.pid || row.zombie) return;
      if (row.stopped) stopped = row;
      else await delay(25);
    }
    const rows = await psProcesses(end);
    const row = rows.get(worker.pid);
    if (worker.exitCode !== null || worker.signalCode !== null || !sameProcess(row, stopped)
      || row.parent !== process.pid || !row.stopped) return;
    const launcher = [...rows.values()].find(({ pid, parent, group }) => parent === worker.pid && group === pid);
    if (launcher) signal(-launcher.pid, 'SIGKILL');
  } catch { /* Teardown still kills the worker if its launcher group cannot be reached. */ }
}

function inTree(row, root, rows) {
  for (let depth = 0; row && row.pid > 1 && depth < rows.size; depth++) {
    if (row.pid === root.pid || row.group === root.pid) return true;
    row = rows.get(row.parent);
  }
  return false;
}

function macWrapper(pty, row) {
  return sameProcess(row, pty.wrappers.get(row.pid));
}

function macMembers(pty, rows) {
  const root = rows.get(pty.launcher.pid);
  // A shell descendant that created its own session has lost the controlling
  // terminal. Its ancestry alone is insufficient to treat it as a PTY job.
  const owned = sameProcess(root, pty.launcher) && root.parent === process.pid
    ? [...rows.values()].filter((row) => row.pid !== process.pid && inTree(row, root, rows)
      && (row.group === root.pid || row.tty === pty.shell.tty || macWrapper(pty, row)))
    : [];
  for (const row of owned) pty.known.set(row.pid, row);
  return owned.filter(live);
}

export async function captureMacPty(launcherPid, shellPid) {
  const rows = await psProcesses();
  const launcher = rows.get(launcherPid);
  const shell = rows.get(shellPid);
  if (!live(launcher) || launcher.parent !== process.pid || launcher.group !== launcherPid
    || !live(shell) || /^\?+$/.test(shell.tty) || !inTree(shell, launcher, rows)) return null;
  const wrappers = new Map([[launcher.pid, launcher], [shell.pid, shell]]);
  const pty = { launcher, shell, known: new Map(), wrappers };
  for (let row = rows.get(shell.parent); row && !wrappers.has(row.pid); row = rows.get(row.parent)) {
    wrappers.set(row.pid, row);
    if (!inTree(row, launcher, rows)) break;
  }
  macMembers(pty, rows);
  return pty;
}

export async function stopMacPty(pty) {
  if (!pty) return false;
  const end = Date.now() + 5500;
  const members = async () => macMembers(pty, await psProcesses(end));
  const send = async (target, name) => {
    if (Date.now() >= end) return;
    const current = (await members()).find(({ pid }) => pid === target.pid);
    if (sameProcess(current, target)) signal(target.pid, name);
  };
  const isJob = (row) => !macWrapper(pty, row) && row.group !== pty.launcher.pid;
  try {
    for (const name of ['SIGTERM', 'SIGKILL']) {
      for (const row of (await members()).filter(isJob)) await send(row, name);
      if (!name.endsWith('KILL')) await delay(80);
    }
    if (!await until(async () => !(await members()).some(isJob), 350)) return false;
    await send(pty.shell, 'SIGKILL');
    // Give BSD script and the input relay a chance to reap and exit normally.
    if (!await until(async () => (await members()).length === 0, 250)) {
      for (const row of await members()) {
        if (row.group !== pty.launcher.pid) await send(row, 'SIGKILL');
      }
      const root = (await members()).find(({ pid }) => pid === pty.launcher.pid);
      if (sameProcess(root, pty.launcher) && root.group === root.pid) signal(-root.pid, 'SIGKILL');
    }
    return await until(async () => {
      const rows = await psProcesses(end);
      return macMembers(pty, rows).length === 0
        && ![...pty.known.values()].some((saved) => live(rows.get(saved.pid)) && sameProcess(rows.get(saved.pid), saved));
    }, 600);
  } catch { return false; }
}
