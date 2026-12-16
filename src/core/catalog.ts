import type { Blend, TextSpec } from './types';

// Parameter definition used by the inspector (sliders), keyframing and defaults.
export interface PDef {
  k: string; label: string; min: number; max: number; step: number; def: number;
  disp?: number;     // display multiplier (e.g. 100 for %)
  unit?: string;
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
export interface Look { id: string; name: string; sw: [string, string]; p: Record<string, number> }
export const LOOKS: Look[] = [
  { id: 'cine', name: 'Cinematic', sw: ['#0e3b4a', '#e08a3c'], p: { 'c.con': .18, 'c.sat': .1, 'c.tmp': .06, 'c.l.b': .06, 'c.l.r': -.04, 'c.n.r': .06, 'c.n.b': -.05, 'c.vig': .25, 'c.fade': .08 } },
  { id: 'tiktok', name: 'Vibrant pop', sw: ['#ff3d81', '#ffd23d'], p: { 'c.sat': .3, 'c.vib': .35, 'c.con': .15, 'c.exp': .05, 'c.sharp': .3 } },
  { id: 'moody', name: 'Moody', sw: ['#1a2230', '#52606f'], p: { 'c.exp': -.25, 'c.con': .25, 'c.sat': -.2, 'c.sh': -.2, 'c.tmp': -.08, 'c.vig': .4 } },
  { id: 'vintage', name: 'Vintage film', sw: ['#7a5c3a', '#e3c9a0'], p: { 'c.fade': .45, 'c.sat': -.15, 'c.tmp': .15, 'c.grain': .35, 'c.vig': .3, 'c.con': -.05 } },
  { id: 'bw', name: 'Black & white', sw: ['#111111', '#eeeeee'], p: { 'c.sat': -1, 'c.con': .25 } },
  { id: 'noir', name: 'Noir', sw: ['#000000', '#8a8a8a'], p: { 'c.sat': -1, 'c.con': .55, 'c.exp': -.2, 'c.vig': .5, 'c.grain': .25 } },
  { id: 'sunset', name: 'Warm sunset', sw: ['#ff7a3d', '#ffc86b'], p: { 'c.tmp': .35, 'c.sat': .2, 'c.exp': .1, 'c.tnt': .05, 'c.hi': .1 } },
  { id: 'cold', name: 'Cold blue', sw: ['#1d4e89', '#9ad0ff'], p: { 'c.tmp': -.4, 'c.sat': .05, 'c.con': .1 } },
  { id: 'pastel', name: 'Pastel dream', sw: ['#f7c6d9', '#c6e2ff'], p: { 'c.fade': .25, 'c.sat': -.1, 'c.exp': .25, 'c.con': -.2, 'c.tmp': .08, 'c.tnt': .06 } },
  { id: 'cyber', name: 'Cyberpunk', sw: ['#ff2bd6', '#12d8ff'], p: { 'c.con': .25, 'c.sat': .3, 'c.tnt': .3, 'c.tmp': -.15, 'c.l.b': .08, 'c.n.r': .08 } },
  { id: 'matte', name: 'Matte', sw: ['#3a3a40', '#bdbdc4'], p: { 'c.fade': .6, 'c.con': -.1, 'c.sat': -.1 } },
  { id: 'golden', name: 'Golden hour', sw: ['#ffb347', '#ffe29a'], p: { 'c.tmp': .45, 'c.exp': .15, 'c.hi': .2, 'c.sat': .15, 'c.vig': .2 } },
  { id: 'bleach', name: 'Bleach bypass', sw: ['#4a4f55', '#c8ccd0'], p: { 'c.sat': -.5, 'c.con': .45, 'c.sh': -.1 } },
  { id: 'retro70', name: '70s fade', sw: ['#c46b2b', '#f0d79a'], p: { 'c.fade': .5, 'c.tmp': .3, 'c.sat': -.1, 'c.tnt': -.1, 'c.grain': .4 } },
  { id: 'neon', name: 'Neon night', sw: ['#2b0f5c', '#ff2bd6'], p: { 'c.exp': -.15, 'c.con': .3, 'c.sat': .4, 'c.tmp': -.3, 'c.tnt': .25, 'c.vig': .35 } },
  { id: 'clean', name: 'Clean bright', sw: ['#e8f1ff', '#ffffff'], p: { 'c.exp': .2, 'c.con': .1, 'c.sat': .1, 'c.sh': .25 } },
  { id: 'horror', name: 'Horror', sw: ['#0b1a14', '#6b8a7a'], p: { 'c.sat': -.5, 'c.tnt': -.3, 'c.tmp': -.2, 'c.con': .3, 'c.vig': .6, 'c.exp': -.2 } },
  { id: 'sepia', name: 'Sepia', sw: ['#4a3420', '#d9b98a'], p: { 'c.sat': -.7, 'c.tmp': .6, 'c.fade': .2, 'c.tnt': .1 } },
  { id: 'hdr', name: 'Drama HDR', sw: ['#222a3a', '#e9d9b8'], p: { 'c.con': .35, 'c.hi': -.3, 'c.sh': .3, 'c.sat': .25, 'c.sharp': .5 } },
  { id: 'anime', name: 'Anime pop', sw: ['#5ad1ff', '#ff8ad1'], p: { 'c.sat': .5, 'c.vib': .4, 'c.con': .2, 'c.exp': .1 } },
  { id: 'ice', name: 'Ice', sw: ['#9fd8ff', '#ffffff'], p: { 'c.tmp': -.55, 'c.exp': .1, 'c.sat': -.1, 'c.fade': .1 } },
];
export const LOOK_BY_ID: Record<string, Look> = Object.fromEntries(LOOKS.map(l => [l.id, l]));

// ------------------------------------------------------------------- effects
export interface FxDef { id: string; name: string; icon: string; cat: string; params: PDef[] }
export const FX_DEFS: FxDef[] = [
  { id: 'glitch', name: 'Glitch', icon: '▚', cat: 'Glitch', params: [pct('amt', 'Amount', 0, 1, 0.5), num('spd', 'Speed', 0, 3, 1)] },
  { id: 'rgbsplit', name: 'RGB split', icon: '◐', cat: 'Glitch', params: [pct('amt', 'Amount', 0, 1, 0.4), { k: 'ang', label: 'Angle', min: -180, max: 180, step: 1, def: 0, unit: '°' }] },
  { id: 'vhs', name: 'VHS', icon: '▤', cat: 'Glitch', params: [pct('amt', 'Amount', 0, 1, 0.6)] },
  { id: 'wave', name: 'Wave', icon: '≈', cat: 'Distort', params: [pct('amt', 'Amount', 0, 1, 0.5), num('freq', 'Frequency', 1, 30, 8, 0.1), num('spd', 'Speed', -5, 5, 2, 0.1)] },
  { id: 'mirror', name: 'Mirror', icon: '◧', cat: 'Distort', params: [num('mode', 'Mode (1 H · 2 V · 3 quad)', 1, 3, 1, 1)] },
  { id: 'pixelate', name: 'Pixelate', icon: '▦', cat: 'Distort', params: [num('size', 'Block size', 2, 160, 24, 1, 'px')] },
  { id: 'blur', name: 'Blur', icon: '◌', cat: 'Blur & glow', params: [pct('amt', 'Amount', 0, 1, 0.3)] },
  { id: 'glow', name: 'Glow', icon: '✦', cat: 'Blur & glow', params: [pct('amt', 'Amount', 0, 1, 0.5), pct('thr', 'Threshold', 0, 1, 0.55)] },
  { id: 'shake', name: 'Camera shake', icon: '⌇', cat: 'Motion', params: [pct('amt', 'Amount', 0, 1, 0.5), num('spd', 'Speed', 0, 3, 1)] },
  { id: 'beatzoom', name: 'Beat zoom', icon: '◉', cat: 'Motion', params: [pct('amt', 'Amount', 0, 1, 0.25), num('bpm', 'BPM', 40, 220, 120, 0.5)] },
  { id: 'flicker', name: 'Flicker', icon: '☼', cat: 'Motion', params: [pct('amt', 'Amount', 0, 1, 0.5), num('rate', 'Rate', 1, 30, 12, 0.5)] },
  { id: 'invert', name: 'Invert', icon: '◑', cat: 'Stylize', params: [pct('amt', 'Amount', 0, 1, 1)] },
  { id: 'chroma', name: 'Green screen', icon: '▣', cat: 'Keying', params: [pct('sim', 'Similarity', 0, 1, 0.32), pct('smooth', 'Smoothness', 0, 1, 0.12), pct('spill', 'Spill removal', 0, 1, 0.5)] },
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
export interface AnimDef { id: string; name: string; icon: string }
export const ANIMS: AnimDef[] = [
  { id: 'fade', name: 'Fade', icon: '◐' }, { id: 'pop', name: 'Pop', icon: '◉' }, { id: 'zoomIn', name: 'Zoom in', icon: '⊕' },
  { id: 'zoomOut', name: 'Zoom out', icon: '⊖' }, { id: 'slideL', name: 'Slide from left', icon: '→' }, { id: 'slideR', name: 'Slide from right', icon: '←' },
  { id: 'slideU', name: 'Slide from bottom', icon: '↑' }, { id: 'slideD', name: 'Slide from top', icon: '↓' }, { id: 'spin', name: 'Spin', icon: '↻' },
  { id: 'blur', name: 'Blur', icon: '◌' }, { id: 'glitch', name: 'Glitch', icon: '▚' }, { id: 'wipeL', name: 'Wipe right', icon: '▶' },
  { id: 'wipeR', name: 'Wipe left', icon: '◀' }, { id: 'iris', name: 'Iris', icon: '◎' },
];
export const TRANSITIONS: AnimDef[] = [
  { id: 'fade', name: 'Dissolve', icon: '◐' }, { id: 'flash', name: 'Flash', icon: '☀' }, { id: 'zoomIn', name: 'Zoom in', icon: '⊕' },
  { id: 'zoomOut', name: 'Zoom out', icon: '⊖' }, { id: 'whip', name: 'Whip pan', icon: '⇉' }, { id: 'spin', name: 'Spin', icon: '↻' },
  { id: 'glitch', name: 'Glitch', icon: '▚' }, { id: 'blur', name: 'Blur', icon: '◌' }, { id: 'iris', name: 'Iris', icon: '◎' },
  { id: 'slideL', name: 'Push right', icon: '→' }, { id: 'slideR', name: 'Push left', icon: '←' }, { id: 'slideU', name: 'Push up', icon: '↑' },
  { id: 'slideD', name: 'Push down', icon: '↓' }, { id: 'wipeL', name: 'Wipe right', icon: '▶' }, { id: 'wipeR', name: 'Wipe left', icon: '◀' },
  { id: 'pop', name: 'Pop', icon: '◉' },
];

// ---------------------------------------------------------------- generators
export interface GenDef {
  id: string; name: string; cat: string; blend: Blend; op: number; dur: number; colors: number;
  c1?: string; c2?: string; params: PDef[]; icon: string;
}
const gp = (k: 'a' | 'b' | 'c' | 'd', label: string, min: number, max: number, def: number, step = 0.01): PDef =>
  ({ k: 'g.' + k, label, min, max, step, def });
export const GENS: GenDef[] = [
  { id: 'leak', name: 'Light leak', cat: 'Light', blend: 'screen', op: 1, dur: 4, colors: 0, icon: '☀', params: [gp('a', 'Intensity', 0, 2, 1), gp('b', 'Speed', 0, 3, 1), gp('c', 'Cool tint', 0, 1, 0)] },
  { id: 'burn', name: 'Film burn', cat: 'Light', blend: 'screen', op: 1, dur: 2.5, colors: 0, icon: '🔥', params: [gp('a', 'Intensity', 0, 2, 1), gp('b', 'Speed', 0, 3, 1)] },
  { id: 'flare', name: 'Anamorphic flare', cat: 'Light', blend: 'screen', op: 1, dur: 3, colors: 0, icon: '⟷', params: [gp('a', 'Intensity', 0, 2, 1), gp('b', 'Speed', 0, 3, 0.5), gp('c', 'Streak', 0.2, 3, 1), gp('d', 'Warmth', 0, 1, 0)] },
  { id: 'bokeh', name: 'Bokeh', cat: 'Light', blend: 'screen', op: 1, dur: 5, colors: 0, icon: '◍', params: [gp('a', 'Intensity', 0, 2, 0.8), gp('b', 'Speed', 0, 3, 0.6), gp('c', 'Size', 0.3, 3, 1)] },
  { id: 'sparkle', name: 'Sparkles', cat: 'Particles', blend: 'screen', op: 1, dur: 4, colors: 1, c1: '#fff2c0', icon: '✧', params: [gp('a', 'Density', 0, 2, 1), gp('b', 'Twinkle speed', 0, 4, 1), gp('c', 'Size', 0.3, 3, 1)] },
  { id: 'snow', name: 'Snow', cat: 'Particles', blend: 'normal', op: 1, dur: 5, colors: 0, icon: '❄', params: [gp('a', 'Amount', 0, 2, 1), gp('b', 'Speed', 0, 3, 1), gp('c', 'Size', 0.3, 3, 1)] },
  { id: 'rain', name: 'Rain', cat: 'Particles', blend: 'screen', op: 0.8, dur: 5, colors: 0, icon: '☔', params: [gp('a', 'Amount', 0, 2, 1), gp('b', 'Speed', 0, 3, 1), gp('c', 'Slant', -1, 1, 0.2)] },
  { id: 'confetti', name: 'Confetti', cat: 'Particles', blend: 'normal', op: 1, dur: 4, colors: 0, icon: '🎉', params: [gp('a', 'Amount', 0, 2, 1), gp('b', 'Speed', 0, 3, 1), gp('c', 'Size', 0.3, 3, 1)] },
  { id: 'dust', name: 'Dust & scratches', cat: 'Film', blend: 'screen', op: 1, dur: 5, colors: 0, icon: '·', params: [gp('a', 'Amount', 0, 1, 0.6), gp('b', 'Speed', 0.2, 3, 1)] },
  { id: 'grain', name: 'Film grain', cat: 'Film', blend: 'overlay', op: 0.5, dur: 5, colors: 0, icon: '▒', params: [gp('a', 'Strength', 0, 1, 0.6), gp('b', 'Size', 0.5, 4, 1)] },
  { id: 'vhsnoise', name: 'VHS noise', cat: 'Glitch', blend: 'normal', op: 1, dur: 4, colors: 0, icon: '▤', params: [gp('a', 'Amount', 0, 1, 0.6), gp('b', 'Speed', 0, 3, 1)] },
  { id: 'glitchbars', name: 'Glitch bars', cat: 'Glitch', blend: 'normal', op: 1, dur: 1.5, colors: 0, icon: '▚', params: [gp('a', 'Amount', 0, 1, 0.6), gp('b', 'Speed', 0, 3, 1)] },
  { id: 'strobe', name: 'Strobe flash', cat: 'Colour', blend: 'normal', op: 0.8, dur: 1.5, colors: 1, c1: '#ffffff', icon: '⚡', params: [gp('a', 'Rate', 1, 30, 6, 0.5), gp('b', 'Duty', 0.05, 0.95, 0.35)] },
  { id: 'solid', name: 'Solid colour', cat: 'Colour', blend: 'normal', op: 1, dur: 3, colors: 1, c1: '#ffffff', icon: '■', params: [] },
  { id: 'gradient', name: 'Gradient', cat: 'Colour', blend: 'normal', op: 1, dur: 3, colors: 2, c1: '#ff2bd6', c2: '#12d8ff', icon: '◨', params: [gp('a', 'Angle', 0, 360, 90, 1)] },
  { id: 'cinebars', name: 'Cinema bars', cat: 'Colour', blend: 'normal', op: 1, dur: 5, colors: 0, icon: '▬', params: [gp('a', 'Bar size', 0, 0.45, 0.12, 0.005)] },
  { id: 'rec', name: 'Camcorder REC', cat: 'Film', blend: 'normal', op: 1, dur: 5, colors: 0, icon: '⏺', params: [] },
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
