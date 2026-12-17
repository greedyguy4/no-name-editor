// Rendered preview cache.
//
// Compositing an edit live (decode several videos, run effects, draw, all inside one 16 ms frame) is not
// something every phone or laptop can do. After Effects, Premiere and Resolve solve this by rendering the
// timeline ahead of the playhead and playing the result. This does the same:
//
//   * The timeline is cut into short segments. Each segment is rendered by the same renderer as Export
//     (so the picture matches), at a small size, into a tiny video file kept in the app's private storage.
//   * Playing a segment is plain video playback, which every device does smoothly with hardware decoding.
//   * A segment is remembered together with a fingerprint of everything that affects it. Editing a clip only
//     invalidates the segments that clip touches, so a long edit never re-renders from the start.

import { store } from '../core/store';
import { clipEnd, projectDuration } from '../core/clipmath';
import { mediaRT } from '../media/media';
import { StreamTarget, BufferTarget, type Target } from 'mediabunny';
import { exportProject, createRig, type Rig, type ExportOpts } from './exporter';
import type { OutSink } from './sink';
import type { Project } from '../core/types';

export const SEG = 4;                 // seconds of timeline per segment
const LONG = 720;                     // long side of the rendered preview in pixels
const MAX_SEGS = 400;                 // keep at most this many segments on disk
const DIR = 'nne-cache';
const RENDER_VERSION = 1;             // bump when the renderer changes in a way that changes pictures

export interface Seg { i: number; key: string; url: string; t0: number; dur: number; w: number; h: number; used: number; name?: string; bytes: number }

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

/** Everything that changes what segment `i` looks or sounds like. */
export function segKey(p: Project, i: number): string {
  const a = i * SEG - 1, b = (i + 1) * SEG + 1;      // one second of margin for transitions and fades
  const clips = Object.values(p.clips).filter(c => c.start < b && clipEnd(c) > a).sort((x, y) => (x.id < y.id ? -1 : 1));
  const used = new Set<string>(); for (const c of clips) if (c.media) used.add(c.media);
  const media = [...used].map(id => { const m = p.media[id]; return m ? [m.id, m.dur, m.w, m.h, m.size, mediaRT.has(id) ? 1 : 0] : [id]; });
  const tracks = p.tracks.map(t => [t.id, t.kind, t.hide ? 1 : 0, t.mute ? 1 : 0]);
  const f = cacheFormat(p);
  return cyrb53(JSON.stringify([RENDER_VERSION, p.w, p.h, p.fps, p.bg, f, tracks, clips, media]));
}

/** Number of segments: a leftover shorter than half a second is folded into the last segment. */
export function segCount(dur: number): number { return Math.max(1, Math.ceil((dur - 0.5) / SEG - 1e-9)); }
export function segIndex(t: number): number { return Math.min(segCount(store.duration) - 1, Math.max(0, Math.floor(t / SEG + 1e-9))); }
function segEnd(i: number, dur: number): number { return i >= segCount(dur) - 1 ? dur : (i + 1) * SEG; }

// --------------------------------------------------------------------- storage
const hasOpfs = () => typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory;
async function dirHandle(): Promise<FileSystemDirectoryHandle | null> {
  try { return hasOpfs() ? await (await navigator.storage.getDirectory()).getDirectoryHandle(DIR, { create: true }) : null; } catch { return null; }
}
let swept = false;
async function sweepOld() {
  if (swept) return; swept = true;
  try {
    const d = await dirHandle(); if (!d) return;
    const names: string[] = []; for await (const [n] of d.entries()) names.push(n);
    for (const n of names) await d.removeEntry(n).catch(() => { /* in use */ });
  } catch { /* ignore */ }
}

