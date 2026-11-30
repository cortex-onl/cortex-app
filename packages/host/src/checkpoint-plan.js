import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileState, identity, signature, statIfPresent } from './checkpoint-workspace.js';
import { ApiError } from './util.js';

export const conflict = () => new ApiError(409, 'checkpoint_conflict',
  'Restore would overwrite an ignored or untracked path, or it could not preserve directory permissions.',
  'Check the folder and its permissions, move conflicting files aside, or choose another checkpoint.');

const portions = (path) => {
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw conflict();
  return parts;
};

function ignoredPaths(names) {
  const files = new Set(names.filter((name) => !name.endsWith('/')));
  const directories = new Set(names.filter((name) => name.endsWith('/')).map((name) => name.slice(0, -1)));
  return (path) => {
    if (files.has(path)) return true;
    let part = '';
    for (const component of portions(path)) {
      part = part ? `${part}/${component}` : component;
      if (directories.has(part)) return true;
    }
    return false;
  };
}

function entryInfo(stat, captured) {
  if (stat.isDirectory()) return { kind: 'dir', key: identity(stat), mode: Number(stat.mode & 0o7777n) };
  const kind = stat.isSymbolicLink() ? 'link' : 'file';
  const linked = stat.nlink > 1n ? { state: fileState(stat), oid: captured.oid } : undefined;
  return { kind, signature: signature(stat), linked };
}

export async function planRestore(cwd, saved, target, checkIgnored) {
  const protectedPath = ignoredPaths(target.ignored);
  const root = new Map();
  const nodes = new Map();
  const put = (path) => {
    if (nodes.has(path)) return nodes.get(path);
    const parts = portions(path);
    const name = parts.pop();
    const siblings = parts.length ? put(parts.join('/')).children : root;
    const node = { path, children: new Map() };
    siblings.set(name, node);
    nodes.set(path, node);
    return node;
  };
  for (const [path, stat] of saved.stats) {
    if (!protectedPath(path)) put(path).from = entryInfo(stat, saved.entries.get(path));
  }
  for (const [path, entry] of target.entries) {
    if (protectedPath(path)) throw conflict();
    put(path).to = entry;
  }

  async function verify(children, base = '', replacing = false) {
    for (const [name, node] of children) {
      const path = base ? `${base}/${name}` : name;
      if (!node.from && node.to) {
        // A captured file/symlink can be removed before constructing its new descendants.
        const stat = await statIfPresent(join(cwd, path));
        if (stat) {
          if (!stat.isDirectory() || protectedPath(path)) throw conflict();
          node.from = entryInfo(stat);
          if ((await checkIgnored([path + '/'])).length) throw conflict();
        }
      }
      if (node.from?.kind === 'dir' && node.to?.kind === 'dir' && node.from.mode !== node.to.mode) throw conflict();
      const removesDirectory = node.from?.kind === 'dir' && (node.to ? node.to.kind !== 'dir' : replacing);
      if (removesDirectory) {
        const directories = [];
        for await (const entry of await opendir(join(cwd, path), { encoding: 'buffer' })) {
          const child = entry.name.toString('utf8');
          if (!Buffer.from(child).equals(entry.name) || child.toLowerCase() === '.git') throw conflict();
          if (node.children.has(child)) continue;
          if (!entry.isDirectory() || protectedPath(`${path}/${child}`)) throw conflict();
          const childPath = `${path}/${child}`;
          directories.push(childPath + '/');
          node.children.set(child, { from: entryInfo(await statIfPresent(join(cwd, childPath))), children: new Map() });
        }
        if ((await checkIgnored(directories)).length) throw conflict();
      }
      // Descendants of a current file/symlink cannot be inspected through that path.
      if (!node.from || node.from.kind === 'dir') await verify(node.children, path, removesDirectory);
    }
  }
  await verify(root);

  function changes(children, removingDirectory = false) {
    const result = [];
    for (const [name, node] of children) {
      const { from, to } = node;
      const replacesDirectory = from?.kind === 'dir' && (to ? to.kind !== 'dir' : removingDirectory);
      const nested = changes(node.children, replacesDirectory);
      const sameFile = from?.kind === to?.kind && to && to.kind !== 'dir' &&
        saved.entries.get(node.path)?.oid === to.oid && saved.entries.get(node.path)?.mode === to.mode;
      if (sameFile || !nested.length && from?.kind === 'dir' && !replacesDirectory) continue;
      result.push([name, { from, to, children: nested }]);
    }
    return result;
  }
  return changes(root);
}
