import { VERT_LAYER, VERT_FULL, FRAG_LAYER, FRAG_FAST, FRAG_COPY, genSource } from './shaders';

export type UVal = number | number[];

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
}

interface Prog { p: WebGLProgram; loc: Map<string, WebGLUniformLocation>; ty: Map<string, number> }
interface Target { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number }
interface TexEntry { t: WebGLTexture; w: number; h: number; hasMip: boolean; minMip: boolean; stamp: number }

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
  lost = false;

  constructor(readonly canvas: HTMLCanvasElement | OffscreenCanvas, opts: CompositorOpts = {}) {
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: !!opts.preserve, powerPreference: 'high-performance',
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('WebGL2 is not available on this device');
    this.gl = gl;
    this.wantFloat = !!opts.float;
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
  dropAll() { for (const e of this.tex.values()) this.gl.deleteTexture(e.t); this.tex.clear(); }
  dropTexture(key: string) { const e = this.tex.get(key); if (e) { this.gl.deleteTexture(e.t); this.tex.delete(key); } }

  private evict() {
    if (this.tex.size <= 48) return;
    for (const [k, e] of this.tex) if (e.stamp < this.frame - 90) { this.gl.deleteTexture(e.t); this.tex.delete(k); }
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
    else { const e = this.getTexture(L); srcTex = e?.t ?? null; }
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
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
