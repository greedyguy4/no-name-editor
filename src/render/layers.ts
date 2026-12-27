import type { Clip, Project, Blend, AnimSpec } from '../core/types';
import { valueAt, hexToRgb, srcTimeAt } from '../core/clipmath';
import { LOOK_BY_ID, ENHANCE } from '../core/catalog';
import { ease01, applyEase, clamp } from '../core/ease';
import { plainUniforms, type GPULayer, type TransitionSpec, type UVal } from './compositor';
import { SHADER_BY_ID, DIR_VEC, type TransDef, type TransDir } from './transitions';
import { rasterText, rasterShape, rasterRec, textStepCount, type Raster } from './raster';

export interface SourceInfo {
  src: TexImageSource | null;   // null = the texture on the GPU is already current
  w: number; h: number;         // pixel size of the source
}
export interface Provider {
  /** Frame for a video/image clip at the given source time (null = not ready, skip layer). */
  media(clip: Clip, srcTime: number): SourceInfo | null;
  /** True if the compositor already holds this texture key. */
  has(key: string): boolean;
  lut(mediaId: string): { n: number; data: Uint8Array } | null;
}

export const BLEND_MODE: Record<Blend, number> = {
  normal: 0, add: 1, screen: 2, multiply: 3, lighten: 4,
  overlay: 10, softlight: 11, hardlight: 12, difference: 13, darken: 14, dodge: 15, exclusion: 16,
};

// ---------------------------------------------------------------- activity
export const preRoll = (c: Clip) => c.trans?.dur ?? 0;
export function isActive(c: Clip, t: number): boolean {
  return t >= c.start - preRoll(c) - 1e-9 && t < c.start + c.dur - 1e-9;
}

/** Visual clips on screen at time t, bottom → top. */
export function visibleClips(p: Project, t: number): Clip[] {
  const out: Clip[] = [];
  const by: Record<string, Clip[]> = {};
  for (const id in p.clips) { const c = p.clips[id]; if (c.kind !== 'audio' && isActive(c, t)) (by[c.track] ??= []).push(c); }
  for (let i = p.tracks.length - 1; i >= 0; i--) {
    const tr = p.tracks[i]; if (tr.kind !== 'v' || tr.hide) continue;
    const list = by[tr.id]; if (!list) continue;
    list.sort((a, b) => a.start - b.start);
    out.push(...list);
  }
  return out;
}

// --------------------------------------------------------------- animations
interface Anim {
  dx: number; dy: number; ds: number; dr: number; op: number; blur: number; glitch: number; split: number;
  wipe: number; wx: number; wy: number; iris: number; flash: number;
}
const neutral = (): Anim => ({ dx: 0, dy: 0, ds: 1, dr: 0, op: 1, blur: 0, glitch: 0, split: 0, wipe: -1, wx: 1, wy: 0, iris: -1, flash: 0 });

