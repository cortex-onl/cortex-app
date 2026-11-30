import { pushEnabled, readPushState } from './push-state.js';

// Keeps the app shell available when the host is briefly unreachable. Never caches /v1 data.
const SHELL = ['/', '/app.js', '/app.css', '/terminal-view.js', '/terminal-grid.js', '/push-settings.js', '/push-state.js', '/tokens.css', '/icon.svg', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open('cortex-shell-1').then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/v1') || !SHELL.includes(url.pathname)) return;
  e.respondWith(fetch(e.request).then((res) => { const copy = res.clone(); caches.open('cortex-shell-1').then((c) => c.put(e.request, copy)); return res; }).catch(() => caches.match(e.request)));
});

function approval(data) {
  return (data?.type === 'approval_waiting' || data?.type === 'approval_review') &&
    typeof data.session_id === 'string' && typeof data.permission_id === 'string' &&
    /^ses_[a-f0-9]{12}$/.test(data.session_id) && /^perm_[a-f0-9]{12}$/.test(data.permission_id);
}

async function showPush(data) {
  const state = await readPushState().catch(() => null);
  if (!pushEnabled(state)) return;
  if (data?.type === 'test') {
    await self.registration.showNotification('Cortex test notification', { icon: '/icon.svg' });
  } else if (approval(data)) {
    const review = data.type === 'approval_review';
    const directAllow = !review && state.directAllow === true;
    const actions = review ? [{ action: 'review', title: 'Review' }]
      : [{ action: 'allow', title: directAllow ? 'Allow' : 'Review to allow' }, { action: 'deny', title: 'Deny' }];
    const maxActions = self.Notification?.maxActions ?? actions.length;
    await self.registration.showNotification('Approval waiting', {
      icon: '/icon.svg', data: { ...data, subscription: state.id, directAllow }, actions: actions.slice(0, maxActions),
    });
  }
}

self.addEventListener('push', (event) => {
  let data;
  try { data = event.data?.json(); } catch { return; }
  if (data?.type === 'test' || approval(data)) event.waitUntil(showPush(data));
});

async function openApp(path) {
  const url = new URL(path, self.location.origin);
  for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
    const current = new URL(client.url);
    if (current.origin !== url.origin || current.pathname !== '/') continue;
    try {
      const target = client.url === url.href ? client : await client.navigate(url.href);
      if (target) return await target.focus();
    } catch { /* Open the session in a new window if this client is gone. */ }
  }
  return self.clients.openWindow(url.href);
}

async function handleClick(action, data) {
  if (!approval(data)) return;
  if (data.type === 'approval_review') return openApp('/#/approval/' + data.session_id + '/' + data.permission_id);
  if (action === 'allow' || action === 'deny') {
    try {
      const state = await readPushState();
      const mayAnswer = action === 'deny' || (data.directAllow === true && state?.directAllow === true);
      if (mayAnswer && pushEnabled(state) && data.subscription === state.id) {
        const res = await fetch(`/v1/permissions/${data.permission_id}`, {
          method: 'POST', redirect: 'error',
          headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ decision: action }),
        });
        if (res.ok) return;
      }
    } catch { /* Open the session so the person can review the request in the app. */ }
  }
  return openApp(action === 'allow'
    ? `/#/approval/${data.session_id}/${data.permission_id}`
    : `/#/s/${data.session_id}`);
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(handleClick(event.action, event.notification.data));
});
