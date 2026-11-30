// Codex app-server v2 over newline-delimited JSON-RPC on stdio.
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { start } from './proc.js';
import { clip, onLines, VERSION } from '../util.js';

const MODES = {
  ask: { approvalPolicy: 'untrusted', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false } },
  edits: {
    approvalPolicy: 'untrusted', sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
  },
  full: { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } },
};

const COMMAND_APPROVAL = 'item/commandExecution/requestApproval';
const FILE_APPROVAL = 'item/fileChange/requestApproval';
const PROTECTED_DIRS = new Set(['.git', '.codex', '.agents']);
const validChanges = (changes) => Array.isArray(changes) && changes.length > 0 && changes.every((c) =>
  typeof c?.path === 'string' && c.path.length > 0 && typeof c.diff === 'string' && ['add', 'delete', 'update'].includes(c.kind?.type));

function insideWorkspace(cwd, path) {
  // Walk the unnormalized components so a symlink or a traversal cannot be hidden by resolve().
  if (!path || path.split(/[\\/]/).includes('..')) return false;
  const rel = relative(cwd, resolve(cwd, path));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  if (parts.some((part) => PROTECTED_DIRS.has(part.toLowerCase()))) return false;
  let parent = cwd;
  for (const part of parts) {
    parent = resolve(parent, part);
    try { if (lstatSync(parent).isSymbolicLink()) return false; }
    catch (err) { return err.code === 'ENOENT'; } // New files and directories are fine.
  }
  return true;
}

function workspaceChanges(cwd, changes) {
  if (!validChanges(changes)) return false;
  try { if (realpathSync(cwd) !== cwd) return false; } catch { return false; }
  return changes.every(({ path, kind }) => insideWorkspace(cwd, path)
    && (kind.move_path == null || (typeof kind.move_path === 'string' && insideWorkspace(cwd, kind.move_path))));
}

function filePermission(changes, params = {}) {
  const summary = changes.map(({ path }) => path).join(', ');
  return {
    tool: 'apply_patch', kind: 'edit', title: `edit: ${summary.slice(0, 200)}`,
    input: { changes, reason: params.reason ?? undefined, grantRoot: params.grantRoot ?? undefined },
  };
}

const agentError = (message) => Object.assign(new Error(message), {
  code: 'agent_error',
  fix: 'Check that Codex starts and is signed in on this machine, then send the message again.',
});

export class CodexAppServerRun {
  constructor(session, io, cfg, transportArgs) {
    this.session = session;
    this.io = io;
    this.cfg = cfg;
    this.transportArgs = transportArgs;
    this.mode = MODES[session.mode] || MODES.ask;
    this.nextId = 1;
    this.requests = new Map();
  }

