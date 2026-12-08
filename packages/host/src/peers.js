// Peer credentials stay in the host directory. Every request uses the configured origin,
// the peer's advertised route, and a device token scoped by both hosts.
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync,
  readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { NEW_FILE_LIMIT } from './changes.js';
import { requireScope } from './devices.js';
import { requestPeer } from './peer-request.js';
import { ApiError, newId, now } from './util.js';

export const forbidden = () => new ApiError(403, 'op_not_forwardable',
  'This operation cannot be forwarded.', 'Choose a non-streaming operation advertised by the peer outside peers, devices and terminals.', 'op');

export class PeerReply {
  constructor(status, body, contentType) {
    this.status = status;
    this.body = body;
    this.contentType = contentType;
  }
}

const badField = (field, message, fix) => new ApiError(400, 'bad_field', message, fix, field);
const unreachable = () => new ApiError(502, 'peer_unreachable', 'The peer did not answer.',
  'Check the peer URL and whether its host is running.');
const peerTimedOut = 'The forwarding deadline expired while the peer’s reply was still pending.';
export const badReply = () => new ApiError(502, 'peer_bad_response', 'The peer did not return the expected Cortex response.',
  'Check the peer URL and update the peer host if necessary.');

export function httpOrigin(value) {
  // new URL, not URL.parse: Node 22.0 lacks URL.parse, and the site says Node.js 22 or later (site round 16 codex F5).
  let url = null;
  if (typeof value === 'string') try { url = new URL(value); } catch { url = null; }
  if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.href === url.origin + '/') return url.origin;
  return null;
}

const publicPeer = ({ name, url, last_reach }) => ({ name, url, last_reach });
const blockedName = /^(peers|devices|terminals)(\.|$)/;
const routePattern = /^\/v1(?:\/(?:[a-zA-Z0-9_-]+|\{\w+\}))*$/;
const blockedPath = /^\/v1\/(peers|devices|terminals|pair|events)(\/|$)/;
const methods = ['get', 'post', 'put', 'patch', 'delete'];
const MAX_REPLY_BYTES = 2_000_000;
const MAX_CALLS_PER_PEER = 8;
export const DEFAULT_DEADLINE = 3000;
export const GIT_COMMAND_TIMEOUT = 15_000;
// stopChild waits this long for a launching session's process group (agents/proc.js).
export const LAUNCH_STOP_TIMEOUT = 5_000;
const SESSION_WORK_DEADLINE = 180_000;
const GIT_WRITE_DEADLINES = new Map([
  ['git.commit', 90_000], ['git.push', 100_000], ['git.pr', 130_000],
]);
// Leave time for Git, agent shutdown, and checkpoint Git operations plus the restore worker.
const SESSION_WRITE_DEADLINES = new Map([
  ['sessions.create', 120_000], ['sessions.spawn', 120_000],
  ['sessions.close', SESSION_WORK_DEADLINE], ['sessions.restore', SESSION_WORK_DEADLINE],
]);
const gitDeadline = (stages) => stages * GIT_COMMAND_TIMEOUT + DEFAULT_DEADLINE;
const OPERATION_DEADLINES = new Map([
  ['host.info', 3 * 8000 + DEFAULT_DEADLINE], ['agents.list', 3 * 8000 + DEFAULT_DEADLINE],
  ['memory.status', 8000 + DEFAULT_DEADLINE], ['memory.propose', 90_000],
  ['folders.inspect', gitDeadline(4)], ['sessions.checkpoints', gitDeadline(1)],
  // Checkout binding takes six stages. Status then runs checkout and gh in parallel
  // before one parallel batch of probes. Review resolves the base before reading its diff.
  ['git.status', gitDeadline(6 + 3 + 1)], ['git.review', gitDeadline(6 + 3 + 5 + 2)],
  // No HEAD and skip-worktree: config, discovery, metadata, both index reads, init, index-info, skip-worktree, empty tree, diff batch, and new-file diffs.
  ['sessions.changes', gitDeadline(1 + 1 + 1 + 2 + 1 + 1 + 1 + 1 + 1 + NEW_FILE_LIMIT)],
  ['sessions.purge_checkpoints', SESSION_WORK_DEADLINE],
  // Race allow: race repo, checkout, repository, dirty check, tip, ignored paths, merge, rev-parse, checkout, show.
  ['permissions.decide', gitDeadline(5 + 4 + 4 + 3 + 1 + 2 + 1 + 1 + 4 + 1)],
  ['permissions.list', SESSION_WORK_DEADLINE], ['races.get', SESSION_WORK_DEADLINE],
  // Two racers: inspect, both prepares and creates, then the second racer's removal, branch delete, and recovery.
  ['races.create', gitDeadline(4 + 2 * (8 + 6) + 7 + 1 + 3)],
  // Compare without stored identity or base: source setup, both racers, reflog batch, cat-file, both snapshots.
  ['races.compare', gitDeadline(6 + 2 * 7 + 1 + 1 + 2 * 6)],
  // Build recovery, then that compare walk, an existing-branch rebuild, and removal of the merge worktree.
  ['races.merge', gitDeadline(16 + 6 + 2 * 7 + 1 + 1 + 2 * 6 + 1 + 8 + 6 + 1 + 2 + 1 + 1 + 1 + 1 + 7)],
  // Apply aborts an in-progress merge, then rechecks the repo, tip, checkout, dirtiness, and diff.
  ['races.apply', gitDeadline(11 + 5 + 1 + 4 + 3 + 1)],
  // Cancel waits out a launching worktree's prepare, create, stop, and kept branch.
  ['plans.cancel', gitDeadline(8 + 6 + 2) + LAUNCH_STOP_TIMEOUT],
  // A push test may be queued behind 128 other sends. The owner can test 64
  // subscriptions, with at most four sends in flight and 375 ms of removal retry delays.
  ['push.test', (128 + 64) / 4 * (10_000 + 375) + DEFAULT_DEADLINE],
]);
const unavailableJournal = () => new ApiError(503, 'peer_action_journal_unavailable',
  'The host could not safely read or save its peer Git action journal.',
  'Check peer-actions.json in the host home and inspect the peer for earlier Git actions before retrying.');
