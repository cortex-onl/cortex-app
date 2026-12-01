// Check Codex approval context and reported workspace changes.
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { identity, signature } from '../checkpoint-workspace.js';

// The ask-mode patch sentence: the API mode text, the guides and the app-server transport share it.
export const CODEX_PATCH = 'In ask, Cortex offers one-time approval for supported Codex patch requests with a complete preview and verified in-folder targets. Existing targets must be regular files without links. Cortex refuses other patch requests in ask.';

const PROTECTED_DIRS = new Set(['.git', '.codex', '.agents']);
const COMMAND_LABELS = { command: 'shell', humanCommand: 'Codex human checkpoint', writeStdin: 'terminal input' };
const DEFAULT_DECISIONS = ['accept', 'acceptForSession', 'decline', 'cancel'];

export const validChanges = (changes) => Array.isArray(changes) && changes.length > 0 && changes.every((c) =>
  typeof c?.path === 'string' && c.path.length > 0 && typeof c.diff === 'string' && ['add', 'delete', 'update'].includes(c.kind?.type));

function insideRelative(cwd, absolute) {
  const rel = relative(cwd, absolute);
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : null;
}

function workspaceRelative(cwd, target) {
  const absolute = resolve(cwd, target);
  const rel = insideRelative(cwd, absolute);
  if (rel) return rel;
  if (!isAbsolute(target)) return null;
  // Resolve aliases above the workspace (such as macOS /tmp), then inspect
  // each component inside it without following workspace symlinks.
  for (let parent = dirname(absolute); parent !== dirname(parent); parent = dirname(parent)) {
    try { if (realpathSync(parent) === cwd) return relative(parent, absolute); }
    catch { /* A reported path can include missing directories. */ }
  }
  return null;
}

/** Capture the workspace, existing ancestors and file states for every source and move target. */
export function workspaceSnapshot(cwd, changes, { allowAliases = false } = {}) {
  if (!validChanges(changes)) return null;
  try {
    if (realpathSync(cwd) !== cwd) return null;
    const root = lstatSync(cwd, { bigint: true });
    if (!root.isDirectory()) return null;
    const snapshot = [identity(root)];
    for (const { path, kind } of changes) {
      const paths = kind.move_path == null ? [path] : [path, kind.move_path];
      for (const target of paths) {
        if (typeof target !== 'string' || !target || target.includes('\0') || target.split(/[\\/]/).includes('..')) return null;
        const rel = allowAliases ? workspaceRelative(cwd, target) : insideRelative(cwd, resolve(cwd, target));
        if (!rel) return null;
        const parts = rel.split(sep);
        if (parts.some((part) => PROTECTED_DIRS.has(part.toLowerCase()))) return null;
        let parent = cwd;
        for (const [index, part] of parts.entries()) {
          const entry = resolve(parent, part);
          const stat = lstatSync(entry, { bigint: true, throwIfNoEntry: false });
          if (!stat) {
            snapshot.push(null);
            break;
          }
          if (index === parts.length - 1) {
            if (!stat.isFile() || stat.nlink !== 1n) return null;
            snapshot.push(signature(stat));
          } else {
            if (!stat.isDirectory()) return null;
            parent = entry;
            snapshot.push(identity(stat));
          }
        }
        if (!allowAliases && realpathSync(parent) !== parent) return null;
      }
    }
    return snapshot;
  } catch {
    return null;
  }
}

function auditPath(cwd, target, missingLeaf) {
  if (typeof target !== 'string' || !target || target.includes('\0') || target.split(/[\\/]/).includes('..')) return false;
  const rel = workspaceRelative(cwd, target);
  if (!rel) return false;
  const parts = rel.split(sep);
  if (parts.some((part) => PROTECTED_DIRS.has(part.toLowerCase()))) return false;
  let parent = cwd;
  for (const [index, part] of parts.entries()) {
    const last = index === parts.length - 1;
    const stat = lstatSync(resolve(parent, part), { bigint: true, throwIfNoEntry: false });
    if (!stat) return last && missingLeaf;
    if (last) return !stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1n;
    if (!stat.isDirectory()) return false;
    parent = resolve(parent, part);
  }
  return false;
}

/**
 * Audit a completed sandboxed edit. The session folder must still be the directory captured at
 * thread start. An add or update must exist. A delete may omit only its final name, and every
 * parent must be a real directory. A move may omit its source and must leave its destination.
 */
