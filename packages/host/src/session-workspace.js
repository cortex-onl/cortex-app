import { bindWorkspace } from './checkpoint-workspace.js';
import { ApiError } from './util.js';
import { folder } from './worktrees.js';

export function sessionFolder(path) {
  try { return folder(path); }
  catch {
    throw new ApiError(400, 'bad_cwd', `"${path}" is not a folder on this machine.`,
      'Send "cwd" as an absolute path to an existing folder.', 'cwd');
  }
}

export function requireWorkspace(cwd, expected) {
  try { if (expected && bindWorkspace({ cwd }) === expected) return; }
  catch { /* The folder is missing or no longer canonical. */ }
  throw new ApiError(409, 'workspace_changed', 'The recorded session or plan folder is missing, moved or replaced.',
    'Restore the original folder or create a new plan or session for the intended folder.', 'cwd');
}

export function requireSessionWorkspace(session) {
  if (session.parent || session.checkpoint_workspace) requireWorkspace(session.cwd, session.checkpoint_workspace);
}
