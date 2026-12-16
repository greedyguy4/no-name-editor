import { store } from './store';
import type { Clip, Ease } from './types';
import { fxDefaults } from './catalog';
import { valueAt, upsertKey, setBase, clipEnd } from './clipmath';

// One-tap "premade edits". Each template is just a recipe over the same store API the UI uses,
// so everything it creates is a normal clip / keyframe you can keep editing.

export interface Template {
  id: string; name: string; desc: string; glyph: string; hue: number;
  needs: 'clip' | 'none';
  apply: (c: Clip | undefined) => void;
}

type Pt = [number, number, Ease?];
function keys(c: Clip, key: string, pts: Pt[]) { for (const [t, v, e] of pts) upsertKey(c, key, t, v, e ?? 'inout'); }
function ensureFx(c: Clip, id: string, over: Record<string, number> = {}) {
  let f = c.fx.find(f => f.id === id);
  if (!f) { f = { id, on: true, p: fxDefaults(id) }; c.fx.push(f); }
  f.on = true; Object.assign(f.p, over);
}
const lt = () => Math.max(0, store.time);

export const TEMPLATES: Template[] = [
  { id: 'beat', name: 'Beat-zoom hook', glyph: '◉', hue: 280, needs: 'clip', desc: 'Pulses on every beat (120 BPM) with a punchy grade.',
    apply: c => store.edit(c!.id, cc => { ensureFx(cc, 'beatzoom', { amt: 0.16, bpm: 120 }); cc.look = 'tiktok'; setBase(cc, 'c.vig', 0.25); }) },
  { id: 'punch', name: 'Zoom punch', glyph: '⊕', hue: 330, needs: 'clip', desc: 'Quick push-in at the playhead, then settles.',
    apply: c => store.edit(c!.id, cc => {
      const t0 = Math.max(0, store.time - cc.start);
      for (const k of ['sx', 'sy']) { const b = valueAt(cc, k, t0); keys(cc, k, [[t0, b, 'out'], [t0 + 0.12, b * 1.28, 'inout'], [t0 + 0.65, b, 'inout']]); }
    }) },
  { id: 'shake', name: 'Impact shake', glyph: '⌇', hue: 20, needs: 'clip', desc: 'Camera shake and an RGB split burst at the playhead.',
    apply: c => store.edit(c!.id, cc => {
      const t0 = Math.max(0, store.time - cc.start);
      ensureFx(cc, 'shake', { amt: 0, spd: 1.4 }); ensureFx(cc, 'rgbsplit', { amt: 0, ang: 0 });
      keys(cc, 'fx.shake.amt', [[Math.max(0, t0 - 0.001), 0, 'linear'], [t0 + 0.04, 1, 'out'], [t0 + 0.5, 0, 'inout']]);
      keys(cc, 'fx.rgbsplit.amt', [[Math.max(0, t0 - 0.001), 0, 'linear'], [t0 + 0.04, 0.8, 'out'], [t0 + 0.4, 0, 'inout']]);
    }) },
  { id: 'velocity', name: 'Velocity edit', glyph: '⏩', hue: 200, needs: 'clip', desc: 'Normal speed, slow-mo, a speed burst, then back to normal.',
    apply: c => store.edit(c!.id, cc => {
      const d = cc.dur; delete cc.kf.spd;
      keys(cc, 'spd', [[0, 1], [d * 0.28, 1], [d * 0.38, 0.22], [d * 0.6, 0.22], [d * 0.72, 2.4], [d * 0.92, 1.4], [d, 1]]);
    }) },
  { id: 'slowmo', name: 'Slow-mo dip', glyph: '◔', hue: 215, needs: 'clip', desc: 'Smooth dip to 30% speed in the middle of the clip.',
    apply: c => store.edit(c!.id, cc => { const d = cc.dur; delete cc.kf.spd; keys(cc, 'spd', [[0, 1], [d * 0.35, 1], [d * 0.5, 0.3], [d * 0.65, 1], [d, 1]]); }) },
  { id: 'freeze', name: 'Freeze frame', glyph: '❄', hue: 190, needs: 'clip', desc: 'Holds the frame under the playhead for 1 second.',
    apply: c => {
      const id = store.splitAt(c!.id, store.time); if (!id) return;
      store.commit(p => {
        const b = p.clips[id]; const hold: Clip = JSON.parse(JSON.stringify(b)); hold.id = 'c' + Math.random().toString(36).slice(2, 10);
        hold.dur = 1; hold.p.spd = 0.05; hold.kf = {}; hold.animIn = undefined; hold.animOut = undefined; hold.trans = undefined; hold.mute = true;
        for (const o of Object.values(p.clips)) if (o.track === b.track && o.start >= b.start - 1e-6) o.start += 1;
        b.src += 0.05; hold.start = b.start - 1; p.clips[hold.id] = hold; store.sel = [hold.id];
      });
      store.emit('selection');
    } },
  { id: 'flash', name: 'Flash cut', glyph: '☀', hue: 55, needs: 'none', desc: 'White flash that fades out. Good on a beat.',
    apply: () => { const g = store.addGen('solid', lt(), 0.22); store.edit(g.id, cc => { cc.gen!.c1 = '#ffffff'; cc.animOut = { type: 'fade', dur: 0.22 }; cc.name = 'Flash'; }); } },
  { id: 'strobe', name: 'Strobe burst', glyph: '⚡', hue: 45, needs: 'none', desc: 'Rapid white strobe for drops and hype moments.',
    apply: () => { const g = store.addGen('strobe', lt(), 0.9); store.edit(g.id, cc => { setBase(cc, 'g.a', 12); cc.p.op = 0.7; cc.animOut = { type: 'fade', dur: 0.3 }; }); } },
  { id: 'glitchin', name: 'Glitch intro', glyph: '▚', hue: 310, needs: 'clip', desc: 'Clip glitches in with RGB split and glitch bars.',
    apply: c => {
      store.edit(c!.id, cc => { cc.animIn = { type: 'glitch', dur: 0.55 }; ensureFx(cc, 'rgbsplit', { amt: 0, ang: 0 }); keys(cc, 'fx.rgbsplit.amt', [[0, 0.9, 'out'], [0.5, 0, 'inout']]); });
      const g = store.addGen('glitchbars', c!.start, 0.6); store.edit(g.id, cc => { cc.animOut = { type: 'fade', dur: 0.25 }; });
    } },
  { id: 'cine', name: 'Cinematic', glyph: '▬', hue: 190, needs: 'clip', desc: 'Teal-orange grade, vignette and widescreen bars.',
    apply: c => {
      store.edit(c!.id, cc => { cc.look = 'cine'; });
      const g = store.addGen('cinebars', c!.start, c!.dur); store.edit(g.id, cc => { cc.name = 'Cinema bars'; });
    } },
  { id: 'vhs', name: 'Retro camcorder', glyph: '⏺', hue: 8, needs: 'clip', desc: 'VHS wobble, faded colour, REC overlay and tape noise.',
    apply: c => {
      store.edit(c!.id, cc => { ensureFx(cc, 'vhs', { amt: 0.65 }); cc.look = 'vintage'; });
      store.addGen('rec', c!.start, c!.dur); store.addGen('vhsnoise', c!.start, c!.dur);
    } },
  { id: 'dream', name: 'Dreamy glow', glyph: '✦', hue: 320, needs: 'clip', desc: 'Soft pastel look with bloom and floating sparkles.',
    apply: c => {
      store.edit(c!.id, cc => { ensureFx(cc, 'glow', { amt: 0.7, thr: 0.45 }); cc.look = 'pastel'; });
      store.addGen('sparkle', c!.start, c!.dur);
    } },
  { id: 'leakcut', name: 'Light-leak cut', glyph: '☀', hue: 25, needs: 'none', desc: 'Warm light leak that sweeps across a cut.',
    apply: () => { const g = store.addGen('leak', Math.max(0, lt() - 0.6), 1.4); store.edit(g.id, cc => { cc.animIn = { type: 'fade', dur: 0.5 }; cc.animOut = { type: 'fade', dur: 0.5 }; }); } },
  { id: 'blurbg', name: 'Blurred background', glyph: '◫', hue: 240, needs: 'clip', desc: 'Sharp video over a blurred, filled copy of itself. Turns landscape into vertical.',
    apply: c => {
      const m = c!.media; if (!m || (c!.kind !== 'video' && c!.kind !== 'image')) return;
      const top = store.addMediaClip(m, { overlay: true, start: c!.start, dur: c!.dur }); if (!top) return;
      store.edit(top.id, cc => { cc.src = c!.src; cc.p.spd = c!.p.spd ?? 1; cc.dur = c!.dur; });
      store.fitClip(c!.id, 'fill');
      store.edit(c!.id, cc => { ensureFx(cc, 'blur', { amt: 0.55 }); cc.mute = true; setBase(cc, 'c.exp', -0.25); });
      store.select([top.id]);
    } },
  { id: 'stretch', name: 'Stretch to fill', glyph: '↔', hue: 170, needs: 'clip', desc: 'Stretches the picture to fill the frame exactly (stretched-res edit).',
    apply: c => store.fitClip(c!.id, 'stretch') },
  { id: 'spin', name: 'Spin transition', glyph: '↻', hue: 260, needs: 'clip', desc: 'Spins into this clip over the end of the previous one.',
    apply: c => store.edit(c!.id, cc => { cc.trans = { type: 'spin', dur: 0.4 }; }) },
  { id: 'whip', name: 'Whip pan', glyph: '⇉', hue: 150, needs: 'clip', desc: 'Fast horizontal whip with motion blur into this clip.',
    apply: c => store.edit(c!.id, cc => { cc.trans = { type: 'whip', dur: 0.3 }; }) },
  { id: 'fadeout', name: 'Fade to black', glyph: '◐', hue: 0, needs: 'clip', desc: 'Fades the clip and its audio out over 0.8 s.',
    apply: c => store.edit(c!.id, cc => { cc.animOut = { type: 'fade', dur: 0.8 }; cc.fadeOut = 0.8; }) },
];

export function runTemplate(t: Template): string | null {
  const c = store.primary;
  if (t.needs === 'clip') {
    if (!c || c.kind === 'audio') return 'Select a video or image clip first';
    if (['text', 'shape', 'gen', 'adjust'].includes(c.kind) && !['punch', 'shake', 'fadeout', 'spin', 'whip'].includes(t.id)) return 'Select a video or image clip first';
  }
  t.apply(c);
  return null;
}
void clipEnd;
