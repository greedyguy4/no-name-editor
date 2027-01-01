import { VERT_LAYER, VERT_FULL, FRAG_LAYER, FRAG_FAST, FRAG_COPY, FRAG_ENH_NZT, FRAG_ENH_NZR, FRAG_ENH_DEB, FRAG_ENH_DEN, FRAG_ENH_UP, FRAG_ENH_BLUR, FRAG_ENH_DOWN, FRAG_ENH_GAUSS, FRAG_ENH_FIN, genSource } from './shaders';
import { srShaders, FRAG_SR_JOIN } from './sr';
import { SR_MODEL } from './srweights';

export type UVal = number | number[];

/** Quality enhancer settings for one layer: the values of ENHANCE in the catalog by key, plus the clip-local time of this frame.
 *  `ratio` is the size of the decoded picture against the original file (below 1 for preview copies, which carry less noise). */
export interface EnhParams { v: Record<string, number>; t: number; dt: number; ratio?: number }

export interface GPULayer {
  kind: 'tex' | 'gen' | 'adjust';
  key: string;                         // texture cache key ('tex' layers)
  src?: TexImageSource | null;         // provided when the texture needs (re)uploading
  w: number; h: number;                // source pixel size
  cx: number; cy: number;              // centre in canvas px
  sw: number; sh: number;              // size in canvas px (negative = flipped)
  rot: number;                         // radians
  blendMode: number;                   // 0 normal 1 add 2 screen 3 multiply 4 lighten, >=10 shader modes
  mip: boolean;                        // needs mip-maps (blur / glow)
  lut?: { id: string; n: number; data?: Uint8Array } | null;
  gen?: { id: string; p: number[]; c1: number[]; c2: number[]; seed: number; time: number };
  u: Record<string, UVal>;             // uber-shader uniforms
  enh?: EnhParams;                     // run the enhancer on the source before drawing ('tex' layers only)
}

interface Prog { p: WebGLProgram; loc: Map<string, WebGLUniformLocation>; ty: Map<string, number> }
interface Target { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number }
/** Several same-sized float textures written by one pass: the feature maps of one network layer. */
interface Multi { tex: WebGLTexture[]; fbo: WebGLFramebuffer; w: number; h: number; stamp: number }
interface TexEntry { t: WebGLTexture; w: number; h: number; hasMip: boolean; minMip: boolean; stamp: number }
/** Temporal history for one enhanced layer: the last two denoised frames at source size. */
interface EnhState { a: Target; b: Target; idx: number; t: number; w: number; h: number; hasCur: boolean; hasPrev: boolean; stamp: number }

const ZERO = ['uBlur', 'uGlow', 'uSplit', 'uGlitch', 'uVhs', 'uPixel', 'uMirror', 'uWave', 'uInvert', 'uChroma', 'uExp', 'uCon', 'uSat', 'uVib', 'uTmp', 'uTnt',
  'uHi', 'uSh', 'uHue', 'uFade', 'uVig', 'uGrain', 'uSharp', 'uFlashT'];
const ZERO4 = ['uLift', 'uGamma', 'uGain'];
/** True when the layer needs nothing from the effects shader, so the lean shader gives the same picture. */
export function isPlain(L: GPULayer): boolean {
  if (L.blendMode >= 10 || L.lut || L.mip) return false;
  const u = L.u;
  for (const k of ZERO) if (u[k]) return false;
  for (const k of ZERO4) { const a = u[k] as number[] | undefined; if (a && (a[0] || a[1] || a[2] || a[3])) return false; }
  if ((u.uWipe as number) >= 0 || (u.uIris as number) >= 0) return false;
  return true;
}
/** Draft copy of a layer: the heaviest per-pixel effects are switched off. */
function lighten(L: GPULayer): GPULayer {
  if (!L.u.uGlow && !L.u.uSharp && !L.u.uGrain && !L.u.uBlur) return L;
  const u: Record<string, UVal> = { ...L.u, uGlow: 0, uSharp: 0, uGrain: 0, uBlur: 0 };
  return { ...L, u, mip: false };
}

export interface CompositorOpts { float?: boolean; preserve?: boolean }

