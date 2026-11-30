// Peer credentials stay in the host directory. Every request uses the configured origin,
// the peer's advertised route, and a device token scoped by both hosts.
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { requireScope } from './devices.js';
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
export const badReply = () => new ApiError(502, 'peer_bad_response', 'The peer did not return the expected Cortex response.',
  'Check the peer URL and update the peer host if necessary.');

export function httpOrigin(value) {
  const url = typeof value === 'string' && URL.parse(value);
  if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.href === url.origin + '/') return url.origin;
  return null;
}

const publicPeer = ({ name, url, last_reach }) => ({ name, url, last_reach });
const blockedName = /^(peers|devices|terminals)(\.|$)/;
const routePattern = /^\/v1(?:\/(?:[a-zA-Z0-9_-]+|\{\w+\}))*$/;
const blockedPath = /^\/v1\/(peers|devices|terminals|pair|events)(\/|$)/;
const methods = ['get', 'post', 'put', 'patch', 'delete'];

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
  if (!routePattern.test(path) || blockedPath.test(path) ||
      Object.hasOwn(entry.responses?.['200']?.content || {}, 'text/event-stream')) throw forbidden();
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
    this.file = join(home, 'peers.json');
    this.actionFile = join(home, 'peer-actions.json');
    this.scopes = new Map(ops.map(({ name, scope }) => [name, scope]));
    let entries = [];
    try {
      chmodSync(this.file, 0o600);
      entries = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    this.entries = new Map(entries.map((entry) => [entry.name, { ...entry, last_reach: null }]));
    this.connections = new Map(entries.map(({ name }) => [name, new AbortController()]));
    try { this.actions = JSON.parse(readFileSync(this.actionFile, 'utf8')); }
    catch { this.actions = []; }
  }

  saveActions() {
    const tmp = this.actionFile + '.' + randomUUID() + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.actions, null, 2), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, this.actionFile);
  }

  resolveActions(session) {
    if (!session) return;
    const next = this.actions.filter((action) => action.session !== session);
    if (next.length !== this.actions.length) {
      this.actions = next;
      this.saveActions();
    }
  }

  save(entries) {
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    try {
      const credentials = [...entries.values()].map(({ name, url, id, token }) => ({ name, url, id, token }));
      writeFileSync(tmp, JSON.stringify(credentials, null, 2), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, this.file);
    } finally {
      rmSync(tmp, { force: true });
    }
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

  record(peer, status) {
    if (this.entries.get(peer.name) !== peer) return;
    const last_reach = { at: now(), reachable: status !== null, status };
    peer.last_reach = last_reach;
  }

  async call(peer, name, input, { identity, signal, recheck, delegatedSession }, { stream = false, bindSession = false } = {}) {
    if (blockedName.test(name) || name === 'events.feed' || (name === 'sessions.create' && Object.hasOwn(input, 'peer'))) throw forbidden();
    if (this.scopes.has(name)) requireScope(identity, this.scopes.get(name));
    const signals = [this.connections.get(peer.name).signal];
    if (signal) signals.push(signal);
    const discoverySignal = AbortSignal.any([...signals, AbortSignal.timeout(3000)]);
    let spec;
    try {
      spec = await fetch(peer.url + '/openapi.json', { redirect: 'manual', signal: discoverySignal });
    } catch {
      this.record(peer, null);
      throw unreachable();
    }
    this.record(peer, spec.status);
    if (!spec.ok) {
      await spec.body?.cancel();
      throw badReply();
    }
    let paths;
    try { ({ paths } = await spec.json()); }
    catch { if (discoverySignal.aborted) throw unreachable(); throw badReply(); }
    if (!paths || typeof paths !== 'object' || Array.isArray(paths)) throw badReply();
    const route = operation(paths, name);
    if (bindSession && !route.entry.requestBody?.content?.['application/json']?.schema?.properties?.session) throw forbidden();
    const { url, body } = requestFor(peer, route, input);
    requireScope(identity, route.entry['x-cortex-scope']);
    if (this.must(peer.name, peer.id) !== peer) throw unreachable();
    recheck?.();

    const write = ['git.commit', 'git.push', 'git.pr'].includes(name);
    const time = name === 'sessions.wait' ? 3000 + 1000 * Math.max(1, Math.min(Number(input.timeout_s ?? 60) || 60, 600))
      : name === 'git.commit' ? 90_000
        : name === 'git.push' ? 100_000
          : name === 'git.pr' ? 130_000 : 3000;
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([...signals, controller.signal]);
    const timer = setTimeout(() => controller.abort(), time);
    const action = write ? {
      id: newId('action'), peer: peer.name, session: delegatedSession || null,
      operation: name, started_at: now(),
    } : null;
    if (action) {
      this.actions.push(action);
      this.saveActions();
    }
    const planReceiptOnly = (name === 'plans.run' || name === 'plans.cancel') && !identity.scopes.includes('read');
    let result;
    try {
      result = await fetch(url, {
        method: route.method.toUpperCase(), body, redirect: 'manual', signal: requestSignal,
        headers: {
          authorization: `Bearer ${peer.token}`, 'x-cortex-peer-call': '1',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          accept: stream ? 'text/event-stream' : 'application/json',
        },
      });
      if (action) {
        this.actions = this.actions.filter(({ id }) => id !== action.id);
        this.saveActions();
      }
      this.record(peer, result.status);
      if (stream && result.ok && result.headers.get('content-type')?.startsWith('text/event-stream')) {
        return new PeerReply(result.status, result.body, 'text/event-stream; charset=utf-8');
      }
      const type = result.headers.get('content-type')?.split(';')[0].trim();
      if (planReceiptOnly && result.ok) {
        const data = type === 'application/json' ? await result.json().catch(() => null) : null;
        if (data?.id !== input.id || !['ready', 'running', 'done', 'cancelled'].includes(data?.status)) throw badReply();
        return new PeerReply(result.status, Buffer.from(JSON.stringify({ id: data.id, status: data.status })), 'application/json; charset=utf-8');
      }
      return new PeerReply(result.status, Buffer.from(await result.arrayBuffer()),
        type === 'application/json' ? 'application/json; charset=utf-8' : 'application/octet-stream');
    } catch (err) {
      if (err instanceof ApiError) throw err;
      this.record(peer, result?.status ?? null);
      if (action) {
        throw new ApiError(409, 'peer_outcome_unknown', 'The peer connection ended before the Git action’s outcome was known.',
          `Inspect session ${delegatedSession || input.id} on peer ${peer.name} before retrying. The uncertain action is ${action.id}.`);
      }
      throw unreachable();
    } finally {
      clearTimeout(timer);
    }
  }
}
