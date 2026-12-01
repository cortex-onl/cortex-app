import { ECDH } from 'node:crypto';
import { mkdirSync, rmdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pushDirectory, readPrivate, writePrivate } from './push-storage.js';
import { ApiError, newId } from './util.js';
import { encryptPush, generateVapidKey, loadVapidKey, vapidAuthorization } from './web-push.js';

const BROWSER_PUSH_HOSTS = [
  'web.push.apple.com',
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'notify.windows.com',
  '*.notify.windows.com',
];

const HOST_SUBSCRIPTIONS = 64;
const CREDENTIAL_SUBSCRIPTIONS = 8;
const CREDENTIAL_LIMIT_FIX = 'Call push.list and use push.unsubscribe to remove this credential\'s subscriptions, including rows marked not eligible, until at most eight remain. A refresh of a remaining subscription is then accepted. A new endpoint needs fewer than eight.';
const CONCURRENT_SENDS = 4;
const QUEUED_SENDS = 128;
const TEST_INTERVAL_MS = 5000;

function endpointUrl(value, extras) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.href.length > 4096 || url.username || url.password || url.href.includes('#')) return null;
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

function storageError() {
  return new ApiError(500, 'push_storage_error', 'The host could not read or write its push data.',
    'Check that the host folder is private, its parents are trusted, and its push files are owned regular files, then restart the host.');
}

