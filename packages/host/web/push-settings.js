import { pushEnabled, readPushState, writePushState } from './push-state.js';

function unavailable() {
  if (!window.isSecureContext) return 'Notifications need a secure connection. Open this host over HTTPS.';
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

export async function pushActive(token) {
  if (!window.isSecureContext || !('indexedDB' in window)) return false;
  try {
    const state = await readPushState();
    if (!pushEnabled(state, token)) return false;
    const registration = await navigator.serviceWorker?.getRegistration('/');
    const subscription = await registration?.pushManager?.getSubscription();
    return Boolean(subscription && (!state.endpoint || state.endpoint === subscription.endpoint));
  } catch { return false; }
}

export async function resetPushSettings(token, isCurrent) {
  const reset = async () => {
    if (!isCurrent()) return;
    const saved = await readPushState();
    if (!saved || saved.token === token) return;
    if (saved.phase === 'enabling' && saved.credential === await fingerprint(token)) return;
    await writePushState(null, isCurrent);
    try {
      const registration = await navigator.serviceWorker?.getRegistration('/');
      const subscription = await registration?.pushManager.getSubscription();
      if (isCurrent()) await subscription?.unsubscribe();
    } catch { /* The worker credential is already cleared. */ }
  };
  // Older browsers can still pair and clear state even if they cannot change push settings.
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
  const retry = h('button', { class: 'btn', type: 'button', onclick: () => update(reconcile) }, 'Retry notification setup');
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
    await save({ phase: 'enabling', id, credential: await fingerprint(token) });
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    const { endpoint, keys } = subscription.toJSON();
    await save({ ...saved, endpoint });
    try {
      const registered = await api('POST', '/v1/push/subscriptions', { endpoint, keys, registration_id: id });
      await save({ id: registered.id, endpoint, token });
      verified = true;
    } catch (err) {
      if ([400, 401, 403, 409].includes(err.status) || err.code === 'bad_push_config') {
        // The host refused before recording this enrollment.
        await save({ phase: 'removing', endpoint });
        await finishRemoval(subscription);
      }
      throw err;
    }
  }

  async function finishRemoval(subscription) {
    const { id, endpoint } = saved;
    const operations = [];
    if (id) operations.push(api('DELETE', subscriptionPath(id)));
    if (subscription && (!endpoint || subscription.endpoint === endpoint)) {
      operations.push(subscription.unsubscribe());
    }
    const results = await Promise.allSettled(operations);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) {
      throw new Error('Could not finish turning off notifications. Reconnect to the host and try again.',
        { cause: failure.reason });
    }
    await save(null);
  }

  async function turnOff() {
    const { id, endpoint } = saved;
    await save({ phase: 'removing', id, endpoint });
    verified = false;
    await finishRemoval(await registration.pushManager.getSubscription());
    await prepareKey();
  }

  async function reconcile() {
    let subscription = await registration.pushManager.getSubscription();
    verified = false;
    if ((saved?.token && saved.token !== token) ||
        (saved?.phase === 'enabling' && saved.credential !== await fingerprint(token))) {
      // A different pairing cannot manage the previous credential's host row.
      await save({ phase: 'removing', endpoint: subscription?.endpoint });
    }

    if (saved && !pushEnabled(saved, token) && saved.phase !== 'enabling') {
      await finishRemoval(subscription);
      subscription = await registration.pushManager.getSubscription();
    }

    if (saved) {
      const { subscriptions } = await api('GET', '/v1/push/subscriptions');
      if (!subscriptions.some(({ id }) => id === saved.id) || !subscription ||
          (saved.endpoint && saved.endpoint !== subscription.endpoint)) {
        await turnOff();
        problem = 'The browser or host subscription is gone. Turn notifications on to subscribe again.';
      } else {
        if (saved.phase === 'enabling') await save({ id: saved.id, endpoint: subscription.endpoint, token });
        else if (!saved.endpoint && subscription.endpoint) await save({ ...saved, endpoint: subscription.endpoint });
        verified = true;
      }
      return;
    }

    if (subscription) {
      // There is no local consent to recover. Unsubscribe the browser without registering it.
      await save({ phase: 'removing', endpoint: subscription.endpoint });
      await finishRemoval(subscription);
    }
    await prepareKey();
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
        saved = await readPushState();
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