const memoryFilePrefix = 'peer-memory-';
const memoryForwardFix = (file) => 'Wait for the earlier forward to stop and inspect the peer’s Cortex OS review queue. ' +
  `If it is safe to retry, stop this host, remove ${basename(file)} from its host home, and restart it.`;
const unavailableMemoryJournal = () => new ApiError(503, 'peer_memory_journal_unavailable',
  'The host could not safely save or clear its forwarded memory record.',
  'Check that the host home is writable and inspect its peer-memory records and the peer’s review queue before retrying.');
const fileIdentity = (stat) => `${stat.dev}:${stat.ino}`;

function privateDirectory(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || resolve(path) !== path || stat.uid !== BigInt(process.geteuid?.() ?? stat.uid)) {
    throw new Error('The peer credential directory is not a private local directory.');
  }
  return fileIdentity(stat);
}

function readCredentials(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const first = fstatSync(fd, { bigint: true });
    if (!first.isFile() || first.nlink !== 1n || first.uid !== BigInt(process.geteuid?.() ?? first.uid) ||
        first.size > BigInt(MAX_REPLY_BYTES)) throw new Error('The peer credential file is not a private regular file.');
    fchmodSync(fd, 0o600);
    const current = fstatSync(fd, { bigint: true });
    const bytes = Buffer.alloc(Number(current.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (offset !== Number(current.size) || fileIdentity(after) !== fileIdentity(current) ||
        after.size !== current.size || after.mtimeNs !== current.mtimeNs) {
      throw new Error('The peer credential file changed while it was read.');
    }
    return JSON.parse(bytes.subarray(0, offset).toString('utf8'));
  } finally {
    closeSync(fd);
  }
}

function withStoreLock(home, use) {
  const file = join(home, 'peers.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      writeFileSync(fd, String(process.pid));
      fsyncSync(fd);
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      if (error.code !== 'EEXIST' || attempt) throw error;
      const stale = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      let pid;
      try {
        const stat = fstatSync(stale, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.geteuid?.() ?? stat.uid) || stat.size > 20n) {
          throw new Error('The peer credential lock is unsafe.');
        }
        const bytes = Buffer.alloc(Number(stat.size));
        readSync(stale, bytes, 0, bytes.length, 0);
        pid = Number(bytes.toString('utf8'));
      } finally { closeSync(stale); }
      try {
        process.kill(pid, 0);
        throw new Error('The peer credential store is busy.');
      } catch (check) {
        if (check.code !== 'ESRCH') throw check;
      }
      rmSync(file);
      continue;
    }
    try { return use(); }
    finally {
      closeSync(fd);
      rmSync(file, { force: true });
    }
  }
}

