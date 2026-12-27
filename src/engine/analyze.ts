import { Input, ALL_FORMATS, BlobSource, CanvasSink } from 'mediabunny';
import type { Clip } from '../core/types';
import { store } from '../core/store';
import { mediaRT } from '../media/media';
import { enhanceValues } from '../core/catalog';

// Auto Enhance: look at a handful of frames of a clip, measure what is wrong with them, and turn the measurements into
// settings for the quality enhancer (and, when the clip has no grade yet, a gentle exposure / white-balance correction).
// Everything is plain signal processing on the frames' pixels; nothing leaves the computer.

export interface FrameStats {
  noise: number;      // noise standard deviation of brightness, in 0..255 levels
  blur: number;       // typical width of strong edges in pixels (about 1.5 = crisp, 4+ = soft)
  blocks: number;     // 0..1, how visible the 8x8 compression grid is
  p1: number; p5: number; p50: number; p95: number; p99: number;   // brightness percentiles, 0..1
  dark: number; bright: number;          // share of pixels below 0.12 / above 0.92 brightness
  sat: number;        // mean colour saturation of the coloured pixels, 0..1
  cast: number;       // red-versus-blue balance of the mid-tones, 0 = neutral, + warm, - cool
  tint: number;       // green-versus-magenta balance of the mid-tones
  w: number; h: number;
}
export interface EnhanceReport extends FrameStats { frames: number; srcW: number; srcH: number }

const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// ---- noise ------------------------------------------------------------------------------------------------------------------
// The same measure the renderer takes on the GPU (FRAG_ENH_NZT / NZR): tiles spread over the whole frame, at full size.
const TX = 32, TY = 18, NS = 8;                     // tiles across and down, samples per tile side

/** Brightness at the sample points of every tile, the noise-detecting response there at full size and on 2x2 averages. */
export function sampleTiles(src: CanvasImageSource & { width: number; height: number }) {
  const W = src.width, H = src.height;
  const tw = W / TX, th = H / TY, sp = clamp(Math.floor(Math.min(tw, th) / NS), 2, 6);
  const y = new Float32Array(TX * TY * NS * NS), f = new Float32Array(TX * TY), c = new Float32Array(TX * TY), mean = new Float32Array(TX * TY);
  const rows = Math.min(H, NS * sp + 10);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = rows;
  const g = cv.getContext('2d', { willReadFrequently: true })!;
  const L = new Float32Array(W * rows);
  for (let ty = 0; ty < TY; ty++) {                  // one strip per row of tiles, so big pictures don't need a full-size read
    const top = clamp(Math.floor((ty + 0.5) * th - rows / 2), 0, H - rows);
    g.drawImage(src, 0, top, W, rows, 0, 0, W, rows);
    const d = g.getImageData(0, 0, W, rows).data;
    for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
    for (let tx = 0; tx < TX; tx++) {
      const t = ty * TX + tx; let sf = 0, sc = 0, sm = 0;
      for (let j = 0; j < NS; j++) for (let i = 0; i < NS; i++) {
        const px = clamp(Math.floor((tx + 0.5) * tw + (i - (NS - 1) / 2) * sp), 2, Math.max(2, W - 5));
        const py = clamp(Math.floor((ty + 0.5) * th + (j - (NS - 1) / 2) * sp) - top, 2, Math.max(2, rows - 5));
        const at = (x: number, yy: number) => L[yy * W + x] ?? 0;
        const avg = (x: number, yy: number) => (at(x, yy) + at(x + 1, yy) + at(x, yy + 1) + at(x + 1, yy + 1)) * 0.25;
        const lap = (v: (x: number, yy: number) => number, s: number) =>
          Math.abs(v(px - s, py - s) - 2 * v(px, py - s) + v(px + s, py - s) - 2 * v(px - s, py) + 4 * v(px, py) - 2 * v(px + s, py) + v(px - s, py + s) - 2 * v(px, py + s) + v(px + s, py + s));
        sf += lap(at, 1); sc += lap(avg, 2);
        const v = at(px, py); y[t * NS * NS + j * NS + i] = v; sm += v;
      }
      const K = Math.sqrt(Math.PI / 2) / 6 / (NS * NS);
      f[t] = sf * K; c[t] = sc * K; mean[t] = sm / (NS * NS);
    }
  }
  return { y, f, c, mean };
}
export type Tiles = ReturnType<typeof sampleTiles>;
const usable = (t: Tiles, i: number) => t.mean[i] >= 9 && t.mean[i] <= 246;        // black bars and clipped areas say nothing

