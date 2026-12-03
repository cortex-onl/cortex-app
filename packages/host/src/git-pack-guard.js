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
  const absent = (name) => {
    try { lstatSync(name); }
    catch (error) { return Boolean(error) && error.code === 'ENOENT'; }
    return false;
  };
  // For "." Git tries ./.git, then ., then ..git/.git and ..git. Either entry would send the pack elsewhere.
  const unchanged = () => {
    let current;
    try { current = lstatSync('.', { bigint: true }); }
    catch { return false; }
    return current.isDirectory() && String(current.dev) === dev && String(current.ino) === ino &&
      absent('./.git') && absent('./..git');
  };
  if (!unchanged()) refuse();
  // upload-pack --strict enters "." only, so a confirmation never reads another repository.
  const child = spawn(pack, pack === 'git-upload-pack' ? ['--strict', '.'] : ['.'], { stdio: 'inherit', env: process.env });
  child.on('error', () => process.exit(1));
  child.on('exit', (code, signal) => {
    if (signal) process.exit(1);
    // An entry created while the pack ran may have taken the write. Report it so the host does not answer success.
    if (!unchanged()) refuse();
    process.exit(code === null ? 1 : code);
  });
}

let entry = false;
try {
  entry = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch { entry = false; }
if (entry) main();