async function readLimited(body) {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > MAX_REPLY_BYTES) {
        await reader.cancel();
        throw badReply();
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
}

function completeGitReply(name, status, type, body) {
  if (type !== 'application/json') return false;
  let answer;
  try { answer = JSON.parse(body.toString('utf8')); } catch { return false; }
  if (status >= 400 && status < 500) {
    return typeof answer?.error?.code === 'string' && typeof answer.error.message === 'string' &&
      answer.error.code !== 'peer_outcome_unknown';
  }
  if (status !== 200 || typeof answer?.sha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(answer.sha)) return false;
  if (name === 'git.commit') return answer.branch === null || typeof answer.branch === 'string';
  return typeof answer.branch === 'string' && typeof answer.remote === 'string' &&
    (name === 'git.push' || typeof answer.url === 'string');
}

function completeMemoryReply(status, type, body) {
  if (type !== 'application/json') return false;
  let answer;
  try { answer = JSON.parse(body.toString('utf8')); } catch { return false; }
  if (status === 200) {
    return Array.isArray(answer?.candidates) && answer.candidates.every((line) => typeof line === 'string') &&
      (answer.summary === null || typeof answer.summary === 'string');
  }
  const error = answer?.error;
  return typeof error?.code === 'string' && typeof error.message === 'string' &&
    ((status >= 400 && status < 500 && error.code !== 'peer_outcome_unknown') ||
      (status === 502 && error.code === 'memory_capture_failed'));
}