export function createPush({ home, config = {}, hub, deviceActive }) {
  const extras = new Set((Array.isArray(config?.extra_endpoints) ? config.extra_endpoints : [])
    .filter((value) => typeof value === 'string').flatMap((value) => {
      try { return [new URL(value).href]; } catch { return []; }
    }));
  const subject = config?.subject ?? 'https://cortex.onl';
  const shutdown = new AbortController();
  const queue = [];
  const lastTest = new Map();
  let directory, vapid, running = 0;

  function path(name) {
    try {
      directory ??= pushDirectory(home);
      return directory(name);
    } catch { throw storageError(); }
  }

  const subscriptionFile = () => path('push-subscriptions.json');

  function all() {
    try { return new Map(readPrivate(subscriptionFile(), []).map((sub) => [sub.id, sub])); }
    catch { throw storageError(); }
  }

  function locked(action) {
    try { mkdirSync(path('push-subscriptions.lock'), { mode: 0o700 }); }
    catch (err) {
      if (err.code === 'EEXIST') {
        throw new ApiError(503, 'push_storage_busy', 'The push subscription store is locked.',
          'Retry the request. If the lock persists after stopping every host using this folder, remove the empty push-subscriptions.lock directory.');
      }
      throw storageError();
    }
    try { return action(); }
    catch (err) { throw err instanceof ApiError ? err : storageError(); }
    finally {
      try { rmdirSync(path('push-subscriptions.lock')); } catch { throw storageError(); }
    }
  }

  function update(change) {
    return locked(() => {
      const next = all();
      const result = change(next);
      if (result) writePrivate(subscriptionFile(), [...next.values()]);
      return result;
    });
  }

  function key(alreadyLocked = false) {
    const keyFile = path('vapid.json');
    if (vapid) return vapid;
    try {
      let jwk = readPrivate(keyFile, null);
      if (!jwk) {
        const loadOrCreate = () => {
          const file = path('vapid.json');
          const stored = readPrivate(file, null);
          if (stored) return stored;
          const generated = generateVapidKey();
          writePrivate(file, generated);
          return generated;
        };
        jwk = alreadyLocked ? loadOrCreate() : locked(loadOrCreate);
      }
      vapid = loadVapidKey(jwk);
      return vapid;
    } catch (err) { throw err instanceof ApiError ? err : storageError(); }
  }

  const ownedBy = (sub, deviceId) => deviceId === undefined || sub.device_id === deviceId;
  const active = (sub) => sub.device_id === undefined || deviceActive?.(sub.device_id);
  const eligible = (sub) => active(sub) && endpointUrl(sub.endpoint, extras);

  function subscribe({ endpoint, keys, name, registration_id }, deviceId) {
    const url = endpointUrl(endpoint, extras);
    if (!url) {
      throw badField('endpoint', 'The push endpoint is not allowed.',
        'Use an HTTPS browser push service endpoint or an endpoint explicitly allowed in the host config.');
    }
    if (name?.length > 128) throw badField('name', 'The push device name is too long.', 'Use at most 128 characters.');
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
      const addsRow = !existing || existing.device_id !== deviceId;
      // Every stored row for this credential counts, eligible under the current config or not.
      const storedForCredential = [...next.values()].filter((row) => row.device_id === deviceId).length;
      if (storedForCredential > CREDENTIAL_SUBSCRIPTIONS) {
        throw new ApiError(409, 'push_subscription_limit', 'The push subscription limit has been reached.',
          CREDENTIAL_LIMIT_FIX);
      }
      if (addsRow && storedForCredential >= CREDENTIAL_SUBSCRIPTIONS) {
        throw new ApiError(409, 'push_subscription_limit', 'The push subscription limit has been reached.',
          'Remove an unused subscription before registering a new one.');
      }
      if (!existing && next.size >= HOST_SUBSCRIPTIONS) {
        for (const row of next.values()) if (!eligible(row)) next.delete(row.id);
      }
      if (!existing && next.size >= HOST_SUBSCRIPTIONS) {
        throw new ApiError(409, 'push_subscription_limit', 'The push subscription limit has been reached.',
          'Remove an unused subscription before registering a new one.');
      }
      key(true);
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
      for (const delay of [0, 25, 100, 250]) {
        if (shutdown.signal.aborted) break;
        if (delay) {
          try { await sleep(delay, undefined, { signal: shutdown.signal }); }
          catch { break; }
        }
        try { return remove(sub.id, (current) => current.revision === sub.revision) ? 'removed' : 'failed'; }
        catch (err) { if (err.code !== 'push_storage_busy') break; }
      }
      return 'failed';
    }
    return status >= 200 && status < 300 ? 'sent' : 'failed';
  }

  function contact() {
    try {
      const url = new URL(subject);
      if (typeof subject === 'string' && !/[\s\\]/.test(subject) && !url.username && !url.password) {
        if (/^https:\/\/[^/?#]/i.test(subject) && url.protocol === 'https:' && url.hostname) return subject;
        if (/^mailto:/i.test(subject) && !/[?#]/.test(subject)) {
          const mailbox = decodeURIComponent(url.pathname);
          const atom = "[a-z0-9!$&'*+/=^_`{|}~%#?-]+";
          const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
          const address = new RegExp(`^${atom}(?:\\.${atom})*@${label}(?:\\.${label})*$`, 'i');
          if (mailbox.length <= 254 && mailbox.split('@')[0].length <= 64 && address.test(mailbox)) return subject;
        }
      }
    } catch { /* A malformed value is reported without including its contents. */ }
    throw new ApiError(500, 'bad_push_config', 'The VAPID contact is invalid.',
      'Set push.subject to an absolute HTTPS URL or a mailto URL with one mailbox in the host config, then restart the host.');
  }

  function visible(deviceId) {
    return [...all().values()].filter((sub) => ownedBy(sub, deviceId) && eligible(sub));
  }

  // A credential can see its own ineligible rows. The owner still sees every eligible row,
  // and does not see another credential's ineligible rows.
  function listed(deviceId) {
    return [...all().values()].filter((sub) => {
      const own = deviceId === undefined ? sub.device_id === undefined : sub.device_id === deviceId;
      if (own && !eligible(sub)) return true;
      return eligible(sub) && (deviceId === undefined || own);
    });
  }

  function drain() {
    while (running < CONCURRENT_SENDS && queue.length) {
      const { run, resolve } = queue.shift();
      running++;
      void run().then(resolve, () => resolve('failed')).finally(() => {
        running--;
        drain();
      });
    }
  }

  function enqueue(run) {
    if (shutdown.signal.aborted || queue.length >= QUEUED_SENDS) return undefined;
    return new Promise((resolve) => {
      queue.push({ run, resolve });
      drain();
    });
  }

  async function deliver(payload, targets) {
    const results = { sent: 0, removed: 0, failed: 0 };
    if (!targets.length) return results;
    const vapidSubject = contact();
    const vapidKey = key();
    const sends = [];
    for (const sub of targets) {
      const result = enqueue(async () => {
        const current = all().get(sub.id);
        const url = current && current.revision === sub.revision && eligible(current);
        return url ? send(sub, url, payload, vapidKey, vapidSubject) : 'failed';
      });
      if (result) sends.push(result.then((outcome) => { results[outcome]++; }));
      else results.failed++;
    }
    await Promise.all(sends);
    return results;
  }

  function test(deviceId) {
    const now = performance.now();
    for (const [id, at] of lastTest) if (now - at >= TEST_INTERVAL_MS) lastTest.delete(id);
    if (lastTest.has(deviceId)) {
      throw new ApiError(429, 'push_test_rate_limit', 'A test notification was requested recently.',
        'Wait five seconds between push tests for this credential.');
    }
    const targets = visible(deviceId);
    if (targets.length) lastTest.set(deviceId, now);
    return deliver({ type: 'test' }, targets);
  }

  async function notify(event) {
    if (event.type !== 'permission.requested' || event.race_id) return;
    const type = event.data.agent === 'codex' ? 'approval_review' : 'approval_waiting';
    try {
      await deliver({ type, session_id: event.session_id, permission_id: event.data.id }, visible());
    } catch { /* An unavailable push store must not interrupt an approval. */ }
  }
  hub.on('event', notify);
  return {
    key: () => {
      contact();
      return { public_key: key().publicKey };
    },
    subscribe,
    list: (deviceId) => {
      const subscriptions = listed(deviceId).map((sub) => {
        const row = view(sub);
        if (!eligible(sub)) row.eligible = false;
        return row;
      });
      if (subscriptions.length) contact();
      return { subscriptions };
    },
    unsubscribe: (id, deviceId) => ({ removed: remove(id, (sub) => ownedBy(sub, deviceId)) }),
    test,
    close: () => {
      hub.off('event', notify);
      shutdown.abort();
      for (const { resolve } of queue.splice(0)) resolve('failed');
    },
  };
}
