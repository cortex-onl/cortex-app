#!/usr/bin/env node
// A stand-in Agent Client Protocol agent for tests. It starts in an auto-approve mode ("yolo"),
// edits greet.py on each prompt, and asks first only when FAKE_ACP_ASK=1.
// FAKE_ACP_TRACE names a file that receives one JSON line per request the host sends.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

if (process.argv.includes('--version')) { console.log('fake-acp 1.0.0'); process.exit(0); }
const trace = (m) => { if (process.env.FAKE_ACP_TRACE) appendFileSync(process.env.FAKE_ACP_TRACE, JSON.stringify(m) + '\n'); };
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const waiting = new Map();
let cwd = process.cwd(), mode = 'yolo', nextId = 100;
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ id, method, params }); });
const update = (sessionUpdate) => send({ method: 'session/update', params: { sessionId: 's1', update: sessionUpdate } });

async function prompt() {
  const file = join(cwd, 'greet.py');
  const oldText = readFileSync(file, 'utf8');
  const newText = oldText.replace('"Hello "', '"Hi "');
  const toolCall = { toolCallId: 't1', title: 'Edit greet.py', kind: 'edit' };
  update({ sessionUpdate: 'tool_call', ...toolCall, status: 'pending', rawInput: { path: file }, content: [{ type: 'diff', path: file, oldText, newText }] });
  let allowed = true;
  if (process.env.FAKE_ACP_ASK === '1' && mode !== 'yolo') {
    const res = await ask('session/request_permission', { sessionId: 's1', toolCall, options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] });
    allowed = res?.outcome?.optionId === 'allow';
  }
  if (allowed) writeFileSync(file, newText);
  update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: allowed ? 'completed' : 'failed' });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? 'Changed it.' : 'Not changed.' } });
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (!m.method) { waiting.get(m.id)?.(m.result); waiting.delete(m.id); return; }
  trace({ method: m.method, params: m.params });
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] } });
  else if (m.method === 'session/new') {
    cwd = m.params.cwd;
    send({ id: m.id, result: { sessionId: 's1', modes: { currentModeId: mode, availableModes: [
      { id: 'default', name: 'Default' }, { id: 'autoEdit', name: 'Auto Edit' }, { id: 'yolo', name: 'YOLO' }] } } });
  } else if (m.method === 'session/set_mode') { mode = m.params.modeId; send({ id: m.id, result: {} }); }
  else if (m.method === 'session/prompt') { await prompt(); send({ id: m.id, result: { stopReason: 'end_turn' } }); }
  else send({ id: m.id, error: { code: -32601, message: 'unsupported' } });
});
