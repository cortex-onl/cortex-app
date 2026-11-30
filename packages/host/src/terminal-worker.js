// Own one PTY launcher. The extra process keeps the terminal tied to the host's
// pipe: if the host is killed, stdin closes and this worker tears the PTY down.
import { execFile, spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const config = JSON.parse(Buffer.from(process.argv[2], 'base64url').toString());
const linux = process.platform === 'linux';
let stopping = false;
let exited = false;
let shellPid;
let prefix = '';

const identity = (stat) => `${stat.dev}:${stat.ino}`;
if (identity(lstatSync('.', { bigint: true })) !== config.identity) process.exit(72);

const child = spawn(config.program, config.args, {
  detached: true,
  stdio: ['pipe', 'pipe', 'pipe'],
  env: config.env,
});
child.stdin.on('error', () => {});
child.stdout.on('error', () => stop());
child.stderr.on('error', () => {});
process.stdout.on('error', () => stop());
process.stdin.on('data', (chunk) => {
  if (!stopping && child.stdin.writable) child.stdin.write(chunk);
});
child.stdout.on('data', (chunk) => {
  if (!shellPid && prefix.length < 1024) {
    prefix += chunk.toString('latin1');
    const match = /^cortex-pty:([1-9]\d*)\r?\n/.exec(prefix);
    if (match) shellPid = Number(match[1]);
  }
  if (!stopping && process.stdout.writable) process.stdout.write(chunk);
});
child.stderr.pipe(process.stderr);

function signal(pid, name) {
  try { process.kill(pid, name); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

async function processes() {
  const fields = ['pid=', 'ppid=', 'pgid=', ...(linux ? ['sid='] : []), 'stat='];
  try {
    const { stdout } = await exec('/bin/ps', ['-ax', ...fields.flatMap((field) => ['-o', field])], {
      encoding: 'utf8', timeout: 1500, maxBuffer: 4 * 1024 * 1024,
    });
    const rows = stdout.trim().split('\n').map((line) => {
      const [pid, parent, group, ...rest] = line.trim().split(/\s+/);
      return {
        pid: Number(pid), parent: Number(parent), group: Number(group),
        session: linux ? Number(rest[0]) : null, zombie: rest.at(-1)?.startsWith('Z'),
      };
    });
    const pids = new Set([child.pid]);
    for (let size = -1; size !== pids.size;) {
      size = pids.size;
      for (const row of rows) {
        if (pids.has(row.parent) || row.session === child.pid || row.group === child.pid) pids.add(row.pid);
      }
    }
    return rows.filter((row) => pids.has(row.pid) && row.pid !== process.pid && !row.zombie);
  } catch {
    return child.pid ? [{ pid: child.pid, group: child.pid }] : [];
  }
}

async function stop() {
  if (stopping) return;
  stopping = true;
  process.stdin.pause();
  let rows = await processes();
  const parents = new Map(rows.map(({ pid, parent }) => [pid, parent]));
  const wrappers = new Set([child.pid, shellPid].filter(Boolean));
  for (let pid = parents.get(shellPid); parents.has(pid) && !wrappers.has(pid); pid = parents.get(pid)) wrappers.add(pid);
  for (const name of ['SIGTERM', 'SIGKILL']) {
    rows = await processes();
    const wrapperGroups = new Set(rows.filter(({ pid }) => wrappers.has(pid)).map(({ group }) => group));
    const jobs = rows.filter(({ pid }) => !wrappers.has(pid));
    const groups = new Set(jobs.map(({ group }) => group).filter((group) => group > 1 && !wrapperGroups.has(group)));
    for (const group of groups) signal(-group, name);
    for (const { pid } of jobs) signal(pid, name);
    await delay(80);
  }
  child.stdin.end();
  rows = await processes();
  const wrapperGroups = new Set(rows.filter(({ pid }) => wrappers.has(pid)).map(({ group }) => group).filter((group) => group > 1));
  for (const group of wrapperGroups) signal(-group, 'SIGKILL');
  for (const { pid } of rows) if (wrappers.has(pid)) signal(pid, 'SIGKILL');
  if (!exited) {
    try { child.kill('SIGKILL'); } catch { /* it may have just exited */ }
    await Promise.race([new Promise((resolve) => child.once('close', resolve)), delay(250)]);
  }
  process.exit(exited ? 0 : 1);
}

process.stdin.once('end', stop);
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
child.once('error', stop);
child.once('close', (code) => {
  exited = true;
  if (stopping) return;
  process.exitCode = code || 0;
  stop();
});
