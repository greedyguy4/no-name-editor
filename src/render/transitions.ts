// Transitions that work on BOTH pictures at once: the one leaving (A) and the one arriving (B).
// Each one is a small fragment shader of its own, compiled the first time it is used.
//
// To add one: add an entry to SHADER_TRANSITIONS with a `vec4 tx(vec2 uv)` body. uv is 0..1 with (0,0) at the top left.
// p runs 0 -> 1 (it may overshoot with the "Overshoot" and "Springy" easings). At p = 0 the result must be exactly A
// and at p = 1 exactly B, or the cut will jump.
//
// A transition with a `lead` below 1 keeps moving after the cut: p = lead is the cut itself, and from there on A is
// gone (it may sit on the first clip of a track too), so the shader must only use B once p >= lead.

import type { EaseName } from '../core/types';

export type TransDir = 'left' | 'right' | 'up' | 'down' | 'upLeft' | 'upRight' | 'downLeft' | 'downRight' | 'h' | 'v' | 'cw' | 'ccw';

export interface TransDef {
  id: string; name: string; group: string;
  dur: number;                 // default length in seconds
  ease: EaseName;              // default easing
  amt?: string;                // label of the strength slider, when there is something to set
  dirs?: TransDir[];           // directions offered, the first one is the default
  color?: string;              // default colour, for the ones that use a colour
  soft?: number;               // default edge softness (0..1), for the ones with an edge
  lead?: number;               // share of the length that plays before the cut; the rest plays on the arriving clip (default 1: all before)
  glsl: string;
}

export const TRANSITION_GROUPS = ['Basic', 'Slide', 'Camera', 'Wipe', 'Shape', 'Tiles', 'Blur', 'Distort', 'Light', '3D'];

export const DIR_NAMES: Record<TransDir, string> = {
  left: 'Left', right: 'Right', up: 'Up', down: 'Down', upLeft: 'Up left', upRight: 'Up right', downLeft: 'Down left', downRight: 'Down right',
  h: 'Sideways', v: 'Up and down', cw: 'Clockwise', ccw: 'Anticlockwise',
};
const D = Math.SQRT1_2;
/** Screen-space unit vector (x right, y down) handed to the shader as `dir`. */
export const DIR_VEC: Record<TransDir, [number, number]> = {
  left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1], upLeft: [-D, -D], upRight: [D, -D], downLeft: [-D, D], downRight: [D, D],
  h: [1, 0], v: [0, 1], cw: [1, 0], ccw: [-1, 0],
};

const FOUR: TransDir[] = ['left', 'right', 'up', 'down'];
const EIGHT: TransDir[] = ['right', 'left', 'down', 'up', 'downRight', 'downLeft', 'upRight', 'upLeft'];
const HV: TransDir[] = ['h', 'v'];
const LR: TransDir[] = ['left', 'right'];

const PRELUDE = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUV; out vec4 oCol;
uniform sampler2D uA, uB;
uniform vec2 res, dir;
uniform vec3 col;
uniform float p, amt, soft;
uniform int N;
#define PI 3.14159265
#define AR (res.x/res.y)
float sat(float x){ return clamp(x, 0.0, 1.0); }
float bump(float x){ return sin(PI*sat(x)); }
float inBox(vec2 q){ return step(0.0,q.x)*step(q.x,1.0)*step(0.0,q.y)*step(q.y,1.0); }
vec4 A(vec2 q){ return texture(uA, vec2(q.x, 1.0-q.y))*inBox(q); }
vec4 B(vec2 q){ return texture(uB, vec2(q.x, 1.0-q.y))*inBox(q); }
vec2 mirr(vec2 q){ return 1.0 - abs(mod(q, 2.0) - 1.0); }
vec4 Am(vec2 q){ return A(mirr(q)); }
vec4 Bm(vec2 q){ return B(mirr(q)); }
float hash(vec2 q){ vec3 p3 = fract(vec3(q.xyx)*0.1031); p3 += dot(p3, p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
float noise(vec2 q){ vec2 i = floor(q), f = fract(q); f = f*f*(3.0-2.0*f);
  return mix(mix(hash(i), hash(i+vec2(1,0)), f.x), mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), f.x), f.y); }
