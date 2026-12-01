// The HTTP server: JSON for calls, text/event-stream for live events, and the static web client.
import { createServer } from 'node:http';
import { readFileSync, existsSync, chmodSync, writeFileSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { claimHostHome } from './host-home.js';
import { Store } from './store.js';
import { Hub } from './hub.js';
import { Peers, PeerReply, forbidden, httpOrigin } from './peers.js';
import { DelegatedSessions } from './delegated.js';
import { Terminals } from './terminals.js';
import { Devices, requireScope } from './devices.js';
import { createPush } from './push.js';
import { buildAdapters, detectAgents } from './agents/index.js';
import { OPS, bindOps, isPairingClaim } from './ops.js';
import { hostGuide, hostOpenapi, readWebAsset } from './assets.js';
import { ApiError, validate } from './util.js';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.json': 'application/json' };
const SECURITY = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function loadToken(home) {
  const file = join(home, 'token');
  const replacing = existsSync(file);
  if (replacing) {
    chmodSync(file, 0o600);
    const stored = readFileSync(file, 'utf8').trim();
    if (stored) return stored;
  }
  const token = randomBytes(24).toString('base64url');
  writeFileSync(file, token + '\n', { mode: 0o600 });
  if (replacing) console.error('cortex-host replaced an empty owner token. Open the host with the new token.');
  return token;
}
function loadConfig(home) { try { return JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')); } catch { return {}; } }

/** Build a host: storage, agents, the hub and an HTTP server that is not listening yet. */
export function createHost({ home, port = 7717, listen = '127.0.0.1', allowHosts = [] } = {}) {
  const claim = claimHostHome(home);
  const { release } = claim;
  try { return buildHost({ home: claim.home, port, listen, allowHosts }, release); }
  catch (error) { release(); throw error; }
}

function buildHost({ home, port, listen, allowHosts }, release) {
  let closed = false;
  const config = loadConfig(home);
  const token = loadToken(home);
  const origins = new Set(Array.isArray(config.browser_origins) ? config.browser_origins.map(httpOrigin).filter(Boolean) : []);
  const webSecurity = origins.size ? {
    ...SECURITY, 'content-security-policy': SECURITY['content-security-policy'].replace("connect-src 'self';", `connect-src 'self' ${[...origins].join(' ')};`),
  } : SECURITY;
  const streams = new Map();
  const inFlight = new Map();
  const devices = new Devices(home, token, (id) => {
    for (const entry of streams.get(id) || []) {
      if (typeof entry === 'function') entry();
      else entry.end();
    }
    streams.delete(id);
    for (const controller of inFlight.get(id) || []) controller.abort();
    inFlight.delete(id);
  });
  const store = new Store(home);
  const adapters = buildAdapters(config);
  detectAgents(adapters, config).catch(() => {}); // warm, so the first screen does not wait on CLI probes
  const hub = new Hub({ store, adapters, config });
  const push = createPush({ home, config: config.push, hub, deviceActive: (id) => devices.active(id) });
  const peers = new Peers(home, OPS);
  const delegated = new DelegatedSessions(hub, peers);
  const terminals = new Terminals();
  const run = bindOps({ hub, adapters, config, push, devices, peers, delegated, terminals });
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

  function requireToken(identity) {
    if (!identity || identity.revoked_at) {
      throw new ApiError(401, 'unauthorized', 'This call needs a valid host or device token.',
        'Send the header "Authorization: Bearer <token>". Use a current pairing or run `cortex-host token` on the host machine.');
    }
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

  function trackStream(res, deviceId) {
    if (!streams.has(deviceId)) streams.set(deviceId, new Set());
    streams.get(deviceId).add(res);
    res.once('close', () => {
      const active = streams.get(deviceId);
      active?.delete(res);
      if (!active?.size) streams.delete(deviceId);
    });
  }

  async function sendPeer(res, reply, deviceId) {
    const live = !Buffer.isBuffer(reply.body);
    if (live) trackStream(res, deviceId);
    res.writeHead(reply.status, {
      ...SECURITY, 'content-type': reply.contentType, 'cache-control': 'no-store',
      ...(live ? { 'x-accel-buffering': 'no' } : {}),
    });
    if (live) await pipeline(reply.body, res).catch(() => {});
    else res.end(reply.body);
  }

  function streamHeaders(res, cache = 'no-cache, no-transform') {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': cache, 'x-accel-buffering': 'no', ...SECURITY });
  }

  function stream(res, sessionId, after, deviceId) {
    streamHeaders(res);
    const write = (text) => { if (!res.destroyed && !res.writableEnded) res.write(text); };
    const send = (ev) => {
      write(`${ev.ephemeral ? '' : `id: ${ev.seq}\n`}event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    };
    if (sessionId) {
      for (const ev of hub.replay(sessionId, after, 1e9)) send(ev);
      const partial = hub.partial(sessionId);
      if (partial) send({ session_id: sessionId, seq: hub.must(sessionId).seq, type: 'message.delta', ephemeral: true, data: { text: partial, snapshot: true } });
    }
    write(': ready\n\n');
    const onEvent = (ev) => { if (sessionId ? ev.session_id === sessionId : !ev.ephemeral) send(ev); };
    hub.on('event', onEvent);
    const beat = setInterval(() => write(': keep-alive\n\n'), 15000);
    function detach() {
      clearInterval(beat);
      hub.off('event', onEvent);
      const active = streams.get(deviceId);
      active?.delete(cancel);
      if (active?.size === 0) streams.delete(deviceId);
    }
    function cancel() {
      detach();
      res.destroy();
    }
    if (deviceId) {
      if (!streams.has(deviceId)) streams.set(deviceId, new Set());
      streams.get(deviceId).add(cancel);
    }
    res.once('close', detach);
  }

  function terminalStream(res, terminal, deviceId) {
    streamHeaders(res, 'no-store, no-transform');
    trackStream(res, deviceId);
    const beat = setInterval(() => { if (!res.writableEnded) res.write(': keep-alive\n\n'); }, 15000);
    const unfollow = terminal.follow((data, state) => {
      if (res.writableEnded || res.destroyed) return;
      // A slow client can attach again and replay the latest output.
      if (res.writableLength > 2 * 1024 * 1024) return res.destroy();
      res.write(`event: output\ndata: ${JSON.stringify({
        encoding: 'base64', data: data.toString('base64'), ...(state ? { state } : {}),
      })}\n\n`);
    }, () => res.end());
    if (!res.destroyed) res.write(': ready\n\n');
    res.on('close', () => { clearInterval(beat); unfollow(); });
  }

  function serveStatic(res, pathname) {
    const rel = pathname === '/' ? 'index.html' : normalize(pathname).replace(/^[/\\]+/, '');
    const content = readWebAsset(rel);
    if (content === null) return false;
    res.writeHead(200, { 'content-type': TYPES[extname(rel)] || 'application/octet-stream', 'cache-control': 'no-cache', ...webSecurity });
    res.end(content);
    return true;
  }

  function requireOpen() {
    if (closed) throw new ApiError(503, 'host_closed', 'This host has shut down.', 'Start a new host.');
  }

  async function handle(req, res) {
    try {
      requireOpen();
      const host = String(req.headers.host || '');
      if (!allowed().has(host)) {
        throw new ApiError(421, 'host_not_allowed', `This host does not answer to the name "${host}".`,
          'Use http://127.0.0.1 on the machine itself. To reach it by another name, start it with `cortex-host serve --allow-host <name>`.');
      }
      const url = new URL(req.url, `http://${host}`);
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      const base = `http://${host}`;
      if (req.method === 'GET' && pathname === '/llms.txt') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY }); return res.end(hostGuide(base)); }
      if (req.method === 'GET' && pathname === '/openapi.json') return json(res, 200, hostOpenapi());
      if (!pathname.startsWith('/v1')) {
        if (req.method === 'GET' && serveStatic(res, pathname)) return;
        throw new ApiError(404, 'not_found', `Nothing is served at ${pathname}.`, 'The API is under /v1. Read /llms.txt for the list of operations.');
      }
      if (origins.size) res.setHeader('vary', 'Origin');
      if (origins.has(req.headers.origin)) {
        res.setHeader('access-control-allow-origin', req.headers.origin);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'access-control-allow-methods': 'GET, POST, PUT, DELETE',
            'access-control-allow-headers': 'Authorization, Content-Type, Last-Event-ID',
          });
          return res.end();
        }
      }
      let match = null, pathOk = false;
      for (const r of routes) { const m = r.re.exec(pathname); if (!m) continue; pathOk = true; if (r.op.method === req.method) { match = { op: r.op, params: m.groups || {} }; break; } }
      const byCode = isPairingClaim(match?.op);
      const header = req.headers.authorization;
      const needsToken = !byCode || header !== undefined;
      const identity = devices.authenticate((header || '').replace(/^Bearer(?:\s+|$)/i, ''));
      if (needsToken) requireToken(identity);
      if (!match) {
        if (pathOk) throw new ApiError(405, 'method_not_allowed', `${req.method} is not available at ${pathname}.`, 'Read /llms.txt for the method each operation uses.');
        throw new ApiError(404, 'not_found', `There is no operation at ${pathname}.`, 'Read /llms.txt for the list of operations.');
      }
      const { op, params } = match;
      requireScope(identity, op.scope, byCode);
      if (byCode) {
        devices.checkClaimRate();
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
          throw new ApiError(415, 'json_required', 'Pairing requires a JSON request body.',
            'Send the code in the POST body with Content-Type: application/json.');
        }
      }
      const body = ['POST', 'PUT', 'DELETE'].includes(req.method) ? await readBody(req) : {};
      requireOpen();
      if (needsToken) requireToken(identity);
      // Pairing codes belong in the body so they do not enter request URLs.
      const raw = byCode ? body : { ...(op.bodyOnly ? {} : Object.fromEntries(url.searchParams)), ...body, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, decodeURIComponent(v)])) };
      if (op.name === 'peers.add') raw.token = Object.hasOwn(body, 'token') ? body.token : undefined;
      let input;
      if (byCode) devices.checkClaimRate();
      try { input = validate(op.input, raw, op.name); }
      catch (err) { if (byCode) devices.recordClaimFailure(); throw err; }
      devices.seen(identity);
      const wantsStream = op.stream && (op.streamOnly || String(req.headers.accept || '').includes('text/event-stream'));
      const fromPeer = req.headers['x-cortex-peer-call'] === '1';
      if (fromPeer && (/^(peers|devices|terminals)\./.test(op.name) || op.name === 'events.feed')) throw forbidden();
      const context = { identity, fromPeer };
      const memoryReply = op.name === 'memory.propose' || (op.name === 'peers.call' && input.op === 'memory.propose');
      if (memoryReply) context.recheck = () => requireToken(identity);
      const pointer = input.id && /^(sessions|git)\./.test(op.name) ? delegated.pointer(input.id) : null;
      if (pointer || op.name.startsWith('peers.') || input.peer || (op.name === 'memory.propose' && fromPeer) ||
          (op.name === 'permissions.decide' && input.id.includes(':'))) {
        const abort = new AbortController();
        if (identity.id) {
          if (!inFlight.has(identity.id)) inFlight.set(identity.id, new Set());
          inFlight.get(identity.id).add(abort);
          const untrack = () => {
            const active = inFlight.get(identity.id);
            active?.delete(abort);
            if (!active?.size) inFlight.delete(identity.id);
          };
          res.once('finish', untrack);
          res.once('close', untrack);
        }
        if (res.destroyed) abort.abort();
        else res.once('close', () => abort.abort());
        context.signal = abort.signal;
        context.recheck = () => requireToken(identity);
      }
      if (op.name === 'devices.pair') {
        // A configured public origin is authoritative. Otherwise only a matching HTTPS Origin can
        // upgrade links, because an unrelated browser origin says nothing about this request's transport.
        const httpsBase = new URL(`https://${host}`).origin;
        context.base = httpOrigin(config.public_origin) ||
          (req.headers.origin === httpsBase ? httpsBase : new URL(base).origin);
      }
      if (wantsStream && !pointer) {
        if (op.name === 'terminals.output') return terminalStream(res, run[op.name](input), identity.id);
        if (input.id) hub.must(input.id);
        return stream(res, input.id || null, Number(req.headers['last-event-id'] || input.after || 0), identity.id);
      }
      if (pointer && wantsStream && req.headers['last-event-id'] !== undefined) input.after = Number(req.headers['last-event-id']) || 0;
      const result = pointer
        ? await delegated.call(pointer, op.name, input, context, { stream: wantsStream })
        : await run[op.name](input, context);
      context.recheck?.();
      if (needsToken && (req.method === 'GET' || memoryReply)) requireToken(identity);
      if (result instanceof PeerReply) return sendPeer(res, result, identity.id);
      json(res, 200, result);
    } catch (err) { if (!res.destroyed) fail(res, err); }
  }
  const requests = new Set();
  const server = createServer((req, res) => {
    const pending = handle(req, res);
    requests.add(pending);
    const settled = () => requests.delete(pending);
    pending.then(settled, settled);
  });
  const stopped = Promise.withResolvers();
  let terminalsStopped = Promise.resolve();
  server.once('close', () => {
    closed = true;
    push.close();
    Promise.allSettled([terminalsStopped, hub.shutdown(), ...requests]).then(() => {
      try { release(); stopped.resolve(); } catch (err) { stopped.reject(err); }
    });
  });
  // Start terminal teardown before waiting for HTTP streams to finish.
  const closeServer = server.close.bind(server);
  server.close = (callback) => {
    terminalsStopped = terminals.shutdown();
    const halted = Promise.allSettled([terminalsStopped, hub.shutdown()]);
    return closeServer(callback && ((error) => { halted.then(() => callback.call(server, error)); }));
  };
  stopped.promise.catch(() => {});
  return { server, hub, terminals, token, config, adapters, port, listen, home, stopped: stopped.promise };
}
