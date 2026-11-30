import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { publishSecretShapes } from './secret-shapes.js';
import { ApiError, newId } from './util.js';

// The built-in provider endpoints are configured with base_url, a field rather than an env key.
export const PROFILE_KEYS = Object.freeze(['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'XDG_CONFIG_HOME', 'HOME']);
const credentialKey = /KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i;
const credentialValue = (value) => /sk-|AKIA|ghp_|github_pat_|-----BEGIN|[A-Za-z0-9+_-]{32,}/.test(value)
  || (!isAbsolute(value) && /^[A-Za-z0-9+/]{32,}={0,2}$/.test(value))
  // A slash can be a folder separator. For absolute paths, recognize a standard
  // base64 run spanning separators when it has a plus or padding.
  || (value.match(/[A-Za-z0-9+/]+={0,2}/g) || []).some((run) =>
    run.replace(/=+$/, '').length >= 32 && (run.includes('+') || run.endsWith('=')))
  || publishSecretShapes.some(([pattern]) => pattern.test(value));
const credential = (key) => new ApiError(422, 'credential_in_profile', 'Profiles accept configuration folders and reject credential-shaped entries.',
  'Remove this entry and configure the login through the agent.', key);
const badField = (field, message, fix) => new ApiError(422, 'bad_field', message, fix, field);
const storageError = () => new ApiError(500, 'profiles_storage_error', 'The host could not read or write valid profile data.',
  'Check profiles.json in the host folder, then restart the host.');

function checkName(name) {
  if (typeof name === 'string' && credentialValue(name)) throw credential('name');
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
    throw badField('name', 'A profile name needs 1 to 64 letters, digits, underscores or hyphens and must start with a letter or digit.',
      'Choose a short name such as "work".');
  }
}

function checkFolder(key, path) {
  try { if (statSync(path).isDirectory()) return; } catch { /* invalid or unavailable folder */ }
  throw badField(key, 'The profile path does not point to an existing folder.', 'Use an absolute path to a folder on the host.');
}

function checkEnv(env, { saving = false } = {}) {
  if (!env || typeof env !== 'object' || Array.isArray(env) || !Object.keys(env).length) {
    throw badField('env', 'A profile needs at least one environment setting.', 'Send an object using the allowed keys from profiles.list.');
  }
  const entries = Object.entries(env);
  for (const [key, value] of entries) {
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
    if (saving) checkFolder(key, path);
    validated[key] = path;
  }
  return validated;
}

export class Profiles {
  #file;
  #entries;
  #holds = new Set();

  constructor(home, adapters, sessions) {
    this.#file = join(home, 'profiles.json');
    this.adapters = adapters;
    this.sessions = sessions;
  }

  #all() {
    if (this.#entries) return this.#entries;
    let fd;
    try {
      fd = openSync(this.#file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!fstatSync(fd).isFile()) throw storageError();
      fchmodSync(fd, 0o600);
      const records = JSON.parse(readFileSync(fd, 'utf8'));
      if (!Array.isArray(records)) throw storageError();
      const entries = new Map();
      for (const { name, agent, env } of records) {
        checkName(name);
        if (entries.has(name) || typeof agent !== 'string' || !agent || credentialValue(agent)) throw storageError();
        entries.set(name, { name, agent, env: checkEnv(env) });
      }
      this.#entries = entries;
    } catch (err) {
      if (fd !== undefined || err.code !== 'ENOENT') throw storageError();
      this.#entries = new Map();
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return this.#entries;
  }

  #save(entries) {
    const tmp = this.#file + '.' + newId('tmp');
    let fd;
    try {
      fd = openSync(tmp, 'wx', 0o600);
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify([...entries.values()], null, 2) + '\n');
      renameSync(tmp, this.#file);
      this.#entries = entries;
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
    return { profiles: [...this.#all().values()], allowed_keys: PROFILE_KEYS };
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
    const entry = { name, agent, env: checkEnv(env, { saving: true }) };
    const entries = new Map(this.#all());
    const existing = entries.get(name);
    if (existing) {
      const keys = Object.keys(entry.env);
      if (existing.agent === agent && keys.length === Object.keys(existing.env).length
        && keys.every((key) => entry.env[key] === existing.env[key])) return existing;
      this.#requireUnused(name);
    }
    entries.set(name, entry);
    this.#save(entries);
    return entry;
  }

  delete(name) {
    checkName(name);
    this.#requireUnused(name);
    const entries = new Map(this.#all());
    if (entries.delete(name)) this.#save(entries);
    return { name, deleted: true };
  }

  #requireUnused(name) {
    if ([...this.#holds].some((names) => names.has(name))
      || [...this.sessions.values()].some((session) => !session._peer_id && session.state !== 'closed' && session.profile === name)) {
      throw new ApiError(409, 'profile_in_use', 'A session is using this profile.',
        'Close sessions that use it and wait for any creation in progress, or choose another profile.', 'name');
    }
  }

  envFor(profile, agent) {
    if (profile === undefined) return undefined;
    const entry = this.#all().get(profile);
    if (!entry) throw new ApiError(422, 'unknown_profile', 'No profile has that name.', 'Use a name from profiles.list.', 'profile');
    if (entry.agent !== agent) throw new ApiError(422, 'profile_agent_mismatch', 'This profile belongs to a different agent.',
      'Choose a profile listed for this agent.', 'profile');
    if (this.adapters.get(agent)?.supports_profile === false) {
      throw badField('profile', 'This adapter does not accept an environment profile.', 'Use an adapter that runs a vendor program.');
    }
    for (const [key, path] of Object.entries(entry.env)) checkFolder(key, path);
    return entry.env;
  }

  // Lock profile definitions across worktree setup and the creation of all racers.
  async duringCreate(selections, create) {
    const names = new Set();
    for (const { profile, agent } of selections) {
      if (profile === undefined) continue;
      this.envFor(profile, agent);
      names.add(profile);
    }
    this.#holds.add(names);
    try { return await create(); }
    finally { this.#holds.delete(names); }
  }
}
