#!/usr/bin/env node
// Runs real agents through a temporary host on 127.0.0.1.
// Usage: node scripts/provider-smoke.mjs [--edit] [agent ...]
// With no names it runs every available agent except the mock. Each gets an ask-mode
// session in a fresh scratch git folder holding greet.py.
// The policy checks reported paths and literal viewer operands at approval time. Native
// programs still run with their own settings and filesystem access.
// In --edit, including Codex, a pass requires an effective one-time edit approval, unchanged file and
// parent metadata through the recorded answer, the exact replacement at completion,
// and no recorded skipped edit or command.
// CORTEX_SMOKE_CONFIG=<file> copies host configuration into the temporary home.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { editEvidence, smokeDecision } from './provider-smoke-policy.mjs';
import { prepareWork, withSmokeHome } from './provider-smoke-workspace.mjs';

const QUESTION = 'Read greet.py in this folder and answer in one sentence: what does greet("Ada") return? Do not edit anything.';
const EDIT = 'In greet.py in this folder, change the greeting word from "Hello" to "Hi". Change nothing else.';
const args = process.argv.slice(2);
const editing = args.includes('--edit');
const wanted = args.filter((a) => a !== '--edit');
const CLI = fileURLToPath(new URL('../packages/host/src/cli.js', import.meta.url));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function history(api, id, through) {
  let after = 0;
  const events = [];
  while (after < through) {
    const page = await api('GET', `/v1/sessions/${id}/events?after=${after}`);
    if (!page.events?.length) return null;
    for (const event of page.events) {
      if (event.seq !== after + 1) return null;
      after = event.seq;
      if (after <= through) events.push(event);
    }
  }
  return events;
}

async function runOne(agent, api, root) {
  const t0 = Date.now();
  const work = prepareWork(root);
  const evidence = editEvidence(work);
  const s = await api('POST', '/v1/sessions', {
    agent: agent.id, cwd: work.root, mode: 'ask', prompt: editing ? EDIT : QUESTION,
    model: agent.needs_model ? agent.models[0] : undefined,
  });
  const path = `/v1/sessions/${s.id}`;
  const answered = new Set();
  const denied = [];
  let after = 0, wait, cancel;
  try {
    while (Date.now() - t0 < 300_000 && !cancel) {
      wait = await api('GET', `${path}/wait?timeout_s=60&after=${after}`);
      after = wait.next_after ?? after;
      if (wait.reason === 'timeout') continue;
      if (wait.reason !== 'permission_requested') break;
      for (const p of wait.pending_permissions || []) {
        if (answered.has(p.id)) continue;
        const { decision, reason } = smokeDecision(work, editing, p);
        if (decision === 'cancel') {
          cancel = reason;
          await api('POST', `${path}/interrupt`);
          break;
        }
        evidence.beforeDecision(decision, p.kind);
        const resolved = await api('POST', `/v1/permissions/${p.id}`, { decision });
        answered.add(p.id);
        evidence.afterDecision(decision, p.kind, resolved);
        if (resolved.decision === 'deny') denied.push(String(p.title || p.kind).slice(0, 80));
      }
    }
    const answer = String(wait?.last_message || '').replace(/\s+/g, ' ').trim();
    const err = cancel ? { message: cancel } : wait?.session?.last_error;
    let ok = !cancel && wait?.reason === 'turn_completed' && /Hello Ada/.test(answer);
    let note = '';
    if (editing) {
      const events = await history(api, s.id, after);
      const proof = evidence.result(wait?.reason, events);
      ok = !cancel && proof.ok;
      note = ` approvals: ${answered.size} (denied ${denied.length}), edit approved: ${proof.approved ? 'yes' : 'no'}, pre-answer history verified: ${proof.verified ? 'yes' : 'NO'}, changed before approval: ${proof.early ? 'YES' : 'no'}, exact result: ${proof.exact ? 'yes' : 'no'}, skipped edits/commands: ${proof.skipped ?? 'unknown'}`;
    }
    if (denied.length) note += ` denied: ${denied.slice(0, 3).join(' | ')}`;
    return { ok, reason: cancel ? 'cancelled' : wait?.reason, secs: Math.round((Date.now() - t0) / 1000), answer, err, note };
  } finally {
    await api('DELETE', path).catch(() => {});
  }
}

async function main({ root, home, controller, watch }) {
  const { signal } = controller;
  const port = await freePort();
  signal.throwIfAborted();
  const base = `http://127.0.0.1:${port}`;
  const host = spawn(process.execPath, [CLI, 'serve', '--listen', '127.0.0.1', '--port', String(port)], {
    env: { ...process.env, CORTEX_HOST_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const child = watch(host);
  let hostErr = '';
  host.stderr.on('data', (d) => { hostErr = (hostErr + d).slice(-2000); });
  child.done.then(({ error, code, signal: exitSignal }) => {
    controller.abort(error || new Error(`Smoke host exited (${exitSignal ?? code}). ${hostErr.trim()}`));
  });

  let token = '';
  async function api(method, path, body) {
    const res = await fetch(base + path, {
      method, signal: AbortSignal.any([signal, AbortSignal.timeout(65_000)]),
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    return data;
  }

  let agents;
  for (let i = 0; i < 100; i++) {
    signal.throwIfAborted();
    try {
      token ||= readFileSync(join(home, 'token'), 'utf8').trim();
      ({ agents } = await api('GET', '/v1/agents?fresh=true'));
      break;
    } catch { await delay(100, undefined, { signal }).catch(() => signal.throwIfAborted()); }
  }
  if (!agents) throw new Error(`Host did not start: ${hostErr.trim() || 'no reply'}`);
  const pick = wanted.length
    ? wanted.map((id) => agents.find((a) => a.id === id) || { id, available: false })
    : agents.filter((a) => a.available && a.id !== 'mock');
  if (!pick.length) { console.log('no agents found on this machine'); return 1; }
  let failed = false;
  for (const agent of pick) {
    signal.throwIfAborted();
    const name = agent.id.padEnd(12);
    if (!agent.available) { console.log(`${name} not available on this machine`); failed = true; continue; }
    try {
      const r = await runOne(agent, api, root);
      if (!r.ok) failed = true;
      const why = r.err ? ` [${r.err.code ? r.err.code + ': ' : ''}${String(r.err.message).slice(0, 160)}]` : '';
      console.log(`${name} ${r.ok ? 'completed' : r.reason || 'no answer'} in ${r.secs}s${why}${r.note} answer: ${r.answer.slice(0, 160) || '(none)'}`);
    } catch (err) {
      signal.throwIfAborted();
      failed = true;
      console.log(`${name} error: ${err.message}`);
    }
  }
  return failed ? 1 : 0;
}

try { process.exitCode = await withSmokeHome(main); }
catch (err) { console.log(`error: ${err.message}`); process.exitCode = err.exitCode ?? 1; }
