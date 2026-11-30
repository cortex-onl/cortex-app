import { readPushState, writePushState } from './push-state.js';

function unavailable() {
  if (!window.isSecureContext) return 'Notifications need a secure connection. Open this host over HTTPS.';
  if (!('serviceWorker' in navigator)) return 'This browser does not support Web Push.';
  if (!matchMedia('(display-mode: standalone)').matches && navigator.standalone !== true) {
    return 'Install Cortex as a web app and open it there to turn on notifications.';
  }
  if (!('PushManager' in window) || !('Notification' in window) || !('indexedDB' in window)) {
    return 'This browser does not support Web Push.';
  }
  return '';
}

export async function resetPushSettings(isCurrent) {
  if (!await readPushState()) return;
  await writePushState(null, isCurrent);
  try {
    const registration = await navigator.serviceWorker?.getRegistration('/');
    const subscription = await registration?.pushManager.getSubscription();
    await subscription?.unsubscribe();
  } catch { /* The worker credential is already cleared. */ }
}

export function pushSettings({ h, api, token, worker, isCurrent = () => true }) {
  const box = h('section', { class: 'push-settings', 'aria-label': 'Notifications' });
  const reason = unavailable();
  if (reason) {
    box.append(h('p', { class: 'note' }, reason));
    return box;
  }

  let registration, applicationServerKey, saved;
  let busy = true;
  let problem = '';
  const status = h('p', { class: 'note', role: 'status' });
  const toggle = h('input', { type: 'checkbox', role: 'switch', onchange: change });
  box.append(h('label', null, toggle, 'Notify me when an approval is waiting'), status);

  function draw() {
    const denied = Notification.permission === 'denied';
    toggle.checked = Boolean(saved);
    toggle.disabled = busy || (!saved && (denied || !applicationServerKey));
    status.textContent = problem || (busy ? 'Updating notifications…' :
      denied ? 'Notifications are blocked. Check this app’s notification permissions.' : '');
  }

  async function prepareKey() {
    const { public_key } = await api('GET', '/v1/push/key');
    const base64 = public_key.replace(/-/g, '+').replace(/_/g, '/');
    applicationServerKey = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  }

  async function enable() {
    // Start the browser's permission flow during the toggle gesture.
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    let id;
    try {
      const { endpoint, keys } = subscription.toJSON();
      if (!isCurrent()) throw new Error('Reload this app to use the current pairing.');
      ({ id } = await api('POST', '/v1/push/subscriptions', { endpoint, keys }));
      if (!isCurrent()) throw new Error('Reload this app to use the current pairing.');
      const device = { id, token };
      await writePushState(device, isCurrent);
      saved = device;
    } catch (err) {
      const undo = [subscription.unsubscribe()];
      if (id) undo.push(api('DELETE', `/v1/push/subscriptions/${encodeURIComponent(id)}`));
      await Promise.allSettled(undo);
      throw err;
    }
  }

  async function disable() {
    const { id } = saved;
    // Revoke the worker's local credential before making requests that may fail offline.
    await writePushState({ id }, isCurrent);
    saved = { id };
    const results = await Promise.allSettled([
      api('DELETE', `/v1/push/subscriptions/${encodeURIComponent(id)}`),
      registration.pushManager.getSubscription().then((sub) => sub?.unsubscribe()),
    ]);
    if (results.some((result) => result.status === 'rejected')) {
      throw new Error('Could not finish turning off notifications. Reconnect to the host and try again.');
    }
    await writePushState(null, isCurrent);
    saved = null;
    if (!applicationServerKey && Notification.permission !== 'denied') await prepareKey();
  }

  async function change() {
    if (!isCurrent()) return;
    busy = true;
    problem = '';
    draw();
    try { await (saved ? disable() : enable()); }
    catch (err) { problem = err.message || 'Could not update notifications.'; }
    finally { busy = false; draw(); }
  }

  async function load() {
    draw();
    try {
      await worker;
      registration = await navigator.serviceWorker.ready;
      saved = await readPushState();
      if (saved?.token && saved.token !== token && isCurrent()) {
        await resetPushSettings(isCurrent);
        saved = null;
      }
      if (!saved && Notification.permission !== 'denied') await prepareKey();
      if (saved && !saved.token) problem = 'Turn off notifications again to finish removing this device.';
      if (saved?.token && !await registration.pushManager.getSubscription()) {
        problem = 'The browser subscription expired. Turn notifications off and back on to renew it.';
      }
    } catch { problem = 'Could not load notification settings. Reload this app to try again.'; }
    finally { busy = false; draw(); }
  }
  void load();
  return box;
}
