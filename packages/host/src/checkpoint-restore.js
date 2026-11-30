// This process starts in the workspace. Each recursive step pins a directory as the
// kernel's working directory and verifies its identity before doing any leaf operations.
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, readlink, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { syncDirectory } from './checkpoint-journal.js';
import { bindWorkspace, fileState, identity, signature, statIfPresent } from './checkpoint-workspace.js';

const [cwd, key, stage] = process.argv.slice(2);
const stat = (path) => lstat(path, { bigint: true });
const mismatch = () => new Error('The workspace changed during restore.');

const mode = (stat) => Number(stat.mode & 0o7777n);

async function sameDirectory(key, permissions) {
  const current = await stat('.');
  if (identity(current) !== key || permissions !== undefined && mode(current) !== permissions) throw mismatch();
}

async function matchEntry(name, expected) {
  const current = await statIfPresent(name);
  if ((current ? signature(current) : null) === (expected?.signature ?? null)) return;
  // Replacing one hard link changes ctime on the other names. Compare the saved blob
  // in that case while continuing to require the same inode, mode, size and mtime.
  const linked = expected?.linked;
  if (!current || !linked || fileState(current) !== linked.state) throw mismatch();
  const hash = createHash(linked.oid.length === 64 ? 'sha256' : 'sha1');
  hash.update(`blob ${current.size}\0`);
  if (current.isSymbolicLink()) hash.update(await readlink(name, { encoding: 'buffer' }));
  else {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    for await (const chunk of createReadStream(name, { flags })) hash.update(chunk);
  }
  if (hash.digest('hex') !== linked.oid || signature(await stat(name)) !== signature(current)) throw mismatch();
}

async function put(name, path, target, expected) {
  const temp = `.cortex-restore-${randomBytes(16).toString('hex')}`;
  const staged = join(stage, path);
  if (target.kind === 'link') {
    await symlink(await readlink(staged, { encoding: 'buffer' }), temp);
  } else {
    // Create privately even when the recorded mode is public. Rename breaks any hard link
    // to the old file, so a mode change never changes the permissions of another pathname.
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      try {
        await handle.writeFile(createReadStream(staged));
        await handle.chmod(target.mode);
        await handle.sync();
      } finally { await handle.close(); }
    } catch (error) { await rm(temp, { force: true }); throw error; }
  }
  try {
    await matchEntry(name, expected);
    await rename(temp, name);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function update(children, key, base = '', removingDirectory = false) {
  for (const [name, node] of children) {
    const path = base ? `${base}/${name}` : name;
    if (node.from?.kind === 'dir') {
      const before = await statIfPresent(name);
      if (!before?.isDirectory() || identity(before) !== node.from.key) throw mismatch();
      process.chdir(name);
      await sameDirectory(node.from.key, node.from.mode);
      const remove = node.to ? node.to.kind !== 'dir' : removingDirectory;
      await update(node.children, node.from.key, path, remove);
      process.chdir('..');
      await sameDirectory(key);
      if (node.to?.kind === 'dir') continue;
      if (identity(await stat(name)) !== node.from.key) throw mismatch();
      try { await rmdir(name); }
      catch (error) {
        // Keep ignored or newly arrived contents. A type replacement still requires an empty directory.
        if (remove || !['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      }
    } else {
      await matchEntry(name, node.from);
      if (node.from && (!node.to || node.to.kind === 'dir')) await unlink(name);
    }
    if (!node.to) continue;
    if (node.to.kind === 'dir') {
      await mkdir(name, { mode: 0o700 });
      const made = await stat(name);
      if (!made.isDirectory()) throw mismatch();
      const directoryKey = identity(made);
      process.chdir(name);
      await sameDirectory(directoryKey);
      await update(node.children, directoryKey, path);
      const handle = await open('.', constants.O_RDONLY);
      try {
        process.chdir('..');
        await sameDirectory(key);
        await handle.chmod(node.to.mode);
        await handle.sync();
      } finally { await handle.close(); }
    } else {
      await put(name, path, node.to, node.from?.kind === 'dir' ? undefined : node.from);
    }
  }
  if (children.length) await syncDirectory('.');
}

try {
  // The parent sends the plan only after it has durably recorded the undo ref and worker PID.
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { plan, rootMode } = JSON.parse(Buffer.concat(chunks));
  if (bindWorkspace({ cwd }) !== key) throw mismatch();
  await sameDirectory(key, rootMode);
  process.umask(0o077);
  await update(plan, key);
  if (bindWorkspace({ cwd }) !== key) throw mismatch();
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