float fbm(vec2 q){ float v = 0.0, a = 0.5; for (int i = 0; i < 4; i++){ v += a*noise(q); q = q*2.03 + vec2(11.7, 5.3); a *= 0.5; } return v/0.9375; }
vec2 rot2(vec2 v, float a){ float c = cos(a), s = sin(a); return vec2(c*v.x - s*v.y, s*v.x + c*v.y); }
// turn and scale a picture around the middle of the frame, keeping circles round
vec2 spin(vec2 uv, float a, float zoom){ vec2 c = rot2((uv-0.5)*vec2(AR,1.0), a)/zoom; return c/vec2(AR,1.0) + 0.5; }
vec2 scaled(vec2 uv, float zoom){ return (uv-0.5)/zoom + 0.5; }
// position along the direction of travel: 0 on the side things come from, 1 on the side they leave by
float along(vec2 uv){ return dot(uv-0.5, dir)/(abs(dir.x)+abs(dir.y)) + 0.5; }
// add light the way a projector does, without touching empty areas
vec4 lit(vec4 c, vec3 light){ return vec4(c.rgb + clamp(light, 0.0, 1.0)*(c.a - c.rgb), c.a); }
vec4 shade(vec4 c, float k){ return vec4(c.rgb*k, c.a); }
`;

const MAIN = `
void main(){ oCol = tx(vec2(vUV.x, 1.0 - vUV.y)); }
`;

export const transitionSource = (def: TransDef) => PRELUDE + def.glsl + MAIN;

// ------------------------------------------------------------------ shared bodies
const dip = `
vec4 tx(vec2 uv){
  float t = sat(p);
  vec4 a = A(uv), b = B(uv);
  float al = max(a.a, b.a);
  vec4 c = vec4(col*al, al);
  float hold = 0.18*amt;
  float e = 0.5 - hold*0.5;
  if (t < e) return mix(a, c, smoothstep(0.0, 1.0, t/e));
  if (t > 1.0 - e) return mix(c, b, smoothstep(0.0, 1.0, (t - 1.0 + e)/e));
  return c;
}`;

// reveal B inside a shape that grows from the middle; d is the distance measure, far is its largest value on screen
const grow = (d: string, far: string) => `
vec4 tx(vec2 uv){
  float t = sat(p);
  vec2 c = (uv-0.5)*vec2(AR, 1.0);
  float e = 0.002 + soft*0.12;
  float r = mix(-e, ${far} + e, t);
  float m = 1.0 - smoothstep(r - e, r + e, ${d});
  return mix(A(uv), B(uv), m);
}`;

// pinhole camera for the 3D ones: the flat frame at z = 0 lands exactly on the screen
const CAMERA = `
// canonical frame: the 3D maths is written for movement towards the left, other directions are mirrored or turned into it
vec2 canon(vec2 uv){ return dir.x < -0.5 ? uv : dir.x > 0.5 ? vec2(1.0-uv.x, uv.y) : dir.y < -0.5 ? vec2(uv.y, uv.x) : vec2(1.0-uv.y, uv.x); }
vec2 uncanon(vec2 q){ return dir.x < -0.5 ? q : dir.x > 0.5 ? vec2(1.0-q.x, q.y) : dir.y < -0.5 ? vec2(q.y, q.x) : vec2(q.y, 1.0-q.x); }
float car(){ return abs(dir.y) > 0.5 ? 1.0/AR : AR; }
const float CAM = 2.4;
// hit a rectangle that starts at o and spans u and v; returns (u, v, distance) or distance < 0 when missed
vec3 quad(vec2 s, vec3 o, vec3 u, vec3 v){
  vec3 eye = vec3(0.0, 0.0, -CAM), ray = vec3(s, CAM);
  vec3 n = cross(u, v); float den = dot(ray, n);
  if (abs(den) < 1e-5) return vec3(-1.0);
  float k = dot(o - eye, n)/den; if (k <= 0.0) return vec3(-1.0);
  vec3 h = eye + ray*k - o;
  vec2 q = vec2(dot(h, u)/dot(u, u), dot(h, v)/dot(v, v));
  if (q.x < -0.0005 || q.x > 1.0005 || q.y < -0.0005 || q.y > 1.0005) return vec3(-1.0);
  return vec3(clamp(q, 0.0, 1.0), k);
}
`;

// ------------------------------------------------------------------ the ones that keep moving after the cut
const num = (x: number) => x.toFixed(5);
/** A value over time as [seconds from the cut, value] points with straight lines between. Two points at one time make a jump. */
const curve = (name: string, pts: [number, number][]) => `
float ${name}(float s){
${pts.slice(1).map(([t1, v1], i) => { const [t0, v0] = pts[i]; return t1 > t0 ? `  if (s < ${num(t1)}) return mix(${num(v0)}, ${num(v1)}, sat((s - ${num(t0)})/${num(t1 - t0)}));\n` : ''; }).join('')}  return ${num(pts[pts.length - 1][1])};
}`;
const SMEAR = `
// smear along \`ax\` (in frame widths and heights). \`edge\`: leave what is outside the picture empty instead of mirroring it
vec4 take(bool second, bool edge, vec2 q){ return second ? (edge ? B(q) : Bm(q)) : Am(q); }
vec4 smear(bool second, bool edge, vec2 q, vec2 ax){
  if (dot(ax, ax) < 1e-6) return take(second, edge, q);
  int n = N*4;
  float jit = hash(gl_FragCoord.xy);
  vec4 c = vec4(0.0);
  for (int i = 0; i < n; i++) c += take(second, edge, q + ax*((float(i) + jit)/float(n) - 0.5));
  return c/float(n);
}
// brighten like opening the exposure
vec4 expose(vec4 c, float gain, float lift){ return vec4(min(c.rgb*(1.0 + gain) + lift*c.a, vec3(c.a)), c.a); }
`;
/** Their movement is written in seconds, as it runs at the default length; `since()` is the time from the cut. */
const settling = (def: Omit<TransDef, 'glsl' | 'ease'> & { lead: number }, glsl: string): TransDef => ({
  ...def, ease: 'linear',
  glsl: `float since(){ float s = (p - ${num(def.lead)})*${num(def.dur)}; return abs(s) < 1e-4 ? 0.0 : s; }\n` + SMEAR + glsl,
});

const shakeBlur = settling({ id: 'shakeBlur', name: 'Blur shake', group: 'Blur', dur: 0.6, lead: 0.2, amt: 'Blur', dirs: HV },
  curve('streak', [[-0.12, 0], [-0.08, 0.015], [-0.04, 0.048], [0, 0.17], [0.04, 0.17], [0.08, 0.27], [0.12, 0.17], [0.16, 0.14], [0.2, 0.086], [0.24, 0.086], [0.28, 0.064], [0.32, 0.036], [0.36, 0.027], [0.4, 0.014], [0.44, 0]])
  + curve('jolt', [[-0.12, 0], [-0.08, 0.008], [-0.04, 0], [0, -0.01], [0.04, 0.03], [0.08, -0.035], [0.12, -0.065], [0.16, 0.005], [0.2, 0.025], [0.24, -0.01], [0.28, -0.005], [0.32, 0.01], [0.36, 0.008], [0.42, 0]])
  + curve('glow', [[-0.04, 0], [0, 0.04], [0.04, 0.09], [0.16, 0.09], [0.28, 0.04], [0.44, 0]]) + `
