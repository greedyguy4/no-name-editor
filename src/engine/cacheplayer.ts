// Plays the rendered preview segments (see cache.ts) with two <video> elements laid over the preview canvas.
// While one segment plays, the next one is loaded in the other element and started the moment the first ends.
// The picture and the sound both come from the video file, so they cannot drift apart.

import { store } from '../core/store';
import { previewCache, segIndex, SEG, type Seg } from './cache';
import { looksGarbled } from './sanity';

const SILENT = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQAAAAA=';
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const frame = () => new Promise<number>(r => requestAnimationFrame(r));

export interface PlayerCallbacks {
  time(t: number): void;        // the playhead moved
  end(): void;                  // reached the end of the project
  wait(waiting: boolean): void; // true while waiting for a segment to finish rendering
  fail(why: string): void;      // can't play from the cache; the caller falls back to live playback
}

export class CachePlayer {
  private els: HTMLVideoElement[];
  /** The picture is also copied onto this canvas every frame. Some Linux graphics set-ups leave a <video> layer blank
   *  even though it plays; a canvas drawn from the same video is always composited like any other canvas.
   *  If the copy fails the canvas stays transparent and the video underneath shows through. */
  private out: HTMLCanvasElement; private octx: CanvasRenderingContext2D | null;
  private token = 0;
  private checked: Seg | null = null;
  private seekTo: number | null = null;
  private pre: { el: HTMLVideoElement; seg: Seg } | null = null;
  active = false;

  constructor(parent: HTMLElement) {
    this.els = [0, 1].map(() => {
      const v = document.createElement('video');
      v.playsInline = true; v.preload = 'auto'; v.disablePictureInPicture = true; v.controls = false;
      v.setAttribute('aria-hidden', 'true');
      v.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;object-fit:fill;background:#000;pointer-events:none;visibility:hidden';
      parent.appendChild(v);
      return v;
    });
    this.out = document.createElement('canvas');
    this.out.setAttribute('aria-hidden', 'true');
    this.out.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;visibility:hidden';
    this.octx = this.out.getContext('2d', { alpha: true });
    parent.appendChild(this.out);
  }

  /** Copy the playing video's current frame onto the overlay canvas. */
  private paint(v: HTMLVideoElement | null) {
    if (!v || !this.octx || v.readyState < 2 || v.videoWidth < 2) return;
    const w = v.videoWidth, h = v.videoHeight;
    if (this.out.width !== w || this.out.height !== h) { this.out.width = w; this.out.height = h; }
    try { this.octx.drawImage(v, 0, 0, w, h); this.out.style.visibility = 'visible'; } catch { this.out.style.visibility = 'hidden'; }
  }

  private hide(v: HTMLVideoElement) { v.style.visibility = 'hidden'; if (this.els.every(e => e.style.visibility === 'hidden')) this.out.style.visibility = 'hidden'; }
  private show(v: HTMLVideoElement) { v.style.visibility = 'visible'; }
  private other(v: HTMLVideoElement | null) { return this.els[0] === v ? this.els[1] : this.els[0]; }

  private async ready(el: HTMLVideoElement, ms = 8000): Promise<void> {
    if (el.readyState >= 3) return;
    await new Promise<void>((res, rej) => {
      const done = () => { clean(); res(); };
      const err = () => { clean(); rej(new Error('video error')); };
      const to = setTimeout(() => { clean(); rej(new Error('video timeout')); }, ms);
      const clean = () => { clearTimeout(to); el.removeEventListener('canplay', done); el.removeEventListener('error', err); };
      el.addEventListener('canplay', done); el.addEventListener('error', err);
    });
  }
  private async prepare(el: HTMLVideoElement, seg: Seg, at: number) {
    if (el.dataset.src !== seg.url) { el.dataset.src = seg.url; el.src = seg.url; el.load(); }
    await this.ready(el);
    if (Math.abs(el.currentTime - at) > 0.03) {
      el.currentTime = at;
      await new Promise<void>(res => { const d = () => { el.removeEventListener('seeked', d); res(); }; el.addEventListener('seeked', d); setTimeout(d, 3000); });
    }
  }

