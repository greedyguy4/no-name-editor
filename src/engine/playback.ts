import { Compositor } from '../render/compositor';
import { buildLayers, isActive, type Provider, type SourceInfo } from '../render/layers';
import { store } from '../core/store';
import type { Clip } from '../core/types';
import { valueAt, srcTimeAt, clipEnd, hexToRgb, hasKeys } from '../core/clipmath';
import { clamp } from '../core/ease';
import { mediaRT, onProxyReady } from '../media/media';
import { LEVELS, startLevel, setPreviewIssue, previewIssueText, type PerfSnapshot } from './perf';
import { previewCache } from './cache';
import { CachePlayer, type PlayerCallbacks } from './cacheplayer';
import { isWebKitGTK } from '../render/glcanvas';
import { SinkFrames } from './sinkframes';
import { looksGarbled } from './sanity';

interface MediaEl {
  clip: string; media: string; kind: 'video' | 'audio';
  el: HTMLVideoElement | HTMLAudioElement;
  gain?: GainNode; node?: MediaElementAudioSourceNode;
  dirty: boolean; frames: number; lastT: number; used: number; w: number; h: number;
  seekAt?: number; proxied?: boolean;
  born: number; ever: boolean;             // when the element was made, and whether it ever showed a frame
  want: number;                            // source time the clip needs now
  useSink: boolean; sinkSlow?: boolean; sink?: SinkFrames; sinkSerial: number; garbleN: number;
}

/** Live preview: owns the GPU compositor, the <video>/<audio> elements and the playback clock. */
export class Engine implements Provider {
  readonly comp: Compositor;
  private els = new Map<string, MediaEl>();
  private host: HTMLDivElement;
  private ctx: AudioContext | null = null;
  playing = false;
  private startWall = 0; private startTime = 0;
  private raf = 0; private renderQueued = false; private seekToken = 0;
  private sizeKey = '';
  private box: { w: number; h: number } | undefined;
  private level = 0;            // performance level (see perf.ts): 0 = full quality … 4 = lightest
  private baseLevel = 0;
  private bad = new Set<number>(); // levels that proved too heavy for this project
  private emaMs = 0; private emaFps = 0; private dropped = 0;
  onPerf: () => void = () => {};
  /** Playing from the pre-rendered copy instead of compositing live. */
  rendered = false; waiting = false;
  private cplayer: CachePlayer | null = null; private rcb: PlayerCallbacks | null = null;
  private forceLive = false;
  private tLast = 0;
  private pvLong = 1280;                       // long side of the preview in pixels
  private scratch = new Map<string, HTMLCanvasElement>();
  private lastDraw = 0; private ema = 0; private drawn = 0;
  onPlayState: (p: boolean) => void = () => {};
  onError: (m: string) => void = () => {};
  frameMs = 0;

  constructor(readonly canvas: HTMLCanvasElement) {
    this.comp = new Compositor(canvas, { float: false });
    this.host = document.createElement('div');
    this.host.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;overflow:hidden;opacity:0.01;pointer-events:none;z-index:-1';
    document.body.appendChild(this.host);
    store.on(c => {
      if (c === 'project' || c === 'ui' || c === 'media') this.requestRender();
      else if (c === 'time' && !this.playing) this.requestRender();
    });
    this.baseLevel = this.level = startLevel(this.comp.gl);
    this.applySize();
    onProxyReady(() => this.requestRender());
    store.on(c => { if (c === 'project' && !this.playing && this.bad.size) this.bad.clear(); });
    previewCache.onChange(() => this.onPerf());
  }

  /** Playback always comes from the rendered preview unless the person chose live playback. */
  private shouldRender(): boolean { return !this.forceLive && previewCache.mode !== 'live'; }

  private playRendered() {
    this.rendered = true; this.playing = true; this.seekToken++;
    store.playing = true; this.onPlayState(true); store.emit('ui');
    this.cplayer ??= new CachePlayer(this.canvas.parentElement!);
    const cb: PlayerCallbacks = this.rcb = {
      time: t => { store.time = t; store.emit('time'); },
      end: () => {
        if (store.settings.loop && store.duration > 0) { store.time = 0; store.emit('time'); this.cplayer!.start(0, cb); }
        else { store.setTime(store.duration); this.pause(); }
      },
      wait: w => { this.waiting = w; this.onPerf(); if (w) this.requestRender(); },
      fail: why => {
        console.warn('rendered preview unavailable:', why);
        setPreviewIssue(why);
        if (why.startsWith('garbled')) previewCache.setMode('live');       // stay on live playback from now on (Settings can switch it back)
        this.pause(); this.forceLive = true;
        const detail = previewIssueText(why);
        this.onError(`The rendered preview could not play here${detail ? ` (${detail})` : ''}, so it is playing live instead.`);
        void this.play();
      },
    };
    this.cplayer.start(store.time, cb);
  }

