// An MCP server over stdio whose tools are the host's operations. An agent that has it can start
// other agents, wait for them and read their answers, with approvals still going to the person.
import { OPS } from './ops.js';
import { callOp } from './client.js';
import { onLines, VERSION } from './util.js';

const toolName = (op) => `cortex_${op.name.replace('.', '_')}`;
const TOOLS = OPS.filter((op) => !op.streamOnly).map((op) => {
  const properties = {}, required = [];
  for (const [name, rule] of Object.entries(op.input || {})) {
    properties[name] = { type: rule.type, description: rule.description, ...rule.schema };
    if (rule.type === 'array') properties[name].items = rule.items || { type: 'string' };
    if (rule.minimum !== undefined) properties[name].minimum = rule.minimum;
    if (rule.maximum !== undefined) properties[name].maximum = rule.maximum;
    if (rule.default !== undefined) properties[name].default = rule.default;
    if (rule.enum) properties[name].enum = rule.enum;
    if (rule.required) required.push(name);
  }
  return { op, tool: { name: toolName(op), description: op.summary, inputSchema: { type: 'object', properties, required } } };
});

export function serveMcp(input = process.stdin, output = process.stdout) {
  const send = (msg) => output.write(JSON.stringify(msg) + '\n');
  onLines(input, async (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === undefined) return; // a notification
    const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} },
          serverInfo: { name: 'cortex-host', version: VERSION },
          instructions: 'Run supported coding agents through the host. Typical loop: cortex_agents_list, cortex_sessions_create, cortex_sessions_wait, then cortex_permissions_decide only when the person told you how to answer. Start sessions in mode "ask" unless the person asked otherwise.',
        });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS.map((t) => t.tool) });
      case 'tools/call': {
        const found = TOOLS.find((t) => t.tool.name === msg.params?.name);
        if (!found) return reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'unknown_tool', message: `No tool named ${msg.params?.name}.`, fix: `Use one of: ${TOOLS.map((t) => t.tool.name).join(', ')}.` } }) }] });
        try { return reply({ content: [{ type: 'text', text: JSON.stringify(await callOp(found.op.name, msg.params.arguments || {})) }] }); }
        catch (err) { return reply({ isError: true, content: [{ type: 'text', text: JSON.stringify(err.toJSON ? err.toJSON() : { error: { code: 'error', message: String(err.message || err) } }) }] }); }
      }
      default: return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  });
}
