// The HTTP server: JSON for calls, text/event-stream for live events, and the static web client.
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, chmodSync, writeFileSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Store } from './store.js';
import { Hub } from './hub.js';
import { createPush } from './push.js';
import { buildAdapters, detectAgents } from './agents/index.js';
import { OPS, bindOps } from './ops.js';
import { llmsTxt, openapi } from './docs.js';
import { ApiError, validate } from './util.js';

const WEB = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.json': 'application/json' };
const SECURITY = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function loadToken(home) {
  const file = join(home, 'token');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  if (existsSync(file)) {
    chmodSync(file, 0o600);
    return readFileSync(file, 'utf8').trim();
  }
  const token = randomBytes(24).toString('base64url');
  writeFileSync(file, token + '\n', { mode: 0o600 });
  return token;
}
function loadConfig(home) { try { return JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')); } catch { return {}; } }

/** Build a host: storage, agents, the hub and an HTTP server that is not listening yet. */
export function createHost({ home, port = 7717, listen = '127.0.0.1', allowHosts = [] } = {}) {
  const config = loadConfig(home);
  const token = loadToken(home);
  const store = new Store(home);
  const adapters = buildAdapters(config);
  detectAgents(adapters, config).catch(() => {}); // warm, so the first screen does not wait on CLI probes
  const hub = new Hub({ store, adapters, config });
  const push = createPush({ home, config: config.push, hub });
  const run = bindOps({ hub, adapters, config, push });
  const routes = OPS.map((op) => ({ op, re: new RegExp(`^${op.path.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)')}$`) }));
  // The names this host answers to. Anything else is refused, which stops DNS rebinding from a web page.
  const allowed = () => {
    const p = server.address()?.port || port;
    return new Set([`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`, `${listen}:${p}`, ...(config.allow_hosts || []), ...allowHosts].flatMap((h) => (/:\d+$/.test(h) ? [h] : [h, `${h}:${p}`])));
  };

  const json = (res, status, body) => { const text = JSON.stringify(body); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY }); res.end(text); };
  const fail = (res, err) => {
    if (err instanceof ApiError) {
      if (err.status === 413) res.setHeader('connection', 'close');
      return json(res, err.status, err.toJSON());
    }
    json(res, 500, { error: { code: 'host_error', message: String(err?.message || err), fix: 'This is a fault in cortex-host. The same call may work again; if not, restart the host.' } });
  };

  function authed(req) {
    const given = Buffer.from((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    const want = Buffer.from(token);
    return given.length === want.length && timingSafeEqual(given, want);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const limit = 2_000_000;
      // An oversized body up to this size is read through and dropped, so the refusal is sent after the
      // upload ends and the client is not reset mid-write. Past it the host refuses at once and closes.
      const drainLimit = 32_000_000;
      let size = 0;
      const chunks = [];
      const oversized = () => new ApiError(413, 'body_too_large', 'The request body is larger than 2 MB.', 'Send a shorter message, or put large content in a file the agent can read.');
      req.on('error', reject);
      if (Number(req.headers['content-length']) > drainLimit) {
        reject(oversized());
        return;
      }
      req.on('data', function append(chunk) {
        size += chunk.length;
        if (size <= limit) {
          chunks.push(chunk);
          return;
        }
        chunks.length = 0;
        if (size > drainLimit) {
          req.off('data', append);
          reject(oversized());
        }
      });
      req.on('end', () => {
        if (size > limit) return reject(oversized());
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) return resolve({});
        try { const v = JSON.parse(text); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object'); resolve(v); }
        catch { reject(new ApiError(400, 'bad_json', 'The request body is not a JSON object.', 'Send one JSON object with the header content-type: application/json.')); }
      });
    });
  }

  function stream(req, res, sessionId, after) {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no', ...SECURITY });
    const send = (ev) => res.write(`${ev.ephemeral ? '' : `id: ${ev.seq}\n`}event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    if (sessionId) {
      for (const ev of store.readEvents(sessionId, after, 1e9)) send(ev);
      const partial = hub.partial(sessionId);
      if (partial) send({ session_id: sessionId, seq: hub.must(sessionId).seq, type: 'message.delta', ephemeral: true, data: { text: partial, snapshot: true } });
    }
    res.write(': ready\n\n');
    const onEvent = (ev) => { if (sessionId ? ev.session_id === sessionId : !ev.ephemeral) send(ev); };
    hub.on('event', onEvent);
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
    req.on('close', () => { clearInterval(beat); hub.off('event', onEvent); });
  }

  function serveStatic(res, pathname) {
    const rel = pathname === '/' ? 'index.html' : normalize(pathname).replace(/^[/\\]+/, '');
    const file = join(WEB, rel);
    if (!file.startsWith(WEB) || !existsSync(file)) return false;
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache', ...SECURITY });
    res.end(readFileSync(file));
    return true;
  }

  const server = createServer(async (req, res) => {
    try {
      const host = String(req.headers.host || '');
      if (!allowed().has(host)) {
        throw new ApiError(421, 'host_not_allowed', `This host does not answer to the name "${host}".`,
          'Use http://127.0.0.1 on the machine itself. To reach it by another name, start it with `cortex-host serve --allow-host <name>`.');
      }
      const url = new URL(req.url, `http://${host}`);
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      const base = `http://${host}`;
      if (req.method === 'GET' && pathname === '/llms.txt') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY }); return res.end(llmsTxt(base)); }
      if (req.method === 'GET' && pathname === '/openapi.json') return json(res, 200, openapi());
      if (!pathname.startsWith('/v1')) {
        if (req.method === 'GET' && serveStatic(res, pathname)) return;
        throw new ApiError(404, 'not_found', `Nothing is served at ${pathname}.`, 'The API is under /v1. Read /llms.txt for the list of operations.');
      }
      if (!authed(req)) {
        throw new ApiError(401, 'unauthorized', 'This call needs the host token.', 'Send the header "Authorization: Bearer <token>". On the host machine, `cortex-host token` prints it.');
      }
      let match = null, pathOk = false;
      for (const r of routes) { const m = r.re.exec(pathname); if (!m) continue; pathOk = true; if (r.op.method === req.method) { match = { op: r.op, params: m.groups || {} }; break; } }
      if (!match) {
        if (pathOk) throw new ApiError(405, 'method_not_allowed', `${req.method} is not available at ${pathname}.`, 'Read /llms.txt for the method each operation uses.');
        throw new ApiError(404, 'not_found', `There is no operation at ${pathname}.`, 'Read /llms.txt for the list of operations.');
      }
      const { op, params } = match;
      const raw = { ...Object.fromEntries(url.searchParams), ...(['POST', 'DELETE'].includes(req.method) ? await readBody(req) : {}), ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, decodeURIComponent(v)])) };
      const input = validate(op.input, raw, op.name);
      const wantsStream = op.stream && (op.streamOnly || String(req.headers.accept || '').includes('text/event-stream'));
      if (wantsStream) {
        if (input.id) hub.must(input.id);
        return stream(req, res, input.id || null, Number(req.headers['last-event-id'] || input.after || 0));
      }
      json(res, 200, await run[op.name](input));
    } catch (err) { fail(res, err); }
  });
  server.on('close', () => { push.close(); hub.shutdown(); });
  return { server, hub, token, config, adapters, port, listen, home };
}
