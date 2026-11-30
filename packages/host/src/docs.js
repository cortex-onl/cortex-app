// Generated documents: llms.txt for agents and openapi.json for tools. Both are built from OPS.
import { OPS, isPairingClaim } from './ops.js';
import { VERSION } from './util.js';

const fields = (op) => Object.entries(op.input || {});

export const SITE_GUIDE = [
  ['C1', '> Cortex runs coding agents on the machine where your code lives.'],
  ['C2', '> A browser tab and an iPhone app can follow the same host.'],
  ['C17', 'Cortex is unreleased. There is no public install or clone command. If you already have the source, start with its README.'],
  ['C5', 'The [replay](/demo/) plays a recorded session. No agent runs and nothing is sent. If you press Deny the replay stops. That branch is not in the recording.'],
  ['C18', 'Read the running host’s /llms.txt for its operations. The site publishes a [copy of the host guide](/cortex-host.llms.txt) and [OpenAPI document](/openapi.json) generated from the same operations list.'],
  ['C14', 'Use HTTP for live event feeds. MCP and cortex-host call expose the request-and-reply operations.'],
  ['C170', 'When a session approval is requested, the host attempts to send an encrypted message containing only the message type, session ID and approval ID to the push service for each active Web Push subscription.'],
];

export function siteLlmsTxt() {
  return ['# Cortex', ...SITE_GUIDE.map(([, line]) => line), '[Main page](/) · [Markdown](/index.md)'].join('\n\n') + '\n';
}

export function llmsTxt(base = 'http://127.0.0.1:7717') {
  const lines = [];
  const p = (s = '') => lines.push(s);
  p('# cortex-host');
  p();
  p('> cortex-host runs supported coding agents where your code lives. It starts vendor CLIs with their existing login and can run a built-in tool loop against Ollama, LM Studio or a configured OpenAI-compatible server. Add another Agent Client Protocol agent in the config. MIT license.');
  p();
  p('This guide, the HTTP routes and OpenAPI use the same operations list.');
  p();
  p('## Connect');
  p();
  p(`- Base URL: \`${base}\` (the person may give you another).`);
  p('- Send `Authorization: Bearer <token>` for `/v1` calls. For `devices.claim`, omit that header and send the pairing code in a JSON body. The owner token, printed by `cortex-host token`, grants every scope. Device tokens grant the scopes returned at claim.');
  p('- Device pairing defaults to read and approve. Request git explicitly for Git writes and terminal explicitly for interactive shells and their live output.');
  p('- Refusals produced by this host are JSON with error.code, error.message and error.fix. A field error can also name the field. A relayed peer response can be non-JSON. JSON request bodies over 2 MB get a 413 refusal.');
  p('- On the host machine use `cortex-host call <operation> --field value` or MCP via `cortex-host mcp` for request-and-reply operations. Live event feeds are HTTP only.');
  p();
  p('## The loop');
  p();
  p('1. `agents.list` shows which CLIs passed detection and which models the servers listed. A turn can still fail if the CLI is signed out or the account cannot run it.');
  p('2. `sessions.create` with `agent`, `cwd` and `prompt`. Keep the returned `id`.');
  p('3. `sessions.wait` with that id. It returns for a finished or failed turn, a pending approval, an idle or closed session, or a timeout. Pass `next_after` as `after` in the next call.');
  p('4. If an approval is pending, tell the person what the agent wants to do (`pending_permissions[].input` and `pending_permissions[].cwd`) and send their answer with `permissions.decide`. Then wait again.');
  p('5. Read `last_message` for the answer. Use `sessions.changes` to check the git patch before reporting any edits. Its summary explains when the patch is incomplete.');
  p('6. Send a follow-up with `sessions.prompt`, or finish with `sessions.close`.');
  p();
  p('## Rules for agents');
  p();
  p('- The person decides approvals. Do not call `permissions.decide` with `allow` or `allow_session` unless the person told you to approve that action or that kind of action.');
  p('- Start in `ask` unless the person requested `edits` or `full`. The built-in model loop asks about edits and commands in `ask`. Claude Code asks about actions it would prompt for itself. The host skips prompts in `full` and for tools allowed for the session. Cortex relays supported Codex app-server approvals with complete previews. The Codex exec JSON fallback uses its sandbox without Cortex approval prompts.');
  p('- Use an agent the person named. If they named none, list the available ones and ask.');
  p('- Do not point a session at a folder the person did not mention.');
  p('- Tell the person which model server or vendor CLI you will use. Check the configured model server address before treating it as local.');
  p();
  p('## Operations');
  for (const op of OPS) {
    p();
    p(`### ${op.name}`);
    p();
    p(`\`${op.method} ${op.path}\` ${op.summary}`);
    p(isPairingClaim(op) ? 'Authentication: pairing code in the JSON body.' : `Required scope: \`${op.scope}\`.`);
    for (const [name, rule] of fields(op)) {
      const tags = [rule.type, rule.required ? 'required' : 'optional', rule.in === 'path' ? 'in the path' : null, rule.enum ? `one of ${rule.enum.join(' | ')}` : null, rule.default !== undefined ? `default ${Array.isArray(rule.default) ? JSON.stringify(rule.default) : rule.default}` : null].filter(Boolean).join(', ');
      p(`- \`${name}\` (${tags}): ${rule.description}`);
    }
  }
  p();
  p('## Example');
  p();
  p('```sh');
  p(`curl -s ${base}/v1/sessions -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \\`);
  p('  -d \'{"agent":"claude","cwd":"/path/to/project","prompt":"Explain what this project does in three sentences."}\'');
  p(`curl -s "${base}/v1/sessions/$ID/wait?timeout_s=120" -H "Authorization: Bearer $TOKEN"`);
  p('```');
  p();
  p('## Events');
  p();
  p('Stored events have `seq`, `ts`, `type` and `data`. The session event stream can also carry live `message.delta` and `thought.delta` events marked `ephemeral: true`. Those deltas are kept out of the stored log. Race events are stored under `races/<id>/events.jsonl` in the host folder and appear on the host event feed.');
  p();
  p('## Where the data is');
  p();
  p('The owner token file is mode 0600. The host stores only SHA-256 hashes of tokens it issues to paired devices in `devices.json`, also mode 0600.');
  p();
  p('By default, sessions are plain text files under `~/.cortex/host/sessions/<id>/`, including `session.json` and `events.jsonl`. `CORTEX_HOST_HOME` changes the host folder.');
  p();
  p('The host has no telemetry, analytics or update check. The host contacts configured model servers and the built-in Ollama and LM Studio addresses for model discovery and completions. In the built-in model loop, prompts, tool definitions, tool results and the folder path go to the selected model server.');
  p();
  p('Peer operations contact other Cortex hosts only after a person adds a peer. The calling host stores the peer device token in mode 0600 `peers.json` and sends it with operation arguments, which can include folder paths, prompts and approval notes. Delegated summaries copied back can retain observed prompt and message snippets. Plain HTTP does not encrypt this connection; use HTTPS or an encrypted private network for a nonloopback peer. Pair with the narrowest required scopes.');
  p();
  p('When a session approval is requested, the host attempts to send an encrypted message containing only the message type, session ID and approval ID to the push service for each active Web Push subscription.');
  p();
  p('Agent programs handle their own login. Cortex does not read, store or forward the login or start a sign-in. It starts the program with the host environment, configured overrides and any named session profile, in that order. The profile contains configuration folder paths. The program may send work to its vendor under your account. For a model server you add, `api_key_env` names an environment variable the host reads and sends as a Bearer header to that server’s configured endpoints. The host does not write the header to session files.');
  p();
  return lines.join('\n');
}

