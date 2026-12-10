// Generated documents: llms.txt for agents and openapi.json for tools. Both are built from OPS.
import { CODEX_PATCH, OPS, isPairingClaim } from './ops.js';
import { VERSION } from './util.js';

const fields = (op) => Object.entries(op.input || {});

export const REPLAY_SUMMARY = 'Allow plays the recorded decision. Deny simulates a refusal and stops the playback. Before the recorded edit, the Changes view is reconstructed. After the edit, the saved patch is shown for that session only. The replay sets its own pauses between events. The replay works out session status and counts from the events shown so far and the visitor’s answers.';

const RUN_FROM_SOURCE = ['C33', 'Run the host from a source checkout with Node.js 22 or later.'];
const ANDROID_SOURCE = ['C151', 'The repository includes native Android source and its pairing and event decoding tests.'];
const INSTALL_GUIDE = [
  RUN_FROM_SOURCE,
  ['C160', 'To build a single host executable and an npm tarball into a new local directory, use a Git checkout, the Git executable, npm and a Node.js 26 or later executable with `--build-sea` and an embedded SEA fuse. The packager reads the Git index for its file list.'],
  ['C161', 'The shell installer, `sh scripts/install.sh`, accepts a local file or an HTTP or HTTPS URL and uses curl for URLs.'],
  ['C161', 'Plain HTTP requires an independent `CORTEX_SHA256`. Local files and HTTPS URLs can also supply it for verification.'],
];
const ANDROID_GUIDE = [
  ['C150', 'Chrome on Android can install the host page as a standalone web app over HTTPS.'],
  ANDROID_SOURCE,
];
const TAGGED_GUIDE_IDS = new Set([...INSTALL_GUIDE, ...ANDROID_GUIDE].map(([id]) => id));
const taggedLine = ([id, line]) => `${line} <!-- claim:${id} -->`;
const ACP_PREVIEW = 'For an ACP agent with a configured asking mode, the host requests that mode when the agent advertises it. The clients show a valid diff from a usable approval request when it fits the preview limit. A larger diff is replaced by a size notice. The host refuses unusable permission requests before building a preview.';
const ACP_AUDIT = 'While the host waits for an ACP agent’s answer to a prompt, it records `permission.skipped` when the agent reports a completed edit or command in `ask`, or a completed command in `edits`, without authorization through Cortex. The browser and iPhone show that audit warning. The warning relies on the agent’s reports.';
const OWNER_TOKEN = 'The host stores only SHA-256 hashes of tokens it issues to paired devices in `devices.json`. Where the file system enforces POSIX file modes, the owner token file and `devices.json` are mode 0600. On Windows the host does not limit who can read these files; Windows permissions decide that.';
const PEER_TOKEN = 'The calling host stores the peer’s full device token in `peers.json`, which is mode 0600 where the file system enforces POSIX file modes. On Windows the host does not limit who can read that file; Windows permissions decide that.';
const FILE_TOOLS = 'The built-in file tools resolve paths at the time of the call and refuse paths that resolve outside the session folder. The host rechecks the recorded folder’s identity before file I/O. The path checks assume that directory entries and links stay in place between the check and I/O. Directory listings omit `.git` and `node_modules`, show at most 300 entries without saying when more exist, show link names as entries and mark directories with a slash.';
const BODY_LIMIT = 'On authenticated, matched routes that read a request body, a body over 2 MB gets a 413 refusal.';
const PAIRING_BODY_LIMIT = 'Pairing claims that reach JSON body reading also return 413 for a body over 2 MB.';
const REFUSAL = 'The host produces JSON refusals with an `error` object containing `code`, `message` and `fix`.';
const PEER_REFUSAL = 'A peer’s response can be relayed with its original status and body. Non-JSON bodies are labeled application/octet-stream.';

const IPHONE_PAIRING = 'To pair an iPhone, issue an invitation with read scope from Devices or with the CLI.';

