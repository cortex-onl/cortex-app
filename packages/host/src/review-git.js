// Review a working tree through a private Git directory. Only metadata queries run in the
// source repository. The comparison uses source objects and index entries, with our own config.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitEnv, gitSettings, rawAttributes } from './git-runtime.js';

function runGit(cwd, env) {
  return (args, { input, accepts = [0], encoding = 'utf8' } = {}) => new Promise((resolve) => {
    const child = execFile('git', [...gitSettings, ...args], {
      cwd, env, encoding, maxBuffer: 32 * 1024 * 1024, timeout: 15000,
    }, (error, output) => resolve(!error || accepts.includes(error.code) ? output : null));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function reviewGit(cwd, compare) {
  const env = { ...gitEnv(), GIT_NO_LAZY_FETCH: '1' };
  const metadata = runGit(cwd, env);
  const inside = await metadata(['rev-parse', '--is-inside-work-tree']);
  if (inside?.trim() !== 'true') return null;
  const [root, objects, format, head, branchName, entries, others] = await Promise.all([
    metadata(['rev-parse', '--show-toplevel']),
    metadata(['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
    metadata(['rev-parse', '--show-object-format']),
    metadata(['rev-parse', '--verify', '-q', 'HEAD']),
    metadata(['branch', '--show-current']),
    metadata(['ls-files', '--stage', '--full-name', '-z', '--', ':/'], { encoding: 'buffer' }),
    metadata(['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const branch = branchName?.trim() || null;
  const incomplete = () => compare({ branch, git: async () => null, others });
  const objectFormat = format?.trim();
  if (!root || !objects || !['sha1', 'sha256'].includes(objectFormat) || entries === null) return incomplete();

  const directory = await mkdtemp(join(tmpdir(), 'cortex-review-')).catch(() => null);
  if (!directory) return incomplete();
  try {
    const init = runGit(directory, env);
    const git = runGit(cwd, {
      ...env, GIT_DIR: directory, GIT_WORK_TREE: root.replace(/\n$/, ''),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects.replace(/\n$/, '')),
    });
    const initialized = await init(['init', '--bare', '--template=', '--object-format=' + objectFormat, '-q', directory]);
    if (initialized === null) return incomplete();
    // Disabling templates also omits info/ on some Git versions.
    try {
      await mkdir(join(directory, 'info'), { recursive: true, mode: 0o700 });
      await writeFile(join(directory, 'info', 'attributes'), rawAttributes, { mode: 0o600 });
    } catch { return incomplete(); }
    const index = await git(['update-index', '-z', '--index-info'], { input: entries });
    const base = head?.trim() || (await git(['hash-object', '-w', '-t', 'tree', '--stdin']))?.trim();
    if (index === null || !base) return incomplete();
    return await compare({ branch, base, git, others });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
