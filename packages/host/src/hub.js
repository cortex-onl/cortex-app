// The hub owns sessions, turns, approvals and the event log. Every surface (HTTP, the browser,
// the phone, the CLI, MCP) goes through these methods, so they cannot disagree.
import { EventEmitter } from 'node:events';
import { basename, join } from 'node:path';
import * as worktrees from './worktrees.js';
import { ApiError, APPROVAL_INPUT_LIMIT, newId, now, clip } from './util.js';
import { Checkpoints } from './checkpoints.js';
import { Profiles } from './profiles.js';
import { bindWorkspace, overlaps } from './checkpoint-workspace.js';
import { GitOps } from './gitops.js';
import { LOCAL_TRANSPORT } from './agents/local.js';
import { requireSessionWorkspace, requireWorkspace, sessionFolder } from './session-workspace.js';

export const MODES = ['ask', 'edits', 'full'];
const short = (session, title) => String(title ?? '').replaceAll(`${session.cwd}/`, '');
// A prompt as a title: its first line, cut at a word, marked when it was cut.
export const brief = (text, max) => {
  const line = String(text ?? '').trim().split('\n')[0].trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`;
};
export const ATTENTION = new Set(['turn.completed', 'turn.failed', 'permission.requested', 'session.closed']);
const EPHEMERAL = new Set(['message.delta', 'thought.delta']);

export function racerSpec(spec) {
  if (typeof spec === 'string') {
    const split = spec.indexOf(':');
    return split < 0 ? { agent: spec } : { agent: spec.slice(0, split), model: spec.slice(split + 1) };
  }
  if (!spec || typeof spec.agent !== 'string' || (spec.model !== undefined && typeof spec.model !== 'string')) {
    throw new ApiError(400, 'bad_field', 'Each racer needs an agent id with optional model and profile strings.',
      'Use an agent id or an object with agent, model and profile fields.', 'agents');
  }
  const { agent, model, profile } = spec;
  return { agent, model, profile };
}

export class Hub extends EventEmitter {
  constructor({ store, adapters, config = {} }) {
    super();
    this.setMaxListeners(0);
    this.store = store; this.adapters = adapters; this.config = config;
    this.sessions = new Map(); this.runs = new Map(); this.permissions = new Map();
    this.profiles = new Profiles(store.dir, adapters, this.sessions);
    this.closing = new Set();
    this.removing = new Map();
    this.preparing = new Set();
    this.pendingTurns = new Set();
    this.checkpoints = new Checkpoints(store.dir, config.checkpoints, (...args) => this.event(...args),
      (session) => this.profiles.assertWorkspace(session));
    this.git = new GitOps(this);
    this.races = new Map(Object.entries(store.readJson('..', 'races.json', {})));
    const recovery = [];
    for (const s of store.loadSessions()) {
      this.sessions.set(s.id, s);
      if (s._peer_id) continue;
      const saved = s.seq;
      for (const ev of this.replay(s.id, saved, Infinity)) {
        if (!Number.isSafeInteger(ev.seq) || ev.seq <= s.seq || ev.session_id !== s.id || !ev.data) continue;
        s.seq = ev.seq;
        this.#apply(s, ev);
      }
      this.checkpoints.register(s);
      if (s.state === 'running' || s.state === 'waiting' || s.last_error?.code === 'host_restarted') {
        this.#recoverPermissions(s);
      }
      const interruptedRace = s.race_id && !this.races.has(s.race_id);
      if (interruptedRace) {
        s.race_id = null;
        s.state = 'closed';
      }
      if (s.worktree_intent) {
        s.state = 'closed';
        if (s.worktree_intent.action === 'remove') {
          this.removing.set(s.id, s.worktree_intent.tree.path);
        }
        recovery.push(this.#recoverWorktree(s, { settled: true }));
      } else if (interruptedRace) {
        try { this.#save(s); } catch { /* The interrupted race can be reconciled on the next restart. */ }
      } else if (s.state === 'running' || s.state === 'waiting') {
        this.event(s, 'checkpoint.skipped', { turn: s.turns, reason: 'The host restarted before the end checkpoint.' });
        this.event(s, 'turn.failed', {
          turn: s.turns, code: 'host_restarted',
          message: 'The host restarted while this turn was running.', fix: 'Send the message again.',
        });
      } else if (s.seq !== saved) this.#saveSummary(s);
      this.git.reconcile(s);
    }
    this.worktreesReady = Promise.all(recovery);
  }

  // ---- reading -------------------------------------------------------------------------------
  must(id) {
    const s = this.sessions.get(id);
    if (!s) throw new ApiError(404, 'unknown_session', `No session with id "${id}".`, 'Call sessions.list for the ids on this host.', 'id');
    return s;
  }
  view(s) {
    const { native, allow_tools, checkpoint_workspace, worktree_identity, worktree_intent, worktree_kept_branch,
      delegation_id, profile_id, ...pub } = s;
    if (s.race_id) delete pub.worktree;
    for (const k of Object.keys(pub)) if (k.startsWith('_')) delete pub[k];
    pub.pending_permissions = s._peer_id ? s.pending_permissions : this.pending(s.id).length;
    return pub;
  }
  list({ state, limit = 200, localOnly = false } = {}) {
    let all = [...this.sessions.values()];
    if (localOnly) all = all.filter((s) => !s._peer_id);
    if (state) all = all.filter((s) => s.state === state);
    all.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
    return all.slice(0, limit).map((s) => this.view(s));
  }
  pending(sessionId) {
    const out = [];
    for (const p of this.permissions.values()) {
      if (p.state === 'pending' && (!sessionId || p.session_id === sessionId)) out.push(this.permView(p));
    }
    return out;
  }
  permView(p) { const { _resolve, _apply, _resolveDecision, ...pub } = p; return pub; }
  partial(sessionId) { return this.sessions.get(sessionId)?._partial || ''; }

  // ---- the event log -------------------------------------------------------------------------
  event(session, type, data = {}, { onLogFailure } = {}) {
    if (EPHEMERAL.has(type)) {
      // Deltas are fanned out live and never stored: the finished message is what the log keeps.
      if (type === 'message.delta') session._partial = (session._partial || '') + (data.text || '');
      const ev = { session_id: session.id, seq: session.seq, ts: now(), type, ephemeral: true, data };
      this.#publish(ev);
      return ev;
    }
    const ev = { session_id: session.id, seq: ++session.seq, ts: now(), type, data };
    this.#apply(session, ev);
    // Log and summary can fail independently. Live listeners still receive the event.
    try { this.store.append(session.id, ev); }
    catch (err) {
      onLogFailure?.();
      process.stderr.write(`cortex-host: could not write the log of session ${session.id} (event ${ev.seq}, ${type}): ${err.message}\n`);
    }
    this.#saveSummary(session);
    this.#publish(ev);
    return ev;
  }
  #saveSummary(session) {
    try { this.#save(session); }
    catch (err) {
      process.stderr.write(`cortex-host: could not write the summary of session ${session.id} (event ${session.seq}): ${err.message}\n`);
    }
  }
  #publish(ev) {
    // Use the raw listeners so one-shot subscriptions retain their EventEmitter behavior.
    for (const listener of this.rawListeners('event')) {
      try { listener.call(this, ev); }
      catch (err) { process.stderr.write(`cortex-host: session event listener failed: ${err.message}\n`); }
    }
  }
  replay(id, after, limit) {
    try { return this.store.readEvents(id, after, limit); }
    catch (err) {
      process.stderr.write(`cortex-host: could not read the log of session ${id}: ${err.message}\n`);
      return [];
    }
  }
  #save(session) {
    const copy = {};
    for (const [k, v] of Object.entries(session)) if (!k.startsWith('_')) copy[k] = v;
    this.store.saveSession(copy);
  }
  #apply(s, ev) {
    const d = ev.data;
    s.updated_at = ev.ts;
    if (ATTENTION.has(ev.type)) s._attention = ev;
    switch (ev.type) {
      case 'turn.started': s.state = 'running'; s.turns = d.turn; s.last_prompt = clip(d.text, 400); s._partial = ''; break;
      case 'message.completed': s.last_message = clip(d.text, 600); s._partial = ''; break;
      case 'permission.requested': s.state = 'waiting'; break;
      case 'permission.resolved': if (s.state === 'waiting' && this.pending(s.id).length === 0) s.state = 'running'; break;
      case 'usage':
        s.usage.input_tokens += d.input_tokens || 0;
        s.usage.output_tokens += d.output_tokens || 0;
        s.usage.cost_usd = Math.round((s.usage.cost_usd + (d.cost_usd || 0)) * 1e6) / 1e6;
        break;
      case 'agent.ready': if (d.model && !s.model) s.model = d.model; break;
      case 'turn.completed': s.state = 'idle'; s.last_turn = 'completed'; s.last_error = null; break;
      case 'turn.failed': {
        s.state = 'idle'; s.last_turn = 'failed';
        s.last_error = { code: d.code, message: d.message, fix: d.fix };
        if (d.field) s.last_error.field = d.field;
        break;
      }
      case 'session.closed': s.state = 'closed'; break;
    }
  }

  // ---- sessions and turns --------------------------------------------------------------------
  async createSession(input, parent) {
    return this.profiles.duringCreate([input], async () => {
      const session = await this.#prepareSession(input, undefined, parent);
      this.#folderAvailable(session.cwd);
      this.#assertNoGitWrite(session);
      this.#publishSession(session);
      if (input.prompt) this.prompt(session.id, input.prompt);
      return this.view(session);
    });
  }

  #folderAvailable(cwd, overlap = false) {
    for (const path of this.removing.values()) {
      if (worktrees.inside(path, cwd) || (overlap && worktrees.inside(cwd, path))) {
        throw new ApiError(409, 'worktree_in_use', 'A worktree in this folder is being removed.',
          'Wait for removal to finish or choose a different folder.', 'cwd');
      }
    }
  }

  async #prepareSession(input, raceTree, parent) {
    const adapter = this.adapters.get(input.agent);
    if (!adapter) {
      throw new ApiError(404, 'unknown_agent', `No agent named "${input.agent}".`,
        `Call agents.list and use one of its ids: ${[...this.adapters.keys()].join(', ')}.`, 'agent');
    }
    this.profiles.envFor(input.profile, input.agent);
    const profileId = input.profile === undefined ? undefined : this.profiles.idFor(input.profile);
    const verifyWorkspace = input.workspace_id === undefined ? undefined : () => requireWorkspace(input.cwd, input.workspace_id);
    verifyWorkspace?.();
    const cwd = verifyWorkspace ? input.cwd : sessionFolder(input.cwd);
    this.#folderAvailable(cwd);
    this.#assertNoGitWrite({ cwd });
    this.profiles.assertWorkspace({ cwd });
    const session = {
      id: newId('ses'), agent: adapter.id, agent_label: adapter.label, cwd,
      model: input.model || null, mode: input.mode || 'ask',
      title: input.title || (input.prompt ? brief(input.prompt, 64) : `${adapter.label} in ${basename(cwd)}`),
      state: 'idle', seq: 0, turns: 0, created_at: now(), updated_at: now(),
      usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
      last_prompt: null, last_message: null, last_turn: null, last_error: null,
      race_id: input.race_id || null, allow_tools: [], native: {},
      ...(input.race_id && { source_cwd: cwd }),
      ...(input.delegation_id === undefined ? {} : { delegation_id: input.delegation_id }),
      ...(input.profile === undefined ? {} : { profile: input.profile, profile_id: profileId }),
      ...(parent && { parent }),
    };
    if (input.worktree || raceTree) {
      const preparing = { cwd };
      this.preparing.add(preparing);
      try {
        await this.worktreesReady;
        const name = raceTree?.name || session.id;
        const branch = raceTree?.branch || input.branch || `cortex/${session.id}`;
        verifyWorkspace?.();
        const tree = await worktrees.prepare(cwd, this.store.dir, name, branch, raceTree);
        verifyWorkspace?.();
        // A worktree checks out the repository, not only the selected subfolder.
        this.profiles.assertWorkspace({ cwd: tree.repo });
        this.profiles.assertWorkspace({ cwd: tree.path });
        session.worktree_intent = { action: 'create', tree };
        this.#saveWorktreeIntent(session, 'worktree_create_failed');
        const intent = session.worktree_intent;
        try {
          const created = await this.profiles.withWorkspace({ cwd: tree.repo }, () => worktrees.create(tree, (registered) => {
            intent.tree = registered;
            this.#saveWorktreeIntent(session, 'worktree_create_failed');
          }, verifyWorkspace));
          Object.assign(session, worktrees.record(created));
          session.cwd = tree.path;
          this.profiles.assertWorkspace(session);
          session.checkpoint_workspace = await worktrees.bind(created);
          delete session.worktree_intent;
          this.#saveWorktreeIntent(session, 'worktree_create_failed');
        } catch (err) {
          session.worktree_intent = intent;
          session.state = 'closed';
          session.race_id = null;
          await this.#recoverWorktree(session, { settled: true });
          if (session.worktree || session.worktree_intent) this.sessions.set(session.id, session);
          throw err;
        }
      } finally { this.preparing.delete(preparing); }
    } else {
      session.checkpoint_workspace = input.workspace_id ?? bindWorkspace(session);
      if (input.race_id) this.#save(session);
    }
    return session;
  }

  #publishSession(session) {
    if (!session.race_id && !session.worktree) this.#save(session);
    this.sessions.set(session.id, session);
    this.event(session, 'session.created', { agent: session.agent, cwd: session.cwd, model: session.model, mode: session.mode,
      ...(session.profile === undefined ? {} : { profile: session.profile }) });
  }

  #saveWorktreeIntent(session, code) {
    try { this.#save(session); }
    catch {
      throw new ApiError(409, code, 'The host could not save the worktree state.',
        'Check the host data directory and try again.', 'worktree');
    }
  }

  async #recoverWorktree(session, { settled = false } = {}) {
    const { action, tree, branch } = session.worktree_intent;
    try {
      const current = await worktrees.recover(tree);
      if (action === 'create') {
        if (current.entry && !tree.pathId && (current.entry.branch !== tree.branch || current.entry.head !== tree.base)) {
          throw new Error('unexpected registration');
        }
        if (current.tree) {
          Object.assign(session, worktrees.record(current.tree));
          session.cwd = tree.path;
        } else if (current.entry) {
          Object.assign(session, worktrees.record(tree));
          session.cwd = tree.path;
        } else {
          const branch = await worktrees.keptBranch(tree);
          if (branch) {
            session.worktree_kept_branch = branch;
            session.worktree_recovery = { state: 'branch_only', repo: tree.repo, branch, base: tree.base };
          } else if (!settled) {
            // The caller still owns a Git child. Keep its intent available until that child settles.
            this.#save(session);
            return;
          }
        }
      } else {
        if (!current.missing || current.entry) {
          this.#save(session);
          return;
        }
        session.worktree_removed = true;
        session.worktree_kept_branch = branch;
        this.removing.delete(session.id);
      }
      delete session.worktree_intent;
      this.#save(session);
    } catch {
      session.worktree_intent = { action, tree, branch };
      process.stderr.write(`cortex-host: could not reconcile the worktree for session ${session.id}\n`);
    }
  }

  #run(session) {
    const env = this.profiles.envFor(session.profile, session.agent);
    let run = this.runs.get(session.id);
    if (run) return run;
    const adapter = this.adapters.get(session.agent);
    if (!adapter) throw new ApiError(409, 'agent_missing', `The agent "${session.agent}" is not installed on this host any more.`, 'Call agents.list, then start a new session with an agent that is available.');
    // A session whose conversation went to a model server stays with it: if its ID now names an agent instead,
    // nothing is sent (site round 18 codex F4). The built-in model loop checks the address itself.
    if (adapter.transport !== LOCAL_TRANSPORT && this.store.readJson(session.id, 'local-server.json', null)) {
      throw new ApiError(409, 'model_server_changed', `This session's conversation went to a model server, and "${session.agent}" now names ${adapter.label}, so nothing was sent.`,
        'Start a new session to use it, or set that ID back to the model server.');
    }
    const io = {
      // Titles name files the way a person in that folder would: greet.js, not /Users/.../project/greet.js.
      emit: (type, data) => this.event(session, type, typeof data?.title === 'string' ? { ...data, title: short(session, data.title) } : data),
      permission: (req) => this.requestPermission(session, { ...req, title: short(session, req.title || req.tool) }),
      save: () => this.#saveSummary(session),
      store: this.store,
    };
    const cfg = this.config.agents?.[session.agent] || {};
    run = adapter.create(session, io, env ? {
      ...cfg, env: { ...cfg.env, ...env },
      recheckProfile: () => this.profiles.envFor(session.profile, session.agent, { recheck: true }),
    } : cfg);
    this.runs.set(session.id, run);
    return run;
  }

  prompt(id, text) {
    if (this.stopping) throw new ApiError(503, 'host_stopping', 'This Cortex host is shutting down.', 'Connect again after it restarts.');
    const session = this.must(id);
    if (this.closing.has(id)) throw this.#closingError();
    if (session.state === 'closed') throw new ApiError(409, 'session_closed', 'This session is closed.', 'Start a new one with sessions.create.');
    this.#assertNoGitWrite(session);
    this.profiles.assertWorkspace(session);
    this.checkpoints.assertAvailable(session);
    if (session.state !== 'idle') {
      throw new ApiError(409, 'turn_in_progress', 'This session is still working on the last message.',
        'Call sessions.wait until it returns, or sessions.interrupt, then send again.');
    }
    const run = this.#run(session);
    const turn = session.turns + 1;
    const label = session.agent_label;
    const progress = session._progress = { started: false, interrupted: false };
    if (!session.parent && !session.checkpoint_workspace) {
      try { session.checkpoint_workspace = bindWorkspace(session); } catch { /* checkpoint capture reports an unavailable folder */ }
    }
    this.checkpoints.startTurn(session);
    this.event(session, 'turn.started', { turn, text });
    const pending = this.checkpoints.capture(session, turn, 'start').then(() => {
      if (this.stopping || session.state === 'closed' || progress.interrupted) return { stop_reason: 'cancelled' };
      this.profiles.assertWorkspace(session);
      this.profiles.envFor(session.profile, session.agent);
      requireSessionWorkspace(session);
      progress.started = true;
      return run.prompt(text);
    }).then(
      (r) => this.#finishTurn(session, turn, 'turn.completed', { stop_reason: r?.stop_reason || 'end_turn' }),
      (err) => {
        this.#cancelPermissions(session, 'The turn ended before this was answered.');
        return this.#finishTurn(session, turn, 'turn.failed', {
          code: err.code || 'agent_error', message: clip(String(err.message || err), 2000),
          fix: err.fix || `Check that ${label} runs from a terminal on this machine and is signed in, then send the message again.`,
          ...(err.field ? { field: err.field } : {}),
        });
      },
    );
    progress.pending = pending;
    this.pendingTurns.add(pending);
    const settled = () => this.pendingTurns.delete(pending);
    pending.then(settled, settled);
    return { session_id: id, turn, after: session.seq };
  }

  async #finishTurn(session, turn, type, data) {
    if (!this.stopping && session.state !== 'closed') await this.checkpoints.capture(session, turn, 'end');
    this.checkpoints.active.delete(session);
    delete session._progress;
    if (!this.stopping && session.state !== 'closed') this.event(session, type, { turn, ...data });
  }

  #assertNoGitWrite(session) {
    if (this.git.isWriting(session)) {
      throw new ApiError(409, 'turn_in_progress', 'A Git action is in progress in this folder.',
        'Wait for the Git action to finish, then try again.');
    }
  }

  interrupt(id) {
    const session = this.must(id);
    const run = this.runs.get(id);
    if (!run || (session.state !== 'running' && session.state !== 'waiting')) {
      throw new ApiError(409, 'nothing_running', 'This session has no turn in progress.', 'Nothing to interrupt. Send a message with sessions.prompt.');
    }
    this.#cancelPermissions(session, 'Interrupted.');
    if (session._progress?.started) run.interrupt();
    else if (session._progress) session._progress.interrupted = true;
    this.emit('turn.interrupted', id);
    return { session_id: id, interrupted: true };
  }

  #closingError() {
    return new ApiError(409, 'session_closing', 'This session is closing.',
      'Wait for the close operation to finish.', 'id');
  }

  #checkRemoval(session) {
    const path = session.worktree.path;
    if ([...this.checkpoints.active.keys()].some((other) => overlaps(session, other))) {
      throw new ApiError(409, 'worktree_busy', 'A turn or restore is still using the worktree.',
        'Wait for it to finish or interrupt the turn before removing the worktree.', 'worktree');
    }
    if ([...this.sessions.values()].some((s) => !s._peer_id && s !== session && (s.state !== 'closed' || this.runs.has(s.id)) && worktrees.inside(path, s.cwd)) ||
        [...this.preparing].some((s) => worktrees.inside(path, s.cwd))) {
      throw new ApiError(409, 'worktree_in_use', 'Another session is using the worktree.',
        'Close the other session or keep the worktree.', 'worktree');
    }
  }

  restore(id, turn, at) {
    const session = this.must(id);
    this.#assertNoGitWrite(session);
    this.#folderAvailable(session.cwd, true);
    return this.checkpoints.restore(session, turn, at);
  }

  #stopSession(session) {
    this.#cancelPermissions(session, 'The session was closed.');
    const run = this.runs.get(session.id);
    if (run && !session._stopping) {
      session._stopPending = true;
      session._stopping = Promise.resolve().then(() => run.close()).then(() => {
        this.runs.delete(session.id);
      }).finally(() => {
        session._stopPending = false;
        delete session._stopping;
      });
      session._stopping.catch(() => {});
    }
    if (session.state !== 'closed') this.event(session, 'session.closed', {});
  }

  async close(id, { worktree = 'keep', force = false } = {}) {
    const session = this.must(id);
    if (this.closing.has(id)) throw this.#closingError();
    this.closing.add(id);
    let release;
    try {
      await this.worktreesReady;
      if (session.worktree_intent) await this.#recoverWorktree(session);
      const saved = !session.race_id && session.worktree;
      const remove = worktree === 'remove' && saved && !session.worktree_removed;
      let branch;
      if (remove) {
        release = this.checkpoints.reserveWorkspace(session);
        this.#checkRemoval(session);
        this.removing.set(id, saved.path);
        const tree = await worktrees.reattach({ ...saved, ...session.worktree_identity }, this.store.dir, id);
        const plan = await worktrees.planRemoval(tree, force);
        this.#stopSession(session);
        try { await session._stopping; }
        catch {
          throw new ApiError(409, 'worktree_remove_failed', 'The agent could not be confirmed stopped.',
            'Keep the worktree until the agent has stopped, then retry.', 'worktree');
        }
        session.worktree_intent = { action: 'remove', ...plan };
        this.#saveWorktreeIntent(session, 'worktree_remove_failed');
        branch = await worktrees.remove(plan.tree, force, plan.branch);
        session.worktree_removed = true;
        session.worktree_kept_branch = branch || plan.branch;
        delete session.worktree_intent;
        this.#saveWorktreeIntent(session, 'worktree_remove_failed');
      } else {
        this.#stopSession(session);
        try { await session._stopping; }
        catch {
          throw new ApiError(409, 'session_stop_failed', 'The agent could not be confirmed stopped.',
            'Wait for the agent to stop, then retry closing the session.', 'id');
        }
        if (saved) {
          try {
            const tree = await worktrees.reattach({ ...saved, ...session.worktree_identity, branch: session.worktree_kept_branch || saved.branch }, this.store.dir, id);
            branch = await worktrees.keptBranch(tree);
          } catch { /* A keep can still close a session whose repository moved. */ }
        }
      }
      return { ...this.view(session), agent_stopped: !this.runs.has(id), ...(branch ? { branch_kept: branch } : {}) };
    } finally {
      release?.();
      this.removing.delete(id);
      this.closing.delete(id);
    }
  }

  shutdown() {
    if (this.stopping) return this.stopping;
    const { promise, resolve } = Promise.withResolvers();
    this.stopping = promise;
    const pending = [this.worktreesReady, ...this.pendingTurns];
    for (const session of this.sessions.values()) {
      if (session._progress && !session._progress.started) session._progress.interrupted = true;
      if (session._stopping) pending.push(session._stopping);
    }
    this.emit('shutdown', pending);
    // Stop Git child processes first, as before, and wait for them with everything else.
    pending.push(this.git.shutdown());
    for (const [id, run] of this.runs) {
      const session = this.must(id);
      if (!session._stopping) {
        try { pending.push(run.close()); } catch { /* continue stopping the other sessions */ }
      }
      this.#cancelPermissions(session, 'The host is shutting down.');
    }
    this.runs.clear();
    Promise.allSettled(pending).then(resolve);
    return promise;
  }

  // ---- approvals -----------------------------------------------------------------------------
  #recoverPermissions(session) {
    const unresolved = new Map();
    for (const event of this.store.readEvents(session.id, 0, Infinity)) {
      if (event.session_id !== session.id || !Number.isSafeInteger(event.seq) || !event.data) continue;
      session.seq = Math.max(session.seq, event.seq);
      if (event.type === 'permission.requested') unresolved.set(event.data.id, event.data.tool);
      if (event.type === 'permission.resolved') unresolved.delete(event.data.id);
    }
    for (const [id, tool] of unresolved) {
      this.event(session, 'permission.resolved', { id, tool, decision: 'cancelled', note: 'The host restarted.' });
    }
  }

  /** Called by an adapter when its agent wants to do something. Resolves to { decision, note }. */
  requestPermission(session, req) {
    if (session.state === 'closed') return Promise.resolve({ decision: 'deny', cancelled: true });
    const base = { tool: req.tool, title: clip(req.title || req.tool, 300), kind: req.kind || 'other' };
    const auto = (rule) => { this.event(session, 'permission.auto', { ...base, decision: 'allow', rule }); return Promise.resolve({ decision: 'allow', auto: true }); };
    const cancel = (rule) => {
      this.event(session, 'permission.auto', { ...base, decision: 'cancelled', rule });
      return Promise.resolve({ decision: 'deny', cancelled: true });
    };
    const { decisions, signal } = req;
    if (signal?.aborted) return Promise.resolve({ decision: 'deny', cancelled: true });
    // Request-specific decisions belong to the adapter, including any session grant.
    if (!decisions || req.autoOnce) {
      const rule = session.mode === 'full' ? 'mode full allows every action'
        : session.mode === 'edits' && base.kind === 'edit' ? 'mode edits allows file edits'
          : session.allow_tools.includes(req.tool) ? `"${req.tool}" was allowed for this session` : null;
      if (rule) {
        if (decisions && !decisions.includes('allow')) return cancel('the agent offered no one-time allowance for this automatic decision');
        return auto(rule);
      }
    }
    const perm = {
      id: newId('perm'), session_id: session.id, agent: session.agent, cwd: req.cwd ?? session.cwd,
      ...base, input: clip(req.input, APPROVAL_INPUT_LIMIT), state: 'pending', created_at: now(),
      ...(decisions && { decisions }),
      ...(req.decisionScopes && { decision_scopes: req.decisionScopes }),
      ...(req.denyCancels && { deny_cancels: true }),
      _resolveDecision: req.resolveDecision,
    };
    return new Promise((resolve) => {
      const cancel = () => this.#cancelPermission(session, perm, signal.reason);
      perm._resolve = (answer) => {
        signal?.removeEventListener('abort', cancel);
        delete perm._resolveDecision;
        resolve(answer);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      this.permissions.set(perm.id, perm);
      this.event(session, 'permission.requested', this.permView(perm));
    });
  }

  decide(id, decision, note, sessionId) {
    const perm = this.permissions.get(id);
    if (!perm || (sessionId && perm.session_id !== sessionId)) throw new ApiError(404, 'unknown_permission', `No approval request with id "${id}".`, 'Call permissions.list for the pending ids.', 'id');
    if (perm.state !== 'pending') throw new ApiError(409, 'already_decided', `This request was already ${perm.state}.`, 'Call permissions.list for the ones still pending.');
    if (perm.decisions && !perm.decisions.includes(decision)) {
      throw new ApiError(400, 'bad_field', 'This approval request does not offer that decision.',
        `Use one of the pending request’s decisions: ${perm.decisions.join(', ')}.`, 'decision');
    }
    if (perm.race_id) return this.#decideRace(perm, decision, note);
    const session = this.must(perm.session_id);
    // The adapter may refuse a positive answer if the displayed action is no longer current.
    const effective = perm._resolveDecision?.(decision);
    if (effective && effective.decision !== decision) {
      perm.requested_decision = decision;
      decision = effective.decision;
      note = effective.note;
    }
    perm.state = decision === 'deny' ? 'denied' : 'allowed';
    perm.decision = decision; perm.note = note || null; perm.decided_at = now();
    if (decision === 'allow_session' && !perm.decisions && !session.allow_tools.includes(perm.tool)) session.allow_tools.push(perm.tool);
    this.event(session, 'permission.resolved', {
      id, tool: perm.tool, decision, note: perm.note,
      ...(perm.decision_scopes?.[decision] && { decision_scope: perm.decision_scopes[decision] }),
      ...(perm.requested_decision && { requested_decision: perm.requested_decision }),
    });
    perm._resolve({ decision, note: perm.note });
    return this.permView(perm);
  }

  requestRaceMerge(race, { branch, sha, files }, target, patch, apply) {
    const perm = {
      id: newId('perm'), race_id: race.id, session_id: race.id, agent: 'Cortex', cwd: target.cwd,
      tool: 'races.apply', kind: 'merge', title: clip(`Apply ${branch} into ${target.branch}: ${files.join(', ')}`, 300),
      input: { branch, sha, files, checkout: target.cwd, target: target.branch, target_sha: target.sha, patch },
      decisions: ['allow', 'deny'],
      state: 'pending', created_at: now(), _apply: apply,
    };
    this.permissions.set(perm.id, perm);
    race.merge.permission = this.permView(perm);
    this.raceEvent(race, 'permission.requested', this.permView(perm));
    return this.permView(perm);
  }

  async #decideRace(perm, decision, note) {
    const race = this.mustRace(perm.race_id);
    perm.decision = decision === 'deny' ? 'deny' : 'allow';
    perm.note = note || null;
    perm.state = perm.decision === 'deny' ? 'denied' : 'applying';
    try {
      if (perm.state === 'applying') {
        race.merge.permission = this.permView(perm);
        this.saveRaces();
        perm.sha = await perm._apply();
        perm.state = 'allowed';
      }
    } catch (error) {
      perm.state = 'failed';
      throw error;
    } finally {
      delete perm._apply;
      perm.decided_at = now();
      if (race.merge?.permission?.id === perm.id) delete race.merge.permission;
      this.raceEvent(race, 'permission.resolved', {
        id: perm.id, tool: perm.tool, decision: perm.state === 'failed' ? 'failed' : perm.decision, note: perm.note,
      });
    }
    return this.permView(perm);
  }

  #cancelPermissions(session, why) {
    for (const perm of this.permissions.values()) {
      if (perm.session_id === session.id) this.#cancelPermission(session, perm, why);
    }
  }

  #cancelPermission(session, perm, why) {
    if (perm.state !== 'pending') return;
    perm.state = 'cancelled'; perm.decided_at = now();
    this.event(session, 'permission.resolved', { id: perm.id, tool: perm.tool, decision: 'cancelled', note: why });
    perm._resolve({ decision: 'deny', note: why, cancelled: true });
  }

  // ---- waiting: the call an agent uses instead of holding a stream open ------------------------
  wait(id, { after = 0, timeout_s = 60 } = {}) {
    const session = this.must(id);
    const replays = () => this.replay(id, after, 2000);
    const answer = (reason, events, live) => {
      const tail = events.slice(-200);
      if (live?.seq > after && !tail.some((ev) => ev.seq === live.seq)) {
        tail.push(live);
        tail.sort((a, b) => a.seq - b.seq);
      }
      return {
        reason, session: this.view(session), events: tail.slice(-200),
        next_after: session.seq, pending_permissions: this.pending(id), last_message: session.last_message,
      };
    };
    const reasonOf = (ev) => ev.type.replace('.', '_');
    const events = replays();
    const latest = events.findLast((ev) => ATTENTION.has(ev.type));
    const live = session._attention;
    const last = live?.seq > after && live.seq > (latest?.seq ?? 0) ? live : latest;
    // An approval that was already answered is not news: the turn went on, so keep waiting for its end.
    const answered = last?.type === 'permission.requested' && session.state !== 'waiting' && !this.pending(id).length;
    if (last && !answered) return Promise.resolve(answer(reasonOf(last), events, last));
    if (session.state === 'idle' || session.state === 'closed') return Promise.resolve(answer(session.state, events));
    if (session.state === 'waiting') return Promise.resolve(answer('permission_requested', events));
    return new Promise((resolve) => {
      const done = (reason, ev) => { clearTimeout(timer); this.off('event', onEvent); resolve(answer(reason, replays(), ev)); };
      const onEvent = (ev) => { if (ev.session_id === id && ATTENTION.has(ev.type)) done(reasonOf(ev), ev); };
      const timer = setTimeout(() => done('timeout'), Math.max(1, Math.min(timeout_s, 600)) * 1000);
      this.on('event', onEvent);
    });
  }

  // ---- races: the same prompt to several agents ------------------------
  async createRace({ prompt, cwd, agents, mode = 'ask' }) {
    if (!Array.isArray(agents) || agents.length < 2) {
      throw new ApiError(400, 'bad_field', 'A race needs at least two agents.', 'Send "agents" as a list such as ["claude", "codex", "ollama:qwen3.8:27b"].', 'agents');
    }
    let root;
    try { root = worktrees.folder(cwd); } catch { throw new ApiError(400, 'bad_cwd', `"${cwd}" is not a folder on this machine.`, 'Send "cwd" as an absolute path to an existing folder.', 'cwd'); }
    const specs = agents.map(racerSpec);
    for (const spec of specs) {
      if (!this.adapters.get(spec.agent)) throw new ApiError(404, 'unknown_agent', `No agent named "${spec.agent}".`, `Use ids from agents.list: ${[...this.adapters.keys()].join(', ')}.`, 'agents');
    }
    return this.profiles.duringCreate(specs, () => this.#startRace({ prompt, root, mode, specs }));
  }

  async #startRace({ prompt, root, mode, specs }) {
    this.profiles.assertWorkspace({ cwd: root });
    if (mode !== 'ask') {
      const info = await worktrees.inspect(root, { bare: true });
      if (!info.git) {
        throw new ApiError(409, 'race_needs_git', 'A race in edits or full needs a git repository for its worktrees.',
          'Run the race in "ask" to share the folder, or use a git repository with a commit.', 'cwd');
      }
      // The checkout contains the repository, including folders outside the selected subfolder.
      this.profiles.assertWorkspace({ cwd: info.repo });
    }
    const race = { id: newId('race'), prompt, cwd: root, mode, created_at: now(), session_ids: [], worktrees: [] };
    const members = [];
    try {
      for (const [i, spec] of specs.entries()) {
        const raceTree = mode === 'ask' ? undefined : {
          name: join(race.id, `${i + 1}-${spec.agent}`), branch: `cortex/${race.id}-${i + 1}-${spec.agent}`,
          base: race.base, source: members[0]?.worktree_identity,
        };
        const session = await this.#prepareSession({ ...spec, cwd: root, mode, race_id: race.id,
          title: `${spec.agent}${spec.model ? ` (${spec.model})` : ''}: ${brief(prompt, 48)}` }, raceTree);
        members.push(session);
        race.session_ids.push(session.id);
        if (session.worktree) {
          race.base ??= session.worktree.base;
          race.repo ??= session.worktree.repo;
          race.worktrees.push(session.cwd);
        }
      }
      for (const session of members) {
        this.#folderAvailable(session.cwd);
        try { if (worktrees.folder(session.cwd) === session.cwd) continue; }
        catch { /* The folder disappeared during setup. */ }
        throw new ApiError(409, 'worktree_changed', 'A race folder moved during setup.', 'Choose the folder again.', 'cwd');
      }
      for (const session of members) {
        this.#assertNoGitWrite(session);
        this.profiles.assertWorkspace(session);
        this.profiles.envFor(session.profile, session.agent);
      }
      const saved = { ...Object.fromEntries(this.races), [race.id]: race };
      this.saveRaces(saved);
      this.races.set(race.id, race);
    } catch (err) {
      for (const session of members) {
        session.race_id = null;
        this.#publishSession(session);
        this.#stopSession(session);
      }
      if (members.length || race.worktrees.length) {
        race.error = err instanceof ApiError ? err.toJSON().error : {
          code: 'race_prepare_failed', message: 'The host could not prepare every racer.',
        };
        try {
          this.saveRaces({ ...Object.fromEntries(this.races), [race.id]: race });
          this.races.set(race.id, race);
        } catch { /* An unsaved race stays out of the list. The original failure stands. */ }
      }
      throw err;
    }
    for (const session of members) this.sessions.set(session.id, session);
    for (const session of members) this.#publishSession(session);
    for (const session of members) this.prompt(session.id, prompt);
    return this.raceView(race);
  }
  raceView(race) {
    const sessions = race.session_ids.map((id) => this.sessions.get(id)).filter(Boolean).map((s) => this.view(s));
    return { ...race, sessions, done: sessions.every((s) => s.state === 'idle' || s.state === 'closed') };
  }
  saveRaces(races = Object.fromEntries(this.races)) { this.store.saveRaces(races); }
  raceEvent(race, type, data) {
    const ev = { session_id: race.id, race_id: race.id, seq: race.event_seq = (race.event_seq || 0) + 1, ts: now(), type, data };
    try {
      this.saveRaces();
      this.store.appendRace(race.id, ev);
    } catch (err) {
      process.stderr.write(`cortex-host: could not write the log of race ${race.id}: ${err.message}\n`);
    }
    this.emit('event', ev);
  }
  mustRace(id) {
    const race = this.races.get(id);
    if (!race) throw new ApiError(404, 'unknown_race', `No race with id "${id}".`, 'Call races.list for the ids on this host.', 'id');
    return race;
  }
  getRace(id) { return this.raceView(this.mustRace(id)); }
  listRaces() { return [...this.races.values()].map((r) => this.raceView(r)).reverse(); }
}
