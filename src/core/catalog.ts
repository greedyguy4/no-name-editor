import type { Blend, TextSpec, EaseName } from './types';
import { SHADER_TRANSITIONS, TRANSITION_GROUPS, type TransDir } from '../render/transitions';

// Parameter definition used by the inspector (sliders), keyframing and defaults.
export interface PDef {
  k: string; label: string; min: number; max: number; step: number; def: number;
  disp?: number;     // display multiplier (e.g. 100 for %)
  unit?: string;
  group?: string;    // sub-heading the slider is listed under
  simple?: boolean;  // also shown in Simple mode
  adv?: boolean;     // fine-tuning control: Pro mode, in its own section
}

const pct = (k: string, label: string, min: number, max: number, def: number, step = 0.01): PDef =>
  ({ k, label, min, max, step, def, disp: 100, unit: '%' });
const num = (k: string, label: string, min: number, max: number, def: number, step = 0.01, unit = ''): PDef =>
  ({ k, label, min, max, step, def, unit });

// ---------------------------------------------------------------- transform
export const TRANSFORM: PDef[] = [
  pct('x', 'Position X', -1.5, 1.5, 0, 0.001),
  pct('y', 'Position Y', -1.5, 1.5, 0, 0.001),
  pct('sx', 'Scale width', -4, 4, 1, 0.005),
  pct('sy', 'Scale height', -4, 4, 1, 0.005),
  { k: 'rot', label: 'Rotation', min: -360, max: 360, step: 0.1, def: 0, unit: '°' },
  pct('op', 'Opacity', 0, 1, 1, 0.005),
];
export const CROP: PDef[] = [
  pct('cl', 'Crop left', 0, 0.95, 0), pct('cr', 'Crop right', 0, 0.95, 0),
  pct('ct', 'Crop top', 0, 0.95, 0), pct('cb', 'Crop bottom', 0, 0.95, 0),
  pct('rad', 'Corner radius', 0, 0.5, 0), pct('feat', 'Edge feather', 0, 0.25, 0),
];
export const SPEED: PDef = num('spd', 'Speed', 0.05, 8, 1, 0.01, '×');
export const VOLUME: PDef = pct('vol', 'Volume', 0, 2, 1, 0.01);

// -------------------------------------------------------------------- colour
export const COLOR_BASIC: PDef[] = [
  num('c.exp', 'Exposure', -3, 3, 0, 0.01), pct('c.con', 'Contrast', -1, 1, 0), pct('c.hi', 'Highlights', -1, 1, 0),
  pct('c.sh', 'Shadows', -1, 1, 0), pct('c.sat', 'Saturation', -1, 1, 0), pct('c.vib', 'Vibrance', -1, 1, 0),
  pct('c.tmp', 'Temperature', -1, 1, 0), pct('c.tnt', 'Tint', -1, 1, 0),
  { k: 'c.hue', label: 'Hue shift', min: -180, max: 180, step: 1, def: 0, unit: '°' }, pct('c.fade', 'Matte fade', 0, 1, 0),
];
export const COLOR_FINISH: PDef[] = [
  pct('c.vig', 'Vignette', 0, 1, 0), pct('c.vigs', 'Vignette softness', 0, 1, 0.5),
  pct('c.grain', 'Film grain', 0, 1, 0), pct('c.sharp', 'Sharpen', 0, 1, 0),
];
export const WHEELS = [
  { id: 'l', name: 'Lift (shadows)' }, { id: 'g', name: 'Gamma (mids)' }, { id: 'n', name: 'Gain (highlights)' },
];
export const WHEEL_KEYS: PDef[] = WHEELS.flatMap(w => ['r', 'g', 'b', 'm'].map(c =>
  num(`c.${w.id}.${c}`, `${w.name} ${c}`, -1, 1, 0, 0.001)));

export const LOOK_MIX: PDef = pct('look', 'Look intensity', 0, 1, 1, 0.01);
export const LUT_MIX: PDef = pct('lutMix', 'LUT intensity', 0, 1, 1, 0.01);

