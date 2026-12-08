// Codex app-server v2 over newline-delimited JSON-RPC on stdio.
import { isDeepStrictEqual } from 'node:util';
import { start, retryableStop } from './proc.js';
import { commandChoices, commandPermission, filePermission, isWorkspaceChange, linkedFileTarget, terminalRecipient, validChanges, workspaceSnapshot } from './codex-approval.js';
import { requireSessionWorkspace } from '../session-workspace.js';
import { APPROVAL_INPUT_LIMIT, clip, onLines, VERSION } from '../util.js';

// This app-server protocol has no approval for an MCP tool call. Ask and edits ask Codex to start with no MCP servers.
const SUPERVISED_CONFIG = { web_search: 'disabled', mcp_servers: {} };

export const MODES = {
  ask: {
    approvalPolicy: 'untrusted', sandbox: 'read-only', config: SUPERVISED_CONFIG,
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
  },
  edits: {
    approvalPolicy: 'untrusted', sandbox: 'workspace-write',
    config: {
      sandbox_workspace_write: { writable_roots: [], network_access: false, exclude_tmpdir_env_var: true, exclude_slash_tmp: true },
      ...SUPERVISED_CONFIG,
    },
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
  },
  full: { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } },
};

const COMMAND_APPROVAL = 'item/commandExecution/requestApproval';
const FILE_APPROVAL = 'item/fileChange/requestApproval';
const PERMISSIONS_APPROVAL = 'item/permissions/requestApproval';
const FILE_CHOICES = { allow: 'accept', deny: 'decline' };

const agentError = (message) => Object.assign(new Error(message), {
  code: 'agent_error',
  fix: 'Check that Codex starts and is signed in on this machine, then send the message again.',
});

