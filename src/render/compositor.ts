import { VERT_LAYER, VERT_FULL, FRAG_LAYER, FRAG_FAST, FRAG_COPY, FRAG_ENH_DEN, FRAG_ENH_UP, FRAG_ENH_DOWN, FRAG_ENH_GAUSS, FRAG_ENH_FIN, genSource } from './shaders';
import { SHADER_BY_ID, transitionSource } from './transitions';

export type UVal = number | number[];

/** Quality enhancer settings for one layer (see ENHANCE in the catalog). `t` is the clip-local time of this frame. */
/** Quality enhancer settings for one layer: the values of ENHANCE in the catalog by key, plus the clip-local time of this frame. */
export interface EnhParams { v: Record<string, number>; t: number; dt: number }

/** Two pictures mixed by a transition shader (see render/transitions.ts). */
export interface TransitionSpec {
  id: string;
  p: number;                           // eased progress: 0 = the clip leaving, 1 = the clip arriving
  amt: number; soft: number;
  dir: [number, number];
  color: [number, number, number];
  from: GPULayer[]; to: GPULayer[];
}

export interface GPULayer {
  kind: 'tex' | 'gen' | 'adjust' | 'transition';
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
  trans?: TransitionSpec;              // 'transition' layers only
}

/** Effect-shader settings that change nothing. Every uniform is listed because values stay set between draws. */
export const plainUniforms = (): Record<string, UVal> => ({
  uTime: 0, uOpacity: 1, uLod: 0, uCrop: [0, 0, 0, 0], uCorner: 0, uFeather: 0,
  uExp: 0, uCon: 0, uSat: 0, uVib: 0, uTmp: 0, uTnt: 0, uHi: 0, uSh: 0, uHue: 0, uFade: 0,
  uLift: [0, 0, 0, 0], uGamma: [0, 0, 0, 0], uGain: [0, 0, 0, 0], uVig: 0, uVigS: 0.5, uGrain: 0, uSharp: 0,
  uBlur: 0, uGlow: 0, uGlowT: 0.5, uSplit: 0, uSplitAng: 0, uGlitch: 0, uGlitchSpd: 1, uVhs: 0, uVhsSpd: 1,
  uPixel: 0, uMirror: 0, uWave: 0, uWaveF: 8, uWaveS: 2, uInvert: 0, uChroma: 0, uKey: [0, 1, 0], uKeyP: [0.3, 0.1, 0.5],
  uWipe: -1, uWipeDir: [1, 0], uIris: -1, uFlashT: 0, uLutMix: 0,
});