// ------------------------------------------------------------- looks (1-click)
export interface Look { id: string; name: string; p: Record<string, number> }
export const LOOKS: Look[] = [
  { id: 'cine', name: 'Cinematic', p: { 'c.con': .18, 'c.sat': .1, 'c.tmp': .06, 'c.l.b': .06, 'c.l.r': -.04, 'c.n.r': .06, 'c.n.b': -.05, 'c.vig': .25, 'c.fade': .08 } },
  { id: 'tiktok', name: 'Vibrant pop', p: { 'c.sat': .3, 'c.vib': .35, 'c.con': .15, 'c.exp': .05, 'c.sharp': .3 } },
  { id: 'moody', name: 'Moody', p: { 'c.exp': -.25, 'c.con': .25, 'c.sat': -.2, 'c.sh': -.2, 'c.tmp': -.08, 'c.vig': .4 } },
  { id: 'vintage', name: 'Vintage film', p: { 'c.fade': .45, 'c.sat': -.15, 'c.tmp': .15, 'c.grain': .35, 'c.vig': .3, 'c.con': -.05 } },
  { id: 'bw', name: 'Black & white', p: { 'c.sat': -1, 'c.con': .25 } },
  { id: 'noir', name: 'Noir', p: { 'c.sat': -1, 'c.con': .55, 'c.exp': -.2, 'c.vig': .5, 'c.grain': .25 } },
  { id: 'sunset', name: 'Warm sunset', p: { 'c.tmp': .35, 'c.sat': .2, 'c.exp': .1, 'c.tnt': .05, 'c.hi': .1 } },
  { id: 'cold', name: 'Cold blue', p: { 'c.tmp': -.4, 'c.sat': .05, 'c.con': .1 } },
  { id: 'pastel', name: 'Pastel dream', p: { 'c.fade': .25, 'c.sat': -.1, 'c.exp': .25, 'c.con': -.2, 'c.tmp': .08, 'c.tnt': .06 } },
  { id: 'cyber', name: 'Cyberpunk', p: { 'c.con': .25, 'c.sat': .3, 'c.tnt': .3, 'c.tmp': -.15, 'c.l.b': .08, 'c.n.r': .08 } },
  { id: 'matte', name: 'Matte', p: { 'c.fade': .6, 'c.con': -.1, 'c.sat': -.1 } },
  { id: 'golden', name: 'Golden hour', p: { 'c.tmp': .45, 'c.exp': .15, 'c.hi': .2, 'c.sat': .15, 'c.vig': .2 } },
  { id: 'bleach', name: 'Bleach bypass', p: { 'c.sat': -.5, 'c.con': .45, 'c.sh': -.1 } },
  { id: 'retro70', name: '70s fade', p: { 'c.fade': .5, 'c.tmp': .3, 'c.sat': -.1, 'c.tnt': -.1, 'c.grain': .4 } },
  { id: 'neon', name: 'Neon night', p: { 'c.exp': -.15, 'c.con': .3, 'c.sat': .4, 'c.tmp': -.3, 'c.tnt': .25, 'c.vig': .35 } },
  { id: 'clean', name: 'Clean bright', p: { 'c.exp': .2, 'c.con': .1, 'c.sat': .1, 'c.sh': .25 } },
  { id: 'horror', name: 'Horror', p: { 'c.sat': -.5, 'c.tnt': -.3, 'c.tmp': -.2, 'c.con': .3, 'c.vig': .6, 'c.exp': -.2 } },
  { id: 'sepia', name: 'Sepia', p: { 'c.sat': -.7, 'c.tmp': .6, 'c.fade': .2, 'c.tnt': .1 } },
  { id: 'hdr', name: 'Drama HDR', p: { 'c.con': .35, 'c.hi': -.3, 'c.sh': .3, 'c.sat': .25, 'c.sharp': .5 } },
  { id: 'anime', name: 'Anime pop', p: { 'c.sat': .5, 'c.vib': .4, 'c.con': .2, 'c.exp': .1 } },
  { id: 'ice', name: 'Ice', p: { 'c.tmp': -.55, 'c.exp': .1, 'c.sat': -.1, 'c.fade': .1 } },
];
export const LOOK_BY_ID: Record<string, Look> = Object.fromEntries(LOOKS.map(l => [l.id, l]));