vec4 tx(vec2 uv){
  float s = since(), k = sat(amt*4.0);
  vec4 c = smear(s >= 0.0, false, uv - dir*jolt(s)*amt, dir*streak(s)*amt);
  return expose(c, glow(s)*k, 0.0);
}`);

const bounceFlash = settling({ id: 'bounceFlash', name: 'Bounce flash', group: 'Camera', dur: 0.85, lead: 0.1, amt: 'Strength', dirs: ['up', 'down', 'left', 'right'] },
  curve('kick', [[-0.085, 0], [-0.04, 0.012], [0, 0.056], [0.04, -0.09], [0.08, -0.091], [0.12, -0.03], [0.16, 0.027], [0.2, 0.033], [0.24, 0.014], [0.28, -0.009], [0.32, -0.009], [0.36, -0.002], [0.4, 0.007], [0.44, 0.01], [0.48, 0.006], [0.52, 0.006], [0.56, 0.003], [0.6, 0]])
  + curve('push', [[0, 1], [0.08, 1.015], [0.12, 1.022], [0.2, 1.04], [0.36, 1.04], [0.44, 1.022], [0.52, 1.012], [0.6, 1]])
  + curve('streak', [[-0.085, 0], [-0.04, 0.02], [0, 0.087], [0.04, 0.087], [0.08, 0.06], [0.12, 0.025], [0.16, 0.012], [0.24, 0]])
  + curve('gain', [[-0.085, 0], [-0.04, 0.1], [0, 0.3], [0.08, 0.45], [0.16, 0.33], [0.32, 0.31], [0.48, 0.17], [0.6, 0.08], [0.68, 0.03], [0.76, 0]])
  + curve('veil', [[-0.085, 0], [-0.04, 0.03], [0, 0.09], [0.08, 0.05], [0.16, 0.06], [0.32, 0.03], [0.48, 0.01], [0.68, 0]]) + `
vec4 tx(vec2 uv){
  float s = since();
  vec2 q = scaled(uv - dir*kick(s)*amt, 1.0 + (push(s) - 1.0)*amt);
  vec4 c = smear(s >= 0.0, false, q, abs(dir)*streak(s)*amt);
  return expose(c, gain(s)*amt, veil(s)*amt);
}`);

const ringDrop = settling({ id: 'ringDrop', name: 'Ring drop', group: 'Light', dur: 0.8, lead: 0.1, amt: 'Strength', dirs: ['down', 'up', 'right', 'left'] },
  curve('travel', [[-0.08, 0], [-0.04, 0.06], [0, 0.25], [0, -0.55], [0.04, -0.16], [0.08, 0]])
  + curve('zoom', [[0, 1], [0.04, 1], [0.08, 0.94], [0.12, 0.92], [0.16, 0.9], [0.2, 0.9], [0.24, 0.92], [0.28, 0.97], [0.32, 1], [0.36, 1.02], [0.4, 1.03], [0.44, 1.03], [0.52, 1.02], [0.6, 1.01], [0.68, 1]])
  + curve('streak', [[-0.08, 0], [-0.04, 0.08], [0, 0.3], [0, 0.4], [0.04, 0.13], [0.08, 0.02], [0.16, 0.006], [0.24, 0]])
  + curve('gain', [[0.08, 0], [0.12, 0.12], [0.16, 0.2], [0.28, 0.2], [0.36, 0.16], [0.44, 0.12], [0.52, 0.07], [0.6, 0.04], [0.68, 0.02], [0.72, 0]])
  + curve('halo', [[0.04, 0], [0.08, 0.25], [0.12, 0.6], [0.16, 0.66], [0.24, 0.62], [0.32, 0.5], [0.4, 0.36], [0.48, 0.24], [0.56, 0.12], [0.68, 0]]) + `
// one broad ring with soft edges; centre radius and width are in frame widths
float ring(float r, float mid, float wide){ float d = (r - mid)/wide; return exp(-d*d*d*d); }
vec4 tx(vec2 uv){
  float s = since();
  vec2 q = scaled(uv - dir*travel(s)*amt, 1.0 + (zoom(s) - 1.0)*amt);
  vec4 c = smear(s >= 0.0, s >= 0.0 && s < 0.08, q, abs(dir)*streak(s)*amt);
  c = expose(c, gain(s)*amt, gain(s)*amt*0.15);
  float r = length((uv - 0.5)*vec2(1.0, 1.0/AR));
  float light = ring(r, 0.06 + 0.95*s, 0.06) + 0.9*ring(r, 0.49 + 0.45*(s - 0.16), 0.045);
  // a milky white laid over the picture: full on bright areas (where added light would not show), gentler on dark ones
  float bright = smoothstep(0.2, 0.85, dot(c.rgb, vec3(0.299, 0.587, 0.114)));
  return vec4(mix(c.rgb, vec3(0.915, 0.93, 0.94)*c.a, sat(halo(s)*amt*light*mix(0.45, 1.0, bright))), c.a);
}`);

export const SHADER_TRANSITIONS: TransDef[] = [
  shakeBlur, bounceFlash, ringDrop,
  // ------------------------------------------------------------------ Basic
  { id: 'dipBlack', name: 'Dip to black', group: 'Basic', dur: 0.8, ease: 'linear', amt: 'Hold', color: '#000000', glsl: dip },
  { id: 'dipWhite', name: 'Dip to white', group: 'Basic', dur: 0.6, ease: 'linear', amt: 'Hold', color: '#ffffff', glsl: dip },
  { id: 'luma', name: 'Luma fade', group: 'Basic', dur: 0.8, ease: 'linear', soft: 0.5, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  vec4 a = A(uv), b = B(uv);
  float l = dot(b.rgb, vec3(0.299, 0.587, 0.114));
  float s = 0.02 + soft*0.7;
  return mix(a, b, smoothstep(0.0, 1.0, sat((t*(1.0+s) - (1.0-l))/s)));
}` },
  { id: 'grain', name: 'Grain dissolve', group: 'Basic', dur: 0.7, ease: 'linear', amt: 'Grain size', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float n = hash(floor(uv*res/max(1.0, (1.0 + amt*3.0)*res.y/720.0)));
  float s = 0.15;
  return mix(A(uv), B(uv), smoothstep(n - s, n + s, t*(1.0 + 2.0*s) - s));
}` },

  // ------------------------------------------------------------------ Slide
  { id: 'push', name: 'Push', group: 'Slide', dur: 0.6, ease: 'inout', amt: 'Motion blur', dirs: FOUR, glsl: `
