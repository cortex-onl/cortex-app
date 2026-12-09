import { pushEnabled, readPushSettingsState, writePushState } from './push-state.js';

function unavailable() {
  if (!window.isSecureContext) return 'Web Push needs a secure browser context. Open this host over HTTPS.';
  if (!('serviceWorker' in navigator)) return 'This browser does not support Web Push.';
  if (!matchMedia('(display-mode: standalone)').matches && navigator.standalone !== true) {
    return 'Install Cortex as a web app and open it there to turn on notifications.';
  }
  if (!('PushManager' in window) || !('Notification' in window) || !('indexedDB' in window) || !navigator.locks) {
    return 'This browser does not support Web Push settings.';
  }
  return '';
}

const withSettingsLock = (action) => navigator.locks.request('cortex-push-settings', action);
const subscriptionPath = (id) => `/v1/push/subscriptions/${encodeURIComponent(id)}`;
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const fingerprint = async (token) => hex(new Uint8Array(
  await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));

const subscriptionsPath = '/v1/push/subscriptions';

async function registered(api, id) {
  const { subscriptions } = await api('GET', subscriptionsPath);
  return subscriptions.some((sub) => sub.id === id && sub.eligible !== false);
}

export async function pushActive(token, api) {
  if (!window.isSecureContext || !('indexedDB' in window)) return false;
  try {
    const state = await readPushSettingsState();
    if (!pushEnabled(state, token)) return false;
    const registration = await navigator.serviceWorker?.getRegistration('/');
    const subscription = await registration?.pushManager?.getSubscription();
    return Boolean(subscription && (!state.endpoint || state.endpoint === subscription.endpoint)
      && await registered(api, state.id));
  } catch { return false; }
}

async function removalState(saved, token) {
  if (saved.phase === 'removing') {
    // Older builds dropped the cleanup credential when turning off in the same login.
    if (saved.id && token && (!('cleanupToken' in saved) || (saved.legacy && saved.cleanupToken !== token))) {
      return { ...saved, cleanupToken: token, legacy: true };
    }
    return saved;
  }
  const cleanupToken = saved.token ?? saved.cleanupToken ??
    (saved.phase === 'enabling' && token && saved.credential === await fingerprint(token) ? token : undefined);
  return { phase: 'removing', id: saved.id, endpoint: saved.endpoint, cleanupToken };
}

async function finishRemoval(saved, getManager, save, api) {
  let failure;
  if (saved.id) {
    try {
      if (!saved.cleanupToken) throw new Error('The previous notification credential is unavailable.');
      const oldApi = (method, path) => api(method, path, undefined, saved.cleanupToken);
      const { removed } = await oldApi('DELETE', subscriptionPath(saved.id));
      // A repeated DELETE may follow a lost success response or host-side expiration.
      if (removed !== true && (removed !== false || saved.legacy || await registered(oldApi, saved.id))) {
        throw new Error('The host did not confirm notification removal.');
      }
      await save({ phase: 'removing', endpoint: saved.endpoint });
    } catch (err) { failure = err; }
  }
  try {
    const manager = await getManager();
    const subscription = await manager?.getSubscription();
    if (subscription && (!saved.endpoint || subscription.endpoint === saved.endpoint)) {
      if (await subscription.unsubscribe() === false &&
          (await manager.getSubscription())?.endpoint === subscription.endpoint) {
        throw new Error('The browser did not remove its notification subscription.');
      }
    }
  } catch (err) { failure ??= err; }
  if (failure) {
    throw new Error('Could not finish turning off notifications. Reconnect to the host and try again.',
      { cause: failure });
  }
  await save(null);
}

export async function resetPushSettings({ api, keepToken, currentToken, isCurrent, onClean = () => {} }) {
  const reset = async () => {
    if (!isCurrent()) return;
    let issue;
    const saved = await readPushSettingsState();
    if (saved && !(keepToken && (pushEnabled(saved, keepToken) ||
        (saved.phase === 'enabling' && saved.credential === await fingerprint(keepToken))))) {
      const removing = await removalState(saved, currentToken);
      const save = (value) => writePushState(value, isCurrent);
      await save(removing); // Disable worker actions before attempting either cleanup.
      try {
        await finishRemoval(removing, async () =>
          (await navigator.serviceWorker?.getRegistration('/'))?.pushManager, save, api);
      } catch (err) { issue = err; }
    }
    if (isCurrent()) onClean(issue); // Fence older settings windows before releasing the lock.
    return issue;
  };
  return navigator.locks ? withSettingsLock(reset) : reset();
}