// ------------------------------------------------------------------- enhance
// Works on the clip's own pixels before grading and effects. Clean-up: patch-based denoise, motion-compensated temporal
// denoise, compression-artifact and banding removal. Resolution: edge-directed upscale (never past the size the clip is shown
// at). Detail: sharpen, deblur, clarity. Light & colour: shadow and highlight recovery, vibrance. Finish: film grain.
export const ENHANCE: PDef[] = [
  // simple controls (also shown in Simple mode)
  { ...pct('amt', 'Strength', 0, 1.5, 1), group: 'Overall', simple: true },
  { ...num('scale', 'Upscale', 1, 4, 1, 0.25, '×'), group: 'Resolution', simple: true },
  { ...pct('den', 'Noise', 0, 1.5, 0.3), group: 'Clean up', simple: true },
  { ...pct('tmp', 'Temporal noise', 0, 1.2, 0.4), group: 'Clean up' },
  { ...pct('deb', 'Blocking', 0, 1.5, 0), group: 'Clean up' },
  { ...pct('ban', 'Banding', 0, 1.5, 0), group: 'Clean up' },
  { ...pct('det', 'Sharpen', 0, 1.5, 0.35), group: 'Detail', simple: true },
  { ...pct('dbl', 'Deblur', 0, 1.5, 0), group: 'Detail' },
  { ...pct('clr', 'Clarity', 0, 1.5, 0), group: 'Detail', simple: true },
  { ...pct('shd', 'Lift shadows', 0, 1.5, 0), group: 'Light & colour', simple: true },
  { ...pct('hil', 'Highlights', 0, 1.5, 0), group: 'Light & colour' },
  { ...pct('vib', 'Vibrance', 0, 1.5, 0), group: 'Light & colour', simple: true },
  { ...pct('gra', 'Film grain', 0, 1.5, 0), group: 'Finish' },
  // fine-tuning (Pro mode, "Fine-tune" section). Defaults reproduce the behaviour of the simple controls.
  { ...pct('dnc', 'Colour blend', 0.5, 2, 1), group: 'Noise engine', adv: true },
  { ...pct('dpr', 'Keep detail', 0, 1, 0.4), group: 'Noise engine', adv: true },
  { ...num('nsr', 'Search range', 0, 3, 0, 1, ' px'), group: 'Noise engine', adv: true },
  { ...num('tmr', 'Motion range', 1, 3, 2, 1, ' px'), group: 'Temporal engine', adv: true },
  { ...pct('tgd', 'Ghost guard', 0, 1, 0.25), group: 'Temporal engine', adv: true },
  { ...pct('ups', 'Edge focus', 0, 1, 0.5), group: 'Upscaler', adv: true },
  { ...pct('shr', 'Sharpen size', 0, 1, 0), group: 'Detail engine', adv: true },
  { ...pct('hal', 'Halo guard', 0, 1, 0.75), group: 'Detail engine', adv: true },
  { ...num('dbs', 'Deblur size', 1, 4, 2, 0.25, ' px'), group: 'Detail engine', adv: true },
  { ...pct('clz', 'Clarity size', 0, 1, 0.5), group: 'Detail engine', adv: true },
  { ...pct('blk', 'Black point', 0, 0.2, 0), group: 'Tone engine', adv: true },
  { ...pct('wht', 'White point', 0.8, 1, 1), group: 'Tone engine', adv: true },
  { ...num('gam', 'Midtones', -1, 1, 0, 0.05), group: 'Tone engine', adv: true },
  { ...pct('skn', 'Skin guard', 0, 1, 0.65), group: 'Tone engine', adv: true },
  { ...num('grs', 'Grain size', 0.5, 4, 1, 0.25, '×'), group: 'Grain engine', adv: true },
];
export const ENHANCE_KEYS = ENHANCE.map(d => d.k);
export interface EnhancePreset { id: string; name: string; blurb: string; p: Record<string, number> }
export const ENHANCE_PRESETS: EnhancePreset[] = [
  { id: 'clean', name: 'Clean up', blurb: 'Light noise and blocking removal, a little sharpening', p: { den: 0.35, tmp: 0.45, deb: 0.25, ban: 0.15, det: 0.3, clr: 0.1 } },
  { id: 'phone', name: 'Phone video', blurb: 'Cleaner, punchier phone footage with balanced light', p: { den: 0.3, tmp: 0.4, deb: 0.2, det: 0.4, clr: 0.25, shd: 0.25, hil: 0.15, vib: 0.25 } },
  { id: 'up2', name: 'Upscale 2×', blurb: 'Double the resolution with clean edges', p: { scale: 2, den: 0.25, tmp: 0.3, deb: 0.2, ban: 0.1, det: 0.5, dbl: 0.2, clr: 0.1 } },
  { id: 'restore', name: 'Restore old footage', blurb: 'Noisy, blocky, soft video: clean, sharpen and upscale', p: { scale: 2, den: 0.6, tmp: 0.55, deb: 0.6, ban: 0.4, det: 0.45, dbl: 0.35, clr: 0.2, shd: 0.3, hil: 0.2, vib: 0.3, gra: 0.2 } },
  { id: 'lowlight', name: 'Low light', blurb: 'Strong noise reduction and lifted shadows', p: { den: 0.7, tmp: 0.6, deb: 0.2, det: 0.3, clr: 0.15, shd: 0.6, hil: 0.1, vib: 0.3, gra: 0.15 } },
  { id: 'polish', name: 'Cinematic polish', blurb: 'Depth, colour and a touch of grain on good footage', p: { den: 0.15, tmp: 0.2, det: 0.3, clr: 0.3, shd: 0.2, hil: 0.25, vib: 0.25, gra: 0.12 } },
  { id: 'sharp', name: 'Sharpen only', blurb: 'Crisper detail, nothing else changes', p: { det: 0.6, dbl: 0.2 } },
];
/** Every enhance setting for a preset: anything the preset doesn't name goes to "off" (upscale to 1×). */
export function enhanceValues(p: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of ENHANCE) out[d.k] = Math.min(d.max, Math.max(d.min, p[d.k] ?? (d.adv || d.k === 'amt' || d.k === 'scale' ? d.def : 0)));
  return out;
}