vec4 at(vec2 uv, float k){
  return along(uv) < k ? Bm(uv + dir*(1.0 - k)) : Am(uv - dir*k);
}
vec4 tx(vec2 uv){
  float len = amt*0.07*bump(p);
  if (len < 0.001) return at(uv, p);
  vec4 c = vec4(0.0);
  for (int i = 0; i < N; i++) c += at(uv, p + len*(float(i)/float(N-1) - 0.5));
  return c/float(N);
}` },
  { id: 'cover', name: 'Cover', group: 'Slide', dur: 0.6, ease: 'inout', amt: 'Depth', dirs: FOUR, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p), x = along(uv);
  if (x < p) return Bm(uv - dir*(p - 1.0));
  vec4 a = A(scaled(uv, 1.0 - 0.09*amt*t));
  float edge = 1.0 - 0.45*sat(amt)*exp(-(x - p)*14.0)*bump(t);
  return shade(a, (1.0 - 0.35*sat(amt)*t)*edge);
}` },
  { id: 'uncover', name: 'Uncover', group: 'Slide', dur: 0.6, ease: 'inout', amt: 'Depth', dirs: FOUR, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p), x = along(uv);
  if (x >= p) return A(uv - dir*p);
  vec4 b = Bm(scaled(uv, 1.0 + 0.12*amt*(1.0 - t)));
  float edge = 1.0 - 0.45*sat(amt)*exp(-(p - x)*14.0)*bump(t);
  return shade(b, edge);
}` },
  { id: 'splitOpen', name: 'Split open', group: 'Slide', dur: 0.7, ease: 'inout', amt: 'Zoom behind', dirs: HV, glsl: `
vec4 tx(vec2 uv){
  float side = dot(uv, dir) < 0.5 ? -1.0 : 1.0;
  vec2 qa = uv - dir*side*p*0.5;
  float x = dot(qa, dir);
  if (side < 0.0 ? x < 0.5 : x >= 0.5) return A(qa);
  return Bm(scaled(uv, 1.0 + 0.2*amt*(1.0 - sat(p))));
}` },
  { id: 'splitClose', name: 'Split close', group: 'Slide', dur: 0.7, ease: 'inout', amt: 'Depth', dirs: HV, glsl: `
vec4 tx(vec2 uv){
  float side = dot(uv, dir) < 0.5 ? -1.0 : 1.0;
  vec2 qb = uv - dir*side*(1.0 - p)*0.5;
  float x = dot(qb, dir);
  if (side < 0.0 ? x < 0.5 : x >= 0.5) return B(qb);
  float t = sat(p);
  return shade(A(scaled(uv, 1.0 - 0.1*amt*t)), 1.0 - 0.4*sat(amt)*t);
}` },
  { id: 'stretchPush', name: 'Stretch push', group: 'Slide', dur: 0.6, ease: 'inout', amt: 'Stretch', dirs: FOUR, glsl: `
vec4 tx(vec2 uv){
  float x = along(uv);
  float s = 1.0 + 2.2*amt*bump(p);
  if (x < p) return Bm(uv + dir*((1.0 - (p - x)/s) - x));
  return Am(uv + dir*((x - p)/s - x));
}` },

  // ------------------------------------------------------------------ Camera
  { id: 'zoomThrough', name: 'Zoom through', group: 'Camera', dur: 0.6, ease: 'inout', amt: 'Zoom', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float za = 1.0 + 2.6*amt*t*t;
  float zb = 1.0/(1.0 + 0.8*amt*(1.0-t)*(1.0-t));
  float len = 0.22*amt*bump(t);
  float m = smoothstep(0.35, 0.65, t);
  vec4 c = vec4(0.0);
  for (int i = 0; i < N; i++){
    float z = 1.0 + len*(float(i)/float(N-1) - 0.5);
    c += mix(Am(scaled(uv, za*z)), Bm(scaled(uv, zb*z)), m);
  }
  return c/float(N);
}` },
  { id: 'pullBack', name: 'Pull back', group: 'Camera', dur: 0.7, ease: 'inout', amt: 'Zoom', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float za = 1.0/(1.0 + 1.4*amt*t*t);
  float zb = 1.0 + 2.2*amt*(1.0-t)*(1.0-t);
  float len = 0.14*amt*bump(t);
  float m = smoothstep(0.3, 0.7, t);
  vec4 c = vec4(0.0);
  for (int i = 0; i < N; i++){
    float z = 1.0 + len*(float(i)/float(N-1) - 0.5);
    c += mix(Am(scaled(uv, za*z)), Bm(scaled(uv, zb*z)), m);
  }
  return c/float(N);
}` },
  { id: 'crossZoom', name: 'Cross zoom', group: 'Camera', dur: 0.6, ease: 'inout', amt: 'Blur', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float len = 0.5*amt*bump(t);
  float m = smoothstep(0.25, 0.75, t);
  float jit = hash(uv*res);
  vec4 c = vec4(0.0); float sum = 0.0;
  int n = N*2;
  for (int i = 0; i < n; i++){
    float k = (float(i) + jit - 0.5)/float(n);
    float w = 1.0 - 0.6*sat(k);
    vec2 q = uv + (vec2(0.5) - uv)*len*sat(k);
    c += mix(A(q), B(q), m)*w; sum += w;
  }
  return len < 0.001 ? mix(A(uv), B(uv), m) : c/sum;
}` },
  { id: 'camShake', name: 'Camera shake', group: 'Camera', dur: 0.5, ease: 'linear', amt: 'Shake', glsl: `
vec4 pic(vec2 q, float m){ return mix(Am(q), Bm(q), m); }
vec4 tx(vec2 uv){
  float t = sat(p), k = bump(t)*amt;
  float m = smoothstep(0.42, 0.58, t);
  vec2 off = vec2(sin(t*53.0), cos(t*41.0))*0.06*k;
  vec2 q = spin(uv, sin(t*37.0)*0.09*k, 1.0 + 0.12*k) + off;
  vec2 d = vec2(0.012*k*sin(t*29.0), 0.006*k);
  vec4 c = pic(q, m);
  c.r = pic(q + d, m).r;
  c.b = pic(q - d, m).b;
  return c;
}` },
  { id: 'camRoll', name: 'Camera roll', group: 'Camera', dur: 0.8, ease: 'inout', amt: 'Motion blur', dirs: LR, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float a = dir.x*PI*2.0*p;
  float z = 1.0 + 0.35*bump(t);
  float len = 0.5*amt*bump(t);
  float m = smoothstep(0.45, 0.55, t);
  vec4 c = vec4(0.0);
  for (int i = 0; i < N; i++){
    vec2 q = spin(uv, a + len*(float(i)/float(N-1) - 0.5), z);
    c += mix(Am(q), Bm(q), m);
  }
  return c/float(N);
}` },
  { id: 'fastPan', name: 'Fast pan', group: 'Camera', dur: 0.5, ease: 'inout', amt: 'Motion blur', dirs: FOUR, glsl: `