  // ------------------------------------------------------------------ sizing
  applySize(box?: { w: number; h: number }) {
    if (box) this.box = box; else box = this.box;
    const p = store.project; const s = store.settings.previewRes;
    let long = s > 0 ? s : 1280;
    if (s === 0 && box) {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const fit = Math.min(box.w / p.w, box.h / p.h) * dpr;
      long = Math.min(1280, Math.max(360, Math.round(Math.max(p.w, p.h) * fit)));
    }
    if (s === 0 && this.playing && !this.rendered) long *= LEVELS[this.level].scale;   // (a resize clears the canvas, which must keep showing the live frame while a rendered preview loads)
    this.pvLong = long;
    const k = Math.min(1, long / Math.max(p.w, p.h));
    const w = Math.max(2, Math.round(p.w * k)), h = Math.max(2, Math.round(p.h * k));
    const key = `${w}x${h}`;
    if (key !== this.sizeKey) { this.sizeKey = key; this.comp.setSize(w, h); this.requestRender(); }
  }

  // ---------------------------------------------------------------- provider
  media(clip: Clip): SourceInfo | null {
    const rt = mediaRT.get(clip.media ?? ''); if (!rt) return null;
    const key = 'c:' + clip.id;
    const has = this.comp.hasTexture(key);
    if (clip.kind === 'image') {
      if (has) return { src: null, w: rt.ref.w, h: rt.ref.h };
      return rt.bitmap ? { src: rt.bitmap, w: rt.bitmap.width, h: rt.bitmap.height } : null;
    }
    const me = this.els.get(clip.id);
    if (!me || me.kind !== 'video') return has ? { src: null, w: rt.ref.w, h: rt.ref.h } : null;
    const v = me.el as HTMLVideoElement;
    if (me.useSink && me.sink) {
      const f = me.sink.request(me.want);
      if (!f) return has ? { src: null, w: rt.ref.w, h: rt.ref.h } : null;
      if (me.sinkSerial === me.sink.serial && has) return { src: null, w: me.w, h: me.h };
      me.sinkSerial = me.sink.serial; me.w = f.width; me.h = f.height;
      return { src: f as unknown as HTMLCanvasElement, w: f.width, h: f.height };
    }
    const ready = v.readyState >= 2 && v.videoWidth > 0;
    if (ready && (me.dirty || !has)) {
      me.dirty = false; const vw = v.videoWidth, vh = v.videoHeight;
      // Don't push more pixels to the GPU than the preview can show: a 4K frame is cut down to the
      // preview size first (a cheap GPU copy), which makes a big difference on laptops and phones.
      const want = Math.max(640, this.pvLong), longSide = Math.max(vw, vh);
      if (isWebKitGTK || longSide > want * 1.15) {
        const k = Math.min(1, want / longSide), w = Math.round(vw * k), h = Math.round(vh * k);
        let cv = this.scratch.get(clip.id);
        if (!cv) { cv = document.createElement('canvas'); this.scratch.set(clip.id, cv); }
        if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
        cv.getContext('2d', { alpha: false })!.drawImage(v, 0, 0, w, h);
        // once per clip: if the copy is only noise, this system's player can't be trusted with this file
        if (me.garbleN < 3 && v.readyState >= 2) {
          me.garbleN++;
          if (looksGarbled(cv, w, h)) {
            const c = store.clip(me.clip); setPreviewIssue('garbled: the video player returned noise');
            if (c) { this.useSink(me, c, mediaRT.get(me.media)?.ref.name ?? 'video'); this.requestRender(); }
          }
        }
        me.w = w; me.h = h; return { src: cv, w, h };
      }
      me.w = vw; me.h = vh; return { src: v, w: vw, h: vh };
    }
    if (has) return { src: null, w: me.w || rt.ref.w, h: me.h || rt.ref.h };
    return null;
  }
  has(key: string) { return this.comp.hasTexture(key); }
  lut(id: string) { return mediaRT.get(id)?.lut ?? null; }