export function openapi() {
  const paths = {};
  for (const op of OPS) {
    const params = [], props = {}, required = [];
    for (const [name, rule] of fields(op)) {
      const schema = { type: rule.type, ...rule.schema };
      if (rule.type === 'array') schema.items = rule.items || { type: 'string' };
      if (rule.minimum !== undefined) schema.minimum = rule.minimum;
      if (rule.maximum !== undefined) schema.maximum = rule.maximum;
      if (rule.enum) schema.enum = rule.enum;
      if (rule.default !== undefined) schema.default = rule.default;
      if (rule.in === 'path') params.push({ name, in: 'path', required: true, description: rule.description, schema });
      else if (op.method === 'GET' || op.method === 'DELETE') params.push({ name, in: 'query', required: Boolean(rule.required), description: rule.description, schema });
      else { props[name] = { ...schema, description: rule.description }; if (rule.required) required.push(name); }
    }
    const entry = { operationId: op.name, summary: op.summary, parameters: params, security: isPairingClaim(op) ? [] : [{ bearer: [] }], 'x-cortex-scope': op.scope,
      responses: { 200: { description: 'OK', content: { [op.streamOnly ? 'text/event-stream' : 'application/json']: { schema: op.response || { type: 'object' } } } }, default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } } } };
    if (Object.keys(props).length) entry.requestBody = { required: required.length > 0, content: { 'application/json': { schema: { type: 'object', properties: props, required } } } };
    (paths[op.path] ||= {})[op.method.toLowerCase()] = entry;
  }
  return {
    openapi: '3.1.0', info: { title: 'cortex-host', version: VERSION, license: { name: 'MIT' }, description: 'Run coding agents on one machine and drive them over HTTP. See /llms.txt for the agent guide.' },
    paths,
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      schemas: { Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, fix: { type: 'string' }, field: { type: ['string', 'null'] } }, required: ['code', 'message', 'fix'] } } } },
    },
  };
}
