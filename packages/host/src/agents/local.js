// A built-in agent for a model server: a tool loop against an OpenAI-compatible endpoint
// (Ollama, LM Studio, llama.cpp, MLX, or a hosted endpoint named in the config). Because the
// loop is ours, every edit and every command passes through the host's approval rules.
import { closeSync, constants, fstatSync, openSync, readSync, readFileSync, writeFileSync, readdirSync, lstatSync, realpathSync, mkdirSync } from 'node:fs';
import { resolve, relative, isAbsolute, dirname, basename, join, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { stopChild } from './proc.js';
import { requireSessionWorkspace, requireWorkspace } from '../session-workspace.js';
import { APPROVAL_INPUT_LIMIT, clip } from '../util.js';

export const LOCAL_PROVIDERS = [
  { id: 'ollama', label: 'Ollama (local model)', base_url: 'http://127.0.0.1:11434/v1', list: 'http://127.0.0.1:11434/api/tags', hint: 'Start Ollama and pull a model, for example `ollama pull qwen3-coder`.' },
  { id: 'lmstudio', label: 'LM Studio (local model)', base_url: 'http://127.0.0.1:1234/v1', list: 'http://127.0.0.1:1234/v1/models', hint: 'Open LM Studio, load a model, and start its local server.' },
];

const fn = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const TOOLS = [
  fn('read_file', 'Read a text file in the project folder. Returns numbered lines.', { path: { type: 'string' }, offset: { type: 'integer', description: 'First line, starting at 1' }, limit: { type: 'integer', description: 'How many lines (default 400)' } }, ['path']),
  fn('list_dir', 'List the files and folders in a project folder.', { path: { type: 'string', description: 'Folder path; "." for the project root' } }, ['path']),
  fn('search', 'Search file contents in the project for a regular expression. Returns file:line:text.', { pattern: { type: 'string' }, path: { type: 'string', description: 'Folder to search; default "."' } }, ['pattern']),
  fn('write_file', 'Create or replace a whole file in the project folder. The person may be asked to approve.', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
  fn('run_command', 'Run a shell command in the project folder and return its output. The person may be asked to approve.', { command: { type: 'string' } }, ['command']),
];
const KIND = { read_file: 'read', list_dir: 'read', search: 'read', write_file: 'edit', run_command: 'execute' };

// Leave room under the hub's 8,000-character limit, including JSON escaping and the path.
export { APPROVAL_INPUT_LIMIT } from '../util.js';
const PREVIEW_BYTES = 6000;
const PREVIEW_LINES = 120;
export const TOO_LARGE = 'This change is too large to preview.';
const NON_TEXT = 'A text diff is unavailable for this file.';

function fileBefore(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (err) { if (err.code === 'ENOENT') return ''; throw err; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size > PREVIEW_BYTES) return undefined;
    const bytes = Buffer.alloc(PREVIEW_BYTES + 1);
    const count = readSync(fd, bytes);
    if (count > PREVIEW_BYTES) return undefined;
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count)); }
    catch { return null; }
  } finally { closeSync(fd); }
}

export function replacementDiff(path, before, after) {
  if (before === null || before?.includes('\0') || after.includes('\0')) return NON_TEXT;
  if (before === undefined || Buffer.byteLength(after) > PREVIEW_BYTES) return TOO_LARGE;
  if (before === after) return 'No text changes.';
  const lines = (text) => text.match(/[^\n]*\n|[^\n]+$/g) || [];
  const oldLines = lines(before);
  const newLines = lines(after);
  let start = 0;
  while (start < oldLines.length && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--; newEnd--;
  }
  const removed = oldEnd - start;
  const added = newEnd - start;
  if (removed + added > PREVIEW_LINES) return TOO_LARGE;
  const range = (count) => `${count ? start + 1 : start},${count}`;
  const side = (sign, changed) => changed.map((line) => sign + (line.endsWith('\n') ? line.slice(0, -1) : line + '\n\\ No newline at end of file'));
  const diff = [`@@ -${range(removed)} +${range(added)} @@`,
    ...side('-', oldLines.slice(start, oldEnd)), ...side('+', newLines.slice(start, newEnd))].join('\n');
  return JSON.stringify({ path, diff }).length <= APPROVAL_INPUT_LIMIT ? diff : TOO_LARGE;
}