export const SITE_GUIDE = [
  ['C1', '> Cortex runs supported coding agents on the machine where your code lives.'],
  ['C2', '> A browser tab and an iPhone app can follow the same host.'],
  ['C17', 'The source is at https://github.com/cortex-onl/cortex-app. For setup instructions, start with its README.'],
  RUN_FROM_SOURCE,
  ['C5', `[Open the replay](/demo/). ${REPLAY_SUMMARY} No agent runs or receives input from the replay.`],
  ['C18', 'A running host serves its guide at /llms.txt and its OpenAPI document at /openapi.json, both generated from its operations list. Neither needs a token. On the default address, those are http://127.0.0.1:7717/llms.txt and http://127.0.0.1:7717/openapi.json. Read the host’s guide for its operations, and point an OpenAPI client at your own host.'],
  ['C14', 'Use HTTP for live event feeds. From a checkout, `node packages/host/src/cli.js mcp` and `node packages/host/src/cli.js call` expose the request-and-reply operations. When the package bin is on PATH, those commands are `cortex-host mcp` and `cortex-host call`.'],
  ['C4', 'Cortex shows supported Codex app-server command approvals and human checkpoints. The exec JSON fallback runs without Cortex approval prompts. Full runs without an approval wait.'],
  ANDROID_SOURCE,
  ['C24', 'The host listens on 127.0.0.1 unless you set --listen. docs/REACH.md is the guide for a Tailscale or WireGuard address you already run. The host speaks plain HTTP. Do not bind a public address or forward a router port.'],
  ['C181', IPHONE_PAIRING + ' Each invitation expires and works once. When pairing scopes are omitted, the host uses read and approve if the issuer holds both. The admin-only Devices screen preselects admin.'],
  ['C170', 'When an approval is requested, the host can send the push service an encrypted message containing only the message type, session ID and approval ID for each eligible Web Push subscription.'],
  ['C25', OWNER_TOKEN],
];

export function siteLlmsTxt() {
  const guide = SITE_GUIDE.map((entry) => TAGGED_GUIDE_IDS.has(entry[0]) ? taggedLine(entry) : entry[1]);
  return ['# Cortex', ...guide, '[Main page](/) · [Markdown](/index.md)'].join('\n\n') + '\n';
}

