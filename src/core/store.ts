import {
  type Project, type Clip, type ClipKind, type Track, type MediaRef, type Ease, type Blend,
  newProject, uid, defaultText, defaultShape, ASPECTS,
} from './types';
import { fxDefaults, GEN_BY_ID } from './catalog';
import {
  baseOf, setBase, valueAt, hasKeys, upsertKey, removeKey, srcTimeAt, clipEnd, clipsOnTrack,
  projectDuration, snapFrame,
} from './clipmath';
import { interp } from './ease';

export type Change = 'project' | 'selection' | 'time' | 'ui' | 'media';

export interface Settings {
  mode: 'simple' | 'pro';
  zoom: number;            // timeline pixels per second
  ripple: boolean;
  snap: boolean;
  previewRes: number;      // 0 = auto, else max long edge in px
  loop: boolean;
  aspectTouched: boolean;
}

const SETTINGS_KEY = 'nne.settings.v1';
const AUTOSAVE_KEY = 'nne.autosave.v1';

function loadSettings(): Settings {
  const d: Settings = { mode: 'simple', zoom: 90, ripple: true, snap: true, previewRes: 0, loop: false, aspectTouched: false };
  try { Object.assign(d, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); } catch { /* ignore */ }
  return d;
}

export function makeClip(kind: ClipKind, o: Partial<Clip> = {}): Clip {
  return { id: uid('c'), kind, track: '', name: kind, start: 0, dur: 3, src: 0, p: {}, kf: {}, fx: [], blend: 'normal', ...o };
}

type Gap = [number, number];

export class Store {
  project: Project = newProject();
  sel: string[] = [];
  time = 0;
  playing = false;
  settings: Settings = loadSettings();
  /** Set while the user is dragging something (keeps the inspector from rebuilding). */
  busy = false;

  private hist: string[] = [];
  private fut: string[] = [];
  private lastKey = '';
  private lastAt = 0;
  private listeners = new Set<(c: Change) => void>();
  private saveTimer = 0;