class LocalRun {
  constructor(def, session, io, cfg) {
    this.def = def; this.session = session; this.io = io; this.cfg = cfg;
    const saved = io.store.readJson(session.id, 'local-history.json', null);
    this.messages = saved || [{
      role: 'system',
      content: `You are a coding agent working in the folder ${session.cwd} on the user's own machine. Use the tools to read files, change files and run commands. Paths are relative to that folder. Read before you edit. Keep answers short. When the task is done, say what you did and what you verified.`,
    }];
    this.children = new Set();
    // The address this session's conversation goes to, recorded just before its first completion request. If the
    // configured address for the same ID changes later, the session sends nothing to the new one, so its saved
    // history and tool results stay with the server they were sent to (site round 17 codex F5). A session saved
    // with history but no record cannot say where that history went, so it sends nothing (site round 18 codex F4).
    this.server = io.store.readJson(session.id, 'local-server.json', null)?.base_url || null;
    this.unrecorded = Boolean(saved) && !this.server;
  }

  // Where a path really leads, with every link on the way followed, the last part included.
  // A link whose target does not exist yet is refused: a write would create that target.
  inside(p) {
    const root = this.session.cwd;
    const abs = resolve(this.session.cwd, String(p || '.'));
    let probe = abs;
    const rest = [];
    while (!lstatSync(probe, { throwIfNoEntry: false })) {
      const up = dirname(probe);
      if (up === probe) break;
      rest.unshift(basename(probe));
      probe = up;
    }
    let real;
    try { real = realpathSync(probe); } catch { throw new Error('That path is a link that leads nowhere, so it is outside the project folder.'); }
    const rel = relative(root, join(real, ...rest));
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('That path is outside the project folder.');
    return abs;
  }

  // Use the recorded identity for ordinary sessions as well as planned and spawned sessions.
  // Node's pathname APIs require a separate identity check just before each I/O call.
  checkFileWorkspace() {
    requireWorkspace(this.session.cwd, this.session.checkpoint_workspace);
  }

  async prompt(text) {
    this.messages.push({ role: 'user', content: text });
    this.abort = new AbortController();
    try {
      for (let step = 0; step < 40; step++) {
        const { content, calls, usage } = await this.complete();
        if (usage) this.io.emit('usage', { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0, cost_usd: 0 });
        const msg = { role: 'assistant', content: content || '' };
        if (calls.length) msg.tool_calls = calls;
        this.messages.push(msg);
        if (content.trim()) this.io.emit('message.completed', { text: content });
        if (!calls.length) return { stop_reason: 'end_turn' };
        for (const call of calls) this.messages.push({ role: 'tool', tool_call_id: call.id, content: await this.tool(call) });
      }
      return { stop_reason: 'max_steps' };
    } catch (err) {
      if (this.abort.signal.aborted) return { stop_reason: 'cancelled' };
      throw err;
    } finally {
      this.io.store.writeJson(this.session.id, 'local-history.json', this.messages);
    }
  }