function leasedStream(body, release) {
  const reader = body.getReader();
  let released = false;
  const finish = () => {
    if (released) return;
    released = true;
    release();
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          finish();
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
}

function requiresIdentityBoundSpawn(name, input, spawnParent) {
  if (name !== 'sessions.spawn') return false;
  if (typeof input?.profile === 'string' && input.profile !== '') return true;
  if (spawnParent?.known) return typeof spawnParent.profile === 'string' && spawnParent.profile !== '';
  return true;
}

function peerProfileUnsupported() {
  return new ApiError(422, 'peer_profile_unsupported',
    'The peer host is older and must be updated before a profiled spawn can be forwarded.',
    'Use a peer that advertises identity-bound profile spawning, then try the spawn again.', 'profile');
}

function operation(paths, name) {
  for (const [path, entries] of Object.entries(paths)) {
    for (const method of methods) {
      const entry = entries?.[method];
      if (entry?.operationId === name) return { path, method, entry };
    }
  }
  throw new ApiError(404, 'unknown_operation', 'The peer does not advertise this operation.',
    'Read the peer’s /openapi.json for its operation names.', 'op');
}

function requestFor(peer, { path, method, entry }, input) {
  const content = entry.responses?.['200']?.content || {};
  const streamOnly = Object.hasOwn(content, 'text/event-stream') && !Object.hasOwn(content, 'application/json');
  if (!routePattern.test(path) || blockedPath.test(path) || streamOnly) throw forbidden();
  const fields = Object.fromEntries(Object.entries(input));
  const endpoint = path.replace(/\{(\w+)\}/g, (_, key) => {
    const value = Object.hasOwn(fields, key) ? fields[key] : undefined;
    delete fields[key];
    if (typeof value !== 'string' || !value || value === '.' || value === '..' || /[/\\]/.test(value)) {
      throw badField(key, 'The peer route needs a valid path parameter.', 'Send the parameter as a single nonempty path segment.');
    }
    return encodeURIComponent(value);
  });
  const url = new URL(endpoint, peer.url);
  if (blockedPath.test(url.pathname)) throw forbidden();
  let body;
  if (method === 'get' || method === 'delete') {
    for (const [key, value] of Object.entries(fields)) {
      if (value != null) url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }
  } else {
    body = JSON.stringify(fields);
  }
  return { url, body };
}

export class Peers {
  constructor(home, ops) {
    this.home = resolve(home);
    this.homeIdentity = privateDirectory(this.home);
    this.file = join(home, 'peers.json');
    this.actionFile = join(home, 'peer-actions.json');
    this.scopes = new Map(ops.map(({ name, scope }) => [name, scope]));
    this.active = new Map();
    withStoreLock(this.home, () => {
      const prefixes = [this.file, this.actionFile].map((file) => basename(file) + '.');
      for (const name of readdirSync(this.home)) {
        const memoryTemp = /^peer-memory-[a-f0-9]{64}\.json\.[a-f0-9-]{36}\.tmp$/.test(name);
        if (!memoryTemp && !(name.endsWith('.tmp') && prefixes.some((prefix) => name.startsWith(prefix)))) continue;
        const path = join(this.home, name);
        const stat = lstatSync(path, { bigint: true });
        if (stat.isFile() && stat.nlink === 1n && stat.uid === BigInt(process.geteuid?.() ?? stat.uid)) rmSync(path);
      }
    });
    let entries = [];
    try {
      entries = readCredentials(this.file);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    this.entries = new Map(entries.map((entry) => [entry.name, { ...entry, last_reach: null }]));
    this.connections = new Map(entries.map(({ name }) => [name, new AbortController()]));
    this.actions = [];
    this.inFlightActions = new Set();
    this.actionsAvailable = true;
    try {
      const actions = readCredentials(this.actionFile);
      if (!Array.isArray(actions) || actions.some((action) => !action ||
          typeof action.id !== 'string' || !GIT_WRITE_DEADLINES.has(action.operation))) throw unavailableJournal();
      this.actions = actions;
    } catch (err) {
      if (err.code !== 'ENOENT') this.actionsAvailable = false;
    }
  }

  saveActions(next) {
    if (!this.actionsAvailable) throw unavailableJournal();
    try {
      const json = JSON.stringify(next, null, 2);
      if (Buffer.byteLength(json) > MAX_REPLY_BYTES) throw unavailableJournal();
      this.writeStore(this.actionFile, json);
    } catch { throw unavailableJournal(); }
    this.actions = next;
  }

  unresolvedActions(session) {
    return this.actions.filter((action) => action.session === session && !this.inFlightActions.has(action.id));
  }

  resolveActions(session) {
    const resolved = new Set(this.unresolvedActions(session).map(({ id }) => id));
    if (resolved.size) this.saveActions(this.actions.filter(({ id }) => !resolved.has(id)));
  }

  reserveMemoryForward(peer, session) {
    // Use the origin rather than the local name or token so peer aliases share the record.
    const key = createHash('sha256').update(JSON.stringify([peer.url, session])).digest('hex');
    const file = join(this.home, `${memoryFilePrefix}${key}.json`);
    try {
      if (privateDirectory(this.home) !== this.homeIdentity) throw unavailableMemoryJournal();
      if (lstatSync(file, { throwIfNoEntry: false })) {
        throw new ApiError(409, 'peer_memory_capture_pending', 'An earlier forwarded memory capture for this session is unresolved.',
          memoryForwardFix(file));
      }
      this.writeStore(file, JSON.stringify({ peer: peer.name, session, started_at: now() }));
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw unavailableMemoryJournal();
    }
    return file;
  }

  clearMemoryForward(file) {
    try {
      if (privateDirectory(this.home) !== this.homeIdentity) throw unavailableMemoryJournal();
      withStoreLock(this.home, () => {
        rmSync(file);
        this.syncStoreDirectory();
      });
    } catch { throw unavailableMemoryJournal(); }
  }

  syncStoreDirectory() {
    const directory = openSync(this.home, constants.O_RDONLY);
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }

  writeStore(file, json) {
    if (privateDirectory(this.home) !== this.homeIdentity) throw new Error('The peer credential directory was replaced.');
    withStoreLock(this.home, () => {
      const tmp = file + '.' + randomUUID() + '.tmp';
      try {
        writeFileSync(tmp, json, { flag: 'wx', mode: 0o600 });
        const fd = openSync(tmp, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = fstatSync(fd, { bigint: true });
          if (!stat.isFile() || stat.nlink !== 1n) throw new Error('The temporary peer store file is unsafe.');
          fchmodSync(fd, 0o600);
          fsyncSync(fd);
        } finally { closeSync(fd); }
        if (privateDirectory(this.home) !== this.homeIdentity) throw new Error('The peer credential directory was replaced.');
        renameSync(tmp, file);
        this.syncStoreDirectory();
      } finally {
        rmSync(tmp, { force: true });
      }
    });
  }

  save(entries) {
    const credentials = [...entries.values()].map(({ name, url, id, token }) => ({ name, url, id, token }));
    this.writeStore(this.file, JSON.stringify(credentials, null, 2));
    this.entries = entries;
  }

  add({ name, url, token }) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) {
      throw badField('name', 'The peer name is invalid.', 'Use up to 64 letters, digits, underscores or hyphens, starting with a letter or digit.');
    }
    const origin = httpOrigin(url);
    if (!origin) throw badField('url', 'The peer URL must be an HTTP or HTTPS origin.', 'Send the host address and port without credentials, path, query or fragment.');
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw badField('token', 'The peer requires a Cortex device token.', 'Claim a device pairing on the peer and send the returned token in the JSON body.');
    }
    const previous = this.entries.get(name);
    const peer = { name, url: origin, token, id: previous?.url === origin ? previous.id : newId('peer'), last_reach: null };
    this.save(new Map(this.entries).set(name, peer));
    this.connections.get(name)?.abort();
    this.connections.set(name, new AbortController());
    return publicPeer(peer);
  }

  list() { return { peers: [...this.entries.values()].map(publicPeer) }; }

  must(name, id) {
    const peer = this.entries.get(name);
    if (!peer || (id && id !== peer.id)) {
      throw new ApiError(404, 'unknown_peer', 'This peer registration is unavailable.',
        'Call peers.list for current peers. Start a new delegated session if its peer was replaced.', 'name');
    }
    return peer;
  }

  remove(name) {
    this.must(name);
    const next = new Map(this.entries);
    next.delete(name);
    this.save(next);
    this.connections.get(name)?.abort();
    this.connections.delete(name);
    return { name, removed: true };
  }

  record(peer, status, reachable = status !== null) {
    if (this.entries.get(peer.name) !== peer) return;
    const last_reach = { at: now(), reachable, status };
    peer.last_reach = last_reach;
  }

  operationDeadline(name, input) {
    if (name === 'sessions.wait') return DEFAULT_DEADLINE + 1000 * Math.max(1, Math.min(Number(input.timeout_s ?? 60) || 60, 600));
    return GIT_WRITE_DEADLINES.get(name) ?? SESSION_WRITE_DEADLINES.get(name) ?? OPERATION_DEADLINES.get(name) ?? DEFAULT_DEADLINE;
  }

  async call(peer, name, input, { identity, signal, recheck, delegatedSession }, { stream = false, bindSession = false, spawnParent } = {}) {
    if (blockedName.test(name) || name === 'events.feed' || (name === 'sessions.create' && Object.hasOwn(input, 'peer'))) throw forbidden();
    if (this.scopes.has(name)) requireScope(identity, this.scopes.get(name));
    const count = this.active.get(peer.name) || 0;
    if (count >= MAX_CALLS_PER_PEER) {
      throw new ApiError(429, 'peer_busy', 'This peer already has too many forwarded calls.',
        'Wait for an earlier peer call to finish, then try again.');
    }
    this.active.set(peer.name, count + 1);
    let released = false;
    let transferLease = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = (this.active.get(peer.name) || 1) - 1;
      if (remaining) this.active.set(peer.name, remaining);
      else this.active.delete(peer.name);
    };
    const signals = [this.connections.get(peer.name).signal];
    if (signal) signals.push(signal);
    const discoverySignal = AbortSignal.any([...signals, AbortSignal.timeout(DEFAULT_DEADLINE)]);
    const deadline = new AbortController();
    let spec, result, timer, memoryForward, action = null, dispatched = false, sent = false, mutates = false;
    try {
      spec = await fetch(peer.url + '/openapi.json', { redirect: 'manual', signal: discoverySignal });
      if (!spec.ok) {
        await spec.body?.cancel();
        throw badReply();
      }
      let paths;
      try { ({ paths } = JSON.parse((await readLimited(spec.body)).toString('utf8'))); }
      catch (error) {
        if (error instanceof ApiError) throw error;
        if (discoverySignal.aborted) throw unreachable();
        throw badReply();
      }
      if (!paths || typeof paths !== 'object' || Array.isArray(paths)) throw badReply();
      let route;
      try { route = operation(paths, name); }
      catch (error) {
        if (error instanceof ApiError && error.code === 'unknown_operation' && requiresIdentityBoundSpawn(name, input, spawnParent)) {
          throw peerProfileUnsupported();
        }
        throw error;
      }
      if (bindSession && !route.entry.requestBody?.content?.['application/json']?.schema?.properties?.session) throw forbidden();
      if (requiresIdentityBoundSpawn(name, input, spawnParent) && route.entry['x-cortex-spawn-profile'] !== 'id') {
        throw peerProfileUnsupported();
      }
      const { url, body } = requestFor(peer, route, input);
      requireScope(identity, route.entry['x-cortex-scope']);
      if (this.must(peer.name, peer.id) !== peer) throw unreachable();
      recheck?.();

      mutates = route.method !== 'get';
      const requestSignal = AbortSignal.any([...signals, deadline.signal]);
      timer = setTimeout(() => deadline.abort(), this.operationDeadline(name, input));
      requestSignal.throwIfAborted();
      if (name === 'memory.propose') memoryForward = this.reserveMemoryForward(peer, input.id);
      if (GIT_WRITE_DEADLINES.has(name)) {
        const entry = { id: newId('action'), peer: peer.name, session: delegatedSession || null, operation: name, started_at: now() };
        this.saveActions([...this.actions, entry]);
        action = entry;
        this.inFlightActions.add(action.id);
      }
      const planReceiptOnly = (name === 'plans.run' || name === 'plans.cancel') && !identity.scopes.includes('read');
      dispatched = true;
      result = await requestPeer(url, {
        method: route.method.toUpperCase(), body, signal: requestSignal,
        headers: {
          authorization: `Bearer ${peer.token}`, 'x-cortex-peer-call': '1',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          accept: stream ? 'text/event-stream' : 'application/json',
        },
      }, () => { sent = true; });
      sent = true;
      this.record(peer, result.status);
      if (stream && result.ok && result.headers.get('content-type')?.startsWith('text/event-stream')) {
        transferLease = true;
        const body = leasedStream(result.body, release);
        return new PeerReply(result.status, body, 'text/event-stream; charset=utf-8');
      }
      const type = result.headers.get('content-type')?.split(';')[0].trim();
      const reply = await readLimited(result.body);
      if (action) {
        if (!completeGitReply(name, result.status, type, reply)) throw badReply();
        this.saveActions(this.actions.filter(({ id }) => id !== action.id));
      }
      if (memoryForward && completeMemoryReply(result.status, type, reply)) this.clearMemoryForward(memoryForward);
      if (planReceiptOnly && result.ok) {
        let data = null;
        try { if (type === 'application/json') data = JSON.parse(reply.toString('utf8')); } catch { /* checked below */ }
        if (data?.id !== input.id || !['ready', 'running', 'done', 'cancelled'].includes(data?.status)) throw badReply();
        return new PeerReply(result.status, Buffer.from(JSON.stringify({ id: data.id, status: data.status })), 'application/json; charset=utf-8');
      }
      return new PeerReply(result.status, reply,
        type === 'application/json' ? 'application/json; charset=utf-8' : 'application/octet-stream');
    } catch (error) {
      const timedOut = sent && deadline.signal.aborted;
      const outcomeUnknown = sent && (action || SESSION_WRITE_DEADLINES.has(name) || memoryForward || (timedOut && mutates));
      this.record(peer, result?.status ?? null, sent || (!dispatched && spec !== undefined));
      if (error instanceof ApiError) throw error;
      if (!sent) {
        if (action) this.saveActions(this.actions.filter(({ id }) => id !== action.id));
        if (memoryForward) this.clearMemoryForward(memoryForward);
      }
      recheck?.();
      if (!sent) throw unreachable();
      if (action) {
        const message = timedOut ? peerTimedOut : 'The peer connection ended before the Git action’s outcome was known.';
        throw new ApiError(409, 'peer_outcome_unknown', message,
          `Inspect session ${delegatedSession || input.id} on peer ${peer.name} before retrying. The uncertain action is ${action.id}.`);
      }
      if (outcomeUnknown) {
        const fix = memoryForward ? memoryForwardFix(memoryForward)
          : name === 'sessions.create' && input._delegation_id
            ? 'Retry delegated sessions.create with the same peer and request_id to reconcile it. If no request_id was sent, inspect the peer before retrying.'
            : SESSION_WRITE_DEADLINES.has(name)
              ? 'Inspect the session, its children and its files on the peer before retrying.'
              : 'Inspect the result on the peer before retrying.';
        const subject = memoryForward ? 'memory capture' : name;
        const message = timedOut ? peerTimedOut : `The peer reply ended before the outcome of ${subject} was known.`;
        throw new ApiError(409, 'peer_outcome_unknown', message, fix);
      }
      if (timedOut) throw new ApiError(504, 'peer_timeout', peerTimedOut, 'Wait for the peer to finish, then try the read again.');
      throw badReply();
    } finally {
      if (action) this.inFlightActions.delete(action.id);
      if (timer) clearTimeout(timer);
      if (!transferLease) release();
    }
  }
}