  // ------------------------------------------------------------ element pool
  private ensureEl(c: Clip): MediaEl | null {
    let me = this.els.get(c.id);
    const rt = mediaRT.get(c.media ?? ''); if (!rt) return null;
    if (me && me.media !== c.media) { this.release(me); me = undefined; }
    // a small preview copy became ready: switch to it while paused (never in the middle of playback)
    if (me && rt.proxyUrl && !me.proxied && !this.playing) { this.release(me, true); me = undefined; }   // (the last picture stays on screen until the new element has one)
    if (!me) {
      const kind = c.kind === 'video' ? 'video' : 'audio';
      const el = document.createElement(kind) as HTMLVideoElement | HTMLAudioElement;
      el.preload = 'auto'; (el as HTMLVideoElement).playsInline = true;
      el.src = rt.proxyUrl ?? rt.url;
      this.host.appendChild(el);
      const m: MediaEl = { clip: c.id, media: c.media!, kind, el, dirty: true, frames: -1, lastT: -1, used: performance.now(), w: 0, h: 0, proxied: !!rt.proxyUrl, born: performance.now(), ever: false, want: 0, useSink: false, sinkSerial: -1, garbleN: 0 };
      el.addEventListener('seeked', () => { m.dirty = true; });
      el.addEventListener('loadeddata', () => {
        m.ever = true; m.dirty = true;
        if (m.useSink && m.sinkSlow) { m.useSink = false; m.sinkSlow = false; m.sink?.dispose(); m.sink = undefined; }   // it only needed a moment
        this.requestRender();
      });
      // (taking the source away from a released element also raises 'error' in some engines: only report real failures)
      el.addEventListener('error', () => {
        if (this.els.get(c.id) !== m || !el.getAttribute('src')) return;
        // the built-in player can't open this file: decode the frames ourselves
        if (kind === 'video') { this.useSink(m, c, rt.ref.name); this.requestRender(); } else this.onError(`Couldn't play ${rt.ref.name}`);
      });
      this.els.set(c.id, m); me = m;
      // a player that hasn't shown anything after a few seconds is replaced by direct decoding until it does
      if (kind === 'video') setTimeout(() => { if (this.els.get(c.id) === m && !m.ever && !m.useSink) { this.useSink(m, c, rt.ref.name, true); this.requestRender(); } }, 3500);
      if (this.ctx) this.attachAudio(me);
    }
    me.used = performance.now();
    return me;
  }

  /** Switch a clip from the <video> element to decoding frames directly (see sinkframes.ts). */
  private useSink(me: MediaEl, c: Clip, name: string, slow = false) {
    if (me.useSink) return;
    const rt = mediaRT.get(c.media ?? ''); if (!rt) return;
    me.useSink = true; me.sinkSlow = slow;
    me.sink = new SinkFrames(rt.file, Math.max(640, this.pvLong), () => this.requestRender());
    console.warn(`${name}: using direct frame decoding instead of the built-in video player`);
  }

  private attachAudio(me: MediaEl) {
    if (!this.ctx || me.node) return;
    try {
      me.node = this.ctx.createMediaElementSource(me.el);
      me.gain = this.ctx.createGain();
      me.node.connect(me.gain).connect(this.ctx.destination);
      // In Chromium the element's own volume still scales the signal that enters the graph,
      // so it must stay at 1. Loudness is controlled by the gain node only.
      me.el.volume = 1;
    } catch { /* already attached */ }
  }

  private release(me: MediaEl, keepTexture = false) {
    try { me.el.pause(); me.el.removeAttribute('src'); me.el.load(); } catch { /* ignore */ }
    me.node?.disconnect(); me.gain?.disconnect(); me.sink?.dispose();
    me.el.remove(); this.els.delete(me.clip); this.scratch.delete(me.clip);
    if (!keepTexture) this.comp.dropTexture('c:' + me.clip);
  }

  private gc(activeIds: Set<string>) {
    const now = performance.now();
    for (const me of [...this.els.values()]) {
      if (activeIds.has(me.clip)) continue;
      if (now - me.used > 3500 || !store.clip(me.clip)) this.release(me);
    }
    if (this.els.size > 10) {
      const idle = [...this.els.values()].filter(m => !activeIds.has(m.clip)).sort((a, b) => a.used - b.used);
      while (this.els.size > 10 && idle.length) this.release(idle.shift()!);
    }
  }

