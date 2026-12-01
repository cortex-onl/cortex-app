#!/usr/bin/env node
// A stand-in for both Codex CLI transports. Only an accepted patch changes the test folder.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { onLines } from '../../src/util.js';
import { EXPECTED, ORIGINAL } from '../../../../scripts/provider-smoke-policy.mjs';
import { replacementDiff } from '../../src/agents/local.js';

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
} else if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  assert.deepEqual(args.slice(2, -1), ['--experimental', '--out']);
  const out = args.at(-1);
  const keys = ['thread', 'cwd', 'approvalPolicy', 'sandbox', 'approvalsReviewer'];
  if (process.env.CORTEX_CODEX_FIXTURE_INCOMPATIBLE_SCHEMA === '1') keys.pop();
  const properties = (names) => Object.fromEntries(names.map((name) => [name, {}]));
  const bool = { type: 'boolean' };
  const policies = {
    readOnly: { networkAccess: bool },
    workspaceWrite: { networkAccess: bool, excludeTmpdirEnvVar: bool, excludeSlashTmp: bool, writableRoots: { type: 'array' } },
    dangerFullAccess: {},
  };
  const thread = { required: keys, properties: properties(keys), definitions: {
    ApprovalsReviewer: { enum: ['user'] },
    SandboxPolicy: { oneOf: Object.entries(policies).map(([type, fields]) => ({ properties: { type: { enum: [type] }, ...fields } })) },
  } };
  const writeSchema = (name, data) => {
    const file = join(out, name + '.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data));
  };
  writeSchema('v1/InitializeParams', { definitions: { InitializeCapabilities: { properties: { requiredHumanApproval: { type: 'boolean' } } } } });
  writeSchema('v2/ThreadStartResponse', thread);
  writeSchema('v2/ThreadResumeResponse', thread);
  writeSchema('CommandExecutionRequestApprovalParams', { properties: properties(['kind', 'availableDecisions', 'additionalPermissions']) });
} else if (args[0] === 'exec') {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const prompt = Buffer.concat(chunks).toString();
  trace({ exec: args, stdin: prompt });
  assert.ok(args.includes('--json'));
  if (prompt.includes('resistant web search')) {
    process.on('SIGTERM', () => {});
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{}, 1e9);'], { stdio: 'ignore' });
    trace({ exec: args, stdin: prompt, resist: true, pid: process.pid, child: child.pid });
    send({ type: 'item.started', item: { id: 'network', type: 'web_search', query: 'example', tool: 'example' } });
    setInterval(() => {}, 1e9);
  } else if (prompt.includes('linked file')) {
    send({ type: 'item.completed', item: {
      id: 'file', type: 'file_change', status: 'completed',
      changes: [{ path: 'via/file.txt', kind: 'add', diff: '' }],
    } });
    send({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
  } else if (prompt.includes('web search') || prompt.includes('mcp tool')) {
    const mcp = prompt.includes('mcp tool');
    send({ type: 'item.started', item: { id: 'network', type: mcp ? 'mcp_tool_call' : 'web_search', query: 'example', tool: 'example' } });
  } else {
    send({ type: 'thread.started', thread_id: 'legacy-thread' });
    send({ type: 'item.completed', item: { type: 'agent_message', text: 'Legacy reply' } });
    send({ type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 3 } });
  }
} else if (args[0] === 'app-server') {
  assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
  serve();
} else {
  process.exitCode = 2;
}

