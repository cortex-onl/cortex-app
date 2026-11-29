// Generated documents: llms.txt for agents and openapi.json for tools. Both are built from OPS.
import { OPS } from './ops.js';
import { VERSION } from './util.js';

const fields = (op) => Object.entries(op.input || {});

export function llmsTxt(base = 'http://127.0.0.1:7717') {
  const lines = [];
  const p = (s = '') => lines.push(s);
  p('# cortex-host');
  p();
  p('> cortex-host runs coding agents on the machine it is installed on and lets a person, or another agent, drive them over plain HTTP and JSON. It drives Claude Code, Codex, Grok Build, Cursor Agent, Gemini CLI and OpenCode through each vendor\'s own CLI under the login already on the machine, and runs local models (Ollama, LM Studio, any OpenAI-compatible server) with no account. Any other agent that speaks the Agent Client Protocol can be added with one block in the config file. MIT license. No telemetry. It listens on 127.0.0.1 unless the person starts it otherwise.');
  p();
  p('This file is for an agent that was asked to use a cortex-host. Every operation below is real in this version, and the browser app, the iPhone app, the CLI and the MCP tools use exactly these operations.');
  p();
  p('## Connect');
  p();
  p(`- Base URL: \`${base}\` (the person may give you another).`);
  p('- Every `/v1` call needs the header `Authorization: Bearer <token>`. On the host machine the token is printed by `cortex-host token`. Ask the person for it; do not look for it elsewhere.');
  p('- Errors are JSON: `{"error": {"code", "message", "fix", "field"}}`. `fix` says what to change. Read it and correct the call.');
  p('- On the host machine the same operations are available as `cortex-host call <operation> --field value`, and as MCP tools through `cortex-host mcp`.');
  p();
  p('## The loop');
  p();
  p('1. `agents.list` to see which agents are installed (`available: true`) and which local models exist.');
  p('2. `sessions.create` with `agent`, `cwd` and `prompt`. Keep the returned `id`.');
  p('3. `sessions.wait` with that id. It returns when the turn finished (`turn_completed`), failed (`turn_failed`), or an approval is pending (`permission_requested`). Pass `next_after` from each answer as `after` in the next call.');
  p('4. If an approval is pending, tell the person what the agent wants to do (`pending_permissions[].title`) and send their answer with `permissions.decide`. Then wait again.');
  p('5. Read `last_message` for the agent\'s answer. If the agent may have edited files, call `sessions.changes` and check the patch yourself before you tell the person the work is done.');
  p('6. Send a follow-up with `sessions.prompt`, or finish with `sessions.close`.');
  p();
  p('## Rules for agents');
  p();
  p('- The person decides approvals. Do not call `permissions.decide` with `allow` or `allow_session` unless the person told you to approve that action or that kind of action.');
  p('- Start sessions in mode `ask` unless the person asked for `edits` or `full`. `full` lets the agent run any command without asking.');
  p('- Use an agent the person named. If they named none, list the available ones and ask.');
  p('- Do not point a session at a folder the person did not mention.');
  p('- A local agent (`ollama`, `lmstudio`, `codex-local`) keeps the work on the machine. A frontier agent sends the work to its vendor under the person\'s own account. Say which one you are starting.');
  p();
  p('## Operations');
  for (const op of OPS) {
    p();
    p(`### ${op.name}`);
    p();
    p(`\`${op.method} ${op.path}\` ${op.summary}`);
    for (const [name, rule] of fields(op)) {
      const tags = [rule.type, rule.required ? 'required' : 'optional', rule.in === 'path' ? 'in the path' : null, rule.enum ? `one of ${rule.enum.join(' | ')}` : null, rule.default !== undefined ? `default ${rule.default}` : null].filter(Boolean).join(', ');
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
  p('Stored events, in order, each with `seq`, `ts`, `type`, `data`: `session.created`, `turn.started`, `agent.ready`, `message.completed`, `thought.completed`, `tool.started`, `tool.completed`, `plan.updated`, `permission.requested`, `permission.resolved`, `permission.auto`, `usage`, `turn.completed`, `turn.failed`, `session.closed`. Live streams also carry `message.delta` and `thought.delta`, marked `ephemeral: true`; they are not stored, because `message.completed` carries the whole text.');
  p();
  p('## Where the data is');
  p();
  p('Each session is a folder under `~/.cortex/host/sessions/<id>/` with `session.json` and `events.jsonl`. They are plain text. Nothing is sent anywhere by cortex-host itself; an agent you start talks to its own vendor, and a local model talks to nobody.');
  p();
  return lines.join('\n');
}

export function openapi() {
  const paths = {};
  for (const op of OPS) {
    const params = [], props = {}, required = [];
    for (const [name, rule] of fields(op)) {
      const schema = { type: rule.type };
      if (rule.type === 'array') schema.items = { type: 'string' };
      if (rule.enum) schema.enum = rule.enum;
      if (rule.default !== undefined) schema.default = rule.default;
      if (rule.in === 'path') params.push({ name, in: 'path', required: true, description: rule.description, schema });
      else if (op.method === 'GET' || op.method === 'DELETE') params.push({ name, in: 'query', required: Boolean(rule.required), description: rule.description, schema });
      else { props[name] = { ...schema, description: rule.description }; if (rule.required) required.push(name); }
    }
    const entry = { operationId: op.name, summary: op.summary, parameters: params, security: [{ bearer: [] }],
      responses: { 200: { description: 'OK', content: { [op.streamOnly ? 'text/event-stream' : 'application/json']: { schema: { type: 'object' } } } }, default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } } } };
    if (Object.keys(props).length) entry.requestBody = { required: true, content: { 'application/json': { schema: { type: 'object', properties: props, required } } } };
    (paths[op.path] ||= {})[op.method.toLowerCase()] = entry;
  }
  return {
    openapi: '3.1.0', info: { title: 'cortex-host', version: VERSION, license: { name: 'MIT' }, description: 'Run coding agents on your own machine and drive them from anywhere. See /llms.txt for the agent guide.' },
    paths,
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      schemas: { Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, fix: { type: 'string' }, field: { type: 'string' } }, required: ['code', 'message'] } } } },
    },
  };
}
