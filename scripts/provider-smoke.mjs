#!/usr/bin/env node
// Runs real agents to a completed turn through a throwaway host on this machine.
// Usage: node scripts/provider-smoke.mjs [--edit] [agent ...]
// With no names it runs every agent the host finds, except the mock.
// Each agent gets a fresh session in "ask" mode on a scratch git folder holding greet.py,
// and is asked what greet("Ada") returns. Each approval request is allowed once.
// With --edit the agent is asked to change "Hello" to "Hi" instead. It passes only if the file
// is unchanged until an approval is answered, an edit approval shows the new text, and the
// file holds the change at the end.
// Only reads, edits (with --edit) and single read-only commands (cat, head, tail, nl, wc, ls, pwd,
// sed -n, grep, rg) are allowed, and only when every path they name lies inside the scratch
// folder. Anything else is denied and counted: a real agent brings its own user settings, rules
// and hooks, and may wander off the task.
// Prints one line per agent. Exits 0 only if every agent passed.
// The host listens on 127.0.0.1 only, uses a temporary home, and is stopped at the end.
// CORTEX_SMOKE_CONFIG=<file> copies that host config.json into the temporary home, for example
// to pass {"agents":{"codex":{"args":["--disable","hooks"]}}} past local Codex hooks.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const QUESTION = 'Read greet.py in this folder and answer in one sentence: what does greet("Ada") return? Do not edit anything.';
const EDIT = 'In greet.py in this folder, change the greeting word from "Hello" to "Hi". Change nothing else.';
const args = process.argv.slice(2);
const editing = args.includes('--edit');
const wanted = args.filter((a) => a !== '--edit');
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'host', 'src', 'cli.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

