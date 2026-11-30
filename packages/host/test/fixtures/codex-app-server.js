#!/usr/bin/env node
// A stand-in for both Codex CLI transports. Only an accepted patch changes the test folder.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { onLines } from '../../src/util.js';

const args = process.argv.slice(2);
const trace = (value) => {
  if (process.env.CORTEX_CODEX_FIXTURE_TRACE) appendFileSync(process.env.CORTEX_CODEX_FIXTURE_TRACE, JSON.stringify(value) + '\n');
};
const send = (value) => console.log(JSON.stringify(value));

if (args[0] === '--version') {
  console.log('codex-cli 0.172.0-fixture');
} else if (args[0] === 'app-server' && args[1] === '--help') {
  trace({ probe: 'app-server' });
  const marker = process.env.CORTEX_CODEX_FIXTURE_PROBE_MARKER;
  if (marker && !existsSync(marker)) {
    console.error('temporary help failure');
    process.exitCode = 1;
  } else if (process.env.CORTEX_CODEX_FIXTURE_LEGACY === '1') {
    console.error('error: unrecognized subcommand app-server');
    process.exitCode = 2;
  } else {
    console.log('Usage: codex app-server [OPTIONS]');
    console.log('      --listen <URL>');
  }
} else if (args[0] === 'exec') {
  trace({ exec: args });
  assert.ok(args.includes('--json'));
  send({ type: 'thread.started', thread_id: 'legacy-thread' });
  send({ type: 'item.completed', item: { type: 'agent_message', text: 'Legacy reply' } });
  send({ type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 3 } });
} else if (args[0] === 'app-server') {
  assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
  serve();
} else {
  process.exitCode = 2;
}