async function openSegSink(name: string): Promise<OutSink & { handle: FileSystemFileHandle | null; blob(): Promise<Blob> }> {
  await sweepOld();
  const d = await dirHandle();
  if (d) {
    try {
      const handle = await d.getFileHandle(name, { create: true });
      const ws = await handle.createWritable();
      const target: Target = new StreamTarget(ws as unknown as WritableStream<never>, { chunked: true, chunkSize: 4 * 1024 * 1024 });
      return {
        target, where: 'disk', handle,
        finish: async () => ({}), abort: async () => { try { await ws.abort(); } catch { /* ignore */ } await d.removeEntry(name).catch(() => { /* ignore */ }); },
        blob: async () => new Blob([await handle.getFile()], { type: 'video/mp4' }),
      };
    } catch { /* fall through to memory */ }
  }
  const target = new BufferTarget();
  return { target, where: 'memory', handle: null, finish: async () => ({}), abort: async () => { /* nothing */ }, blob: async () => new Blob([target.buffer!], { type: 'video/mp4' }) };
}

// ------------------------------------------------------------------------ cache
export type PlayMode = 'auto' | 'live' | 'rendered';
const MODE_KEY = 'nne.playmode', HEAVY_KEY = 'nne.heavy';

export class PreviewCache {
  private segs = new Map<number, Seg>();
  private wanted: number[] = [];
  private failed = new Map<number, string>();           // segment -> key that failed to render
  private running = false;
  private ac: AbortController | null = null;
  private rig: Rig | null = null;
  private cur: { i: number; key: string; p: number } | null = null;
  private lastActive = 0;
  private urgent = false;
  private ver = 0; private keyMemo = new Map<number, { ver: number; key: string }>();
  private listeners = new Set<() => void>();
  onChange(cb: () => void) { this.listeners.add(cb); return () => this.listeners.delete(cb); }
  private emit() { this.listeners.forEach(f => f()); }

  constructor() {
    // Rendering in the background must never make editing feel slow: pause between frames while the person is busy.
    const bump = () => { this.lastActive = performance.now(); };
    for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel']) window.addEventListener(ev, bump, { passive: true, capture: true });
    store.on(c => {
      if (c === 'project' || c === 'media') this.ver++;
      if (c !== 'project' || !this.cur) return;
      // The segment being rendered is out of date now: stop it and let the scheduler start over.
      if (segKey(store.project, this.cur.i) !== this.cur.key) this.ac?.abort();
    });
  }

  // ---- settings
  get mode(): PlayMode { try { const v = localStorage.getItem(MODE_KEY); return v === 'live' || v === 'rendered' ? v : 'auto'; } catch { return 'auto'; } }
  setMode(m: PlayMode) {
    try { localStorage.setItem(MODE_KEY, m); if (m === 'live') localStorage.removeItem(HEAVY_KEY); } catch { /* ignore */ }
    if (m === 'live') this.cancel();
    this.emit();
  }
  /** This device was found to be too slow for live playback of heavy edits. */
  get deviceHeavy(): boolean { try { return localStorage.getItem(HEAVY_KEY) === '1'; } catch { return false; } }
  markHeavy(on = true) { try { if (on) localStorage.setItem(HEAVY_KEY, '1'); else localStorage.removeItem(HEAVY_KEY); } catch { /* ignore */ } }

  // ---- queries
  /** The finished segment `i`, if it still matches the current project. */
  private keyOf(i: number): string {
    const m = this.keyMemo.get(i); if (m && m.ver === this.ver) return m.key;
    const key = segKey(store.project, i); this.keyMemo.set(i, { ver: this.ver, key }); return key;
  }
  get(i: number): Seg | null {
    const s = this.segs.get(i); if (!s) return null;
    if (s.key !== this.keyOf(i)) return null;
    s.used = performance.now(); return s;
  }
  has(i: number) { return !!this.get(i); }
  /** Rendering this segment failed for the current project (so playing it from the cache is not possible). */
  didFail(i: number) { return this.failed.get(i) === this.keyOf(i); }
  /** Which segments are rendered (for the timeline strip). */
  ranges(): { t0: number; t1: number }[] {
    const out: { t0: number; t1: number }[] = []; const n = segCount(store.duration);
    for (let i = 0; i < n; i++) { const s = this.segs.get(i); if (s && s.key === this.keyOf(i)) out.push({ t0: s.t0, t1: s.t0 + s.dur }); }
    return out;
  }
  get progress(): { busy: boolean; i: number; p: number; queued: number } {
    return { busy: !!this.cur, i: this.cur?.i ?? -1, p: this.cur?.p ?? 0, queued: this.wanted.length };
  }
  stats() { let bytes = 0; for (const s of this.segs.values()) bytes += s.bytes; return { segments: this.segs.size, bytes }; }

