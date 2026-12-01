import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync,
  readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { newId } from './util.js';

const uid = process.geteuid?.();
const gid = process.getegid?.();

function trustedDirectory(stat) {
  if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0)) return false;
  if (stat.mode & 0o1000) return true;
  // A non-sticky directory owned by this account and this effective group may be group-writable.
  const writableByOthers = stat.uid === uid && stat.gid === gid ? 0o002 : 0o022;
  return !(stat.mode & writableByOthers);
}

function physicalPath(path, links = 0) {
  if (links > 40) throw new Error('Too many links in the push directory path');
  const root = parse(path).root;
  const parts = path.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  if (!trustedDirectory(lstatSync(current))) throw new Error('The push directory must have trusted parents');
  for (const [index, part] of parts.entries()) {
    const next = join(current, part);
    const stat = lstatSync(next);
    if (stat.isSymbolicLink() && index < parts.length - 1 && (stat.uid === uid || stat.uid === 0)) {
      return physicalPath(resolve(current, readlinkSync(next), ...parts.slice(index + 1)), links + 1);
    }
    if (!trustedDirectory(stat)) throw new Error('The push directory must have trusted parents');
    current = next;
  }
  return current;
}

// A sticky parent protects trusted entries from other users. The host folder itself is private.
export function pushDirectory(home) {
  if (uid === undefined) throw new Error('Push storage needs a local Unix account');
  const directory = physicalPath(resolve(home));
  function identity() {
    if (physicalPath(directory) !== directory) throw new Error('The push directory moved');
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) {
      throw new Error('The push directory must be private');
    }
    return `${stat.dev}:${stat.ino}`;
  }
  const original = identity();
  return (name) => {
    if (identity() !== original) throw new Error('The push directory changed');
    return join(directory, name);
  };
}

export function readPrivate(file, fallback) {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw new Error('Safe push state file opens are unavailable');
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1) throw new Error('Expected a private regular file');
    if ((stat.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

export function writePrivate(file, value) {
  const tmp = join(dirname(file), `.${newId('push-tmp')}`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify(value) + '\n');
    } finally { closeSync(fd); }
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}
