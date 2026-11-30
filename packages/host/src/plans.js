import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MODES } from './hub.js';
import { ApiError, newId, now } from './util.js';

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const active = (step) => step.state === 'running' || step.state === 'needs_attention';

function orderSteps(input) {
  const byId = new Map();
  if (input.length === 0) throw new ApiError(400, 'bad_field', 'A plan needs at least one step.', 'Add a step to the steps list.', 'steps');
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
  #sessions = new Map(); // Only sessions whose first turn still controls a plan step.
  #launches = new Map();
  #stopped = false;

  constructor(hub, defaultModel) {
    this.hub = hub;
    this.defaultModel = defaultModel;
    this.cwd = process.cwd();
    this.dir = join(hub.store.dir, 'plans');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const file of readdirSync(this.dir)) {
      if (!/^plan_[0-9a-f]{12}\.json$/.test(file)) continue;
      try {
        const plan = JSON.parse(readFileSync(join(this.dir, file), 'utf8'));
        if (`${plan.id}.json` === file && Array.isArray(plan.steps)) this.#plans.set(plan.id, plan);
      } catch { /* skip a broken plan file, as with session storage */ }
    }

    const onEvent = (event) => {
      const tracked = this.#sessions.get(event.session_id);
      if (tracked) this.#safely(() => this.#onEvent(tracked, event));
    };
    const onInterrupt = (id) => {
      const tracked = this.#sessions.get(id);
      if (tracked) this.#safely(() => this.#finish(tracked.plan, tracked.step, 'failed', { message: 'The step was interrupted.' }));
    };
    hub.on('event', onEvent);
    hub.on('turn.interrupted', onInterrupt);
    hub.once('shutdown', () => {
      this.#stopped = true;
      hub.off('event', onEvent);
      hub.off('turn.interrupted', onInterrupt);
    });
    this.#safely(() => this.#recover());
  }

  #save(plan) {
    const path = join(this.dir, `${plan.id}.json`);
    writeFileSync(path + '.tmp', JSON.stringify(plan, null, 2) + '\n', { mode: 0o600 });
    renameSync(path + '.tmp', path);
  }

  #safely(work) {
    try { work(); }
    catch (err) { process.stderr.write(`cortex-host: could not update a plan: ${err.message}\n`); }
  }

  create({ title, steps }) {
    const plan = { id: newId('plan'), title, steps: orderSteps(steps), created_at: now(), status: 'ready' };
    this.#save(plan);
    this.#plans.set(plan.id, plan);
    return plan;
  }

  get(id, field = 'id') {
    const plan = this.#plans.get(id);
    if (!plan) throw new ApiError(404, 'unknown_plan', `No plan with id "${id}".`, 'Call plans.list for the ids on this host.', field);
    return plan;
  }

  list() {
    return { plans: [...this.#plans.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)) };
  }

  run(id) {
    const plan = this.get(id);
    if (plan.status === 'ready') {
      plan.status = 'running';
      this.#advance(plan);
    }
    return plan;
  }

  async cancel(id) {
    const plan = this.get(id);
    if (plan.status !== 'cancelled' && plan.status !== 'done') {
      const interrupt = plan.steps.filter((step) => active(step) && step.session_id).map((step) => step.session_id);
      plan.status = 'cancelled';
      for (const step of plan.steps) {
        if (active(step)) this.#setResult(step, 'failed', { message: 'The plan was cancelled.' });
        else if (step.state === 'waiting') step.state = 'blocked';
      }
      this.#save(plan);
      for (const id of interrupt) this.hub.interrupt(id);
    }
    await Promise.all(plan.steps.map((step) => this.#launches.get(step)));
    return plan;
  }

  #advance(plan) {
    if (this.#stopped || plan.status !== 'running') return;
    const byId = new Map(plan.steps.map((step) => [step.id, step]));
    const ready = [];
    for (const step of plan.steps) {
      if (step.state !== 'waiting') continue;
      const prerequisites = step.after.map((id) => byId.get(id));
      if (prerequisites.some((s) => s.state === 'failed' || s.state === 'blocked')) step.state = 'blocked';
      else if (prerequisites.every((s) => s.state === 'done')) {
        step.state = 'running';
        ready.push(step);
      }
    }
    if (plan.steps.every((step) => !active(step) && step.state !== 'waiting')) plan.status = 'done';
    this.#save(plan);
    for (const step of ready) {
      const launch = this.#launch(plan, step).finally(() => this.#launches.delete(step));
      this.#launches.set(step, launch);
    }
  }

  async #launch(plan, step) {
    try {
      const { agent, cwd, mode, title, worktree } = step;
      const model = await this.defaultModel(agent);
      if (this.#stopped || plan.status !== 'running') return;
      const session = await this.hub.createSession({ agent, model, cwd: cwd ?? this.cwd, mode, title, worktree },
        { plan: plan.id, step: step.id });
      if (this.#stopped) return;
      step.session_id = session.id;
      if (plan.status === 'cancelled') {
        // A worktree allocation may finish after cancellation. It has no turn to interrupt.
        await this.hub.close(session.id);
        this.#save(plan);
      } else {
        this.#save(plan);
        this.#prompt(plan, step);
      }
    } catch (err) {
      if (!this.#stopped && plan.status === 'running') {
        this.#safely(() => this.#finish(plan, step, 'failed', this.#error(err)));
      }
    }
  }

  #prompt(plan, step) {
    this.#sessions.set(step.session_id, { plan, step });
    this.hub.prompt(step.session_id, step.prompt);
  }

  #error(err) {
    return { code: err.code || 'host_error', message: err.message, fix: err.fix };
  }

  #onEvent({ plan, step }, { type, data }) {
    if (type === 'permission.requested' || type === 'permission.resolved') {
      const state = this.hub.must(step.session_id).state === 'waiting' ? 'needs_attention' : 'running';
      if (step.state !== state) {
        step.state = state;
        this.#save(plan);
      }
    } else if (type === 'session.closed') this.#finish(plan, step, 'failed', { message: 'The step session was closed.' });
    else if (data.turn === 1 && (type === 'turn.failed' || type === 'turn.completed')) {
      this.#finishTurn(plan, step, { type, data });
    }
  }

  #finishTurn(plan, step, { type, data }) {
    if (type === 'turn.failed') this.#finish(plan, step, 'failed', this.#error(data));
    else if (data.stop_reason === 'cancelled') this.#finish(plan, step, 'failed', { message: 'The step was interrupted.' });
    else this.#finish(plan, step, 'done');
  }

  #setResult(step, state, error) {
    this.#sessions.delete(step.session_id);
    step.state = state;
    if (error) step.error = error;
  }

  #finish(plan, step, state, error) {
    this.#setResult(step, state, error);
    // Advance after listeners have seen the prerequisite's terminal event.
    this.#save(plan);
    queueMicrotask(() => this.#safely(() => this.#advance(plan)));
  }

  #recover() {
    const links = this.#planSessions();
    for (const plan of this.#plans.values()) {
      if (plan.status !== 'running') continue;
      this.#safely(() => {
        for (const step of plan.steps.filter(active)) {
          const session = links.get(plan.id)?.get(step.id);
          if (session) step.session_id = session.id;
          if (!step.session_id) {
            step.state = 'waiting'; // An allocation had started but no session was saved.
            continue;
          }
          if (!session || session.state === 'closed') {
            this.#setResult(step, 'failed', { message: 'The step session is missing or closed.' });
            continue;
          }
          const outcome = this.hub.store.readEvents(session.id, 0, Infinity)
            .find((event) => event.data.turn === 1 && (event.type === 'turn.completed' || event.type === 'turn.failed'));
          if (outcome) this.#finishTurn(plan, step, outcome);
          else if (session.turns === 0) {
            step.state = 'running';
            try { this.#prompt(plan, step); }
            catch (err) { this.#setResult(step, 'failed', this.#error(err)); }
          } else this.#setResult(step, 'failed', { message: 'The first turn has no recorded result.' });
        }
        this.#advance(plan);
      });
    }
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
    const plans = id === undefined ? this.#plans.values() : [this.get(id, 'plan')];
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
