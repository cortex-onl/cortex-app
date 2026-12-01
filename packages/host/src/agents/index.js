// The agent registry. Adding an agent is one entry here or one block in the config file.
import { claude } from './claude.js';
import { codex, codexLocal } from './codex.js';
import { ACP_AGENTS, ACP_REGISTRY_AGENTS, acpAdapter } from './acp.js';
import { LOCAL_PROVIDERS, localAdapter } from './local.js';
import { mock } from './mock.js';

function providerRuns(baseUrl) {
  try {
    const { hostname } = new URL(baseUrl);
    if (hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)) return 'local';
  } catch { /* An invalid address cannot be identified as loopback. */ }
  return 'hosted';
}

export function buildAdapters(config = {}) {
  const adapters = new Map();
  const add = (a) => adapters.set(a.id, a);
  add(claude); add(codex);
  for (const def of ACP_AGENTS) add(acpAdapter(def));
  for (const def of LOCAL_PROVIDERS) add(localAdapter({ ...def, runs: providerRuns(def.base_url) }));
  add(codexLocal);
  for (const def of ACP_REGISTRY_AGENTS) add(acpAdapter(def));
  // Config: { "agents": { "<id>": { "type": "acp", "command": "...", "args": [...], "label": "..." } },
  //           "providers": [{ "id": "...", "label": "...", "base_url": "...", "api_key_env": "..." }] }
  for (const [id, def] of Object.entries(config.agents || {})) {
    if (def.type === 'acp' && def.command) add(acpAdapter({ id, label: def.label || id, vendor: def.vendor, command: def.command, args: def.args || [], login: def.login, askMode: def.ask_mode }));
  }
  for (const def of config.providers || []) {
    if (def.id && def.base_url) add(localAdapter({ label: def.id, ...def, runs: providerRuns(def.base_url) }));
  }
  if (process.env.CORTEX_HOST_MOCK === '1') add(mock);
  return adapters;
}

let cache = null;
let pending = null;
/**
 * What is installed and reachable on this machine right now. Detection spawns CLIs, so the last
 * answer is served at once and refreshed behind it when older than 30 seconds. `fresh` waits.
 */
export function detectAgents(adapters, config = {}, { fresh = false } = {}) {
  const mine = cache && cache.adapters === adapters ? cache : null;
  const stale = !mine || Date.now() - mine.at >= 30_000;
  // A scan belongs to one host's adapters; another host in the same process never receives it.
  if ((stale || fresh) && pending?.adapters !== adapters) {
    const run = scan(adapters, config)
      .then((list) => { cache = { at: Date.now(), list, adapters }; return list; })
      .finally(() => { if (pending?.run === run) pending = null; });
    run.catch(() => {});
    pending = { adapters, run };
  }
  return mine && !fresh ? Promise.resolve(mine.list) : pending.run;
}

// Drops the cached scan so the next default-model selection reads the machine again.
export function forgetDetectedAgents() {
  cache = null;
  pending = null;
}

async function scan(adapters, config) {
  const all = await Promise.all([...adapters.values()].map(async (a) => {
    let found = null;
    try { found = await a.detect(config.agents?.[a.id] || {}); } catch { /* treated as not available */ }
    const diagnostic = found?.diagnostic;
    if (found?.ok === false) found = null;
    return {
      id: a.id, label: a.label, vendor: a.vendor, runs: a.runs,
      transport: found?.transport || a.transport, approvals: found?.approvals || a.approvals,
      ...(diagnostic && { diagnostic }),
      // run: this project has started it and spoken its protocol on a real machine.
      // registry: the start command comes from the public ACP registry and has not been run here yet.
      support: a.support || 'run',
      supports_profile: a.supports_profile !== false,
      available: Boolean(found), version: found?.version || null, models: found?.models || [], needs_model: Boolean(a.needs_model),
    };
  }));
  return all.filter((a) => a.available || a.support !== 'registry');
}
