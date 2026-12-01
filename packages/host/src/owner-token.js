import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError } from './util.js';

const unsafeToken = () => new ApiError(409, 'unsafe_owner_token',
  'The owner token entry must be a regular file and remain in place during startup.',
  'Check the token entry in CORTEX_HOST_HOME and use a regular file, or remove the entry to generate a new token.');

function tokenEntry(file) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw unsafeToken();
  return stat;
}

const sameFile = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;

export function loadToken(home) {
  const file = join(home, 'token');
  const before = tokenEntry(file);
  if (before) {
    let fd;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if (error.code === 'ELOOP' || error.code === 'ENOENT') throw unsafeToken();
      throw error;
    }
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || !sameFile(before, stat)) throw unsafeToken();
      fchmodSync(fd, 0o600);
      const stored = readFileSync(fd, 'utf8').trim();
      if (!sameFile(stat, tokenEntry(file))) throw unsafeToken();
      if (stored) return stored;
    } finally { closeSync(fd); }
  }

  const token = randomBytes(24).toString('base64url');
  const temp = join(home, `.token-${randomBytes(16).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, token + '\n');
    }
    finally { closeSync(fd); }
    if (!sameFile(before, tokenEntry(file))) throw unsafeToken();
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  if (before) console.error('cortex-host replaced an empty owner token. Open the host with the new token.');
  return token;
}