vec4 at(vec2 uv, float k){
  float x = along(uv), w = x - 2.0*k;
  vec2 q = uv + dir*(w - x);
  return w > -0.5 ? Am(q) : Bm(q + dir*2.0);
}
vec4 tx(vec2 uv){
  float len = 0.16*amt*bump(p);
  if (len < 0.001) return at(uv, p);
  float jit = hash(uv*res) - 0.5;
  vec4 c = vec4(0.0);
  int n = N*2;
  for (int i = 0; i < n; i++) c += at(uv, p + len*((float(i) + jit)/float(n-1) - 0.5));
  return c/float(n);
}` },

  // ------------------------------------------------------------------ Wipe
  { id: 'softWipe', name: 'Soft wipe', group: 'Wipe', dur: 0.6, ease: 'inout', dirs: EIGHT, soft: 0.35, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p), e = 0.002 + soft*0.35;
  float m = 1.0 - smoothstep(-e, e, along(uv) - (t*(1.0 + 2.0*e) - e));
  return mix(A(uv), B(uv), m);
}` },
  { id: 'clockWipe', name: 'Clock wipe', group: 'Wipe', dur: 0.8, ease: 'linear', dirs: ['cw', 'ccw'], soft: 0.1, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p), e = 0.002 + soft*0.12;
  vec2 c = (uv-0.5)*vec2(AR, 1.0);
  float x = fract(atan(c.x*dir.x, -c.y)/(2.0*PI));
  float m = 1.0 - smoothstep(-e, e, x - (t*(1.0 + 2.0*e) - e));
  return mix(A(uv), B(uv), m);
}` },
  { id: 'centreWipe', name: 'Centre wipe', group: 'Wipe', dur: 0.6, ease: 'inout', dirs: HV, soft: 0.2, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p), e = 0.002 + soft*0.25;
  float x = abs(dot(uv-0.5, dir))*2.0;
  float m = 1.0 - smoothstep(-e, e, x - (t*(1.0 + 2.0*e) - e));
  return mix(A(uv), B(uv), m);
}` },
  { id: 'paintWipe', name: 'Paint wipe', group: 'Wipe', dur: 0.9, ease: 'inout', amt: 'Roughness', dirs: FOUR, soft: 0.1, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p), e = 0.004 + soft*0.2;
  vec2 g = uv*vec2(AR, 1.0);
  float ragged = (fbm(g*5.0) - 0.5)*0.55*amt + (noise(g*38.0) - 0.5)*0.05*amt;
  float far = 0.31*amt + e;
  float m = 1.0 - smoothstep(-e, e, along(uv) + ragged - (t*(1.0 + 2.0*far) - far));
  return mix(A(uv), B(uv), m);
}` },
  { id: 'colourPanel', name: 'Colour panel', group: 'Wipe', dur: 0.8, ease: 'inout', amt: 'Slant', dirs: FOUR, color: '#ff7a2e', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float cross_ = abs(dir.x) > 0.5 ? uv.y : uv.x;
  float x = along(uv) + (cross_ - 0.5)*0.22*amt;
  float far = 0.115*amt + 0.005;
  float edge = t*(2.0 + 4.0*far) - far;
  if (x < edge - 1.0 - 2.0*far) return B(uv);
  if (x < edge) return vec4(col, 1.0);
  return A(uv);
}` },

  // ------------------------------------------------------------------ Shape
  { id: 'circleClose', name: 'Circle close', group: 'Shape', dur: 0.7, ease: 'inout', soft: 0.05, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p), e = 0.002 + soft*0.12;
  float far = 0.5*length(vec2(AR, 1.0));
  float r = mix(far + e, -e, t);
  float m = 1.0 - smoothstep(r - e, r + e, length((uv-0.5)*vec2(AR, 1.0)));
  return mix(B(uv), A(uv), m);
}` },
  { id: 'diamond', name: 'Diamond', group: 'Shape', dur: 0.7, ease: 'inout', soft: 0.05, glsl: grow('abs(c.x) + abs(c.y)', '0.5*(AR + 1.0)') },
  { id: 'box', name: 'Box', group: 'Shape', dur: 0.6, ease: 'inout', soft: 0.05, glsl: grow('max(abs(c.x)/AR, abs(c.y))', '0.5') },
  { id: 'star', name: 'Star', group: 'Shape', dur: 0.8, ease: 'in', amt: 'Spin', soft: 0.04, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p), e = 0.002 + soft*0.12, ri = 0.46;
  vec2 c = (uv-0.5)*vec2(AR, 1.0);
  float a = atan(c.x, -c.y) + amt*1.6*(1.0 - t);
  float k = abs(mod(a + PI/5.0, 2.0*PI/5.0) - PI/5.0);
  vec2 ed = vec2(ri*cos(PI/5.0) - 1.0, ri*sin(PI/5.0));
  float edge = ed.y/(cos(k)*ed.y - sin(k)*ed.x);
  float size = mix(-e, 0.5*length(vec2(AR, 1.0))/ri + e, t);
  float m = (1.0 - smoothstep(-e, e, length(c)/edge - size))*smoothstep(0.0, 0.03, t);
  return mix(A(uv), B(uv), m);
}` },
  { id: 'heart', name: 'Heart', group: 'Shape', dur: 0.9, ease: 'in', soft: 0.04, glsl: `
float dot2(vec2 v){ return dot(v, v); }
float heartSd(vec2 q){
  q.x = abs(q.x);
  if (q.y + q.x > 1.0) return sqrt(dot2(q - vec2(0.25, 0.75))) - sqrt(2.0)/4.0;
  return sqrt(min(dot2(q - vec2(0.0, 1.0)), dot2(q - 0.5*max(q.x + q.y, 0.0))))*sign(q.x - q.y);
}
vec4 tx(vec2 uv){
  float t = sat(p), e = 0.002 + soft*0.12;
  vec2 c = (uv-0.5)*vec2(AR, -1.0);
  float size = 0.001 + t*0.5*length(vec2(AR, 1.0))/0.36;
  float m = (1.0 - smoothstep(-e, e, heartSd(c/size + vec2(0.0, 0.56))*size))*smoothstep(0.0, 0.03, t);
  return mix(A(uv), B(uv), m);
}` },
  { id: 'plus', name: 'Plus', group: 'Shape', dur: 0.6, ease: 'inout', soft: 0.05, glsl: grow('min(abs(c.x), abs(c.y))', '0.5*min(AR, 1.0)') },

  // ------------------------------------------------------------------ Tiles
  { id: 'checker', name: 'Checkerboard', group: 'Tiles', dur: 0.8, ease: 'linear', amt: 'Squares', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float n = floor(2.0 + 5.0*amt);
  vec2 g = uv*vec2(n, max(1.0, floor(n/AR + 0.5)));
  float odd = mod(floor(g.x) + floor(g.y), 2.0);
  return fract(g.x) < sat(t*1.5 - odd*0.5) ? B(uv) : A(uv);
}` },
  { id: 'blinds', name: 'Blinds', group: 'Tiles', dur: 0.7, ease: 'inout', amt: 'Slats', dirs: HV, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float n = floor(3.0 + 7.0*amt);
  float x = fract(dot(uv, dir)*n*0.999999);
  if (x < t) return shade(B(uv), 1.0 - 0.25*(1.0 - t)*(x/max(t, 0.001)));
  return A(uv);
}` },
  { id: 'blocks', name: 'Random blocks', group: 'Tiles', dur: 0.7, ease: 'linear', amt: 'Blocks', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float n = 3.0 + 9.0*amt;
  float r = hash(floor(uv*vec2(n, n/AR)) + 3.7);
  return mix(A(uv), B(uv), smoothstep(r*0.85, r*0.85 + 0.15, t));
}` },
  { id: 'tileFlip', name: 'Tile flip', group: 'Tiles', dur: 1.0, ease: 'linear', amt: 'Tiles', dirs: HV, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float n = floor(2.0 + 3.0*amt);
  vec2 grid = vec2(n, max(1.0, floor(n/AR + 0.5)));
  vec2 k = floor(min(uv*grid, grid - 0.001)), f = uv*grid - k - 0.5;
  float late = (k.x/grid.x + k.y/grid.y)*0.5;
  float lp = sat((t - late*0.55)/0.45);
  float w = abs(cos(lp*PI));
  vec2 g = f/mix(vec2(1.0), vec2(max(w, 0.001)), dir);
  if (abs(g.x) > 0.5 || abs(g.y) > 0.5) return vec4(0.0);
  vec2 q = (k + g + 0.5)/grid;
  return shade(lp < 0.5 ? A(q) : B(q), 0.4 + 0.6*w);
}` },
  { id: 'pixelate', name: 'Pixelate', group: 'Tiles', dur: 0.7, ease: 'linear', amt: 'Block size', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float cell = 1.0 + bump(t)*bump(t)*amt*70.0*res.y/1080.0;
  vec2 q = cell < 1.01 ? uv : clamp((floor((uv-0.5)*res/cell) + 0.5)*cell/res + 0.5, 0.001, 0.999);
  return mix(A(q), B(q), smoothstep(0.4, 0.6, t));
}` },

  // ------------------------------------------------------------------ Blur
  { id: 'softBlur', name: 'Soft blur', group: 'Blur', dur: 0.8, ease: 'inout', amt: 'Blur', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float r = 0.05*amt*bump(t);
  float m = smoothstep(0.2, 0.8, t);
  if (r < 0.0005) return mix(A(uv), B(uv), m);
  float jit = hash(uv*res)*6.2832;
  vec4 c = vec4(0.0);
  int n = N*3;
  for (int i = 0; i < n; i++){
    float a = float(i)*2.39996 + jit, rr = sqrt((float(i) + 0.5)/float(n))*r;
    vec2 q = uv + vec2(cos(a)/AR, sin(a))*rr;
    c += mix(Am(q), Bm(q), m);
  }
  return c/float(n);
}` },
  { id: 'motionBlur', name: 'Motion blur', group: 'Blur', dur: 0.6, ease: 'inout', amt: 'Blur', dirs: FOUR, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float len = 0.3*amt*bump(t);
  float m = smoothstep(0.3, 0.7, t);
  float jit = hash(uv*res) - 0.5;
  vec4 c = vec4(0.0);
  int n = N*2;
  for (int i = 0; i < n; i++){
    vec2 o = dir*len*((float(i) + jit)/float(n-1) - 0.5);
    c += mix(Am(uv - dir*0.2*p + o), Bm(uv + dir*0.2*(1.0 - p) + o), m);
  }
  return c/float(n);
}` },
  { id: 'spinBlur', name: 'Spin blur', group: 'Blur', dur: 0.7, ease: 'inout', amt: 'Spin', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float len = 0.8*amt*bump(t);
  float m = smoothstep(0.3, 0.7, t);
  float jit = hash(uv*res) - 0.5;
  vec4 c = vec4(0.0);
  int n = N*2;
  for (int i = 0; i < n; i++){
    float o = len*((float(i) + jit)/float(n-1) - 0.5);
    c += mix(Am(spin(uv, 0.6*p + o, 1.0)), Bm(spin(uv, 0.6*(p - 1.0) + o, 1.0)), m);
  }
  return c/float(n);
}` },

  // ------------------------------------------------------------------ Distort
  { id: 'ripple', name: 'Ripple', group: 'Distort', dur: 1.0, ease: 'linear', amt: 'Height', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  vec2 c = (uv-0.5)*vec2(AR, 1.0);
  float d = length(c);
  vec2 off = c/max(d, 0.001)*sin(d*42.0 - t*26.0)*0.035*amt*bump(t);
  vec2 q = uv + off/vec2(AR, 1.0);
  return mix(Am(q), Bm(q), smoothstep(0.25, 0.75, t));
}` },
  { id: 'wave', name: 'Wave', group: 'Distort', dur: 0.8, ease: 'linear', amt: 'Height', dirs: HV, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float other = dir.x > 0.5 ? uv.y : uv.x;
  vec2 q = uv + dir*sin(other*17.0 + t*15.0)*0.07*amt*bump(t);
  return mix(Am(q), Bm(q), smoothstep(0.3, 0.7, t));
}` },
  { id: 'swirl', name: 'Swirl', group: 'Distort', dur: 0.9, ease: 'inout', amt: 'Twist', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  vec2 c = (uv-0.5)*vec2(AR, 1.0);
  float k = sat(1.0 - length(c)/(0.5*length(vec2(AR, 1.0))));
  vec2 q = rot2(c, bump(t)*amt*7.0*k*k)/vec2(AR, 1.0) + 0.5;
  return mix(Am(q), Bm(q), smoothstep(0.35, 0.65, t));
}` },
  { id: 'bulge', name: 'Bulge', group: 'Distort', dur: 0.7, ease: 'inout', amt: 'Bulge', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  vec2 c = (uv-0.5)*vec2(AR, 1.0);
  float k = sat(length(c)/(0.5*length(vec2(AR, 1.0))));
  float s = 1.0 - 0.75*sat(0.9*amt)*bump(t)*(1.0 - k*k);
  vec2 q = c*s/vec2(AR, 1.0) + 0.5;
  return mix(Am(q), Bm(q), smoothstep(0.4, 0.6, t));
}` },
  { id: 'breakup', name: 'Digital break-up', group: 'Distort', dur: 0.5, ease: 'linear', amt: 'Damage', glsl: `
vec4 pick(vec2 q, float useB){ return useB > 0.5 ? Bm(q) : Am(q); }
vec4 tx(vec2 uv){
  float t = sat(p), k = bump(t)*amt;
  float beat = floor(t*13.0);
  float row = floor(uv.y*(9.0 + 14.0*hash(vec2(beat, 1.0))));
  float shift = (hash(vec2(row, beat)) - 0.5)*step(0.55, hash(vec2(row, beat + 7.0)))*0.35*k;
  vec2 cell = floor(uv*vec2(6.0, 14.0));
  float useB = step(hash(cell + beat*0.31), t*1.1 - 0.05);
  vec2 q = uv + vec2(shift, 0.0);
  vec2 d = vec2(0.02*k*(hash(vec2(beat, 3.0)) - 0.3), 0.0);
  vec4 c = pick(q, useB);
  c.r = pick(q + d, useB).r;
  c.b = pick(q - d, useB).b;
  return c;
}` },
  { id: 'liquid', name: 'Liquid', group: 'Distort', dur: 1.0, ease: 'inout', amt: 'Flow', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  vec2 g = uv*vec2(AR, 1.0)*2.6;
  vec2 n = vec2(fbm(g + vec2(t*1.3, 0.0)), fbm(g + vec2(7.3, -t*1.3))) - 0.5;
  float n0 = sat((fbm(g*1.4 + 4.0) - 0.5)*1.8 + 0.5);
  float m = smoothstep(n0 - 0.25, n0 + 0.25, t*1.5 - 0.25);
  return mix(Am(uv + n*0.45*amt*t), Bm(uv - n*0.45*amt*(1.0 - t)), m);
}` },
  { id: 'tvSwitch', name: 'TV switch', group: 'Distort', dur: 0.7, ease: 'linear', amt: 'Flash', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float u = t < 0.5 ? t*2.0 : (1.0 - t)*2.0;
  float sy = mix(1.0, 0.005, smoothstep(0.0, 0.7, u));
  float sx = mix(1.0, 0.001, smoothstep(0.7, 1.0, u));
  vec2 q = (uv - 0.5)/vec2(sx, sy) + 0.5;
  vec4 c = t < 0.5 ? A(q) : B(q);
  return lit(c, vec3(u*u*u*amt));
}` },

  // ------------------------------------------------------------------ Light
  { id: 'lightLeak', name: 'Light leak', group: 'Light', dur: 1.0, ease: 'linear', amt: 'Brightness', dirs: LR, color: '#ff9a3d', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  vec2 g = uv*vec2(AR, 1.0);
  float x = (along(uv) - mix(-0.35, 1.35, t))*AR;
  float y = uv.y - 0.5 + 0.22*sin(t*5.0);
  float blob = exp(-(x*x*2.4 + y*y*1.6)) + 0.6*exp(-((x + 0.35)*(x + 0.35)*6.0 + (y - 0.3)*(y - 0.3)*5.0));
  float k = blob*(0.65 + 0.7*fbm(g*3.0 + t*2.0))*amt*bump(t)*1.5;
  vec4 c = mix(A(uv), B(uv), smoothstep(0.35, 0.65, t));
  return lit(c, col*k + vec3(max(k - 0.8, 0.0)));
}` },
  { id: 'filmBurn', name: 'Film burn', group: 'Light', dur: 1.0, ease: 'linear', amt: 'Glow', color: '#ff5a14', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float n = sat((fbm(uv*vec2(AR, 1.0)*3.2) - 0.5)*1.7 + 0.5);
  float edge = t*1.4 - 0.2;
  vec4 c = mix(A(uv), B(uv), smoothstep(n - 0.03, n + 0.03, edge));
  float ring = exp(-abs(n - edge)*11.0)*bump(t)*amt;
  return lit(c, col*ring*1.5 + vec3(1.0, 0.85, 0.5)*max(ring - 0.55, 0.0)*1.6);
}` },
  { id: 'glare', name: 'Glare sweep', group: 'Light', dur: 0.7, ease: 'inout', amt: 'Width', dirs: LR, color: '#ffffff', glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  float x = along(uv) + (uv.y - 0.5)*0.2*dir.x;
  float at = t*1.6 - 0.3;
  vec4 c = mix(A(uv), B(uv), 1.0 - smoothstep(at - 0.05, at + 0.05, x));
  float w = (x - at)*11.0/(0.35 + amt);
  float bar = exp(-w*w)*smoothstep(0.0, 0.12, t)*smoothstep(1.0, 0.88, t);
  return lit(c, col*bar*1.15);
}` },

  // ------------------------------------------------------------------ 3D
  { id: 'cube', name: 'Cube', group: '3D', dur: 0.9, ease: 'inout', amt: 'Zoom out', dirs: FOUR, glsl: CAMERA + `
