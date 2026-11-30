// One adapter for every agent that speaks the Agent Client Protocol (JSON-RPC over stdio):
// Grok Build, Cursor Agent, Gemini CLI, OpenCode, and any other ACP agent named in the config.
import { cliVersion, start, stopChild } from './proc.js';
import { replacementDiff, APPROVAL_INPUT_LIMIT } from './local.js';
import { onLines, clip, VERSION } from '../util.js';

export const ACP_AGENTS = [
  { id: 'grok', label: 'Grok Build', vendor: 'xAI', command: 'grok', args: ['agent', 'stdio'], login: 'grok login' },
  // askMode: the agent's own mode in which it asks before each action. The host switches to it, so a
  // person's auto-approve default in that agent does not bypass the host's approval modes.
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

const KIND = { read: 'read', search: 'read', think: 'read', edit: 'edit', delete: 'edit', move: 'edit', execute: 'execute', fetch: 'fetch' };

/** The approval input: the agent's raw input plus a text diff built from the diff blocks it sent. */
function approvalInput(call, known) {
  const raw = call.rawInput ?? known.rawInput ?? null;
  const diffs = [...(call.content || []), ...(known.content || [])]
    .filter((c) => c?.type === 'diff' && typeof c.path === 'string' && typeof c.newText === 'string');
  const seen = new Set();
  const files = diffs.filter((d) => !seen.has(d.path) && seen.add(d.path));
  if (!files.length) return raw;
  const one = (d) => replacementDiff(d.path, typeof d.oldText === 'string' ? d.oldText : '', d.newText);
  const diff = files.length === 1 ? one(files[0]) : files.map((d) => `${d.path}\n${one(d)}`).join('\n');
  const input = { ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}), path: files[0].path, diff };
  return JSON.stringify(input).length <= APPROVAL_INPUT_LIMIT ? input : { path: files[0].path, diff };
}
const detail = (err) => err?.rpc?.data?.message || err?.rpc?.data?.details || err?.message || 'no detail given';
const textOf = (content) => (content?.type === 'text' ? content.text : '') || '';
function outputOf(u) {
  const parts = [];
  for (const c of u.content || []) {
    if (c.type === 'content') parts.push(textOf(c.content));
    else if (c.type === 'diff') parts.push(`diff ${c.path}\n${c.newText ?? ''}`);
  }
  if (!parts.length && u.rawOutput != null) parts.push(typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput));
  return parts.join('\n');
}

class AcpRun {
  constructor(def, session, io, cfg) {
    this.def = def; this.session = session; this.io = io; this.cfg = cfg;
    this.nextId = 1; this.waiting = new Map(); this.tools = new Map(); this.asked = new Set(); this.warned = new Set();
    this.text = ''; this.loading = false;
  }

  ensure() {
    if (!this.ready) this.ready = this.#open().catch((err) => { this.ready = null; this.#kill(); throw err; });
    return this.ready;
  }

