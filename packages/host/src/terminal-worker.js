// Own one PTY launcher. If the host is killed, the lifetime pipe closes and the
// worker tears the PTY down using the identity it verified at startup.
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { captureLinuxPty, captureMacPty, stopLinuxPty, stopMacPty } from './terminal-processes.js';

const config = JSON.parse(Buffer.from(process.argv[2], 'base64url').toString());
const linux = process.platform === 'linux';
try {
  const stat = lstatSync('.', { bigint: true });
  if (`${stat.dev}:${stat.ino}` !== config.identity) process.exit(72);
} catch { process.exit(72); }

const child = spawn(config.program, config.args, {
  detached: true,
  // FD 3 leads to the worker. FD 4 keeps the same session witness available
  // to the host if the worker dies first. The interactive shell closes both.
  stdio: ['pipe', 'pipe', 'pipe', ...(linux ? ['pipe', 3] : [])],
  env: config.env,
});
// This pipe reports host death even while input reads are paused. It also
// carries one-byte worker status messages, separate from the shell's output.
const hostLifetime = new Socket({ fd: linux ? 4 : 3 });
let hostGone = false;
let stopping = false;
let cleaning = false;
let exited = false;
let startup = Promise.resolve(null);
let ready = false;
let prefix = '';

function disconnected() {
  hostGone = true;
  stop();
}
hostLifetime.on('error', disconnected);
hostLifetime.once('end', disconnected);
hostLifetime.resume();

function resumeInput() {
  if (!stopping && child.stdin.writable) process.stdin.resume();
}

process.stdin.on('data', (chunk) => {
  if (!stopping && child.stdin.writable && !child.stdin.write(chunk)) {
    process.stdin.pause();
    child.stdin.once('drain', resumeInput);
  }
});
child.stdin.on('error', stop);
child.stdout.on('error', stop);
process.stdout.on('error', stop);
child.stderr.pipe(process.stderr);

function relay(chunk) {
  if (process.stdout.writable && !process.stdout.write(chunk)) {
    child.stdout.pause();
    process.stdout.once('drain', () => child.stdout.resume());
  }
}

child.stdout.on('data', (chunk) => {
  if (ready) return relay(chunk);
  prefix += chunk.toString('latin1');
  const match = /^cortex-pty:([1-9]\d*)(?::([1-9]\d*))?\r?\n/.exec(prefix);
  if (!match) {
    if (prefix.length > 1024 || prefix.includes('\n')) stop();
    return;
  }
  // Read the PTY session and its witness before exposing the shell. Only the
  // first line is internal. Bytes from the interactive shell remain opaque.
  child.stdout.pause();
  startup = (async () => {
    const pid = Number(match[1]);
    const pty = linux ? captureLinuxPty(child.pid, pid, Number(match[2])) : await captureMacPty(child.pid, pid);
    if (!pty) return null;
    ready = true;
    relay(Buffer.concat([Buffer.from(`cortex-pty:${JSON.stringify({ pid, ...(linux ? { pty } : {}) })}\n`),
      Buffer.from(prefix.slice(match[0].length), 'latin1')]));
    prefix = '';
    if (!process.stdout.writableNeedDrain) child.stdout.resume();
    return pty;
  })().catch(() => null);
  startup.then((pty) => { if (!pty) stop(); });
});

async function stop() {
  if (cleaning) return;
  cleaning = true;
  stopping = true;
  process.stdin.pause();
  if (!hostGone) hostLifetime.write('C');
  const pty = await startup;
  let clean = pty && (linux ? !await stopLinuxPty(pty) : await stopMacPty(pty));
  if (!pty && child.pid && child.exitCode === null && child.signalCode === null) {
    // Before a PTY could be verified, end the launcher's whole process group. The worker created it (detached),
    // and its ID stays reserved while this unreaped leader exists. Killing only the leader left BSD script, its
    // input relay and the shell holding a PTY.
    try { process.kill(-child.pid, 'SIGKILL'); } catch {
      try { child.kill('SIGKILL'); } catch { /* It may have just exited. */ }
    }
  }
  if (!exited && child.pid) {
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(250)]);
    clean &&= exited;
  }
  // Linux can hand an unconfirmed session to the host's verified fallback.
  // On macOS, keep the worker's ancestry information available for a retry.
  if (!clean && !linux && pty && !hostGone) {
    cleaning = false;
    hostLifetime.write('F');
    return;
  }
  child.stdout.destroy();
  child.stderr.destroy();
  child.stdin.destroy();
  child.stdio[3]?.destroy();
  hostLifetime.destroy();
  process.stdin.destroy();
  process.exitCode = clean ? 0 : 1;
}

process.stdin.once('end', disconnected);
process.stdin.once('close', disconnected);
process.once('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('error', stop);
child.once('exit', () => {
  exited = true;
  stop();
});
