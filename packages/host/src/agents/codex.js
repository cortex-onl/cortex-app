// Codex uses its app server when available. The exec transport also serves Codex on Ollama.
import { statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { cliVersion, start, retryableStop } from './proc.js';
import { CODEX_PATCH, linkedFileTarget } from './codex-approval.js';
import { CodexAppServerRun } from './codex-app-server.js';
import { checkCodexProtocol } from './codex-protocol.js';
import { requireSessionWorkspace } from '../session-workspace.js';
import { onLines, clip, which } from '../util.js';

const SANDBOX = { ask: 'read-only', edits: 'workspace-write', full: 'danger-full-access' };

class CodexRun {
  #stopProcess = retryableStop();
  #closed = false;
  #waiting = false;
  #halted = false;

  constructor(session, io, cfg, extra) { this.session = session; this.io = io; this.cfg = cfg; this.extra = extra; }

  async prompt(text) {
    // A group left by the previous turn's process must be confirmed stopped before a new process starts.
    // Close or interrupt during that wait ends the turn before any process starts (HARDEN-U codex r1 F2).
    this.#waiting = true;
    this.#halted = false;
    try { await this.#stopProcess(); } finally { this.#waiting = false; }
    if (this.#closed || this.#halted) { this.#halted = false; this.cancelled = false; return { stop_reason: 'cancelled' }; }
    const s = this.session;
    const args = ['exec'];
    if (s.native.thread_id) args.push('resume', s.native.thread_id);
    args.push('--json', '--skip-git-repo-check');
    if (!s.native.thread_id) args.push('-s', SANDBOX[s.mode] || 'read-only');
    else args.push('-c', `sandbox_mode="${SANDBOX[s.mode] || 'read-only'}"`);
    if (s.mode === 'ask' || s.mode === 'edits') args.push('-c', 'web_search="disabled"', '-c', 'mcp_servers={}');
    if (s.model) args.push('-m', s.model);
    args.push(...this.extra, ...(this.cfg.args || []), '--', '-');
    requireSessionWorkspace(s);
    return new Promise((resolve, reject) => {
      let proc;
      try {
        this.cfg.recheckProfile?.();
        proc = this.proc = start(this.cfg.command || 'codex', args, { cwd: s.cwd, env: this.cfg.env });
      } catch (err) { reject(err); return; }
      proc.stdin.end(text);
      let failure = null, finished = false, stoppedNetwork = false, settled = false;
      const policyError = () => Object.assign(new Error(failure), {
        code: 'agent_error',
        fix: 'Run `codex` in a terminal on this machine to check that it starts and is signed in, then send the message again.',
      });
      const stopSeen = (item, message, kind, title, error = null) => {
        if (stoppedNetwork || (!error && s.mode === 'full')) return false;
        stoppedNetwork = true;
        failure = message;
        this.io.emit('permission.skipped', { id: item.id, kind, title, note: failure });
        // Keep this process handle until the process-group stop confirms. SIGKILL follows SIGTERM.
        const stopping = this.#stopProcess(proc);
        (stopping ?? Promise.resolve()).then(() => {
          if (settled) return;
          settled = true;
          if (this.proc === proc) this.proc = null;
          reject(error || policyError());
        }, (stopErr) => {
          this.io.emit('permission.skipped', {
            id: 'codex-cleanup', kind: 'other', title: 'Codex process cleanup',
            note: `Codex process cleanup failed: ${stopErr.message}`,
          });
        });
        return true;
      };
      const stopNetwork = (item) => {
        if (item?.type !== 'web_search' && item?.type !== 'mcp_tool_call') return false;
        return stopSeen(item, 'Codex started a web search or MCP tool call in ask or edits. Cortex tries to stop the turn.', 'other', 'Codex network tool');
      };
      const stopLinked = (item) => {
        if (item?.type !== 'file_change' || !linkedFileTarget(s.cwd, item.changes)) return false;
        return stopSeen(item, 'Codex started a file change on a hard link or symbolic link. Codex may have written through that link before Cortex saw the change.', 'edit', 'Codex file change');
      };
      onLines(proc.stdout, (line) => {
        if (stoppedNetwork) return;
        let ev; try { ev = JSON.parse(line); } catch { return; }
        const item = ev.item || {};
        switch (ev.type) {
          case 'thread.started': s.native.thread_id = ev.thread_id; this.io.save(); this.io.emit('agent.ready', { model: s.model }); break;
          case 'item.started':
            if (stopNetwork(item) || stopLinked(item)) break;
            if (item.type === 'command_execution') this.io.emit('tool.started', { id: item.id, name: 'shell', kind: 'execute', title: `shell: ${String(item.command || '').slice(0, 160)}`, input: { command: item.command } });
            break;
          case 'item.completed':
            if (item.type === 'agent_message' && item.text) this.io.emit('message.completed', { text: item.text });
            else if (item.type === 'reasoning' && item.text) this.io.emit('thought.completed', { text: clip(item.text, 4000) });
            else if (item.type === 'command_execution') this.io.emit('tool.completed', { id: item.id, status: item.exit_code === 0 ? 'completed' : 'failed', output: clip(item.aggregated_output), exit_code: item.exit_code });
            else if (item.type === 'file_change') {
              if (stopLinked(item)) break;
              try { requireSessionWorkspace(s); }
              catch (err) {
                stopSeen(item, err.message, 'edit', 'Codex file change', err);
                break;
              }
              const title = `edit: ${(item.changes || []).map((c) => `${c.kind} ${c.path}`).join(', ').slice(0, 200)}`;
              this.io.emit('tool.started', { id: item.id, name: 'apply_patch', kind: 'edit', title, input: { changes: item.changes } });
              this.io.emit('tool.completed', { id: item.id, status: item.status === 'failed' ? 'failed' : 'completed', output: '' });
            } else if (item.type === 'mcp_tool_call' || item.type === 'web_search') {
              if (s.mode !== 'full') { stopNetwork(item); break; }
              const title = `${item.type}: ${item.tool || item.query || ''}`.slice(0, 200);
              this.io.emit('tool.started', { id: item.id, name: item.type, kind: item.type === 'web_search' ? 'fetch' : 'other', title, input: clip(item.arguments ?? item.query, 4000) });
              this.io.emit('tool.completed', { id: item.id, status: item.status === 'failed' ? 'failed' : 'completed', output: clip(item.result ?? '') });
            } else if (item.type === 'error' && item.message) failure = item.message;
            break;
          case 'turn.completed': {
            const u = ev.usage || {};
            this.io.emit('usage', { input_tokens: u.input_tokens || 0, output_tokens: u.output_tokens || 0, cost_usd: 0 });
            finished = true;
            break;
          }
          case 'turn.failed': failure = ev.error?.message || 'Codex reported a failed turn.'; break;
          case 'error': failure = ev.message || failure; break;
        }
      });
      proc.on('exit', (code) => {
        // Stop anything the process left in its group, and keep the handle until that is confirmed.
        this.#stopProcess(proc);
        if (settled || stoppedNetwork) return;
        settled = true;
        if (this.proc === proc) this.proc = null;
        if (this.cancelled) { this.cancelled = false; resolve({ stop_reason: 'cancelled' }); return; }
        if (finished && !failure) { resolve({ stop_reason: 'end_turn' }); return; }
        const err = new Error(failure || `Codex exited (code ${code}). ${proc.stderrTail.trim().split('\n').slice(-3).join(' ')}`.trim());
        err.code = 'agent_error'; err.fix = 'Run `codex` in a terminal on this machine to check that it starts and is signed in, then send the message again.';
        reject(err);
      });
    });
  }
  interrupt() {
    if (this.proc) { this.cancelled = true; this.proc.kill('SIGINT'); }
    else if (this.#waiting) this.#halted = true;
  }
  close() { this.#closed = true; this.cancelled = true; return this.#stopProcess(this.proc); }
}

const approvals = 'Cortex requests the mode’s Codex sandbox without approval prompts. Local Codex settings and configured arguments can override it.';
const execTransport = { transport: 'codex exec --json', approvals };
const appTransport = {
  transport: 'codex app-server (stdio)',
  approvals: `Cortex relays Codex approval requests it can show in full. Cortex requests read-only access in ask. In ask and edits, Cortex asks Codex to turn web search off and to start no MCP servers on app-server thread start, on thread resume, and on the exec JSON fallback. This app-server protocol has no approval for an MCP tool call. Cortex records a warning and tries to stop the turn when it sees a web search or MCP tool item in ask or edits. Full keeps Codex's web search and MCP server defaults. ${CODEX_PATCH} Cortex shows the patch. Cortex rechecks the paths when you allow. A process that can already write there could still change the paths after that check. Cortex requests workspace-write access in edits. Cortex declines explicit patch requests in edits. In edits, the app server records a completed file change only when the session folder still has the device and inode saved when the session was created, every parent of a changed path is a real directory, an added or updated path (for a move, its new path) is a regular file with one link, and a deleted path (for a move, its old path) is either gone or still a regular file with one link. The exec JSON fallback records each file change Codex reports after the device and inode check and the link check, without that path check. Cortex checks the device and inode saved when the session was created before the Codex transport starts, before each turn, and when recording an edit, and does not replace that saved identity. In ask and edits, if a file change reported by Codex in either transport names a hard link or symbolic link in any path component inside the session folder, Cortex records a warning and tries to stop the turn, because Codex may have written through that link before Cortex saw the change. Codex can run trusted commands without asking in either mode. Full runs without Cortex approval prompts.'`
};
const probes = new WeakMap();
const defaultConfig = {};
const probeKey = (cfg) => cfg.command || cfg.env ? cfg : defaultConfig;

function appServerArgs(cfg, path = which(cfg.command || 'codex'), refresh = false) {
  if (!path) {
    return Promise.reject(Object.assign(new Error('Codex is not installed.'), {
      code: 'agent_not_installed', fix: 'Install Codex and make sure it runs from a terminal, then try again.',
    }));
  }
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  const identity = `${path}:${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
  const key = probeKey(cfg);
  const cached = probes.get(key);
  if (cached?.identity === identity && (!refresh || !cached.settled)) return cached.result;
  const entry = { identity, settled: false };
  const env = { ...process.env, ...cfg.env };
  entry.result = new Promise((resolve, reject) => {
    execFile(path, ['app-server', '--help'], { timeout: 8000, killSignal: 'SIGKILL', env }, (err, stdout, stderr) => {
      if (!err && /^\s*Usage:.*\bapp-server\b/m.test(stdout)) {
        checkCodexProtocol(path, env).then(
          () => resolve(/^\s+--listen\b/m.test(stdout) ? ['--listen', 'stdio://'] : []),
          reject,
        );
      } else if (typeof err?.code === 'number' && !err.killed
          && /(?:unrecognized|unknown|invalid) subcommand ['"`]?app-server\b/i.test(stderr)) {
        resolve(null);
      } else {
        reject(Object.assign(new Error('The Codex app-server help probe failed.'), {
          code: 'agent_error',
          fix: 'Check that codex app-server --help runs from a terminal, then refresh agents.list and try again.',
        }));
      }
    });
  });
  probes.set(key, entry);
  entry.result.then(
    () => { entry.settled = true; },
    () => { if (probes.get(key) === entry) probes.delete(key); },
  );
  return entry.result;
}