const root = mkdtempSync(join(tmpdir(), 'cortex-provider-smoke-'));
const home = join(root, 'home');
const work = join(root, 'work');
mkdirSync(home); mkdirSync(work);
if (process.env.CORTEX_SMOKE_CONFIG) writeFileSync(join(home, 'config.json'), readFileSync(process.env.CORTEX_SMOKE_CONFIG));
writeFileSync(join(work, 'greet.py'), 'def greet(name):\n    return "Hello " + name\n');
const roots = [work, realpathSync(work)];
const PATH_KEYS = new Set(['path', 'file_path', 'filePath', 'abs_path', 'target_file', 'paths', 'changes', 'locations']);
// Every path the request names, found under the usual keys at any depth.
function pathsIn(v, key = '', out = []) {
  if (typeof v === 'string') { if (PATH_KEYS.has(key)) out.push(v); }
  else if (Array.isArray(v)) v.forEach((x) => pathsIn(x, key, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) pathsIn(x, PATH_KEYS.has(key) && k !== 'kind' ? 'path' : k, out);
  return out;
}
const inside = (p) => roots.some((r) => { const a = resolve(r, p); return a === r || a.startsWith(r + sep); });
const VIEWER = /^(?:cat|head|tail|nl|wc|ls|pwd|sed -n|grep|rg)(?:\s|$)/;
// A command is a plain read: one viewer, no shell syntax, no in-place or preprocessor flags,
// every path-looking word inside the folder, run from inside the folder.
function plainRead(input) {
  let cmd = input?.command;
  if (Array.isArray(cmd)) cmd = cmd.length === 3 && /(?:^|\/)(?:ba|z)?sh$/.test(cmd[0]) && /^-l?c$/.test(cmd[1]) ? cmd[2] : cmd.join(' ');
  if (typeof cmd !== 'string') return false;
  cmd = cmd.trim().replace(/^(?:\/bin\/)?(?:ba|z)?sh -l?c /, '').replace(/^'([^']*)'$/, '$1').replace(/^"([^"]*)"$/, '$1').trim();
  if (/[;&|<>`$\\\n(){}]|\.\./.test(cmd) || !VIEWER.test(cmd)) return false;
  const words = cmd.split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, ''));
  if (words.some((w) => /^(?:-i|--in-place|--pre)/.test(w) || w.startsWith('~'))) return false;
  if (words[0] === 'sed' && !/^\d+(?:,\d+)?p$/.test(words[2] || '')) return false; // print lines only: no w, no e
  if (input.cwd && !inside(input.cwd)) return false;
  return words.every((w) => !w.startsWith('/') || inside(w));
}
function allowable(p) {
  if (p.kind === 'execute') return plainRead(p.input);
  if (p.kind !== 'read' && !(editing && p.kind === 'edit')) return false;
  const paths = pathsIn(p.input);
  return (p.kind === 'read' || paths.length > 0) && paths.every(inside); // an edit must say where
}
const git = (...a) => execFileSync('git', a, { cwd: work, stdio: 'ignore' });
git('init', '-q');
git('add', 'greet.py');
git('-c', 'user.name=smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-q', '-m', 'greet');

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const host = spawn(process.execPath, [CLI, 'serve', '--port', String(port)], {
  env: { ...process.env, CORTEX_HOST_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'],
});
let hostErr = '';
host.stderr.on('data', (d) => { hostErr = (hostErr + d).slice(-2000); });

let token = '';
async function api(method, path, body) {
  const res = await fetch(base + path, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error?.message || `HTTP ${res.status}`), { data });
  return data;
}

async function runOne(agent) {
  const t0 = Date.now();
  const file = join(work, 'greet.py');
  const original = readFileSync(file, 'utf8');
  let early = false, shown = false, asked = 0, denied = 0;
  const deniedTitles = [];
  const s = await api('POST', '/v1/sessions', {
    agent: agent.id, cwd: work, mode: 'ask', prompt: editing ? EDIT : QUESTION,
    model: agent.needs_model ? agent.models[0] : undefined,
  });
  let after = 0, w = {};
  const allowed = new Set();
  // Wait up to five minutes in all, answering each approval request once.
  while (Date.now() - t0 < 300_000) {
    w = await api('GET', `/v1/sessions/${s.id}/wait?timeout_s=60&after=${after}`);
    after = w.next_after ?? after;
    if (w.reason === 'timeout') continue;
    if (w.reason !== 'permission_requested') break;
    for (const p of w.pending_permissions || []) {
      if (allowed.has(p.id)) continue;
      allowed.add(p.id);
      asked++;
      if (asked === 1) early = readFileSync(file, 'utf8') !== original; // changed before the first answer
      if (p.kind === 'edit' && /Hi\b/.test(JSON.stringify(p.input ?? ''))) shown = true;
      const ok = allowable(p);
      if (!ok) { denied++; deniedTitles.push(String(p.title || p.kind).slice(0, 80)); }
      await api('POST', `/v1/permissions/${p.id}`, { decision: ok ? 'allow' : 'deny' });
    }
  }
  const answer = String(w.last_message || '').replace(/\s+/g, ' ').trim();
  const err = w.session?.last_error || w.error;
  const changed = /return "Hi " \+ name/.test(readFileSync(file, 'utf8'));
  if (!asked && readFileSync(file, 'utf8') !== original) early = true; // changed with no approval at all
  let ok = w.reason === 'turn_completed' && /Hello Ada/.test(answer);
  let note = '';
  if (editing) {
    ok = w.reason === 'turn_completed' && !early && shown && changed;
    note = ` approvals: ${asked} (denied ${denied}${denied ? `: ${deniedTitles.slice(0, 3).join(' | ')}` : ''}), edit shown: ${shown ? 'yes' : 'no'}, changed before approval: ${early ? 'YES' : 'no'}, file changed: ${changed ? 'yes' : 'no'}`;
    execFileSync('git', ['checkout', '-q', '--', 'greet.py'], { cwd: work });
  }
  let tail = '';
  if (!ok) {
    const { events = [] } = await api('GET', `/v1/sessions/${s.id}/events`).catch(() => ({}));
    tail = events.slice(-12).map((e) => e.type).join(' ');
  }
  await api('DELETE', `/v1/sessions/${s.id}`).catch(() => {});
  return { ok, reason: w.reason, secs: Math.round((Date.now() - t0) / 1000), answer, err, tail, note };
}

let failed = false;
try {
  for (let i = 0; i < 100 && !token; i++) {
    try { token = readFileSync(join(home, 'token'), 'utf8').trim(); } catch { await sleep(100); }
  }
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/v1')).ok) break; } catch { /* not listening yet */ }
    await sleep(100);
  }
  if (!token) throw new Error(`host did not start: ${hostErr.trim() || 'no token file'}`);
  const { agents } = await api('GET', '/v1/agents?fresh=true');
  const pick = wanted.length
    ? wanted.map((id) => agents.find((a) => a.id === id) || { id, available: false })
    : agents.filter((a) => a.available && a.id !== 'mock');
  if (!pick.length) { console.log('no agents found on this machine'); failed = true; }
  for (const a of pick) {
    if (!a.available) { console.log(`${a.id.padEnd(12)} not available on this machine`); failed = true; continue; }
    try {
      const r = await runOne(a);
      if (!r.ok) failed = true;
      const what = r.ok ? 'completed' : (r.reason || 'no answer');
      const why = r.err ? ` [${r.err.code || ''}${r.err.code ? ': ' : ''}${String(r.err.message || r.err).slice(0, 160)}]` : '';
      console.log(`${a.id.padEnd(12)} ${what} in ${r.secs}s${why}${r.note} answer: ${r.answer.slice(0, 160) || '(none)'}`);
      if (r.tail) console.log(`${''.padEnd(12)} last events: ${r.tail}`);
    } catch (e) {
      failed = true;
      console.log(`${a.id.padEnd(12)} error: ${e.message}`);
    }
  }
} catch (e) {
  failed = true;
  console.log(`error: ${e.message}`);
} finally {
  host.kill();
  await new Promise((r) => (host.exitCode !== null ? r() : host.once('exit', r)));
  rmSync(root, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
