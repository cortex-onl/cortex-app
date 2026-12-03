// Removes a test file's temporary folders when its process ends, including when it is
// stopped by SIGINT, SIGTERM or SIGHUP, which end a Node process without an exit event.
// Register the list before creating the first folder, so a signal between creating a folder and
// recording it cannot leave it behind: push each folder onto the list the moment it exists.
import { chmodSync, existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

// A test that made a folder read-only and failed before restoring it would block removal.
// Give the owner write and search permission back on every real folder (links are not followed), then retry.
function restoreOwnerAccess(dir) {
  let st;
  try { st = lstatSync(dir); } catch { return; }
  if (!st.isDirectory()) return;
  try { chmodSync(dir, (st.mode & 0o777) | 0o700); } catch { return; }
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) restoreOwnerAccess(join(dir, name));
}

export function removeOnExit(paths) {
  const remove = () => {
    for (const path of paths) {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        restoreOwnerAccess(path);
        try { rmSync(path, { recursive: true, force: true }); } catch { /* reported below */ }
      }
      if (existsSync(path)) process.stderr.write(`test cleanup: could not remove ${path}\n`);
    }
  };
  process.on('exit', remove);
  for (const signal of SIGNALS) {
    process.once(signal, () => {
      remove();
      // Without a listener the signal takes its default action, so the process still ends by it.
      process.kill(process.pid, signal);
    });
  }
}