export function llmsTxt(base = 'http://127.0.0.1:7717') {
  const lines = [];
  const p = (s = '') => lines.push(s);
  p('# cortex-host');
  p();
  p('> cortex-host runs supported coding agents where your code lives. It starts vendor CLIs and includes a built-in tool loop with Ollama, LM Studio and configurable OpenAI-compatible adapters. Add another Agent Client Protocol agent in the config. MIT license.');
  p();
  p('This guide, the HTTP routes and OpenAPI use the same operations list.');
  p();
  p('## Connect');
  p();
  p(`- Base URL: \`${base}\` (the person may give you another).`);
  p('- For `devices.claim`, omit the `Authorization` header and send the one-time pairing code in a JSON body. All other `/v1` operations require a token in the `Authorization` header. Configured browser origins can preflight without a token. The `Bearer ` prefix is accepted. A header that is only `Bearer` is empty and is refused. The owner token, printed by `node packages/host/src/cli.js token` from a checkout when `CORTEX_HOST_TOKEN` is unset, grants every scope. Device tokens grant the scopes returned at claim. At startup the host requires an existing owner token entry to be a regular file. An empty or whitespace token file is replaced, and the warning omits the new token.');
  p(`- ${IPHONE_PAIRING} When pairing scopes are omitted, the host uses read and approve if the issuer holds both. The admin-only Devices screen preselects admin. Request git explicitly for commit, push and pull request operations and terminal explicitly for interactive shells and their live output.`);
  p(`- ${REFUSAL} A field error can also name the field. ${PEER_REFUSAL} ${BODY_LIMIT} ${PAIRING_BODY_LIMIT}`);
  p('- From a checkout on the host machine, use `node packages/host/src/cli.js call <operation> --field value` or `node packages/host/src/cli.js mcp` for request-and-reply operations. When the package bin is on PATH, those commands are `cortex-host call` and `cortex-host mcp`. Live event feeds are HTTP only.');
  p();
  p('## Install and Android');
  for (const entry of [...INSTALL_GUIDE, ...ANDROID_GUIDE]) {
    p();
    p(taggedLine(entry));
  }
  p();
  p('## The loop');
  p();
  p('1. `agents.list` shows which CLIs passed detection and which models the servers listed. A turn can still fail if the CLI is signed out or the account cannot run it.');
  p('2. `sessions.create` with `agent`, `cwd` and `prompt`. Keep the returned `id`.');
  p('3. `sessions.wait` with that id. It returns for a finished or failed turn, a pending approval, an idle or closed session, or a timeout. Pass `next_after` as `after` in the next call.');
  p('4. If an approval is pending, tell the person what the agent wants to do (`pending_permissions[].input` and `pending_permissions[].cwd`) and send their answer with `permissions.decide`. Then wait again.');
  p('5. `last_message` holds the last reply. A reply over 600 characters is cut to its first 600, followed by a note of how many were left out. Read the turn’s `message.completed` events in order. Use `sessions.changes` to check the git patch before reporting any edits. Its summary can report that the patch is incomplete.');
  p('6. Send a follow-up with `sessions.prompt`, or finish with `sessions.close`.');
  p();
  p('## Rules for agents');
  p();
  p('- The person decides approvals. Do not call `permissions.decide` with `allow` or `allow_session` unless the person told you to approve that action or that kind of action.');
  p(`- Start in \`ask\` unless the person requested \`edits\` or \`full\`. In \`ask\`, the built-in model loop asks about edits and commands unless the tool was allowed for the session. Claude Code submits actions when it asks for permission. Usable ACP requests follow the host mode and can become prompts; automatic allowance requires an offered one-time choice. ${CODEX_PATCH} Cortex shows the patch. Cortex rechecks the paths when you allow. A process that can already write there could still change the paths after that check. Cortex shows supported Codex app-server command approvals and human checkpoints. The exec JSON fallback runs without Cortex approval prompts. Cortex requests the selected mode’s sandbox. Local Codex settings and configured arguments can override it. Full runs without an approval wait. In ask and edits, Cortex asks Codex to turn web search off and to start no MCP servers on app-server thread start, on thread resume, and on the exec JSON fallback. This app-server protocol has no approval for an MCP tool call. Full keeps Codex\'s web search and MCP server defaults. In edits, the app server records a completed file change only when the session folder still has the device and inode saved when the session was created, every parent of a changed path is a real directory, an added or updated path (for a move, its new path) is a regular file with one link, and a deleted path (for a move, its old path) is either gone or still a regular file with one link. The exec JSON fallback records each file change Codex reports after the device and inode check and the link check, without that path check. Cortex checks the device and inode saved when the session was created before the Codex transport starts, before each turn, and when recording an edit, and does not replace that saved identity.`);
  p('- Use an agent the person named. If they named none, list the available ones and ask.');
  p('- Do not point a session at a folder the person did not mention.');
  p('- Tell the person which model server or vendor CLI you will use. Check the configured model server address before treating it as local.');
  p();
  p(ACP_PREVIEW);
  p();
  p(ACP_AUDIT);
  p();
  p('## Reach a host on a private network');
  p();
  p('The host listens on 127.0.0.1 unless `--listen` names another address. The examples below use an IPv4 address on a Tailscale or WireGuard network you already run. `ADDR` is that IPv4 address. `NAME` is the Host name the phone will send, such as the address itself or a MagicDNS name.');
  p();
  p('```sh');
  p('node packages/host/src/cli.js serve --listen ADDR --port 7717 --allow-host NAME');
  p('CORTEX_HOST_URL=http://ADDR:7717 node packages/host/src/cli.js url');
  p('CORTEX_HOST_URL=http://ADDR:7717 node packages/host/src/cli.js pair --scopes read,approve --name "Phone"');
  p('```');
  p();
  p('The `url` command prints the browser address with a `#token=` fragment. It uses `CORTEX_HOST_TOKEN` when nonempty. Otherwise it uses the trimmed contents of the host token file, with an empty value if the file cannot be read. `pair` prints the one-time phone link, the browser link and a QR for the phone link. Client commands use `CORTEX_HOST_URL`, or loopback with `CORTEX_HOST_PORT` or port 7717. When starting with `serve --port N`, give the client the matching `CORTEX_HOST_URL` or, for loopback, set `CORTEX_HOST_PORT=N`. The host speaks plain HTTP. Do not pass a public address, `0.0.0.0`, or a router port forward. See docs/REACH.md.');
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
  p(OWNER_TOKEN);
  p();
  p('By default, session metadata and event logs use plain text files under `~/.cortex/host/sessions/<id>/`. The host also attempts a Git checkpoint of the session folder before each turn and after it completes or fails, except after a turn cut short by a host restart. Checkpoints are meant to leave out files the project’s Git ignore rules cover, and can still hold some of them, including files ignored after a checkpoint was taken. Restore can overwrite, recreate or delete files in the session folder to match a checkpoint, and can overwrite, recreate or delete an ignored file. Checkpoints are Git objects under `~/.cortex/host/checkpoints`. `CORTEX_HOST_HOME` changes the host folder.');
  p();
  p('The host has no telemetry, analytics or update check. To list models, the host can contact the model servers you configure and the built-in Ollama and LM Studio addresses on 127.0.0.1. When Cortex dispatches a turn, the session’s agent ID selects its adapter. If you change what that ID names, a resumed session’s next turn can go to the new server or agent. The browser and iPhone load Git status in the live Changes view of a Git checkout. The host runs `git status` in the session folder with your Git configuration, so Git can run the clean filters that configuration sets. When the GitHub CLI is installed, Git status can run `gh auth status`, which can make network requests. In the built-in model loop, the session’s messages, tool definitions, tool results and the folder path go to the session’s model server. If Node is set to use a proxy from the environment (`NODE_USE_ENV_PROXY`), the host’s HTTP requests, to model servers, peers and the push service included, can go through that proxy, and the proxy can read any request sent over plain HTTP.');
  p();
  p(`Peer operations send their requests to the peer origins you add, through a proxy if Node is set to use one. Check that an origin is your Cortex host before adding it. ${PEER_TOKEN} The host sends that token with operation arguments, which can include folder paths, prompts and approval notes. Delegated summaries copied back can retain observed prompt and message snippets. Plain HTTP does not encrypt this connection. Use HTTPS or an encrypted private network for a nonloopback peer. Pair with the narrowest required scopes.`);
  p();
  p('When an approval is requested, the host can send the push service an encrypted message containing only the message type, session ID and approval ID for each eligible Web Push subscription. Racer approvals go through the ordinary best-effort Web Push queue to eligible subscriptions, which can be absent, full, or fail. Race-merge requests are not sent by Web Push. The iPhone Race view shows their approval card.');
  p();
  p('Every ancestor of the push directory is checked. A non-sticky group-writable ancestor is accepted only when it is owned by the host account, its group is the effective group of the host process, and it is not world-writable, so members of that group are trusted. A sticky ancestor is accepted when it is owned by the host account or by root, without a group or world write check. The push directory itself must be owned by the host account and have no group or world permissions.');
  p();
  p('Agent programs handle their own login. If an ACP session fails to open, the host may send `authenticate` with an advertised method whose id contains `cached`, `token` or `key`. That request carries the method id. Interactive sign-in stays in the agent program. For a session turn, the host starts the program with the host environment, configured overrides and any named session profile, in that order. Startup detection can run the program’s version check with the host environment alone. A profile supplies configuration folder overrides. Inherited settings and configuration can still determine login and endpoint. The program may send work to its vendor under your account.');
  p();
  p('For a model server you add, `api_key_env` names an environment variable. Set it to a nonblank API key that is valid in an HTTP header, and the host sends it as a Bearer credential with completion requests to `{base_url}/chat/completions` and with model-list requests to `{base_url}/models`, or to the server’s `list` URL if you set one, which can be on another host. Plain HTTP does not encrypt the key or the requests. The host does not write the request header directly into session history. Model-server error text and output can be stored in session files.');
  p();
  p(FILE_TOOLS);
  p();
  p('The built-in shell runs without a sandbox.');
  p();
  return lines.join('\n');
}

