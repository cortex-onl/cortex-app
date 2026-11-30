import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MODES } from './hub.js';
import { bindWorkspace } from './checkpoint-workspace.js';
import { requireWorkspace, sessionFolder } from './session-workspace.js';
import { ApiError, newId, now } from './util.js';

export const MAX_PLAN_STEPS = 64;
export const MAX_ACTIVE_PLAN_STEPS = 4;
const SUCCESSFUL_STOPS = new Set(['end_turn', 'stop_sequence']);

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const active = (step) => step.state === 'running' || step.state === 'needs_attention';

function orderSteps(input) {
  const byId = new Map();
  if (input.length === 0) throw new ApiError(400, 'bad_field', 'A plan needs at least one step.', 'Add a step to the steps list.', 'steps');
  if (input.length > MAX_PLAN_STEPS) {
    throw new ApiError(422, 'plan_too_large', `A plan can have at most ${MAX_PLAN_STEPS} steps.`, 'Split the work into smaller plans.', 'steps');
  }
  for (const [index, item] of input.entries()) {
    if (!item || !['id', 'title', 'agent', 'prompt'].every((key) => nonempty(item[key]))
      || !MODES.includes(item.mode) || !Array.isArray(item.after) || !item.after.every(nonempty)
      || (item.cwd !== undefined && !nonempty(item.cwd))
      || (item.worktree !== undefined && typeof item.worktree !== 'boolean')) {
      throw new ApiError(400, 'bad_field', `Step ${index + 1} has missing or invalid fields.`,
        'Give each step an id, title, agent, mode, prompt and an after list. Use a folder string and a worktree boolean if provided.', 'steps');
    }
    const { id, title, agent, mode, prompt, cwd, worktree, after } = item;
    if (byId.has(id)) throw new ApiError(422, 'duplicate_step', `Step "${id}" occurs twice.`, 'Use a unique id for every step.', 'steps');
    byId.set(id, { id, title, agent, mode, prompt, cwd, worktree, after: [...new Set(after)], state: 'waiting', session_id: null });
  }

  const remaining = new Map();
  const dependents = new Map();
  const ordered = [];
  for (const step of byId.values()) {
    remaining.set(step.id, step.after.length);
    if (!step.after.length) ordered.push(step);
    for (const dependency of step.after) {
      if (!byId.has(dependency)) {
        throw new ApiError(422, 'unknown_step', `Step "${step.id}" comes after unknown step "${dependency}".`,
          'Use an id from this plan or remove that id from the after list.', 'steps');
      }
      if (!dependents.has(dependency)) dependents.set(dependency, []);
      dependents.get(dependency).push(step);
    }
  }
  // Iteratively remove prerequisites so long chains do not grow the call stack.
  for (const step of ordered) {
    for (const dependent of dependents.get(step.id) || []) {
      const count = remaining.get(dependent.id) - 1;
      remaining.set(dependent.id, count);
      if (count === 0) ordered.push(dependent);
    }
  }
  if (ordered.length === byId.size) return ordered;

  const seen = new Map();
  let id = [...byId.keys()].find((key) => remaining.get(key) > 0);
  while (!seen.has(id)) {
    seen.set(id, seen.size);
    id = byId.get(id).after.find((key) => remaining.get(key) > 0);
  }
  const cycle = [id, ...[...seen.keys()].slice(seen.get(id)).reverse()].join(' -> ');
  throw new ApiError(422, 'plan_has_cycle', `The plan contains a cycle: ${cycle}.`, 'Remove an after link in this cycle.', 'steps');
}

export class Plans {
  #plans = new Map();
  #sessions = new Map(); // First turns still occupying a plan slot.
  #launches = new Map();
  #slots = new Set();
  #cancelling = new Map();
  #dirty = new Set();
  #scheduled = false;
  #retryTimer;
  #stopped = false;