/** q: 0 = hidden/start … 1 = fully settled. The clip's own settings can change the easing and the strength. */
function kernel(spec: AnimSpec, q: number): Anim {
  const a = neutral();
  q = clamp(q, 0, 1);
  if (q >= 1) return a;
  const own = spec.ease;
  const e = own ? applyEase(own, q) : ease01('out', q);
  const inv = 1 - e;
  switch (spec.type) {
    case 'fade': a.op = own ? e : ease01('inout', q); break;
    case 'pop': a.ds = own ? e : ease01('back', q); a.op = Math.min(1, q * 5); break;
    case 'zoomIn': a.ds = 0.35 + 0.65 * e; a.op = Math.min(1, q * 3); break;
    case 'zoomOut': a.ds = 1.7 - 0.7 * e; a.op = Math.min(1, q * 3); break;
    case 'slideL': a.dx = -inv; break;
    case 'slideR': a.dx = inv; break;
    case 'slideU': a.dy = inv; break;
    case 'slideD': a.dy = -inv; break;
    case 'spin': a.dr = -300 * inv; a.ds = 0.25 + 0.75 * e; a.op = Math.min(1, q * 3); break;
    case 'blur': a.blur = inv; a.op = Math.min(1, q * 2.5); break;
    case 'glitch': a.glitch = 1 - q; a.split = (1 - q) * 0.7; a.op = q < 0.18 ? (Math.floor(q * 70) % 2 === 0 ? 1 : 0.15) : 1; break;
    case 'wipeL': a.wipe = e; a.wx = 1; a.wy = 0; break;
    case 'wipeR': a.wipe = e; a.wx = -1; a.wy = 0; break;
    case 'iris': a.iris = e; break;
    case 'flash': a.op = ease01('inout', clamp((q - 0.25) / 0.5, 0, 1)); a.flash = Math.sin(clamp(q * 1.15, 0, 1) * Math.PI) * 0.85; break;
    case 'whip': a.dx = -inv * 1.1; a.blur = (1 - q) * 0.9; a.split = (1 - q) * 0.5; a.op = Math.min(1, q * 4); break;
  }
  const k = spec.amt ?? 1;
  if (k !== 1) {
    // a shortened slide starts on screen, so it also fades in
    if (k < 1 && spec.type.startsWith('slide')) a.op *= Math.min(1, q * 2.5 + k * k);
    a.dx *= k; a.dy *= k; a.ds = 1 + (a.ds - 1) * k; a.dr *= k; a.blur *= k; a.glitch *= k; a.split *= k; a.flash *= k;
  }
  a.ds = Math.max(0.001, a.ds); a.op = clamp(a.op, 0, 1); a.blur = Math.max(0, a.blur);
  if (a.wipe !== -1) a.wipe = Math.max(0, a.wipe);
  if (a.iris !== -1) a.iris = Math.max(0, a.iris);
  return a;
}
function merge(a: Anim, b: Anim): Anim {
  return {
    dx: a.dx + b.dx, dy: a.dy + b.dy, ds: a.ds * b.ds, dr: a.dr + b.dr, op: a.op * b.op,
    blur: Math.max(a.blur, b.blur), glitch: Math.max(a.glitch, b.glitch), split: Math.max(a.split, b.split),
    wipe: a.wipe >= 0 ? a.wipe : b.wipe, wx: a.wipe >= 0 ? a.wx : b.wx, wy: a.wipe >= 0 ? a.wy : b.wy,
    iris: a.iris >= 0 ? a.iris : b.iris, flash: Math.max(a.flash, b.flash),
  };
}

// -------------------------------------------------------- two-clip transitions
/** The clip on the same track that ends where `c` begins. */
export function clipBefore(p: Project, c: Clip): Clip | null {
  const tol = 0.5 / Math.max(1, p.fps) + 1e-6;
  for (const id in p.clips) {
    const o = p.clips[id];
    if (o.track === c.track && o.id !== c.id && o.start < c.start && Math.abs(o.start + o.dur - c.start) <= tol) return o;
  }
  return null;
}
/**
 * When a clip's transition runs, in seconds before and after the cut. Most end at the cut; the ones with a `lead`
 * carry on into the arriving clip. It can't be longer than the clips it plays over. With nothing before the clip,
 * only the part after the cut is left.
 */
export function transSpan(c: Clip, before: Clip | null): { pre: number; post: number; lead: number } {
  const spec = c.trans; if (!spec) return { pre: 0, post: 0, lead: 1 };
  const lead = c.kind === 'adjust' ? 1 : SHADER_BY_ID[spec.type]?.lead ?? 1;
  let d = Math.max(0.05, spec.dur);
  if (before) d = Math.min(d, before.dur / lead);
  if (lead < 1) d = Math.min(d, c.dur / (1 - lead));
  return { pre: before || lead >= 1 ? d * lead : 0, post: d * (1 - lead), lead };
}

function mixSpec(spec: AnimSpec, def: TransDef, progress: number, from: GPULayer[], to: GPULayer[]): TransitionSpec {
  // the speed curve shapes what happens after the lead: the cut itself has to stay at p = lead
  const lead = def.lead ?? 1, ease = spec.ease ?? def.ease;
  const eased = lead >= 1 ? applyEase(ease, progress) : progress <= lead ? progress : lead + (1 - lead) * applyEase(ease, (progress - lead) / (1 - lead));
  const dir = def.dirs?.includes(spec.dir as TransDir) ? spec.dir as TransDir : def.dirs?.[0];
  return {
    id: def.id, p: eased, amt: spec.amt ?? 1, soft: spec.soft ?? def.soft ?? 0,
    dir: dir ? DIR_VEC[dir] : DIR_VEC.left, color: rgb3(spec.color ?? def.color ?? '#000000'), from, to,
  };
}

