// Claude Code, driven through the CLI's own streaming JSON mode on the person's machine under
// the person's login. The session reuses a process while it is running. Approvals arrive as
// control requests and are answered from whichever surface the person (or an agent) is on.
import { cliVersion, start, retryableStop, kindOf, titleOf } from './proc.js';
import { onLines, clip, newId } from '../util.js';

const MODE = { ask: 'manual', edits: 'acceptEdits', full: 'bypassPermissions' };

class ClaudeRun {
  #stopProcess = retryableStop({ graceful: true });
  #closed = false;
  #waiting = false;
  #halted = false;

  constructor(session, io, cfg) { this.session = session; this.io = io; this.cfg = cfg; this.turn = null; this.sawDelta = false; }

  ensure() {
    if (this.proc) return;
    const s = this.session;
    const args = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', MODE[s.mode] || 'manual'];
    if (s.model) args.push('--model', s.model);
    if (s.native.session_id) args.push('--resume', s.native.session_id);
    args.push(...(this.cfg.args || []));
    const proc = this.proc = start(this.cfg.command || 'claude', args, { cwd: s.cwd, env: this.cfg.env });
    onLines(proc.stdout, (line) => { let msg; try { msg = JSON.parse(line); } catch { return; } this.onMessage(msg); });
    proc.on('exit', (code) => {
      this.proc = null;
      // Stop anything Claude Code left in its process group, and keep the handle until that is confirmed.
      this.#stopProcess(proc);
      if (this.turn) {
        const err = new Error(`Claude Code exited (code ${code}). ${proc.stderrTail.trim().split('\n').slice(-3).join(' ')}`.trim());
        err.code = 'agent_exited'; err.fix = 'Run `claude` in a terminal on this machine to check that it starts and is signed in, then send the message again.';
        this.turn.reject(err); this.turn = null;
      }
    });
  }

  send(obj) { this.proc?.stdin.write(JSON.stringify(obj) + '\n'); }

  async prompt(text) {
    if (!this.proc) {
      // Close or interrupt while the previous group's stop is confirmed ends the turn before Claude Code starts
      // (HARDEN-U codex r1 F2).
      this.#waiting = true;
      this.#halted = false;
      try { await this.#stopProcess(); } finally { this.#waiting = false; }
      if (this.#closed || this.#halted) { this.#halted = false; return { stop_reason: 'cancelled' }; }
    }
    this.ensure();
    return new Promise((resolve, reject) => {
      this.turn = { resolve, reject };
      this.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
    });
  }

  onMessage(msg) {
    const io = this.io;
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          this.session.native.session_id = msg.session_id; io.save();
          io.emit('agent.ready', { model: msg.model, version: msg.claude_code_version });
        }
        break;
      case 'stream_event': {
        const ev = msg.event || {};
        if (ev.type === 'message_start') this.sawDelta = false;
        if (ev.type === 'content_block_delta') {
          if (ev.delta?.type === 'text_delta' && ev.delta.text) { this.sawDelta = true; io.emit('message.delta', { text: ev.delta.text }); }
          if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) io.emit('thought.delta', { text: ev.delta.thinking });
        }
        break;
      }
      case 'assistant':
        for (const block of msg.message?.content || []) {
          if (block.type === 'text' && block.text) io.emit('message.completed', { text: block.text });
          if (block.type === 'tool_use') {
            io.emit('tool.started', { id: block.id, name: block.name, kind: kindOf(block.name), title: titleOf(block.name, block.input), input: clip(block.input, 16000) });
          }
        }
        break;
      case 'user':
        for (const block of Array.isArray(msg.message?.content) ? msg.message.content : []) {
          if (block.type !== 'tool_result') continue;
          const out = Array.isArray(block.content) ? block.content.map((c) => c.text || '').join('\n') : block.content;
          io.emit('tool.completed', { id: block.tool_use_id, status: block.is_error ? 'failed' : 'completed', output: clip(out) });
        }
        break;
      case 'control_request':
        if (msg.request?.subtype === 'can_use_tool') this.onPermission(msg);
        break;
      case 'result': {
        const u = msg.usage || {};
        io.emit('usage', {
          input_tokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0),
          output_tokens: u.output_tokens || 0, cost_usd: msg.total_cost_usd || 0, duration_ms: msg.duration_ms,
        });
        const turn = this.turn; this.turn = null;
        if (!turn) break;
        if (msg.is_error) {
          const err = new Error(String(msg.result || msg.subtype || 'Claude Code reported an error.'));
          err.code = 'agent_error'; turn.reject(err);
        } else turn.resolve({ stop_reason: msg.stop_reason || 'end_turn' });
        break;
      }
    }
  }

  async onPermission(msg) {
    const r = msg.request;
    const answer = await this.io.permission({ tool: r.tool_name, title: titleOf(r.display_name || r.tool_name, r.input), kind: kindOf(r.tool_name), input: r.input });
    const response = answer.decision === 'deny'
      ? { behavior: 'deny', message: answer.note || 'The person declined this action.' }
      : { behavior: 'allow', updatedInput: r.input };
    this.send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
  }

  interrupt() {
    if (!this.proc && this.#waiting) { this.#halted = true; return; }
    this.send({ type: 'control_request', request_id: newId('int'), request: { subtype: 'interrupt' } });
  }
  close() { this.#closed = true; return this.#stopProcess(this.proc); }
}

export const claude = {
  id: 'claude', label: 'Claude Code', vendor: 'Anthropic', runs: 'frontier', transport: 'claude stream-json',
  approvals: 'Cortex can show permission requests it receives from Claude Code.',
  async detect(cfg = {}) { return cliVersion(cfg.command || 'claude'); },
  create: (session, io, cfg) => new ClaudeRun(session, io, cfg),
};