  on(fn: (c: Change) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(c: Change) { for (const l of this.listeners) l(c); }

  // ------------------------------------------------------------------ history
  commit(fn: (p: Project) => void, key?: string) {
    const now = performance.now();
    if (!(key && key === this.lastKey && (this.busy || now - this.lastAt < 900))) {
      this.hist.push(JSON.stringify(this.project));
      if (this.hist.length > 120) this.hist.shift();
      this.fut.length = 0;
    }
    this.lastKey = key ?? ''; this.lastAt = now;
    fn(this.project);
    this.emit('project');
    this.autosaveSoon();
  }
  get canUndo() { return this.hist.length > 0; }
  get canRedo() { return this.fut.length > 0; }
  undo() {
    const s = this.hist.pop(); if (!s) return;
    this.fut.push(JSON.stringify(this.project));
    this.project = JSON.parse(s); this.lastKey = ''; this.afterJump();
  }
  redo() {
    const s = this.fut.pop(); if (!s) return;
    this.hist.push(JSON.stringify(this.project));
    this.project = JSON.parse(s); this.lastKey = ''; this.afterJump();
  }
  private afterJump() {
    this.sel = this.sel.filter(id => this.project.clips[id]);
    this.emit('selection'); this.emit('project'); this.autosaveSoon();
  }

  // ------------------------------------------------------------- persistence
  serialize(): string { return JSON.stringify(this.project); }
  load(json: string) {
    const p = JSON.parse(json) as Project;
    if (!p || p.v !== 1 || !p.tracks || !p.clips) throw new Error('Not a No name editor project');
    this.project = p; this.hist = []; this.fut = []; this.sel = []; this.time = 0;
    this.emit('selection'); this.emit('project'); this.emit('time'); this.emit('media');
  }
  reset() { this.project = newProject(); this.hist = []; this.fut = []; this.sel = []; this.time = 0; this.settings.aspectTouched = false;
    this.emit('selection'); this.emit('project'); this.emit('time'); this.emit('media'); }
  private autosaveSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      try { localStorage.setItem(AUTOSAVE_KEY, this.serialize()); } catch { /* quota / private mode */ }
    }, 700);
  }
  loadAutosave(): boolean {
    try {
      const s = localStorage.getItem(AUTOSAVE_KEY);
      if (!s) return false;
      const p = JSON.parse(s) as Project;
      if (!p || Object.keys(p.clips).length === 0) return false;
      this.load(s); return true;
    } catch { return false; }
  }
  saveSettings() { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch { /* ignore */ } }
  set<K extends keyof Settings>(k: K, v: Settings[K]) { this.settings[k] = v; this.saveSettings(); this.emit('ui'); }

  // ---------------------------------------------------------------- accessors
  get clips(): Clip[] { return Object.values(this.project.clips); }
  clip(id: string): Clip | undefined { return this.project.clips[id]; }
  get primary(): Clip | undefined { return this.sel.length ? this.project.clips[this.sel[this.sel.length - 1]] : undefined; }
  get duration(): number { return projectDuration(this.project); }
  track(id: string): Track | undefined { return this.project.tracks.find(t => t.id === id); }
  val(c: Clip, key: string): number { return valueAt(c, key, this.time - c.start); }

  setTime(t: number) {
    t = Math.max(0, t);
    if (t === this.time) return;
    this.time = t; this.emit('time');
  }
  select(ids: string[]) { this.sel = ids; this.emit('selection'); }

  // ------------------------------------------------------------------- tracks
  private vTracks() { return this.project.tracks.filter(t => t.kind === 'v'); }
  get mainTrack(): Track { const v = this.vTracks(); return v[v.length - 1]; }

  private newTrack(kind: 'v' | 'a', where: 'top' | 'bottom'): Track {
    const p = this.project;
    const same = p.tracks.filter(t => t.kind === kind).length;
    const t: Track = { id: uid('t'), kind, name: kind === 'v' ? `Overlay ${same}` : `Audio ${same + 1}`, mute: false, hide: false, lock: false };
    if (kind === 'v') p.tracks.splice(where === 'top' ? 0 : p.tracks.findIndex(x => x.kind === 'a') >>> 0, 0, t);
    else p.tracks.push(t);
    return t;
  }

  private freeGaps(trackId: string, exclude: Set<string>, minDur: number): Gap[] {
    const clips = clipsOnTrack(this.project, trackId).filter(c => !exclude.has(c.id));
    const gaps: Gap[] = []; let cursor = 0;
    for (const c of clips) { if (c.start - cursor >= minDur - 1e-6) gaps.push([cursor, c.start]); cursor = Math.max(cursor, clipEnd(c)); }
    gaps.push([cursor, Infinity]);
    return gaps;
  }

  /** Best start on this track for a clip of `dur` that is as close as possible to `want`. null if impossible. */
  findSlot(trackId: string, dur: number, want: number, exclude: Set<string> = new Set()): number | null {
    let best: number | null = null, bestD = Infinity;
    for (const [a, b] of this.freeGaps(trackId, exclude, dur)) {
      if (b - a < dur - 1e-6) continue;
      const s = Math.min(Math.max(want, a), b - dur);
      const d = Math.abs(s - want);
      if (d < bestD) { bestD = d; best = s; }
    }
    return best;
  }

  /** Put clip on a track without overlapping, creating a new track if needed. Mutates c.start/c.track. */
  private place(c: Clip, wantTrack: string | undefined, want: number, exclude: Set<string> = new Set()) {
    const p = this.project;
    const kind = c.kind === 'audio' ? 'a' : 'v';
    const fps = p.fps;
    want = Math.max(0, snapFrame(want, fps));
    const tracks = p.tracks.filter(t => t.kind === kind);
    let order: Track[];
    const start = wantTrack ? tracks.findIndex(t => t.id === wantTrack) : -1;
    if (start >= 0) order = [tracks[start], ...tracks.slice(0, start).reverse(), ...tracks.slice(start + 1)];
    else order = kind === 'v' ? [...tracks].reverse() : tracks;
    for (const t of order) {
      if (t.lock) continue;
      const s = this.findSlot(t.id, c.dur, want, exclude);
      if (s === null) continue;
      // exact fit anywhere, or a small nudge on the track the user aimed at; otherwise open a new track
      const d = Math.abs(s - want);
      if (d < 1e-6 || (t.id === wantTrack && d < 0.5)) { c.track = t.id; c.start = snapFrame(s, fps); return; }
    }
    const nt = this.newTrack(kind, 'top');
    c.track = nt.id; c.start = want;
  }

  // ------------------------------------------------------------------- media
  addMediaRef(m: MediaRef) { this.project.media[m.id] = m; this.emit('media'); }

  /** Pick a sensible project aspect from the first piece of footage. */
  private autoAspect(m: MediaRef) {
    const p = this.project;
    if (this.settings.aspectTouched || Object.keys(p.clips).length > 0 || !m.w || !m.h) return;
    const r = m.w / m.h;
    const pick = r < 0.7 ? ASPECTS[0] : r < 0.95 ? ASPECTS[3] : r < 1.1 ? ASPECTS[2] : ASPECTS[1];
    p.w = pick.w; p.h = pick.h;
  }

  addMediaClip(mediaId: string, o: { start?: number; overlay?: boolean; track?: string; dur?: number } = {}): Clip | null {
    const m = this.project.media[mediaId]; if (!m || m.kind === 'lut') return null;
    const kind: ClipKind = m.kind === 'video' ? 'video' : m.kind === 'image' ? 'image' : 'audio';
    let created: Clip | null = null;
    this.commit(p => {
      this.autoAspect(m);
      const dur = o.dur ?? (m.kind === 'image' ? 3 : Math.max(0.1, m.dur));
      const c = makeClip(kind, { name: m.name, media: m.id, dur, src: 0 });
      if (kind === 'video' || kind === 'image') {
        if (o.overlay) {
          const ov = this.vTracks().slice(0, -1);              // everything above Main
          const startT = o.start ?? this.time;
          this.place(c, o.track ?? ov[ov.length - 1]?.id, startT);
          if (c.track === this.mainTrack.id) { const nt = this.newTrack('v', 'top'); c.track = nt.id; }
          if (/overlay|leak|burn|dust|grain|flare|glow|particle|bokeh|spark|fire|smoke|light/i.test(m.name)) c.blend = 'screen';
          if (/green|chroma|greenscreen/i.test(m.name)) c.fx.push({ id: 'chroma', on: true, p: fxDefaults('chroma') });
        } else {
          const main = this.mainTrack;
          const end = clipsOnTrack(p, main.id).reduce((a, x) => Math.max(a, clipEnd(x)), 0);
          this.place(c, main.id, o.start ?? end);
        }
      } else {
        this.place(c, o.track ?? p.tracks.find(t => t.kind === 'a')?.id, o.start ?? this.time);
      }
      p.clips[c.id] = c; created = c;
    });
    if (created) this.select([(created as Clip).id]);
    return created;
  }

  private addLayerClip(c: Clip, atTime?: number): Clip {
    this.commit(p => {
      const ov = this.vTracks();
      const above = ov.length > 1 ? ov[0] : undefined;
      this.place(c, above?.id, atTime ?? this.time);
      if (c.track === this.mainTrack.id) { const nt = this.newTrack('v', 'top'); c.track = nt.id; }
      p.clips[c.id] = c;
    });
    this.select([c.id]);
    return c;
  }

  addText(patch: Partial<import('./types').TextSpec> = {}, dur = 3, at?: number): Clip {
    const text = { ...defaultText(), ...patch };
    const c = makeClip('text', { name: 'Text', dur, text, p: { y: -0.05 } });
    return this.addLayerClip(c, at);
  }
  addShape(patch: Partial<import('./types').ShapeSpec> = {}, dur = 3): Clip {
    const c = makeClip('shape', { name: 'Shape', dur, shape: { ...defaultShape(), ...patch } });
    return this.addLayerClip(c);
  }
  addGen(id: string, at?: number, dur?: number): Clip {
    const d = GEN_BY_ID[id];
    const p: Record<string, number> = { op: d.op };
    for (const k of d.params) p[k.k] = k.def;
    const c = makeClip('gen', {
      name: d.name, dur: dur ?? d.dur, p, blend: d.blend, gen: { id, c1: d.c1 ?? '#ffffff', c2: d.c2 ?? '#000000', seed: Math.floor(Math.random() * 1000) },
    });
    return this.addLayerClip(c, at);
  }

  /** Create a row of caption clips on a fresh top track (used by the Captions dialog). */
  addCaptions(items: { text: string; start: number; dur: number }[], patch: Partial<import('./types').TextSpec> = {}, y = 0.25): string[] {
    const ids: string[] = [];
    if (!items.length) return ids;
    this.commit(p => {
      const tr = this.newTrack('v', 'top'); tr.name = 'Captions';
      for (const it of items) {
        const c = makeClip('text', { name: it.text.slice(0, 24), start: snapFrame(it.start, p.fps), dur: Math.max(1 / p.fps, it.dur), track: tr.id, text: { ...defaultText(), ...patch, text: it.text }, p: { y } });
        p.clips[c.id] = c; ids.push(c.id);
      }
    });
    this.select(ids);
    return ids;
  }
  setFps(fps: number) { this.commit(p => { p.fps = fps; }); }
  setName(name: string) { this.commit(p => { p.name = name; }, 'name'); }
  setBg(hex: string) { this.commit(p => { p.bg = hex; }, 'bg'); }

  addAdjust(): Clip {
    const end = Math.max(this.duration - this.time, 3);
    return this.addLayerClip(makeClip('adjust', { name: 'Adjustment layer', dur: Math.min(end, 30) }));
  }

  // -------------------------------------------------------------- generic edit
  edit(id: string, fn: (c: Clip, p: Project) => void, key?: string) {
    this.commit(p => { const c = p.clips[id]; if (c) fn(c, p); }, key);
  }
  editSel(fn: (c: Clip, p: Project) => void, key?: string) {
    const ids = [...this.sel];
    this.commit(p => { for (const id of ids) { const c = p.clips[id]; if (c) fn(c, p); } }, key);
  }

  // ----------------------------------------------------------------- keyframes
  /** Set a property at the playhead. If the property is animated, this writes a keyframe (auto-key). */
  setValue(id: string, key: string, v: number, coalesce = true) {
    this.edit(id, c => {
      if (hasKeys(c, key)) {
        const lt = Math.min(Math.max(this.time - c.start, 0), c.dur);
        const arr = c.kf[key];
        const ex = arr.find(k => Math.abs(k.t - lt) < 0.5 / this.project.fps);
        upsertKey(c, key, ex ? ex.t : lt, v, 'inout');
      } else setBase(c, key, v);
    }, coalesce ? `val:${id}:${key}` : undefined);
  }

  /** Set several properties at once (one undo step while dragging). Auto-keys animated ones. */
  setValues(id: string, kv: Record<string, number>) {
    this.edit(id, c => {
      const lt = Math.min(Math.max(this.time - c.start, 0), c.dur);
      for (const key in kv) {
        if (hasKeys(c, key)) {
          const ex = c.kf[key].find(k => Math.abs(k.t - lt) < 0.5 / this.project.fps);
          upsertKey(c, key, ex ? ex.t : lt, kv[key], 'inout');
        } else setBase(c, key, kv[key]);
      }
    }, `vals:${id}:${Object.keys(kv).join()}`);
  }
  toggleKeys(id: string, keys: string[]) {
    const c = this.clip(id); if (!c) return;
    const all = keys.every(k => this.keyAt(c, k));
    this.edit(id, cc => {
      const lt = Math.min(Math.max(this.time - cc.start, 0), cc.dur);
      for (const key of keys) {
        const has = this.keyAt(cc, key);
        if (all && has) { const k = cc.kf[key].find(k => Math.abs(k.t - lt) < 0.5 / this.project.fps)!; removeKey(cc, key, k.t); if (!cc.kf[key]) setBase(cc, key, baseOf(cc, key)); }
        else if (!all && !has) upsertKey(cc, key, lt, valueAt(cc, key, lt), 'inout');
      }
    });
  }

  /** Change playback speed the CapCut way: the clip keeps the same source range, so its length on the timeline changes. */
  setSpeed(id: string, speed: number) {
    const c0 = this.clip(id); if (!c0) return;
    speed = Math.min(8, Math.max(0.05, speed));
    if (hasKeys(c0, 'spd')) { this.setValue(id, 'spd', speed); return; }
    const s0 = c0.p.spd ?? 1;
    this.commit(p => {
      const c = p.clips[id]; const next = clipsOnTrack(p, c.track).filter(o => o.id !== id && o.start >= clipEnd(c) - 1e-6);
      const want = (c.dur * s0) / speed; const delta = want - c.dur;
      const rippleOn = this.settings.ripple && c.track === this.mainTrack.id;
      let nd = want;
      if (rippleOn) { for (const o of next) o.start = Math.max(0, snapFrame(o.start + delta, p.fps)); }
      else if (delta > 0 && next[0]) nd = Math.min(want, next[0].start - c.start);
      nd = Math.max(1 / p.fps, nd);
      const r = nd / c.dur;
      for (const key in c.kf) for (const k of c.kf[key]) k.t *= r;
      c.p.spd = s0 / r; c.dur = nd;
    }, `spd:${id}`);
  }

  flip(id: string, axis: 'x' | 'y') {
    const k = axis === 'x' ? 'sx' : 'sy';
    this.edit(id, c => { c.p[k] = -(c.p[k] ?? 1); for (const kf of c.kf[k] ?? []) kf.v = -kf.v; });
  }

  keyAt(c: Clip, key: string): boolean {
    const lt = this.time - c.start;
    return !!c.kf[key]?.some(k => Math.abs(k.t - lt) < 0.5 / this.project.fps);
  }
  toggleKey(id: string, key: string) {
    this.edit(id, c => {
      const lt = Math.min(Math.max(this.time - c.start, 0), c.dur);
      if (this.keyAt(c, key)) {
        const k = c.kf[key].find(k => Math.abs(k.t - lt) < 0.5 / this.project.fps)!;
        removeKey(c, key, k.t);
        if (!c.kf[key]) setBase(c, key, baseOf(c, key));
      } else upsertKey(c, key, lt, valueAt(c, key, lt), 'inout');
    });
  }
  clearKeys(id: string, key: string) {
    this.edit(id, c => { const v = valueAt(c, key, this.time - c.start); delete c.kf[key]; setBase(c, key, v); });
  }
  jumpKey(id: string, key: string, dir: 1 | -1) {
    const c = this.clip(id); const arr = c?.kf[key]; if (!c || !arr?.length) return;
    const lt = this.time - c.start; const eps = 0.5 / this.project.fps;
    const k = dir > 0 ? arr.find(k => k.t > lt + eps) : [...arr].reverse().find(k => k.t < lt - eps);
    if (k) this.setTime(c.start + k.t);
  }
  setKeyEase(id: string, key: string, idx: number, e: Ease) { this.edit(id, c => { const k = c.kf[key]?.[idx]; if (k) k.e = e; }); }
  setAllEase(id: string, e: Ease) { this.edit(id, c => { for (const k in c.kf) for (const kf of c.kf[k]) kf.e = e; }); }
  moveKeysAt(id: string, tFrom: number, tTo: number) {
    this.edit(id, c => {
      tTo = Math.min(Math.max(tTo, 0), c.dur);
      for (const key in c.kf) {
        const arr = c.kf[key];
        const k = arr.find(k => Math.abs(k.t - tFrom) < 1e-3);
        if (k) { k.t = tTo; arr.sort((a, b) => a.t - b.t); }
      }
    }, `mk:${id}`);
  }
  deleteKeysAt(id: string, t: number) {
    this.edit(id, c => { for (const key of Object.keys(c.kf)) { removeKey(c, key, t); if (!c.kf[key]) setBase(c, key, baseOf(c, key)); } });
  }

  // ------------------------------------------------------------- effects/looks
  addFx(id: string, fxId: string) {
    this.edit(id, c => {
      const f = c.fx.find(f => f.id === fxId);
      if (f) f.on = true; else c.fx.push({ id: fxId, on: true, p: fxDefaults(fxId) });
    });
  }
  removeFx(id: string, fxId: string) {
    this.edit(id, c => {
      c.fx = c.fx.filter(f => f.id !== fxId);
      for (const k of Object.keys(c.kf)) if (k.startsWith(`fx.${fxId}.`)) delete c.kf[k];
    });
  }
  /** Switch the quality enhancer on for these clips with the given settings (null removes it). `grade` also sets values on
   *  the clips' own colour controls. Videos and pictures only. */
  setEnhance(ids: string[], values: Record<string, number> | null, grade?: Record<string, number>) {
    this.commit(p => {
      for (const id of ids) {
        const c = p.clips[id];
        if (!c || (c.kind !== 'video' && c.kind !== 'image')) continue;
        if (!values) {
          c.fx = c.fx.filter(f => f.id !== 'enhance');
          for (const k of Object.keys(c.kf)) if (k.startsWith('fx.enhance.')) delete c.kf[k];
          continue;
        }
        let f = c.fx.find(x => x.id === 'enhance');
        if (!f) { f = { id: 'enhance', on: true, p: fxDefaults('enhance') }; c.fx.push(f); }
        f.on = true;
        for (const k of Object.keys(values)) { f.p[k] = values[k]; delete c.kf[`fx.enhance.${k}`]; }
        if (grade) for (const k of Object.keys(grade)) { delete c.kf[k]; setBase(c, k, grade[k]); }
      }
    });
  }
  /** Flip the enhancer on or off for comparing with the original. */
  toggleEnhance(ids: string[]) {
    this.commit(p => {
      for (const id of ids) { const f = p.clips[id]?.fx.find(x => x.id === 'enhance'); if (f) f.on = !f.on; }
    });
  }
  setBlend(id: string, b: Blend) { this.edit(id, c => { c.blend = b; }); }

  // -------------------------------------------------------------- timeline ops
  moveClips(ids: string[], dt: number, newTrack?: string) {
    const p = this.project, fps = p.fps;
    const group = new Set(ids);
    // clamp dt so nothing collides or crosses 0
    let lo = -Infinity, hi = Infinity;
    for (const id of ids) {
      const c = p.clips[id]; if (!c) continue;
      lo = Math.max(lo, -c.start);
      if (ids.length > 1 || !newTrack || newTrack === c.track) {
        for (const o of clipsOnTrack(p, c.track)) {
          if (group.has(o.id)) continue;
          if (o.start >= clipEnd(c) - 1e-6) hi = Math.min(hi, o.start - clipEnd(c));
          else if (clipEnd(o) <= c.start + 1e-6) lo = Math.max(lo, clipEnd(o) - c.start);
        }
      }
    }
    if (ids.length === 1 && newTrack && newTrack !== p.clips[ids[0]]?.track) {
      this.commit(pp => {
        const c = pp.clips[ids[0]]; if (!c) return;
        const want = Math.max(0, c.start + dt);
        const tr = this.track(newTrack); if (tr && ((tr.kind === 'a') !== (c.kind === 'audio'))) return;
        this.place(c, newTrack, want, group);
      }, `mv:${ids[0]}`);
      return;
    }
    dt = Math.min(hi, Math.max(lo, dt));
    this.commit(pp => { for (const id of ids) { const c = pp.clips[id]; if (c) c.start = snapFrame(c.start + dt, fps); } }, `mv:${ids.join()}`);
  }

  /** Trim the head. `retime` (Alt) stretches the clip so the same source stays visible. */
  trimStart(id: string, newStart: number, retime = false) {
    const c0 = this.clip(id); if (!c0) return;
    const fps = this.project.fps;
    newStart = snapFrame(newStart, fps);
    // neighbours
    const prev = clipsOnTrack(this.project, c0.track).filter(o => o.id !== id && clipEnd(o) <= c0.start + 1e-6).pop();
    let minStart = prev ? clipEnd(prev) : 0;
    const isMedia = c0.kind === 'video' || c0.kind === 'audio';
    if (isMedia && !retime) {
      const m = this.project.media[c0.media ?? ''];
      // can't extend before the start of the source
      const spd = valueAt(c0, 'spd', 0) || 1;
      minStart = Math.max(minStart, c0.start - c0.src / spd);
      void m;
    }
    newStart = Math.min(Math.max(newStart, minStart), clipEnd(c0) - 1 / fps);
    if (retime) { this.retime(id, clipEnd(c0) - newStart, 'head'); return; }
    this.edit(id, c => {
      const delta = newStart - c.start;
      if (Math.abs(delta) < 1e-9) return;
      if (isMedia) {
        c.src = delta > 0 ? srcTimeAt(c, delta) : c.src + delta * valueAt(c, 'spd', 0);
        c.src = Math.max(0, c.src);
      }
      this.rebaseKeys(c, delta);
      c.start = newStart; c.dur -= delta;
    }, `ts:${id}`);
  }

  trimEnd(id: string, newEnd: number, retime = false) {
    const c0 = this.clip(id); if (!c0) return;
    const fps = this.project.fps;
    newEnd = snapFrame(newEnd, fps);
    const next = clipsOnTrack(this.project, c0.track).find(o => o.id !== id && o.start >= clipEnd(c0) - 1e-6);
    let maxEnd = next ? next.start : Infinity;
    const isMedia = c0.kind === 'video' || c0.kind === 'audio';
    if (isMedia && !retime) {
      const m = this.project.media[c0.media ?? ''];
      if (m && !hasKeys(c0, 'spd')) maxEnd = Math.min(maxEnd, c0.start + Math.max(0, m.dur - c0.src) / (c0.p.spd ?? 1));
    }
    newEnd = Math.min(Math.max(newEnd, c0.start + 1 / fps), maxEnd);
    if (retime) { this.retime(id, newEnd - c0.start, 'tail'); return; }
    this.edit(id, c => { c.dur = newEnd - c.start; }, `te:${id}`);
  }

  /** Time-stretch: keep the same source (and animation shape) but play it over `newDur`. */
  retime(id: string, newDur: number, anchor: 'head' | 'tail') {
    const fps = this.project.fps;
    newDur = Math.max(1 / fps, newDur);
    this.edit(id, c => {
      const r = newDur / c.dur;
      if (Math.abs(r - 1) < 1e-9) return;
      const end = clipEnd(c);
      for (const key in c.kf) for (const k of c.kf[key]) k.t *= r;
      if (c.kind === 'video' || c.kind === 'audio') {
        c.p.spd = (c.p.spd ?? 1) / r;
        for (const k of c.kf.spd ?? []) k.v /= r;
      }
      c.dur = newDur;
      if (anchor === 'head') c.start = snapFrame(end - newDur, fps);
    }, `rt:${id}`);
  }

  private rebaseKeys(c: Clip, delta: number) {
    for (const key of Object.keys(c.kf)) {
      const arr = c.kf[key];
      const atNew = interp(arr, delta, arr[0]?.v ?? 0);
      const idxPrev = arr.reduce((m, k, i) => (k.t <= delta ? i : m), -1);
      const ease = idxPrev >= 0 ? arr[idxPrev].e : 'inout';
      let out = arr.map(k => ({ ...k, t: k.t - delta }));
      if (delta > 0) {
        const dropped = out.some(k => k.t < -1e-9);
        out = out.filter(k => k.t >= -1e-9);
        if (dropped && !(out[0] && Math.abs(out[0].t) < 1e-9)) out.unshift({ t: 0, v: atNew, e: ease });
        if (out.length === 0) out.push({ t: 0, v: atNew, e: 'linear' });
      }
      c.kf[key] = out;
    }
  }

  splitAt(id: string, t: number): string | null {
    const c0 = this.clip(id); if (!c0) return null;
    const fps = this.project.fps;
    t = snapFrame(t, fps);
    if (t <= c0.start + 1 / fps - 1e-9 || t >= clipEnd(c0) - 1 / fps + 1e-9) return null;
    let newId: string | null = null;
    this.commit(p => {
      const a = p.clips[id]; const tl = t - a.start;
      const b: Clip = JSON.parse(JSON.stringify(a)); b.id = uid('c');
      b.start = t; b.dur = a.dur - tl;
      if (a.kind === 'video' || a.kind === 'audio') b.src = srcTimeAt(a, tl);
      // distribute keyframes
      for (const key of Object.keys(a.kf)) {
        const arr = a.kf[key];
        const vAt = interp(arr, tl, arr[0].v);
        const prevI = arr.reduce((m, k, i) => (k.t <= tl ? i : m), -1);
        const ease = prevI >= 0 ? arr[prevI].e : 'inout';
        const left = arr.filter(k => k.t < tl - 1e-6).map(k => ({ ...k }));
        if (arr.some(k => k.t >= tl - 1e-6)) left.push({ t: tl, v: vAt, e: 'linear' });
        const right = arr.filter(k => k.t > tl + 1e-6).map(k => ({ ...k, t: k.t - tl }));
        if (arr.some(k => k.t <= tl + 1e-6)) right.unshift({ t: 0, v: vAt, e: ease });
        if (left.length) a.kf[key] = left; else delete a.kf[key];
        if (right.length) b.kf[key] = right; else delete b.kf[key];
      }
      a.dur = tl;
      b.trans = undefined; a.animOut = undefined; b.animIn = undefined; a.fadeOut = undefined; b.fadeIn = undefined;
      p.clips[b.id] = b; newId = b.id;
    });
    return newId;
  }

  splitSelectedAtPlayhead() {
    const ids = this.sel.length ? this.sel : this.clips.filter(c => this.time > c.start && this.time < clipEnd(c)).map(c => c.id);
    let last: string | null = null;
    for (const id of ids) { const n = this.splitAt(id, this.time); if (n) last = n; }
    return last;
  }

  deleteClips(ids: string[], ripple = this.settings.ripple) {
    this.commit(p => {
      const gone = ids.map(i => p.clips[i]).filter(Boolean).sort((a, b) => b.start - a.start);
      for (const c of gone) {
        delete p.clips[c.id];
        const tr = p.tracks.find(t => t.id === c.track);
        if (ripple && tr && tr.kind === 'v' && tr.id === this.mainTrack.id) {
          for (const o of clipsOnTrack(p, c.track)) if (o.start >= clipEnd(c) - 1e-6) o.start = Math.max(0, snapFrame(o.start - c.dur, p.fps));
        }
      }
    });
    this.sel = this.sel.filter(id => this.project.clips[id]);
    this.emit('selection');
  }

  duplicate(ids: string[]) {
    const out: string[] = [];
    this.commit(p => {
      for (const id of ids) {
        const a = p.clips[id]; if (!a) continue;
        const b: Clip = JSON.parse(JSON.stringify(a)); b.id = uid('c'); b.name = a.name;
        const ex = new Set<string>();
        this.place(b, a.track, clipEnd(a), ex);
        p.clips[b.id] = b; out.push(b.id);
      }
    });
    this.select(out);
  }


  addTrack(kind: 'v' | 'a') { this.commit(() => { this.newTrack(kind, 'top'); }); }
  renameTrack(id: string, name: string) { this.commit(p => { const t = p.tracks.find(t => t.id === id); if (t) t.name = name.slice(0, 24) || t.name; }); }
  /** Remove an empty track (the Main track and the last track of each kind are kept). */
  deleteTrack(id: string): boolean {
    const p = this.project; const t = p.tracks.find(t => t.id === id); if (!t) return false;
    if (t.id === this.mainTrack.id || p.tracks.filter(x => x.kind === t.kind).length <= 1) return false;
    if (clipsOnTrack(p, id).length) return false;
    this.commit(pp => { pp.tracks = pp.tracks.filter(x => x.id !== id); });
    return true;
  }

  setTrackFlag(id: string, flag: 'mute' | 'hide' | 'lock', v: boolean) { this.commit(p => { const t = p.tracks.find(t => t.id === id); if (t) t[flag] = v; }); }

  addMarker(t: number) {
    this.commit(p => { t = snapFrame(t, p.fps); if (!p.markers.some(m => Math.abs(m - t) < 1e-3)) p.markers.push(t); p.markers.sort((a, b) => a - b); });
  }
  removeMarker(t: number) { this.commit(p => { p.markers = p.markers.filter(m => Math.abs(m - t) > 1e-3); }); }

  setAspect(w: number, h: number) { this.settings.aspectTouched = true; this.saveSettings(); this.commit(p => { p.w = w; p.h = h; }); }

  /** Fit / Fill / Stretch a video or image to the canvas. Stretch = non-uniform scale to exactly fill. */
  fitClip(id: string, mode: 'fit' | 'fill' | 'stretch') {
    const c = this.clip(id); if (!c) return;
    const m = this.project.media[c.media ?? '']; if (!m || !m.w || !m.h) return;
    const { w: W, h: H } = this.project;
    const base = Math.min(W / m.w, H / m.h);
    const bw = m.w * base, bh = m.h * base;
    const sx = mode === 'fit' ? 1 : mode === 'fill' ? Math.max(W / bw, H / bh) : W / bw;
    const sy = mode === 'fit' ? 1 : mode === 'fill' ? sx : H / bh;
    this.edit(id, cc => {
      for (const k of ['sx', 'sy', 'x', 'y']) delete cc.kf[k];
      cc.p.sx = Math.sign(cc.p.sx ?? 1) * sx; cc.p.sy = Math.sign(cc.p.sy ?? 1) * sy; cc.p.x = 0; cc.p.y = 0;
    });
  }

  /** Snap targets for the timeline. */
  snapPoints(exclude: Set<string>): number[] {
    const pts = [0, this.time, ...this.project.markers];
    for (const c of this.clips) { if (exclude.has(c.id)) continue; pts.push(c.start, clipEnd(c)); }
    return pts;
  }
}

export const store = new Store();
