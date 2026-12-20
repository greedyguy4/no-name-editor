import { BufferTarget, StreamTarget, type Target, type StreamTargetChunk } from 'mediabunny';

// Where an export is written. The editor streams to disk whenever it can, so a 30-minute
// export never has to fit in memory:
//   1. Tauri (Windows / Linux / Android app): native save dialog + streaming file writes
//   2. File System Access API (Chromium browsers)
//   3. In-memory Blob + download (fallback)

export interface OutSink {
  target: Target;
  where: 'disk' | 'memory';
  finish(): Promise<{ blob?: Blob; path?: string }>;
  abort(): Promise<void>;
}

const isTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
const MIME = { mp4: 'video/mp4', webm: 'video/webm' } as const;

export async function openSink(suggested: string, ext: 'mp4' | 'webm', mode: 'auto' | 'memory' = 'auto'): Promise<OutSink | null> {
  if (mode === 'auto' && isTauri()) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const { open, SeekMode } = await import('@tauri-apps/plugin-fs');
    const path = await save({ defaultPath: suggested, filters: [{ name: 'Video', extensions: [ext] }] });
    if (!path) return null;
    const file = await open(path, { write: true, create: true, truncate: true });
    let cursor = 0;
    const writable = new WritableStream<StreamTargetChunk>({
      async write(chunk) {
        if (chunk.position !== cursor) await file.seek(chunk.position, SeekMode.Start);
        const data = chunk.data; let off = 0;
        while (off < data.byteLength) off += await file.write(data.subarray(off));
        cursor = chunk.position + data.byteLength;
      },
      async close() { await file.close(); },
      async abort() { try { await file.close(); } catch { /* ignore */ } },
    });
    return {
      target: new StreamTarget(writable, { chunked: true, chunkSize: 8 * 1024 * 1024 }), where: 'disk',
      finish: async () => ({ path }), abort: async () => { try { await writable.abort(); } catch { /* ignore */ } },
    };
  }

  const w = window as unknown as { showSaveFilePicker?: (o: unknown) => Promise<{ createWritable(): Promise<WritableStream & { close(): Promise<void> }> }> };
  if (mode === 'auto' && typeof w.showSaveFilePicker === 'function') {
    try {
      const handle = await w.showSaveFilePicker({
        suggestedName: suggested,
        types: [{ description: 'Video', accept: { [MIME[ext]]: ['.' + ext] } }],
      });
      const writable = await handle.createWritable();
      return {
        target: new StreamTarget(writable as WritableStream<StreamTargetChunk>, { chunked: true, chunkSize: 8 * 1024 * 1024 }), where: 'disk',
        finish: async () => { try { await writable.close(); } catch { /* already closed */ } return {}; },
        abort: async () => { try { await writable.abort(); } catch { /* ignore */ } },
      };
    } catch (e) {
      if ((e as Error).name === 'AbortError') return null;
      // fall through to memory
    }
  }

  const target = new BufferTarget();
  return {
    target, where: 'memory',
    finish: async () => {
      const blob = new Blob([target.buffer!], { type: MIME[ext] });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = suggested;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      return { blob };
    },
    abort: async () => { /* nothing written */ },
  };
}
