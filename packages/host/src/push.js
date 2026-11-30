import { ECDH } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, linkSync, mkdirSync, openSync,
  readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError, newId } from './util.js';
import { encryptPush, generateVapidKey, loadVapidKey, vapidAuthorization } from './web-push.js';

const BROWSER_PUSH_HOSTS = [
  'web.push.apple.com',
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'notify.windows.com',
  '*.notify.windows.com',
];

function endpointUrl(value, extras) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password || url.href.includes('#')) return null;
  const extra = extras.has(url.href);
  if (extra && url.protocol === 'http:' && url.hostname === '127.0.0.1') return url;
  if (url.protocol !== 'https:') return null;
  if (extra || (!url.port && BROWSER_PUSH_HOSTS.some((host) =>
    host.startsWith('*.') ? url.hostname.endsWith(host.slice(1)) : url.hostname === host))) return url;
  return null;
}

function badField(field, message, fix) {
  return new ApiError(400, 'bad_field', message, fix, field);
}

function subscriptionKeys(keys) {
  const decode = (field, length, pattern) => {
    const value = keys?.[field];
    if (typeof value === 'string' && pattern.test(value)) {
      const decoded = Buffer.from(value, 'base64url');
      if (decoded.length === length && decoded.toString('base64url') === value) return decoded;
    }
    return null;
  };
  const p256dh = decode('p256dh', 65, /^[\w-]{87}$/);
  try {
    if (p256dh?.[0] !== 4) throw new Error('Expected an uncompressed point');
    ECDH.convertKey(p256dh, 'prime256v1');
  } catch {
    throw badField('keys.p256dh', 'The browser push public key is invalid.', 'Send the uncompressed P-256 public key as base64url.');
  }
  if (!decode('auth', 16, /^[\w-]{22}$/)) {
    throw badField('keys.auth', 'The browser push authentication secret is invalid.', 'Send the 16-byte authentication secret as base64url.');
  }
  return { p256dh: keys.p256dh, auth: keys.auth };
}

