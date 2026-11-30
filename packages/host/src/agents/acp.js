// One adapter for every agent that speaks the Agent Client Protocol (JSON-RPC over stdio):
// Grok Build, Cursor Agent, Gemini CLI, OpenCode, and any other ACP agent named in the config.
import { cliVersion, start, stopChild } from './proc.js';
import { approvalInput, arrayOf, locationEntries, mergePreviews } from './acp-preview.js';
import { requireWorkspace } from '../session-workspace.js';
import { onLines, clip, VERSION } from '../util.js';

export const ACP_AGENTS = [
  { id: 'grok', label: 'Grok Build', vendor: 'xAI', command: 'grok', args: ['agent', 'stdio'], login: 'grok login' },
  // askMode: the native mode to request when the agent advertises it.
  { id: 'cursor', label: 'Cursor Agent', vendor: 'Cursor', command: 'cursor-agent', args: ['acp'], login: 'cursor-agent login', askMode: 'agent' },
  { id: 'gemini', label: 'Gemini CLI', vendor: 'Google', command: 'gemini', args: ['--acp'], login: 'gemini', askMode: 'default' },
  { id: 'opencode', label: 'OpenCode', vendor: 'Anomaly', command: 'opencode', args: ['acp'], login: 'opencode auth login' },
];

// Start commands taken from the public Agent Client Protocol registry. This project has not run
// these yet, so each is listed only when its command is on this machine and answers --version.
const fromRegistry = (id, label, vendor, command, ...args) => ({ id, label, vendor, command, args, support: 'registry' });
export const ACP_REGISTRY_AGENTS = [
  fromRegistry('goose', 'goose', 'goose', 'goose', 'acp'),
  fromRegistry('copilot', 'GitHub Copilot CLI', 'GitHub', 'copilot', '--acp'),
  fromRegistry('qwen', 'Qwen Code', 'Qwen', 'qwen', '--acp'),
  fromRegistry('kiro', 'Kiro CLI', 'Kiro', 'kiro-cli', 'acp'),
  fromRegistry('cline', 'Cline', 'Cline', 'cline', '--acp'),
  fromRegistry('auggie', 'Auggie CLI', 'Augment', 'auggie', '--acp'),
  fromRegistry('kilo', 'Kilo', 'Kilo', 'kilo', 'acp'),
  fromRegistry('droid', 'Factory Droid', 'Factory', 'droid', 'exec', '--output-format', 'acp-daemon'),
  fromRegistry('kimi', 'Kimi Code', 'Kimi', 'kimi', 'acp'),
  fromRegistry('vibe', 'Mistral Vibe', 'Mistral', 'vibe-acp'),
  fromRegistry('amp', 'Amp', 'Amp', 'amp-acp'),
  fromRegistry('junie', 'Junie', 'JetBrains', 'junie', '--acp=true'),
  fromRegistry('devin', 'Devin', 'Devin', 'devin', 'acp'),
];

const KIND = { __proto__: null, read: 'read', search: 'read', think: 'read', edit: 'edit', delete: 'edit', move: 'edit', execute: 'execute', fetch: 'fetch' };

const MODE_TIMEOUT_MS = 5000;
const CANCEL_TIMEOUT_MS = 1000;
const detail = (err) => err?.rpc?.data?.message || err?.rpc?.data?.details || err?.message || 'no detail given';
const textOf = (content) => content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
function outputOf(u) {
  const parts = [];
  for (const c of arrayOf(u.content)) {
    if (c?.type === 'content') parts.push(textOf(c.content));
    else if (c?.type === 'diff') parts.push(`diff ${c.path}\n${c.newText ?? ''}`);
  }
  if (!parts.length && u.rawOutput != null) parts.push(typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput));
  return parts.join('\n');
}

class AcpRun {
  constructor(def, session, io, cfg) {
    this.def = def; this.session = session; this.io = io; this.cfg = cfg;
    this.nextId = 1; this.waiting = new Map(); this.tools = new Map();
    this.asked = new Set(); this.allowed = new Set(); this.warned = new Set();
    this.text = ''; this.prompting = false;
  }

