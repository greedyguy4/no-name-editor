// Shared by the Motion tab, the inspector and the timeline: setting a clip's in/out animation or transition,
// and playing just that part of the edit so the change can be judged.
import { store } from '../core/store';
import { TRANSITION_BY_ID } from '../core/catalog';
import { clamp } from '../core/ease';
import { clipBefore, transSpan } from '../render/layers';
import type { AnimSpec, Clip } from '../core/types';

export type AnimSlot = 'animIn' | 'animOut' | 'trans';

/** The length an animation has at "Normal" speed. */
export const baseDur = (slot: AnimSlot, type: string) => (slot === 'trans' ? TRANSITION_BY_ID[type]?.dur ?? 0.5 : 0.5);

/** Set or clear an animation. Switching to another one keeps the speed curve, and the length if you set it yourself. */
export function setAnim(c: Clip, slot: AnimSlot, type: string) {
  if (!type) { delete c[slot]; return; }
  const old = c[slot];
  const fresh = slot === 'trans' ? baseDur(slot, type) : Math.min(0.6, c.dur / 2);
  // transitions each have their own natural length (the ones timed to a beat rely on it)
  const keep = old && (slot !== 'trans' || Math.abs(old.dur - baseDur(slot, old.type)) > 0.001);
  const spec: AnimSpec = { type, dur: keep ? old.dur : fresh };
  if (old?.ease) spec.ease = old.ease;
  c[slot] = spec;
}

/** Where on the timeline an animation happens, and a frame in the middle of it. */
export function animWindow(id: string, slot: AnimSlot): { from: number; to: number; rest: number } | null {
  const c = store.clip(id); const a = c?.[slot]; if (!c || !a) return null;
  if (slot === 'animIn') { const d = Math.min(a.dur, c.dur); return { from: c.start, to: c.start + d, rest: c.start + d * 0.4 }; }
  if (slot === 'animOut') { const d = Math.min(a.dur, c.dur), end = c.start + c.dur; return { from: end - d, to: end, rest: end - d * 0.6 }; }
  const { pre, post, lead } = transSpan(c, clipBefore(store.project, c));
  return { from: c.start - pre, to: c.start + post, rest: Math.max(0, lead < 1 ? c.start + Math.min(post * 0.25, 0.2) : c.start - pre * 0.5) };
}

/** Put the playhead inside the animation if it isn't there, so that a change to it shows. */
export function showAnim(id: string, slot: AnimSlot) {
  const w = animWindow(id, slot); if (!w || store.playing) return;
  if (store.time <= w.from + 1e-3 || store.time >= w.to - 1e-3) store.setTime(clamp(w.rest, 0, store.duration));
}

export interface PlayRange { from: number; to: number; rest: number }
/** Play the animation once, with a moment before and after it. */
export function playAnim(id: string, slot: AnimSlot) {
  const w = animWindow(id, slot); if (!w) return;
  window.dispatchEvent(new CustomEvent<PlayRange>('nne:play-range', { detail: { from: Math.max(0, w.from - 0.35), to: w.to + 0.35, rest: w.rest } }));
}

/** Give every cut on the same track the transition this clip has. Returns how many clips now have it. */
export function transitionEverywhere(id: string): number {
  const src = store.clip(id); if (!src?.trans) return 0;
  const spec = src.trans, track = src.track;
  let n = 0;
  store.commit(p => {
    for (const c of Object.values(p.clips)) if (c.track === track && clipBefore(p, c)) { c.trans = { ...spec }; n++; }
  });
  return n;
}

/** The clip that starts at the cut closest to time t (the main track wins a tie). */
export function clipAtNearestCut(t: number): Clip | null {
  let best: Clip | null = null; let score = Infinity;
  for (const c of store.clips) {
    if (c.kind === 'audio' || !clipBefore(store.project, c)) continue;
    const d = Math.abs(c.start - t) + (c.track === store.mainTrack.id ? 0 : 0.01);
    if (d < score) { score = d; best = c; }
  }
  return best;
}
