#!/usr/bin/env node
// cortex-host: the command line. `serve` runs the host; every other command is a named
// operation sent to a running host, so a script or an agent can do anything the apps can.
import { OPS } from './ops.js';
import { callOp, hostHome, hostPort, baseUrl, readToken } from './client.js';
import { ApiError, VERSION } from './util.js';
import { qrMatrix, qrTerminal } from './qr.js';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flags = {}; const words = [];
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const equals = a.indexOf('=');
    const key = a.slice(2, equals < 0 ? undefined : equals).replace(/-/g, '_');
    const next = argv[i + 1];
    const value = equals >= 0 ? a.slice(equals + 1)
      : next === undefined || next.startsWith('--') ? true : (i++, next);
    flags[key] = key in flags ? [].concat(flags[key], value) : value;
  } else words.push(a);
}
const jsonFlag = flags.json === true;
const asJson = jsonFlag || !process.stdout.isTTY;
delete flags.json;
const print = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, asJson ? 0 : 2));
const fail = (err) => {
  const e = err.toJSON ? err.toJSON().error : { code: 'error', message: String(err.message || err) };
  if (asJson) console.error(JSON.stringify({ error: e })); else console.error(`error: ${e.message}${e.fix ? `\nfix:   ${e.fix}` : ''}`);
  process.exit(1);
};

const HELP = `cortex-host ${VERSION}: run coding agents on this machine and drive them from anywhere.

  cortex-host serve [--port 7717] [--listen 127.0.0.1] [--allow-host <name>]
  cortex-host url                     print the browser address with the owner token (CORTEX_HOST_URL, or 127.0.0.1 and CORTEX_HOST_PORT)
  cortex-host pair [--scopes read,approve] [--name LABEL]   create pairing links and a terminal QR
  cortex-host token                   print the host token
  cortex-host agents                  show detected agents and model lists
  cortex-host run <agent> <prompt>    start a session here and follow it [--cwd DIR] [--mode ask|edits|full] [--model M]
  cortex-host ls                      sessions on the host
  cortex-host approve <id> | deny <id> [--note TEXT]
  cortex-host call <operation> [--field value ...]   any operation, answered as JSON
  cortex-host ops                     list the operations
  cortex-host mcp                     serve the operations as MCP tools on stdio

From a checkout, use node packages/host/src/cli.js in place of cortex-host. After the package bin is on PATH, the name cortex-host is that file.
Output is JSON for structured values when piped or with --json. The pair command prints links and a QR unless given --json. Agents: read ${baseUrl()}/llms.txt.`;

function approvalReview({ id, title, cwd, input, decisions }) {
  const choices = decisions ?? ['allow', 'allow_session', 'deny'];
  const answers = {
    allow: 'cortex-host approve ' + id,
    allow_session: 'cortex-host approve ' + id + ' --session',
    deny: 'cortex-host deny ' + id,
  };
  const instructions = choices.map((choice) => answers[choice]).filter(Boolean);
  return '\n  Approval request\n' + JSON.stringify({ title, cwd, input }, null, 2)
    + (instructions.length ? '\n  ' + instructions.join('\n  ') : '');
}

async function follow(id, after = 0) {
  for (;;) {
    const r = await callOp('sessions.wait', { id, after, timeout_s: 300 });
    for (const ev of r.events) {
      if (ev.type === 'message.completed') print(asJson ? ev : `\n${ev.data.text}`);
      else if (ev.type === 'tool.started') print(asJson ? ev : '  > ' + JSON.stringify(String(ev.data.title ?? '')).slice(1, -1));
      else if (ev.type === 'permission.requested') print(asJson ? ev : approvalReview(ev.data));
      else if (ev.type === 'turn.failed') print(asJson ? ev : `\nfailed: ${ev.data.message}\nfix:    ${ev.data.fix}`);
    }
    after = r.next_after;
    if (r.reason === 'turn_completed' || r.reason === 'turn_failed' || r.reason === 'idle' || r.reason === 'closed') return r;
    if (r.reason === 'permission_requested') { await new Promise((ok) => setTimeout(ok, 1500)); }
  }
}

