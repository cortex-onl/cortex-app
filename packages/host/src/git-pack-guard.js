// Check the bound directory, then run git-receive-pack or git-upload-pack there.
import { spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DESTINATION_CHANGED = 'The local push destination changed during the operation.';

function refuse() {
  process.stderr.write(`${DESTINATION_CHANGED}\n`);
  process.exit(1);
}

function main() {
  const [dev, ino, pack, repo, ...extra] = process.argv.slice(2);
  if (extra.length || !repo || (pack !== 'git-receive-pack' && pack !== 'git-upload-pack') ||
      !/^\d+$/.test(dev) || !/^\d+$/.test(ino)) refuse();
  try { process.chdir(repo); }
  catch { refuse(); }
  let current;
  try { current = lstatSync('.', { bigint: true }); }
  catch { refuse(); }
  if (!current.isDirectory() || String(current.dev) !== dev || String(current.ino) !== ino) refuse();
  try {
    lstatSync('./.git');
    refuse();
  } catch (error) {
    if (!error || error.code !== 'ENOENT') refuse();
  }
  const child = spawn(pack, ['.'], { stdio: 'inherit', env: process.env });
  child.on('error', () => process.exit(1));
  child.on('exit', (code, signal) => {
    if (signal) process.exit(1);
    process.exit(code === null ? 1 : code);
  });
}

let entry = false;
try {
  entry = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch { entry = false; }
if (entry) main();
