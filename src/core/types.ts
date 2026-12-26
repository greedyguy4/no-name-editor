// Data model for No name editor. Everything here is plain JSON so projects
// serialise cheaply and undo snapshots stay small (media bytes are never stored).

export type Blend =
  | 'normal' | 'add' | 'screen' | 'multiply' | 'lighten'
  | 'overlay' | 'softlight' | 'hardlight' | 'difference' | 'darken' | 'dodge' | 'exclusion';

export type EaseName = 'linear' | 'hold' | 'in' | 'out' | 'inout' | 'back' | 'bounce' | 'elastic';
export type Ease = EaseName | [number, number, number, number];

/** A keyframe. `t` is clip-local timeline seconds; `e` shapes the segment that STARTS at this key. */
export interface Keyframe { t: number; v: number; e: Ease }

export interface Fx { id: string; on: boolean; p: Record<string, number> }

export type ClipKind = 'video' | 'image' | 'audio' | 'text' | 'shape' | 'gen' | 'adjust';

export interface TextSpec {
  text: string;
  font: string;
  size: number;            // % of canvas height
  weight: number;
  italic: boolean;
  color: string;
  color2?: string;         // optional vertical gradient
  strokeW: number;         // % of font size
  strokeColor: string;
  shadow: number;          // blur as % of font size (0 = none)
  shadowColor: string;
  glow: number;            // 0..1 neon glow strength
  glowColor: string;
  bg: string;              // '' = none
  bgPad: number;           // % of font size
  bgRadius: number;        // % of font size
  align: 'left' | 'center' | 'right';
  lineH: number;
  spacing: number;         // letter spacing, % of font size
  upper: boolean;
  maxW: number;            // fraction of canvas width before wrapping
  mode: 'static' | 'type' | 'words' | 'pop';
  hl: string;              // highlight colour for 'words'
  speed?: number;          // text effect speed, 1 = spread over the whole clip
  delay?: number;          // seconds before the text effect starts
}

export interface ShapeSpec {
  type: 'rect' | 'round' | 'ellipse' | 'triangle' | 'star' | 'line';
  w: number; h: number;     // fraction of canvas width / height
  fill: string;
  fill2: string;            // '' = solid fill
  angle: number;            // gradient angle (deg)
  strokeW: number;          // px at 1080 reference height
  strokeColor: string;
  radius: number;           // corner radius for 'round' (fraction of min side)
}

export interface GenSpec { id: string; c1: string; c2: string; seed: number }

/** An in/out animation or a transition. Everything after `dur` is optional: left out, the built-in look is used. */
export interface AnimSpec {
  type: string;
  dur: number;           // length in seconds: shorter is faster
  ease?: EaseName;       // how it speeds up and slows down
  amt?: number;          // strength, 1 = as designed
  dir?: string;          // direction, for transitions that offer one
  color?: string;        // colour, for transitions that use one
  soft?: number;         // edge softness 0..1, for transitions with an edge
}

export interface Clip {
  id: string;
  kind: ClipKind;
  track: string;
  name: string;
  start: number;           // timeline seconds
  dur: number;             // timeline seconds
  src: number;             // source in-point (seconds into media)
  media?: string;
  p: Record<string, number>;
  kf: Record<string, Keyframe[]>;
  fx: Fx[];
  blend: Blend;
  look?: string;
  lut?: string;            // media id of a .cube LUT
  animIn?: AnimSpec;
  animOut?: AnimSpec;
  trans?: AnimSpec;        // transition INTO this clip (plays over the previous clip's tail)
  text?: TextSpec;
  shape?: ShapeSpec;
  gen?: GenSpec;
  mute?: boolean;
  fadeIn?: number;         // audio fade seconds
  fadeOut?: number;
}

export interface Track {
  id: string;
  kind: 'v' | 'a';
  name: string;
  mute: boolean;
  hide: boolean;
  lock: boolean;
}

export interface MediaRef {
  id: string;
  name: string;
  kind: 'video' | 'image' | 'audio' | 'lut';
  dur: number;
  w: number;
  h: number;
  fps: number;
  hasAudio: boolean;
  size: number;
  synth?: string;          // procedurally generated sound id
}

export interface Project {
  v: 1;
  name: string;
  w: number;
  h: number;
  fps: number;
  bg: string;
  tracks: Track[];         // index 0 = TOP of the layer stack
  clips: Record<string, Clip>;
  media: Record<string, MediaRef>;
  markers: number[];
  aspectLocked?: boolean;    // the canvas shape was chosen, so the first import doesn't change it
}

export const BLENDS: { id: Blend; name: string }[] = [
  { id: 'normal', name: 'Normal' }, { id: 'screen', name: 'Screen' }, { id: 'add', name: 'Add' },
  { id: 'multiply', name: 'Multiply' }, { id: 'overlay', name: 'Overlay' }, { id: 'softlight', name: 'Soft light' },
  { id: 'hardlight', name: 'Hard light' }, { id: 'lighten', name: 'Lighten' }, { id: 'darken', name: 'Darken' },
  { id: 'dodge', name: 'Color dodge' }, { id: 'difference', name: 'Difference' }, { id: 'exclusion', name: 'Exclusion' },
];

export const ASPECTS: { id: string; name: string; w: number; h: number }[] = [
  { id: '9:16', name: 'TikTok / Reels 9:16', w: 1080, h: 1920 },
  { id: '16:9', name: 'YouTube 16:9', w: 1920, h: 1080 },
  { id: '1:1', name: 'Square 1:1', w: 1080, h: 1080 },
  { id: '4:5', name: 'Portrait 4:5', w: 1080, h: 1350 },
  { id: '3:4', name: 'Portrait 3:4', w: 1080, h: 1440 },
  { id: '21:9', name: 'Cinema 21:9', w: 2560, h: 1080 },
];

let _n = 0;
export function uid(prefix = 'i'): string {
  _n++;
  return prefix + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36) + _n.toString(36);
}

export function newProject(): Project {
  return {
    v: 1, name: 'Untitled edit', w: 1080, h: 1920, fps: 30, bg: '#000000',
    tracks: [
      { id: 't-v3', kind: 'v', name: 'Overlay 2', mute: false, hide: false, lock: false },
      { id: 't-v2', kind: 'v', name: 'Overlay 1', mute: false, hide: false, lock: false },
      { id: 't-v1', kind: 'v', name: 'Main', mute: false, hide: false, lock: false },
      { id: 't-a1', kind: 'a', name: 'Music', mute: false, hide: false, lock: false },
      { id: 't-a2', kind: 'a', name: 'Sound FX', mute: false, hide: false, lock: false },
    ],
    clips: {}, media: {}, markers: [],
  };
}

export function defaultText(): TextSpec {
  return {
    text: 'Your text', font: 'Inter, "Segoe UI", system-ui, sans-serif', size: 7, weight: 800, italic: false,
    color: '#ffffff', strokeW: 6, strokeColor: '#000000', shadow: 0, shadowColor: '#000000', glow: 0, glowColor: '#ffffff',
    bg: '', bgPad: 30, bgRadius: 30, align: 'center', lineH: 1.15, spacing: 0, upper: false, maxW: 0.86,
    mode: 'static', hl: '#ffe14a',
  };
}

export function defaultShape(): ShapeSpec {
  return { type: 'rect', w: 0.5, h: 0.2, fill: '#ffffff', fill2: '', angle: 90, strokeW: 0, strokeColor: '#000000', radius: 0.25 };
}
