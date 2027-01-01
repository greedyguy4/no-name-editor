// Runs the real enhancer on generated test pictures inside whatever web view loads this page, and posts what happened back
// to serve.mjs: shader compile errors, GL errors, timings, and how close the result is to the reference outputs. Used to
// check Windows (Edge / WebView2, Direct3D), Linux (WebKitGTK) and Android (System WebView). See README.md.
import { Compositor, type GPULayer } from '../../src/render/compositor';
import { enhanceValues } from '../../src/core/catalog';
import { FRAG_ENH_UP, VERT_FULL } from '../../src/render/shaders';

const errors: string[] = [];
for (const kind of ['error', 'warn'] as const) {
  const orig = console[kind].bind(console);
  console[kind] = (...a: unknown[]) => { errors.push(a.map(String).join(' ').slice(0, 2000)); orig(...a); };
}

// ---- test pictures: plain arithmetic, so every platform starts from the same pixels
function rng(seed: number) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const SIZE = 128;
function scene(): Float32Array {                        // SIZE x SIZE x 3: gratings, speckle texture, rings, hard edges
  const r = rng(7);
  const grid = Array.from({ length: 45 * 45 }, () => r());
  const speck = (x: number, y: number) => {
    const gx = x / 3, gy = y / 3, ix = Math.floor(gx), iy = Math.floor(gy), fx = gx - ix, fy = gy - iy;
    const g = (i: number, j: number) => grid[j * 45 + i];
    return (g(ix, iy) * (1 - fx) + g(ix + 1, iy) * fx) * (1 - fy) + (g(ix, iy + 1) * (1 - fx) + g(ix + 1, iy + 1) * fx) * fy;
  };
  const out = new Float32Array(SIZE * SIZE * 3);
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const acc = [0, 0, 0];
    for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
      const u = x + (sx + 0.5) / 4, v = y + (sy + 0.5) / 4;
      let c: number[];
      if (u < 64 && v < 64) { const g = 0.5 + 0.35 * Math.sin((u * 0.9 + v * 0.45) * (0.35 + u / 90)); c = [g * 230, g * 200, g * 160]; }
      else if (v < 64) { const g = speck(u - 64, v); c = [40 + g * 150, 60 + g * 170, 30 + g * 90]; }
      else if (u < 64) { const d = Math.hypot(u - 30, v - 96); const g = d % 11 < 5 ? 0.85 : 0.25; c = [g * 120, g * 160, g * 250]; }
      else { const g = ((u >> 3) + (v >> 3)) & 1 ? 200 : 60; const l = Math.abs((u - v * 1.7) % 23) < 2 ? 70 : 0; c = [g + l, g, g - l * 0.5]; }
      for (let k = 0; k < 3; k++) acc[k] += c[k] / 16;
    }
    out.set(acc, (y * SIZE + x) * 3);
  }
  return out;
}
/** Box-average by `f`, plus noise, as a canvas. */
function picture(src: Float32Array, f: number, noise = 0, seed = 1): HTMLCanvasElement {
  const n = SIZE / f, r = rng(seed);
  const c = document.createElement('canvas'); c.width = n; c.height = n;
  const ctx = c.getContext('2d')!; const img = ctx.createImageData(n, n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const g = noise ? Math.sqrt(-2 * Math.log(r() + 1e-9)) * Math.cos(2 * Math.PI * r()) * noise : 0;
    for (let k = 0; k < 3; k++) {
      let s = 0;
      for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) s += src[((y * f + j) * SIZE + x * f + i) * 3 + k];
      img.data[(y * n + x) * 4 + k] = Math.round(s / (f * f) + g);
    }
    img.data[(y * n + x) * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

const rgb = (c: CanvasImageSource, w: number, h: number) => {
  const k = document.createElement('canvas'); k.width = w; k.height = h;
  const x = k.getContext('2d', { willReadFrequently: true })!; x.drawImage(c, 0, 0);
  return x.getImageData(0, 0, w, h).data;
};
const psnr = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let s = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { const d = a[i + k] - b[i + k]; s += d * d; n++; }
  return 10 * Math.log10(255 * 255 / Math.max(s / n, 1e-9));
};
const image = (url: string) => new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });

