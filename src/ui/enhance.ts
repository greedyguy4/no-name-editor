import { store } from '../core/store';
import type { Clip } from '../core/types';
import { ENHANCE_PRESETS, enhanceValues } from '../core/catalog';
import { analyzeClip, planEnhance } from '../engine/analyze';
import { clipBox } from '../render/layers';
import { hasKeys } from '../core/clipmath';
import { toast } from './dom';

/** Selected clips the enhancer can work on (videos and pictures). */
export function visualIds(): string[] {
  return store.sel.filter(id => { const c = store.project.clips[id]; return !!c && (c.kind === 'video' || c.kind === 'image'); });
}

const GRADE_KEYS = ['c.exp', 'c.con', 'c.sat', 'c.tmp', 'c.tnt'];
const hasGrade = (c: Clip) => GRADE_KEYS.some(k => hasKeys(c, k) || Math.abs(store.val(c, k)) > 1e-6);

const busy = new Set<string>();
export const isAnalysing = (id: string) => busy.has(id);
const listeners = new Set<() => void>();
export const onEnhanceBusy = (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); };
const ping = () => listeners.forEach(fn => fn());

/** Measure each clip, then switch the enhancer on with settings chosen for what was found. */
export async function autoEnhance(ids: string[] = visualIds()): Promise<void> {
  const todo = ids.filter(id => !busy.has(id) && store.project.clips[id]);
  if (!todo.length) { toast('Select a video or picture on the timeline first'); return; }
  todo.forEach(id => busy.add(id)); ping();
  toast(todo.length > 1 ? `Analysing ${todo.length} clips…` : 'Analysing the clip…', 'info', 2500);
  const notes: string[] = []; let failed = 0;
  for (const id of todo) {
    const c = store.project.clips[id];
    try {
      if (!c) continue;
      const rep = await analyzeClip(c);
      const cur = store.project.clips[id]; if (!cur) continue;                // may have been deleted meanwhile
      const m = cur.media ? store.project.media[cur.media] : undefined;
      const box = clipBox(store.project, cur, cur.start, mid => { const r = store.project.media[mid]; return r ? { w: r.w, h: r.h } : null; });
      const show = m && box && m.w > 0 && m.h > 0 ? Math.max(box.w / m.w, box.h / m.h) : 1;
      const plan = planEnhance(rep, { video: cur.kind === 'video', show, hasGrade: hasGrade(cur) });
      store.setEnhance([id], plan.values, plan.colour);
      for (const n of plan.notes) if (!notes.includes(n)) notes.push(n);
    } catch (e) {
      failed++; console.warn('auto enhance:', e);
      toast(e instanceof Error ? e.message : 'Could not analyse this clip', 'error');
    } finally { busy.delete(id); }
  }
  ping();
  if (failed < todo.length) toast(`Auto Enhance done. Found: ${notes.join(', ')}. Fine-tune it in the clip's Quality enhancer settings.`, 'ok', 7000);
}

export function applyPreset(presetId: string, ids: string[] = visualIds()) {
  const pr = ENHANCE_PRESETS.find(p => p.id === presetId);
  if (!pr) return;
  if (!ids.length) { toast('Select a video or picture on the timeline first'); return; }
  store.setEnhance(ids, enhanceValues(pr.p));
}

export function removeEnhance(ids: string[] = visualIds()) { store.setEnhance(ids, null); }
export function compareEnhance(ids: string[] = visualIds()) { store.toggleEnhance(ids); }