  // ------------------------------------------------------------------- sync
  private audioGain(c: Clip, lt: number): number {
    const tr = store.track(c.track);
    if (c.mute || tr?.mute) return 0;
    let g = valueAt(c, 'vol', clamp(lt, 0, c.dur));
    if (c.fadeIn && c.fadeIn > 0) g *= clamp(lt / c.fadeIn, 0, 1);
    if (c.fadeOut && c.fadeOut > 0) g *= clamp((c.dur - lt) / c.fadeOut, 0, 1);
    return g;
  }

  /**
   * Timeline time according to the media that is actually playing. Following the media (instead of
   * forcing it to follow the wall clock) means a slow frame makes playback slow down smoothly rather
   * than triggering seeks, and sound and picture can never drift apart.
   */
  private mediaTime(wallT: number): number | null {
    const p = store.project; let best: number | null = null; let bestVideo = false;
    for (const id in p.clips) {
      const c = p.clips[id];
      if (c.kind !== 'video' && c.kind !== 'audio') continue;
      if (hasKeys(c, 'spd')) continue;
      const me = this.els.get(c.id); if (!me) continue;
      const el = me.el;
      if (el.paused || el.seeking || el.readyState < 3 || el.currentTime <= 0) continue;
      const rate = c.p.spd ?? 1; if (Math.abs(el.playbackRate - rate) > 0.01) continue;
      const tt = c.start + (el.currentTime - c.src) / rate;
      if (tt < c.start || tt >= clipEnd(c) || Math.abs(tt - wallT) > 0.4) continue;
      const isV = me.kind === 'video';
      if (best === null || (isV && !bestVideo)) { best = tt; bestVideo = isV; }
    }
    return best;
  }

