import { closeSync, mkdirSync, chmodSync, openSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { workerAlive } from './checkpoint-journal.js';
import { ApiError } from './util.js';

const marker = /^\.host-writer-(\d{1,10})-[0-9a-f]{32}$/;

export function claimHostHome(home) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  home = realpathSync(home);
  chmodSync(home, 0o700);
  const name = `.host-writer-${process.pid}-${randomBytes(16).toString('hex')}`;
  const path = join(home, name);
  const release = () => rmSync(path, { force: true });

  // Publish before scanning. A later contender must see an earlier writer's live claim,
  // even if that writer is still starting. Simultaneous contenders may both have to retry.
  closeSync(openSync(path, 'wx', 0o600));
  try {
    for (const file of readdirSync(home)) {
      const match = marker.exec(file);
      if (file === name || !match) continue;
      const pid = Number(match[1]);
      if (!pid || pid > 0x7fffffff || workerAlive(pid)) {
        throw new ApiError(409, 'host_home_in_use', 'A writer already holds this Cortex host directory.',
          'Stop the other host or set CORTEX_HOST_HOME to a separate directory.');
      }
      rmSync(join(home, file), { force: true });
    }
    return { home, release };
  } catch (error) {
    release();
    throw error;
  }
}