/** Noise from one frame: over the quietest tiles, the part of the fine-scale energy that averaging 2x2 removes. */
export function spatialNoise(t: Tiles): number {
  const ok: number[] = [];
  for (let i = 0; i < t.f.length; i++) if (usable(t, i)) ok.push(i);
  if (!ok.length) return 0;
  ok.sort((a, b) => t.f[a] - t.f[b]);
  const quiet = ok.slice(0, Math.max(1, Math.floor(ok.length * 0.15)));
  let f2 = 0, c2 = 0;
  for (const i of quiet) { f2 += t.f[i] ** 2; c2 += t.c[i] ** 2; }
  return Math.sqrt(Math.max(0, f2 - c2) / quiet.length / 0.75) * 1.2;
}

/** Fine texture can look like noise in a single frame, but texture stays put between frames while noise does not. So with a
 *  neighbouring frame, the still areas put a ceiling on the estimate. Repeated (identical) frames tell us nothing. */
export function frameNoise(a: Tiles, b?: Tiles): number {
  const s = spatialNoise(a);
  if (!b || b.y.length !== a.y.length) return s;
  const diffs: number[] = [];
  for (let i = 0; i < a.f.length; i++) {
    if (!usable(a, i)) continue;
    let d = 0; for (let k = i * NS * NS; k < (i + 1) * NS * NS; k++) d += Math.abs(a.y[k] - b.y[k]);
    diffs.push(d / (NS * NS));
  }
  diffs.sort((x, y) => x - y);
  if (!diffs.length || diffs[diffs.length >> 1] < 0.05) return s;
  const still = diffs[Math.floor(diffs.length * 0.2)] * Math.sqrt(Math.PI / 2) / Math.SQRT2;
  return Math.min(s, Math.max(still * 1.5, s * 0.3));
}

/** Measure one frame. The canvas can be any size; softness and blocking are measured on a 960x540 window at full detail,
 *  noise on tiles spread over the whole picture. */