function serve() {
  trace({ pid: process.pid });
  if (process.env.CORTEX_CODEX_FIXTURE_RESIST_TERM === '1') {
    process.on('SIGTERM', () => {});
    // Keep the child alive after the host closes stdin.
    setInterval(() => {}, 1000);
  }
  const threadId = 'fixture-thread';
  const sandboxTypes = { ask: 'readOnly', edits: 'workspaceWrite', full: 'dangerFullAccess' };
  let turnId, mode, initialized = false, turn = 0, nextId = 1;
  const requests = new Map();
  const notify = (method, params) => send({ method, params: { threadId, ...params } });
  const reply = (id, result) => send({ id, result });
  const itemEvent = (method, item) => notify(method, { turnId, item });
  const done = (status, text) => {
    if (text) itemEvent('item/completed', { id: 'reply', type: 'agentMessage', text });
    const tokens = (inputTokens, outputTokens) => ({ inputTokens, outputTokens });
    notify('thread/tokenUsage/updated', { turnId, tokenUsage: { total: tokens(7, 3), last: tokens(7, 3) } });
    notify('thread/tokenUsage/updated', { turnId, tokenUsage: { total: tokens(9, 4), last: tokens(2, 1) } });
    notify('turn/completed', { turn: { id: turnId, status } });
  };
  const request = (method, params, callback) => {
    const id = `approval-${nextId++}`;
    requests.set(id, callback);
    send({ id, method, params: { threadId, turnId, ...params } });
    return id;
  };
  function command(options = {}) {
    const { kind = 'command', cwd = process.cwd(), command = 'printf fixture', ...approval } = options;
    const item = { id: 'command', type: 'commandExecution', command, cwd, status: 'inProgress' };
    itemEvent('item/started', item);
    request('item/commandExecution/requestApproval', { kind, itemId: item.id, command, cwd, ...approval }, (result) => {
      if (result.decision === 'cancel') return;
      const accepted = ['accept', 'acceptForSession'].includes(result.decision);
      itemEvent('item/completed', { ...item, status: accepted ? 'completed' : 'declined', aggregatedOutput: accepted ? 'fixture' : '', exitCode: accepted ? 0 : null });
      done('completed', accepted ? 'Command accepted' : 'Command declined');
    });
  }
  function patch({ then, native = false, unsafe, update = false, change = {}, stale, resolved, swapAfterReply }) {
    const paths = { outside: '../outside.txt', symlink: 'escape/test.txt', metadata: '.git/config' };
    const kind = unsafe === 'move' ? { type: 'update', move_path: '../outside.txt' } : { type: 'add' };
    const item = {
      id: 'patch', type: 'fileChange', status: 'inProgress',
      changes: [{ path: paths[unsafe] || 'edited.txt', kind, diff: 'fixture edit\n', ...change }],
    };
    const apply = (result) => {
      if (result.decision === 'cancel') return;
      const accepted = ['accept', 'acceptForSession'].includes(result.decision);
      if (accepted) {
        const target = join(process.cwd(), item.changes[0].path);
        if (swapAfterReply) {
          rmdirSync(dirname(target));
          symlinkSync(dirname(process.cwd()), dirname(target), 'dir');
        }
        writeFileSync(target, item.changes[0].diff);
      }
      itemEvent('item/completed', { ...item, status: accepted ? 'completed' : 'declined' });
      if (then) then();
      else done('completed', accepted ? 'Patch accepted' : 'Patch declined');
    };
    itemEvent('item/started', update ? { ...item, changes: [] } : item);
    if (update) notify('item/fileChange/patchUpdated', { turnId, itemId: item.id, changes: item.changes });
    if (native) apply({ decision: 'accept' });
    else {
      const id = request('item/fileChange/requestApproval', {
        itemId: unsafe === 'missing' ? 'unknown-patch' : item.id,
        grantRoot: unsafe === 'grant' ? '/' : null,
        reason: unsafe === 'escalated' ? 'Requires extra write access' : null,
      }, apply);
      if (stale) notify('item/fileChange/patchUpdated', {
        turnId, itemId: item.id, changes: [{ ...item.changes[0], diff: 'different edit\n' }],
      });
      if (resolved) {
        const withdraw = setInterval(() => {
          if (!existsSync(resolved)) return;
          clearInterval(withdraw);
          requests.delete(id);
          notify('serverRequest/resolved', { requestId: id });
          done('completed', 'Request withdrawn');
        }, 10);
        withdraw.unref();
      }
    }
  }
  onLines(process.stdin, (line) => {
    const msg = JSON.parse(line);
    trace(msg);
    const p = msg.params;
    switch (msg.method) {
      case 'initialize':
        assert.equal(p.clientInfo.name, 'cortex-host');
        reply(msg.id, { userAgent: 'codex-fixture' });
        break;
      case 'initialized':
        initialized = true;
        break;
      case 'thread/start':
      case 'thread/resume':
        assert.ok(initialized);
        if (msg.method === 'thread/resume') assert.equal(p.threadId, threadId);
        assert.equal(p.cwd, process.cwd());
        assert.equal(p.approvalsReviewer, 'user');
        mode = ({ 'read-only': 'ask', 'workspace-write': 'edits', 'danger-full-access': 'full' })[p.sandbox];
        assert.ok(mode);
        assert.equal(p.approvalPolicy, mode === 'full' ? 'never' : 'untrusted');
        const sandbox = { type: sandboxTypes[mode] };
        if (mode !== 'full') sandbox.networkAccess = false;
        if (mode === 'edits') Object.assign(sandbox, { writableRoots: [], excludeTmpdirEnvVar: true, excludeSlashTmp: true });
        const override = JSON.parse(process.env.CORTEX_CODEX_FIXTURE_POLICY || '{}');
        const { sandbox: sandboxOverride, ...settings } = override;
        reply(msg.id, {
          thread: { id: threadId }, model: p.model || 'fixture-model', cwd: p.cwd,
          approvalPolicy: p.approvalPolicy, ...settings,
          approvalsReviewer: settings.approvalsReviewer === null ? undefined : (settings.approvalsReviewer ?? 'user'),
          sandbox: { ...sandbox, ...sandboxOverride },
        });
        break;
      case 'turn/start': {
        assert.equal(p.threadId, threadId);
        assert.equal(p.sandboxPolicy.type, sandboxTypes[mode]);
        assert.equal(p.approvalsReviewer, 'user');
        assert.equal(p.approvalPolicy, mode === 'full' ? 'never' : 'untrusted');
        const [input] = p.input;
        assert.equal(input.type, 'text');
        assert.deepEqual(input.text_elements, []);
        turnId = `turn-${++turn}`;
        const started = { id: turnId, status: 'inProgress' };
        notify('turn/started', { turn: started });
        reply(msg.id, { turn: started });
        if (input.text === 'just reply') done('completed', 'Resumed');
        else if (input.text === 'command') command();
        else if (input.text === 'edit then command') patch({ then: command });
        else if (input.text === 'native edit then command') patch({ native: true, then: command });
        else if (input.text === 'native edit') patch({ native: true });
        else if (input.text.startsWith('fixture patch ')) patch(JSON.parse(input.text.slice(14)));
        else if (input.text.startsWith('fixture command ')) command(JSON.parse(input.text.slice(16)));
        else if (input.text === 'fixture permissions') request('item/permissions/requestApproval', {
          itemId: 'permissions', cwd: realpathSync(process.cwd()), reason: 'Ask for additional network permissions',
          permissions: { network: { enabled: true }, fileSystem: null },
        }, () => done('completed', 'Permission request answered'));
        else if (input.text === 'patch updated') patch({ update: true });
        else if (input.text.startsWith('unsafe ')) patch({ unsafe: input.text.slice(7) });
        else patch({});
        break;
      }
      case 'turn/interrupt':
        assert.deepEqual(p, { threadId, turnId });
        reply(msg.id, {});
        done('interrupted');
        break;
      default:
        if (!requests.has(msg.id)) throw new Error(`Unexpected request: ${line}`);
        const callback = requests.get(msg.id);
        requests.delete(msg.id);
        callback(msg.result);
    }
  });
}
