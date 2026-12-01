import { createHash } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { publishSecretShapes } from './secret-shapes.js';
import { ancestryKeys, directoriesOverlap } from './checkpoint-workspace.js';
import { ApiError, newId } from './util.js';

// The built-in provider endpoints are configured with base_url, a field rather than an env key.
export const PROFILE_KEYS = Object.freeze(['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'XDG_CONFIG_HOME', 'HOME']);
const sharedKeys = ['XDG_CONFIG_HOME', 'HOME'];
const agentKeys = new Map([
  ['claude', ['CLAUDE_CONFIG_DIR', ...sharedKeys]],
  ['codex', ['CODEX_HOME', ...sharedKeys]],
  ['codex-local', ['CODEX_HOME', ...sharedKeys]],
  ['gemini', ['GEMINI_CLI_HOME', ...sharedKeys]],
]);
const credentialKey = /KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i;
// AKIA, ASIA, ghp_, github_pat_ and -----BEGIN match the publish guard's spelling, including inside a longer word.
// sk- keeps a token boundary, and stays case-insensitive, so flask-config still saves.
const credentialLiteral = (value) =>
  /(?:^|[^A-Za-z0-9_])sk-/i.test(value) || /AKIA|ASIA|ghp_|github_pat_|-----BEGIN/.test(value);
const hyphenLabel = /^[a-z]+(?:-[a-z]+)+$/;
// One path segment: 32 or more of A-Z a-z 0-9 + = _ -, except a lowercase hyphenated label.
function longSegment(value) {
  return String(value).split('/').some((segment) =>
    (segment.match(/[A-Za-z0-9+/=_-]{32,}/g) || []).some((run) => !hyphenLabel.test(run)));
}
// Across slashes: 32 or more standard Base64 characters, when the run contains + or =,
// or two or more slash parts mix capitals with lowercase letters or digits.
function acrossSlashes(value) {
  return (String(value).match(/[A-Za-z0-9+/=]{32,}/g) || []).some((run) => {
    if (run.includes('+') || run.includes('=')) return true;
    const mixed = run.split('/').filter((part) => part && /[A-Z]/.test(part) && /[a-z0-9]/.test(part));
    return mixed.length >= 2;
  });
}
const credentialValue = (value) =>
  publishSecretShapes.some(([pattern]) => pattern.test(value))
  || credentialLiteral(value)
  || longSegment(value)
  || acrossSlashes(value);
export function credentialShaped(value) {
  return credentialValue(String(value ?? ''));
}
// Which rule refuses a value, or '' when the value is allowed. Tests use this to separate the rules.
export function credentialClass(value) {
  const text = String(value ?? '');
  if (publishSecretShapes.some(([pattern]) => pattern.test(text))) return 'shape';
  if (credentialLiteral(text)) return 'literal';
  if (longSegment(text)) return 'segment';
  if (acrossSlashes(text)) return 'across';
  return '';
}
const credential = (key) => new ApiError(422, 'credential_in_profile', 'Profiles accept configuration folders and reject credential-shaped entries.',
  'Remove this entry and configure the login through the agent.', key);
const badField = (field, message, fix) => new ApiError(422, 'bad_field', message, fix, field);
const storageError = () => new ApiError(500, 'profiles_storage_error', 'The host could not read or write valid profile data.',
  'Check profiles.json in the host folder, then restart the host.');

const namePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const validName = (name) => typeof name === 'string' && namePattern.test(name);
function checkName(name) {
  if (typeof name === 'string' && credentialValue(name)) throw credential('name');
  if (!validName(name)) {
    throw badField('name', 'A profile name needs 1 to 64 letters, digits, underscores or hyphens and must start with a letter or digit.',
      'Choose a short name such as "work".');
  }
}

function checkFolder(key, path, { recheck = false } = {}) {
  try {
    const cwd = realpathSync(path);
    const stat = lstatSync(cwd, { bigint: true });
    if (stat.isDirectory()) return { cwd, id: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` };
  } catch { /* invalid or unavailable folder */ }
  if (recheck) throw changedFolder(key);
  throw badField(key, 'The profile path does not point to an existing folder.', 'Use an absolute path to a folder on the host.');
}

function checkEnv(env, { saving = false } = {}) {
  if (!env || typeof env !== 'object' || Array.isArray(env) || !Object.keys(env).length) {
    throw badField('env', 'A profile needs at least one environment setting.', 'Send an object using the allowed keys from profiles.list.');
  }
  const entries = Object.entries(env);
  for (const [key, value] of entries) {
    if (credentialValue(key)) throw credential('env');
    if (credentialKey.test(key) || (typeof value === 'string' && credentialValue(value))) throw credential(key);
  }
  const validated = {};
  for (const [key, value] of entries) {
    if (!PROFILE_KEYS.includes(key)) throw badField(key, 'This environment key is unavailable for profiles.',
      'Use an allowed key from profiles.list.');
    if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) {
      throw badField(key, 'The profile value must be a path string.', 'Use an absolute path to a folder on the host.');
    }
    const path = saving && (value === '~' || value.startsWith('~/')) ? homedir() + (value.length === 1 ? '' : sep + value.slice(2)) : value;
    if (credentialValue(path)) throw credential(key);
    if (!isAbsolute(path)) throw badField(key, 'The profile path must be absolute.', 'Use an absolute path or a path starting with "~/".');
    validated[key] = path;
  }
  return validated;
}

const changedFolder = (key) => new ApiError(409, 'profile_folder_changed',
  'The profile path no longer identifies the saved folder, or the profile predates folder verification.',
  'Close sessions using this profile, verify the intended folder and save the profile again.', key);
const overlapError = () => new ApiError(409, 'profile_workspace_overlap',
  'The session workspace and a saved configuration folder overlap.',
  'Use separate workspace and configuration folders.', 'cwd');
const publicAgent = (agent) => (typeof agent === 'string' && !credentialValue(agent) ? agent : 'unknown');
const publicEntry = (entry, shown = entry.name) => entry.unavailable
  ? { name: shown, agent: publicAgent(entry.agent), unavailable: true }
  : { name: entry.name, agent: entry.agent, env: entry.env };
const stringEnv = (env) => env && typeof env === 'object' && !Array.isArray(env)
  ? Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === 'string'))
  : {};
function legacyProfileId(name, folders, env) {
  const marker = folders
    ? Object.keys(folders).sort().map((key) => `${key}=${folders[key].cwd}:${folders[key].id}`).join('\n')
    : Object.keys(env).sort().map((key) => `${key}=${env[key]}`).join('\n');
  return 'prf_' + createHash('sha256').update(`${name}\n${marker}`).digest('hex').slice(0, 12);
}
const persisted = (entry) => (entry.unavailable ? entry.stored : entry);
const workspaceOverlap = (workspace, cwd) => directoriesOverlap(workspace?.cwd, cwd)
  || (typeof workspace?.checkpoint_workspace === 'string' && ancestryKeys(cwd).includes(workspace.checkpoint_workspace));
function storedFolders(record) {
  const folders = record?.folders;
  if (!folders || typeof folders !== 'object' || Array.isArray(folders)) return undefined;
  const kept = {};
  for (const [key, folder] of Object.entries(folders)) {
    if (credentialValue(key)) continue;
    if (typeof folder?.cwd !== 'string' || !isAbsolute(folder.cwd) || credentialValue(folder.cwd)) continue;
    if (typeof folder.id !== 'string' || !folder.id) continue;
    kept[key] = { cwd: folder.cwd, id: folder.id };
  }
  return Object.keys(kept).length ? kept : undefined;
}

function realpathIfPresent(path) {
  try { return realpathSync(path); } catch { return path; }
}

export class Profiles {
  #file;
  #holds = new Set();
  #workspaces = new Set();
  #handles = new Map();

  constructor(home, adapters, sessions) {
    this.#file = join(home, 'profiles.json');
    this.adapters = adapters;
    this.sessions = sessions;
  }

  #all() {
    let fd;
    try {
      fd = openSync(this.#file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) throw storageError();
      if ((stat.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
      const records = JSON.parse(readFileSync(fd, 'utf8'));
      if (!Array.isArray(records)) throw storageError();
      const entries = new Map();
      for (const record of records) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) throw storageError();
        const { name, agent, env, folders, id } = record;
        if (!validName(name) || entries.has(name)) throw storageError();
        try {
          if (credentialValue(name)) throw credential('name');
          if (typeof agent !== 'string' || !agent) throw storageError();
          if (credentialValue(agent)) throw credential('agent');
          const paths = checkEnv(env);
          if (folders !== undefined) {
            if (!folders || typeof folders !== 'object' || Array.isArray(folders)
              || Object.keys(folders).length !== Object.keys(paths).length) throw storageError();
            for (const key of Object.keys(paths)) {
              const folder = folders[key];
              if (typeof folder?.cwd !== 'string' || !isAbsolute(folder.cwd) || typeof folder.id !== 'string') throw storageError();
              if (credentialValue(folder.cwd)) throw credential(key);
            }
          }
          entries.set(name, {
            name, agent, env: paths, folders,
            id: typeof id === 'string' && id ? id : legacyProfileId(name, folders, paths),
          });
        } catch (err) {
          if (err instanceof ApiError && err.code === 'credential_in_profile') {
            const folders = storedFolders(record);
            entries.set(name, {
              name, agent, env: stringEnv(env), unavailable: true, stored: record,
              ...(folders ? { folders } : {}),
            });
            continue;
          }
          throw storageError();
        }
      }
      this.#assignHandles(entries);
      return entries;
    } catch (err) {
      if (fd !== undefined || err.code !== 'ENOENT') throw storageError();
      return new Map();
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  #save(entries) {
    const tmp = this.#file + '.' + newId('tmp');
    let fd;
    try {
      fd = openSync(tmp, 'wx', 0o600);
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify([...entries.values()].map(persisted), null, 2) + '\n');
      renameSync(tmp, this.#file);
    } catch {
      throw storageError();
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
        rmSync(tmp, { force: true });
      }
    }
  }

  list() {
    const entries = this.#all();
    const allowed_keys_by_agent = Object.fromEntries([...this.adapters]
      .filter(([, adapter]) => adapter.supports_profile !== false)
      .map(([id]) => [id, agentKeys.get(id) || (id === 'mock' ? PROFILE_KEYS : sharedKeys)]));
    return {
      profiles: [...entries.values()].map((entry) => publicEntry(entry, this.#shownName(entry))),
      allowed_keys: PROFILE_KEYS, allowed_keys_by_agent,
    };
  }

  set({ name, agent, env }) {
    checkName(name);
    if (credentialValue(agent)) throw credential('agent');
    const adapter = this.adapters.get(agent);
    if (!adapter) throw badField('agent', 'No adapter has this agent id.', 'Use an agent id from agents.list.');
    if (adapter.supports_profile === false) {
      throw badField('agent', 'This agent uses the host’s configured model endpoint and does not accept an environment profile.',
        'Choose an adapter that runs a vendor program.');
    }
    const paths = checkEnv(env, { saving: true });
    const relevant = agentKeys.get(agent);
    if (relevant && !Object.keys(paths).some((key) => relevant.includes(key))) {
      throw badField('env', 'Include a configuration key for this agent.', `Use ${relevant.join(', ')}.`);
    }
    const folders = Object.fromEntries(Object.entries(paths).map(([key, path]) => {
      const folder = checkFolder(key, path);
      if (credentialValue(folder.cwd)) throw credential(key);
      for (const session of this.sessions.values()) {
        if (session.state !== 'closed' && workspaceOverlap(session, folder.cwd)) throw overlapError();
      }
      for (const workspace of this.#workspaces) {
        if (workspaceOverlap(workspace, folder.cwd)) throw overlapError();
      }
      return [key, folder];
    }));
    const entry = { name, agent, env: paths, folders, id: newId('prf') };
    const entries = this.#all();
    const existing = entries.get(name);
    if (existing && !existing.unavailable) {
      const keys = Object.keys(entry.env);
      if (existing.agent === agent && keys.length === Object.keys(existing.env).length
        && keys.every((key) => paths[key] === existing.env[key] && folders[key].cwd === existing.folders?.[key]?.cwd
          && folders[key].id === existing.folders[key].id)) return publicEntry(existing);
      this.#requireUnused(name);
    } else if (existing) this.#requireUnused(name);
    entries.set(name, entry);
    this.#save(entries);
    return publicEntry(entry);
  }

  delete(token) {
    const entries = this.#all();
    const real = entries.has(token) ? token : this.#nameForHandle(token);
    if (!real) {
      if (!validName(token)) {
        throw badField('name', 'A profile name needs 1 to 64 letters, digits, underscores or hyphens and must start with a letter or digit.',
          'Choose a short name such as "work".');
      }
      return { name: token, deleted: true };
    }
    this.#requireUnused(real);
    if (entries.delete(real)) this.#save(entries);
    const shown = credentialValue(real) ? this.#handles.get(real) : real;
    return { name: shown || token, deleted: true };
  }

  #requireUnused(name) {
    if ([...this.#holds].some((names) => names.has(name))
      || [...this.sessions.values()].some((session) => !session._peer_id && session.state !== 'closed' && session.profile === name)) {
      throw new ApiError(409, 'profile_in_use', 'A session is using this profile.',
        'Close sessions that use it and wait for any creation in progress, or choose another profile.', 'name');
    }
  }

  idFor(profile) {
    if (typeof profile !== 'string' || !profile) return undefined;
    const entry = this.#all().get(profile);
    return entry && !entry.unavailable ? entry.id : undefined;
  }

  envFor(profile, agent, { recheck = false } = {}) {
    if (profile === undefined) return undefined;
    const entry = typeof profile === 'string' && profile ? this.#all().get(profile) : undefined;
    if (entry?.unavailable) {
      throw new ApiError(422, 'credential_in_profile', 'This saved profile no longer passes the credential check.',
        'Delete it with profiles.delete, or replace it with a folder path that passes the check.', 'profile');
    }
    if (!entry) throw new ApiError(422, 'unknown_profile', 'No profile has that name.', 'Use a name from profiles.list.', 'profile');
    if (entry.agent !== agent) throw new ApiError(422, 'profile_agent_mismatch', 'This profile belongs to a different agent.',
      'Choose a profile listed for this agent.', 'profile');
    if (this.adapters.get(agent)?.supports_profile === false) {
      throw badField('profile', 'This adapter does not accept an environment profile.', 'Use an adapter that runs a vendor program.');
    }
    return Object.fromEntries(Object.entries(entry.env).map(([key, path]) => {
      const current = checkFolder(key, path, { recheck });
      const saved = entry.folders?.[key];
      if (!saved || current.cwd !== saved.cwd || current.id !== saved.id) throw changedFolder(key);
      return [key, saved.cwd];
    }));
  }

  // The id the parent stored is checked here, at the same point the name is held.
  inherit(profile, agent, expectedId) {
    const entry = typeof profile === 'string' && profile ? this.#all().get(profile) : undefined;
    if (entry?.unavailable) {
      throw new ApiError(422, 'credential_in_profile', 'This saved profile no longer passes the credential check.',
        'Delete it with profiles.delete, or replace it with a folder path that passes the check.', 'profile');
    }
    if (!entry || entry.id !== expectedId || entry.agent !== agent) throw explicitProfile();
    try {
      return this.envFor(profile, agent);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'credential_in_profile' || err.code === 'profile_folder_changed')) throw err;
      throw explicitProfile();
    }
  }

  assertWorkspace(workspace) {
    for (const entry of this.#all().values()) {
      const paths = [];
      for (const [key, path] of Object.entries(entry.env || {})) {
        if (typeof entry.folders?.[key]?.cwd === 'string') paths.push(entry.folders[key].cwd);
        if (typeof path === 'string') paths.push(realpathIfPresent(path));
      }
      for (const folder of Object.values(entry.folders || {})) {
        if (typeof folder?.cwd === 'string') paths.push(folder.cwd);
      }
      for (const path of paths) {
        if (workspaceOverlap(workspace, path)) throw overlapError();
      }
    }
  }

  async withWorkspace(workspace, run) {
    this.assertWorkspace(workspace);
    const hold = { ...workspace };
    this.#workspaces.add(hold);
    try { return await run(); }
    finally { this.#workspaces.delete(hold); }
  }

  // Lock profile definitions across worktree setup and the creation of all racers.
  async duringCreate(selections, create) {
    const names = new Set();
    for (const selection of selections) {
      if (selection.profile === undefined) continue;
      if (Object.hasOwn(selection, 'expected_profile_id')) this.inherit(selection.profile, selection.agent, selection.expected_profile_id);
      else this.envFor(selection.profile, selection.agent);
      names.add(selection.profile);
    }
    this.#holds.add(names);
    try { return await create(); }
    finally { this.#holds.delete(names); }
  }

  #assignHandles(entries) {
    const taken = new Set(entries.keys());
    for (const entry of entries.values()) {
      if (entry.unavailable && credentialValue(entry.name)) this.#handleFor(entry.name, taken);
    }
  }

  #handleFor(name, taken) {
    const current = this.#handles.get(name);
    if (current && !taken.has(current)) return current;
    const used = new Set([...this.#handles.values(), ...taken]);
    let n = 1;
    let handle = `unavailable-${n}`;
    while (used.has(handle)) {
      n += 1;
      handle = `unavailable-${n}`;
    }
    this.#handles.set(name, handle);
    return handle;
  }

  #nameForHandle(token) {
    for (const [name, handle] of this.#handles) if (handle === token) return name;
    return undefined;
  }

  #shownName(entry) {
    if (!(entry.unavailable && credentialValue(entry.name))) return entry.name;
    const handle = this.#handles.get(entry.name);
    if (!handle) throw storageError();
    return handle;
  }
}

function explicitProfile() {
  return new ApiError(422, 'profile_replaced',
    'Name the profile explicitly so this spawn does not choose an account on its own.',
    'Name the profile in the spawn request.', 'profile');
}