// ------------------------------------------------------------------- effects
export interface FxDef { id: string; name: string; cat: string; params: PDef[] }
export const FX_DEFS: FxDef[] = [
  { id: 'enhance', name: 'Enhance', cat: 'Quality', params: ENHANCE },
  { id: 'glitch', name: 'Glitch', cat: 'Glitch', params: [pct('amt', 'Amount', 0, 1, 0.5), num('spd', 'Speed', 0, 5, 1)] },
  { id: 'rgbsplit', name: 'RGB split', cat: 'Glitch', params: [pct('amt', 'Amount', 0, 1, 0.4), { k: 'ang', label: 'Angle', min: -180, max: 180, step: 1, def: 0, unit: '°' }] },
  { id: 'vhs', name: 'VHS', cat: 'Glitch', params: [pct('amt', 'Amount', 0, 1, 0.6), num('spd', 'Speed', 0, 5, 1, 0.05, '×')] },
  { id: 'wave', name: 'Wave', cat: 'Distort', params: [pct('amt', 'Amount', 0, 1, 0.5), num('freq', 'Frequency', 1, 30, 8, 0.1), num('spd', 'Speed', -5, 5, 2, 0.1)] },
  { id: 'mirror', name: 'Mirror', cat: 'Distort', params: [num('mode', 'Mode (1 H · 2 V · 3 quad)', 1, 3, 1, 1)] },
  { id: 'pixelate', name: 'Pixelate', cat: 'Distort', params: [num('size', 'Block size', 2, 160, 24, 1, 'px')] },
  { id: 'blur', name: 'Blur', cat: 'Blur & glow', params: [pct('amt', 'Amount', 0, 1, 0.3)] },
  { id: 'glow', name: 'Glow', cat: 'Blur & glow', params: [pct('amt', 'Amount', 0, 1, 0.5), pct('thr', 'Threshold', 0, 1, 0.55)] },
  { id: 'shake', name: 'Camera shake', cat: 'Motion', params: [pct('amt', 'Amount', 0, 1, 0.5), num('spd', 'Speed', 0, 5, 1)] },
  { id: 'beatzoom', name: 'Beat zoom', cat: 'Motion', params: [pct('amt', 'Amount', 0, 1, 0.25), num('bpm', 'BPM', 40, 220, 120, 0.5)] },
  { id: 'flicker', name: 'Flicker', cat: 'Motion', params: [pct('amt', 'Amount', 0, 1, 0.5), num('rate', 'Rate', 1, 30, 12, 0.5)] },
  { id: 'invert', name: 'Invert', cat: 'Stylize', params: [pct('amt', 'Amount', 0, 1, 1)] },
  { id: 'chroma', name: 'Green screen', cat: 'Keying', params: [pct('sim', 'Similarity', 0, 1, 0.32), pct('smooth', 'Smoothness', 0, 1, 0.12), pct('spill', 'Spill removal', 0, 1, 0.5)] },
];
export const FX_BY_ID: Record<string, FxDef> = Object.fromEntries(FX_DEFS.map(f => [f.id, f]));