vec4 tx(vec2 uv){
  float t = sat(p);
  float W = car(), a = p*PI*0.5, c = cos(a), s = sin(a);
  vec2 sc = (canon(uv) - 0.5)*vec2(W, 1.0);
  vec3 mid = vec3(0.0, 0.0, W*0.5 + 0.7*amt*bump(t));
  vec3 ex = vec3(c, 0.0, -s), ez = vec3(s, 0.0, c), ey = vec3(0.0, 1.0, 0.0);
  vec3 front = quad(sc, mid - ex*W*0.5 - ez*W*0.5 - ey*0.5, ex*W, ey);
  vec3 side  = quad(sc, mid + ex*W*0.5 - ez*W*0.5 - ey*0.5, ez*W, ey);
  bool useSide = side.z > 0.0 && (front.z < 0.0 || side.z < front.z);
  if (useSide) return shade(B(uncanon(side.xy)), 0.45 + 0.55*s);
  if (front.z > 0.0) return shade(A(uncanon(front.xy)), 0.45 + 0.55*c);
  return vec4(0.0);
}` },
  { id: 'cardFlip', name: 'Card flip', group: '3D', dur: 0.8, ease: 'inout', amt: 'Zoom out', dirs: ['left', 'up'], glsl: CAMERA + `
vec4 tx(vec2 uv){
  float t = sat(p);
  float W = car(), a = p*PI, c = cos(a), s = sin(a);
  vec2 sc = (canon(uv) - 0.5)*vec2(W, 1.0);
  vec3 ex = vec3(c, 0.0, s), ey = vec3(0.0, 1.0, 0.0);
  vec3 h = quad(sc, vec3(0.0, 0.0, 0.8*amt*bump(t)) - ex*W*0.5 - ey*0.5, ex*W, ey);
  if (h.z < 0.0) return vec4(0.0);
  vec4 pic = c >= 0.0 ? A(uncanon(h.xy)) : B(uncanon(vec2(1.0 - h.x, h.y)));
  return shade(pic, 0.35 + 0.65*abs(c));
}` },
  { id: 'doors', name: 'Open doors', group: '3D', dur: 0.9, ease: 'inout', amt: 'Zoom behind', dirs: HV, glsl: CAMERA + `