export function pushSettings({ h, api, token, worker, isCurrent = () => true }) {
  const box = h('section', { class: 'push-settings', 'aria-label': 'Notifications' });
  const reason = unavailable();
  if (reason) {
    box.append(h('p', { class: 'note' }, reason));
    return box;
  }

  let registration, applicationServerKey, saved;
  let verified = false, busy = true, problem = '';
  const channel = window.BroadcastChannel ? new window.BroadcastChannel('cortex-push-settings') : null;
  const status = h('p', { class: 'note', role: 'status' });
  const toggle = h('input', { type: 'checkbox', role: 'switch', onchange: change });
  const direct = h('input', { type: 'checkbox', onchange: changeApproval });
  const directLabel = h('label', null, direct, 'Allow from notifications without reviewing the action');
  const retry = h('button', { class: 'btn', type: 'button', onclick: () => update(retrySetup) }, 'Retry notification setup');
  const cancel = h('button', { class: 'btn quiet', type: 'button', onclick: () => update(turnOff, true) }, 'Turn off notifications');
  box.append(h('label', null, toggle, 'Notify me when an approval is waiting'), status, directLabel, retry, cancel);

  function draw() {
    const denied = Notification.permission === 'denied';
    const active = pushEnabled(saved, token);
    toggle.checked = active && verified;
    toggle.disabled = busy || (active ? !verified : Boolean(saved) || denied || !applicationServerKey);
    directLabel.hidden = !toggle.checked;
    direct.checked = active && saved.directAllow === true;
    direct.disabled = busy || !toggle.checked;
    retry.hidden = !problem || !registration;
    retry.disabled = busy;
    retry.textContent = saved?.phase === 'enabling' ? 'Retry notification setup' : 'Retry notification settings';
    cancel.hidden = !saved || (active && verified) || saved.phase === 'removing';
    cancel.disabled = busy;
    status.textContent = problem || (busy ? 'Updating notifications…' :
      denied ? 'Notifications are blocked. Check this app’s notification permissions.' : '');
  }

  async function save(value) {
    await writePushState(value, isCurrent);
    saved = value || undefined;
    channel?.postMessage('changed');
  }

  async function prepareKey() {
    if (applicationServerKey || Notification.permission === 'denied') return;
    const { public_key } = await api('GET', '/v1/push/key');
    const base64 = public_key.replace(/-/g, '+').replace(/_/g, '/');
    applicationServerKey = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  }

  async function enable() {
    // Record the ID and consent before creating the browser subscription or contacting the host.
    const id = `push_${hex(crypto.getRandomValues(new Uint8Array(16)))}`;
    await save({ phase: 'enabling', id, credential: await fingerprint(token), cleanupToken: token });
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    await register(subscription);
  }

  async function register(subscription) {
    const { endpoint, keys } = subscription.toJSON();
    const id = saved.id;
    await save({ ...saved, endpoint });
    try {
      const result = await api('POST', subscriptionsPath, { endpoint, keys, registration_id: id });
      await save({ id: result.id, endpoint, token });
      verified = true;
    } catch (err) {
      if ([400, 401, 403, 409].includes(err.status) || err.code === 'bad_push_config') {
        await save({ phase: 'removing', endpoint });
        await remove();
      }
      throw err;
    }
  }

  async function remove() {
    await finishRemoval(saved, () => registration.pushManager, save, api);
  }

  async function turnOff() {
    await save(await removalState(saved, token));
    verified = false;
    await remove();
    await prepareKey();
  }

  async function reconcile() {
    let subscription = await registration.pushManager.getSubscription();
    verified = false;
    if ((saved?.token && saved.token !== token) ||
        (saved?.phase === 'enabling' && saved.credential !== await fingerprint(token))) {
      await save(await removalState(saved, token));
    }

    if (saved && !pushEnabled(saved, token) && saved.phase !== 'enabling') {
      const removing = await removalState(saved, token);
      if (removing !== saved) await save(removing);
      await remove();
      subscription = await registration.pushManager.getSubscription();
    }

    if (saved) {
      const browserMatches = subscription && (!saved.endpoint || saved.endpoint === subscription.endpoint);
      const onHost = await registered(api, saved.id);
      if (browserMatches && !onHost && saved.phase === 'enabling') {
        problem = 'The host has not confirmed setup. Retry or turn off notifications.';
      } else if (!browserMatches || !onHost) {
        await turnOff();
        problem = 'This enrollment has no matching browser subscription or no eligible host subscription. Turn notifications on to subscribe again.';
      } else {
        if (saved.phase === 'enabling') await save({ id: saved.id, endpoint: subscription.endpoint, token });
        else if (!saved.endpoint && subscription.endpoint) await save({ ...saved, endpoint: subscription.endpoint });
        verified = true;
      }
      return;
    }

    if (subscription) {
      await save({ phase: 'removing', endpoint: subscription.endpoint });
      await remove();
    }
    await prepareKey();
  }

  async function retrySetup() {
    await reconcile();
    if (saved?.phase !== 'enabling') return;
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription || (saved.endpoint && subscription.endpoint !== saved.endpoint)) return;
    await register(subscription);
    problem = '';
  }

  async function update(action, respectView = false) {
    if (!isCurrent() || busy) return;
    const expected = saved;
    busy = true;
    problem = '';
    draw();
    try {
      await withSettingsLock(async () => {
        if (!isCurrent()) return;
        saved = await readPushSettingsState();
        if (respectView && JSON.stringify(expected) !== JSON.stringify(saved)) {
          await reconcile();
          return;
        }
        await action();
      });
    } catch (err) { problem = [err.message || 'Could not update notifications.', err.fix].filter(Boolean).join(' '); }
    finally { busy = false; draw(); }
  }

  async function change() {
    if (!isCurrent() || busy) return;
    if (!saved && Notification.permission === 'default') {
      // Ask during the click gesture, before waiting for the origin's settings lock.
      try {
        if (await Notification.requestPermission() !== 'granted') return draw();
      } catch (err) { problem = err.message || 'Could not request notification permission.'; return draw(); }
    }
    await update(saved ? turnOff : enable, true);
  }

  function changeApproval() {
    const directAllow = direct.checked;
    return update(async () => {
      if (verified && pushEnabled(saved, token)) await save({ ...saved, directAllow });
    }, true);
  }

  function reload() { if (registration && !busy) void update(reconcile); }
  if (channel) channel.onmessage = reload;
  // Recheck a foregrounded page after host-side removal or a missed cross-window message.
  window.addEventListener?.('focus', reload);
  void (async () => {
    draw();
    try {
      await worker;
      registration = await navigator.serviceWorker.ready;
      busy = false;
      await update(reconcile);
    } catch (err) {
      problem = err.message || 'Could not load notification settings. Reload this app to try again.';
      busy = false;
      draw();
    }
  })();
  return box;
}