  prompt(text) {
    const turn = {
      ...Promise.withResolvers(), id: null, cancelled: false, patches: new Map(),
      approvalItems: new Set(), pendingApprovals: new Set(), startedTools: new Set(), inputTokens: 0, outputTokens: 0,
    };
    this.turn = turn;
    this.#startTurn(turn, text).catch((err) => {
      if (this.turn === turn) this.#disconnect(err);
    });
    return turn.promise;
  }

  async #startTurn(turn, text) {
    if (!this.proc) await this.#open();
    if (this.turn !== turn) return;
    const { approvalPolicy, sandboxPolicy } = this.mode;
    await this.#request('turn/start', {
      threadId: this.threadId, input: [{ type: 'text', text, text_elements: [] }],
      approvalPolicy, approvalsReviewer: 'user', sandboxPolicy,
    }, (result) => {
      if (this.turn === turn) turn.id ??= result?.turn?.id;
    });
  }

  async #open() {
    const s = this.session;
    const configArgs = this.cfg.args || [];
    if (configArgs.some((arg) => /^--(?:listen|stdio)(?:=|$)/.test(arg))) {
      throw agentError('Cortex selects the app-server stdio transport. Remove the transport option from the Codex config args.');
    }
    const args = ['app-server', ...configArgs, ...this.transportArgs];
    const proc = this.proc = start(this.cfg.command || 'codex', args, { cwd: s.cwd, env: this.cfg.env });
    const disconnected = (err) => {
      if (this.proc === proc) this.#disconnect(err);
    };
    proc.on('error', (err) => disconnected(agentError(err.message)));
    proc.on('close', (code) => disconnected(agentError(`Codex app-server exited (code ${code}). ${proc.stderrTail.trim()}`.trim())));
    onLines(proc.stdout, (line) => {
      if (this.proc !== proc) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      try { this.#onMessage(msg); } catch (err) { disconnected(agentError(err.message)); }
    });

    await this.#request('initialize', { clientInfo: { name: 'cortex-host', title: 'Cortex', version: VERSION }, capabilities: null });
    if (this.proc !== proc) return;
    this.#write({ method: 'initialized' });
    const { approvalPolicy, sandbox } = this.mode;
    const params = { cwd: s.cwd, model: s.model || undefined, approvalPolicy, approvalsReviewer: 'user', sandbox };
    const opened = s.native.thread_id
      ? await this.#request('thread/resume', { ...params, threadId: s.native.thread_id, excludeTurns: true })
      : await this.#request('thread/start', params);
    if (this.proc !== proc) return;
    if (!opened.thread?.id) throw agentError('Codex app-server did not return a thread id.');
    if (opened.cwd !== s.cwd || opened.sandbox?.type !== this.mode.sandboxPolicy.type
        || opened.approvalPolicy !== approvalPolicy || (opened.approvalsReviewer ?? 'user') !== 'user') {
      throw agentError('Codex app-server did not apply the requested folder, sandbox or approval settings.');
    }
    this.threadId = s.native.thread_id = opened.thread.id;
    this.io.save();
    this.io.emit('agent.ready', { model: s.model || opened.model || null });
  }

  #write(message) {
    this.proc.stdin.write(JSON.stringify(message) + '\n');
  }

  #request(method, params, onResult) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // These are request acknowledgements. Human decisions and turn completion have no deadline.
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(agentError(`Codex app-server did not answer ${method}.`));
      }, 30_000);
      this.requests.set(id, { resolve, reject, timer, onResult });
      this.#write({ id, method, params });
    });
  }

  #onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.method && msg.id !== undefined) {
      const proc = this.proc;
      this.#approval(msg).catch((err) => {
        if (this.proc === proc) this.#disconnect(agentError(err.message));
      });
    } else if (msg.method) {
      this.#notification(msg.method, msg.params || {});
    } else {
      const pending = this.requests.get(msg.id);
      if (!pending) return;
      this.requests.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(agentError(msg.error.message || 'Codex rejected the request.'));
      else {
        pending.onResult?.(msg.result);
        pending.resolve(msg.result);
      }
    }
  }

  async #approval({ id, method, params: p = {} }) {
    if (method !== COMMAND_APPROVAL && method !== FILE_APPROVAL) {
      this.#write({ id, error: { code: -32601, message: 'This Codex app-server request is unsupported by Cortex.' } });
      return;
    }
    const turn = this.turn;
    if (!turn?.id || p.threadId !== this.threadId || p.turnId !== turn.id || turn.cancelled) {
      this.#write({ id, result: { decision: 'cancel' } });
      return;
    }
    const proc = this.proc;
    const isPatch = method === FILE_APPROVAL;
    const changes = isPatch ? turn.patches.get(p.itemId) : null;
    const canAutoAllowPatch = () => p.grantRoot == null && !p.reason && workspaceChanges(this.session.cwd, changes);
    let request;
    if (isPatch) {
      turn.approvalItems.add(p.itemId);
      if (validChanges(changes) && (this.session.mode !== 'edits' || canAutoAllowPatch())) {
        request = filePermission(changes, p);
      }
    } else if (p.kind == null || p.kind === 'command') {
      const label = p.command || p.reason || 'Codex command approval';
      request = {
        tool: 'shell', kind: 'execute', title: `shell: ${label.slice(0, 160)}`,
        input: { command: p.command, cwd: p.cwd, description: p.reason, networkApprovalContext: p.networkApprovalContext, kind: p.kind },
      };
    }

    let decision = 'decline';
    if (request && this.session.mode !== 'full') {
      turn.pendingApprovals.add(id);
      const answer = await this.io.permission(request);
      turn.pendingApprovals.delete(id);
      const samePatch = !isPatch || isDeepStrictEqual(changes, turn.patches.get(p.itemId));
      const stillInScope = !isPatch || this.session.mode !== 'edits' || canAutoAllowPatch();
      if (answer.cancelled || turn.cancelled) decision = 'cancel';
      else if (samePatch && stillInScope && answer.decision === 'allow_session') decision = 'acceptForSession';
      else if (samePatch && stillInScope && answer.decision === 'allow') decision = 'accept';
    }
    // Do not send a late decision to a different turn or to a restarted child.
    if (this.proc === proc && this.turn === turn) this.#write({ id, result: { decision } });
  }

  #notification(method, p) {
    const turn = this.turn;
    if (!turn || p.threadId !== this.threadId) return;
    if (method === 'turn/started') {
      turn.id ??= p.turn?.id;
      return;
    }
    if (!turn.id || (p.turnId ?? p.turn?.id) !== turn.id) return;
    switch (method) {
      case 'item/started':
        if (p.item?.type === 'fileChange') turn.patches.set(p.item.id, p.item.changes);
        this.#toolStarted(turn, p.item);
        break;
      case 'item/fileChange/patchUpdated':
        turn.patches.set(p.itemId, p.changes);
        this.#toolStarted(turn, { type: 'fileChange', id: p.itemId, changes: p.changes });
        break;
      case 'item/completed':
        if (p.item?.type === 'fileChange') turn.patches.delete(p.item.id);
        this.#itemCompleted(turn, p.item);
        break;
      case 'thread/tokenUsage/updated': {
        const { total, last } = p.tokenUsage;
        turn.inputTokens += turn.tokenTotal ? Math.max(0, total.inputTokens - turn.tokenTotal.inputTokens) : last.inputTokens;
        turn.outputTokens += turn.tokenTotal ? Math.max(0, total.outputTokens - turn.tokenTotal.outputTokens) : last.outputTokens;
        turn.tokenTotal = total;
        break;
      }
      case 'turn/completed':
        if (p.turn.status === 'failed' && !turn.cancelled) {
          this.#finish(agentError(p.turn.error?.message || 'Codex reported a failed turn.'));
        } else if (turn.pendingApprovals.size && !turn.cancelled) {
          this.#finish(agentError('Codex ended the turn with approvals still pending.'));
        } else {
          this.io.emit('usage', { input_tokens: turn.inputTokens, output_tokens: turn.outputTokens, cost_usd: 0 });
          this.#finish(null, p.turn.status === 'interrupted');
        }
        break;
    }
  }

  #toolStarted(turn, item) {
    if (!item || turn.startedTools.has(item.id)) return;
    const { id, type } = item;
    let tool;
    if (type === 'commandExecution') {
      tool = { name: 'shell', kind: 'execute', title: `shell: ${String(item.command || '').slice(0, 160)}`, input: { command: item.command } };
    } else if (type === 'fileChange' && validChanges(item.changes)) {
      const changes = item.changes.map(({ kind, path }) => ({ kind: kind.type, path }));
      tool = { name: 'apply_patch', kind: 'edit', title: `edit: ${changes.map((c) => `${c.kind} ${c.path}`).join(', ').slice(0, 200)}`, input: { changes } };
    } else if (type === 'mcpToolCall' || type === 'webSearch') {
      const name = type === 'mcpToolCall' ? 'mcp_tool_call' : 'web_search';
      tool = { name, kind: type === 'webSearch' ? 'fetch' : 'other', title: `${name}: ${item.tool || item.query || ''}`.slice(0, 200), input: clip(item.arguments ?? item.query, 4000) };
    }
    if (!tool) return;
    turn.startedTools.add(id);
    this.io.emit('tool.started', { id, ...tool });
  }

  #itemCompleted(turn, item) {
    if (!item) return;
    this.#toolStarted(turn, item);
    const { id, type } = item;
    if (type === 'agentMessage' && item.text) this.io.emit('message.completed', { text: item.text });
    if (type === 'reasoning') {
      const text = (item.summary?.length ? item.summary : item.content || []).join('\n');
      if (text) this.io.emit('thought.completed', { text: clip(text, 4000) });
    }
    if (!turn.startedTools.has(id)) return;
    let completed;
    const status = item.status === 'failed' || item.status === 'declined' ? 'failed' : 'completed';
    if (type === 'commandExecution') {
      completed = { status: item.exitCode === 0 ? 'completed' : 'failed', output: clip(item.aggregatedOutput), exit_code: item.exitCode };
    } else if (type === 'fileChange') {
      if (!turn.cancelled && this.session.mode === 'edits' && status === 'completed' && !turn.approvalItems.has(id)
          && workspaceChanges(this.session.cwd, item.changes)) {
        // Codex can apply a workspace patch without sending an approval request.
        this.io.permission(filePermission(item.changes)).catch((err) => this.#disconnect(agentError(err.message)));
      }
      completed = { status, output: '' };
    } else if (type === 'mcpToolCall' || type === 'webSearch') {
      completed = { status, output: type === 'mcpToolCall' ? clip(item.result ?? '') : '' };
    }
    if (completed) this.io.emit('tool.completed', { id, ...completed });
  }

  #finish(err, interrupted = false) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    clearTimeout(turn.interruptTimer);
    if (turn.cancelled || interrupted) turn.resolve({ stop_reason: 'cancelled' });
    else if (err) turn.reject(err);
    else turn.resolve({ stop_reason: 'end_turn' });
  }

  #disconnect(err) {
    const proc = this.proc;
    this.proc = null;
    this.threadId = null;
    for (const { reject, timer } of this.requests.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.requests.clear();
    this.#finish(err);
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    proc.stdin.end();
    proc.kill();
    const kill = setTimeout(() => proc.kill('SIGKILL'), 1500);
    kill.unref();
    proc.once('close', () => clearTimeout(kill));
  }

  interrupt() {
    const turn = this.turn;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    if (!turn.id) {
      this.#disconnect(agentError('Codex was interrupted during startup.'));
      return;
    }
    turn.interruptTimer = setTimeout(() => {
      if (this.turn === turn) this.#disconnect(agentError('Codex did not finish interrupting the turn.'));
    }, 5000);
    this.#request('turn/interrupt', { threadId: this.threadId, turnId: turn.id }).catch((err) => {
      if (this.turn === turn) this.#disconnect(err);
    });
  }

  close() {
    if (this.turn) this.turn.cancelled = true;
    this.#disconnect(agentError('The Codex session closed.'));
  }
}