// ----------------------------------------------------------------- helpers
const hash = (x: number) => { const s = Math.sin(x * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };

function rgb3(hex: string): [number, number, number] { const [r, g, b] = hexToRgb(hex); return [r, g, b]; }

export interface SrcDims { w: number; h: number }

/** Fit rectangle (contain) for a source inside the project canvas. */
export function containSize(sw: number, sh: number, W: number, H: number): [number, number] {
  const s = Math.min(W / sw, H / sh); return [sw * s, sh * s];
}

// ----------------------------------------------------------------- main
export function buildLayers(p: Project, t: number, prov: Provider): GPULayer[] {
  const W = p.w, H = p.h;
  const out: GPULayer[] = [];
  const drawn = new Map<string, GPULayer>();

  for (const c of visibleClips(p, t)) {
    const lt = t - c.start;
    // a transition that mixes both pictures (adjustment layers have no picture of their own, so they just fade)
    const shader = c.trans && c.kind !== 'adjust' ? SHADER_BY_ID[c.trans.type] : undefined;
    const before = shader && (lt < 0 || (shader.lead ?? 1) < 1) ? clipBefore(p, c) : null;
    const span = shader ? transSpan(c, before) : null;
    if (span && lt < -span.pre - 1e-9) continue;
    const def = span && lt < span.post - 1e-9 ? shader : undefined;
    const ltc = clamp(lt, 0, c.dur);
    const v = (key: string) => valueAt(c, key, ltc);

    // ---- source / base geometry ---------------------------------------------
    let kind: GPULayer['kind'] = 'tex';
    let key = 'c:' + c.id; let src: TexImageSource | null = null;
    let tw = W, th = H, bw = W, bh = H;
    let gen: GPULayer['gen'];

    if (c.kind === 'video' || c.kind === 'image') {
      const st = c.kind === 'video' ? Math.max(0, srcTimeAt(c, Math.min(lt, c.dur))) : 0;
      const info = prov.media(c, st); if (!info) continue;
      src = info.src; tw = info.w; th = info.h;
      [bw, bh] = containSize(tw, th, W, H);
    } else if (c.kind === 'text' && c.text) {
      const spec = c.text; const n = textStepCount(spec);
      const after = Math.max(0, lt) - (spec.delay ?? 0), speed = spec.speed ?? 1;
      let step = 0;
      if (spec.mode === 'type') step = after <= 0 ? 0 : Math.min(n, Math.ceil((after / Math.max(0.2, c.dur * 0.7)) * speed * n));
      else if (spec.mode !== 'static') step = after < 0 ? -1 : Math.min(Math.max(0, n - 1), Math.floor((after / Math.max(0.01, c.dur)) * speed * n));
      const r: Raster = rasterText(spec, W, H, step);
      key = r.key; tw = r.canvas.width; th = r.canvas.height; bw = r.w; bh = r.h;
      src = prov.has(key) ? null : r.canvas;
    } else if (c.kind === 'shape' && c.shape) {
      const r = rasterShape(c.shape, W, H);
      key = r.key; tw = r.canvas.width; th = r.canvas.height; bw = r.w; bh = r.h;
      src = prov.has(key) ? null : r.canvas;
    } else if (c.kind === 'gen' && c.gen) {
      if (c.gen.id === 'rec') {
        const r = rasterRec(W, H, Math.floor(Math.max(0, lt) * 2));
        key = r.key; tw = r.canvas.width; th = r.canvas.height; bw = r.w; bh = r.h;
        src = prov.has(key) ? null : r.canvas;
      } else {
        kind = 'gen';
        gen = { id: c.gen.id, p: [v('g.a'), v('g.b'), v('g.c'), v('g.d')], c1: rgb3(c.gen.c1), c2: rgb3(c.gen.c2), seed: c.gen.seed * 0.137, time: Math.max(0, lt) };
      }
    } else if (c.kind === 'adjust') {
      kind = 'adjust';
    } else continue;

    // ---- animation (in / out / transition) -----------------------------------
    let an = neutral();
    if (c.trans && lt < 0 && !def) {
      const spec = SHADER_BY_ID[c.trans.type] ? { ...c.trans, type: 'fade' } : c.trans;
      an = merge(an, kernel(spec, (lt + c.trans.dur) / c.trans.dur));
    }
    if (c.animIn && lt >= 0) an = merge(an, kernel(c.animIn, lt / Math.max(0.05, c.animIn.dur)));
    if (c.animOut) an = merge(an, kernel(c.animOut, (c.dur - lt) / Math.max(0.05, c.animOut.dur)));

    // ---- transform ---------------------------------------------------------------
    let x = v('x') + an.dx, y = v('y') + an.dy;
    let sx = v('sx'), sy = v('sy');
    let rot = v('rot') + an.dr;
    let opacity = v('op') * an.op;
    let scaleMul = an.ds;

    const fxOn = (id: string) => c.fx.find(f => f.id === id && f.on);
    const fv = (id: string, k: string) => valueAt(c, `fx.${id}.${k}`, ltc);

    if (fxOn('shake')) {
      const amt = fv('shake', 'amt'), spd = fv('shake', 'spd'); const tt = lt * spd;
      x += amt * 0.018 * (Math.sin(tt * 37.1) + 0.6 * Math.sin(tt * 61.7 + 1.3));
      y += amt * 0.018 * (Math.sin(tt * 43.3 + 2.1) + 0.6 * Math.sin(tt * 71.9 + 0.4));
      rot += amt * 1.6 * Math.sin(tt * 29.0 + 0.7);
    }
    if (fxOn('beatzoom')) {
      const amt = fv('beatzoom', 'amt'), bpm = fv('beatzoom', 'bpm');
      const ph = (Math.max(0, lt) * bpm) / 60; const k = 1 - (ph - Math.floor(ph));
      scaleMul *= 1 + amt * Math.pow(k, 3);
    }
    if (fxOn('flicker')) {
      const amt = fv('flicker', 'amt'), rate = fv('flicker', 'rate');
      opacity *= 1 - amt * (hash(Math.floor(lt * rate)) > 0.5 ? 1 : 0);
    }
    if (opacity <= 0.0005 && c.kind !== 'adjust') continue;

    const sw = bw * sx * scaleMul, sh = bh * sy * scaleMul;
    const cx = W / 2 + x * W, cy = H / 2 + y * H;

    // ---- uniforms ------------------------------------------------------------------
    const lookA = c.look && LOOK_BY_ID[c.look] ? v('look') : 0;
    const look = c.look ? LOOK_BY_ID[c.look] : undefined;
    const cv = (k: string) => v(k) + (look && lookA ? (look.p[k] ?? 0) * lookA : 0);

    const blur = Math.max(fxOn('blur') ? fv('blur', 'amt') : 0, an.blur);
    const glow = fxOn('glow') ? fv('glow', 'amt') : 0;
    const split = Math.max(fxOn('rgbsplit') ? fv('rgbsplit', 'amt') : 0, an.split);
    const glitch = Math.max(fxOn('glitch') ? fv('glitch', 'amt') : 0, an.glitch);
    const minSide = Math.min(Math.abs(sw), Math.abs(sh));
    const maxLod = Math.max(0, Math.floor(Math.log2(Math.max(tw, th))) - 1);
    const lod = blur > 0 ? clamp(Math.log2(Math.max(1, (blur * 0.08 * tw) / 4.5)), 0, maxLod) : 0;

    const u: Record<string, UVal> = {
      uTime: Math.max(0, lt), uOpacity: opacity, uLod: lod,
      uCrop: [v('cl'), v('cr'), v('ct'), v('cb')], uCorner: v('rad') * minSide, uFeather: v('feat') * minSide,
      uExp: cv('c.exp'), uCon: cv('c.con'), uSat: cv('c.sat'), uVib: cv('c.vib'), uTmp: cv('c.tmp'), uTnt: cv('c.tnt'),
      uHi: cv('c.hi'), uSh: cv('c.sh'), uHue: cv('c.hue'), uFade: cv('c.fade'),
      uLift: [cv('c.l.r'), cv('c.l.g'), cv('c.l.b'), cv('c.l.m')],
      uGamma: [cv('c.g.r'), cv('c.g.g'), cv('c.g.b'), cv('c.g.m')],
      uGain: [cv('c.n.r'), cv('c.n.g'), cv('c.n.b'), cv('c.n.m')],
      uVig: cv('c.vig'), uVigS: cv('c.vigs') || 0.5, uGrain: cv('c.grain'), uSharp: cv('c.sharp'),
      uBlur: blur, uGlow: glow, uGlowT: glow ? fv('glow', 'thr') : 0.5,
      uSplit: split, uSplitAng: fxOn('rgbsplit') ? fv('rgbsplit', 'ang') : 0,
      uGlitch: glitch, uGlitchSpd: fxOn('glitch') ? fv('glitch', 'spd') : 1,
      uVhs: fxOn('vhs') ? fv('vhs', 'amt') : 0, uVhsSpd: fxOn('vhs') ? fv('vhs', 'spd') : 1,
      uPixel: fxOn('pixelate') ? fv('pixelate', 'size') : 0,
      uMirror: fxOn('mirror') ? Math.round(fv('mirror', 'mode')) : 0,
      uWave: fxOn('wave') ? fv('wave', 'amt') : 0, uWaveF: fxOn('wave') ? fv('wave', 'freq') : 8, uWaveS: fxOn('wave') ? fv('wave', 'spd') : 2,
      uInvert: fxOn('invert') ? fv('invert', 'amt') : 0,
      uChroma: fxOn('chroma') ? 1 : 0,
      uKey: fxOn('chroma') ? [fv('chroma', 'kr'), fv('chroma', 'kg'), fv('chroma', 'kb')] : [0, 1, 0],
      uKeyP: fxOn('chroma') ? [fv('chroma', 'sim'), fv('chroma', 'smooth'), fv('chroma', 'spill')] : [0.3, 0.1, 0.5],
      uWipe: an.wipe, uWipeDir: [an.wx, an.wy], uIris: an.iris, uFlashT: an.flash,
      uLutMix: c.lut ? v('lutMix') : 0,
    };

    let lut: GPULayer['lut'] = null;
    if (c.lut) { const l = prov.lut(c.lut); if (l) lut = { id: c.lut, n: l.n, data: l.data }; }

    let enh: GPULayer['enh'];
    if ((c.kind === 'video' || c.kind === 'image') && fxOn('enhance')) {
      const v: Record<string, number> = {};
      for (const d of ENHANCE) v[d.k] = fv('enhance', d.k);
      if (c.kind !== 'video') v.tmp = 0;
      enh = { v, t: t, dt: 1 / Math.max(1, p.fps) };
    }

    const layer: GPULayer = {
      kind, key, src, w: tw, h: th, cx, cy, sw, sh, rot: (rot * Math.PI) / 180,
      blendMode: kind === 'adjust' ? 0 : BLEND_MODE[c.blend] ?? 0,
      mip: blur > 0 || glow > 0, lut, gen, u, enh,
    };
    if (!def) { out.push(layer); drawn.set(c.id, layer); continue; }

    // take the leaving clip out of the stack and put the mix of the two in its place
    const leaving = before ? drawn.get(before.id) : undefined;
    const at = leaving ? out.indexOf(leaving) : -1;
    const mixed: GPULayer = {
      kind: 'transition', key: 'x:' + c.id, w: W, h: H, cx: W / 2, cy: H / 2, sw: W, sh: H, rot: 0,
      blendMode: layer.blendMode, mip: false, u: plainUniforms(),
      trans: mixSpec(c.trans!, def, lt < 0 ? span!.lead * (1 + lt / span!.pre) : span!.lead + (1 - span!.lead) * (lt / span!.post), at >= 0 ? [leaving!] : [], [layer]),
    };
    if (at >= 0) out.splice(at, 1, mixed); else out.push(mixed);
  }
  return out;
}

/** On-screen box of a visual clip in project pixels (centre, size incl. scale, rotation in degrees) – used by the preview gizmo. */
export function clipBox(p: Project, c: Clip, t: number, mediaDims: (id: string) => { w: number; h: number } | null): { cx: number; cy: number; w: number; h: number; rot: number } | null {
  if (c.kind === 'audio') return null;
  const W = p.w, H = p.h; const lt = clamp(t - c.start, 0, c.dur);
  const v = (k: string) => valueAt(c, k, lt);
  let bw = W, bh = H;
  if (c.kind === 'video' || c.kind === 'image') {
    const d = mediaDims(c.media ?? ''); if (!d || !d.w) return null;
    [bw, bh] = containSize(d.w, d.h, W, H);
  } else if (c.kind === 'text' && c.text) { const r = rasterText(c.text, W, H, textStepCount(c.text)); bw = r.w; bh = r.h; }
  else if (c.kind === 'shape' && c.shape) { const r = rasterShape(c.shape, W, H); bw = r.w; bh = r.h; }
  return { cx: W / 2 + v('x') * W, cy: H / 2 + v('y') * H, w: bw * v('sx'), h: bh * v('sy'), rot: v('rot') };
}