try {
  switch (cmd) {
    case 'serve': {
      const { createHost } = await import('./server.js');
      const port = hostPort(flags.port);
      const listen = flags.listen || '127.0.0.1';
      const host = createHost({ home: hostHome(), port, listen, allowHosts: [].concat(flags.allow_host || []) });
      host.server.listen(port, listen, () => {
        console.log(`cortex-host ${VERSION} on http://${listen}:${port}`);
        console.log(`open:   http://${listen === '0.0.0.0' ? '127.0.0.1' : listen}:${port}/#token=${host.token}`);
        console.log(`agents: http://${listen === '0.0.0.0' ? '127.0.0.1' : listen}:${port}/llms.txt`);
        if (listen !== '127.0.0.1') console.log('note:   this address can be reachable from other machines. The owner token or a device token with control can start agents here. Approve can allow requested agent actions.');
      });
      let stopping = false;
      const stop = async () => {
        if (stopping) return;
        stopping = true;
        host.server.close();
        host.server.closeAllConnections();
        const gitStopped = host.hub.shutdown();
        // Let child close handlers and their kill timers run before the final shutdown deadline.
        const terminalsStopped = host.terminals.shutdown();
        setTimeout(async () => { await Promise.all([terminalsStopped, gitStopped]); process.exit(0); }, 3000).unref();
      };
      process.on('SIGINT', stop); process.on('SIGTERM', stop); process.on('SIGHUP', stop);
      break;
    }
    case 'mcp': { const { serveMcp } = await import('./mcp.js'); serveMcp(); break; }
    case 'token': print(readToken()); break;
    case 'pair': {
      const pairing = await callOp('devices.pair', flags);
      if (jsonFlag) { print(pairing); break; }
      const qr = qrTerminal(qrMatrix(pairing.phone_url));
      print(pairing.phone_url);
      print(pairing.browser_url);
      print(process.stdout.isTTY ? qr.split('\n').map((line) => `\x1b[30;47m${line}\x1b[0m`).join('\n') : qr);
      break;
    }
    case 'url': print(`${baseUrl(hostPort())}/#token=${readToken()}`); break;
    case 'ops': print(asJson ? OPS.map(({ name, method, path, summary }) => ({ name, method, path, summary })) : OPS.map((o) => `${o.name.padEnd(20)} ${o.method.padEnd(6)} ${o.path.padEnd(30)} ${o.summary}`).join('\n')); break;
    case 'call': {
      const op = OPS.find(({ name }) => name === words[0]);
      for (const [field, rule] of Object.entries(op?.input || {})) {
        if (typeof flags[field] !== 'string') continue;
        if (rule.type === 'array' && rule.strict) { flags[field] = [flags[field]]; continue; }
        const kind = rule.type === 'object' ? 'object'
          : rule.type === 'array' && (rule.items?.type === 'object' || flags[field].trimStart().startsWith('[')) ? 'array' : null;
        if (!kind) continue;
        try { flags[field] = JSON.parse(flags[field]); }
        catch { throw new ApiError(400, 'bad_field', `"${field}" must be a JSON ${kind}.`, `Pass --${field} quoted as JSON.`, field); }
      }
      print(await callOp(words[0], flags));
      break;
    }
    case 'agents': {
      const { agents } = await callOp('agents.list', flags);
      print(asJson ? { agents } : agents.map((a) => `${a.available ? 'detected   ' : 'unavailable'} ${a.id.padEnd(12)} ${a.label.padEnd(26)} ${a.runs.padEnd(9)} ${a.version || ''}${a.models.length ? `  [${a.models.join(', ')}]` : ''}`).join('\n'));
      break;
    }
    case 'ls': {
      const { sessions } = await callOp('sessions.list', flags);
      print(asJson ? { sessions } : sessions.map((s) => `${s.id}  ${s.state.padEnd(8)} ${s.agent.padEnd(10)} ${s.title}`).join('\n') || 'No sessions yet. Start one: cortex-host run <agent> "<prompt>"');
      break;
    }
    case 'run': {
      const [agent, ...rest] = words;
      const s = await callOp('sessions.create', { agent, prompt: rest.join(' '), cwd: flags.cwd || process.cwd(), mode: flags.mode, model: flags.model });
      if (!asJson) console.log(`session ${s.id} (${s.agent_label}, mode ${s.mode}) in ${s.cwd}`);
      const r = await follow(s.id);
      if (asJson) print({ session: r.session, last_message: r.last_message });
      break;
    }
    case 'approve': case 'deny': print(await callOp('permissions.decide', { id: words[0], decision: cmd === 'approve' ? (flags.session ? 'allow_session' : 'allow') : 'deny', note: flags.note })); break;
    case undefined: case 'help': case '--help': case '-h': print(HELP); break;
    case '--version': case '-v': print(VERSION); break;
    default: {
      const e = new Error(`Unknown command "${cmd}".`); e.toJSON = () => ({ error: { code: 'unknown_command', message: e.message, fix: 'Run `cortex-host help`.' } }); throw e;
    }
  }
} catch (err) { fail(err); }