  constructor(hub, defaultModel) {
    this.hub = hub;
    this.defaultModel = defaultModel;
    this.cwd = process.cwd();
    this.dir = join(hub.store.dir, 'plans');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.dir).isDirectory()) throw new Error('The plans path must be a directory.');
    chmodSync(this.dir, 0o700);
    for (const file of readdirSync(this.dir)) {
      if (!/^plan_[0-9a-f]{12}\.json$/.test(file)) continue;
      try {
        const plan = JSON.parse(readFileSync(join(this.dir, file), 'utf8'));
        if (`${plan.id}.json` === file && Array.isArray(plan.steps)) this.#plans.set(plan.id, plan);
      } catch { /* skip a broken plan file, as with session storage */ }
    }

    const onEvent = (event) => {
      const tracked = this.#sessions.get(event.session_id);
      if (tracked) this.#onEvent(tracked, event);
    };
    const onInterrupt = (id) => {
      const tracked = this.#sessions.get(id);
      if (tracked && active(tracked.step) && !this.#cancelling.has(tracked.plan)) {
        this.#finish(tracked.plan, tracked.step, 'failed', { message: 'The step was interrupted.' });
      }
    };
    hub.on('event', onEvent);
    hub.on('turn.interrupted', onInterrupt);
    hub.once('shutdown', (pending) => {
      this.#stopped = true;
      clearTimeout(this.#retryTimer);
      hub.off('event', onEvent);
      hub.off('turn.interrupted', onInterrupt);
      pending.push(...this.#launches.values());
    });
    this.#recover();
  }

  #save(plan) {
    const path = join(this.dir, `${plan.id}.json`);
    const temp = path + '.' + newId('tmp');
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try { writeFileSync(fd, JSON.stringify(plan, null, 2) + '\n'); }
      finally { closeSync(fd); }
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }

  #persist(plan) {
    this.#dirty.add(plan);
    try {
      this.#save(plan);
      this.#dirty.delete(plan);
    } catch (err) {
      if (!this.#retryTimer && !this.#stopped) {
        this.#retryTimer = setTimeout(() => {
          this.#retryTimer = undefined;
          this.#advance();
        }, 1000);
        this.#retryTimer.unref();
      }
      throw err;
    }
  }

  #safely(work) {
    try { work(); return true; }
    catch (err) {
      process.stderr.write(`cortex-host: could not update a plan: ${err.message}\n`);
      return false;
    }
  }

  create({ title, steps }) {
    const ordered = orderSteps(steps);
    for (const step of ordered) {
      const cwd = sessionFolder(step.cwd ?? this.cwd);
      step.cwd = cwd;
      step.workspace_id = bindWorkspace({ cwd });
    }
    const plan = { id: newId('plan'), title, steps: ordered, created_at: now(), status: 'ready' };
    this.#save(plan);
    this.#plans.set(plan.id, plan);
    return this.#view(plan);
  }

  #get(id, field = 'id') {
    const plan = this.#plans.get(id);
    if (!plan) throw new ApiError(404, 'unknown_plan', `No plan with id "${id}".`, 'Call plans.list for the ids on this host.', field);
    return plan;
  }

  #view(plan, read = true) {
    if (!read) return { id: plan.id, status: plan.status };
    return { ...plan, steps: plan.steps.map(({ workspace_id, ...step }) => step) };
  }

  get(id) { return this.#view(this.#get(id)); }

  list() {
    return { plans: [...this.#plans.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)).map((plan) => this.#view(plan)) };
  }

  run(id, read) {
    const plan = this.#get(id);
    if (this.#cancelling.has(plan)) {
      throw new ApiError(409, 'plan_cancelling', 'This plan has a pending cancellation.', 'Retry plans.cancel.');
    }
    if (plan.status === 'ready') {
      this.#save({ ...plan, status: 'running' });
      plan.status = 'running';
    }
    this.#advance();
    return this.#view(plan, read);
  }

  async cancel(id, read) {
    const plan = this.#get(id);
    if (plan.status !== 'cancelled' && plan.status !== 'done') {
      if (!this.#cancelling.has(plan)) {
        const ids = plan.steps.filter((step) => active(step) && this.#sessions.has(step.session_id)).map((step) => step.session_id);
        this.#cancelling.set(plan, new Set(ids));
      }
      const interrupts = this.#cancelling.get(plan);
      let failure;
      for (const sessionId of interrupts) {
        try { this.hub.interrupt(sessionId); }
        catch (err) {
          if (err.code !== 'nothing_running') { failure ??= err; continue; }
        }
        interrupts.delete(sessionId);
      }
      if (failure) throw failure;
      const steps = plan.steps.map((step) => {
        if (active(step)) return { ...step, state: 'failed', error: { message: 'The plan was cancelled.' } };
        if (step.state === 'waiting') return { ...step, state: 'blocked' };
        return step;
      });
      this.#save({ ...plan, status: 'cancelled', steps });
      plan.status = 'cancelled';
      for (const [index, step] of plan.steps.entries()) Object.assign(step, steps[index]);
      this.#cancelling.delete(plan);
      this.#dirty.delete(plan);
      this.#schedule();
    }
    await Promise.all(plan.steps.map((step) => this.#launches.get(step)));
    if (this.#dirty.has(plan) && !this.#stopped) this.#persist(plan);
    return this.#view(plan, read);
  }

  #schedule() {
    if (this.#scheduled || this.#stopped) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      this.#advance();
    });
  }

  #advance() {
    if (this.#stopped) return;
    for (const plan of this.#plans.values()) {
      if (this.#cancelling.has(plan)) continue;
      if (plan.status !== 'running' && !this.#dirty.has(plan)) continue;
      const ready = [];
      if (plan.status === 'running') {
        const byId = new Map(plan.steps.map((step) => [step.id, step]));
        for (const step of plan.steps) {
          if (step.state !== 'waiting') continue;
          const prerequisites = step.after.map((id) => byId.get(id)?.state);
          if (prerequisites.some((state) => !state || state === 'failed' || state === 'blocked')) {
            step.state = 'blocked';
            this.#dirty.add(plan);
          } else if (prerequisites.every((state) => state === 'done')) ready.push(step);
        }
        if (plan.steps.every((step) => !active(step) && step.state !== 'waiting')) {
          plan.status = 'done';
          this.#dirty.add(plan);
        }
      }
      if (this.#dirty.has(plan) && !this.#safely(() => this.#persist(plan))) continue;
      for (const step of ready) {
        if (this.#slots.size >= MAX_ACTIVE_PLAN_STEPS) break;
        step.state = 'running';
        this.#slots.add(step);
        const launch = this.#launch(plan, step).finally(() => {
          this.#launches.delete(step);
          if (!this.#sessions.has(step.session_id)) this.#freeSlot(step);
        });
        this.#launches.set(step, launch);
      }
    }
  }

  async #launch(plan, step) {
    try {
      if (!step.session_id) {
        const { agent, cwd, workspace_id, mode, title, worktree } = step;
        requireWorkspace(cwd, workspace_id);
        const model = await this.defaultModel(agent);
        if (this.#stopped || plan.status !== 'running' || this.#cancelling.has(plan)) return;
        const session = await this.hub.createSession({ agent, model, cwd, workspace_id, mode, title, worktree },
          { plan: plan.id, step: step.id });
        if (this.#stopped) return;
        step.session_id = session.id;
      }
      if (plan.status === 'cancelled' || this.#cancelling.has(plan)) {
        // An allocation may finish after cancellation. It has no turn to interrupt.
        await this.hub.close(step.session_id);
        this.#dirty.add(plan);
        this.#schedule();
      } else {
        this.#persist(plan);
        this.#sessions.set(step.session_id, { plan, step });
        try { this.hub.prompt(step.session_id, step.prompt); }
        catch (err) { this.#sessions.delete(step.session_id); throw err; }
      }
    } catch (err) {
      if (!this.#stopped && plan.status === 'running' && !this.#cancelling.has(plan)) {
        this.#finish(plan, step, 'failed', this.#error(err));
      }
    }
  }

  #error(err) {
    return { code: err.code || 'host_error', message: err.message, fix: err.fix };
  }

  #onEvent({ plan, step }, { type, data }) {
    const terminal = type === 'session.closed' || (data.turn === 1 && (type === 'turn.failed' || type === 'turn.completed'));
    if (terminal) {
      const session = this.hub.must(step.session_id);
      const release = () => {
        this.#sessions.delete(step.session_id);
        this.#freeSlot(step);
      };
      // A close event can precede the adapter exit and completion of its checkpoint work.
      if (type === 'session.closed') {
        Promise.allSettled([session._stopping, session._progress?.pending]).then(release);
      } else release();
    }
    if (!active(step) || this.#cancelling.has(plan)) return;
    if (type === 'permission.requested' || type === 'permission.resolved') {
      const state = this.hub.must(step.session_id).state === 'waiting' ? 'needs_attention' : 'running';
      if (step.state !== state) {
        step.state = state;
        this.#dirty.add(plan);
        this.#schedule();
      }
    } else if (type === 'session.closed') this.#finish(plan, step, 'failed', { message: 'The step session was closed.' });
    else if (terminal) this.#finishTurn(plan, step, { type, data });
  }

  #freeSlot(step) {
    this.#slots.delete(step);
    this.#schedule();
  }

  #finishTurn(plan, step, { type, data }) {
    if (type === 'turn.failed') this.#finish(plan, step, 'failed', this.#error(data));
    else if (SUCCESSFUL_STOPS.has(data.stop_reason)) this.#finish(plan, step, 'done');
    else if (data.stop_reason === 'cancelled') this.#finish(plan, step, 'failed', { message: 'The step was interrupted.' });
    else this.#finish(plan, step, 'failed', { message: `The first turn stopped with reason "${data.stop_reason}".` });
  }

  #finish(plan, step, state, error) {
    step.state = state;
    if (error) step.error = error;
    this.#dirty.add(plan);
    // Advance after listeners have seen the prerequisite's terminal event.
    this.#schedule();
  }

  #recover() {
    const links = this.#planSessions();
    for (const plan of this.#plans.values()) {
      if (plan.status !== 'running') continue;
      this.#safely(() => {
        for (const step of plan.steps) {
          if (!active(step) && step.state !== 'waiting') continue;
          const session = links.get(plan.id)?.get(step.id);
          if (session) step.session_id = session.id;
          if (!step.session_id) {
            step.state = 'waiting'; // No allocation was recorded before shutdown.
            continue;
          }
          if (!session || session.state === 'closed') {
            this.#finish(plan, step, 'failed', { message: 'The step session is missing or closed.' });
            continue;
          }
          const outcome = this.hub.store.readEvents(session.id, 0, Infinity)
            .find((event) => event.data.turn === 1 && (event.type === 'turn.completed' || event.type === 'turn.failed'));
          if (outcome) this.#finishTurn(plan, step, outcome);
          else if (session.turns === 0) step.state = 'waiting';
          else this.#finish(plan, step, 'failed', { message: 'The first turn has no recorded result.' });
        }
        this.#dirty.add(plan);
      });
    }
    this.#advance();
  }

  #planSessions(sessions = this.hub.sessions) {
    const plans = new Map();
    for (const session of sessions.values()) {
      const { plan, step } = session.parent || {};
      if (!plan) continue;
      if (!plans.has(plan)) plans.set(plan, new Map());
      plans.get(plan).set(step, session);
    }
    return plans;
  }

  graph(id, { localOnly = false } = {}) {
    const sessions = localOnly
      ? new Map([...this.hub.sessions].filter(([, session]) => !session._peer_id))
      : this.hub.sessions;
    const links = this.#planSessions(sessions);
    const plans = id === undefined ? this.#plans.values() : [this.#get(id, 'plan')];
    const chosen = new Set();
    const edges = [];
    for (const plan of plans) {
      const sessions = links.get(plan.id);
      for (const step of plan.steps) {
        const session = sessions?.get(step.id);
        if (!session) continue;
        chosen.add(session.id);
        for (const after of step.after) {
          const parent = sessions.get(after);
          if (parent) edges.push({ from: parent.id, to: session.id });
        }
      }
    }
    // The graph includes spawn descendants of the recorded plan sessions, or all sessions.
    const children = new Map();
    for (const session of sessions.values()) {
      const parentId = session.parent?.session;
      if (!sessions.has(parentId)) continue;
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId).push(session.id);
    }
    if (id === undefined) for (const sessionId of sessions.keys()) chosen.add(sessionId);
    for (const parentId of chosen) {
      for (const childId of children.get(parentId) || []) {
        chosen.add(childId);
        edges.push({ from: parentId, to: childId });
      }
    }
    const nodes = [...chosen].map((sessionId) => {
      const { id, title, state, parent, last_turn } = this.hub.must(sessionId);
      return { id, title, state, parent, last_turn };
    });
    return { nodes, edges };
  }
}