export function fxDefaults(id: string): Record<string, number> {
  const p: Record<string, number> = {};
  for (const d of FX_BY_ID[id]?.params ?? []) p[d.k] = d.def;
  if (id === 'chroma') { p.kr = 0.0; p.kg = 0.8; p.kb = 0.1; } // default key colour: green
  return p;
}

/** Definition for any animatable key: 'x', 'c.exp', 'fx.blur.amt', 'g.a' … */
const ALL: Record<string, PDef> = {};
for (const d of [...TRANSFORM, ...CROP, ...COLOR_BASIC, ...COLOR_FINISH, ...WHEEL_KEYS, SPEED, VOLUME, LOOK_MIX, LUT_MIX]) ALL[d.k] = d;
export function pdefOf(key: string): PDef | undefined {
  if (ALL[key]) return ALL[key];
  if (key.startsWith('fx.')) { const [, id, k] = key.split('.'); return FX_BY_ID[id]?.params.find(p => p.k === k); }
  if (key.startsWith('g.')) return GEN_PARAM[key];
  return undefined;
}
export function defaultOf(key: string): number { return pdefOf(key)?.def ?? 0; }

// ----------------------------------------------------------- in/out + transitions
export interface AnimDef { id: string; name: string; amt?: string; ease?: EaseName }
export interface TransMeta extends AnimDef { group: string; dur: number; dirs?: TransDir[]; color?: string; soft?: number }

export const ANIMS: AnimDef[] = [
  { id: 'fade', name: 'Fade', ease: 'inout' }, { id: 'pop', name: 'Pop', ease: 'back' }, { id: 'zoomIn', name: 'Zoom in', amt: 'Zoom' },
  { id: 'zoomOut', name: 'Zoom out', amt: 'Zoom' }, { id: 'slideL', name: 'Slide from left', amt: 'Distance' }, { id: 'slideR', name: 'Slide from right', amt: 'Distance' },
  { id: 'slideU', name: 'Slide up', amt: 'Distance' }, { id: 'slideD', name: 'Slide down', amt: 'Distance' }, { id: 'spin', name: 'Spin in', amt: 'Spin' },
  { id: 'blur', name: 'Blur in', amt: 'Blur' }, { id: 'glitch', name: 'Glitch', amt: 'Damage' }, { id: 'wipeL', name: 'Wipe →' }, { id: 'wipeR', name: 'Wipe ←' },
  { id: 'iris', name: 'Circle reveal' },
];

