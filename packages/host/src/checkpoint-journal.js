// A write-ahead record independent of the best-effort session event log.
import { readFileSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const path = (directory) => join(directory, 'restore-intent.json');

export function readIntent(directory) {
  try { return JSON.parse(readFileSync(path(directory), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function syncDirectory(directory) {
  const handle = await open(directory, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

export async function writeIntent(directory, intent) {
  const temporary = path(directory) + '.tmp';
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(intent));
    await handle.sync();
  } finally { await handle.close(); }
  await rename(temporary, path(directory));
  await syncDirectory(directory);
}

export async function clearIntent(directory) {
  await unlink(path(directory));
  await syncDirectory(directory);
}

export function workerAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}
