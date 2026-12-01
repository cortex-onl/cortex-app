// A local session ID names a persisted pointer. The peer owns the actual session and log.
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { ApiError, newId, now, sseEvent } from './util.js';
import { PeerReply, badReply, forbidden } from './peers.js';

const permissionId = (id, remoteId) => {
  if (typeof remoteId !== 'string' || !/^perm_[a-f0-9]{12}$/.test(remoteId)) throw badReply();
  return `${id}:${remoteId}`;
};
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

async function* events(body, pointer, outcomes) {
  yield* outcomes();
  const input = Readable.fromWeb(body);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line) {
        yield '\n';
        yield* outcomes();
        continue;
      }
      const field = /^data:\s?(.*)$/.exec(line);
      if (!field) {
        yield line + '\n';
        continue;
      }
      let parsed;
      try { parsed = JSON.parse(field[1]); } catch { throw badReply(); }
      yield 'data: ' + JSON.stringify(event(pointer, parsed)) + '\n';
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

  save(pointer, session, overrides = {}) {
    if (!session || session.id !== pointer.remote_id || typeof session.updated_at !== 'string' || !Number.isSafeInteger(session.seq)) throw badReply();
    const { id, remote_id, peer, _peer_id } = pointer;
    const summary = { ...session, ...overrides, id, remote_id, peer, _peer_id,
      _delegation_key: pointer._delegation_key, _delegation_request_id: pointer._delegation_request_id };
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
    const requestId = input.request_id;
    if (requestId !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(requestId)) {
      throw new ApiError(400, 'bad_field', 'The delegation request ID is invalid.',
        'Use up to 128 letters, digits, underscores or hyphens, starting with a letter or digit.', 'request_id');
    }
    let pointer = requestId && [...this.hub.sessions.values()].find((session) =>
      session._delegation_request_id === requestId && session.peer === name && session._peer_id === peer.id);
    if (pointer?.remote_id) return this.hub.view(pointer);
    if (!pointer) {
      const stamp = now();
      pointer = {
        id: newId('ses'), peer: name, remote_id: null, _peer_id: peer.id,
        _delegation_key: newId('delegate'), _delegation_request_id: requestId,
        creation_incomplete: true, agent: input.agent, agent_label: input.agent, cwd: input.cwd,
        model: input.model || null, mode: input.mode || 'ask', title: input.title || 'Delegated session',
        state: 'creating', seq: 0, turns: 0, created_at: stamp, updated_at: stamp,
        usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
        last_prompt: null, last_message: null, last_turn: null, last_error: null,
      };
      this.hub.store.saveSession(pointer);
      this.hub.sessions.set(pointer.id, pointer);
    }
    const { request_id: _requestId, ...remoteInput } = input;
    const reply = await this.peers.call(peer, 'sessions.create',
      { ...remoteInput, _delegation_id: pointer._delegation_key }, context);
    if (reply.status !== 200) return reply;
    const session = json(reply);
    if (typeof session?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(session.id)) throw badReply();
    return this.save({ ...pointer, remote_id: session.id }, session);
  }

  pointer(id) {
    const session = this.hub.sessions.get(id);
    return session?._peer_id ? session : null;
  }

  localOutcomes(id) {
    const seen = new Set();
    return this.hub.store.readEvents(id, 0, Infinity)
      .filter((ev) => {
        const action = ev.data?.action;
        if (ev.type !== 'git.outcome_unknown' || !action || seen.has(action)) return false;
        seen.add(action);
        return true;
      })
      .map((ev, i) => ({ ...ev, outcome_seq: i + 1 }));
  }

  settleGitActions(pointer) {
    const pending = this.peers.unresolvedActions(pointer.id);
    if (!pending.length) return;
    const seen = new Set(this.localOutcomes(pointer.id).map((item) => item.data?.action));
    for (const action of pending) {
      if (!action.id || seen.has(action.id)) continue;
      this.hub.store.append(pointer.id, {
        session_id: pointer.id, seq: pointer.seq > 0 ? pointer.seq : 1, ts: now(), type: 'git.outcome_unknown',
        data: {
          operation: typeof action.operation === 'string' && action.operation ? action.operation : 'git action',
          action: action.id,
          message: 'The peer connection ended before the Git action’s outcome was known.',
          fix: 'Inspect the branch, remote and pull requests before retrying.',
        },
      });
    }
    this.peers.resolveActions(pointer.id);
  }

  async call(pointer, op, input, context, { stream = false } = {}) {
    if (context.fromPeer) throw forbidden();
    if (!pointer.remote_id) {
      throw new ApiError(409, 'delegation_incomplete', 'The delegated session may not have finished being created.',
        'Retry sessions.create with the same peer and request_id to reconcile it.');
    }
    const peer = this.peers.must(pointer.peer, pointer._peer_id);
    const { after_outcome: afterOutcome = 0, outcome_limit: outcomeLimit = 100, ...forward } = input;
    const namedProfile = typeof input.profile === 'string' && input.profile !== '';
    const profileSpawn = op === 'sessions.spawn' && (namedProfile || (typeof pointer.profile === 'string' && pointer.profile !== ''));
    const reply = await this.peers.call(peer, op, { ...forward, id: pointer.remote_id },
      { ...context, delegatedSession: pointer.id }, { stream, profileSpawn });
    if (reply.status !== 200) return reply;
    if (op === 'git.status' || op === 'sessions.events') this.settleGitActions(pointer);
    if (stream) {
      if (!reply.contentType.startsWith('text/event-stream')) throw badReply();
      let after = afterOutcome;
      const delegated = this;
      function* outcomeFrames() {
        delegated.settleGitActions(pointer);
        for (const ev of delegated.localOutcomes(pointer.id).slice(after)) {
          after = ev.outcome_seq;
          yield sseEvent({ ...ev, ephemeral: true });
        }
      }
      return new PeerReply(reply.status, Readable.from(events(reply.body, pointer, outcomeFrames)), reply.contentType);
    }
    const answer = json(reply);
    if (op === 'sessions.get' || op === 'sessions.close') return this.save(pointer, answer);
    if (op === 'sessions.wait') return {
      ...answer, session: this.save(pointer, answer.session), events: answer.events.map((ev) => event(pointer, ev)),
      pending_permissions: answer.pending_permissions.map((p) => permission(pointer, p)),
    };
    if (op === 'sessions.events') {
      const outcomes = this.localOutcomes(pointer.id).slice(afterOutcome, afterOutcome + outcomeLimit);
      return { ...answer, events: answer.events.map((ev) => event(pointer, ev)), outcomes,
        next_after_outcome: outcomes.at(-1)?.outcome_seq ?? afterOutcome };
    }
    if (op === 'sessions.spawn') {
      if (typeof answer?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(answer.id)) throw badReply();
      const child = { id: newId('ses'), peer: pointer.peer, remote_id: answer.id, _peer_id: pointer._peer_id };
      return this.save(child, answer, { parent: { session: pointer.id } });
    }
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
    permissionId(pointer.id, remoteId);
    const peer = this.peers.must(pointer.peer, pointer._peer_id);
    const reply = await this.peers.call(peer, 'permissions.decide', { ...input, id: remoteId, session: pointer.remote_id }, context, { bindSession: true });
    return reply.status === 200 ? permission(pointer, json(reply)) : reply;
  }
}