/** The ones that move only the arriving clip (see kernel() in render/layers.ts). */
const SIMPLE: TransMeta[] = [
  { id: 'fade', name: 'Dissolve', group: 'Basic', dur: 0.5, ease: 'inout' },
  { id: 'flash', name: 'Flash', group: 'Basic', dur: 0.5, amt: 'Brightness' },
  { id: 'pop', name: 'Pop', group: 'Basic', dur: 0.5, ease: 'back' },
  { id: 'slideL', name: 'Slide right', group: 'Slide', dur: 0.5 }, { id: 'slideR', name: 'Slide left', group: 'Slide', dur: 0.5 },
  { id: 'slideU', name: 'Slide up', group: 'Slide', dur: 0.5 }, { id: 'slideD', name: 'Slide down', group: 'Slide', dur: 0.5 },
  { id: 'zoomIn', name: 'Zoom in', group: 'Camera', dur: 0.5, amt: 'Zoom' }, { id: 'zoomOut', name: 'Zoom out', group: 'Camera', dur: 0.5, amt: 'Zoom' },
  { id: 'whip', name: 'Whip pan', group: 'Camera', dur: 0.4, amt: 'Strength' }, { id: 'spin', name: 'Spin', group: 'Camera', dur: 0.6, amt: 'Spin' },
  { id: 'wipeL', name: 'Wipe →', group: 'Wipe', dur: 0.5 }, { id: 'wipeR', name: 'Wipe ←', group: 'Wipe', dur: 0.5 },
  { id: 'iris', name: 'Circle open', group: 'Shape', dur: 0.5 },
  { id: 'blur', name: 'Blur in', group: 'Blur', dur: 0.5, amt: 'Blur' },
  { id: 'glitch', name: 'Glitch', group: 'Distort', dur: 0.5, amt: 'Damage' },
];

export const TRANSITIONS: TransMeta[] = [...SIMPLE, ...SHADER_TRANSITIONS]
  .sort((a, b) => TRANSITION_GROUPS.indexOf(a.group) - TRANSITION_GROUPS.indexOf(b.group));
export const TRANSITION_BY_ID: Record<string, TransMeta> = Object.fromEntries(TRANSITIONS.map(t => [t.id, t]));
export const ANIM_BY_ID: Record<string, AnimDef> = Object.fromEntries(ANIMS.map(t => [t.id, t]));

/** Choices for how an animation speeds up and slows down. */
export const EASINGS: { id: EaseName; name: string }[] = [
  { id: 'linear', name: 'Steady' }, { id: 'in', name: 'Start slow' }, { id: 'out', name: 'End slow' }, { id: 'inout', name: 'Smooth' },
  { id: 'back', name: 'Overshoot' }, { id: 'bounce', name: 'Bounce' }, { id: 'elastic', name: 'Springy' },
];

// ---------------------------------------------------------------- generators
export interface GenDef {
  id: string; name: string; cat: string; blend: Blend; op: number; dur: number; colors: number;
  c1?: string; c2?: string; params: PDef[];
}
const gp = (k: 'a' | 'b' | 'c' | 'd', label: string, min: number, max: number, def: number, step = 0.01): PDef =>
  ({ k: 'g.' + k, label, min, max, step, def });