  async #open() {
    const s = this.session, def = this.def;
    const proc = this.proc = start(this.cfg.command || def.command, this.cfg.args || def.args, { cwd: s.cwd, env: this.cfg.env });
    onLines(proc.stdout, (line) => { let msg; try { msg = JSON.parse(line); } catch { return; } this.#onMessage(msg); });
    proc.on('exit', (code) => {
      this.proc = null; this.ready = null;
      const err = new Error(`${def.label} exited (code ${code}). ${proc.stderrTail.trim().split('\n').slice(-2).join(' ')}`.trim());
      err.code = 'agent_exited';
      for (const w of this.waiting.values()) w.reject(err);
      this.waiting.clear();
    });
    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'cortex-host', version: VERSION },
    });
    const caps = init.agentCapabilities || {};
    const params = { cwd: s.cwd, mcpServers: [] };
    const openSession = async () => {
      if (s.native.session_id && caps.loadSession) {
        this.loading = true;
        try { const res = await this.request('session/load', { sessionId: s.native.session_id, ...params }); this.sessionId = s.native.session_id; return res; }
        catch { /* the agent no longer has it; start fresh below */ }
        finally { this.loading = false; }
      }
      const res = await this.request('session/new', params);
      this.sessionId = s.native.session_id = res.sessionId; this.io.save();
      return res;
    };
    let opened;
    try { opened = await openSession(); }
    catch (err) {
      // Use a credential that is already on the machine if the agent offers one. The host never
      // starts an interactive login: that is the person's act, in their own terminal.
      const method = (init.authMethods || []).find((m) => /cached|token|key/i.test(m.id));
      const signIn = (cause) => {
        const e = new Error(`${def.label} is not signed in on this machine (${detail(cause)}).`);
        e.code = 'agent_not_signed_in'; e.fix = `Run \`${def.login || def.command}\` in a terminal on this machine and sign in, then send the message again.`;
        return e;
      };
      if (!method) throw signIn(err);
      try { await this.request('authenticate', { methodId: method.id }); opened = await openSession(); }
      catch (again) { throw signIn(again); }
    }
    const modes = opened?.modes;
    if (def.askMode && modes?.availableModes?.some((m) => m.id === def.askMode) && modes.currentModeId !== def.askMode) {
      try { await this.request('session/set_mode', { sessionId: this.sessionId, modeId: def.askMode }); }
      catch (err) {
        if (s.mode !== 'full') {
          const e = new Error(`${def.label} could not be switched to its "${def.askMode}" mode, so it might not ask before acting (${detail(err)}).`);
          e.code = 'agent_error'; e.fix = `Check that ${def.label} is up to date, or use mode "full" if you accept actions without approval.`;
          throw e;
        }
      }
    }
    const models = opened?.models;
    if (s.model && models?.availableModels?.some((m) => m.modelId === s.model)) {
      await this.request('session/set_model', { sessionId: this.sessionId, modelId: s.model }).catch(() => {});
    }
    this.io.emit('agent.ready', { model: s.model || models?.currentModelId || null, version: init.agentInfo?.version || init._meta?.agentVersion || null });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }
  #write(obj) { this.proc?.stdin.write(JSON.stringify(obj) + '\n'); }

  #onMessage(msg) {
    if (msg.method && msg.id !== undefined) {
      if (msg.method === 'session/request_permission') this.#onPermission(msg.id, msg.params || {});
      else this.#write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `cortex-host does not provide ${msg.method}` } });
      return;
    }
    if (msg.method === 'session/update') { if (!this.loading) this.#onUpdate(msg.params?.update || {}); return; }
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
        this.tools.set(u.toolCallId, { title: u.title, kind: u.kind, rawInput: u.rawInput, content: u.content });
        io.emit('tool.started', { id: u.toolCallId, name: u.kind || 'tool', kind: KIND[u.kind] || 'other', title: u.title || u.kind || 'tool', input: clip(u.rawInput, 16000) });
        if (u.status === 'completed' || u.status === 'failed') { this.#unasked(u); io.emit('tool.completed', { id: u.toolCallId, status: u.status, output: clip(outputOf(u)) }); }
        break;
      case 'tool_call_update': {
        const known = this.tools.get(u.toolCallId);
        if (known) Object.assign(known, ...['title', 'kind', 'rawInput', 'content'].filter((k) => u[k] != null).map((k) => ({ [k]: u[k] })));
        if (u.status === 'completed') this.#unasked(u);
        if (u.status === 'completed' || u.status === 'failed') io.emit('tool.completed', { id: u.toolCallId, status: u.status, output: clip(outputOf(u)) });
        break;
      }
      case 'plan': io.emit('plan.updated', { entries: (u.entries || []).map((e) => ({ content: e.content, status: e.status })) }); break;
    }
  }

  /**
   * An edit or command that finished without an approval request, in a mode where the host would have
   * asked. The agent's own settings allowed it; the host can only record it (the turn's start
   * checkpoint can put the files back).
   */
  #unasked(u) {
    const known = this.tools.get(u.toolCallId) || {};
    const kind = KIND[u.kind || known.kind];
    const wouldAsk = this.session.mode === 'ask' ? kind === 'edit' || kind === 'execute' : this.session.mode === 'edits' && kind === 'execute';
    if (!wouldAsk || this.asked.has(u.toolCallId) || this.warned.has(u.toolCallId)) return;
    this.warned.add(u.toolCallId);
    this.io.emit('permission.skipped', {
      id: u.toolCallId, kind, title: u.title || known.title || u.kind || 'tool',
      note: `${this.def.label} did this without asking for approval. Its own settings allow that; the host could not stop it.`,
    });
  }

  async #onPermission(id, params) {
    const call = params.toolCall || {};
    const known = this.tools.get(call.toolCallId) || {};
    if (call.toolCallId) this.asked.add(call.toolCallId);
    const kind = call.kind || known.kind || 'other';
    const answer = await this.io.permission({ tool: kind, title: call.title || known.title || 'Action', kind: KIND[kind] || 'other', input: approvalInput(call, known) });
    const options = params.options || [];
    const pick = (kinds) => options.find((o) => kinds.includes(o.kind));
    let option = null;
    if (!answer.cancelled) {
      if (answer.decision === 'deny') option = pick(['reject_once', 'reject_always']);
      else if (answer.decision === 'allow_session') option = pick(['allow_always', 'allow_once']);
      else option = pick(['allow_once', 'allow_always']);
    }
    this.#write({ jsonrpc: '2.0', id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
  }

  async prompt(text) {
    await this.ensure();
    this.text = ''; this.lastFailure = null;
    let res;
    try { res = await this.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] }); }
    catch (err) {
      const e = new Error(`${this.def.label}: ${this.lastFailure || detail(err)}`);
      e.code = err.code || 'agent_error';
      e.fix = `This came from ${this.def.label} itself. Run \`${this.def.command}\` in a terminal on this machine to see the same condition, fix it there, then send the message again.`;
      throw e;
    }
    this.#flush();
    return { stop_reason: res.stopReason || 'end_turn' };
  }
  interrupt() { if (this.sessionId) this.#write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } }); }
  #kill() { const p = this.proc; if (p) { try { p.kill(); } catch { /* gone */ } } }
  close() { return stopChild(this.proc); }
}

export function acpAdapter(def) {
  return {
    id: def.id, label: def.label, vendor: def.vendor || null, runs: def.runs || 'frontier', transport: 'Agent Client Protocol',
    support: def.support || 'run',
    approvals: 'Every action the agent asks permission for is sent to you.',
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