export class Compositor {
  readonly gl: WebGL2RenderingContext;
  W = 0; H = 0;
  floatOK = false;
  private vao: WebGLVertexArrayObject;
  private uber: Prog; private copy: Prog; private fast: Prog;
  /** Draw statistics of the last frame (used by the diagnostics screen). */
  stats = { layers: 0, fast: 0 };
  /** Draft mode skips the most expensive effects (glow, sharpen, grain); used when the preview can't keep up. */
  draft = false;
  /** Debug: always use the full effects shader (to compare against the fast path). */
  forceFull = false;
  private gens = new Map<string, Prog | null>();
  private acc!: Target; private back!: Target; private genT!: Target;
  private tex = new Map<string, TexEntry>();
  private luts = new Map<string, WebGLTexture>();
  private dummy2d: WebGLTexture; private dummy3d: WebGLTexture;
  private frame = 0;
  private pw = 1; private ph = 1;
  private wantFloat: boolean;
  private enhP: Record<'nzt' | 'nzr' | 'deb' | 'den' | 'up' | 'blur' | 'down' | 'gauss' | 'fin', Prog> | null = null;
  private enhFailed = false;
  private srP: { p: Prog; inputs: number; outputs: number }[] | null = null;
  private srJoin: Prog | null = null;
  private srFailed = false;                      // the network didn't compile here: the ordinary upscaler is used instead
  private srT = new Map<string, Multi>();        // the network's feature maps, by role
  private srStamp = 0;                           // last frame the network ran
  private enhT = new Map<string, Target>();      // scratch targets for the enhance passes, by role
  private enhS = new Map<string, EnhState>();    // temporal history per enhanced layer
  private maxTex = 4096;
  lost = false;

