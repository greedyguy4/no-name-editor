// Storage for rendered preview parts: files in the app's private storage (never shown to the person),
// or memory when the platform has no such storage. Used by the main thread and by the render workers.
import { StreamTarget, BufferTarget, type Target } from 'mediabunny';
import type { OutSink } from './sink';

export const CACHE_DIR = 'nne-cache';
export const hasOpfs = () => typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory;

export async function dirHandle(): Promise<FileSystemDirectoryHandle | null> {
  try { return hasOpfs() ? await (await navigator.storage.getDirectory()).getDirectoryHandle(CACHE_DIR, { create: true }) : null; } catch { return null; }
}
export async function removeFile(name: string) { try { const d = await dirHandle(); await d?.removeEntry(name); } catch { /* ignore */ } }
export async function removeAllFiles() {
  try { const d = await dirHandle(); if (!d) return; const names: string[] = []; for await (const [n] of d.entries()) names.push(n); for (const n of names) await d.removeEntry(n).catch(() => { /* in use */ }); } catch { /* ignore */ }
}

export interface SegSink extends OutSink { name: string | null; blob(): Promise<Blob>; buffer(): ArrayBuffer | null }

export async function openSegSink(name: string): Promise<SegSink> {
  const d = await dirHandle();
  if (d) {
    try {
      const handle = await d.getFileHandle(name, { create: true });
      const ws = await handle.createWritable();
      const target: Target = new StreamTarget(ws as unknown as WritableStream<never>, { chunked: true, chunkSize: 4 * 1024 * 1024 });
      return {
        target, where: 'disk', name, buffer: () => null,
        finish: async () => ({}),
        abort: async () => { try { await ws.abort(); } catch { /* ignore */ } await d.removeEntry(name).catch(() => { /* ignore */ }); },
        blob: async () => new Blob([await handle.getFile()], { type: 'video/mp4' }),
      };
    } catch { /* fall through to memory */ }
  }
  const target = new BufferTarget();
  return { target, where: 'memory', name: null, buffer: () => target.buffer, finish: async () => ({}), abort: async () => { /* nothing */ }, blob: async () => new Blob([target.buffer!], { type: 'video/mp4' }) };
}
