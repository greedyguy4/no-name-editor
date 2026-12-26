import { dbAll, dbDelete, dbGet, dbKeys, dbPut, persistent } from '../core/db';
import { isWebKitGTK } from '../render/glcanvas';

// Copies of imported files, kept in the app's own storage. A project file only names its media, so without these
// every edit would ask for its videos again after a restart. It costs disk space, so it can be switched off.

interface Kept { key: string; blob: Blob; name: string; size: number; at: number }

const PREF = 'nne.keepMedia';
export function vaultEnabled(): boolean { try { return localStorage.getItem(PREF) !== '0'; } catch { return true; } }
export function setVaultEnabled(on: boolean) { try { localStorage.setItem(PREF, on ? '1' : '0'); } catch { /* ignore */ } }

export const vaultKey = (name: string, size: number) => `${size}:${name}`;

/** Very large files are left where they are (and asked for again when the edit is reopened). */
const MAX_BYTES = (isWebKitGTK ? 2 : 4) * 1024 ** 3;

async function roomFor(bytes: number): Promise<boolean> {
  try {
    const e = await navigator.storage?.estimate?.();
    if (!e?.quota) return true;
    return e.quota - (e.usage ?? 0) > bytes + 200 * 1024 ** 2;
  } catch { return true; }
}

const pending = new Map<string, Promise<void>>();
let askedToPersist = false;

/** Keep a copy of this file. Best effort: any failure just means the file is asked for again later. */
export function stash(file: Blob, name: string, size = file.size): Promise<void> {
  const key = vaultKey(name, size);
  let job = pending.get(key);
  if (job) return job;
  job = (async () => {
    try {
      if (!vaultEnabled() || size > MAX_BYTES || !(await persistent())) return;
      if ((await dbKeys('media')).includes(key)) return;
      if (!(await roomFor(size))) return;
      if (!askedToPersist) { askedToPersist = true; void navigator.storage?.persist?.().catch(() => false); }
      await dbPut('media', { key, blob: file, name, size, at: Date.now() } as Kept);
    } catch (e) { console.warn('could not keep a copy of', name, e); }
    finally { pending.delete(key); }
  })();
  pending.set(key, job);
  return job;
}

export async function recall(name: string, size: number): Promise<File | null> {
  try {
    const k = await dbGet<Kept>('media', vaultKey(name, size));
    return k ? new File([k.blob], k.name, { type: k.blob.type }) : null;
  } catch { return null; }
}

/** Drop copies that no saved edit uses any more. `keep` holds the keys still in use. */
export async function sweepVault(keep: Set<string>): Promise<void> {
  try {
    await Promise.all([...pending.values()]);
    for (const k of await dbKeys('media')) if (!keep.has(k)) await dbDelete('media', k);
  } catch { /* try again next time */ }
}

export async function vaultBytes(): Promise<number> {
  try { return (await dbAll<Kept>('media')).reduce((a, k) => a + k.size, 0); } catch { return 0; }
}