export function analyzeCanvas(src: CanvasImageSource & { width: number; height: number }): FrameStats & { tiles: Tiles } {
  const fw = src.width, fh = src.height;
  // fine-detail window (noise, softness, blocking need real pixels)
  const cw = Math.min(fw, 960), ch = Math.min(fh, 540);
  const cx = Math.floor((fw - cw) / 2), cy = Math.floor((fh - ch) / 2);
  const c1 = document.createElement('canvas'); c1.width = cw; c1.height = ch;
  const g1 = c1.getContext('2d', { willReadFrequently: true })!;
  g1.drawImage(src, cx, cy, cw, ch, 0, 0, cw, ch);
  const d1 = g1.getImageData(0, 0, cw, ch).data;
  const N = cw * ch;
  const Y = new Float32Array(N);
  for (let i = 0, j = 0; i < N; i++, j += 4) Y[i] = 0.299 * d1[j] + 0.587 * d1[j + 1] + 0.114 * d1[j + 2];

  const tiles = sampleTiles(src);
  const noise = spatialNoise(tiles);

  // ---- softness: width of the strongest edges (distance over which a step changes), measured on a lightly smoothed copy
  const S = new Float32Array(N);
  for (let y = 1; y < ch - 1; y++) for (let x = 1; x < cw - 1; x++) {
    const i = y * cw + x; S[i] = (Y[i - 1] + 2 * Y[i] + Y[i + 1]) * 0.25;
  }
  const widths: number[] = [];
  const probe = (get: (k: number) => number, len: number, gMin: number, stepMin: number) => {
    for (let k = 3; k < len - 3; k++) {
      const g = Math.abs(get(k + 1) - get(k - 1)) * 0.5;
      if (g < gMin || g < Math.abs(get(k) - get(k - 2)) * 0.5 || g <= Math.abs(get(k + 2) - get(k)) * 0.5) continue;   // keep local gradient peaks only
      const up = get(k + 1) > get(k - 1);
      let lo = k, hi = k;
      for (let m = 0; m < 8; m++) { const nx = get(lo - 1); if ((up ? nx < get(lo) : nx > get(lo)) && lo > 1) lo--; else break; }
      for (let m = 0; m < 8; m++) { const nx = get(hi + 1); if ((up ? nx > get(hi) : nx < get(hi)) && hi < len - 2) hi++; else break; }
      const step = Math.abs(get(hi) - get(lo));
      if (step < stepMin) continue;
      widths.push(step / g);
    }
  };
  const stepY = Math.max(1, Math.floor(ch / 90)), stepX = Math.max(1, Math.floor(cw / 160));
  const scan = (gMin: number, stepMin: number) => {
    for (let y = 2; y < ch - 2; y += stepY) probe(k => S[y * cw + k], cw, gMin, stepMin);
    for (let x = 2; x < cw - 2; x += stepX) probe(k => S[k * cw + x], ch, gMin, stepMin);
  };
  scan(14, 40);
  if (widths.length < 40) scan(6, 22);          // blurry or low-contrast pictures have few strong edges: accept weaker ones
  const blur = widths.length >= 12 ? clamp(median(widths) * 0.92, 1, 9) : 2.2;   // without edges to measure, assume ordinary

  // ---- blocking: does the 8 px grid stand out against the rest of the picture?
  const grid = (dir: 'x' | 'y') => {
    const sum = new Float64Array(8), cnt = new Float64Array(8);
    if (dir === 'x') { for (let y = 0; y < ch; y += 2) for (let x = 1; x < cw; x++) { const p = x & 7; sum[p] += Math.abs(Y[y * cw + x] - Y[y * cw + x - 1]); cnt[p]++; } }
    else { for (let y = 1; y < ch; y++) for (let x = 0; x < cw; x += 2) { const p = y & 7; sum[p] += Math.abs(Y[y * cw + x] - Y[(y - 1) * cw + x]); cnt[p]++; } }
    const m = Array.from(sum, (s, i) => s / Math.max(1, cnt[i]));
    const others = m.slice(1);
    const base = median(others);
    return (m[0] - base) / Math.max(base, 2);           // a grid shows as phase 0 above the rest
  };
  const gridScore = Math.max(0, (grid('x') + grid('y')) * 0.5);
  const noiseGate = clamp(1 - noise / 14, 0.3, 1);        // heavy noise swamps the measurement
  const blocks = clamp((gridScore - 0.04) / 0.3, 0, 1) * noiseGate;

  // ---- light and colour from the whole frame at a small size
  const sw = Math.min(fw, 192), sh = Math.max(1, Math.round((fh * sw) / fw));
  const c2 = document.createElement('canvas'); c2.width = sw; c2.height = sh;
  const g2 = c2.getContext('2d', { willReadFrequently: true })!;
  g2.drawImage(src, 0, 0, sw, sh);
  const d2 = g2.getImageData(0, 0, sw, sh).data;
  const hist = new Uint32Array(256); let dark = 0, bright = 0, satSum = 0, satN = 0;
  let mr = 0, mg = 0, mb = 0, mn = 0;
  const M = sw * sh;
  for (let i = 0, j = 0; i < M; i++, j += 4) {
    const r = d2[j], gg = d2[j + 1], b = d2[j + 2];
    const l = 0.299 * r + 0.587 * gg + 0.114 * b;
    hist[Math.min(255, Math.round(l))]++;
    if (l < 30.6) dark++; if (l > 235) bright++;
    const mx = Math.max(r, gg, b), mi = Math.min(r, gg, b);
    if (mx > 40) { satSum += (mx - mi) / mx; satN++; }
    if (l > 50 && l < 205 && (mx - mi) / Math.max(mx, 1) < 0.35) { mr += r; mg += gg; mb += b; mn++; }
  }
  const pct = (q: number) => { let a = 0; const t = q * M; for (let v = 0; v < 256; v++) { a += hist[v]; if (a >= t) return v / 255; } return 1; };
  const cast = mn > M * 0.05 ? clamp(mr / Math.max(mb, 1) - 1, -0.5, 0.5) : 0;
  const tint = mn > M * 0.05 ? clamp(((mr + mb) * 0.5) / Math.max(mg, 1) - 1, -0.5, 0.5) : 0;
  return {
    noise, tiles,
    blur, blocks, p1: pct(0.01), p5: pct(0.05), p50: pct(0.5), p95: pct(0.95), p99: pct(0.99),
    dark: dark / M, bright: bright / M, sat: satN ? satSum / satN : 0, cast, tint, w: cw, h: ch,
  };
}

