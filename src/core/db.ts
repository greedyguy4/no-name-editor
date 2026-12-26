// A very small wrapper around IndexedDB: two stores, "projects" (every saved edit) and "media" (copies of the
// imported files, so an edit opens again without choosing them a second time).

export type StoreName = 'projects' | 'media';
const DB_NAME = 'nne';

let opening: Promise<IDBDatabase | null> | null = null;
function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise(res => {
    try {
      const rq = indexedDB.open(DB_NAME, 1);
      rq.onupgradeneeded = () => {
        const db = rq.result;
        if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('media')) db.createObjectStore('media', { keyPath: 'key' });
      };
      rq.onsuccess = () => { const db = rq.result; db.onversionchange = () => { db.close(); opening = null; }; res(db); };
      rq.onerror = () => res(null);
      rq.onblocked = () => res(null);
    } catch { res(null); }                       // private windows and locked-down webviews
  });
  return opening;
}

/** Used when IndexedDB is not available: edits last until the app is closed. */
const memory: Record<StoreName, Map<string, unknown>> = { projects: new Map(), media: new Map() };
export async function persistent(): Promise<boolean> { return (await open()) !== null; }

function run<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return open().then(db => new Promise<T>((res, rej) => {
    if (!db) return rej(new Error('no database'));
    const tx = db.transaction(store, mode);
    const rq = fn(tx.objectStore(store));
    tx.oncomplete = () => res(rq.result as T);
    tx.onerror = () => rej(tx.error ?? new Error('database error'));
    tx.onabort = () => rej(tx.error ?? new Error('database write was stopped'));
  }));
}

export async function dbGet<T>(store: StoreName, key: string): Promise<T | undefined> {
  if (!(await persistent())) return memory[store].get(key) as T | undefined;
  return run<T | undefined>(store, 'readonly', s => s.get(key));
}
export async function dbAll<T>(store: StoreName): Promise<T[]> {
  if (!(await persistent())) return [...memory[store].values()] as T[];
  return run<T[]>(store, 'readonly', s => s.getAll());
}
export async function dbKeys(store: StoreName): Promise<string[]> {
  if (!(await persistent())) return [...memory[store].keys()];
  return run<string[]>(store, 'readonly', s => s.getAllKeys());
}
export async function dbPut(store: StoreName, value: { id?: string; key?: string }): Promise<void> {
  if (!(await persistent())) { memory[store].set((value.id ?? value.key)!, value); return; }
  await run(store, 'readwrite', s => s.put(value));
}
export async function dbDelete(store: StoreName, key: string): Promise<void> {
  if (!(await persistent())) { memory[store].delete(key); return; }
  await run(store, 'readwrite', s => s.delete(key));
}
