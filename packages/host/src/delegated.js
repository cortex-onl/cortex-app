// A local session ID names a persisted pointer. The peer owns the actual session and log.
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { ApiError, newId } from './util.js';
import { PeerReply, badReply, forbidden } from './peers.js';

const permissionId = (id, remoteId) => `${id}:${remoteId}`;
const permission = (pointer, p) => ({ ...p, id: permissionId(pointer.id, p.id), session_id: pointer.id });

function event(pointer, ev) {
  const data = ev.type.startsWith('permission.') && ev.data?.id
    ? { ...ev.data, id: permissionId(pointer.id, ev.data.id), ...(ev.data.session_id ? { session_id: pointer.id } : {}) }
    : ev.data;
  return { ...ev, session_id: pointer.id, data };
}

function json(reply) {
  try { return JSON.parse(reply.body); } catch { throw badReply(); }
}

async function* events(body, pointer) {
  const input = Readable.fromWeb(body);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.startsWith('data: ')) {
        yield line + '\n';
        continue;
      }
      yield 'data: ' + JSON.stringify(event(pointer, JSON.parse(line.slice(6)))) + '\n';
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

export class DelegatedSessions {
  constructor(hub, peers) {
    this.hub = hub;
    this.peers = peers;
  }

  save(pointer, session) {
    if (!session || session.id !== pointer.remote_id || typeof session.updated_at !== 'string' || !Number.isSafeInteger(session.seq)) throw badReply();
    const { id, remote_id, peer, _peer_id } = pointer;
    const summary = { ...session, id, remote_id, peer, _peer_id };
    const current = this.hub.sessions.get(id);
    if (!current || current.seq <= summary.seq) {
      this.hub.store.saveSession(summary);
      this.hub.sessions.set(id, summary);
    }
    return this.hub.view(summary);
  }

  async create({ peer: name, ...input }, context) {
    if (context.fromPeer) throw forbidden();
    const peer = this.peers.must(name);
    const reply = await this.peers.call(peer, 'sessions.create', input, context);
    if (reply.status !== 200) return reply;
    const session = json(reply);
    if (typeof session?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(session.id)) throw badReply();
    return this.save({ id: newId('ses'), peer: name, remote_id: session.id, _peer_id: peer.id }, session);
  }

  pointer(id) {
    const session = this.hub.sessions.get(id);
    return session?._peer_id ? session : null;
  }

  async call(pointer, op, input, context, { stream = false } = {}) {
    if (context.fromPeer) throw forbidden();
    const peer = this.peers.must(pointer.peer, pointer._peer_id);
    const reply = await this.peers.call(peer, op, { ...input, id: pointer.remote_id },
      { ...context, delegatedSession: pointer.id }, { stream });
    if (reply.status !== 200) return reply;
    if (stream) {
      if (!reply.contentType.startsWith('text/event-stream')) throw badReply();
      return new PeerReply(reply.status, Readable.from(events(reply.body, pointer)), reply.contentType);
    }
    const answer = json(reply);
    if (op === 'sessions.get' || op === 'sessions.close') return this.save(pointer, answer);
    if (op === 'sessions.wait') return {
      ...answer, session: this.save(pointer, answer.session), events: answer.events.map((ev) => event(pointer, ev)),
      pending_permissions: answer.pending_permissions.map((p) => permission(pointer, p)),
    };
    if (op === 'sessions.events') {
      if (!input.after) this.peers.resolveActions(pointer.id);
      return { ...answer, events: answer.events.map((ev) => event(pointer, ev)) };
    }
    if (op === 'git.status') this.peers.resolveActions(pointer.id);
    if (op === 'sessions.prompt' || op === 'sessions.interrupt') return { ...answer, session_id: pointer.id };
    return answer;
  }

  async decide({ id, session, ...input }, context) {
    if (context.fromPeer) throw forbidden();
    const [sessionId, remoteId, extra] = id.split(':');
    const pointer = this.pointer(sessionId);
    if (!pointer || !remoteId || extra !== undefined || (session && session !== pointer.id)) {
      throw new ApiError(404, 'unknown_permission', 'This delegated approval is unavailable.',
        'Use the approval ID returned by the session wait or event log.', 'id');
    }
    const peer = this.peers.must(pointer.peer, pointer._peer_id);
    const reply = await this.peers.call(peer, 'permissions.decide', { ...input, id: remoteId, session: pointer.remote_id }, context, { bindSession: true });
    return reply.status === 200 ? permission(pointer, json(reply)) : reply;
  }
}
