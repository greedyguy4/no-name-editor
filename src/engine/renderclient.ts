// Main-thread handle to one background render worker (see render.worker.ts).
import { mediaRT } from '../media/media';
import type { Project } from '../core/types';
import type { WorkerIn, WorkerOut } from './render.worker';

export interface RenderResult { name: string | null; buffer: ArrayBuffer | null; frames: number; w: number; h: number; bytes: number }
export class WorkerDead extends Error { constructor(why: string) { super(why); this.name = 'WorkerDead'; } }

interface Pending { resolve(r: RenderResult): void; reject(e: Error): void; onProgress(p: number): void }

export class RenderWorker {
  private w: Worker | null = null;
  private ready: Promise<boolean>;
  private pending = new Map<number, Pending>();
  private sent = new Map<string, { file: Blob; proxy?: Blob; bmp?: ImageBitmap; lut?: unknown }>();
  private nextJob = 1;
  dead = false;
  busy = false;

  constructor() {
    this.ready = new Promise<boolean>(resolve => {
      let w: Worker;
      try { w = new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module' }); }
      catch { this.dead = true; resolve(false); return; }
      this.w = w;
      const timer = setTimeout(() => { this.fail('render worker did not start'); resolve(false); }, 10000);
      w.onmessage = (ev: MessageEvent<WorkerOut>) => {
        const m = ev.data;
        if (m.type === 'ready') { clearTimeout(timer); if (!m.ok) { this.fail(m.why || 'renderer not available in worker'); resolve(false); } else resolve(true); return; }
        const p = this.pending.get(m.job); if (!p) return;
        if (m.type === 'progress') p.onProgress(m.p);
        else if (m.type === 'done') { this.pending.delete(m.job); p.resolve({ name: m.name, buffer: m.buffer, frames: m.frames, w: m.w, h: m.h, bytes: m.bytes }); }
        else if (m.type === 'error') { this.pending.delete(m.job); p.reject(Object.assign(new Error(m.message), { name: m.aborted ? 'AbortError' : 'Error' })); }
      };
      w.onerror = ev => { clearTimeout(timer); this.fail(ev.message || 'render worker crashed'); resolve(false); };
    });
  }

  private fail(why: string) {
    if (this.dead) return; this.dead = true; console.warn('render worker unavailable:', why);
    for (const p of this.pending.values()) p.reject(new WorkerDead(why));
    this.pending.clear(); this.w?.terminate(); this.w = null;
  }
  private post(m: WorkerIn) { this.w?.postMessage(m); }

  /** Make sure the worker has the media it needs, in its current state (file, preview copy, image, LUT). */
  private syncMedia(ids: Iterable<string>) {
    for (const id of ids) {
      const rt = mediaRT.get(id); if (!rt) continue;
      const s = this.sent.get(id);
      if (s && s.file === rt.file && s.proxy === rt.proxyBlob && s.bmp === rt.bitmap && s.lut === rt.lut) continue;
      this.post({ type: 'media', id, rt: { ref: structuredClone(rt.ref), file: rt.file, proxyBlob: rt.proxyBlob, bitmap: rt.bitmap, lut: rt.lut } });
      this.sent.set(id, { file: rt.file, proxy: rt.proxyBlob, bmp: rt.bitmap, lut: rt.lut });
    }
  }

  async render(project: Project, used: Iterable<string>, t0: number, t1: number, res: number, fps: number, name: string,
    onProgress: (p: number) => void, signal: AbortSignal): Promise<RenderResult> {
    if (this.dead || !(await this.ready)) throw new WorkerDead('render worker unavailable');
    this.syncMedia(used);
    const job = this.nextJob++;
    this.busy = true;
    return new Promise<RenderResult>((resolve, reject) => {
      this.pending.set(job, { resolve, reject, onProgress });
      const onAbort = () => this.post({ type: 'cancel', job });
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
      this.post({ type: 'render', job, project, t0, t1, res, fps, name });
    }).finally(() => { this.busy = false; });
  }

  stop() { this.fail('stopped'); }
}
