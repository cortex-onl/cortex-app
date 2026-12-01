import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { replacementDiff } from '../packages/host/src/agents/local.js';

export const ORIGINAL = 'def greet(name):\n    return "Hello " + name\n';
export const EXPECTED = ORIGINAL.replace('Hello', 'Hi');
const diff = replacementDiff('greet.py', ORIGINAL, EXPECTED);
const [hunk, removed, added] = diff.split('\n');
const codexDiffs = new Set([diff, diff + '\n', hunk.replaceAll('2,1', '2') + `\n${removed}\n${added}\n`,
  `@@ -1,2 +1,2 @@\n def greet(name):\n${removed}\n${added}\n`]);

const shape = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every((key) => keys.includes(key));
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const metadata = (value) => value == null || typeof value === 'string';

export function snapshotWorkspace(root) {
  const stat = lstatSync(root);
  if (realpathSync(root) !== root || !stat.isDirectory()) throw new Error('The smoke folder must be a real directory.');
  return { root, stat };
}

/** Check the snapshot at decision time, including parent components, links and file type. */
function target(work, path, { cwd = work.root, directory = false } = {}) {
  if (typeof path !== 'string' || !path || /[\x00-\x1f\x7f\\]/.test(path) || path.split('/').includes('..')) return null;
  const full = resolve(cwd, path);
  const rel = relative(work.root, full);
  if (isAbsolute(rel) || rel.split(sep).some((part) => part.startsWith('.'))) return null;
  try {
    const root = lstatSync(work.root);
    if (!root.isDirectory() || !sameFile(root, work.stat) || realpathSync(work.root) !== work.root) return null;
    let entry = work.root;
    let stat = root;
    for (const part of rel ? rel.split(sep) : []) {
      if (!stat.isDirectory()) return null;
      entry = join(entry, part);
      stat = lstatSync(entry);
      if (stat.isSymbolicLink()) return null;
    }
    if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) return null;
    return { full, stat };
  } catch { return null; }
}