export const GENS: GenDef[] = [
  { id: 'leak', name: 'Light leak', cat: 'Light', blend: 'screen', op: 1, dur: 4, colors: 0, params: [gp('a', 'Intensity', 0, 2, 1), gp('b', 'Speed', 0, 5, 1), gp('c', 'Cool tint', 0, 1, 0)] },
  { id: 'burn', name: 'Film burn', cat: 'Light', blend: 'screen', op: 1, dur: 2.5, colors: 0, params: [gp('a', 'Intensity', 0, 2, 1), gp('b', 'Speed', 0, 5, 1)] },
  { id: 'flare', name: 'Anamorphic flare', cat: 'Light', blend: 'screen', op: 1, dur: 3, colors: 0, params: [gp('a', 'Intensity', 0, 2, 1), gp('b', 'Speed', 0, 5, 0.5), gp('c', 'Streak', 0.2, 3, 1), gp('d', 'Warmth', 0, 1, 0)] },
  { id: 'bokeh', name: 'Bokeh', cat: 'Light', blend: 'screen', op: 1, dur: 5, colors: 0, params: [gp('a', 'Intensity', 0, 2, 0.8), gp('b', 'Speed', 0, 5, 0.6), gp('c', 'Size', 0.3, 3, 1)] },
  { id: 'sparkle', name: 'Sparkles', cat: 'Particles', blend: 'screen', op: 1, dur: 4, colors: 1, c1: '#fff2c0', params: [gp('a', 'Density', 0, 2, 1), gp('b', 'Twinkle speed', 0, 6, 1), gp('c', 'Size', 0.3, 3, 1)] },
  { id: 'snow', name: 'Snow', cat: 'Particles', blend: 'normal', op: 1, dur: 5, colors: 0, params: [gp('a', 'Amount', 0, 2, 1), gp('b', 'Speed', 0, 5, 1), gp('c', 'Size', 0.3, 3, 1)] },
  { id: 'rain', name: 'Rain', cat: 'Particles', blend: 'screen', op: 0.8, dur: 5, colors: 0, params: [gp('a', 'Amount', 0, 2, 1), gp('b', 'Speed', 0, 5, 1), gp('c', 'Slant', -1, 1, 0.2)] },
  { id: 'confetti', name: 'Confetti', cat: 'Particles', blend: 'normal', op: 1, dur: 4, colors: 0, params: [gp('a', 'Amount', 0, 2, 1), gp('b', 'Speed', 0, 5, 1), gp('c', 'Size', 0.3, 3, 1)] },
  { id: 'dust', name: 'Dust & scratches', cat: 'Film', blend: 'screen', op: 1, dur: 5, colors: 0, params: [gp('a', 'Amount', 0, 1, 0.6), gp('b', 'Speed', 0.2, 5, 1)] },
  { id: 'grain', name: 'Film grain', cat: 'Film', blend: 'overlay', op: 0.5, dur: 5, colors: 0, params: [gp('a', 'Strength', 0, 1, 0.6), gp('b', 'Size', 0.5, 4, 1)] },
  { id: 'vhsnoise', name: 'VHS noise', cat: 'Glitch', blend: 'normal', op: 1, dur: 4, colors: 0, params: [gp('a', 'Amount', 0, 1, 0.6), gp('b', 'Speed', 0, 5, 1)] },
  { id: 'glitchbars', name: 'Glitch bars', cat: 'Glitch', blend: 'normal', op: 1, dur: 1.5, colors: 0, params: [gp('a', 'Amount', 0, 1, 0.6), gp('b', 'Speed', 0, 5, 1)] },
  { id: 'strobe', name: 'Strobe flash', cat: 'Colour', blend: 'normal', op: 0.8, dur: 1.5, colors: 1, c1: '#ffffff', params: [gp('a', 'Rate', 1, 30, 6, 0.5), gp('b', 'Duty', 0.05, 0.95, 0.35)] },
  { id: 'solid', name: 'Solid colour', cat: 'Colour', blend: 'normal', op: 1, dur: 3, colors: 1, c1: '#ffffff', params: [] },
  { id: 'gradient', name: 'Gradient', cat: 'Colour', blend: 'normal', op: 1, dur: 3, colors: 2, c1: '#2e3440', c2: '#a9b3c4', params: [gp('a', 'Angle', 0, 360, 90, 1)] },
  { id: 'cinebars', name: 'Cinema bars', cat: 'Colour', blend: 'normal', op: 1, dur: 5, colors: 0, params: [gp('a', 'Bar size', 0, 0.45, 0.12, 0.005)] },
  { id: 'rec', name: 'Camcorder REC', cat: 'Film', blend: 'normal', op: 1, dur: 5, colors: 0, params: [] },
];
export const GEN_BY_ID: Record<string, GenDef> = Object.fromEntries(GENS.map(g => [g.id, g]));
export const GEN_PARAM: Record<string, PDef> = {
  'g.a': gp('a', 'A', -10, 10, 1), 'g.b': gp('b', 'B', -10, 10, 1), 'g.c': gp('c', 'C', -10, 10, 1), 'g.d': gp('d', 'D', -10, 10, 0),
};