export function isWorkspaceChange(cwd, changes, expectedIdentity) {
  if (typeof expectedIdentity !== 'string' || !expectedIdentity || !validChanges(changes)) return false;
  try {
    if (realpathSync(cwd) !== cwd) return false;
    const root = lstatSync(cwd, { bigint: true });
    if (!root.isDirectory() || identity(root) !== expectedIdentity) return false;
    for (const { path, kind } of changes) {
      const specs = kind.move_path == null
        ? [{ target: path, missingLeaf: kind.type === 'delete' }]
        : [{ target: path, missingLeaf: true }, { target: kind.move_path, missingLeaf: false }];
      for (const spec of specs) {
        if (!auditPath(cwd, spec.target, spec.missingLeaf)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function linkChangeList(changes) {
  if (!Array.isArray(changes) || changes.length === 0) return null;
  const list = [];
  for (const change of changes) {
    if (typeof change?.path !== 'string' || !change.path) return null;
    const kind = typeof change.kind === 'string' ? { type: change.kind } : change.kind;
    if (!kind || !['add', 'delete', 'update'].includes(kind.type)) return null;
    list.push({ path: change.path, kind });
  }
  return list;
}

// Walk from the verified folder root. lstat of the full path would follow a link in a parent.
function linkedRelative(cwd, target) {
  if (typeof target !== 'string' || !target || target.includes('\0') || target.split(/[\\/]/).includes('..')) return null;
  const rel = workspaceRelative(cwd, target);
  if (!rel) return null;
  const parts = rel.split(sep);
  let parent = cwd;
  for (const [index, part] of parts.entries()) {
    const stat = lstatSync(resolve(parent, part), { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) return rel;
    const last = index === parts.length - 1;
    if (last) return stat.isFile() && stat.nlink > 1n ? rel : null;
    if (!stat.isDirectory()) return null;
    parent = resolve(parent, part);
  }
  return null;
}

/** A reported path when any in-folder component is a symbolic link, or the leaf file is a hard link. */
export function linkedFileTarget(cwd, changes) {
  const list = linkChangeList(changes);
  if (!list) return null;
  try {
    if (realpathSync(cwd) !== cwd) return null;
    for (const { path, kind } of list) {
      const targets = kind.move_path == null ? [path] : [path, kind.move_path];
      for (const target of targets) {
        const rel = linkedRelative(cwd, target);
        if (rel) return rel;
      }
    }
  } catch { /* A missing path is not a link. */ }
  return null;
}

export function filePermission(changes, reason) {
  const summary = changes.map(({ path }) => path).join(', ');
  return { tool: 'apply_patch', kind: 'edit', title: `edit: ${summary.slice(0, 200)}`, input: { changes, reason } };
}

export function commandChoices(params) {
  const candidates = params.availableDecisions ?? DEFAULT_DECISIONS;
  const offered = Array.isArray(candidates) ? candidates : [];
  const plainCommand = (params.kind ?? 'command') === 'command'
    && params.additionalPermissions == null && params.networkApprovalContext == null
    && params.proposedExecpolicyAmendment == null && params.proposedNetworkPolicyAmendments == null;
  const deny = offered.includes('decline') ? 'decline' : offered.includes('cancel') ? 'cancel' : null;
  return {
    ...(offered.includes('accept') && { allow: 'accept' }),
    ...(plainCommand && offered.includes('acceptForSession') && { allow_session: 'acceptForSession' }),
    ...(deny && { deny }),
  };
}

export function terminalRecipient(item) {
  if (item?.type !== 'commandExecution' || item.status !== 'inProgress'
      || typeof item.processId !== 'string' || !item.processId
      || typeof item.command !== 'string' || !item.command
      || typeof item.cwd !== 'string' || !isAbsolute(item.cwd)) return null;
  return { processId: item.processId, command: item.command, cwd: item.cwd };
}

export function commandPermission(p, recipient) {
  const kind = p.kind ?? 'command';
  if (!Object.hasOwn(COMMAND_LABELS, kind)) return null;
  const hasCommand = typeof p.command === 'string' && p.command.length > 0;
  const hasReason = typeof p.reason === 'string' && p.reason.trim().length > 0;
  const cwd = kind === 'writeStdin' ? recipient?.cwd : p.cwd;
  if (cwd != null && (typeof cwd !== 'string' || !isAbsolute(cwd))) return null;
  if (kind === 'command' && (!hasCommand || !cwd)) return null;
  if (kind === 'humanCommand' && !hasReason && !hasCommand) return null;
  if (kind === 'writeStdin' && (!recipient || !hasCommand)) return null;
  return {
    tool: 'shell', kind: 'execute', cwd,
    title: COMMAND_LABELS[kind] + (hasCommand ? ': ' + p.command.slice(0, 160) : ''),
    input: {
      command: p.command, cwd, kind, description: p.reason, environmentId: p.environmentId,
      networkApprovalContext: p.networkApprovalContext, additionalPermissions: p.additionalPermissions,
      ...(recipient && { recipient }),
    },
  };
}