  /** Start playing at timeline time `t`. Must be called from the same click or key press that started playback. */
  start(t: number, cb: PlayerCallbacks) {
    this.stop();
    // Phones only allow sound from a video that was started by a tap, and rendering may take a few seconds,
    // so start both elements (silently) right now while the tap is still fresh.
    for (const el of this.els) { el.dataset.src = ''; el.src = SILENT; el.muted = false; el.volume = 1; void el.play().catch(() => { /* no gesture: handled when starting for real */ }); }
    const token = ++this.token; this.active = true; this.seekTo = null; this.pre = null;
    void this.run(token, t, cb);
  }
  /** Unlock both elements for sound. Call inside a tap or key press, even if playback starts later. */
  prime() { for (const el of this.els) if (!el.dataset.src) { el.src = SILENT; el.muted = false; el.volume = 1; void el.play().catch(() => { /* no gesture */ }); } }
  seek(t: number) { if (this.active) this.seekTo = t; }
  stop() {
    this.token++; this.active = false; this.pre = null;
    for (const el of this.els) { el.pause(); this.hide(el); }
    this.out.style.visibility = 'hidden';
  }

  private async run(token: number, t0: number, cb: PlayerCallbacks) {
    const live = () => token === this.token;
    let t = t0; let seg: Seg | null = null; let v: HTMLVideoElement | null = null; let waiting = false;
    const setWait = (w: boolean) => { if (w !== waiting) { waiting = w; cb.wait(w); } };
    try {
      while (live()) {
        if (this.seekTo !== null) {
          const to = this.seekTo; this.seekTo = null; t = to;
          if (seg && v && segIndex(to) === seg.i && previewCache.get(seg.i) === seg) { v.currentTime = Math.max(0, to - seg.t0); cb.time(t); }
          else { seg = null; v?.pause(); }
        }
        const dur = store.duration;
        if (t >= dur - 0.02) { cb.end(); return; }
        // ---- need a (different) segment?
        const i = segIndex(t);
        if (!seg || seg.i !== i || previewCache.get(i) !== seg) {
          const s = previewCache.get(i);
          if (!s) {
            if (previewCache.didFail(i)) { cb.fail('render failed'); return; }
            if (v) { v.pause(); this.hide(v); }          // show the live picture of the edit while the render finishes
            setWait(true); previewCache.ensure(t, t + SEG * 3, true); await sleep(80); continue;
          }
          const el: HTMLVideoElement = this.pre && this.pre.seg === s ? this.pre.el : this.other(v);
          this.pre = null;
          await this.prepare(el, s, Math.max(0, t - s.t0));
          if (!live()) return;
          el.muted = false; el.volume = 1;
          try { await el.play(); } catch (e) { cb.fail('play blocked: ' + (e as Error).message); return; }
          this.show(el); if (v && v !== el) { v.pause(); this.hide(v); }
          v = el; seg = s; setWait(false); this.paint(el);
        }
        // ---- one video frame of playback
        await frame(); if (!live()) return;
        const el: HTMLVideoElement = v!; const lt = el.currentTime; this.paint(el);
        // once per segment: a picture that is only noise means this graphics driver garbles decoded video
        if (this.checked !== seg && lt > 0.12 && el.videoWidth > 1 && this.out.style.visibility === 'visible') {
          this.checked = seg;
          if (looksGarbled(this.out, this.out.width, this.out.height)) { cb.fail('garbled: the rendered picture decoded as noise'); return; }
        }
        t = seg.t0 + lt; cb.time(t);
        if (el.ended || lt >= seg.dur - 0.012) { t = seg.t0 + seg.dur; continue; }
        if (el.paused && !el.seeking) void el.play().catch(() => { /* retried next frame */ });
        // keep the next segments coming and get the following one ready in the idle element
        if (lt > 0.2) {
          const nx = previewCache.get(seg.i + 1);
          if (nx && (!this.pre || this.pre.seg !== nx)) {
            const idle = this.other(el);
            this.pre = { el: idle, seg: nx };
            idle.dataset.src = nx.url; idle.src = nx.url; idle.preload = 'auto'; idle.muted = false; idle.load();
          }
        }
      }
    } catch (e) { if (live()) cb.fail((e as Error).message); }
  }
}