  constructor(readonly canvas: HTMLCanvasElement | OffscreenCanvas, opts: CompositorOpts = {}) {
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: !!opts.preserve, powerPreference: 'high-performance',
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('WebGL2 is not available on this device');
    this.gl = gl;
    this.wantFloat = !!opts.float;
    this.maxTex = (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 4096;
    this.floatOK = !!gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('EXT_color_buffer_half_float');
    gl.getExtension('OES_texture_float_linear');
    canvas.addEventListener?.('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });

    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.uber = this.program(VERT_LAYER, FRAG_LAYER);
    this.copy = this.program(VERT_FULL, FRAG_COPY);
    this.fast = this.program(VERT_LAYER, FRAG_FAST);

    this.dummy2d = this.mkTex2D(1, 1, gl.RGBA8, null);
    this.dummy3d = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_3D, this.dummy3d);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  }

  // ------------------------------------------------------------ gl helpers
  private compile(type: number, src: string): WebGLShader {
    const gl = this.gl; const s = gl.createShader(type)!;
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(s); gl.deleteShader(s);
      throw new Error('Shader compile failed: ' + log);
    }
    return s;
  }
  private program(vs: string, fs: string): Prog {
    const gl = this.gl; const p = gl.createProgram()!;
    gl.attachShader(p, this.compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, this.compile(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Program link failed: ' + gl.getProgramInfoLog(p));
    const loc = new Map<string, WebGLUniformLocation>(); const ty = new Map<string, number>();
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i)!; const name = info.name.replace(/\[0\]$/, '');
      const l = gl.getUniformLocation(p, info.name); if (l) { loc.set(name, l); ty.set(name, info.type); }
    }
    return { p, loc, ty };
  }
  private mkTex2D(w: number, h: number, fmt: number, data: ArrayBufferView | null): WebGLTexture {
    const gl = this.gl; const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    if (data === null && w === 1 && h === 1) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    else gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  private target(w: number, h: number, float: boolean): Target {
    const gl = this.gl;
    const t = this.mkTex2D(w, h, float ? gl.RGBA16F : gl.RGBA8, new Uint8Array(0));
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Framebuffer incomplete');
    return { tex: t, fbo, w, h };
  }
  private freeTarget(t?: Target) { if (!t) return; this.gl.deleteTexture(t.tex); this.gl.deleteFramebuffer(t.fbo); }

  setSize(w: number, h: number) {
    w = Math.max(2, Math.round(w)); h = Math.max(2, Math.round(h));
    if (w === this.W && h === this.H && this.acc) return;
    this.W = w; this.H = h;
    this.canvas.width = w; this.canvas.height = h;
    this.freeTarget(this.acc); this.freeTarget(this.back); this.freeTarget(this.genT);
    const f = this.wantFloat && this.floatOK;
    this.acc = this.target(w, h, f);
    this.back = this.target(w, h, f);
    this.genT = this.target(w, h, false);
  }

  private setU(pr: Prog, name: string, v: UVal) {
    const l = pr.loc.get(name); if (!l) return;
    const gl = this.gl;
    if (typeof v === 'number') {
      if (pr.ty.get(name) === gl.FLOAT) gl.uniform1f(l, v); else gl.uniform1i(l, v | 0); // ints, bools and samplers
    } else if (v.length === 2) gl.uniform2fv(l, v);
    else if (v.length === 3) gl.uniform3fv(l, v);
    else gl.uniform4fv(l, v);
  }

  private setBlend(mode: number) {
    const gl = this.gl;
    if (mode >= 10) { gl.disable(gl.BLEND); return; }
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    switch (mode) {
      case 1: gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE); break;
      case 2: gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); break;
      case 3: gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); break;
      case 4: gl.blendEquationSeparate(gl.MAX, gl.FUNC_ADD); gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); break;
      default: gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
  }

  // ---------------------------------------------------------------- textures
  private getTexture(L: GPULayer): TexEntry | null {
    const gl = this.gl;
    let e = this.tex.get(L.key);
    if (!e) {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      e = { t, w: 0, h: 0, hasMip: false, minMip: false, stamp: this.frame };
      this.tex.set(L.key, e);
    }
    e.stamp = this.frame;
    gl.bindTexture(gl.TEXTURE_2D, e.t);
    if (L.src) {
      // video frames are opaque, so skip the premultiply step for them
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !(typeof HTMLVideoElement !== 'undefined' && L.src instanceof HTMLVideoElement));
      if (e.w !== L.w || e.h !== L.h) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, L.src);
        e.w = L.w; e.h = L.h;
      } else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, L.src);
      e.hasMip = false;
    }
    if (!e.w) return null;
    if (L.mip && !e.hasMip) { gl.generateMipmap(gl.TEXTURE_2D); e.hasMip = true; }
    const wantMip = L.mip && e.hasMip;
    if (wantMip !== e.minMip) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, wantMip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      e.minMip = wantMip;
    }
    return e;
  }

  hasTexture(key: string): boolean { return (this.tex.get(key)?.w ?? 0) > 0; }
  /** Forget every texture (used between independent renders that share one renderer). */
  dropAll() {
    for (const e of this.tex.values()) this.gl.deleteTexture(e.t);
    this.tex.clear();
    for (const k of [...this.enhS.keys()]) this.dropEnh(k);
    for (const t of this.enhT.values()) this.freeTarget(t);
    this.enhT.clear();
  }
  dropTexture(key: string) { const e = this.tex.get(key); if (e) { this.gl.deleteTexture(e.t); this.tex.delete(key); } this.dropEnh(key); }
  private dropEnh(key: string) { const s = this.enhS.get(key); if (s) { this.freeTarget(s.a); this.freeTarget(s.b); this.enhS.delete(key); } }

  private evict() {
    if (this.srStamp && this.srStamp < this.frame - 90) this.dropSr();
    for (const [k, s] of this.enhS) if (s.stamp < this.frame - 90) this.dropEnh(k);
    if (this.tex.size <= 48) return;
    for (const [k, e] of this.tex) if (e.stamp < this.frame - 90) { this.gl.deleteTexture(e.t); this.tex.delete(k); }
  }

  // --------------------------------------------------------- neural upscaler
  private multi(role: string, w: number, h: number, n: number): Multi {
    const gl = this.gl;
    let m = this.srT.get(role);
    if (!m || m.w !== w || m.h !== h || m.tex.length !== n) {
      if (m) this.freeMulti(m);
      const fbo = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      const tex = Array.from({ length: n }, (_, i) => {
        const t = this.mkTex2D(w, h, gl.RGBA16F, new Uint8Array(0));
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
        return t;
      });
      gl.drawBuffers(tex.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Framebuffer incomplete');
      m = { tex, fbo, w, h, stamp: 0 };
      this.srT.set(role, m);
    }
    return m;
  }
  private freeMulti(m: Multi) { for (const t of m.tex) this.gl.deleteTexture(t); this.gl.deleteFramebuffer(m.fbo); }
  private dropSr() {
    for (const m of this.srT.values()) this.freeMulti(m);
    this.srT.clear();
    for (const k of ['sr1', 'sr2']) { this.freeTarget(this.enhT.get(k)); this.enhT.delete(k); }
    this.srStamp = 0;
  }

  /** Doubles a picture with the network. Returns null where it can't run, and the ordinary upscaler takes over. */
  private neural(src: { tex: WebGLTexture; w: number; h: number }, role: 'sr1' | 'sr2', amt: number): { tex: WebGLTexture; w: number; h: number } | null {
    if (this.srFailed) return null;
    const gl = this.gl;
    try {
      const layers = this.srP ??= srShaders(SR_MODEL).layers
        .map(l => ({ p: this.program(VERT_FULL, l.src), inputs: l.inputs, outputs: l.outputs }));
      const join = this.srJoin ??= this.program(VERT_FULL, FRAG_SR_JOIN);
      const { w, h } = src;
      const bindIn = (pr: Prog, names: string[], tex: WebGLTexture[]) =>
        names.forEach((name, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, tex[i]); this.setU(pr, name, i); });
      let feat = [src.tex];
      for (let k = 0; k < layers.length; k++) {
        const L = layers[k];
        const dst = this.multi(`${role}${k === layers.length - 1 ? 'r' : k & 1 ? 'b' : 'a'}`, w, h, L.outputs);
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo); gl.viewport(0, 0, w, h);
        gl.useProgram(L.p.p);
        bindIn(L.p, Array.from({ length: L.inputs }, (_, i) => 'uX' + i), feat);
        this.drawQuad();
        feat = dst.tex;
      }
      const out = this.scratch(role, w * 2, h * 2);
      gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo); gl.viewport(0, 0, out.w, out.h);
      gl.useProgram(join.p);
      bindIn(join, ['uTex', 'uRes'], [src.tex, feat[0]]);
      this.setU(join, 'uAmt', amt);
      this.drawQuad();
      gl.activeTexture(gl.TEXTURE0);
      this.srStamp = this.frame;
      return { tex: out.tex, w: out.w, h: out.h };
    } catch (err) {
      console.error('upscaling network', err);
      this.srFailed = true; this.dropSr(); gl.activeTexture(gl.TEXTURE0);
      return null;
    }
  }

  // ----------------------------------------------------------------- enhance
  private scratch(role: string, w: number, h: number, float = this.wantFloat && this.floatOK): Target {
    let t = this.enhT.get(role);
    if (!t || t.w !== w || t.h !== h) { this.freeTarget(t); t = this.target(w, h, float); this.enhT.set(role, t); }
    return t;
  }

  /**
   * Noise estimate → deblock → noise-guided denoise (+ temporal) → edge-directed upscale → detail
   * pyramid → deband / deblur / sharpen / texture / light / clarity / vibrance / grain, each only when needed. Returns the
   * enhanced picture, or null when nothing has to change. The upscale stops at the size the layer is shown at in this
   * output, so a 4x setting on a small preview costs nothing extra.
   */
  private enhance(L: GPULayer, e: TexEntry): { tex: WebGLTexture; w: number; h: number } | null {
    if (this.enhFailed) return null;
    const gl = this.gl;
    if (!this.enhP) {
      try {
        const mk = (fs: string) => this.program(VERT_FULL, fs);
        this.enhP = {
          nzt: mk(FRAG_ENH_NZT), nzr: mk(FRAG_ENH_NZR), deb: mk(FRAG_ENH_DEB), den: mk(FRAG_ENH_DEN), up: mk(FRAG_ENH_UP),
          blur: mk(FRAG_ENH_BLUR), down: mk(FRAG_ENH_DOWN), gauss: mk(FRAG_ENH_GAUSS), fin: mk(FRAG_ENH_FIN),
        };
      } catch (err) { console.error('enhance shaders', err); this.enhFailed = true; return null; }
    }
    const P = L.enh!; const draft = this.draft;
    const V = P.v, amt = V.amt ?? 1;
    const W0 = e.w, H0 = e.h;
    const S = (x: number) => Math.min(2, Math.max(0, (x || 0) * amt));   // every strength is scaled by the master slider and capped at 2
    const den = S(V.den), tmp = draft ? 0 : S(V.tmp), deb = S(V.deb);
    const det = S(V.det), ban = S(V.ban), dbl = S(V.dbl), vib = S(V.vib), tex = draft ? 0 : S(V.tex);
    const clr = draft ? 0 : S(V.clr), shd = draft ? 0 : S(V.shd), hil = draft ? 0 : S(V.hil), gra = S(V.gra);
    const lev = V.blk > 0.0005 || V.wht < 0.9995 || Math.abs(V.gam) > 0.001;
    const needDen = den > 0.001 || tmp > 0.001;
    const needBase = clr > 0.001 || shd > 0.001 || hil > 0.001;
    const needFin = needBase || lev || det > 0.001 || tex > 0.001 || ban > 0.001 || dbl > 0.001 || vib > 0.001 || gra > 0.001;
    // Layer sizes are in project pixels; the picture is drawn into a canvas that may be smaller (preview) or equal (export).
    const k = this.W / Math.max(1, this.pw);
    const show = Math.max(Math.abs(L.sw) * k / W0, Math.abs(L.sh) * k / H0);
    let s = draft ? 1 : Math.max(1, Math.min(V.scale, show));
    s = Math.max(1, Math.min(s, Math.min(this.maxTex, 8192) / Math.max(W0, H0), Math.sqrt(16_777_216 / (W0 * H0))));
    const up = s > 1.02;
    const ow = up ? Math.round(W0 * s) : W0, oh = up ? Math.round(H0 * s) : H0;
    if (!needDen && deb <= 0.001 && !up && !needFin) return null;

    const f = this.wantFloat && this.floatOK;
    const pr = this.enhP;
    const bind = (t: Target) => { gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo); gl.viewport(0, 0, t.w, t.h); };
    const use = (p: Prog, inputs: [string, WebGLTexture][]) => {
      gl.useProgram(p.p);
      inputs.forEach(([name, tx], i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, tx); this.setU(p, name, i); });
      gl.activeTexture(gl.TEXTURE0);
    };
    gl.disable(gl.BLEND);
    let stage: { tex: WebGLTexture; w: number; h: number } = { tex: e.t, w: W0, h: H0 };

    // Noise level: taken from Auto Enhance (or set by hand) when there is one, otherwise measured on this frame.
    const sigma = V.nlv > 0 ? (V.nlv / 255) * Math.min(1, P.ratio ?? 1) : -1;
    let nz: WebGLTexture = this.dummy2d;
    if (sigma < 0 && (needDen || det > 0.001 || dbl > 0.001 || tex > 0.001 || ban > 0.001)) {
      const tiles = this.scratch('nzt', 32, 18), one = this.scratch('nzr', 1, 1);
      bind(tiles); use(pr.nzt, [['uTex', e.t]]); this.setU(pr.nzt, 'uGrid', [32, 18]); this.drawQuad();
      bind(one); use(pr.nzr, [['uTex', tiles.tex]]); this.drawQuad();
      nz = one.tex;
    }

    if (deb > 0.001) {
      const dst = this.scratch('k', W0, H0);
      bind(dst); use(pr.deb, [['uTex', stage.tex]]); this.setU(pr.deb, 'uDeb', deb); this.drawQuad();
      stage = { tex: dst.tex, w: W0, h: H0 };
    }
    if (needDen) {
      let dst: Target; let prev: Target | null = null;
      if (tmp > 0.001) {
        let st = this.enhS.get(L.key);
        if (!st || st.w !== W0 || st.h !== H0) {
          if (st) this.dropEnh(L.key);
          if (this.enhS.size >= 4) { let old = ''; let os = Infinity; for (const [k, v] of this.enhS) if (v.stamp < os) { os = v.stamp; old = k; } this.dropEnh(old); }
          st = { a: this.target(W0, H0, f), b: this.target(W0, H0, f), idx: 0, t: -1e9, w: W0, h: H0, hasCur: false, hasPrev: false, stamp: this.frame };
          this.enhS.set(L.key, st);
        }
        st.stamp = this.frame;
        const cur = () => (st!.idx === 0 ? st!.a : st!.b), other = () => (st!.idx === 0 ? st!.b : st!.a);
        if (st.hasCur && Math.abs(P.t - st.t) < 1e-6) { dst = cur(); prev = st.hasPrev ? other() : null; }      // same frame again
        else if (st.hasCur && P.t > st.t && P.t - st.t <= P.dt * 2.5) { prev = cur(); st.idx = 1 - st.idx; dst = cur(); st.hasPrev = true; }   // next frame
        else { dst = cur(); prev = null; st.hasPrev = false; }                                                  // seek: start over
        st.t = P.t; st.hasCur = true;
      } else dst = this.scratch('d', W0, H0);
      bind(dst);
      use(pr.den, [['uTex', stage.tex], ['uPrev', prev ? prev.tex : this.dummy2d], ['uNz', nz]]);
      this.setU(pr.den, 'uSigma', sigma); this.setU(pr.den, 'uDen', den); this.setU(pr.den, 'uTmp', tmp);
      this.setU(pr.den, 'uHasPrev', prev ? 1 : 0);
      this.setU(pr.den, 'uR', draft ? 1 : V.nsr >= 1 ? Math.min(4, Math.round(V.nsr)) : 0);              // search radius, 0 = the shader picks
      this.setU(pr.den, 'uSR', draft ? 0 : Math.round(V.tmr));                                          // how far a pixel may have moved between frames
      this.setU(pr.den, 'uDnc', Math.max(0.5, V.dnc)); this.setU(pr.den, 'uDpr', V.dpr); this.setU(pr.den, 'uTgd', V.tgd);
      this.drawQuad();
      stage = { tex: dst.tex, w: W0, h: H0 };
    }
    let grown = 1;                                                      // how much the network already enlarged the picture
    if (up) {
      // From about 1.3x the network doubles the picture, twice for large factors. It needs float textures; without them, or
      // for very large sources, the filter below does the whole job. The filter also takes the network's result to the exact size.
      const ai = Math.min(1.5, Math.max(0, (V.ai ?? 1) * amt));
      const fits = (w: number, h: number) => w * h <= 4_200_000 && 4 * w * h <= 16_777_216 && 2 * Math.max(w, h) <= this.maxTex;
      if (ai > 0.001 && this.floatOK && s >= 1.3 && fits(W0, H0)) {
        const once = this.neural(stage, 'sr1', ai);
        if (once) {
          stage = once; grown = 2;
          if (s >= 3 && once.w * once.h <= 2_400_000 && fits(once.w, once.h)) {
            const twice = this.neural(once, 'sr2', ai);
            if (twice) { stage = twice; grown = 4; }
          }
        }
        gl.disable(gl.BLEND);
      }
      if (stage.w !== ow || stage.h !== oh) {
        const dst = this.scratch('u', ow, oh);
        bind(dst); use(pr.up, [['uTex', stage.tex]]);
        this.setU(pr.up, 'uSrc', [stage.w, stage.h]); this.setU(pr.up, 'uOut', [ow, oh]); this.setU(pr.up, 'uUps', ow > stage.w ? V.ups : 0);
        this.drawQuad();
        stage = { tex: dst.tex, w: ow, h: oh };
      }
    }
    if (needFin) {
      let base: WebGLTexture = this.dummy2d;
      if (needBase) {
        // A smooth copy at a quarter of the size: the picture's large-scale light, which light recovery and clarity work against.
        const qw = Math.max(2, Math.ceil(stage.w / 4)), qh = Math.max(2, Math.ceil(stage.h / 4));
        const q0 = this.scratch('q0', qw, qh), q1 = this.scratch('q1', qw, qh);
        bind(q0); use(pr.down, [['uTex', stage.tex]]); this.drawQuad();
        const sig = Math.max(1.5, Math.min(8, 0.016 * Math.min(qw, qh) * (0.4 + 1.2 * V.clz)));
        const rad = Math.min(24, Math.ceil(sig * 3));
        bind(q1); use(pr.gauss, [['uTex', q0.tex]]); this.setU(pr.gauss, 'uSig', sig); this.setU(pr.gauss, 'uRad', rad);
        this.setU(pr.gauss, 'uDir', [1, 0]); this.drawQuad();
        bind(q0); use(pr.gauss, [['uTex', q1.tex]]); this.setU(pr.gauss, 'uDir', [0, 1]); this.drawQuad();
        base = q0.tex;
      }
      const levels: WebGLTexture[] = [this.dummy2d, this.dummy2d, this.dummy2d];
      if (tex > 0.001) {
        // Detail pyramid. An enlarged picture has no detail at 1 px, and one that ends up smaller than this stage won't show
        // it, so the pyramid is built at that coarser size: what gets emphasised is texture that exists and can be seen.
        const step = Math.max(1, (stage.w / W0 / grown) * 0.7, Math.min(3, stage.w / W0 / Math.max(show, 1e-3)));
        let from = stage.tex;
        for (let i = 0; i < 3; i++) {
          const pw = Math.max(2, Math.round(stage.w / step)), ph = Math.max(2, Math.round(stage.h / step));
          const dst = this.scratch('b' + i, pw, ph, false);   // brightness is packed in two channels: 8-bit is enough
          bind(dst); use(pr.blur, [['uTex', from]]);
          this.setU(pr.blur, 'uOut', [pw, ph]); this.setU(pr.blur, 'uStep', 1 << i); this.setU(pr.blur, 'uFirst', i === 0 ? 1 : 0);
          this.drawQuad();
          from = levels[i] = dst.tex;
        }
      }
      const dst = this.scratch('f', stage.w, stage.h);
      bind(dst);
      use(pr.fin, [['uTex', stage.tex], ['uBase', base], ['uB1', levels[0]], ['uB2', levels[1]], ['uB3', levels[2]], ['uNz', nz]]);
      this.setU(pr.fin, 'uSigma', sigma); this.setU(pr.fin, 'uDen', den); this.setU(pr.fin, 'uTxt', tex); this.setU(pr.fin, 'uUp', Math.max(1, stage.w / W0 / grown));
      this.setU(pr.fin, 'uDet', det); this.setU(pr.fin, 'uBan', ban); this.setU(pr.fin, 'uDbl', dbl);
      this.setU(pr.fin, 'uClr', clr); this.setU(pr.fin, 'uShd', shd); this.setU(pr.fin, 'uHil', hil);
      this.setU(pr.fin, 'uVib', vib); this.setU(pr.fin, 'uGra', gra);
      this.setU(pr.fin, 'uShr', V.shr); this.setU(pr.fin, 'uHal', V.hal); this.setU(pr.fin, 'uDbs', V.dbs); this.setU(pr.fin, 'uBlk', V.blk);
      this.setU(pr.fin, 'uWht', V.wht); this.setU(pr.fin, 'uGam', V.gam); this.setU(pr.fin, 'uSkn', V.skn); this.setU(pr.fin, 'uGrs', V.grs);
      this.setU(pr.fin, 'uSeed', Math.round(P.t / Math.max(1e-6, P.dt)) % 997);
      this.drawQuad();
      stage = { tex: dst.tex, w: stage.w, h: stage.h };
    }
    return stage;
  }

  private lutTexture(l: NonNullable<GPULayer['lut']>): WebGLTexture | null {
    const gl = this.gl;
    let t = this.luts.get(l.id);
    if (!t && l.data) {
      t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_3D, t);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, l.n, l.n, l.n, 0, gl.RGBA, gl.UNSIGNED_BYTE, l.data);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      this.luts.set(l.id, t);
    }
    return t ?? null;
  }

  // ------------------------------------------------------------------ passes
  private drawQuad() { this.gl.drawArrays(this.gl.TRIANGLE_STRIP, 0, 4); }

  private snapshotAcc() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.back.fbo);
    gl.viewport(0, 0, this.W, this.H);
    gl.disable(gl.BLEND);
    gl.useProgram(this.copy.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.acc.tex);
    this.setU(this.copy, 'uTex', 0); this.setU(this.copy, 'uDither', 0);
    this.drawQuad();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.acc.fbo);
  }

  private genProgram(id: string): Prog | null {
    if (this.gens.has(id)) return this.gens.get(id)!;
    let pr: Prog | null = null;
    const src = genSource(id);
    if (src) { try { pr = this.program(VERT_FULL, src); } catch (e) { console.error('generator', id, e); } }
    this.gens.set(id, pr);
    return pr;
  }

  private renderGen(L: GPULayer): WebGLTexture | null {
    const g = L.gen; if (!g) return null;
    const pr = this.genProgram(g.id); if (!pr) return null;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.genT.fbo);
    gl.viewport(0, 0, this.W, this.H);
    gl.disable(gl.BLEND);
    gl.useProgram(pr.p);
    this.setU(pr, 'uRes', [this.W, this.H]); this.setU(pr, 'uTime', g.time);
    this.setU(pr, 'uP', g.p); this.setU(pr, 'uC1', g.c1); this.setU(pr, 'uC2', g.c2); this.setU(pr, 'uSeed', g.seed);
    this.drawQuad();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.acc.fbo);
    return this.genT.tex;
  }

  private drawLayer(L: GPULayer) {
    const gl = this.gl;
    const needsBack = L.kind === 'adjust' || L.blendMode >= 10;
    if (needsBack) this.snapshotAcc();

    let srcTex: WebGLTexture | null = null;
    let tw = L.w, th = L.h, flip = 0;
    if (L.kind === 'gen') { srcTex = this.renderGen(L); tw = this.W; th = this.H; }
    else if (L.kind === 'adjust') { srcTex = this.back.tex; tw = this.W; th = this.H; flip = 1; }
    else {
      const e = this.getTexture(L); srcTex = e?.t ?? null;
      if (e && L.enh) { const r = this.enhance(L, e); if (r) { srcTex = r.tex; tw = r.w; th = r.h; } }
    }
    if (!srcTex) return;

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.acc.fbo);
    gl.viewport(0, 0, this.W, this.H);
    if (!this.forceFull && L.kind !== 'adjust' && isPlain(L)) { this.drawFast(L, srcTex, tw, th); return; }
    const pr = this.uber;
    gl.useProgram(pr.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, needsBack ? this.back.tex : this.dummy2d);
    let lutOn = 0;
    gl.activeTexture(gl.TEXTURE2);
    const lt = L.lut ? this.lutTexture(L.lut) : null;
    if (lt && L.lut) { gl.bindTexture(gl.TEXTURE_3D, lt); lutOn = 1; this.setU(pr, 'uLutN', L.lut.n); }
    else gl.bindTexture(gl.TEXTURE_3D, this.dummy3d);

    this.setU(pr, 'uTex', 0); this.setU(pr, 'uBack', 1); this.setU(pr, 'uLut', 2);
    this.setU(pr, 'uRes', [this.pw, this.ph]); this.setU(pr, 'uFbo', [this.W, this.H]);
    this.setU(pr, 'uCenter', [L.cx, L.cy]); this.setU(pr, 'uSize', [L.sw, L.sh]); this.setU(pr, 'uRot', L.rot);
    this.setU(pr, 'uTexSize', [tw, th]);
    this.setU(pr, 'uBlendMode', L.blendMode); this.setU(pr, 'uFlipSrc', flip); this.setU(pr, 'uHasLut', lutOn);
    for (const k in L.u) this.setU(pr, k, L.u[k]);
    this.setBlend(L.blendMode);
    this.drawQuad();
  }

  private drawFast(L: GPULayer, srcTex: WebGLTexture, _tw: number, _th: number) {
    const gl = this.gl; const pr = this.fast;
    this.stats.fast++;
    gl.useProgram(pr.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, srcTex);
    this.setU(pr, 'uTex', 0);
    this.setU(pr, 'uRes', [this.pw, this.ph]);
    this.setU(pr, 'uCenter', [L.cx, L.cy]); this.setU(pr, 'uSize', [L.sw, L.sh]); this.setU(pr, 'uRot', L.rot);
    this.setU(pr, 'uOpacity', L.u.uOpacity as number); this.setU(pr, 'uCrop', L.u.uCrop);
    this.setU(pr, 'uCorner', L.u.uCorner); this.setU(pr, 'uFeather', L.u.uFeather);
    this.setBlend(L.blendMode);
    this.drawQuad();
  }

  /** Composite `layers` (bottom → top) onto a background colour and present to the canvas. */
  render(layers: GPULayer[], bg: [number, number, number], projW = this.W, projH = this.H) {
    const gl = this.gl;
    this.frame++; this.pw = projW; this.ph = projH;
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.acc.fbo);
    gl.viewport(0, 0, this.W, this.H);
    gl.disable(gl.BLEND);
    gl.clearColor(bg[0], bg[1], bg[2], 1); gl.clear(gl.COLOR_BUFFER_BIT);
    this.stats.layers = layers.length; this.stats.fast = 0;
    for (const L of layers) this.drawLayer(this.draft ? lighten(L) : L);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.W, this.H);
    gl.disable(gl.BLEND);
    gl.useProgram(this.copy.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.acc.tex);
    this.setU(this.copy, 'uTex', 0); this.setU(this.copy, 'uDither', this.floatOK && this.wantFloat ? 1 : 0.5);
    this.drawQuad();
    this.evict();
  }

  dispose() {
    const gl = this.gl;
    for (const e of this.tex.values()) gl.deleteTexture(e.t);
    for (const t of this.luts.values()) gl.deleteTexture(t);
    this.tex.clear(); this.luts.clear();
    this.freeTarget(this.acc); this.freeTarget(this.back); this.freeTarget(this.genT);
    for (const k of [...this.enhS.keys()]) this.dropEnh(k);
    for (const t of this.enhT.values()) this.freeTarget(t);
    this.enhT.clear();
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