  /** Make sure every media element is positioned for time t. Returns elements that are still seeking. */
  private sync(t: number, playing: boolean): MediaEl[] {
    const p = store.project; const seeking: MediaEl[] = [];
    const active = new Set<string>();
    for (const id in p.clips) {
      const c = p.clips[id];
      if (c.kind !== 'video' && c.kind !== 'audio') continue;
      const tr = store.track(c.track); if (!tr || (tr.kind === 'v' && tr.hide)) continue;
      const pre = c.trans?.dur ?? 0;
      const on = c.kind === 'audio' ? (t >= c.start && t < clipEnd(c)) : isActive(c, t);
      const soon = playing && !on && c.start > t && c.start - pre - t < 1.6;
      if (!on && !soon) continue;
      const me = this.ensureEl(c); if (!me) continue;
      active.add(c.id);
      const lt = t - c.start;
      const rt = mediaRT.get(c.media!)!;
      const want = clamp(srcTimeAt(c, Math.max(lt, soon ? -pre : lt)), 0, Math.max(0, rt.ref.dur - 0.04));
      me.want = want;
      const el = me.el;
      const frozen = lt < 0 && c.src === 0 && !c.trans; void frozen;
      if (!on) {                                   // pre-roll: park at the first frame
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - want) > 0.08) el.currentTime = want;
        continue;
      }
      if (playing) {
        const rate = clamp(valueAt(c, 'spd', clamp(lt, 0, c.dur)), 0.0625, 16);
        if (Math.abs(el.playbackRate - rate) > 0.005) el.playbackRate = rate;
        const atStartFrozen = lt < 0 && want <= 0.001;
        if (atStartFrozen) { if (!el.paused) el.pause(); if (el.currentTime > 0.05) el.currentTime = 0; }
        else {
          const drift = el.currentTime - want;
          // Seeking a playing video is expensive (it re-decodes from the previous keyframe), so only do it
          // when really needed, never while a seek is running, and at most about once a second.
          const stale = performance.now() - (me.seekAt ?? 0) > 800;
          if (!el.seeking && stale && (Math.abs(drift) > 0.4 || (el.paused && Math.abs(drift) > 0.05))) { el.currentTime = want; me.seekAt = performance.now(); }
          if (el.paused && el.readyState >= 2) void el.play().catch(() => { /* needs gesture */ });
          else if (el.paused) void el.play().catch(() => { /* ignore */ });
        }
        if (me.kind === 'video') {
          const v = el as HTMLVideoElement;
          const q = v.getVideoPlaybackQuality?.();
          const fr = q ? q.totalVideoFrames : -1;
          if (fr < 0 ? v.currentTime !== me.lastT : fr !== me.frames) me.dirty = true;
          me.frames = fr; me.lastT = v.currentTime;
        }
      } else {
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - want) > 0.5 / Math.max(1, rt.ref.fps || 30)) { el.currentTime = want; }
        if (el.seeking) seeking.push(me);
      }
      if (me.gain && this.ctx) {
        const g = playing ? this.audioGain(c, lt) : 0;
        me.gain.gain.setTargetAtTime(g, this.ctx.currentTime, 0.012);
      } else if (!me.gain) {
        (el as HTMLMediaElement).volume = playing ? clamp(this.audioGain(c, lt), 0, 1) : 0;
      }
    }
    // pause + silence everything that isn't active
    for (const me of this.els.values()) {
      if (active.has(me.clip)) continue;
      if (!me.el.paused) me.el.pause();
      if (me.gain && this.ctx) me.gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.01);
    }
    this.gc(active);
    return seeking;
  }

  // ----------------------------------------------------------------- drawing
  draw(t: number) {
    const t0 = performance.now();
    const p = store.project;
    const [r, g, b] = hexToRgb(p.bg);
    const layers = buildLayers(p, t, this);
    this.comp.render(layers, [r, g, b], p.w, p.h);
    this.frameMs = performance.now() - t0;
  }

  requestRender() {
    if (this.renderQueued || (this.playing && !this.waiting)) return;   // while waiting for the render the canvas shows the live frame
    this.renderQueued = true;
    requestAnimationFrame(() => { this.renderQueued = false; void this.renderPaused(); });
  }

  /** Render the current time while paused – waits for any seeking video elements first. */
  async renderPaused() {
    const token = ++this.seekToken;
    // At the very end of the project nothing is "on" any more, so show the last frame instead of an empty picture.
    const dur = store.duration, fr = 1 / Math.max(1, store.project.fps);
    const t = dur > 0 && store.time >= dur - 1e-3 ? Math.max(0, dur - fr * 0.5) : store.time;
    const seeking = this.sync(t, false);
    this.draw(t);
    if (!seeking.length) return;
    await Promise.race([
      Promise.all(seeking.map(me => new Promise<void>(res => {
        if (!me.el.seeking) return res();
        me.el.addEventListener('seeked', () => res(), { once: true });
      }))),
      new Promise(res => setTimeout(res, 450)),
    ]);
    if (token !== this.seekToken || (this.playing && !this.waiting)) return;
    for (const me of seeking) me.dirty = true;
    this.draw(t);
  }

  // --------------------------------------------------------------- transport
  private async ensureAudio() {
    if (!this.ctx) {
      try { this.ctx = new AudioContext({ latencyHint: 'interactive' }); } catch { this.ctx = null; }
      if (this.ctx) for (const me of this.els.values()) this.attachAudio(me);
    }
    if (this.ctx && this.ctx.state !== 'running') { try { await this.ctx.resume(); } catch { /* ignore */ } }
  }

  /** Apply the current performance level to the preview size and effects. */
  private applyLevel() {
    const auto = store.settings.previewRes === 0;
    const lv = LEVELS[this.level];
    this.comp.draft = auto && this.playing && lv.draft;
    this.applySize();
    this.onPerf();
  }
  /** Back to the level that suits this device, e.g. after removing a heavy clip. */
  resetLevel() { this.level = this.baseLevel; this.bad.clear(); this.applyLevel(); this.requestRender(); }
  get levelIndex() { return this.level; }
  get reduced() { return this.level > this.baseLevel; }
  snapshot(): PerfSnapshot {
    const lv = LEVELS[this.level]; let dropped = 0;
    for (const me of this.els.values()) if (me.kind === 'video') dropped += (me.el as HTMLVideoElement).getVideoPlaybackQuality?.().droppedVideoFrames ?? 0;
    return { level: this.level, levelName: lv.name, scale: lv.scale, fpsCap: lv.fpsCap, draft: lv.draft, fps: this.emaFps, drawMs: this.emaMs,
      layers: this.comp.stats.layers, fastLayers: this.comp.stats.fast, dropped: dropped + this.dropped };
  }

  /** Time how long the GPU needs for one preview frame of the current project (includes uploads). */
  benchmark(frames = 24): { ms: number; w: number; h: number; layers: number } {
    const t = store.time; this.seekToken++;
    this.sync(t, false); this.draw(t); this.comp.gl.finish();           // warm-up (shader compile, textures)
    const t0 = performance.now();
    for (let i = 0; i < frames; i++) {
      for (const me of this.els.values()) me.dirty = true;
      this.draw(t); this.comp.gl.finish();
    }
    return { ms: (performance.now() - t0) / frames, w: this.comp.W, h: this.comp.H, layers: this.comp.stats.layers };
  }
  get gl() { return this.comp.gl; }

  async play() {
    if (this.playing) return;
    const end = store.duration; if (end <= 0) return;
    if (store.time >= end - 0.02) store.setTime(0);
    // Still inside the tap or key press: unlock sound for the rendered-preview player in case we switch to it.
    if (this.shouldRender()) { this.cplayer ??= new CachePlayer(this.canvas.parentElement!); this.cplayer.prime(); }
    if (this.shouldRender()) { this.playRendered(); return; }
    await this.ensureAudio();
    this.playing = true; this.seekToken++;
    this.applyLevel();
    this.startWall = performance.now(); this.startTime = store.time;
    store.playing = true; this.onPlayState(true); store.emit('ui');
    this.lastDraw = 0; this.ema = 0; this.drawn = 0; this.tLast = store.time; this.dropped = 0;
    const playStart = performance.now(); let settled = 0;
    const tick = (now: number) => {
      if (!this.playing) return;
      // Draw at the project frame rate, not at the screen refresh rate: a 60 Hz screen
      // would otherwise upload and composite every frame twice for a 30 fps project.
      const auto = store.settings.previewRes === 0;
      const interval = 1000 / Math.min(clamp(store.project.fps || 30, 12, 60), auto ? LEVELS[this.level].fpsCap : 60);
      if (this.lastDraw && now - this.lastDraw < interval * 0.82) { this.raf = requestAnimationFrame(tick); return; }
      let t = this.startTime + (now - this.startWall) / 1000;
      const mt = this.mediaTime(t);
      if (mt !== null) { t = Math.max(this.tLast, mt); this.startTime = t; this.startWall = now; }
      this.tLast = t;
      const dur = store.duration;
      if (t >= dur) {
        if (store.settings.loop && dur > 0) { t = 0; this.startTime = 0; this.startWall = now; for (const me of this.els.values()) me.el.pause(); }
        else { store.setTime(dur); this.pause(); this.renderQueued = false; this.requestRender(); return; }
      }
      store.time = t; store.emit('time');
      this.sync(t, true);
      this.draw(t);
      // If the machine can't keep up, lower the preview resolution until it can.
      // (Export is never affected; it always renders at full quality.)
      if (this.lastDraw && !document.hidden) {
        const dt = now - this.lastDraw; this.ema = this.ema ? this.ema * 0.9 + dt * 0.1 : dt;
        this.emaFps = 1000 / Math.max(1, this.ema); this.emaMs = this.emaMs ? this.emaMs * 0.9 + this.frameMs * 0.1 : this.frameMs;
        if (dt > interval * 1.6) this.dropped++;
        // The first moments of playback include loading and seeking, so they don't count.
        // The worse it is, the sooner we react (a slideshow must not wait seconds to be noticed).
        const over = this.ema / interval;
        const need = over > 3 ? 5 : over > 1.8 ? 10 : 30;
        if (now - playStart > 900 && ++settled >= need && auto && this.level < LEVELS.length - 1 && over > 1.35) {
          this.bad.add(this.level); this.level = Math.min(LEVELS.length - 1, this.level + (over > 4 ? 2 : 1));
          this.applyLevel(); this.ema = interval; settled = 0;
        }
      }
      this.lastDraw = now;
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  pause() {
    if (!this.playing) return;
    this.playing = false; store.playing = false; cancelAnimationFrame(this.raf);
    if (this.rendered) { this.rendered = false; this.waiting = false; this.cplayer?.stop(); previewCache.setUrgent(false); }
    this.applyLevel();
    this.onPlayState(false); store.emit('ui');
    this.requestRender();
  }
  toggle() { if (this.playing) this.pause(); else void this.play(); }

  seek(t: number) {
    t = clamp(t, 0, Math.max(store.duration, 0) + 0.0001);
    if (this.playing) { this.startWall = performance.now(); this.startTime = t; }
    if (this.rendered) this.cplayer?.seek(t);
    store.time = t; store.emit('time');
    if (!this.playing) this.requestRender();
  }
  step(frames: number) { this.pause(); this.seek(Math.round(store.time * store.project.fps) / store.project.fps + frames / store.project.fps); }

  dispose() {
    this.pause();
    for (const me of [...this.els.values()]) this.release(me);
    this.host.remove(); this.comp.dispose(); void this.ctx?.close();
  }
}