function readPrivate(file, fallback) {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw new Error('Safe push state file opens are unavailable');
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Expected a regular push state file');
    if ((stat.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

function writePrivate(file, value, publish = renameSync) {
  const tmp = `${file}.${newId('tmp')}`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify(value) + '\n');
    } finally { closeSync(fd); }
    publish(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

function storageError() {
  return new ApiError(500, 'push_storage_error', 'The host could not read or write its push data.',
    'Check the host folder and its push files, then restart the host.');
}

export function createPush({ home, config = {}, hub, deviceActive }) {
  const extras = new Set((Array.isArray(config?.extra_endpoints) ? config.extra_endpoints : [])
    .filter((value) => typeof value === 'string').flatMap((value) => {
      try { return [new URL(value).href]; } catch { return []; }
    }));
  const subject = config?.subject ?? 'https://cortex.onl';
  const file = join(home, 'push-subscriptions.json');
  const keyFile = join(home, 'vapid.json');
  const lock = join(home, 'push-subscriptions.lock');
  const shutdown = new AbortController();
  let vapid;

  function all() {
    try { return new Map(readPrivate(file, []).map((sub) => [sub.id, sub])); }
    catch { throw storageError(); }
  }

  // Reads use the last published snapshot. Only writers need to hold the directory lock.
  function update(change) {
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch (err) {
      if (err.code === 'EEXIST') {
        throw new ApiError(503, 'push_storage_busy', 'The push subscription store is locked.',
          'Retry the request. If the lock persists after stopping every host using this folder, remove the empty push-subscriptions.lock directory.');
      }
      throw storageError();
    }
    try {
      const next = all();
      const result = change(next);
      if (result) writePrivate(file, [...next.values()]);
      return result;
    } catch (err) {
      throw err instanceof ApiError ? err : storageError();
    } finally {
      try { rmdirSync(lock); } catch { throw storageError(); }
    }
  }

  function key() {
    if (vapid) return vapid;
    try {
      let jwk = readPrivate(keyFile, null);
      if (!jwk) {
        jwk = generateVapidKey();
        // Publish a complete file without replacing a key made by another process.
        try { writePrivate(keyFile, jwk, linkSync); }
        catch (err) {
          if (err.code !== 'EEXIST') throw err;
          jwk = readPrivate(keyFile, null);
        }
      }
      vapid = loadVapidKey(jwk);
      return vapid;
    } catch { throw storageError(); }
  }

  const ownedBy = (sub, deviceId) => deviceId === undefined || sub.device_id === deviceId;
  const active = (sub) => sub.device_id === undefined || deviceActive(sub.device_id);

  function subscribe({ endpoint, keys, name, registration_id }, deviceId) {
    const url = endpointUrl(endpoint, extras);
    if (!url) {
      throw badField('endpoint', 'The push endpoint is not allowed.',
        'Use an HTTPS browser push service endpoint or an endpoint explicitly allowed in the host config.');
    }
    const checkedKeys = subscriptionKeys(keys);
    if (registration_id !== undefined && !/^push_[a-f0-9]{32}$/.test(registration_id)) {
      throw badField('registration_id', 'The push registration ID is invalid.', 'Use push_ followed by 32 lowercase hexadecimal digits.');
    }
    contact();
    return update((next) => {
      const existing = [...next.values()].find((sub) => sub.endpoint === url.href);
      if (existing && active(existing) && existing.device_id !== deviceId) {
        throw new ApiError(409, 'push_subscription_in_use', 'This subscription is registered to another credential.',
          'Turn browser notifications off and back on to create a new subscription.');
      }
      const id = registration_id ?? existing?.id ?? newId('push');
      if (next.has(id) && id !== existing?.id) {
        throw new ApiError(409, 'push_registration_id_in_use', 'The push registration ID is already in use.',
          'Generate a new registration ID and retry.', 'registration_id');
      }
      const sub = { id, endpoint: url.href, keys: checkedKeys, name: name ?? null, revision: newId('rev') };
      if (deviceId !== undefined) sub.device_id = deviceId;
      key();
      if (existing && id !== existing.id) next.delete(existing.id);
      next.set(id, sub);
      return view(sub);
    });
  }

  function view({ id, endpoint, name }) {
    return { id, origin: new URL(endpoint).origin, name };
  }

  function remove(id, matches) {
    return update((next) => {
      const current = next.get(id);
      if (!current || !matches(current)) return false;
      return next.delete(id);
    });
  }

  async function send(sub, url, payload, vapidKey, vapidSubject) {
    let status;
    try {
      const res = await fetch(url, {
        method: 'POST', redirect: 'error',
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(10_000)]),
        headers: {
          authorization: vapidAuthorization(vapidKey, url.origin, vapidSubject),
          'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '300',
        },
        body: encryptPush(sub.keys, payload),
      });
      status = res.status;
      await res.body?.cancel().catch(() => {});
    } catch { return 'failed'; }
    if (status === 404 || status === 410) {
      // A response to an older registration must not delete a refresh by another host.
      try { return remove(sub.id, (current) => current.revision === sub.revision) ? 'removed' : 'failed'; }
      catch { return 'failed'; }
    }
    return status >= 200 && status < 300 ? 'sent' : 'failed';
  }

  function contact() {
    try {
      const url = new URL(subject);
      if (typeof subject === 'string' && !url.username && !url.password &&
          (url.protocol === 'https:' || (url.protocol === 'mailto:' && url.pathname))) return subject;
    } catch { /* A malformed value is reported without including its contents. */ }
    throw new ApiError(500, 'bad_push_config', 'The VAPID contact is invalid.',
      'Set push.subject to an HTTPS or mailto URL in the host config, then restart the host.');
  }

  function visible(deviceId) {
    return [...all().values()].filter((sub) => ownedBy(sub, deviceId) && active(sub));
  }

  async function deliver(payload, deviceId) {
    const results = { sent: 0, removed: 0, failed: 0 };
    const targets = visible(deviceId);
    if (!targets.length) return results;
    const vapidSubject = contact();
    const vapidKey = key();
    await Promise.all(targets.map(async (sub) => {
      const url = endpointUrl(sub.endpoint, extras);
      const result = url ? await send(sub, url, payload, vapidKey, vapidSubject) : 'failed';
      results[result]++;
    }));
    return results;
  }

  function notify(event) {
    if (event.type !== 'permission.requested' || event.race_id) return;
    deliver({ type: 'approval_waiting', session_id: event.session_id, permission_id: event.data.id }).catch(() => {});
  }
  hub.on('event', notify);
  return {
    key: () => {
      contact();
      return { public_key: key().publicKey };
    },
    subscribe,
    list: (deviceId) => ({ subscriptions: visible(deviceId).map(view) }),
    unsubscribe: (id, deviceId) => ({ removed: remove(id, (sub) => ownedBy(sub, deviceId)) }),
    test: (deviceId) => deliver({ type: 'test' }, deviceId),
    close: () => { hub.off('event', notify); shutdown.abort(); },
  };
}
