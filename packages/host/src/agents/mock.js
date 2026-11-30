// A scripted agent for tests and for trying the clients with no model at all.
// Enabled with CORTEX_HOST_MOCK=1. "edit" asks for approval, "fail" fails, "slow" takes a while.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class MockRun {
  constructor(session, io, cfg) { this.session = session; this.io = io; this.env = { ...process.env, ...cfg.env }; }
  async prompt(text) {
    this.stop = false;
    this.io.emit('agent.ready', { model: 'mock-1', version: 'mock' });
    if (/\bfail\b/.test(text)) { const e = new Error('The mock agent was asked to fail.'); e.code = 'mock_failure'; e.fix = 'Send a message without the word fail.'; throw e; }
    const reply = text === 'show profile environment' ? this.env.CLAUDE_CONFIG_DIR || '(unset)' : `You said: ${text}`;
    for (const word of reply.split(' ')) {
      if (this.stop) return { stop_reason: 'cancelled' };
      this.io.emit('message.delta', { text: `${word} ` });
      await sleep(/\bslow\b/.test(text) ? 150 : 2);
    }
    this.io.emit('message.completed', { text: reply });
    if (/\bedit\b/.test(text)) {
      this.io.emit('tool.started', { id: 'tool_1', name: 'write_file', kind: 'edit', title: 'write_file: demo.txt', input: { path: 'demo.txt', content: 'demo' } });
      const answer = await this.io.permission({ tool: 'write_file', title: 'write_file: demo.txt', kind: 'edit', input: { path: 'demo.txt', content: 'demo' } });
      const ok = answer.decision !== 'deny';
      this.io.emit('tool.completed', { id: 'tool_1', status: ok ? 'completed' : 'failed', output: ok ? 'Wrote demo.txt (pretend).' : 'Declined.' });
      this.io.emit('message.completed', { text: ok ? 'Done: wrote demo.txt.' : 'Not written: you declined.' });
    }
    this.io.emit('usage', { input_tokens: text.length, output_tokens: reply.length, cost_usd: 0 });
    return { stop_reason: 'end_turn' };
  }
  interrupt() { this.stop = true; }
  close() { this.stop = true; }
}

export const mock = {
  id: 'mock', label: 'Mock agent', vendor: 'cortex-host', runs: 'test', transport: 'in process',
  approvals: 'Asks before its pretend edit.',
  async detect() { return { path: 'builtin', version: 'mock', models: ['mock-1'] }; },
  create: (session, io, cfg = {}) => new MockRun(session, io, cfg),
};