  async complete() {
    if (this.unrecorded) {
      const e = new Error('This session was saved before Cortex recorded where its conversation went, so nothing was sent.');
      e.code = 'model_server_unknown'; e.fix = 'Start a new session to continue with this model server.';
      throw e;
    }
    if (!this.server) {
      this.io.store.writeJson(this.session.id, 'local-server.json', { base_url: this.def.base_url }, { atomic: true });
      this.server = this.def.base_url;
    }
    if (this.server !== this.def.base_url) {
      const e = new Error(`This session's conversation went to ${this.server}, and ${this.def.label} is now configured at ${this.def.base_url}, so nothing was sent.`);
      e.code = 'model_server_changed'; e.fix = 'Start a new session to use the new address, or set the address back.';
      throw e;
    }
    const model = this.session.model || this.cfg.model;
    const headers = { 'content-type': 'application/json' };
    const key = this.def.api_key_env && process.env[this.def.api_key_env];
    if (key) headers.authorization = `Bearer ${key}`;
    let res;
    try {
      res = await fetch(`${this.def.base_url}/chat/completions`, {
        method: 'POST', headers, signal: this.abort.signal, redirect: 'error',
        body: JSON.stringify({ model, messages: this.messages, tools: TOOLS, stream: true, stream_options: { include_usage: true } }),
      });
    } catch (err) {
      if (this.abort.signal.aborted) throw err;
      const e = new Error(`Could not reach ${this.def.label} at ${this.def.base_url}.`);
      e.code = 'model_server_unreachable'; e.fix = this.def.hint || 'Start the model server, then send the message again.';
      throw e;
    }
    if (!res.ok) {
      const body = (await res.text()).slice(0, 400);
      const e = new Error(`${this.def.label} answered ${res.status}: ${body}`);
      e.code = 'model_error';
      e.fix = /not found|no such model/i.test(body) ? `Pull the model first (for Ollama: \`ollama pull ${model}\`), or pick a model from agents.list.` : 'Check the model name against agents.list, then send the message again.';
      throw e;
    }
    let content = '', usage = null, buf = '';
    const calls = [];
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let part; try { part = JSON.parse(data); } catch { continue; }
        if (part.usage) usage = part.usage;
        const delta = part.choices?.[0]?.delta;
        if (!delta) continue;
        const thought = delta.reasoning || delta.reasoning_content;
        if (thought) this.io.emit('thought.delta', { text: thought });
        if (delta.content) { content += delta.content; this.io.emit('message.delta', { text: delta.content }); }
        for (const tc of delta.tool_calls || []) {
          const slot = calls[tc.index ?? calls.length] ||= { id: tc.id || `call_${calls.length}_${Date.now()}`, type: 'function', function: { name: '', arguments: '' } };
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.function.name = tc.function.name;
          if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
        }
      }
    }
    return { content, calls: calls.filter(Boolean), usage };
  }

  async tool(call) {
    requireSessionWorkspace(this.session);
    const name = call.function.name;
    let args;
    try { args = JSON.parse(call.function.arguments || '{}'); } catch { return 'Error: the tool arguments were not valid JSON. Send them again as one JSON object.'; }
    const kind = KIND[name];
    if (!kind) return `Error: there is no tool named ${name}. Use one of: ${Object.keys(KIND).join(', ')}.`;
    const title = `${name}: ${String(args.command || args.path || args.pattern || '').split('\n')[0].slice(0, 160)}`;
    this.io.emit('tool.started', { id: call.id, name, kind, title, input: clip(args, 16000) });
    let output, failure;
    try {
      if (kind !== 'read') {
        const run = this;
        const answer = await this.io.permission({
          tool: name, title, kind,
          get input() {
            if (name !== 'write_file' || typeof args.content !== 'string') return args;
            const path = String(args.path || '.');
            const file = run.inside(path);
            run.checkFileWorkspace();
            let diff;
            try { diff = replacementDiff(path, fileBefore(file), args.content); }
            catch { diff = 'The existing file could not be read for preview.'; }
            const input = { ...args, path, diff };
            return JSON.stringify(input).length <= APPROVAL_INPUT_LIMIT ? input : { path, diff };
          },
        });
        if (answer.decision === 'deny') throw new Error(`The person declined this action${answer.note ? `: ${answer.note}` : '.'}`);
      }
      requireSessionWorkspace(this.session);
      output = await this[name](args);
    } catch (err) {
      failure = err;
      output = `Error: ${err.message}`;
    }
    this.io.emit('tool.completed', { id: call.id, status: failure ? 'failed' : 'completed', output: clip(output) });
    if (failure?.code === 'workspace_changed') throw failure;
    return clip(output, 24000);
  }

  read_file({ path, offset = 1, limit = 400 }) {
    const file = this.inside(path);
    this.checkFileWorkspace();
    const all = readFileSync(file, 'utf8').split('\n');
    const start = Math.max(1, offset);
    return all.slice(start - 1, start - 1 + limit).map((l, i) => `${start + i}\t${l}`).join('\n') + (all.length > start - 1 + limit ? `\n[${all.length} lines in total]` : '');
  }
  list_dir({ path = '.' }) {
    const dir = this.inside(path);
    this.checkFileWorkspace();
    return readdirSync(dir, { withFileTypes: true }).filter(({ name }) => name !== '.git' && name !== 'node_modules').slice(0, 300)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)).join('\n') || '(empty folder)';
  }
  search({ pattern, path = '.' }) {
    // `--` ends grep's options, so a checked folder name that starts with a hyphen stays the search target.
    // grep still reads a lone `-` as standard input, so that folder is passed as `./-`.
    const relativePath = relative(this.session.cwd, this.inside(path)) || '.';
    const target = relativePath === '-' ? './-' : relativePath;
    this.checkFileWorkspace();
    return this.exec('grep', ['-rnIE', '--exclude-dir=.git', '--exclude-dir=node_modules', '-e', pattern, '--', target], 20000)
      .then((out) => out.split('\n').slice(0, 200).join('\n') || 'No matches.');
  }
  write_file({ path, content }) {
    const abs = this.inside(path);
    this.checkFileWorkspace();
    mkdirSync(dirname(abs), { recursive: true });
    this.checkFileWorkspace();
    writeFileSync(abs, content);
    return `Wrote ${relative(this.session.cwd, abs)} (${content.split('\n').length} lines).`;
  }
  run_command({ command }) { return this.exec('/bin/sh', ['-c', command], 120000); }

  exec(bin, args, timeout) {
    requireSessionWorkspace(this.session);
    return new Promise((done) => {
      const grouped = process.platform !== 'win32';
      const child = this.child = spawn(bin, args, { cwd: this.session.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: grouped });
      child.cortexProcessGroup = grouped;
      this.children.add(child);
      let out = '';
      const add = (c) => { if (out.length < 64000) out += c; };
      child.stdout.on('data', add); child.stderr.on('data', add);
      let finished = false, drain;
      const finish = (code, error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer); clearTimeout(drain);
        if (this.child === child) this.child = null;
        done(error ? `Error: ${error.message}` : `${out}${code ? `\n[exit code ${code}]` : ''}`.trim() || '(no output)');
      };
      const timer = setTimeout(() => {
        out += `\n[stopped after ${timeout / 1000} seconds]`;
        try {
          if (grouped) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { /* The process finished at the deadline. */ }
        child.stdout.destroy(); child.stderr.destroy();
      }, timeout);
      child.on('error', (err) => finish(null, err));
      child.on('exit', (code) => {
        clearTimeout(timer);
        // Descendants can retain the output pipes. Bound that drain separately without
        // misreporting a completed direct command as an execution timeout.
        drain = setTimeout(() => {
          child.stdout.destroy(); child.stderr.destroy();
          finish(code);
        }, 1000);
      });
      child.on('close', (code) => finish(code));
    });
  }

  interrupt() {
    this.abort?.abort();
    if (this.child?.cortexProcessGroup) {
      try { process.kill(-this.child.pid, 'SIGTERM'); } catch { /* already stopped */ }
    } else this.child?.kill();
  }
  async close() {
    this.abort?.abort();
    await Promise.all([...this.children].map((child) => stopChild(child)));
    this.children.clear();
  }
}

export const LOCAL_TRANSPORT = 'OpenAI-compatible chat completions';

export function localAdapter(def) {
  return {
    id: def.id, label: def.label, vendor: def.runs === 'hosted' ? 'configured model server' : 'your machine', runs: def.runs, transport: LOCAL_TRANSPORT, needs_model: true,
    supports_profile: false,
    approvals: 'In ask, edits and commands ask for approval unless you allowed that tool for the session.',
    async detect() {
      try {
        const headers = {};
        const key = def.api_key_env && process.env[def.api_key_env];
        if (key) headers.authorization = `Bearer ${key}`;
        const res = await fetch(def.list || `${def.base_url}/models`, { headers, signal: AbortSignal.timeout(1500), redirect: 'error' });
        if (!res.ok) return null;
        const body = await res.json();
        const rows = body.models || body.data || [];
        const models = rows.sort((a, b) => (b.size || 0) - (a.size || 0)).map((m) => m.name || m.id).filter(Boolean);
        return models.length ? { path: def.base_url, version: `${models.length} model${models.length === 1 ? '' : 's'}`, models } : null;
      } catch { return null; }
    },
    create: (session, io, cfg) => new LocalRun(def, session, io, cfg),
  };
}