  async #open(signal) {
    const s = this.session, def = this.def;
    const proc = this.proc = start(this.cfg.command || def.command, this.cfg.args || def.args, { cwd: s.cwd, env: this.cfg.env });
    onLines(proc.stdout, (line) => {
      if (this.proc !== proc) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      try { this.#onMessage(msg); }
      catch (err) { process.stderr.write(`cortex-host: invalid ACP message: ${err.message}\n`); }
    });
    proc.once('error', (err) => this.#disconnect(proc, err));
    proc.once('exit', (code) => {
      const err = new Error(`${def.label} exited (code ${code}). ${proc.stderrTail.trim().split('\n').slice(-2).join(' ')}`.trim());
      err.code = 'agent_exited';
      this.#disconnect(proc, err);
    });
    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'cortex-host', version: VERSION },
    });
    signal.throwIfAborted();
    const caps = init.agentCapabilities || {};
    const params = { cwd: s.cwd, mcpServers: [] };
    const openSession = async () => {
      if (s.parent) requireWorkspace(s.cwd, s.checkpoint_workspace);
      if (s.native.session_id && caps.loadSession) {
        try {
          const res = await this.request('session/load', { sessionId: s.native.session_id, ...params });
          this.sessionId = s.native.session_id;
          return res;
        } catch { signal.throwIfAborted(); /* the agent no longer has it; start fresh below */ }
        if (s.parent) requireWorkspace(s.cwd, s.checkpoint_workspace);
      }
      const res = await this.request('session/new', params);
      signal.throwIfAborted();
      this.sessionId = s.native.session_id = res.sessionId; this.io.save();
      return res;
    };
    let opened;
    try { opened = await openSession(); }
    catch (err) {
      if (err.code === 'workspace_changed') throw err;
      // Use a credential that is already on the machine if the agent offers one. The host never
      // starts an interactive login: that is the person's act, in their own terminal.
      signal.throwIfAborted();
      const method = arrayOf(init.authMethods).find((m) => typeof m?.id === 'string' && /cached|token|key/i.test(m.id));
      const signIn = (cause) => {
        const e = new Error(`${def.label} is not signed in on this machine (${detail(cause)}).`);
        e.code = 'agent_not_signed_in'; e.fix = `Run \`${def.login || def.command}\` in a terminal on this machine and sign in, then send the message again.`;
        return e;
      };
      if (!method) throw signIn(err);
      try { await this.request('authenticate', { methodId: method.id }); opened = await openSession(); }
      catch (again) { throw again.code === 'workspace_changed' ? again : signIn(again); }
    }
    signal.throwIfAborted();
    const modes = opened?.modes;
    if (def.askMode && arrayOf(modes?.availableModes).some((m) => m?.id === def.askMode) && modes.currentModeId !== def.askMode) {
      try { await this.request('session/set_mode', { sessionId: this.sessionId, modeId: def.askMode }, MODE_TIMEOUT_MS); }
      catch (err) {
        signal.throwIfAborted();
        if (s.mode !== 'full' || this.proc !== proc) {
          const e = new Error(`${def.label} could not be switched to its "${def.askMode}" mode, so it might not ask before acting (${detail(err)}).`);
          e.code = 'agent_error'; e.fix = `Check that ${def.label} is up to date, or use mode "full" if you accept actions without approval.`;
          throw e;
        }
      }
    }
    const models = opened?.models;
    if (s.model && arrayOf(models?.availableModels).some((m) => m?.modelId === s.model)) {
      await this.request('session/set_model', { sessionId: this.sessionId, modelId: s.model }).catch(() => {});
    }
    signal.throwIfAborted();
    this.io.emit('agent.ready', { model: s.model || models?.currentModelId || null, version: init.agentInfo?.version || init._meta?.agentVersion || null });
  }

  request(method, params, timeoutMs) {
    if (!this.proc) return Promise.reject(Object.assign(new Error('The ACP agent exited.'), { code: 'agent_exited' }));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs && setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method} timed out.`));
      }, timeoutMs);
      this.waiting.set(id, { resolve, reject, timer });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }
  #write(obj) { this.proc?.stdin.write(JSON.stringify(obj) + '\n'); }

  #onMessage(msg) {
    if (msg.method && msg.id !== undefined) {
      if (msg.method === 'session/request_permission') {
        const proc = this.proc;
        this.#onPermission(msg.id, msg.params || {}).catch((err) => {
          process.stderr.write(`cortex-host: ACP permission handler failed: ${err.message}\n`);
          if (this.proc === proc) this.#respondPermission(msg.id);
        });
      } else this.#write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `cortex-host does not provide ${msg.method}` } });
      return;
    }
    if (msg.method === 'session/update') {
      if (this.prompting && msg.params?.sessionId === this.sessionId) this.#onUpdate(msg.params.update || {});
      return;
    }
    if (msg.method) {
      // Vendor extensions. Keep the last failure text so an error can say what the vendor said.
      const u = msg.params?.update || msg.params || {};
      const said = u.type === 'failed' ? u.message : (u.stopReason === 'error' || u.stop_reason === 'error') ? (u.agentResult || u.agent_result) : null;
      if (said) this.lastFailure = String(said);
      return;
    }
    const w = this.waiting.get(msg.id);
    if (!w) return;
    this.waiting.delete(msg.id);
    clearTimeout(w.timer);
    if (msg.error) { const e = new Error(msg.error.message || 'agent error'); e.rpc = msg.error; w.reject(e); } else w.resolve(msg.result || {});
  }

  #flush() { if (this.text) { this.io.emit('message.completed', { text: this.text }); this.text = ''; } }

  #onUpdate(u) {
    const io = this.io;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': { const t = textOf(u.content); if (t) { this.text += t; io.emit('message.delta', { text: t }); } break; }
      case 'agent_thought_chunk': { const t = textOf(u.content); if (t) io.emit('thought.delta', { text: t }); break; }
      case 'tool_call':
        this.#flush();
        this.#remember(u);
        io.emit('tool.started', { id: u.toolCallId, name: u.kind || 'tool', kind: KIND[u.kind] || 'other', title: u.title || u.kind || 'tool', input: clip(u.rawInput, 16000) });
        this.#complete(u);
        break;
      case 'tool_call_update':
        this.#remember(u);
        this.#complete(u);
        break;
      case 'plan': io.emit('plan.updated', { entries: arrayOf(u.entries).filter(Boolean).map((e) => ({ content: e.content, status: e.status })) }); break;
    }
  }

  #remember(u) {
    if (typeof u.toolCallId !== 'string' || !u.toolCallId) return;
    const call = this.tools.get(u.toolCallId) || { files: new Map() };
    for (const key of ['title', 'kind']) if (u[key] != null) call[key] = u[key];
    if (u.rawInput != null) {
      call.rawInputs ??= [];
      if (!call.rawInputs.some((input) => JSON.stringify(input) === JSON.stringify(u.rawInput))) call.rawInputs.push(u.rawInput);
      call.rawInput = u.rawInput;
    }
    if (u.locations != null) {
      call.locations = [...(call.locations ?? []), ...locationEntries(u.locations)];
      if (!Array.isArray(u.locations)) call.inputIncomplete = true;
    }
    const extra = [];
    if (mergePreviews(call.files, u.content, extra)) call.inputIncomplete = true;
    if (extra.length) call.extraContent = [...(call.extraContent ?? []), ...extra];
    this.tools.set(u.toolCallId, call);
  }

  #complete(u) {
    if (u.status === 'completed') this.#unasked(u);
    if (u.status === 'completed' || u.status === 'failed') {
      this.io.emit('tool.completed', { id: u.toolCallId, status: u.status, output: clip(outputOf(u)) });
    }
  }

  /** Record an action the approval flow did not authorize. The host cannot stop a native ACP process. */
  #unasked(u) {
    const known = this.tools.get(u.toolCallId) || {};
    const kind = KIND[u.kind || known.kind];
    const wouldAsk = this.session.mode === 'ask' ? kind === 'edit' || kind === 'execute' : this.session.mode === 'edits' && kind === 'execute';
    if (!wouldAsk || this.allowed.has(u.toolCallId) || this.warned.has(u.toolCallId)) return;
    this.warned.add(u.toolCallId);
    const note = this.asked.has(u.toolCallId)
      ? `${this.def.label} completed this after its approval request was denied or cancelled. The host could not stop it.`
      : `${this.def.label} did this without asking through Cortex: no usable approval request reached the host policy. The host could not stop it.`;
    this.io.emit('permission.skipped', {
      id: u.toolCallId, kind, title: u.title || known.title || u.kind || 'tool',
      note,
    });
  }

  #respondPermission(id, option) {
    this.#write({ jsonrpc: '2.0', id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
  }

  async #onPermission(id, params) {
    const proc = this.proc;
    const turn = this.turn;
    if (!this.prompting || turn.signal.aborted || params.sessionId !== this.sessionId) return this.#respondPermission(id);
    const call = params.toolCall;
    if (typeof call?.toolCallId !== 'string' || !call.toolCallId) return this.#respondPermission(id);
    const options = arrayOf(params.options).filter((o) => typeof o?.optionId === 'string' && o.optionId);
    if (!options.some((o) => ['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(o.kind))
      || new Set(options.map((option) => option.optionId)).size !== options.length) {
      return this.#respondPermission(id);
    }
    const pick = (kind) => options.find((o) => o.kind === kind);
    const choices = { allow: pick('allow_once'), allow_session: pick('allow_always'), deny: pick('reject_once') };
    const decisions = [...['allow', 'allow_session'].filter((decision) => choices[decision]), 'deny'];
    const known = this.tools.get(call.toolCallId) || {};
    const tool = call.kind || known.kind || 'other';
    const kind = KIND[tool] || 'other';
    const input = approvalInput(call, known);
    this.#remember(call);
    this.asked.add(call.toolCallId);
    const answer = await this.io.permission({
      tool, title: call.title || known.title || 'Action', kind, input,
      decisions, signal: turn.signal, autoOnce: true, denyCancels: !choices.deny,
      decisionScopes: choices.allow_session ? { allow_session: 'persistent' } : undefined,
    });
    if (!turn.signal.aborted && !answer.cancelled && ['allow', 'allow_session'].includes(answer.decision)) {
      this.allowed.add(call.toolCallId);
    }
    if (this.proc === proc) this.#respondPermission(id, turn.signal.aborted || answer.cancelled ? null : choices[answer.decision]);
  }

  async prompt(text) {
    const turn = this.turn = new AbortController();
    this.text = ''; this.lastFailure = null;
    this.tools.clear(); this.asked.clear(); this.allowed.clear(); this.warned.clear();
    try {
      if (!this.proc) {
        await this.stopping;
        turn.signal.throwIfAborted();
        try { await this.#open(turn.signal); }
        catch (err) { this.#kill(); throw err; }
      }
      if (turn.signal.aborted) return { stop_reason: 'cancelled' };
      const { cwd, parent, checkpoint_workspace } = this.session;
      if (parent) requireWorkspace(cwd, checkpoint_workspace);
      this.prompting = true;
      let res;
      try { res = await this.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] }); }
      catch (err) {
        const e = new Error(`${this.def.label}: ${this.lastFailure || detail(err)}`);
        e.code = err.code || 'agent_error';
        e.fix = `This came from ${this.def.label} itself. Run \`${this.def.command}\` in a terminal on this machine to see the same condition, fix it there, then send the message again.`;
        throw e;
      }
      this.#flush();
      return { stop_reason: turn.signal.aborted ? 'cancelled' : res.stopReason || 'end_turn' };
    } catch (err) {
      if (turn.signal.aborted) {
        await this.stopping;
        return { stop_reason: 'cancelled' };
      }
      throw err;
    } finally {
      clearTimeout(this.cancelTimer);
      this.cancelTimer = null;
      this.prompting = false;
      this.turn = null;
      turn.abort('The ACP turn ended.');
    }
  }

  interrupt() {
    this.turn?.abort('Interrupted.');
    if (!this.prompting) this.#kill();
    else {
      this.#write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
      clearTimeout(this.cancelTimer);
      this.cancelTimer = setTimeout(() => this.#kill(), CANCEL_TIMEOUT_MS);
      this.cancelTimer.unref?.();
    }
  }

  #disconnect(proc, err) {
    if (this.proc !== proc) return;
    this.proc = null; this.sessionId = null;
    for (const w of this.waiting.values()) { clearTimeout(w.timer); w.reject(err); }
    this.waiting.clear();
  }

  #kill() {
    clearTimeout(this.cancelTimer);
    this.cancelTimer = null;
    const proc = this.proc;
    if (!proc) return this.stopping;
    this.#disconnect(proc, new Error('The ACP session closed.'));
    this.stopping = stopChild(proc);
    // Interrupt can initiate teardown. Session close still waits for the same child.
    this.stopping?.catch(() => {});
    return this.stopping;
  }

  close() {
    this.turn?.abort('The ACP session closed.');
    return this.#kill();
  }
}

export function acpAdapter(def) {
  return {
    id: def.id, label: def.label, vendor: def.vendor || null, runs: def.runs || 'frontier', transport: 'Agent Client Protocol',
    support: def.support || 'run',
    approvals: 'Supported approval requests use the session’s Cortex approval policy.',
    async detect(cfg = {}) {
      const found = await cliVersion(cfg.command || def.command);
      if (!found?.ok) return null;
      // A registry entry is matched by command name alone, so another tool with that name must not pass for it.
      if (def.support === 'registry' && !cfg.command && !/\d+\.\d+/.test(found.version)) return null;
      return found;
    },
    create: (session, io, cfg) => new AcpRun(def, session, io, cfg),
  };
}
