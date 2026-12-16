// Look previews use a frame from the user's own imported media, graded by the same
// compositor that draws the timeline. Nothing here draws a picture of its own:
// with no imported video or photo there is no preview and the UI shows text only.
import { Compositor } from '../render/compositor';
import { buildLayers, type Provider } from '../render/layers';
import { newProject, type Clip } from '../core/types';
import { makeClip, store } from '../core/store';
import { hexToRgb } from '../core/clipmath';
import { LOOK_BY_ID } from '../core/catalog';
import { thumbAt } from '../media/media';

const cache = new Map<string, string>();
let comp: Compositor | null = null;

/** The first imported video or photo that already has a decoded frame. */
function source(): { id: string; frame: HTMLCanvasElement } | null {
  for (const m of Object.values(store.project.media)) {
    if (m.kind !== 'video' && m.kind !== 'image') continue;
    const frame = thumbAt(m.id, (m.dur || 0) * 0.3);
    if (frame) return { id: m.id, frame };
  }
  return null;
}

export function hasLookSource(): boolean { return source() !== null; }

/** Data URL of the look applied to your own footage, or '' when there is nothing to preview. */
export function lookThumb(id: string | null): string {
  const s = source(); if (!s) return '';
  const key = s.id + ':' + (id ?? '');
  const hit = cache.get(key); if (hit !== undefined) return hit;
  let url = '';
  try {
    if (!comp) { comp = new Compositor(document.createElement('canvas'), { preserve: true }); comp.setSize(160, 120); }
    const p = newProject(); p.w = 320; p.h = 240;
    const c: Clip = makeClip('image', { id: 'look-' + (id ?? 'none'), dur: 5, track: p.tracks[2].id });
    if (id && LOOK_BY_ID[id]) { c.look = id; c.p.look = 1; }
    p.clips[c.id] = c;
    const prov: Provider = { media: () => ({ src: s.frame, w: s.frame.width, h: s.frame.height }), has: () => false, lut: () => null };
    const [r, g, b] = hexToRgb('#000000');
    comp.render(buildLayers(p, 0.5, prov), [r, g, b], p.w, p.h);
    url = (comp.canvas as HTMLCanvasElement).toDataURL('image/jpeg', 0.82);
  } catch { /* GPU unavailable: text only */ }
  cache.set(key, url); return url;
}