vec4 tx(vec2 uv){
  float t = sat(p);
  bool tall = dir.y > 0.5;
  vec2 q = tall ? uv.yx : uv;
  float W = tall ? 1.0/AR : AR, a = p*PI*0.5, c = cos(a), s = sin(a);
  vec2 sc = (q - 0.5)*vec2(W, 1.0);
  vec3 ey = vec3(0.0, 1.0, 0.0);
  vec3 l = quad(sc, vec3(-W*0.5, -0.5, 0.0), vec3(c, 0.0, -s)*W*0.5, ey);
  vec3 r = quad(sc, vec3(W*0.5, -0.5, 0.0), vec3(-c, 0.0, -s)*W*0.5, ey);
  vec2 hit = vec2(-1.0);
  if (l.z > 0.0) hit = vec2(l.x*0.5, l.y);
  if (r.z > 0.0 && (l.z < 0.0 || r.z < l.z)) hit = vec2(1.0 - r.x*0.5, r.y);
  if (hit.x >= 0.0) return shade(A(tall ? hit.yx : hit), 1.0 - 0.5*t);
  return shade(B(scaled(uv, 1.0/(1.0 + 0.35*amt*(1.0 - t)))), 0.35 + 0.65*t);
}` },
  { id: 'pageTurn', name: 'Page turn', group: '3D', dur: 1.0, ease: 'inout', amt: 'Curl', dirs: LR, glsl: `
