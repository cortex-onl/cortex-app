// Check Codex approval context and reported workspace changes.
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const PROTECTED_DIRS = new Set(['.git', '.codex', '.agents']);
const COMMAND_LABELS = { command: 'shell', humanCommand: 'Codex human checkpoint', writeStdin: 'terminal input' };
const DEFAULT_DECISIONS = ['accept', 'acceptForSession', 'decline', 'cancel'];

export const validChanges = (changes) => Array.isArray(changes) && changes.length > 0 && changes.every((c) =>
  typeof c?.path === 'string' && c.path.length > 0 && typeof c.diff === 'string' && ['add', 'delete', 'update'].includes(c.kind?.type));

function workspaceRelative(cwd, target) {
  const absolute = resolve(cwd, target);
  const rel = relative(cwd, absolute);
  if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return rel;
  if (!isAbsolute(target)) return null;
  // Resolve aliases above the workspace (such as macOS /tmp), then inspect
  // each component inside it without following workspace symlinks.
  for (let parent = dirname(absolute); parent !== dirname(parent); parent = dirname(parent)) {
    try { if (realpathSync(parent) === cwd) return relative(parent, absolute); }
    catch { /* A reported path can include missing directories. */ }
  }
  return null;
}

/** Audit reported paths, including sources and move targets, after a sandboxed edit. */
export function isWorkspaceChange(cwd, changes) {
  if (!validChanges(changes)) return false;
  try {
    if (realpathSync(cwd) !== cwd) return false;
    const root = lstatSync(cwd);
    if (!root.isDirectory()) return false;
    for (const { path, kind } of changes) {
      const paths = kind.move_path == null ? [path] : [path, kind.move_path];
      for (const target of paths) {
        if (typeof target !== 'string' || !target || target.split(/[\\/]/).includes('..')) return false;
        const rel = workspaceRelative(cwd, target);
        if (!rel) return false;
        const parts = rel.split(sep);
        if (parts.some((part) => PROTECTED_DIRS.has(part.toLowerCase()))) return false;
        let parent = cwd;
        for (let i = 0; i < parts.length; i++) {
          parent = resolve(parent, parts[i]);
          const stat = lstatSync(parent, { throwIfNoEntry: false });
          if (!stat) break;
          const leaf = i === parts.length - 1;
          if (leaf ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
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
