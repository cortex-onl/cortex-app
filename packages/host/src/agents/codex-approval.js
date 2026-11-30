// The supervised app-server approval boundary. Codex itself applies any accepted patch.
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const PROTECTED_DIRS = new Set(['.git', '.codex', '.agents']);
const COMMAND_KINDS = ['command', 'humanCommand', 'writeStdin'];
const COMMAND_LABELS = { command: 'shell', humanCommand: 'human command', writeStdin: 'terminal input' };
const DEFAULT_DECISIONS = ['accept', 'acceptForSession', 'decline', 'cancel'];

export const validChanges = (changes) => Array.isArray(changes) && changes.length > 0 && changes.every((c) =>
  typeof c?.path === 'string' && c.path.length > 0 && typeof c.diff === 'string' && ['add', 'delete', 'update'].includes(c.kind?.type));

/** Capture existing path identities and absent components, including sources and move targets. */
export function workspaceSnapshot(cwd, changes) {
  if (!validChanges(changes)) return null;
  try {
    if (realpathSync(cwd) !== cwd) return null;
    const root = lstatSync(cwd, { bigint: true });
    if (!root.isDirectory()) return null;
    const snapshot = [[root.dev, root.ino]];
    for (const { path, kind } of changes) {
      const paths = kind.move_path == null ? [path] : [path, kind.move_path];
      for (const target of paths) {
        if (typeof target !== 'string' || !target || target.split(/[\\/]/).includes('..')) return null;
        const rel = relative(cwd, resolve(cwd, target));
        if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
        const parts = rel.split(sep);
        if (parts.some((part) => PROTECTED_DIRS.has(part.toLowerCase()))) return null;
        let parent = cwd;
        for (let i = 0; i < parts.length; i++) {
          parent = resolve(parent, parts[i]);
          const stat = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
          if (!stat) {
            snapshot.push(null);
            break;
          }
          const leaf = i === parts.length - 1;
          if (leaf ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory()) return null;
          snapshot.push(leaf ? [stat.dev, stat.ino, stat.ctimeNs, stat.size] : [stat.dev, stat.ino]);
        }
      }
    }
    return snapshot;
  } catch {
    return null;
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

export function commandPermission(p) {
  const kind = p.kind ?? 'command';
  if (!COMMAND_KINDS.includes(kind) || typeof p.command !== 'string' || !p.command
      || typeof p.cwd !== 'string' || !isAbsolute(p.cwd)) return null;
  return {
    tool: 'shell', kind: 'execute', cwd: p.cwd, title: `${COMMAND_LABELS[kind]}: ${p.command.slice(0, 160)}`,
    input: {
      command: p.command, cwd: p.cwd, kind, description: p.reason, environmentId: p.environmentId,
      networkApprovalContext: p.networkApprovalContext, additionalPermissions: p.additionalPermissions,
    },
  };
}