  // ---- control
  /** Make sure segments covering [t0, t1) get rendered, nearest first. `urgent` ignores the "person is busy" pause. */
  ensure(t0: number, t1: number, urgent = false) {
    const n = segCount(store.duration);
    const a = segIndex(t0), b = Math.min(n - 1, segIndex(Math.max(t0, t1 - 1e-6)));
    const want: number[] = [];
    for (let i = a; i <= b; i++) if (!this.has(i) && this.failed.get(i) !== this.keyOf(i)) want.push(i);
    this.wanted = want;
    if (urgent) this.urgent = true;
    if (want.length) void this.pump();
    this.emit();
  }
  cancel() { this.wanted = []; this.urgent = false; this.ac?.abort(); this.emit(); }
  setUrgent(on: boolean) { this.urgent = on; }

  async clear() {
    this.cancel();
    for (const s of this.segs.values()) { URL.revokeObjectURL(s.url); }
    this.segs.clear(); this.failed.clear();
    try { const d = await dirHandle(); if (d) { const names: string[] = []; for await (const [n] of d.entries()) names.push(n); for (const n of names) await d.removeEntry(n).catch(() => { /* ignore */ }); } } catch { /* ignore */ }
    this.emit();
  }

  private async gate() {
    // wait while the person is dragging, typing or scrolling (unless they are waiting for this very render)
    while (!this.urgent && performance.now() - this.lastActive < 600 && !store.playing) await new Promise(r => setTimeout(r, 120));
  }

  private async pump() {
    if (this.running) return; this.running = true;
    try {
      while (this.wanted.length) {
        const i = this.wanted.shift()!;
        const snap = structuredClone(store.project);
        const key = segKey(snap, i);
        if (this.segs.get(i)?.key === key) continue;
        this.cur = { i, key, p: 0 }; this.ac = new AbortController(); this.emit();
        try { await this.renderSeg(snap, i, key, this.ac.signal); }
        catch (e) {
          if ((e as Error).name === 'AbortError' || this.ac.signal.aborted) { this.wanted = []; }   // out of date: the scheduler will ask again
          else { console.warn('preview render failed', e); this.failed.set(i, key); }
        }
        this.cur = null; this.emit();
      }
    } finally { this.running = false; this.cur = null; this.ac = null; this.emit(); }
  }

  private async renderSeg(p: Project, i: number, key: string, signal: AbortSignal) {
    const f = cacheFormat(p);
    const dur = projectDuration(p);
    const t0 = i * SEG, t1 = segEnd(i, dur);
    if (t1 <= t0) return;
    const sink = await openSegSink(`s${i}-${key}.mp4`);
    this.rig ??= createRig();
    const opts: ExportOpts = { res: f.res, fps: f.fps, quality: 'high', audio: true, format: 'mp4' };
    const info = await exportProject(p, opts, sink, fr => { if (this.cur) { this.cur.p = fr; this.emit(); } }, signal,
      { t0, t1, rig: this.rig, preview: true, keyInt: 1, gate: () => this.gate() });
    const blob = await sink.blob();
    if (signal.aborted) { await sink.abort(); throw new DOMException('stale', 'AbortError'); }
    const old = this.segs.get(i); if (old) { URL.revokeObjectURL(old.url); if (old.name) void this.removeFile(old.name); }
    this.segs.set(i, { i, key, url: URL.createObjectURL(blob), t0, dur: info.frames / f.fps, w: info.w, h: info.h, used: performance.now(), name: sink.handle?.name, bytes: blob.size });
    this.trim();
  }

  private async removeFile(name: string) { try { const d = await dirHandle(); await d?.removeEntry(name); } catch { /* ignore */ } }

  /** Keep the cache from growing without bound: drop the segments least recently used. */
  private trim() {
    if (this.segs.size <= MAX_SEGS) return;
    const order = [...this.segs.values()].sort((a, b) => a.used - b.used);
    for (const s of order.slice(0, this.segs.size - MAX_SEGS)) { URL.revokeObjectURL(s.url); if (s.name) void this.removeFile(s.name); this.segs.delete(s.i); }
  }
}

export const previewCache = new PreviewCache();