// ---------------------------------------------------------------- text styles
export interface TextStyle { id: string; name: string; sample: string; patch: Partial<TextSpec> }
export const TEXT_STYLES: TextStyle[] = [
  { id: 'bold', name: 'Bold pop', sample: 'BOLD', patch: { weight: 900, size: 8, strokeW: 9, color: '#ffffff', strokeColor: '#000000', upper: true } },
  { id: 'karaoke', name: 'Karaoke words', sample: 'WORDS', patch: { weight: 900, size: 8, strokeW: 10, mode: 'words', color: '#ffffff', hl: '#ffe14a', upper: true } },
  { id: 'pop', name: 'Pop-in words', sample: 'POP', patch: { weight: 900, size: 9, strokeW: 10, mode: 'pop', color: '#ffe14a', upper: true } },
  { id: 'neon', name: 'Neon', sample: 'Neon', patch: { weight: 700, size: 8, strokeW: 0, color: '#ffffff', glow: 1, glowColor: '#ff2bd6' } },
  { id: 'cyan', name: 'Glow cyan', sample: 'Glow', patch: { weight: 700, size: 8, strokeW: 0, color: '#eaffff', glow: 1, glowColor: '#12d8ff' } },
  { id: 'minimal', name: 'Minimal', sample: 'Minimal', patch: { weight: 500, size: 5, strokeW: 0, color: '#ffffff', shadow: 25, shadowColor: '#000000aa', spacing: 6 } },
  { id: 'box', name: 'Boxed', sample: 'Boxed', patch: { weight: 700, size: 6, strokeW: 0, color: '#ffffff', bg: '#000000cc', bgPad: 35, bgRadius: 28 } },
  { id: 'label', name: 'Yellow label', sample: 'Label', patch: { weight: 800, size: 6, strokeW: 0, color: '#111111', bg: '#ffe14a', bgPad: 32, bgRadius: 14 } },
  { id: 'impact', name: 'Meme', sample: 'MEME', patch: { font: 'Impact, "Arial Black", sans-serif', weight: 400, size: 10, strokeW: 12, upper: true } },
  { id: 'type', name: 'Typewriter', sample: 'Type_', patch: { font: 'Consolas, "Courier New", monospace', weight: 600, size: 5, strokeW: 0, mode: 'type', color: '#e8ffe8', bg: '#000000bb', bgPad: 30, bgRadius: 8, align: 'left' } },
  { id: 'gradient', name: 'Gold gradient', sample: 'Gold', patch: { weight: 900, size: 9, strokeW: 8, color: '#fff3a0', color2: '#ff9a1a', strokeColor: '#3a1b00' } },
  { id: 'retro', name: 'Retro serif', sample: 'Retro', patch: { font: 'Georgia, "Times New Roman", serif', italic: true, weight: 700, size: 8, strokeW: 0, color: '#ffd9a0', shadow: 18, shadowColor: '#ff6a00', glow: 0.6, glowColor: '#ff6a00' } },
  { id: 'hand', name: 'Handwritten', sample: 'Hand', patch: { font: '"Segoe Script", "Bradley Hand", "Comic Sans MS", cursive', weight: 400, size: 8, strokeW: 0, color: '#ffffff', shadow: 18, shadowColor: '#000000aa' } },
  { id: 'outline', name: 'Outline', sample: 'Line', patch: { weight: 900, size: 10, color: '#00000000', strokeW: 7, strokeColor: '#ffffff', upper: true } },
  { id: 'lower', name: 'Lower third', sample: 'Name', patch: { weight: 700, size: 4.2, strokeW: 0, color: '#111111', bg: '#ffffff', bgPad: 40, bgRadius: 10, align: 'left' } },
];

export const FONTS = [
  'Inter, "Segoe UI", system-ui, sans-serif', '"Arial Black", Arial, sans-serif', 'Impact, "Arial Black", sans-serif',
  'Georgia, "Times New Roman", serif', 'Consolas, "Courier New", monospace', '"Trebuchet MS", sans-serif', 'Verdana, sans-serif',
  '"Comic Sans MS", "Chalkboard SE", cursive', '"Segoe Script", "Bradley Hand", cursive', 'Bahnschrift, "Segoe UI", sans-serif',
];
export const fontLabel = (f: string) => f.split(',')[0].replace(/"/g, '');