export class CodexAppServerRun {
  #stopProcess = retryableStop();
  #stopping = null;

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
      ...Promise.withResolvers(), id: null, cancelled: false, terminals: new Map(),
      patches: new Map(), explicitPatches: new Map(), pendingApprovals: new Map(), startedTools: new Set(), inputTokens: 0, outputTokens: 0,
    };
    this.turn = turn;
    this.#startTurn(turn, text).catch((err) => {
      if (this.turn === turn) this.#disconnect(err);
    });
    return turn.promise;
  }

  async #startTurn(turn, text) {
    if (!this.proc) {
      const stopped = this.#stopProcess();
      if (stopped) {
        await stopped;
        if (this.turn !== turn) return;
      }
      await this.#open();
    }
    if (this.turn !== turn) return;
    requireSessionWorkspace(this.session);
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
    requireSessionWorkspace(s);
    this.cfg.recheckProfile?.();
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

    await this.#request('initialize', {
      clientInfo: { name: 'cortex-host', title: 'Cortex', version: VERSION },
      capabilities: { experimentalApi: true, requestAttestation: false, requiredHumanApproval: this.session.mode !== 'full' },
    });
    if (this.proc !== proc) return;
    this.#write({ method: 'initialized' });
    const { approvalPolicy, sandbox, sandboxPolicy, config } = this.mode;
    const params = { cwd: s.cwd, model: s.model || undefined, approvalPolicy, approvalsReviewer: 'user', sandbox, config };
    requireSessionWorkspace(s);
    if (!s.checkpoint_workspace) throw agentError('The session folder has no recorded identity.');
    this.workspaceIdentity = s.checkpoint_workspace;
    const opened = s.native.thread_id
      ? await this.#request('thread/resume', { ...params, threadId: s.native.thread_id, excludeTurns: true })
      : await this.#request('thread/start', params);
    if (this.proc !== proc) return;
    if (!opened.thread?.id) throw agentError('Codex app-server did not return a thread id.');
    if (opened.cwd !== s.cwd || !isDeepStrictEqual(opened.sandbox, sandboxPolicy)
        || opened.approvalPolicy !== approvalPolicy || opened.approvalsReviewer !== 'user') {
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

  #stopSupervisedItem(turn, item) {
    if (!item || this.session.mode === 'full') return false;
    const network = item.type === 'webSearch' || item.type === 'mcpToolCall';
    const linked = item.type === 'fileChange' && linkedFileTarget(this.session.cwd, item.changes);
    if (!network && !linked) return false;
    const message = network
      ? 'Codex started a web search or MCP tool call in ask or edits. Cortex tries to stop the turn.'
      : 'Codex started a file change on a hard link or symbolic link. Codex may have written through that link before Cortex saw the change.';
    if (item.id && turn.startedTools.has(item.id)) {
      this.io.emit('tool.completed', { id: item.id, status: 'failed', output: message });
    }
    this.#skipped(item.id, network ? 'other' : 'edit', network ? 'Codex network tool' : 'Codex file change', message);
    turn.auditError = agentError(message);
    this.#disconnect(turn.auditError);
    return true;
  }

  #skipped(id, kind, title, note) {
    this.io.emit('permission.skipped', { id, kind, title, note });
  }

  async #approval({ id, method, params: p = {} }) {
    const isFile = method === FILE_APPROVAL;
    const isPermissions = method === PERMISSIONS_APPROVAL;
    if (!isFile && !isPermissions && method !== COMMAND_APPROVAL) {
      this.#write({ id, error: { code: -32601, message: 'This Codex app-server request is unsupported by Cortex.' } });
      return;
    }
    const turn = this.turn;
    const choices = isFile ? FILE_CHOICES : commandChoices(p);
    const sameTurn = turn?.id && p.threadId === this.threadId && p.turnId === turn.id;
    if (sameTurn && isFile && !turn.explicitPatches.has(p.itemId)) turn.explicitPatches.set(p.itemId, null);
    if (!sameTurn || turn.cancelled) {
      if (isPermissions) this.#write({ id, result: { permissions: {}, scope: 'turn' } });
      else this.#replyToApproval(id, isFile ? 'cancel' : choices.deny);
      return;
    }
    if (isPermissions) {
      this.#skipped(p.itemId, 'other', 'Codex additional permissions', 'Cortex declined additional permissions for this turn.');
      this.#write({ id, result: { permissions: {}, scope: 'turn' } });
      return;
    }

    if (this.session.mode === 'full') {
      this.#replyToApproval(id, choices.allow ?? choices.deny);
      return;
    }
    if (isFile && this.session.mode === 'edits') {
      this.#skipped(p.itemId, 'edit', 'Codex file change', 'Edits mode permits sandboxed workspace writes. Cortex declined this explicit patch request.');
      this.#replyToApproval(id, choices.deny);
      return;
    }

    const changes = isFile ? turn.patches.get(p.itemId) : null;
    const recipient = !isFile && p.kind === 'writeStdin' ? turn.terminals.get(p.itemId) : undefined;
    const request = isFile
      ? p.grantRoot == null && (p.reason == null || typeof p.reason === 'string') && validChanges(changes)
        && filePermission(changes, p.reason ?? undefined)
      : commandPermission(p, recipient);
    const title = request?.title ?? (isFile ? 'Codex file change' : 'Codex approval');
    const missingPreview = isFile ? 'Codex did not supply an in-folder patch with a complete preview.'
      : 'Codex did not supply an action with a complete preview.';
    let note = !choices.deny
      ? 'Codex did not offer a supported refusal.'
      : !isFile && p.kind === 'writeStdin' && !recipient
        ? 'Codex did not identify the terminal receiving this input.'
        : !request
          ? missingPreview
          : clip(request.input, APPROVAL_INPUT_LIMIT) !== request.input
            ? 'The complete approval preview is too large. Ask Codex to split the action into smaller requests.'
            : null;
    const snapshot = isFile && !note ? workspaceSnapshot(this.session.cwd, changes) : null;
    if (isFile && !note && !snapshot) note = 'The patch targets must be in the session folder and use regular files and directories without links.';
    if (note) {
      this.#skipped(p.itemId, isFile ? 'edit' : 'execute', title, note);
      this.#replyToApproval(id, choices.deny);
      return;
    }

    const proc = this.proc;
    if (turn.pendingApprovals.has(id)) throw agentError('Codex reused a pending server request id.');
    const controller = new AbortController();
    turn.pendingApprovals.set(id, controller);
    const answer = await this.io.permission({
      ...request, decisions: Object.keys(choices), signal: controller.signal,
      resolveDecision: (decision) => {
        if (decision === 'deny') return;
        if (isFile) {
          if (!isDeepStrictEqual(changes, turn.patches.get(p.itemId))) {
            return { decision: 'deny', note: 'The proposed patch changed while approval was pending.' };
          }
          // The vendor applies an accepted patch after this check. Its reply cannot bind the write to these paths.
          if (!isDeepStrictEqual(snapshot, workspaceSnapshot(this.session.cwd, changes))) {
            return { decision: 'deny', note: 'The patch path changed while approval was pending.' };
          }
        } else if (recipient && !isDeepStrictEqual(recipient, turn.terminals.get(p.itemId))) {
          return { decision: 'deny', note: 'The terminal receiving this input changed while approval was pending.' };
        }
      },
    });
    if (turn.pendingApprovals.get(id) === controller) turn.pendingApprovals.delete(id);
    // The server already retired this request, or the child or turn has changed.
    if (controller.signal.aborted || this.proc !== proc || this.turn !== turn) return;
    const decision = answer.cancelled || turn.cancelled ? 'deny' : answer.decision;
    if (isFile && decision === 'allow') turn.explicitPatches.set(p.itemId, changes);
    this.#replyToApproval(id, choices[decision]);
  }

  #replyToApproval(id, decision) {
    if (decision) this.#write({ id, result: { decision } });
    else this.#write({ id, error: { code: -32602, message: 'This Codex approval offers no supported refusal.' } });
  }

  #notification(method, p) {
    const turn = this.turn;
    if (!turn || p.threadId !== this.threadId) return;
    if (method === 'serverRequest/resolved') {
      const pending = turn.pendingApprovals.get(p.requestId);
      turn.pendingApprovals.delete(p.requestId);
      pending?.abort('Codex withdrew the request.');
      return;
    }
    if (method === 'turn/started') {
      turn.id ??= p.turn?.id;
      return;
    }
    if (!turn.id || (p.turnId ?? p.turn?.id) !== turn.id) return;
    switch (method) {
      case 'item/started':
        if (p.item?.type === 'commandExecution') turn.terminals.set(p.item.id, terminalRecipient(p.item));
        if (p.item?.type === 'fileChange' && this.session.mode === 'ask') turn.patches.set(p.item.id, p.item.changes);
        if (this.#stopSupervisedItem(turn, p.item)) break;
        this.#toolStarted(turn, p.item);
        break;
      case 'item/fileChange/patchUpdated':
        if (this.session.mode === 'ask') turn.patches.set(p.itemId, p.changes);
        if (this.#stopSupervisedItem(turn, { type: 'fileChange', id: p.itemId, changes: p.changes })) break;
        this.#toolStarted(turn, { type: 'fileChange', id: p.itemId, changes: p.changes });
        break;
      case 'item/completed':
        if (p.item?.type === 'commandExecution') turn.terminals.delete(p.item.id);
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
    // Apply the same stop as item/started before any start or result is logged.
    if (this.#stopSupervisedItem(turn, item)) return;
    if (item.type === 'fileChange') {
      try { requireSessionWorkspace(this.session); }
      catch (err) {
        if (item.id && turn.startedTools.has(item.id)) {
          this.io.emit('tool.completed', { id: item.id, status: 'failed', output: err.message });
        }
        this.#skipped(item.id, 'edit', 'Codex file change', err.message);
        turn.auditError = err;
        this.#disconnect(err);
        return;
      }
    }
    this.#toolStarted(turn, item);
    const { id, type } = item;
    if (type === 'agentMessage' && item.text) this.io.emit('message.completed', { text: item.text });
    if (type === 'reasoning') {
      const text = (item.summary?.length ? item.summary : item.content || []).join('\n');
      if (text) this.io.emit('thought.completed', { text: clip(text, 4000) });
    }
    if (type === 'fileChange' && item.status === 'completed' && this.session.mode !== 'full') {
      const nativeEdit = this.session.mode === 'edits' && !turn.explicitPatches.has(id)
        && isWorkspaceChange(this.session.cwd, item.changes, this.workspaceIdentity);
      const approvedChanges = turn.explicitPatches.get(id);
      if (nativeEdit) {
        this.io.permission(filePermission(item.changes)).catch((err) => this.#disconnect(agentError(err.message)));
      } else if (!approvedChanges || !isDeepStrictEqual(approvedChanges, item.changes)) {
        const message = 'Codex reported a file change without a matching approval or workspace change.';
        if (turn.startedTools.has(id)) this.io.emit('tool.completed', { id, status: 'failed', output: message });
        this.#skipped(id, 'edit', 'Codex file change', message + ' The host could not stop it.');
        turn.auditError = agentError(message);
        this.#disconnect(turn.auditError);
        return;
      }
    }
    if (!turn.startedTools.has(id)) return;
    let completed;
    const status = item.status === 'failed' || item.status === 'declined' ? 'failed' : 'completed';
    if (type === 'commandExecution') {
      completed = { status: item.exitCode === 0 ? 'completed' : 'failed', output: clip(item.aggregatedOutput), exit_code: item.exitCode };
    } else if (type === 'fileChange') {
      completed = { status: item.status === 'completed' ? 'completed' : 'failed', output: '' };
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
    for (const pending of turn.pendingApprovals.values()) pending.abort('The Codex turn ended.');
    turn.pendingApprovals.clear();
    if (turn.auditError) turn.reject(turn.auditError);
    else if (turn.cancelled || interrupted) turn.resolve({ stop_reason: 'cancelled' });
    else if (err) turn.reject(err);
    else turn.resolve({ stop_reason: 'end_turn' });
  }

  #disconnect(err) {
    if (this.#stopping) return this.#stopping;
    const failure = this.turn?.auditError || err;
    const proc = this.proc;
    this.proc = null;
    this.threadId = null;
    let resolveStop, rejectStop;
    const promise = new Promise((resolve, reject) => { resolveStop = resolve; rejectStop = reject; });
    this.#stopping = promise;
    promise.catch(() => {});
    for (const { reject, timer } of this.requests.values()) {
      clearTimeout(timer);
      reject(failure);
    }
    this.requests.clear();
    try { proc?.stdin.end(); } catch { /* The process may already have closed its input. */ }
    const stopping = this.#stopProcess(proc);
    (stopping ?? Promise.resolve()).then(() => {
      this.#finish(failure);
      this.#stopping = null;
      resolveStop();
    }, (stopErr) => {
      this.io.emit('permission.skipped', {
        id: 'codex-cleanup', kind: 'other', title: 'Codex process cleanup',
        note: `Codex process cleanup failed: ${stopErr.message}`,
      });
      this.#stopping = null;
      rejectStop(stopErr);
    });
    return promise;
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
    return this.#disconnect(agentError('The Codex session closed.'));
  }
}