interface Case { name: string; lr: number; scale: number; values: Record<string, number> | null; float: boolean; frames?: number; noise?: number; network: boolean; up?: [string, string] }   // up: a temporary change to the resize shader
const CASES: Case[] = [
  { name: 'no-enhancer', lr: 2, scale: 2, values: null, float: true, network: false },          // the web view's own resize: a baseline
  { name: 'network-2x', lr: 2, scale: 2, values: { scale: 2 }, float: true, network: true },
  { name: 'network-4x', lr: 4, scale: 4, values: { scale: 4 }, float: true, network: true },
  { name: 'filter-2x', lr: 2, scale: 2, values: { scale: 2, ai: 0 }, float: true, network: false },
  // temporary: which part of the resize shader does the Android emulator get wrong?
  ...([['up-same', ['void main(){', 'void main(){']],
    ['up-separable', ['if (coh > 0.001){', 'if (false){']],
    ['up-nobranch', ['if (coh > 0.001){', '{']],
    ['up-highp', ['precision highp float;', 'precision highp float; precision highp int; precision highp sampler2D;']],
    ['up-safeatan', ['float th = 0.5*atan(2.0*gxy, gxx - gyy);', 'float th = disc > 1e-9 ? 0.5*atan(2.0*gxy, gxx - gyy) : 0.0;']],
    ['up-noclamp', ['oCol = mix(r, clamp(r, mn, mx), 0.65);', 'oCol = r;']]] as [string, [string, string]][])
    .map(([name, up]): Case => ({ name, lr: 2, scale: 2, values: { scale: 2, ai: 0 }, float: true, network: false, up })),
  { name: 'video-all', lr: 2, scale: 2, values: { scale: 2, den: 0.6, tmp: 0.5, deb: 0.3, ban: 0.2, tex: 0.6, det: 0.2, dbl: 0.15, clr: 0.2, shd: 0.2, hil: 0.2, vib: 0.2, gra: 0.1 }, float: true, frames: 4, noise: 7, network: true },
  { name: 'preview-8bit', lr: 2, scale: 2, values: { scale: 2, den: 0.3, tmp: 0.3, deb: 0.2, ban: 0.1, tex: 0.4, det: 0.2 }, float: false, network: true },
];

async function main() {
  const probe = document.createElement('canvas').getContext('webgl2');
  const info = probe?.getExtension('WEBGL_debug_renderer_info');
  const result: any = {
    ua: navigator.userAgent,
    renderer: probe ? String(probe.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : probe.RENDERER)) : 'no WebGL 2',
    floatTargets: !!probe?.getExtension('EXT_color_buffer_float'),
    cases: [],
  };
  let reference: Record<string, string> = {};
  try { reference = await (await fetch('reference.json')).json(); } catch { /* first run: there is nothing to compare with yet */ }
  const truth = scene();
  const comps = new Map<boolean, Compositor>();
  for (const cs of CASES) {
    const out: any = { name: cs.name, network: cs.network };
    result.cases.push(out);
    errors.length = 0;
    try {
      let comp = comps.get(cs.float);
      if (!comp) comps.set(cs.float, comp = new Compositor(document.createElement('canvas'), { float: cs.float, preserve: true }));
      const n = SIZE / cs.lr, W = n * cs.scale;
      comp.dropAll(); comp.setSize(W, W);
      const gl = comp.gl, px = new Uint8Array(4);
      const times: number[] = [];
      const frames = cs.frames ?? 1;
      for (let f = 0; f < frames + 1; f++) {             // the last round repeats a frame: its time has no compiling in it
        const i = Math.min(f, frames - 1);
        const L: GPULayer = {
          kind: 'tex', key: cs.name, src: picture(truth, cs.lr, cs.noise ?? 0, 11 + i), w: n, h: n, cx: W / 2, cy: W / 2, sw: W, sh: W,
          rot: 0, blendMode: 0, mip: false, u: { uOpacity: 1, uCrop: [0, 0, 0, 0], uCorner: 0, uFeather: 0 },
          enh: cs.values ? { v: enhanceValues(cs.values), t: i / 30, dt: 1 / 30 } : undefined,
        };
        const t0 = performance.now();
        comp.render([L], [0, 0, 0], W, W);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        times.push(Math.round(performance.now() - t0));
        if (cs.up && f === 0) {
          if (!FRAG_ENH_UP.includes(cs.up[0])) throw new Error('nothing to replace');
          const c = comp as any;
          c.enhP.up = c.program(VERT_FULL, FRAG_ENH_UP.replace(cs.up[0], cs.up[1]));
        }
      }
      const pixels = rgb(comp.canvas as HTMLCanvasElement, W, W);
      out.firstFrameMs = times[0]; out.frameMs = times[times.length - 1];
      out.glError = gl.getError();
      out.networkRan = !!(comp as any).srStamp && !(comp as any).srFailed;
      out.enhancerFailed = !!(comp as any).enhFailed;
      out.psnrTruth = +psnr(pixels, rgb(picture(truth, SIZE / W), W, W)).toFixed(2);
      out.png = (comp.canvas as HTMLCanvasElement).toDataURL('image/png');
      if (reference[cs.name]) out.psnrReference = +psnr(pixels, rgb(await image(reference[cs.name]), W, W)).toFixed(2);
      (comp as any).dropSr?.();
      if (cs.up) (comp as any).enhP.up = (comp as any).program(VERT_FULL, FRAG_ENH_UP);
    } catch (e) { out.error = String(e); }
    out.messages = errors.slice(0, 5);
  }
  await fetch('result', { method: 'POST', body: JSON.stringify(result) });
  document.body.textContent = 'done';
}
main().catch(async e => { await fetch('result', { method: 'POST', body: JSON.stringify({ fatal: String(e), messages: errors }) }); });
