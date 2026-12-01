// Removes a test file's temporary folders when its process ends, including when it is
// stopped by SIGINT, SIGTERM or SIGHUP, which end a Node process without an exit event.
import { rmSync } from 'node:fs';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

export function removeOnExit(paths) {
  const remove = () => {
    for (const path of paths) {
      try { rmSync(path, { recursive: true, force: true }); } catch { /* already removed */ }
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
