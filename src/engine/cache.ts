// Rendered preview cache.
//
// Compositing an edit live (decode several videos, run effects, draw, all inside one 16 ms frame) is not
// something every phone or laptop can do. After Effects, Premiere and Resolve solve this by rendering the
// timeline ahead of the playhead and playing the result. This does the same, and always:
//
//   * The timeline is cut into short segments. Each segment is rendered by the same renderer as Export
//     (so the picture matches), at a small size, by a background worker (so the editor never stutters),
//     into a small video file in the app's private storage.
//   * Playing is plain video playback, which every device does smoothly with hardware decoding.
//   * Every edit re-renders, automatically, only the segments it touches; the one under the playhead first.
//     Whenever nothing is being edited the whole timeline (or the part near the playhead, for very long
//     projects) ends up rendered.
//   * A segment is kept together with a fingerprint of everything that affects it, so a stale one is never played.

import { store } from '../core/store';
import { clipEnd, projectDuration } from '../core/clipmath';
import { mediaRT } from '../media/media';
import { exportProject, createRig, type Rig, type ExportOpts } from './exporter';
import { RenderWorker, WorkerDead, type RenderResult } from './renderclient';
import { openSegSink, dirHandle, removeFile, removeAllFiles } from './segsink';
import { isAndroid } from './perf';
import { isWebKitGTK } from '../render/glcanvas';
import { clipBefore } from '../render/layers';
import type { Project } from '../core/types';

export const SEG = 4;                 // seconds of timeline per segment
const LONG = 720;                     // long side of the rendered preview in pixels
const MAX_SEGS = 400;                 // keep at most this many segments on disk
const WHOLE_UP_TO = 120;              // projects up to this many segments are rendered completely
const AHEAD_S = 240, BEHIND_S = 30;   // otherwise: this much around the playhead
const RENDER_VERSION = 3;             // bump when the renderer changes in a way that changes pictures

export interface Seg { i: number; key: string; url: string; t0: number; dur: number; w: number; h: number; used: number; name: string | null; bytes: number }