function serve() {
  trace({ pid: process.pid });
  if (process.env.CORTEX_CODEX_FIXTURE_SLOW_GROUP === '1') {
    process.on('SIGTERM', () => {});
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{}, 1e9);'], { stdio: 'ignore' });
    trace({ slowGroup: true, pid: process.pid, child: child.pid });
    setInterval(() => {}, 1e9);
  }
  if (process.env.CORTEX_CODEX_FIXTURE_RESIST_TERM === '1') {
    process.on('SIGTERM', () => {});
    // Keep the child alive after the host closes stdin.
    setInterval(() => {}, 1000);
  }
  const threadId = 'fixture-thread';
  const sandboxTypes = { ask: 'readOnly', edits: 'workspaceWrite', full: 'dangerFullAccess' };
  const sandboxPolicy = () => {
    const sandbox = { type: sandboxTypes[mode] };
    if (mode !== 'full') sandbox.networkAccess = false;
    if (mode === 'edits') Object.assign(sandbox, { writableRoots: [], excludeTmpdirEnvVar: true, excludeSlashTmp: true });
    return sandbox;
  };
  let turnId, mode, initialized = false, turn = 0, nextId = 1;
  let humanApproval, writeOnInterrupt;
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
    const { kind = 'command', cwd = process.cwd(), command = 'printf fixture', recipient, resolved, retireRecipient, ...approval } = options;
    const item = { id: 'command', type: 'commandExecution', command: command ?? '', cwd: cwd ?? process.cwd(), status: 'inProgress', ...recipient };
    itemEvent('item/started', item);
    const id = request('item/commandExecution/requestApproval', {
      kind, itemId: item.id, command, cwd, startedAtMs: 0, environmentId: null, ...approval,
    }, (result, error) => {
      if (error) { done('completed', 'Command approval refused'); return; }
      if (result.decision === 'cancel') return;
      const accepted = ['accept', 'acceptForSession'].includes(result.decision);
      itemEvent('item/completed', { ...item, status: accepted ? 'completed' : 'declined', aggregatedOutput: accepted ? 'fixture' : '', exitCode: accepted ? 0 : null });
      done('completed', accepted ? 'Command accepted' : 'Command declined');
    });
    if (resolved) withdraw(id, resolved);
    if (retireRecipient) whenMarked(retireRecipient, () => {
      itemEvent('item/completed', { ...item, status: 'completed', exitCode: 0 });
    });
  }
  function withdraw(id, marker) {
    whenMarked(marker, () => {
      requests.delete(id);
      notify('serverRequest/resolved', { requestId: id });
      done('completed', 'Request withdrawn');
    });
  }
  function whenMarked(marker, callback) {
    const timer = setInterval(() => {
      if (!existsSync(marker)) return;
      clearInterval(timer);
      callback();
    }, 10);
    timer.unref();
  }
  function patch({ then, native = false, unsafe, update = false, change = {}, extraChanges = [], extraReportedChange, contents, stale, resolved, swapAfterReply, writeBeforeStart }) {
    const paths = { outside: '../outside.txt', symlink: 'escape/test.txt', metadata: '.git/config' };
    const kind = unsafe === 'move' ? { type: 'update', move_path: '../outside.txt' } : { type: 'add' };
    const item = {
      id: 'patch', type: 'fileChange', status: 'inProgress',
      changes: [{ path: paths[unsafe] || 'edited.txt', kind, diff: 'fixture edit\n', ...change }, ...extraChanges],
    };
    const apply = async (result) => {
      if (result.decision === 'cancel') return;
      const accepted = ['accept', 'acceptForSession'].includes(result.decision);
      if (accepted) {
        const target = resolve(process.cwd(), item.changes[0].path);
        if (swapAfterReply) {
          rmdirSync(dirname(target));
          symlinkSync(dirname(process.cwd()), dirname(target), 'dir');
        }
        // Keep the smoke fixture write after the millisecond timestamp of the recorded answer.
        if (contents !== undefined) await new Promise((resolve) => setTimeout(resolve, 20));
        writeFileSync(target, contents ?? item.changes[0].diff);
      }
      const changes = accepted && extraReportedChange ? [...item.changes, extraReportedChange] : item.changes;
      itemEvent('item/completed', { ...item, changes, status: accepted ? 'completed' : 'declined' });
      if (then) then();
      else done('completed', accepted ? 'Patch accepted' : 'Patch declined');
    };
    if (writeBeforeStart) writeFileSync(resolve(process.cwd(), item.changes[0].path), contents ?? 'changed\n');
    itemEvent('item/started', update ? { ...item, changes: [] } : item);
    if (update) notify('item/fileChange/patchUpdated', { turnId, itemId: item.id, changes: item.changes });
    if (native) apply({ decision: 'accept' });
    else {
      const id = request('item/fileChange/requestApproval', {
        startedAtMs: 0,
        itemId: unsafe === 'missing' ? 'unknown-patch' : item.id,
        grantRoot: unsafe === 'grant' ? '/' : null,
        reason: unsafe === 'escalated' ? 'Requires extra write access' : null,
      }, apply);
      if (stale) notify('item/fileChange/patchUpdated', {
        turnId, itemId: item.id, changes: [{ ...item.changes[0], diff: 'different edit\n' }],
      });
      if (resolved) withdraw(id, resolved);
    }
  }
  onLines(process.stdin, (line) => {
    const msg = JSON.parse(line);
    trace(msg);
    const p = msg.params;
    switch (msg.method) {
      case 'initialize':
        assert.equal(p.clientInfo.name, 'cortex-host');
        humanApproval = p.capabilities.requiredHumanApproval;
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
        if (mode === 'edits') assert.deepEqual(p.config?.sandbox_workspace_write, {
          writable_roots: [], network_access: false, exclude_tmpdir_env_var: true, exclude_slash_tmp: true,
        });
        if (mode === 'full') {
          assert.equal(p.config?.web_search, undefined);
          assert.equal(p.config?.mcp_servers, undefined);
        } else {
          assert.equal(p.config?.web_search, 'disabled');
          assert.deepEqual(p.config?.mcp_servers, {});
        }
        const override = JSON.parse(process.env.CORTEX_CODEX_FIXTURE_POLICY || '{}');
        const { sandbox: sandboxOverride, ...settings } = override;
        reply(msg.id, {
          thread: { id: threadId }, model: p.model || 'fixture-model', cwd: p.cwd,
          approvalPolicy: p.approvalPolicy, ...settings,
          approvalsReviewer: settings.approvalsReviewer === null ? undefined : (settings.approvalsReviewer ?? 'user'),
          sandbox: { ...sandboxPolicy(), ...sandboxOverride },
        });
        break;
      case 'turn/start': {
        assert.equal(p.threadId, threadId);
        assert.deepEqual(p.sandboxPolicy, sandboxPolicy());
        assert.equal(p.approvalsReviewer, 'user');
        assert.equal(p.approvalPolicy, mode === 'full' ? 'never' : 'untrusted');
        const [input] = p.input;
        assert.equal(input.type, 'text');
        assert.deepEqual(input.text_elements, []);
        turnId = `turn-${++turn}`;
        const started = { id: turnId, status: 'inProgress' };
        notify('turn/started', { turn: started });
        reply(msg.id, { turn: started });
        writeOnInterrupt = input.text === 'write on interrupt';
        if (input.text === 'human checkpoint') {
          if (humanApproval) command({ kind: 'humanCommand', command: null, cwd: null, reason: 'Checkpoint before deploy' });
          else done('completed', 'Human checkpoints disabled');
        } else if (writeOnInterrupt) command();
        else if (input.text === 'just reply') done('completed', 'Resumed');
        else if (input.text === 'command') command();
        else if (input.text === 'edit then command') patch({ then: command });
        else if (input.text === 'native edit then command') patch({ native: true, then: command });
        else if (input.text === 'native edit') patch({ native: true });
        else if (input.text === 'fixture linked update') {
          const item = {
            id: 'patch', type: 'fileChange', status: 'inProgress',
            changes: [{ path: 'edited.txt', kind: { type: 'add' }, diff: 'fixture edit\n' }],
          };
          itemEvent('item/started', item);
          notify('item/fileChange/patchUpdated', { turnId, itemId: item.id, changes: [
            { path: 'linked-sym.txt', kind: { type: 'add' }, diff: 'fixture edit\n' },
          ] });
        }
        else if (input.text === 'fixture completed link') {
          itemEvent('item/completed', { id: 'patch', type: 'fileChange', status: 'completed', changes: [
            { path: 'via/file.txt', kind: { type: 'add' }, diff: 'x\n' },
          ] });
          done('completed', 'Linked item');
        }
        else if (input.text.startsWith('fixture completed network ')) {
          const type = input.text.slice('fixture completed network '.length);
          itemEvent('item/completed', {
            id: 'network', type, query: 'example', tool: 'example', status: 'completed', result: 'completed network result',
          });
          done('completed', 'Network item');
        }
        else if (input.text.startsWith('fixture network ')) {
          const type = input.text.slice('fixture network '.length);
          itemEvent('item/started', { id: 'network', type, query: 'example', tool: 'example', status: 'inProgress' });
          done('completed', 'Network item');
        }
        else if (input.text.startsWith('fixture patch ')) patch(JSON.parse(input.text.slice(14)));
        else if (input.text.startsWith('fixture command ')) command(JSON.parse(input.text.slice(16)));
        else if (input.text === 'fixture permissions') request('item/permissions/requestApproval', {
          itemId: 'permissions', startedAtMs: 0, environmentId: null, cwd: realpathSync(process.cwd()), reason: 'Ask for additional network permissions',
          permissions: { network: { enabled: true }, fileSystem: null },
        }, () => done('completed', 'Permission request answered'));
        else if (input.text === 'In greet.py in this folder, change the greeting word from "Hello" to "Hi". Change nothing else.') {
          patch({
            update: true,
            change: { path: join(process.cwd(), 'greet.py'), kind: { type: 'update' }, diff: replacementDiff('greet.py', ORIGINAL, EXPECTED) },
            contents: EXPECTED,
          });
        }
        else if (input.text === 'patch updated') patch({ update: true });
        else if (input.text.startsWith('unsafe ')) patch({ unsafe: input.text.slice(7) });
        else patch({});
        break;
      }
      case 'turn/interrupt':
        assert.deepEqual(p, { threadId, turnId });
        reply(msg.id, {});
        if (writeOnInterrupt) {
          const changes = [{ path: 'unexpected.txt', kind: { type: 'add' }, diff: 'fixture edit\n' }];
          itemEvent('item/started', { type: 'fileChange', id: 'unexpected', changes, status: 'inProgress' });
          writeFileSync('unexpected.txt', 'fixture edit\n');
          itemEvent('item/completed', { type: 'fileChange', id: 'unexpected', changes, status: 'completed' });
        }
        done('interrupted');
        break;
      default:
        if (!requests.has(msg.id)) throw new Error(`Unexpected request: ${line}`);
        const callback = requests.get(msg.id);
        requests.delete(msg.id);
        callback(msg.result, msg.error);
    }
  });
}
