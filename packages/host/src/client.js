// The HTTP client the CLI and the MCP server share. They hold no logic of their own:
// both turn a named operation into the same request the browser and the phone send.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { OPS, isPairingClaim } from './ops.js';
import { ApiError } from './util.js';

export const hostHome = () => process.env.CORTEX_HOST_HOME || join(homedir(), '.cortex', 'host');
export const hostPort = (override) => Number(override || process.env.CORTEX_HOST_PORT || 7717);
export const baseUrl = (port = hostPort()) => (process.env.CORTEX_HOST_URL || `http://127.0.0.1:${port}`).replace(/\/$/, '');
export function readToken() {
  if (process.env.CORTEX_HOST_TOKEN) return process.env.CORTEX_HOST_TOKEN;
  try { return readFileSync(join(hostHome(), 'token'), 'utf8').trim(); } catch { return ''; }
}

export async function callOp(name, input = {}, { base = baseUrl(), token } = {}) {
  const op = OPS.find((o) => o.name === name);
  if (!op) throw new ApiError(404, 'unknown_operation', `No operation named "${name}".`, `Use one of: ${OPS.map((o) => o.name).join(', ')}.`);
  if (op.streamOnly) throw new ApiError(400, 'stream_only', `${name} is a live HTTP feed.`, `Open ${op.path} over HTTP with the host token.`);
  const rest = { ...input };
  const path = op.path.replace(/\{(\w+)\}/g, (_, key) => {
    const v = rest[key]; delete rest[key];
    if (v === undefined || v === '') throw new ApiError(400, 'missing_field', `${name} needs "${key}".`, `Send "${key}": ${op.input[key]?.description || ''}`, key);
    return encodeURIComponent(v);
  });
  let url = base + path, body;
  if (op.method === 'GET' || op.method === 'DELETE') {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(rest)) if (v !== undefined && v !== null) q.set(k, Array.isArray(v) ? v.join(',') : String(v));
    if ([...q].length) url += `?${q}`;
  } else body = JSON.stringify(rest);
  let res;
  const headers = { 'content-type': 'application/json' };
  if (!isPairingClaim(op)) headers.authorization = `Bearer ${token === undefined ? readToken() : token}`;
  const redirect = /^(devices|peers|terminals)\./.test(op.name) ? 'error' : undefined;
  try {
    if (op.name === 'devices.pair') headers.origin = new URL(base).origin;
    res = await fetch(url, { method: op.method, headers, body, redirect });
  }
  catch { throw new ApiError(503, 'host_unreachable', `No cortex-host is answering at ${base}.`, 'Start it with `cortex-host serve`, or set CORTEX_HOST_URL to where it runs.'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = data.error || {}; throw new ApiError(res.status, e.code || 'http_error', e.message || `HTTP ${res.status}`, e.fix, e.field); }
  return data;
}