vec4 tx(vec2 uv){
  float t = sat(p);
  bool flip = dir.x > 0.0;
  float x = flip ? 1.0 - uv.x : uv.x;
  float R = 0.02 + 0.07*amt;
  float fold = 1.0 - t*(1.0 + R + 0.02);
  float src = -1.0; float light = 1.0; bool back = false;
  if (x < fold){
    float s = fold + PI*R + (fold - x);
    if (s <= 1.0){ src = s; back = true; light = 0.93; } else src = x;
  } else if (x < fold + R){
    float th = asin(clamp((x - fold)/R, 0.0, 1.0));
    float up = fold + R*(PI - th), down = fold + R*th;
    if (up <= 1.0){ src = up; back = true; light = 0.65 + 0.3*cos(th); }
    else if (down <= 1.0){ src = down; light = 1.0 - 0.35*sin(th); }
  }
  if (src >= 0.0){
    vec4 a = A(vec2(flip ? 1.0 - src : src, uv.y));
    if (back) a = vec4(mix(a.rgb, vec3(0.82)*a.a, 0.62), a.a);
    return shade(a, light);
  }
  vec4 b = B(uv);
  float sh = 1.0 - 0.5*exp(-max(x - fold - R, 0.0)*16.0)*bump(t);
  return shade(b, sh);
}` },
  { id: 'swing', name: 'Swing in', group: '3D', dur: 0.8, ease: 'back', amt: 'Darken behind', dirs: FOUR, glsl: CAMERA + `
vec4 tx(vec2 uv){
  float t = sat(p);
  float W = car(), a = (1.0 - p)*PI*0.5, c = cos(a), s = sin(a);
  vec2 sc = (canon(uv) - 0.5)*vec2(W, 1.0);
  vec3 h = quad(sc, vec3(-W*0.5, -0.5, 0.0), vec3(c, 0.0, -s)*W, vec3(0.0, 1.0, 0.0));
  if (h.z > 0.0) return shade(B(uncanon(h.xy)), 0.5 + 0.5*clamp(c, 0.0, 1.0));
  return shade(A(uv), 1.0 - 0.5*sat(amt)*t);
}` },
];

export const SHADER_BY_ID: Record<string, TransDef> = Object.fromEntries(SHADER_TRANSITIONS.map(t => [t.id, t]));