const EVENT_FRAMING = 'Each stored event has an id: line with its sequence number. SSE frames have an event: line with the event type and a data: line with a JSON event object, followed by a blank line. Live ephemeral events omit id: and have ephemeral: true in data. Lines beginning with a colon are stream comments.';
const DELEGATED_FRAMING = 'On a delegated session, the stream also carries this host’s Git outcome warnings as frames without id: that have ephemeral: true and outcome_seq in data. Resume them with after_outcome; Last-Event-ID does not move that cursor.';
const TERMINAL_FRAMING = 'Each output frame has an event: output line and a data: line with a JSON object, followed by a blank line. The object has encoding set to base64 and data containing the base64-encoded terminal bytes. The first replay frame can also include state with terminal control state and any partial UTF-8 prefix encoded as base64. Lines beginning with a colon are stream comments.';

function defaultResponse(op) {
  // Only these operations forward to a peer (server.js); memory.propose under a session path answers locally.
  const relay = op.name === 'peers.call' || op.name === 'permissions.decide' || op.name === 'sessions.create'
    || (op.path.startsWith('/v1/sessions/{id}') && /^(sessions|git)\./.test(op.name));
  const descriptions = [REFUSAL];
  const content = { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } };
  if (relay) {
    descriptions.push(PEER_REFUSAL);
    content['application/json'].schema = { description: 'Host Error object or the JSON body relayed from the peer.' };
    content['application/octet-stream'] = { schema: { type: 'string', format: 'binary' } };
  }
  if (isPairingClaim(op)) descriptions.push(PAIRING_BODY_LIMIT);
  else if (['POST', 'PUT', 'DELETE'].includes(op.method)) descriptions.push(BODY_LIMIT);
  return { description: descriptions.join(' '), content };
}