const merge = (a: FrameStats[], srcW: number, srcH: number): EnhanceReport => {
  const m = (k: keyof FrameStats) => median(a.map(f => f[k] as number));
  return {
    noise: m('noise'), blur: m('blur'), blocks: m('blocks'), p1: m('p1'), p5: m('p5'), p50: m('p50'), p95: m('p95'), p99: m('p99'),
    dark: m('dark'), bright: m('bright'), sat: m('sat'), cast: m('cast'), tint: m('tint'), w: a[0].w, h: a[0].h, frames: a.length, srcW, srcH,
  };
};

/** Sample frames of the part of the media the clip actually shows and measure them. */
export async function analyzeClip(clip: Clip, frames = 5): Promise<EnhanceReport> {
  const rt = clip.media ? mediaRT.get(clip.media) : undefined;
  if (!rt) throw new Error('This clip\'s file is offline, so it can\'t be analysed');
  const stats: FrameStats[] = [];
  if (rt.ref.kind === 'image') {
    if (!rt.bitmap) throw new Error('This picture is not loaded');
    const c = document.createElement('canvas'); c.width = rt.bitmap.width; c.height = rt.bitmap.height;
    c.getContext('2d')!.drawImage(rt.bitmap, 0, 0);
    stats.push(analyzeCanvas(c));
    return merge(stats, rt.ref.w, rt.ref.h);
  }
  const input = new Input({ source: new BlobSource(rt.file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('This file has no video to analyse');
    const first = await track.getFirstTimestamp();
    const spd = Math.max(0.05, store.val(clip, 'spd') || 1);
    const span = Math.max(0.05, Math.min(clip.dur * spd, rt.ref.dur - clip.src));
    const sink = new CanvasSink(track);             // full size: shrinking the picture would hide noise and the block grid
    const ts: number[] = [];
    for (let i = 0; i < frames; i++) {
      const at = Math.max(first, first + Math.min(rt.ref.dur - 0.05, clip.src + ((i + 0.5) * span) / frames));
      ts.push(at, at + 0.043);                      // each sample and the frame after it
    }
    let n = 0, head: (FrameStats & { tiles: Tiles }) | null = null;
    for await (const w of sink.canvasesAtTimestamps(ts)) {
      if (n++ % 2 === 0) { head = w ? analyzeCanvas(w.canvas as HTMLCanvasElement) : null; if (head) stats.push(head); }
      else if (head && w) head.noise = frameNoise(head.tiles, sampleTiles(w.canvas as HTMLCanvasElement));
    }
    if (!stats.length) throw new Error('No frames could be read from this clip');
    return merge(stats, track.displayWidth, track.displayHeight);
  } finally { try { input.dispose(); } catch { /* ignore */ } }
}

export interface EnhancePlan {
  values: Record<string, number>;                          // every enhance setting
  colour: Record<string, number>;                          // changes to the clip's own grade (only when it has none yet)
  notes: string[];                                         // what was found, in plain words
}

/** Turn measurements into settings. `show` is how much larger than the source the clip is displayed (1 = same size). */
export function planEnhance(r: EnhanceReport, opts: { video: boolean; show: number; hasGrade: boolean }): EnhancePlan {
  const notes: string[] = [];
  const p: Record<string, number> = {};
  // noise: the measured level goes into the settings, so the filter removes that much and no more
  const sig = r.noise;
  const noisy = sig >= 1.2;
  p.den = noisy ? clamp(0.3 + sig / 25, 0.35, 0.8) : 0;
  p.nlv = noisy ? Math.min(40, Math.round(sig * 2) / 2) : 0;
  if (sig >= 9) notes.push('heavy noise'); else if (sig >= 4) notes.push('visible noise'); else if (noisy) notes.push('light noise');
  p.tmp = opts.video && noisy ? clamp(0.3 + sig / 30, 0.35, 0.65) : 0;
  // compression
  p.deb = clamp(r.blocks * 1.1, 0, 0.85);
  p.ban = clamp(0.1 + r.blocks * 0.4, 0.1, 0.45);
  if (r.blocks > 0.5) notes.push('strong compression blocking'); else if (r.blocks > 0.2) notes.push('some compression blocking');
  // resolution
  const up = opts.show >= 1.2 ? Math.min(4, Math.ceil(opts.show * 4 - 0.05) / 4) : 1;
  p.scale = up;
  if (up > 1) notes.push(`shown ${up.toFixed(up % 1 ? 2 : 0)}× larger than the file`);
  // texture and sharpness: soft or enlarged footage gets more help, noisy or blocky footage a gentler hand
  const soft = clamp((r.blur - 1.9) / 2.1, 0, 1);
  p.tex = clamp(0.35 + 0.15 * soft + (up > 1 ? 0.1 : 0) - sig / 60 - r.blocks * 0.2, 0.15, 0.6);
  p.det = clamp(0.06 + 0.12 * soft - sig / 100, 0.02, 0.2);
  p.dbl = clamp(soft * 0.3, 0, 0.3) * (sig < 7 ? 1 : 0.5);
  if (r.blur > 3.2) notes.push('soft focus'); else if (r.blur > 2.4) notes.push('slightly soft');
  // light
  const range = r.p99 - r.p1;
  p.clr = clamp(0.15 + (range < 0.5 ? 0.2 : 0), 0, 0.4);
  p.shd = r.dark > 0.1 ? clamp(r.dark * 2.2, 0.15, 0.7) : r.p50 < 0.3 ? 0.3 : 0.1;
  if (sig > 8) p.shd = Math.min(p.shd, 0.35);                     // lifting shadows also lifts the noise hiding in them
  p.hil = r.bright > 0.03 ? clamp(r.bright * 4, 0.1, 0.6) : 0.05;
  if (r.dark > 0.25) notes.push('deep shadows'); if (r.bright > 0.06) notes.push('bright highlights');
  p.vib = r.sat < 0.22 ? 0.4 : r.sat < 0.35 ? 0.3 : 0.2;
  if (r.sat < 0.15) notes.push('flat colour');
  p.gra = 0;                                                      // texture is kept, so there is no plastic look to hide
  // gentle correction of the clip's own grade, only when nothing has been graded yet
  const colour: Record<string, number> = {};
  if (!opts.hasGrade) {
    if (r.p99 < 0.8 && r.p50 < 0.4) {
      colour['c.exp'] = clamp(Math.log2(0.92 / Math.max(r.p99, 0.05)) * 0.7, 0, sig > 10 ? 0.3 : 0.7);
      p.shd = Math.min(p.shd, 0.3);                                // the exposure lift already opens the shadows
      notes.push('underexposed');
    }
    if (range < 0.65) colour['c.con'] = clamp((0.85 - range) * 0.55, 0, 0.3);
    if (r.sat < 0.15) colour['c.sat'] = 0.1;
    // a cast only counts when it is strong; warm sunsets and tungsten rooms are meant to look that way, so correct only part of it
    if (Math.abs(r.cast) > 0.1) { colour['c.tmp'] = clamp(-r.cast * 0.6, -0.15, 0.15); notes.push(r.cast > 0 ? 'warm colour cast' : 'cool colour cast'); }
    if (Math.abs(r.tint) > 0.1) colour['c.tnt'] = clamp(r.tint * 0.6, -0.15, 0.15);
  }
  if (!notes.length) notes.push('already in good shape; applied a light polish');
  return { values: enhanceValues(p), colour, notes };
}