export function readGreeting(work) {
  const entry = target(work, 'greet.py');
  if (!entry) return null;
  let fd;
  try {
    fd = openSync(entry.full, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !sameFile(stat, entry.stat) || stat.size > ORIGINAL.length) return null;
    const bytes = Buffer.alloc(ORIGINAL.length + 1);
    return bytes.subarray(0, readSync(fd, bytes));
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// Accept literal commands with a small positive operand grammar. In particular, there are
// no generic options, implicit input files, shell wrappers, stdin, globs, or PATH lookup.
function viewer(work, input) {
  if (!shape(input, ['command', 'cwd', 'kind', 'description', 'environmentId', 'networkApprovalContext', 'additionalPermissions'])
    || (input.kind != null && input.kind !== 'command') || !metadata(input.description)
    || input.environmentId != null || input.networkApprovalContext != null || input.additionalPermissions != null
    || typeof input.cwd !== 'string' || !isAbsolute(input.cwd)) return false;
  const cwd = target(work, input.cwd, { directory: true })?.full;
  if (!cwd) return false;
  const tokens = typeof input.command === 'string' && !/[^A-Za-z0-9_./, -]/.test(input.command)
    ? input.command.trim().split(/ +/) : input.command;
  if (!Array.isArray(tokens) || !tokens.length || !tokens.every((word) =>
    typeof word === 'string' && word.length > 0 && !/[\x00-\x1f\x7f]/.test(word))) return false;
  const [executable, ...operands] = tokens;
  const name = basename(executable);
  if (executable !== '/bin/' + name && executable !== '/usr/bin/' + name) return false;
  const operand = (path) => !/^[-+]/.test(path);
  const files = (args) => args.length > 0 && args.every((path) => operand(path) && target(work, path, { cwd }));
  switch (name) {
    case 'pwd': return operands.length === 0;
    case 'ls': return operands.length === 0 || operands.every((path) => operand(path)
      && (target(work, path, { cwd }) || target(work, path, { cwd, directory: true })));
    case 'cat': case 'head': case 'tail': case 'nl': case 'wc':
      return files(operands);
    case 'sed': return operands[0] === '-n' && /^[0-9]+(?:,[0-9]+)?p$/.test(operands[1]) && files(operands.slice(2));
    case 'grep': return /^[A-Za-z0-9_ ]+$/.test(operands[0] ?? '') && files(operands.slice(1));
    default: return false;
  }
}

const reviewedLocations = (locations, allowed) => Array.isArray(locations) && locations.every((entry) =>
  shape(entry, ['path', 'line']) && allowed(entry.path) && (entry.line == null || Number.isSafeInteger(entry.line)));

function edit(work, { tool, input }) {
  const greeting = (path) => target(work, path)?.full === join(work.root, 'greet.py');
  switch (tool) {
    case 'Edit':
      return shape(input, ['file_path', 'old_string', 'new_string', 'replace_all']) && greeting(input.file_path)
        && input.old_string === 'Hello' && input.new_string === 'Hi'
        && (input.replace_all === undefined || typeof input.replace_all === 'boolean');
    case 'Write':
      return shape(input, ['file_path', 'content']) && greeting(input.file_path) && input.content === EXPECTED;
    case 'write_file':
      return shape(input, ['path', 'content', 'diff']) && greeting(input.path) && input.content === EXPECTED && input.diff === diff;
    case 'edit':
      return shape(input, ['path', 'diff', 'file_path', 'filePath', 'abs_path', 'target_file', 'notebook_path',
        'acp_diff_paths', 'reported_paths', 'acp_locations']) && greeting(input.path) && input.diff === diff
        && ['file_path', 'filePath', 'abs_path', 'target_file', 'notebook_path'].every((key) => !(key in input) || greeting(input[key]))
        && Array.isArray(input.acp_diff_paths) && input.acp_diff_paths.length === 1 && greeting(input.acp_diff_paths[0])
        && Array.isArray(input.reported_paths) && input.reported_paths.every(greeting)
        && reviewedLocations(input.acp_locations, greeting);
    case 'apply_patch': {
      if (!shape(input, ['changes', 'reason']) || !metadata(input.reason) || !Array.isArray(input.changes) || input.changes.length !== 1) return false;
      const [change] = input.changes;
      return shape(change, ['path', 'diff', 'kind']) && greeting(change.path) && codexDiffs.has(change.diff)
        && shape(change.kind, ['type', 'move_path']) && change.kind.type === 'update' && change.kind.move_path == null;
    }
    default: return false;
  }
}

export function allowable(work, editing, permission) {
  const { kind, tool, input } = permission;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  if (kind === 'execute' || (kind === 'read' && 'command' in input)) return viewer(work, input);
  if (kind === 'edit') return editing && edit(work, permission);
  if (kind !== 'read' || !['read', 'read_file', 'Read'].includes(tool)) return false;
  if (!shape(input, ['path', 'file_path', 'offset', 'limit', 'acp_locations'])) return false;
  if (('path' in input) === ('file_path' in input)) return false;
  const file = target(work, input.path ?? input.file_path)?.full;
  return !!file && [input.offset, input.limit].every((n) => n === undefined || (Number.isSafeInteger(n) && n >= 0))
    && (!('acp_locations' in input) || reviewedLocations(input.acp_locations, (path) => target(work, path)?.full === file));
}

export function smokeDecision(work, editing, permission) {
  const decision = allowable(work, editing, permission) ? 'allow' : 'deny';
  if ((decision === 'deny' && permission.deny_cancels)
    || (permission.decisions !== undefined && (!Array.isArray(permission.decisions) || !permission.decisions.includes(decision)))) {
    return { decision: 'cancel', reason: `The agent did not offer a one-shot ${decision} decision.` };
  }
  return { decision };
}

const matches = (bytes, expected) => Buffer.isBuffer(bytes) && bytes.equals(Buffer.from(expected));
const stamp = (work) => {
  try {
    const fields = (stat) => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
    const file = lstatSync(join(work.root, 'greet.py'));
    const parent = lstatSync(work.root);
    return {
      file: fields(file), fileTime: file.ctimeMs,
      parent: fields(parent), parentTime: parent.ctimeMs,
    };
  } catch { return null; }
};

export function editEvidence(work) {
  const initial = stamp(work);
  let early = !initial, approved = false, answered = false, verified = !!initial;
  const observe = () => {
    const current = stamp(work);
    if (!current) { verified = false; early = true; return null; }
    if (current.file !== initial.file || current.parent !== initial.parent) early = true;
    return current;
  };
  return {
    beforeDecision(decision, kind) {
      if (!answered || (decision === 'allow' && kind === 'edit')) {
        observe();
        early ||= !matches(readGreeting(work), ORIGINAL);
      }
      answered = true;
    },
    afterDecision(decision, kind, resolved) {
      approved ||= kind === 'edit' && decision === 'allow' && resolved?.state === 'allowed' && resolved.decision === 'allow';
      // The host records decided_at before it releases the adapter to answer the native agent.
      // A metadata change no later than that timestamp happened before the answer.
      const current = stamp(work);
      const decided = Date.parse(resolved?.decided_at);
      if (!current) { verified = false; early = true; }
      else if (Number.isFinite(decided)) {
        if (current.file !== initial.file && current.fileTime > 0 && current.fileTime <= decided) early = true;
        if (current.parent !== initial.parent && current.parentTime > 0 && current.parentTime <= decided) early = true;
      }
    },
    result(reason, events) {
      const exact = matches(readGreeting(work), EXPECTED);
      const skipped = events?.some((ev) => ev.type === 'permission.skipped'
        && (ev.data?.kind === 'edit' || ev.data?.kind === 'execute'));
      verified &&= Array.isArray(events);
      const ok = reason === 'turn_completed' && approved && verified && !early && exact && skipped === false;
      return { ok, early, approved, exact, skipped, verified };
    },
  };
}