export const codex = {
  id: 'codex', label: 'Codex', vendor: 'OpenAI', runs: 'frontier',
  transport: 'undetected', approvals: 'Codex transport has not been detected.',
  async detect(cfg = {}) {
    const found = await cliVersion(cfg.command || 'codex');
    if (!found?.ok) return found;
    // The transport this install will use; the registry lists it in place of the descriptor's default.
    try {
      return { ...found, ...((await appServerArgs(cfg, found.path, true)) ? appTransport : execTransport) };
    } catch (err) {
      if (!err.protocolIncompatible) throw err;
      return { ok: false, diagnostic: err.message };
    }
  },
  create(session, io, cfg = {}) {
    let run, cancelled = false;
    return {
      async prompt(text) {
        if (!run) {
          cancelled = false;
          const args = await appServerArgs(cfg);
          if (cancelled) return { stop_reason: 'cancelled' };
          run = args ? new CodexAppServerRun(session, io, cfg, args) : new CodexRun(session, io, cfg, []);
        }
        return run.prompt(text);
      },
      interrupt() {
        cancelled = true;
        run?.interrupt();
      },
      close() {
        cancelled = true;
        return run?.close();
      },
    };
  },
};

/** Run Codex with its Ollama provider selected. */
export const codexLocal = {
  id: 'codex-local', label: 'Codex on a local model', vendor: 'OpenAI harness, your model', runs: 'local', transport: 'codex exec --json --oss', approvals,
  needs_model: true,
  // Needs both the Codex CLI and a running Ollama with at least one model; otherwise it is not offered.
  async detect(cfg = {}) {
    const cli = await cliVersion(cfg.command || 'codex');
    if (!cli?.ok) return null;
    try {
      const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(1500), redirect: 'error' });
      if (!res.ok) return null;
      const models = ((await res.json()).models || []).sort((a, b) => (b.size || 0) - (a.size || 0)).map((m) => m.name);
      return models.length ? { ...cli, models } : null;
    } catch { return null; }
  },
  create: (session, io, cfg) => new CodexRun(session, io, cfg, ['--oss', '--local-provider', 'ollama']),
};
