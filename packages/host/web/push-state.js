// The installed app and its worker share one record in the origin's IndexedDB.
async function withPushState(mode, action) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('cortex-push', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('settings');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('settings', mode);
      const request = action(tx.objectStore('settings'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error || new Error('Could not save notification settings.'));
    });
  } finally { db.close(); }
}

export const readPushState = () => withPushState('readonly', (store) => store.get('device'));
export const writePushState = (value) => withPushState('readwrite',
  (store) => value ? store.put(value, 'device') : store.delete('device'));