// ------------------------------------------------------------------ fingerprints
function cyrb53(str: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Cache frame rate and size for a project. */
export function cacheFormat(p: Project) {
  const fps = Math.min(30, Math.max(12, Math.round(p.fps || 30)));
  const k = Math.min(1, LONG / Math.max(p.w, p.h));
  const res = Math.max(2, Math.round(Math.min(p.w, p.h) * k));          // short side
  return { fps, res };
}

/** Clips that can affect the pictures or sound between a and b. A transition starts before its clip and depends on the one before. */
function clipsAround(p: Project, a: number, b: number) {
  const near = Object.values(p.clips).filter(c => c.start - (c.trans?.dur ?? 0) < b && clipEnd(c) > a);
  for (const c of [...near]) { const before = c.trans && clipBefore(p, c); if (before && !near.includes(before)) near.push(before); }
  return near;
}

/** Everything that changes what segment `i` looks or sounds like. */
export function segKey(p: Project, i: number): string {
  const clips = clipsAround(p, i * SEG - 1, (i + 1) * SEG + 1).sort((x, y) => (x.id < y.id ? -1 : 1));   // a second of margin for transitions and fades
  const used = new Set<string>(); for (const c of clips) if (c.media) used.add(c.media);
  const media = [...used].map(id => { const m = p.media[id]; return m ? [m.id, m.dur, m.w, m.h, m.size, mediaRT.has(id) ? 1 : 0] : [id]; });
  const tracks = p.tracks.map(t => [t.id, t.kind, t.hide ? 1 : 0, t.mute ? 1 : 0]);
  return cyrb53(JSON.stringify([RENDER_VERSION, p.w, p.h, p.fps, p.bg, cacheFormat(p), tracks, clips, media]));
}

/** Number of segments: a leftover shorter than half a second is folded into the last segment. */
export function segCount(dur: number): number { return Math.max(1, Math.ceil((dur - 0.5) / SEG - 1e-9)); }
export function segIndex(t: number): number { return Math.min(segCount(store.duration) - 1, Math.max(0, Math.floor(t / SEG + 1e-9))); }
function segEnd(i: number, dur: number): number { return i >= segCount(dur) - 1 ? dur : (i + 1) * SEG; }

// ------------------------------------------------------------------------ cache
export type PlayMode = 'rendered' | 'live';
/** The rendered preview is played by <video> elements, which can't be trusted to show a picture on Linux (WebKitGTK): live only there. */
export const canPlayRendered = !isWebKitGTK;
const MODE_KEY = 'nne.playmode';

interface Job { i: number; key: string; p: number; ac: AbortController }
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export class PreviewCache {
  private segs = new Map<number, Seg>();
  private jobs = new Map<number, Job>();
  private failed = new Map<number, string>();           // segment -> key that failed to render
  private workers: RenderWorker[] = [];
  private useWorkers = true; private workerFails = 0;
  private rig: Rig | null = null;                       // only used if background workers are unavailable
  private ver = 0; private keyMemo = new Map<number, { ver: number; key: string }>();
  private quietUntil = 0; private lastActive = 0;
  private urgentIdx: number | null = null;
  private held = false;                                 // an export is running: leave the machine to it
  private timer = 0; private pumping = false; private again = false;
  private ready: Promise<void>;
  private listeners = new Set<() => void>();
  private poolSize = isAndroid() ? 1 : Math.max(1, Math.min(2, Math.floor((navigator.hardwareConcurrency || 4) / 4)));
  onChange(cb: () => void) { this.listeners.add(cb); return () => this.listeners.delete(cb); }
  private emit() { this.listeners.forEach(f => f()); }

  constructor() {
    this.ready = removeAllFiles();        // leftovers from an earlier session
    const bump = () => { this.lastActive = performance.now(); };
    for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel']) window.addEventListener(ev, bump, { passive: true, capture: true });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.schedule(0); });
    store.on(c => {
      if (c === 'project' || c === 'media') {
        this.ver++;
        // Anything being rendered for an out-of-date picture is wasted work: stop it, and start again shortly
        // (not while the person is still dragging or typing).
        for (const j of this.jobs.values()) if (segKey(store.project, j.i) !== j.key) j.ac.abort();
        this.quietUntil = performance.now() + 250;
        this.schedule(280);
      } else if (c === 'time' && !store.playing) this.schedule(220);        // the playhead moved: re-prioritise
    });
  }

  // ---- settings
  get mode(): PlayMode { if (!canPlayRendered) return 'live'; try { return localStorage.getItem(MODE_KEY) === 'live' ? 'live' : 'rendered'; } catch { return 'rendered'; } }
  setMode(m: PlayMode) {
    try { localStorage.setItem(MODE_KEY, m); } catch { /* ignore */ }
    if (m === 'live') this.cancel(); else this.schedule(0);
    this.emit();
  }

  // ---- queries
  private keyOf(i: number): string {
    const m = this.keyMemo.get(i); if (m && m.ver === this.ver) return m.key;
    const key = segKey(store.project, i); this.keyMemo.set(i, { ver: this.ver, key }); return key;
  }
  /** The finished segment `i`, if it still matches the current project. */
  get(i: number): Seg | null {
    const s = this.segs.get(i); if (!s) return null;
    if (s.key !== this.keyOf(i)) return null;
    s.used = performance.now(); return s;
  }
  has(i: number) { return !!this.get(i); }
  /** Rendering this segment failed for the current project (so it can't be played from the cache). */
  didFail(i: number) { return this.failed.get(i) === this.keyOf(i); }
  /** Which parts of the timeline are rendered (for the strip under the ruler). */
  ranges(): { t0: number; t1: number }[] {
    const out: { t0: number; t1: number }[] = []; const n = segCount(store.duration);
    for (let i = 0; i < n; i++) { const s = this.segs.get(i); if (s && s.key === this.keyOf(i)) out.push({ t0: s.t0, t1: s.t0 + s.dur }); }
    return out;
  }
  /** Rendering progress of one segment (0 to 1), or -1 if it isn't being rendered right now. */
  partProgress(i: number) { return this.jobs.get(i)?.p ?? -1; }
  /** How far the whole wanted range is: segments ready out of segments wanted, counting parts in progress. */
  overall(): { ready: number; total: number; busy: boolean; p: number } {
    const w = this.window(); let ready = 0, part = 0;
    for (const i of w) { if (this.has(i)) ready++; else part += this.jobs.get(i)?.p ?? 0; }
    return { ready, total: w.length, busy: this.jobs.size > 0 || this.timer !== 0, p: w.length ? (ready + part) / w.length : 1 };
  }
  stats() { let bytes = 0; for (const s of this.segs.values()) bytes += s.bytes; return { segments: this.segs.size, bytes, worker: this.useWorkers }; }

  // ---- what should be rendered
  /** Segments wanted, nearest to the playhead first (forward before backward). */
  private window(): number[] {
    const dur = store.duration; if (dur <= 0) return [];
    const n = segCount(dur); const c = segIndex(store.time);
    const whole = n <= WHOLE_UP_TO;
    const ahead = whole ? n : Math.ceil(AHEAD_S / SEG), behind = whole ? n : Math.ceil(BEHIND_S / SEG);
    const out: number[] = [c];
    for (let k = 1; k <= ahead && c + k < n; k++) out.push(c + k);
    for (let k = 1; k <= behind && c - k >= 0; k++) out.push(c - k);
    return out;
  }
  private nextWanted(): number | null {
    if (this.urgentIdx !== null) {
      const u = this.urgentIdx;
      if (this.has(u) || this.didFail(u)) this.urgentIdx = null;
      else if (!this.jobs.has(u)) return u;
    }
    for (const i of this.window()) if (!this.has(i) && !this.didFail(i) && !this.jobs.has(i)) return i;
    return null;
  }

  // ---- control
  /** The player needs segment `segIndex(t0)` right now: render it before anything else. */
  ensure(t0: number, _t1?: number, urgent = false) {
    if (!urgent || this.mode === 'live') { this.schedule(0); return; }
    const i = segIndex(t0);
    if (this.has(i) || this.didFail(i)) return;
    this.urgentIdx = i;
    // all workers busy with something else: give up the least advanced job
    if (!this.jobs.has(i) && this.jobs.size >= this.capacity() && ![...this.jobs.values()].some(j => j.ac.signal.aborted)) {
      const worst = [...this.jobs.values()].sort((a, b) => a.p - b.p)[0]; worst?.ac.abort();
    }
    this.schedule(0);
  }
  /** Pause background rendering (while an export runs, which needs the whole machine). */
  hold(on: boolean) {
    this.held = on;
    if (on) this.cancel(); else this.schedule(0);
  }
  setUrgent(on: boolean) { if (!on) this.urgentIdx = null; }
  cancel() { this.urgentIdx = null; for (const j of this.jobs.values()) j.ac.abort(); this.emit(); }
  async clear() {
    this.cancel();
    for (const s of this.segs.values()) URL.revokeObjectURL(s.url);
    this.segs.clear(); this.failed.clear(); this.ver++;
    await removeAllFiles();
    this.emit(); this.schedule(0);
  }

  private schedule(ms: number) {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { this.timer = 0; void this.pump(); }, ms);
  }
  private capacity() { return this.useWorkers ? this.poolSize : 1; }

  private async pump() {
    if (this.pumping) { this.again = true; return; }
    this.pumping = true;
    try {
      do {
        this.again = false;
        if (this.mode === 'live' || this.held || document.hidden || store.duration <= 0) break;
        // not while the person is still dragging something (an urgent segment is the exception)
        if (this.urgentIdx === null && performance.now() < this.quietUntil) { this.schedule(this.quietUntil - performance.now() + 20); break; }
        while (this.jobs.size < this.capacity()) {
          const i = this.nextWanted(); if (i === null) break;
          this.start(i);
        }
      } while (this.again);
    } finally { this.pumping = false; this.emit(); }
  }

  private start(i: number) {
    const job: Job = { i, key: this.keyOf(i), p: 0, ac: new AbortController() };
    this.jobs.set(i, job); this.emit();
    this.run(job).finally(() => { this.jobs.delete(i); this.emit(); this.schedule(0); });
  }

  private async run(job: Job) {
    await this.ready;
    const { i } = job;
    const snap = structuredClone(store.project);
    const key = segKey(snap, i);
    if (key !== job.key) { job.key = key; }
    if (this.segs.get(i)?.key === key) return;
    const f = cacheFormat(snap);
    const dur = projectDuration(snap);
    const t0 = i * SEG, t1 = segEnd(i, dur);
    if (t1 <= t0) return;
    const name = `s${i}-${key}.mp4`;
    const onProgress = (p: number) => { job.p = p; this.emit(); };
    try {
      let r: RenderResult; let viaWorker = false;
      if (this.useWorkers) {
        try {
          const used = new Set<string>(); for (const c of clipsAround(snap, t0 - 1, t1 + 1)) if (c.media) used.add(c.media);
          r = await this.worker().render(snap, used, t0, t1, f.res, f.fps, name, onProgress, job.ac.signal); viaWorker = true;
        } catch (e) {
          const err = e as Error;
          if (err.name === 'AbortError' || job.ac.signal.aborted) throw e;
          // The background worker can't do it on this device (it died, or something it needs is missing there):
          // do this part in the editor instead, and keep doing so if the worker fails twice in a row.
          if (!(e instanceof WorkerDead) && ++this.workerFails < 2) console.warn('background render failed, trying in the editor', err);
          else this.useWorkers = false;
          r = await this.renderInline(snap, name, f, t0, t1, onProgress, job.ac.signal);
        }
      } else r = await this.renderInline(snap, name, f, t0, t1, onProgress, job.ac.signal);
      if (job.ac.signal.aborted) { if (r.name) void removeFile(r.name); return; }
      if (viaWorker) this.workerFails = 0;
      await this.store(i, key, r, f.fps, t0);
    } catch (e) {
      const err = e as Error;
      if (err.name === 'AbortError' || job.ac.signal.aborted) return;           // out of date: the scheduler asks again
      console.warn('preview render failed', err); this.failed.set(i, key);
    }
  }

  private worker(): RenderWorker {
    let w = this.workers.find(x => !x.busy && !x.dead);
    if (!w) {
      this.workers = this.workers.filter(x => !x.dead);
      if (this.workers.length < this.poolSize) { w = new RenderWorker(); this.workers.push(w); }
      else w = this.workers[0];
    }
    return w;
  }

  /** Fallback when background workers can't run on this device: render on the main thread, politely. */
  private async renderInline(snap: Project, name: string, f: { res: number; fps: number }, t0: number, t1: number, onProgress: (p: number) => void, signal: AbortSignal): Promise<RenderResult> {
    const sink = await openSegSink(name);
    this.rig ??= createRig(); this.rig.comp.dropAll();
    const opts: ExportOpts = { res: f.res, fps: f.fps, quality: 'high', audio: true, format: 'mp4' };
    const gate = async () => { while (!store.playing && performance.now() - this.lastActive < 600) await sleep(120); };
    const info = await exportProject(snap, opts, sink, onProgress, signal, { t0, t1, rig: this.rig, preview: true, keyInt: 1, gate });
    if (signal.aborted) { await sink.abort(); throw new DOMException('cancelled', 'AbortError'); }
    const buf = sink.buffer();
    return { name: sink.name, buffer: buf, frames: info.frames, w: info.w, h: info.h, bytes: buf?.byteLength ?? 0 };
  }

  private async store(i: number, key: string, r: RenderResult, fps: number, t0: number) {
    let blob: Blob;
    if (r.name) { const d = await dirHandle(); blob = new Blob([await (await d!.getFileHandle(r.name)).getFile()], { type: 'video/mp4' }); }
    else blob = new Blob([r.buffer!], { type: 'video/mp4' });
    const old = this.segs.get(i); if (old) { URL.revokeObjectURL(old.url); if (old.name) void removeFile(old.name); }
    this.segs.set(i, { i, key, url: URL.createObjectURL(blob), t0, dur: r.frames / fps, w: r.w, h: r.h, used: performance.now(), name: r.name, bytes: blob.size });
    this.trim();
  }

  /** Keep the cache from growing without bound: drop the segments least recently used. */
  private trim() {
    if (this.segs.size <= MAX_SEGS) return;
    const order = [...this.segs.values()].sort((a, b) => a.used - b.used);
    for (const s of order.slice(0, this.segs.size - MAX_SEGS)) { URL.revokeObjectURL(s.url); if (s.name) void removeFile(s.name); this.segs.delete(s.i); }
  }
}

export const previewCache = new PreviewCache();