export function openapi({ live = false } = {}) {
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
    const content = {};
    const terminalOutput = op.name === 'terminals.output';
    if (!op.streamOnly) content['application/json'] = { schema: op.name === 'sessions.events' ? {
      type: 'object', required: ['events', 'next_after'], properties: {
        events: { type: 'array', items: { type: 'object' }, description: 'Stored events after the requested sequence.' },
        next_after: { type: 'integer', description: 'Pass this sequence as after on the next JSON request.' },
        // Site round 9 codex F2: a delegated session's JSON reply also carries its local Git warnings.
        outcomes: { type: 'array', items: { type: 'object' }, description: 'Delegated sessions only: local Git warnings after after_outcome, at most outcome_limit.' },
        next_after_outcome: { type: 'integer', description: 'Delegated sessions only: pass this as after_outcome on the next JSON request.' },
      },
    } : (op.response || { type: 'object' }) };
    if (op.stream) {
      content['text/event-stream'] = { schema: { type: 'string', description: terminalOutput ? TERMINAL_FRAMING : op.name === 'sessions.events' ? `${EVENT_FRAMING} ${DELEGATED_FRAMING}` : EVENT_FRAMING } };
    }
    if (op.stream && !op.streamOnly) {
      params.push({ name: 'Last-Event-ID', in: 'header', description: 'With SSE, resume after this stored event sequence. Takes precedence over after.', schema: { type: 'integer' } });
    }
    let described = 'OK';
    if (op.name === 'sessions.events') described = `application/json returns events and next_after, and for a delegated session also outcomes and next_after_outcome. Accept text/event-stream for the live stream. ${EVENT_FRAMING} ${DELEGATED_FRAMING}`;
    if (terminalOutput) described = `Terminal output is sent as text/event-stream. ${TERMINAL_FRAMING}`;
    const auth = isPairingClaim(op)
      ? { security: [], description: 'Authenticate with the pairing code in the JSON body.' }
      : { security: [{ bearer: [] }], 'x-cortex-scope': op.scope };
    const entry = { operationId: op.name, summary: op.summary, parameters: params, ...auth,
      responses: { 200: { description: described, content }, default: defaultResponse(op) } };
    if (op.name === 'sessions.spawn') entry['x-cortex-spawn-profile'] = 'id';
    if (Object.keys(props).length) entry.requestBody = { required: required.length > 0, content: { 'application/json': { schema: { type: 'object', properties: props, required } } } };
    (paths[op.path] ||= {})[op.method.toLowerCase()] = entry;
  }
  return {
    openapi: '3.1.0', info: { title: 'cortex-host', version: VERSION, license: { name: 'MIT' }, description: 'Run coding agents on one machine and drive them over HTTP. See /llms.txt for the agent guide.' },
    servers: [live
      ? { url: '/', description: 'The origin serving this OpenAPI document.' }
      : { url: 'http://127.0.0.1:7717', description: 'Default address for your own host. Use the address where your host is running if it differs.' }],
    paths,
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      schemas: { Error: { type: 'object', required: ['error'], properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, fix: { type: 'string' }, field: { type: ['string', 'null'] } }, required: ['code', 'message', 'fix'] } } } },
    },
  };
}
