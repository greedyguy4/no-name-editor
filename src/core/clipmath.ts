import type { Clip, Project, Keyframe, Ease } from './types';
import { interp } from './ease';
import { defaultOf } from './catalog';

// ---- property access (base value ⟶ keyframes override) ---------------------

export function baseOf(c: Clip, key: string): number {
  if (key.startsWith('fx.')) {
    const [, id, k] = key.split('.');
    const f = c.fx.find(f => f.id === id);
    return f?.p[k] ?? defaultOf(key);
  }
  return c.p[key] ?? defaultOf(key);
}

export function setBase(c: Clip, key: string, v: number): void {
  if (key.startsWith('fx.')) {
    const [, id, k] = key.split('.');
    const f = c.fx.find(f => f.id === id);
    if (f) f.p[k] = v;
    return;
  }
  c.p[key] = v;
}

/** Value of `key` at clip-local time (seconds since clip.start). */
export function valueAt(c: Clip, key: string, tLocal: number): number {
  return interp(c.kf[key], tLocal, baseOf(c, key));
}

export function hasKeys(c: Clip, key: string): boolean { return (c.kf[key]?.length ?? 0) > 0; }

export function upsertKey(c: Clip, key: string, t: number, v: number, e: Ease = 'inout'): void {
  const arr = (c.kf[key] ??= []);
  const i = arr.findIndex(k => Math.abs(k.t - t) < 1e-4);
  if (i >= 0) arr[i].v = v;
  else {
    const k: Keyframe = { t, v, e };
    arr.push(k);
    arr.sort((a, b) => a.t - b.t);
  }
}

export function removeKey(c: Clip, key: string, t: number): void {
  const arr = c.kf[key];
  if (!arr) return;
  const i = arr.findIndex(k => Math.abs(k.t - t) < 1e-3);
  if (i >= 0) arr.splice(i, 1);
  if (arr.length === 0) delete c.kf[key];
}

// ---- speed / time remapping ------------------------------------------------

const TABLE_STEP = 1 / 60;
const tables = new Map<string, { key: string; cum: Float32Array }>();

function speedTable(c: Clip): Float32Array {
  const key = JSON.stringify(c.kf.spd) + '|' + c.dur + '|' + (c.p.spd ?? 1);
  const hit = tables.get(c.id);
  if (hit && hit.key === key) return hit.cum;
  const n = Math.ceil(c.dur / TABLE_STEP) + 2;
  const cum = new Float32Array(n);
  let prev = valueAt(c, 'spd', 0);
  for (let i = 1; i < n; i++) {
    const s = valueAt(c, 'spd', i * TABLE_STEP);
    cum[i] = cum[i - 1] + 0.5 * (prev + s) * TABLE_STEP;
    prev = s;
  }
  tables.set(c.id, { key, cum });
  return cum;
}

/** Source-media time that is on screen at clip-local time `tl` (handles speed ramps). */
export function srcTimeAt(c: Clip, tl: number): number {
  if (!hasKeys(c, 'spd')) return c.src + tl * (c.p.spd ?? 1);
  const cum = speedTable(c);
  const f = Math.max(0, tl) / TABLE_STEP;
  const i = Math.min(cum.length - 2, Math.floor(f));
  return c.src + cum[i] + (cum[i + 1] - cum[i]) * (f - i);
}

/** Seconds of source consumed by this clip. */
export function srcSpan(c: Clip): number { return srcTimeAt(c, c.dur) - c.src; }

// ---- project helpers -------------------------------------------------------

export const clipEnd = (c: Clip) => c.start + c.dur;

export function projectDuration(p: Project): number {
  let d = 0;
  for (const id in p.clips) { const e = clipEnd(p.clips[id]); if (e > d) d = e; }
  return d;
}

export function clipsOnTrack(p: Project, trackId: string): Clip[] {
  const out: Clip[] = [];
  for (const id in p.clips) if (p.clips[id].track === trackId) out.push(p.clips[id]);
  return out.sort((a, b) => a.start - b.start);
}

export const snapFrame = (t: number, fps: number) => Math.round(t * fps) / fps;

export function hexToRgb(hex: string): [number, number, number, number] {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map(x => x + x).join('');
  if (h.length === 6) h += 'ff';
  const n = parseInt(h, 16);
  if (!isFinite(n) || h.length !== 8) return [1, 1, 1, 1];
  return [((n >>> 24) & 255) / 255, ((n >>> 16) & 255) / 255, ((n >>> 8) & 255) / 255, (n & 255) / 255];
}
