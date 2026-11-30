// Git worktree operations shared by sessions and races.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ApiError } from './util.js';

const exec = promisify(execFile);
async function git(cwd, args) {
  return (await exec('git', ['-C', cwd, ...args], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
}
export async function inspect(cwd) {
  try {
    if (await git(cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') return { git: false };
    return { git: true, repo: await git(cwd, ['rev-parse', '--show-toplevel']) };
  } catch { return { git: false }; }
}
export async function create(cwd, path, branch) {
  const info = await inspect(cwd);
  if (!info.git) throw new ApiError(409, 'worktree_needs_git', 'An own worktree needs a git repository.', 'Choose a git repository with a commit.', 'worktree');
  let base;
  try { base = await git(info.repo, ['rev-parse', '--verify', 'HEAD^{commit}']); }
  catch { throw new ApiError(409, 'worktree_needs_commit', 'The repository has no HEAD commit.', 'Make a commit before creating a worktree.', 'worktree'); }
  try { await git(info.repo, ['check-ref-format', '--branch', branch]); }
  catch { throw new ApiError(400, 'bad_branch', 'The branch name is invalid.', 'Choose a valid git branch name.', 'branch'); }
  try { await git(info.repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    throw new ApiError(409, 'branch_exists', 'The branch already exists.', 'Choose a new branch name.', 'branch');
  } catch (err) { if (err instanceof ApiError) throw err; }
  await mkdir(dirname(path), { recursive: true });
  try { await git(info.repo, ['worktree', 'add', '-q', '-b', branch, path, base]); }
  catch (err) {
    try { await git(info.repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]); }
    catch { throw new ApiError(409, 'worktree_create_failed', 'Git could not create the worktree.', 'Check the repository and destination, then try again.', 'worktree'); }
    throw new ApiError(409, 'branch_exists', 'The branch already exists.', 'Choose a new branch name.', 'branch');
  }
  return { repo: info.repo, path: await realpath(path), branch, base };
}
export async function dirty(tree) {
  try { return Boolean(await git(tree.path, ['status', '--porcelain', '--untracked-files=all'])); }
  catch { throw new ApiError(409, 'worktree_inspect_failed', 'Git could not inspect the worktree.', 'Check that the worktree still exists and is accessible.', 'worktree'); }
}
export async function remove(tree, force = false) {
  if (!force && await dirty(tree)) throw new ApiError(409, 'worktree_dirty', 'The worktree has uncommitted changes.', 'Commit the changes, keep the worktree, or set force to true.', 'worktree');
  try { await git(tree.repo, ['worktree', 'remove', ...(force ? ['--force'] : []), tree.path]); }
  catch { throw new ApiError(409, 'worktree_remove_failed', 'Git could not remove the worktree.', 'Check the worktree and retry, or keep it.', 'worktree'); }
}
