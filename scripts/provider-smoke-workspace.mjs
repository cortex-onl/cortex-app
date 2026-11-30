import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { ORIGINAL, snapshotWorkspace } from './provider-smoke-policy.mjs';

const gitSettings = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null',
  '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
];

export function prepareWork(root) {
  const work = mkdtempSync(join(root, 'work-'));
  writeFileSync(join(work, 'greet.py'), ORIGINAL);
  const env = {
    PATH: (process.env.PATH || '').split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin',
    LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'smoke', GIT_AUTHOR_EMAIL: 'smoke@example.invalid',
    GIT_COMMITTER_NAME: 'smoke', GIT_COMMITTER_EMAIL: 'smoke@example.invalid',
  };
  const git = (...args) => execFileSync('git', [...gitSettings, ...args], { cwd: work, env, timeout: 10_000, stdio: 'ignore' });
  git('init', '--template=', '-q');
  git('add', '--', 'greet.py');
  git('commit', '-q', '-m', 'greet');
  return snapshotWorkspace(work);
}

export function observeChild(child) {
  // Register before any startup work can await. A signalled exit leaves exitCode null.
  const done = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve({});
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', (error) => resolve({ error }));
  });
  return {
    done,
    async stop() {
      // A child that failed to spawn has no pid until its error arrives; kill() would signal this process's own group.
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return done;
      child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 4000);
      kill.unref();
      try { return await done; }
      finally { clearTimeout(kill); }
    },
  };
}

export async function withSmokeHome(run, { config = process.env.CORTEX_SMOKE_CONFIG, parent = tmpdir() } = {}) {
  const controller = new AbortController();
  const interrupt = () => controller.abort(Object.assign(new Error('Interrupted.'), { exitCode: 130 }));
  const terminate = () => controller.abort(Object.assign(new Error('Terminated.'), { exitCode: 143 }));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  let root, child;
  try {
    root = mkdtempSync(join(realpathSync(parent), 'cortex-provider-smoke-'));
    const home = join(root, 'home');
    mkdirSync(home, { mode: 0o700 });
    if (config) writeFileSync(join(home, 'config.json'), readFileSync(config), { mode: 0o600 });
    return await run({ root, home, controller, watch: (process) => (child = observeChild(process)) });
  } finally {
    try { await child?.stop(); }
    finally {
      try { if (root) rmSync(root, { recursive: true, force: true }); }
      finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', terminate);
      }
    }
  }
}
