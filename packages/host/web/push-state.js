// The installed app and its worker share one record in the origin's IndexedDB.
async function withPushState(mode, action, isCurrent) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('cortex-push', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('settings');
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new Error('Close other Cortex tabs to reconnect notifications.'));
    };
    open.onsuccess = () => {
      if (blocked) open.result.close();
      else resolve(open.result);
    };
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('settings', mode);
      tx.onabort = () => reject(tx.error || new Error('Could not save notification settings.'));
      if (isCurrent && !isCurrent()) {
        tx.abort();
        return;
      }
      const request = action(tx.objectStore('settings'));
      tx.oncomplete = () => resolve(request.result);
    });
  } finally { db.close(); }
}

export const readPushSettingsState = () => withPushState('readonly', (store) => store.get('device'));
export async function readPushState() {
  const state = await readPushSettingsState();
  if (!state) return state;
  const { cleanupToken, legacy, ...workerState } = state;
  return workerState;
}
export const writePushState = (value, isCurrent) => withPushState('readwrite',
  (store) => value ? store.put(value, 'device') : store.delete('device'), isCurrent);

export function pushEnabled(state, token = state?.token) {
  return Boolean(state?.id && state.token && state.token === token && !state.phase);
}
