/// <reference lib="webworker" />
// Background renderer for the preview cache. Runs the export renderer (WebGL, decoding, encoding) off the
// main thread, so rendering ahead never makes the editor stutter.
import { setRTSource, type RTLite } from './rt';
import { exportProject, createRig, type Rig, type ExportOpts } from './exporter';
import { openSegSink } from './segsink';
import type { Project } from '../core/types';

export type WorkerIn =
  | { type: 'media'; id: string; rt: RTLite }
  | { type: 'drop'; id: string }
  | { type: 'render'; job: number; project: Project; t0: number; t1: number; res: number; fps: number; name: string }
  | { type: 'cancel'; job: number };
export type WorkerOut =
  | { type: 'ready'; ok: boolean; why?: string }
  | { type: 'progress'; job: number; p: number }
  | { type: 'done'; job: number; name: string | null; buffer: ArrayBuffer | null; frames: number; w: number; h: number; bytes: number }
  | { type: 'error'; job: number; message: string; aborted: boolean };

const ctx = self as unknown as DedicatedWorkerGlobalScope;
const rts = new Map<string, RTLite>();
setRTSource(id => rts.get(id));
const jobs = new Map<number, AbortController>();
let rig: Rig | null = null;
const post = (m: WorkerOut, tr?: Transferable[]) => ctx.postMessage(m, tr ?? []);

try { rig = createRig(); post({ type: 'ready', ok: true }); }
catch (e) { post({ type: 'ready', ok: false, why: (e as Error).message }); }

// A queue so that two messages never render at once inside one worker (they share one renderer).
let chain: Promise<void> = Promise.resolve();

ctx.onmessage = (ev: MessageEvent<WorkerIn>) => {
  const m = ev.data;
  if (m.type === 'media') { rts.set(m.id, m.rt); return; }
  if (m.type === 'drop') { rts.delete(m.id); return; }
  if (m.type === 'cancel') { jobs.get(m.job)?.abort(); return; }
  if (m.type === 'render') chain = chain.then(() => render(m)).catch(() => { /* reported per job */ });
};

async function render(m: Extract<WorkerIn, { type: 'render' }>) {
  const ac = new AbortController(); jobs.set(m.job, ac);
  try {
    if (!rig) throw new Error('no renderer');
    rig.comp.dropAll();
    const sink = await openSegSink(m.name);
    const opts: ExportOpts = { res: m.res, fps: m.fps, quality: 'high', audio: true, format: 'mp4' };
    let last = 0;
    const info = await exportProject(m.project, opts, sink, fr => { if (fr - last >= 0.04 || fr >= 1) { last = fr; post({ type: 'progress', job: m.job, p: fr }); } }, ac.signal,
      { t0: m.t0, t1: m.t1, rig, preview: true, keyInt: 1 });
    if (ac.signal.aborted) { await sink.abort(); throw new DOMException('cancelled', 'AbortError'); }
    const buf = sink.buffer();
    const bytes = sink.where === 'disk' ? (await sink.blob()).size : (buf?.byteLength ?? 0);
    post({ type: 'done', job: m.job, name: sink.name, buffer: buf, frames: info.frames, w: info.w, h: info.h, bytes }, buf ? [buf] : []);
  } catch (e) {
    const err = e as Error;
    post({ type: 'error', job: m.job, message: err.message || String(e), aborted: err.name === 'AbortError' || ac.signal.aborted });
  } finally { jobs.delete(m.job); }
}
