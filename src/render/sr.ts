// The neural upscaler: a small convolutional network that doubles the picture, run as ordinary WebGL 2 fragment passes so
// it works the same in WebView2 (Windows, Direct3D), WebKitGTK (Linux) and the Android System WebView.
//
// It works on brightness only. Each pass computes four feature maps of one 3x3 layer into one texture; a layer takes
// channels / 4 passes. One output per pass is deliberate: writing several at once (multiple render targets) came out with
// the outputs swapped on Android's emulator GPU layer, which silently scrambles the network.
// The last layer gives, for every source pixel, the corrections for the four pixels it turns into; they are added to a
// bicubic (Catmull-Rom) enlargement of the colour picture.
//
// The weights are written into the shader source as constants: a layer has more of them than a phone GPU is guaranteed to
// hold as uniforms. There are no loops in the layer passes, so no compiler has anything to unroll.

export interface SrModel { channels: number; middle: number; data: string }

export interface SrShaders {
  /** Per layer, in order: one fragment shader for each four channels it produces. Its inputs are samplers uX0.. */
  layers: { passes: string[]; inputs: number }[];
}

const num = (x: number) => x.toExponential(6);
const vec4 = (v: ArrayLike<number>, at: number) => `vec4(${num(v[at])},${num(v[at + 1])},${num(v[at + 2])},${num(v[at + 3])})`;

function decode(data: string): Float32Array {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

/**
 * Source of one pass: output channels o*4 .. o*4+3 of a layer. `w` is [out][in][3][3], `b` the bias per output channel and
 * `a` the slope each channel keeps for negative values (absent in the last layer). With one input channel the layer reads
 * brightness from the picture itself.
 */
function passShader(w: Float32Array, b: Float32Array, a: Float32Array | null, inCh: number, o: number) {
  const first = inCh === 1;
  const inputs = first ? 1 : inCh / 4;
  const at = (out: number, i: number, ky: number, kx: number) => w[((out * inCh + i) * 3 + ky) * 3 + kx];
  const s: string[] = ['#version 300 es', 'precision highp float;', 'precision highp int;'];
  for (let i = 0; i < inputs; i++) s.push(`uniform highp sampler2D uX${i};`);
  s.push('out vec4 oF;', 'void main(){', '  ivec2 p = ivec2(gl_FragCoord.xy), m = textureSize(uX0, 0) - 1, q;', `  vec4 r = ${vec4(b, o * 4)};`);
  for (let ky = 0; ky < 3; ky++) for (let kx = 0; kx < 3; kx++) {
    s.push(`  q = clamp(p + ivec2(${kx - 1}, ${ky - 1}), ivec2(0), m);`);
    if (first) {
      const v = [0, 1, 2, 3].map(c => num(at(o * 4 + c, 0, ky, kx))).join(',');
      s.push(`  r += vec4(${v})*(dot(texelFetch(uX0, q, 0).rgb, vec3(0.299, 0.587, 0.114)) - 0.5);`);
      continue;
    }
    for (let i = 0; i < inputs; i++) {
      const mat: string[] = [];                                             // a mat4 is filled column by column: input first
      for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) mat.push(num(at(o * 4 + row, i * 4 + c, ky, kx)));
      s.push(`  r += mat4(${mat.join(',')})*texelFetch(uX${i}, q, 0);`);
    }
  }
  s.push(a ? `  oF = max(r, 0.0) + ${vec4(a, o * 4)}*min(r, 0.0);` : '  oF = r;', '}');
  return s.join('\n');
}

export function srShaders(model: SrModel): SrShaders {
  const data = decode(model.data);
  const C = model.channels;
  let off = 0;
  const take = (n: number) => data.subarray(off, (off += n));
  const layers: SrShaders['layers'] = [];
  for (let k = 0; k < model.middle + 2; k++) {
    const inCh = k === 0 ? 1 : C, outCh = k === model.middle + 1 ? 4 : C;
    const w = take(outCh * inCh * 9), b = take(outCh), a = k === model.middle + 1 ? null : take(outCh);
    layers.push({ inputs: inCh === 1 ? 1 : inCh / 4, passes: Array.from({ length: outCh / 4 }, (_, o) => passShader(w, b, a, inCh, o)) });
  }
  if (off !== data.length) throw new Error('Upscaler weights do not match the network');
  return { layers };
}

/**
 * Last pass: the colour picture enlarged 2x with Catmull-Rom (the same weights the network was trained against) plus the
 * brightness correction the network found for each of the four new pixels.
 */
export const FRAG_SR_JOIN = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D uTex; uniform highp sampler2D uRes; uniform float uAmt;
out vec4 oCol;
const vec4 WE = vec4(-0.0234375, 0.2265625, 0.8671875, -0.0703125);   // taps -2..+1: the pixel a quarter before the centre
const vec4 WO = vec4(-0.0703125, 0.8671875, 0.2265625, -0.0234375);   // taps -1..+2: the pixel a quarter after it
void main(){
  ivec2 o = ivec2(gl_FragCoord.xy), i = o / 2, k = o - i*2, m = textureSize(uTex, 0) - 1;
  vec4 wx = k.x == 0 ? WE : WO, wy = k.y == 0 ? WE : WO;
  ivec2 b = i - ivec2(2 - k.x, 2 - k.y);
  vec4 acc = vec4(0.0);
  for (int y = 0; y < 4; y++) {
    vec4 row = vec4(0.0);
    for (int x = 0; x < 4; x++) row += texelFetch(uTex, clamp(b + ivec2(x, y), ivec2(0), m), 0)*wx[x];
    acc += row*wy[y];
  }
  float d = texelFetch(uRes, i, 0)[k.x + 2*k.y];
  oCol = vec4(clamp(acc.rgb + d*uAmt, 0.0, 1.0), clamp(acc.a, 0.0, 1.0));
}`;
