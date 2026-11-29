// The agent registry. Adding an agent is one entry here or one block in the config file.
import { claude } from './claude.js';
import { codex, codexLocal } from './codex.js';
import { ACP_AGENTS, acpAdapter } from './acp.js';
import { LOCAL_PROVIDERS, localAdapter } from './local.js';
import { mock } from './mock.js';

export function buildAdapters(config = {}) {
  const adapters = new Map();
  const add = (a) => adapters.set(a.id, a);
  add(claude); add(codex);
  for (const def of ACP_AGENTS) add(acpAdapter(def));
  for (const def of LOCAL_PROVIDERS) add(localAdapter(def));
  add(codexLocal);
  // Config: { "agents": { "<id>": { "type": "acp", "command": "...", "args": [...], "label": "..." } },
  //           "providers": [{ "id": "...", "label": "...", "base_url": "...", "api_key_env": "..." }] }
  for (const [id, def] of Object.entries(config.agents || {})) {
    if (def.type === 'acp' && def.command) add(acpAdapter({ id, label: def.label || id, vendor: def.vendor, command: def.command, args: def.args || [], login: def.login }));
  }
  for (const def of config.providers || []) {
    if (def.id && def.base_url) add(localAdapter({ label: def.id, runs: /127\.0\.0\.1|localhost/.test(def.base_url) ? 'local' : 'hosted', ...def }));
  }
  if (process.env.CORTEX_HOST_MOCK === '1') add(mock);
  return adapters;
}

let cache = null;
/** What is installed and reachable on this machine right now. Cached briefly: detection spawns CLIs. */
export async function detectAgents(adapters, config = {}, { fresh = false } = {}) {
  if (cache && !fresh && Date.now() - cache.at < 30_000 && cache.adapters === adapters) return cache.list;
  const list = await Promise.all([...adapters.values()].map(async (a) => {
    let found = null;
    try { found = await a.detect(config.agents?.[a.id] || {}); } catch { /* treated as not available */ }
    return {
      id: a.id, label: a.label, vendor: a.vendor, runs: a.runs, transport: a.transport, approvals: a.approvals,
      available: Boolean(found), version: found?.version || null, models: found?.models || [], needs_model: Boolean(a.needs_model),
    };
  }));
  cache = { at: Date.now(), list, adapters };
  return list;
}
