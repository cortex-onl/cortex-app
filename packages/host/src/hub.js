// The hub owns sessions, turns, approvals and the event log. Every surface (HTTP, the browser,
// the phone, the CLI, MCP) goes through these methods, so they cannot disagree.
import { EventEmitter } from 'node:events';
import { realpathSync, statSync } from 'node:fs';
import { resolve as resolvePath, basename, join } from 'node:path';
import * as worktrees from './worktrees.js';
import { ApiError, APPROVAL_INPUT_LIMIT, newId, now, clip } from './util.js';
import { Checkpoints } from './checkpoints.js';
import { Profiles } from './profiles.js';
import { bindWorkspace } from './checkpoint-workspace.js';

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
  if (!spec || typeof spec.agent !== 'string' || (spec.model !== undefined && typeof spec.model !== 'string')
    || (spec.profile !== undefined && typeof spec.profile !== 'string')) {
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
    this.checkpoints = new Checkpoints(store.dir, config.checkpoints, (...args) => this.event(...args));
    this.races = new Map(Object.entries(store.readJson('..', 'races.json', {})));
    for (const s of store.loadSessions()) {
      this.sessions.set(s.id, s);
      this.checkpoints.register(s);
      if (s.state === 'running' || s.state === 'waiting') {
        this.event(s, 'checkpoint.skipped', { turn: s.turns, reason: 'The host restarted before the end checkpoint.' });
        this.event(s, 'turn.failed', {
          turn: s.turns, code: 'host_restarted',
          message: 'The host restarted while this turn was running.', fix: 'Send the message again.',
        });
      }
    }
  }

  // ---- reading -------------------------------------------------------------------------------
  must(id) {
    const s = this.sessions.get(id);
    if (!s) throw new ApiError(404, 'unknown_session', `No session with id "${id}".`, 'Call sessions.list for the ids on this host.', 'id');
    return s;
  }
  view(s) {
    const { native, allow_tools, checkpoint_workspace, ...pub } = s;
    for (const k of Object.keys(pub)) if (k.startsWith('_')) delete pub[k];
    pub.pending_permissions = this.pending(s.id).length;
    return pub;
  }
  list({ state, limit = 200 } = {}) {
    let all = [...this.sessions.values()];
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
  permView(p) { const { _resolve, ...pub } = p; return pub; }
  partial(sessionId) { return this.sessions.get(sessionId)?._partial || ''; }

  // ---- the event log -------------------------------------------------------------------------
  event(session, type, data = {}) {
    if (EPHEMERAL.has(type)) {
      // Deltas are fanned out live and never stored: the finished message is what the log keeps.
      if (type === 'message.delta') session._partial = (session._partial || '') + (data.text || '');
      const ev = { session_id: session.id, seq: session.seq, ts: now(), type, ephemeral: true, data };
      this.emit('event', ev);
      return ev;
    }
    const ev = { session_id: session.id, seq: ++session.seq, ts: now(), type, data };
    this.#apply(session, ev);
    // A log that cannot be written (a full disk, a removed folder) is reported, not thrown: events
    // arrive from agent callbacks and finished turns, where a throw would stop the whole host.
    try {
      this.store.append(session.id, ev);
      this.#save(session);
    } catch (err) {
      process.stderr.write(`cortex-host: could not write the log of session ${session.id} (event ${ev.seq}, ${type}): ${err.message}\n`);
    }
    this.emit('event', ev);
    return ev;
  }
  #save(session) {
    const copy = {};
    for (const [k, v] of Object.entries(session)) if (!k.startsWith('_')) copy[k] = v;
    this.store.saveSession(copy);
  }
  #apply(s, ev) {
    const d = ev.data;
    s.updated_at = ev.ts;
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
      case 'turn.failed': s.state = 'idle'; s.last_turn = 'failed'; s.last_error = { code: d.code, message: d.message, fix: d.fix }; break;
      case 'session.closed': s.state = 'closed'; break;
    }
  }

  // ---- sessions and turns --------------------------------------------------------------------
  async createSession(input, parent) {
    const adapter = this.adapters.get(input.agent);
    if (!adapter) {
      throw new ApiError(404, 'unknown_agent', `No agent named "${input.agent}".`,
        `Call agents.list and use one of its ids: ${[...this.adapters.keys()].join(', ')}.`, 'agent');
    }
    let cwd;
    try { cwd = realpathSync(resolvePath(input.cwd)); if (!statSync(cwd).isDirectory()) throw new Error('not a folder'); }
    catch { throw new ApiError(400, 'bad_cwd', `"${input.cwd}" is not a folder on this machine.`, 'Send "cwd" as an absolute path to an existing folder.', 'cwd'); }
    const session = {
      id: newId('ses'), agent: adapter.id, agent_label: adapter.label, cwd,
      model: input.model || null, mode: input.mode || 'ask',
      title: input.title || (input.prompt ? brief(input.prompt, 64) : `${adapter.label} in ${basename(cwd)}`),
      state: 'idle', seq: 0, turns: 0, created_at: now(), updated_at: now(),
      usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
      last_prompt: null, last_message: null, last_turn: null, last_error: null,
      race_id: input.race_id || null, allow_tools: [], native: {},
      ...(input.profile === undefined ? {} : { profile: input.profile }),
      ...(parent && { parent }),
    };
    return this.profiles.duringCreate([session], async () => {
      if (input.worktree) {
        session.worktree = await worktrees.create(cwd, join(this.store.dir, 'worktrees', session.id), input.branch || `cortex/${session.id}`);
        session.cwd = session.worktree.path;
      }
      session.checkpoint_workspace = bindWorkspace(session);
      this.sessions.set(session.id, session);
      this.#save(session);
      this.event(session, 'session.created', { agent: session.agent, cwd: session.cwd, model: session.model, mode: session.mode,
        ...(session.profile === undefined ? {} : { profile: session.profile }) });
      if (input.prompt) this.prompt(session.id, input.prompt);
      return this.view(session);
    });
  }

  #run(session) {
    let run = this.runs.get(session.id);
    if (run) return run;
    const adapter = this.adapters.get(session.agent);
    if (!adapter) throw new ApiError(409, 'agent_missing', `The agent "${session.agent}" is not installed on this host any more.`, 'Call agents.list, then start a new session with an agent that is available.');
    const io = {
      // Titles name files the way a person in that folder would: greet.js, not /Users/.../project/greet.js.
      emit: (type, data) => this.event(session, type, typeof data?.title === 'string' ? { ...data, title: short(session, data.title) } : data),
      permission: (req) => this.requestPermission(session, { ...req, title: short(session, req.title || req.tool) }),
      save: () => this.#save(session),
      store: this.store,
    };
    const cfg = this.config.agents?.[session.agent] || {};
    const env = this.profiles.envFor(session.profile, session.agent);
    run = adapter.create(session, io, env ? { ...cfg, env: { ...cfg.env, ...env } } : cfg);
    this.runs.set(session.id, run);
    return run;
  }

  prompt(id, text) {
    const session = this.must(id);
    if (session.state === 'closed') throw new ApiError(409, 'session_closed', 'This session is closed.', 'Start a new one with sessions.create.');
    this.checkpoints.assertAvailable(session);
    if (session.state !== 'idle') {
      throw new ApiError(409, 'turn_in_progress', 'This session is still working on the last message.',
        'Call sessions.wait until it returns, or sessions.interrupt, then send again.');
    }
    const run = this.#run(session);
    const turn = session.turns + 1;
    const label = session.agent_label;
    const progress = session._progress = { started: false, interrupted: false };
    if (!session.checkpoint_workspace) {
      try { session.checkpoint_workspace = bindWorkspace(session); } catch { /* checkpoint capture reports an unavailable folder */ }
    }
    this.checkpoints.startTurn(session);
    this.event(session, 'turn.started', { turn, text });
    this.checkpoints.capture(session, turn, 'start').then(() => {
      if (session.state === 'closed' || progress.interrupted) return { stop_reason: 'cancelled' };
      progress.started = true;
      return run.prompt(text);
    }).then(
      (r) => this.#finishTurn(session, turn, 'turn.completed', { stop_reason: r?.stop_reason || 'end_turn' }),
      (err) => {
        this.#cancelPermissions(session, 'The turn ended before this was answered.');
        return this.#finishTurn(session, turn, 'turn.failed', {
          code: err.code || 'agent_error', message: clip(String(err.message || err), 2000),
          fix: err.fix || `Check that ${label} runs from a terminal on this machine and is signed in, then send the message again.`,
        });
      },
    );
    return { session_id: id, turn, after: session.seq };
  }

  async #finishTurn(session, turn, type, data) {
    if (session.state !== 'closed') await this.checkpoints.capture(session, turn, 'end');
    this.checkpoints.active.delete(session);
    delete session._progress;
    if (session.state !== 'closed') this.event(session, type, { turn, ...data });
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

  async close(id, { worktree = 'keep', force = false } = {}) {
    const session = this.must(id);
    const remove = worktree === 'remove' && session.worktree && !session.worktree_removed;
    const release = remove ? this.checkpoints.reserveRemoval(session) : null;
    try {
      if (remove && !force && await worktrees.dirty(session.worktree))
        throw new ApiError(409, 'worktree_dirty', 'The worktree has uncommitted changes.', 'Commit the changes, keep the worktree, or set force to true.', 'worktree');
      this.#cancelPermissions(session, 'The session was closed.');
      const run = this.runs.get(id);
      if (run) { try { run.close(); } catch { /* already gone */ } this.runs.delete(id); }
      if (remove) {
        await worktrees.remove(session.worktree, force);
        session.worktree_removed = true;
      }
      if (session.state !== 'closed') this.event(session, 'session.closed', {});
      else this.#save(session);
      return { ...this.view(session), ...(session.worktree ? { branch_kept: session.worktree.branch } : {}) };
    } finally { release?.(); }
  }

  shutdown() {
    this.emit('shutdown');
    for (const run of this.runs.values()) { try { run.close(); } catch { /* already gone */ } }
    this.runs.clear();
  }

  // ---- approvals -----------------------------------------------------------------------------
  /** Called by an adapter when its agent wants to do something. Resolves to { decision, note }. */
  requestPermission(session, req) {
    const base = { tool: req.tool, title: clip(req.title || req.tool, 300), kind: req.kind || 'other' };
    const auto = (rule) => { this.event(session, 'permission.auto', { ...base, decision: 'allow', rule }); return Promise.resolve({ decision: 'allow', auto: true }); };
    const { decisions, signal } = req;
    if (signal?.aborted) return Promise.resolve({ decision: 'deny', cancelled: true });
    // Request-specific decisions belong to the adapter, including any session grant.
    if (!decisions) {
      if (session.mode === 'full') return auto('mode full allows every action');
      if (session.mode === 'edits' && base.kind === 'edit') return auto('mode edits allows file edits');
      if (session.allow_tools.includes(req.tool)) return auto(`"${req.tool}" was allowed for this session`);
    }
    const perm = {
      id: newId('perm'), session_id: session.id, agent: session.agent, cwd: req.cwd ?? session.cwd,
      ...base, input: clip(req.input, APPROVAL_INPUT_LIMIT), state: 'pending', created_at: now(),
      ...(decisions && { decisions }),
    };
    return new Promise((resolve) => {
      const cancel = () => this.#cancelPermission(session, perm, signal.reason);
      perm._resolve = (answer) => {
        signal?.removeEventListener('abort', cancel);
        resolve(answer);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      this.permissions.set(perm.id, perm);
      this.event(session, 'permission.requested', this.permView(perm));
    });
  }

  decide(id, decision, note) {
    const perm = this.permissions.get(id);
    if (!perm) throw new ApiError(404, 'unknown_permission', `No approval request with id "${id}".`, 'Call permissions.list for the pending ids.', 'id');
    if (perm.state !== 'pending') throw new ApiError(409, 'already_decided', `This request was already ${perm.state}.`, 'Call permissions.list for the ones still pending.');
    if (perm.decisions && !perm.decisions.includes(decision)) {
      throw new ApiError(400, 'bad_field', 'This approval request does not offer that decision.',
        `Use one of the pending request’s decisions: ${perm.decisions.join(', ')}.`, 'decision');
    }
    const session = this.must(perm.session_id);
    perm.state = decision === 'deny' ? 'denied' : 'allowed';
    perm.decision = decision; perm.note = note || null; perm.decided_at = now();
    if (decision === 'allow_session' && !perm.decisions && !session.allow_tools.includes(perm.tool)) session.allow_tools.push(perm.tool);
    this.event(session, 'permission.resolved', { id, tool: perm.tool, decision, note: perm.note });
    perm._resolve({ decision, note: perm.note });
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
    const answer = (reason) => {
      const events = this.store.readEvents(id, after, 2000);
      return {
        reason, session: this.view(session), events: events.slice(-200),
        next_after: session.seq, pending_permissions: this.pending(id), last_message: session.last_message,
      };
    };
    const reasonOf = (ev) => ev.type.replace('.', '_');
    const seen = this.store.readEvents(id, after, 2000).filter((ev) => ATTENTION.has(ev.type));
    const last = seen[seen.length - 1];
    // An approval that was already answered is not news: the turn went on, so keep waiting for its end.
    const answered = last?.type === 'permission.requested' && session.state === 'running' && !this.pending(id).length;
    if (last && !answered) return Promise.resolve(answer(reasonOf(last)));
    if (session.state === 'idle' || session.state === 'closed') return Promise.resolve(answer(session.state));
    if (session.state === 'waiting') return Promise.resolve(answer('permission_requested'));
    return new Promise((resolve) => {
      const done = (reason) => { clearTimeout(timer); this.off('event', onEvent); resolve(answer(reason)); };
      const onEvent = (ev) => { if (ev.session_id === id && ATTENTION.has(ev.type)) done(reasonOf(ev)); };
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
    try { root = realpathSync(resolvePath(cwd)); } catch { throw new ApiError(400, 'bad_cwd', `"${cwd}" is not a folder on this machine.`, 'Send "cwd" as an absolute path to an existing folder.', 'cwd'); }
    const specs = agents.map(racerSpec);
    for (const spec of specs) {
      if (!this.adapters.get(spec.agent)) throw new ApiError(404, 'unknown_agent', `No agent named "${spec.agent}".`, `Use ids from agents.list: ${[...this.adapters.keys()].join(', ')}.`, 'agents');
    }
    return this.profiles.duringCreate(specs, () => this.#startRace({ prompt, root, mode, specs }));
  }

  async #startRace({ prompt, root, mode, specs }) {
    const isGit = (await worktrees.inspect(root)).git;
    if (!isGit && mode !== 'ask') {
      throw new ApiError(409, 'race_needs_git', 'A race in edits or full needs a git repository for its worktrees.',
        'Run the race in "ask" to share the folder, or use a git repository with a commit.', 'cwd');
    }
    const race = { id: newId('race'), prompt, cwd: root, mode, created_at: now(), session_ids: [], worktrees: [] };
    for (const [i, spec] of specs.entries()) {
      let dir = root;
      if (isGit && mode !== 'ask') {
        dir = join(this.store.dir, 'worktrees', race.id, `${i + 1}-${spec.agent}`);
        dir = (await worktrees.create(root, dir, `cortex/${race.id}-${i + 1}-${spec.agent}`)).path;
        race.worktrees.push(dir);
      }
      const s = await this.createSession({ ...spec, cwd: dir, mode, prompt, race_id: race.id, title: `${spec.agent}${spec.model ? ` (${spec.model})` : ''}: ${brief(prompt, 48)}` });
      race.session_ids.push(s.id);
    }
    this.races.set(race.id, race);
    this.store.writeJson('..', 'races.json', Object.fromEntries(this.races));
    return this.raceView(race);
  }
  raceView(race) {
    const sessions = race.session_ids.map((id) => this.sessions.get(id)).filter(Boolean).map((s) => this.view(s));
    return { ...race, sessions, done: sessions.every((s) => s.state === 'idle' || s.state === 'closed') };
  }
  getRace(id) {
    const race = this.races.get(id);
    if (!race) throw new ApiError(404, 'unknown_race', `No race with id "${id}".`, 'Call races.list for the ids on this host.', 'id');
    return this.raceView(race);
  }
  listRaces() { return [...this.races.values()].map((r) => this.raceView(r)).reverse(); }
}