interface Prog { p: WebGLProgram; loc: Map<string, WebGLUniformLocation>; ty: Map<string, number> }
interface Target { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number }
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
  private dest!: Target;                                    // the picture being drawn into right now
  private transP = new Map<string, Prog | null>();
  private transT: { a: Target; b: Target; mix: Target } | null = null;   // made the first time a transition is drawn
  private tex = new Map<string, TexEntry>();
  private luts = new Map<string, WebGLTexture>();
  private dummy2d: WebGLTexture; private dummy3d: WebGLTexture;
  private frame = 0;
  private pw = 1; private ph = 1;
  private wantFloat: boolean;
  private enhP: { den: Prog; up: Prog; down: Prog; gauss: Prog; fin: Prog } | null = null;
  private enhFailed = false;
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
    this.freeTarget(this.acc); this.freeTarget(this.back); this.freeTarget(this.genT); this.dropTransTargets();
    const f = this.wantFloat && this.floatOK;
    this.acc = this.dest = this.target(w, h, f);
    this.back = this.target(w, h, f);
    this.genT = this.target(w, h, false);
  }

  private dropTransTargets() {
    const t = this.transT; if (!t) return;
    this.freeTarget(t.a); this.freeTarget(t.b); this.freeTarget(t.mix); this.transT = null;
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
    for (const [k, s] of this.enhS) if (s.stamp < this.frame - 90) this.dropEnh(k);
    if (this.tex.size <= 48) return;
    for (const [k, e] of this.tex) if (e.stamp < this.frame - 90) { this.gl.deleteTexture(e.t); this.tex.delete(k); }
  }

  // ----------------------------------------------------------------- enhance
  private scratch(role: string, w: number, h: number): Target {
    let t = this.enhT.get(role);
    if (!t || t.w !== w || t.h !== h) { this.freeTarget(t); t = this.target(w, h, this.wantFloat && this.floatOK); this.enhT.set(role, t); }
    return t;
  }

  /**
   * Clean-up (denoise, temporal) → edge-directed upscale → smooth base layer → deband / deblur / sharpen / light / clarity /
   * vibrance / grain, each only when needed. Returns the enhanced picture, or null when nothing has to change. The upscale
   * stops at the size the layer is shown at in this output, so a 4x setting on a small preview costs nothing extra.
   */
  private enhance(L: GPULayer, e: TexEntry): { tex: WebGLTexture; w: number; h: number } | null {
    if (this.enhFailed) return null;
    const gl = this.gl;
    if (!this.enhP) {
      try {
        this.enhP = {
          den: this.program(VERT_FULL, FRAG_ENH_DEN), up: this.program(VERT_FULL, FRAG_ENH_UP), down: this.program(VERT_FULL, FRAG_ENH_DOWN),
          gauss: this.program(VERT_FULL, FRAG_ENH_GAUSS), fin: this.program(VERT_FULL, FRAG_ENH_FIN),
        };
      } catch (err) { console.error('enhance shaders', err); this.enhFailed = true; return null; }
    }
    const P = L.enh!; const draft = this.draft;
    const V = P.v, amt = V.amt ?? 1;
    const W0 = e.w, H0 = e.h;
    const S = (x: number) => Math.min(2, Math.max(0, x * amt));          // every strength is scaled by the master slider and capped at 2
    const den = S(V.den), tmp = draft ? 0 : S(V.tmp), deb = S(V.deb);
    const det = S(V.det), ban = S(V.ban), dbl = S(V.dbl), vib = S(V.vib);
    const clr = draft ? 0 : S(V.clr), shd = draft ? 0 : S(V.shd), hil = draft ? 0 : S(V.hil), gra = S(V.gra);
    const lev = V.blk > 0.0005 || V.wht < 0.9995 || Math.abs(V.gam) > 0.001;
    const needDen = den > 0.001 || tmp > 0.001 || deb > 0.001;
    const needBase = clr > 0.001 || shd > 0.001 || hil > 0.001;
    const needFin = needBase || lev || det > 0.001 || ban > 0.001 || dbl > 0.001 || vib > 0.001 || gra > 0.001;
    // Layer sizes are in project pixels; the picture is drawn into a canvas that may be smaller (preview) or equal (export).
    const k = this.W / Math.max(1, this.pw);
    let s = draft ? 1 : Math.max(1, Math.min(V.scale, Math.max(Math.abs(L.sw) * k / W0, Math.abs(L.sh) * k / H0)));
    s = Math.max(1, Math.min(s, Math.min(this.maxTex, 8192) / Math.max(W0, H0), Math.sqrt(16_777_216 / (W0 * H0))));
    const up = s > 1.02;
    const ow = up ? Math.round(W0 * s) : W0, oh = up ? Math.round(H0 * s) : H0;
    if (!needDen && !up && !needFin) return null;

    const f = this.wantFloat && this.floatOK;
    const pr = this.enhP;
    const bind = (t: Target) => { gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo); gl.viewport(0, 0, t.w, t.h); };
    gl.disable(gl.BLEND);
    let stage: { tex: WebGLTexture; w: number; h: number } = { tex: e.t, w: W0, h: H0 };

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
      gl.useProgram(pr.den.p);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, e.t);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, prev ? prev.tex : this.dummy2d);
      this.setU(pr.den, 'uTex', 0); this.setU(pr.den, 'uPrev', 1);
      this.setU(pr.den, 'uDen', den); this.setU(pr.den, 'uTmp', tmp); this.setU(pr.den, 'uDeb', deb);
      this.setU(pr.den, 'uHasPrev', prev ? 1 : 0);
      this.setU(pr.den, 'uR', draft ? 1 : V.nsr >= 1 ? Math.min(4, Math.round(V.nsr)) : den > 0.55 ? 3 : 2);   // how far to look for matching patches
      this.setU(pr.den, 'uSR', draft ? 0 : Math.round(V.tmr));                                          // how far a pixel may have moved between frames
      this.setU(pr.den, 'uDnc', Math.max(0.5, V.dnc)); this.setU(pr.den, 'uDpr', V.dpr); this.setU(pr.den, 'uTgd', V.tgd);
      this.drawQuad();
      stage = { tex: dst.tex, w: W0, h: H0 };
    }
    if (up) {
      const dst = this.scratch('u', ow, oh);
      bind(dst);
      gl.useProgram(pr.up.p);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, stage.tex);
      this.setU(pr.up, 'uTex', 0); this.setU(pr.up, 'uSrc', [W0, H0]); this.setU(pr.up, 'uOut', [ow, oh]); this.setU(pr.up, 'uUps', V.ups);
      this.drawQuad();
      stage = { tex: dst.tex, w: ow, h: oh };
    }
    if (needFin) {
      let base: WebGLTexture = this.dummy2d;
      if (needBase) {
        // A smooth copy at a quarter of the size: the picture's large-scale light, which light recovery and clarity work against.
        const qw = Math.max(2, Math.ceil(stage.w / 4)), qh = Math.max(2, Math.ceil(stage.h / 4));
        const q0 = this.scratch('q0', qw, qh), q1 = this.scratch('q1', qw, qh);
        bind(q0);
        gl.useProgram(pr.down.p);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, stage.tex);
        this.setU(pr.down, 'uTex', 0);
        this.drawQuad();
        const sig = Math.max(1.5, Math.min(8, 0.016 * Math.min(qw, qh) * (0.4 + 1.2 * V.clz)));
        const rad = Math.min(24, Math.ceil(sig * 3));
        gl.useProgram(pr.gauss.p);
        this.setU(pr.gauss, 'uTex', 0); this.setU(pr.gauss, 'uSig', sig); this.setU(pr.gauss, 'uRad', rad);
        bind(q1); gl.bindTexture(gl.TEXTURE_2D, q0.tex); this.setU(pr.gauss, 'uDir', [1, 0]); this.drawQuad();
        bind(q0); gl.bindTexture(gl.TEXTURE_2D, q1.tex); this.setU(pr.gauss, 'uDir', [0, 1]); this.drawQuad();
        base = q0.tex;
      }
      const dst = this.scratch('f', stage.w, stage.h);
      bind(dst);
      gl.useProgram(pr.fin.p);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, stage.tex);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, base);
      this.setU(pr.fin, 'uTex', 0); this.setU(pr.fin, 'uBase', 1);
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
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.dest.tex);
    this.setU(this.copy, 'uTex', 0); this.setU(this.copy, 'uDither', 0);
    this.drawQuad();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.dest.fbo);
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
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.dest.fbo);
    return this.genT.tex;
  }

  private transProgram(id: string): Prog | null {
    if (this.transP.has(id)) return this.transP.get(id)!;
    let pr: Prog | null = null;
    const def = SHADER_BY_ID[id];
    if (def) { try { pr = this.program(VERT_FULL, transitionSource(def)); } catch (e) { console.error('transition', id, e); } }
    this.transP.set(id, pr);
    return pr;
  }

  /** Draw `layers` on their own, over nothing, so a transition can treat them as one picture. */
  private drawAlone(t: Target, layers: GPULayer[]) {
    const gl = this.gl; const before = this.dest;
    this.dest = t;
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    gl.viewport(0, 0, this.W, this.H);
    gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    for (const L of layers) { const one = { ...L, blendMode: 0 }; this.drawLayer(this.draft ? lighten(one) : one); }
    this.dest = before;
  }

  private drawTransition(L: GPULayer) {
    const T = L.trans; if (!T) return;
    const gl = this.gl;
    if (!this.transT) {
      const f = this.wantFloat && this.floatOK;
      this.transT = { a: this.target(this.W, this.H, f), b: this.target(this.W, this.H, f), mix: this.target(this.W, this.H, f) };
    }
    const { a, b, mix } = this.transT;
    this.drawAlone(a, T.from);
    this.drawAlone(b, T.to);

    const pr = this.transProgram(T.id);
    // the fixed-function blend modes can take the result directly; the others need it as a picture first
    const direct = !!pr && L.blendMode < 10;
    let result = (T.p < 0.5 ? a : b).tex;                  // only used if the shader could not be built
    if (pr) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, (direct ? this.dest : mix).fbo);
      gl.viewport(0, 0, this.W, this.H);
      this.setBlend(direct ? L.blendMode : 0);
      if (!direct) gl.disable(gl.BLEND);
      gl.useProgram(pr.p);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, a.tex);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, b.tex);
      this.setU(pr, 'uA', 0); this.setU(pr, 'uB', 1);
      this.setU(pr, 'res', [this.W, this.H]); this.setU(pr, 'dir', T.dir); this.setU(pr, 'col', T.color);
      this.setU(pr, 'p', T.p); this.setU(pr, 'amt', T.amt); this.setU(pr, 'soft', T.soft);
      this.setU(pr, 'N', this.draft ? 7 : 16);              // samples for the blurred ones
      this.drawQuad();
      result = mix.tex;
    }
    if (!direct) this.drawUber(L, result, this.W, this.H, 1);
  }

  private drawLayer(L: GPULayer) {
    if (L.kind === 'transition') { this.drawTransition(L); return; }
    const gl = this.gl;
    if (L.kind === 'adjust' || L.blendMode >= 10) this.snapshotAcc();

    let srcTex: WebGLTexture | null = null;
    let tw = L.w, th = L.h, flip = 0;
    if (L.kind === 'gen') { srcTex = this.renderGen(L); tw = this.W; th = this.H; }
    else if (L.kind === 'adjust') { srcTex = this.back.tex; tw = this.W; th = this.H; flip = 1; }
    else {
      const e = this.getTexture(L); srcTex = e?.t ?? null;
      if (e && L.enh) { const r = this.enhance(L, e); if (r) { srcTex = r.tex; tw = r.w; th = r.h; } }
    }
    if (!srcTex) return;

    if (!this.forceFull && L.kind !== 'adjust' && isPlain(L)) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.dest.fbo);
      gl.viewport(0, 0, this.W, this.H);
      this.drawFast(L, srcTex, tw, th);
      return;
    }
    this.drawUber(L, srcTex, tw, th, flip);
  }

  /** Draw with the full effects shader. For 'adjust' and shader blend modes the backdrop must already be snapshotted. */
  private drawUber(L: GPULayer, srcTex: WebGLTexture, tw: number, th: number, flip: number) {
    const gl = this.gl;
    const needsBack = L.kind === 'adjust' || L.blendMode >= 10;
    if (L.kind === 'transition' && needsBack) this.snapshotAcc();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.dest.fbo);
    gl.viewport(0, 0, this.W, this.H);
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
    this.dest = this.acc;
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
    this.freeTarget(this.acc); this.freeTarget(this.back); this.freeTarget(this.genT); this.dropTransTargets();
    for (const k of [...this.enhS.keys()]) this.dropEnh(k);
    for (const t of this.enhT.values()) this.freeTarget(t);
    this.enhT.clear();
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
