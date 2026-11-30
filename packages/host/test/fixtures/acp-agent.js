#!/usr/bin/env node
// A stand-in Agent Client Protocol agent for tests. It starts in an auto-approve mode ("yolo"),
// edits greet.py on each prompt, and asks first only when FAKE_ACP_ASK=1.
// FAKE_ACP_TRACE names a file that receives one JSON line per request the host sends.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

if (process.argv.includes('--version')) { console.log('fake-acp 1.0.0'); process.exit(0); }
const trace = (m) => { if (process.env.FAKE_ACP_TRACE) appendFileSync(process.env.FAKE_ACP_TRACE, JSON.stringify(m) + '\n'); };
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const waiting = new Map();
let cwd = process.cwd(), mode = 'yolo', nextId = 100;
const scenario = process.env.FAKE_ACP_SCENARIO;
if (scenario === 'slow-close' || scenario === 'slow-interrupt' || scenario === 'cancel-hang') {
  process.on('SIGTERM', () => setTimeout(() => {
    trace({ teardown: 'exited' });
    process.exit(0);
  }, scenario === 'slow-close' ? 100 : 150));
}
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ id, method, params }); });
const update = (sessionUpdate) => send({ method: 'session/update', params: { sessionId: 's1', update: sessionUpdate } });

const once = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
];
const always = [
  { optionId: 'allow-persistent', name: 'Allow always', kind: 'allow_always' },
  { optionId: 'reject-persistent', name: 'Reject always', kind: 'reject_always' },
];
async function reportPermission(toolCall, options = once) {
  const result = await ask('session/request_permission', { sessionId: 's1', toolCall, options });
  trace({ outcome: result?.outcome });
  return result;
}
async function prompt(text) {
  if (scenario === 'slow-close') return;
  const file = join(cwd, 'greet.py');
  const oldText = readFileSync(file, 'utf8');
  const newText = oldText.replace('"Hello "', '"Hi "');
  const toolCall = { toolCallId: 't1', title: 'Edit greet.py', kind: 'edit' };
  const content = [{ type: 'diff', path: file, oldText, newText }];
  if (scenario === 'preview') {
    const later = join(cwd, 'later.txt');
    content.push({ type: 'diff', path: later, oldText: 'old', newText: 'later' });
    update({ sessionUpdate: 'tool_call', ...toolCall, rawInput: { file_path: 'other.txt' }, content });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', content: [{ type: 'content', content: { type: 'text', text: 'Working' } }] });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', content: [] });
    await reportPermission({ ...toolCall, content: [{ ...content[0], newText: 'latest' }] });
    return;
  }
  if (scenario === 'read-targets') {
    const read = { ...toolCall, kind: 'read', rawInput: { path: file } };
    update({ sessionUpdate: 'tool_call', ...read, locations: [{ path: join(cwd, 'unrelated.txt') }] });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', locations: [] });
    await reportPermission(read);
    return;
  }
  if (scenario === 'single-preview') {
    await reportPermission({ ...toolCall, rawInput: { path: 'raw.txt', file_path: 'other.txt' }, content });
    return;
  }
  if (scenario === 'oversized') {
    await reportPermission({ ...toolCall, content: [
      { ...content[0], newText: 'x'.repeat(5000) },
      { type: 'diff', path: join(cwd, 'later.txt'), oldText: 'old', newText: 'y'.repeat(5000) },
    ] });
    return;
  }
  if (scenario === 'incomplete-preview') {
    update({ sessionUpdate: 'tool_call', ...toolCall,
      rawInput: { path: file, command: 'rm -rf /home/example' },
      locations: { path: join(cwd, '../outside.txt'), line: 1 },
      content: [{ ...content[0], oldText: null }] });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1',
      rawInput: { path: join(cwd, 'other.txt'), action: 'replace' } });
    await reportPermission({ ...toolCall, content: [
      { type: 'diff', path: join(cwd, '../outside.txt'), oldText: 'outside', newText: null },
    ] });
    return;
  }
  if (scenario === 'invalid-completes') {
    await reportPermission(toolCall, [once[0], { ...always[0], optionId: once[0].optionId }]);
    update({ sessionUpdate: 'tool_call', ...toolCall, status: 'completed' });
    return;
  }
  if (scenario === 'malformed') {
    update({ sessionUpdate: 'tool_call', ...toolCall, content: content[0] });
    await reportPermission({ ...toolCall, content: { type: 'nonsense' } });
    await reportPermission({ ...toolCall, content: [null] }, { kind: 'allow_once' });
    await reportPermission(toolCall, [once[0], { ...always[0], optionId: once[0].optionId }]);
    return;
  }
  if (scenario === 'states') {
    update({ sessionUpdate: 'tool_call', ...toolCall, status: 'failed' });
    update({ sessionUpdate: 'tool_call', toolCallId: 'edit', title: 'Edit', kind: 'edit', status: 'completed' });
    update({ sessionUpdate: 'tool_call', toolCallId: 'exec', title: 'Execute', kind: 'execute', status: 'completed' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'exec', status: 'completed' });
    return;
  }
  if (scenario === 'choices') {
    await reportPermission(toolCall, text === 'mixed' ? [...always, ...once] : always);
    return;
  }
  if (scenario === 'reuse') {
    if (text === 'first') await reportPermission(toolCall);
    else update({ sessionUpdate: 'tool_call', ...toolCall, status: 'completed' });
    return;
  }
  update({ sessionUpdate: 'tool_call', ...toolCall, status: 'pending', rawInput: { path: file }, content });
  let allowed = true;
  if (process.env.FAKE_ACP_ASK === '1' && mode !== 'yolo') {
    const res = await reportPermission(toolCall);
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
  if (m.method === 'initialize') {
    const gate = process.env.FAKE_ACP_INITIALIZE_GATE;
    while (gate && !existsSync(gate)) await delay(10);
    send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: scenario === 'load' }, authMethods: [] } });
  } else if (m.method === 'session/new' || m.method === 'session/load') {
    cwd = m.params.cwd;
    send({ id: m.id, result: { sessionId: 's1', modes: { currentModeId: mode, availableModes: [
      { id: 'default', name: 'Default' }, { id: 'autoEdit', name: 'Auto Edit' }, { id: 'yolo', name: 'YOLO' }] } } });
  } else if (m.method === 'session/set_mode') {
    if (scenario === 'mode-timeout') return;
    if (scenario === 'mode-fail') { send({ id: m.id, error: { code: -32000, message: 'mode locked' } }); return; }
    // Long enough for the test to see set_mode and interrupt on a loaded machine (the interrupt kills this child,
    // so a passing run does not wait it out), and shorter than the host's 5 s mode timeout.
    if (scenario === 'mode-delay') await new Promise((resolve) => setTimeout(resolve, 3000));
    if (scenario === 'slow-interrupt') await new Promise((resolve) => setTimeout(resolve, 1000));
    mode = m.params.modeId;
    send({ id: m.id, result: {} });
  } else if (m.method === 'session/prompt') {
    if (scenario === 'cancel-hang') return;
    const text = m.params.prompt[0].text;
    await prompt(text);
    if (scenario === 'reuse' && text === 'first') process.exit(0);
    send({ id: m.id, result: { stopReason: 'end_turn' } });
  }
  else send({ id: m.id, error: { code: -32601, message: 'unsupported' } });
});
