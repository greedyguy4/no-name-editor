// GLSL for the compositor. Conventions:
//  * textures are PREMULTIPLIED alpha, row 0 = top of the picture (v = 0 is the top)
//  * the accumulator is an FBO in GL space (row 0 = bottom), so backdrop reads use gl_FragCoord / uRes

export const VERT_LAYER = `#version 300 es
in vec2 aPos;
uniform vec2 uRes; uniform vec2 uCenter; uniform vec2 uSize; uniform float uRot;
out vec2 vUV;
void main(){
  vUV = aPos;
  vec2 l = (aPos - 0.5) * uSize;
  float c = cos(uRot), s = sin(uRot);
  vec2 p = uCenter + vec2(c*l.x - s*l.y, s*l.x + c*l.y);
  gl_Position = vec4(p.x/uRes.x*2.0-1.0, 1.0-p.y/uRes.y*2.0, 0.0, 1.0);
}`;

export const VERT_FULL = `#version 300 es
in vec2 aPos;
out vec2 vUV;
void main(){ vUV = aPos; gl_Position = vec4(aPos*2.0-1.0, 0.0, 1.0); }`;

/** Final pass: accumulator -> canvas, with a little dither so 16-bit grades don't band in 8-bit output. */
export const FRAG_COPY = `#version 300 es
precision highp float;
uniform sampler2D uTex; uniform float uDither;
in vec2 vUV; out vec4 o;
float h21(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*.1031); p3 += dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
void main(){
  vec4 c = texture(uTex, vUV);
  float d = (h21(gl_FragCoord.xy) + h21(gl_FragCoord.yx+17.0) - 1.0) / 255.0;
  o = vec4(c.rgb + d*uDither, 1.0);
}`;

/** Lean path for layers that only need position, opacity and the edge mask (no effects, grade or blend shader).
 *  The full shader above is large, and weak mobile and integrated GPUs pay for that even when effects are off. */
export const FRAG_FAST = `#version 300 es
precision highp float;
in vec2 vUV; out vec4 oCol;
uniform sampler2D uTex; uniform vec2 uSize; uniform float uOpacity;
uniform vec4 uCrop; uniform float uCorner; uniform float uFeather;
void main(){
  vec4 col = texture(uTex, vUV);
  vec2 pp = vUV*uSize;
  vec2 lo = vec2(uCrop.x, uCrop.z)*uSize;
  vec2 hi = (1.0 - vec2(uCrop.y, uCrop.w))*uSize;
  vec2 hs = (hi-lo)*0.5;
  vec2 q = abs(pp-(lo+hi)*0.5) - hs + uCorner;
  float sd = length(max(q,0.0)) + min(max(q.x,q.y),0.0) - uCorner;
  float k = clamp((0.5 - sd)/max(uFeather,1.0), 0.0, 1.0) * uOpacity;
  oCol = vec4(col.rgb*k, col.a*k);
}`;

// ------------------------------------------------------------------ enhance
// A short chain of passes that runs on a clip's own pixels before the layer shader. Every pass reads with texelFetch and
// writes the same orientation it reads (row 0 = top of the picture), so the result drops straight into the layer draw.
//   1  clean-up (source size)  patch-based denoise, block-aware, motion-compensated temporal filter
//   2  upscale (output size)   edge-directed Lanczos
//   3  base layer (¼ size)     a smooth copy of the picture used by clarity and light recovery
//   4  finish (output size)    deband, deblur / sharpen, light recovery, clarity, vibrance, grain

/** Pass 1 (source size). Non-local-means denoise in YCoCg: every pixel is averaged with pixels around it whose 3x3
 *  neighbourhood looks the same, so flat areas and noise are smoothed while edges and texture keep their shape. Chroma is
 *  cleaned harder than luma. Near the 8 px block grid of compressed video the noise estimate rises, which hides blocking.
 *  The temporal part looks for each pixel in the previous cleaned frame inside a small window, so slow pans and moving
 *  subjects still get averaged over time without ghosting. */
export const FRAG_ENH_DEN = `#version 300 es
precision highp float;
uniform sampler2D uTex; uniform sampler2D uPrev;
uniform float uDen; uniform float uTmp; uniform float uDeb; uniform float uHasPrev; uniform int uR; uniform int uSR;
uniform float uDnc; uniform float uDpr; uniform float uTgd;
out vec4 oCol;
ivec2 SZ;
vec3 ycc(vec3 c){ return vec3(0.25*c.r + 0.5*c.g + 0.25*c.b, 0.5*c.r - 0.5*c.b, -0.25*c.r + 0.5*c.g - 0.25*c.b); }
vec3 rgb(vec3 y){ return vec3(y.x + y.y - y.z, y.x + y.z, y.x - y.y - y.z); }
vec3 F(ivec2 p){ return ycc(texelFetch(uTex, clamp(p, ivec2(0), SZ - 1), 0).rgb); }
float PY(ivec2 p){ return dot(texelFetch(uPrev, clamp(p, ivec2(0), SZ - 1), 0).rgb, vec3(0.299, 0.587, 0.114)); }
void main(){
  SZ = textureSize(uTex, 0);
  ivec2 ip = ivec2(gl_FragCoord.xy);
  vec4 c0 = texelFetch(uTex, ip, 0);
  vec3 res = c0.rgb;
  float dn = max(uDen, uDeb*0.5);
  float sg = mix(0.006, 0.085, dn);
  if (dn > 0.001){
    vec2 g = abs(mod(vec2(ip) + 4.0, 8.0) - 4.0);                       // distance to the nearest 8 px block line
    float blk = max(1.0 - smoothstep(0.5, 2.0, g.x), 1.0 - smoothstep(0.5, 2.0, g.y));
    sg *= 1.0 + uDeb*blk*2.5;
    vec3 iv = vec3(1.0, 0.3, 0.3)/(sg*sg*vec3(1.0, uDnc*uDnc, uDnc*uDnc));                              // chroma tolerates 1.8x the noise before it counts as different
    vec3 P[9];
    for (int k=0;k<9;k++) P[k] = F(ip + ivec2(k%3 - 1, k/3 - 1));
    vec3 acc = vec3(0.0); float wsum = 0.0;
    for (int j=-4;j<=4;j++) for (int i=-4;i<=4;i++){
      if (abs(i) > uR || abs(j) > uR) continue;
      ivec2 q = ip + ivec2(i, j);
      float d = 0.0;
      for (int k=0;k<9;k++){ vec3 e = P[k] - F(q + ivec2(k%3 - 1, k/3 - 1)); d += dot(e*e, iv); }
      d *= 1.0/27.0;                                                    // mean squared difference per sample, in noise units
      float w = exp(-max(d - 1.2, 0.0)*mix(0.5, 2.0, uDpr) - float(i*i + j*j)*0.04);
      acc += F(q)*w; wsum += w;
    }
    res = rgb(acc/max(wsum, 1e-6));
  }
  if (uTmp > 0.001 && uHasPrev > 0.5){
    float sT = max(sg, 0.008 + 0.03*uTmp);
    float it = 1.0/(sT*sT);
    float Y0[5]; vec3 s0 = F(ip);
    Y0[0] = s0.x; Y0[1] = F(ip + ivec2(-1, 0)).x; Y0[2] = F(ip + ivec2(1, 0)).x; Y0[3] = F(ip + ivec2(0, -1)).x; Y0[4] = F(ip + ivec2(0, 1)).x;
    ivec2 best = ivec2(0); float bd = 1e9;
    for (int j=-3;j<=3;j++) for (int i=-3;i<=3;i++){
      if (abs(i) > uSR || abs(j) > uSR) continue;
      ivec2 q = ip + ivec2(i, j);
      float e0 = Y0[0] - PY(q), e1 = Y0[1] - PY(q + ivec2(-1, 0)), e2 = Y0[2] - PY(q + ivec2(1, 0)), e3 = Y0[3] - PY(q + ivec2(0, -1)), e4 = Y0[4] - PY(q + ivec2(0, 1));
      float d = (e0*e0 + e1*e1 + e2*e2 + e3*e3 + e4*e4)*0.2*it + float(i*i + j*j)*0.06;   // small bias towards "didn't move"
      if (d < bd){ bd = d; best = ivec2(i, j); }
    }
    vec3 p = texelFetch(uPrev, clamp(ip + best, ivec2(0), SZ - 1), 0).rgb;
    vec3 dd = ycc(res) - ycc(p);
    float diff = sqrt(2.0*dd.x*dd.x + dd.y*dd.y + dd.z*dd.z);
    float sC = mix(0.015, 0.09, uTmp);
    float w = uTmp*0.88*exp(-max(bd - 1.6, 0.0)*mix(0.15, 1.35, uTgd))*exp(-diff*diff/(2.0*sC*sC));
    if (uSR > 0 && (abs(best.x) == uSR || abs(best.y) == uSR)) w *= 0.45;      // best match on the window's edge: the real motion is probably larger
    res = mix(res, p, min(w, 0.97));
  }
  oCol = vec4(res, c0.a);
}`;

/** Pass 2 (output size): edge-directed Lanczos. The kernel is stretched along an edge and narrowed across it, and the
 *  result is held inside the range of the four nearest texels so it can't ring. */
export const FRAG_ENH_UP = `#version 300 es
precision highp float;
uniform sampler2D uTex; uniform vec2 uSrc; uniform vec2 uOut; uniform float uUps;
out vec4 oCol;
float lum(vec3 c){ return dot(c, vec3(0.299, 0.587, 0.114)); }
vec4 F(ivec2 p){ return texelFetch(uTex, clamp(p, ivec2(0), ivec2(uSrc) - 1), 0); }
float lz(float x){ x = abs(x); if (x < 1e-4) return 1.0; if (x >= 2.0) return 0.0; float px = 3.14159265*x; return 2.0*sin(px)*sin(px*0.5)/(px*px); }
void main(){
  vec2 p = gl_FragCoord.xy*(uSrc/uOut) - 0.5;
  ivec2 ip = ivec2(floor(p));
  vec2 fp = p - vec2(ip);
  vec4 s[16]; float y[16];
  for (int j=0;j<4;j++) for (int i=0;i<4;i++){ s[j*4+i] = F(ip + ivec2(i-1, j-1)); y[j*4+i] = lum(s[j*4+i].rgb); }
  float gxx = 0.0, gyy = 0.0, gxy = 0.0;
  for (int cj=1;cj<=2;cj++) for (int ci=1;ci<=2;ci++){
    int k = cj*4 + ci;
    float gx = (y[k+1] - y[k-1])*0.5, gy = (y[k+4] - y[k-4])*0.5;
    float w = (ci == 1 ? 1.0 - fp.x : fp.x) * (cj == 1 ? 1.0 - fp.y : fp.y);
    gxx += w*gx*gx; gyy += w*gy*gy; gxy += w*gx*gy;
  }
  float tr = gxx + gyy;
  float disc = sqrt(max(0.0, 0.25*(gxx - gyy)*(gxx - gyy) + gxy*gxy));
  float l1 = 0.5*tr + disc, l2 = 0.5*tr - disc;
  float th = 0.5*atan(2.0*gxy, gxx - gyy);
  vec2 gdir = vec2(cos(th), sin(th));                                  // across the edge
  vec2 edir = vec2(-gdir.y, gdir.x);                                   // along the edge
  float coh = (l1 - l2)/(l1 + l2 + 1e-7) * smoothstep(0.002, 0.03, sqrt(max(l1, 0.0)));
  float sA = mix(1.0, mix(0.8, 0.4, uUps), coh), sC = mix(1.0, mix(1.15, 1.6, uUps), coh);
  vec4 acc = vec4(0.0); float wsum = 0.0;
  for (int j=0;j<4;j++) for (int i=0;i<4;i++){
    vec2 d = vec2(float(i-1), float(j-1)) - fp;
    float w = lz(length(vec2(dot(d, edir)*sA, dot(d, gdir)*sC)));
    acc += s[j*4+i]*w; wsum += w;
  }
  vec4 r = acc/max(wsum, 1e-5);
  vec4 mn = min(min(s[5], s[6]), min(s[9], s[10]));
  vec4 mx = max(max(s[5], s[6]), max(s[9], s[10]));
  oCol = clamp(r, mn, mx);
}`;

/** Pass 3a (¼ size): 4x4 box average of the picture. */
export const FRAG_ENH_DOWN = `#version 300 es
precision highp float;
uniform sampler2D uTex;
out vec4 oCol;
void main(){
  ivec2 sz = textureSize(uTex, 0);
  ivec2 b = ivec2(gl_FragCoord.xy)*4;
  vec3 a = vec3(0.0);
  for (int j=0;j<4;j++) for (int i=0;i<4;i++) a += texelFetch(uTex, clamp(b + ivec2(i, j), ivec2(0), sz - 1), 0).rgb;
  oCol = vec4(a/16.0, 1.0);
}`;

/** Pass 3b (¼ size): one direction of a Gaussian blur. Run twice, horizontal then vertical. */
export const FRAG_ENH_GAUSS = `#version 300 es
precision highp float;
uniform sampler2D uTex; uniform vec2 uDir; uniform float uSig; uniform int uRad;
out vec4 oCol;
void main(){
  ivec2 sz = textureSize(uTex, 0);
  ivec2 ip = ivec2(gl_FragCoord.xy);
  vec3 a = vec3(0.0); float ws = 0.0;
  for (int i=-24;i<=24;i++){
    if (abs(i) > uRad) continue;
    float w = exp(-float(i*i)/(2.0*uSig*uSig));
    a += texelFetch(uTex, clamp(ip + ivec2(vec2(float(i))*uDir), ivec2(0), sz - 1), 0).rgb*w; ws += w;
  }
  oCol = vec4(a/ws, 1.0);
}`;

/** Pass 4 (output size): deband, then deblur + contrast-adaptive sharpen with a halo limit, then light recovery and
 *  clarity from the smooth base layer, vibrance, grain and a touch of dither. */
export const FRAG_ENH_FIN = `#version 300 es
precision highp float;
uniform sampler2D uTex; uniform sampler2D uBase;
uniform float uDet; uniform float uBan; uniform float uDbl; uniform float uClr; uniform float uShd; uniform float uHil; uniform float uVib; uniform float uGra; uniform float uSeed;
uniform float uShr; uniform float uHal; uniform float uDbs; uniform float uBlk; uniform float uWht; uniform float uGam; uniform float uSkn; uniform float uGrs;
out vec4 oCol;
const vec3 LW = vec3(0.299, 0.587, 0.114);
float h21(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y)*p3.z); }
void main(){
  ivec2 sz = textureSize(uTex, 0);
  ivec2 ip = ivec2(gl_FragCoord.xy);
  vec2 uv = (gl_FragCoord.xy)/vec2(sz);
  vec4 e4 = texelFetch(uTex, ip, 0);
  vec3 e = e4.rgb;
  if (uBan > 0.001){
    float th = (1.5 + 5.0*uBan)/255.0, r = 3.0 + 5.0*uBan;
    float a0 = h21(gl_FragCoord.xy)*6.2831853;
    vec3 acc = e; float n = 1.0;
    for (int k=0;k<4;k++){
      float a = a0 + float(k)*1.5707963;
      vec2 off = vec2(cos(a), sin(a))*r*(0.5 + 0.5*h21(gl_FragCoord.xy + float(k)*7.3));
      vec3 s = texelFetch(uTex, clamp(ip + ivec2(floor(off + 0.5)), ivec2(0), sz - 1), 0).rgb;
      vec3 d = abs(s - e);
      if (max(d.r, max(d.g, d.b)) < th){ acc += s; n += 1.0; }
    }
    e = mix(e, acc/n, min(1.0, uBan*1.2));
  }
  vec3 res = e;
  if (uDet > 0.001 || uDbl > 0.001){
    float rr = mix(1.0, 2.0, uShr);
    vec2 isz = 1.0/vec2(sz);
    vec3 a = texture(uTex, (gl_FragCoord.xy + vec2(0.0, -rr))*isz).rgb;
    vec3 b = texture(uTex, (gl_FragCoord.xy + vec2(-rr, 0.0))*isz).rgb;
    vec3 c = texture(uTex, (gl_FragCoord.xy + vec2(rr, 0.0))*isz).rgb;
    vec3 d = texture(uTex, (gl_FragCoord.xy + vec2(0.0, rr))*isz).rgb;
    vec3 mn = min(min(min(a, b), min(c, d)), e), mx = max(max(max(a, b), max(c, d)), e);
    if (uDet > 0.001){
      vec3 amp = sqrt(clamp(min(mn, 1.0 - mx)/max(mx, vec3(1e-4)), 0.0, 1.0));
      vec3 w = amp*(-1.0/mix(8.0, 4.0, min(uDet, 2.0)/2.0));
      vec3 sharp = (e + w*(a + b + c + d))/(1.0 + 4.0*w);
      res = mix(e, sharp, smoothstep(0.0, 0.15, uDet));
      res += (e - (a + b + c + d)*0.25)*uDet*0.6;                       // extra fine detail
      float hm = mix(0.08, 0.0, uHal) + 0.004;
      res = clamp(res, mn - hm, mx + hm);                                // no halos
    }
    if (uDbl > 0.001){
      // Soft footage: undo a small blur by boosting what a 2 px wide blur removes, but never past the local range.
      vec3 s = vec3(0.0);
      for (int k=0;k<8;k++){
        float an = float(k)*0.78539816;
        s += texture(uTex, (gl_FragCoord.xy + vec2(cos(an), sin(an))*uDbs)/vec2(sz)).rgb;
      }
      s *= 0.125;
      vec3 lo = min(mn, s), hi = max(mx, s);
      res += (res - mix(s, (a + b + c + d)*0.25, 0.4))*uDbl*1.6;
      float rng = 0.04 + 0.06*uDbl;
      res = clamp(res, lo - rng, hi + rng);
    }
  }
  if (uClr > 0.001 || uShd > 0.001 || uHil > 0.001){
    vec3 bs = texture(uBase, uv).rgb;
    float Lb = dot(bs, LW);
    if (uShd > 0.001 || uHil > 0.001){
      float lift = uShd*0.34*pow(1.0 - Lb, 2.4);
      float drop = uHil*0.30*pow(Lb, 2.2);
      float Lb2 = clamp(Lb + lift - drop, 0.0, 1.0);
      float gain = clamp((Lb2 + 0.02)/(Lb + 0.02), 0.5, 2.5);
      res = res*gain + (Lb2 - Lb)*0.3;
    }
    if (uClr > 0.001){
      float d = dot(res, LW) - Lb;
      float lim = exp(-d*d/(2.0*0.09*0.09));                             // gentle on strong edges so they don't grow halos
      float mid = 1.0 - 0.7*pow(abs(2.0*Lb - 1.0), 2.0);
      res += d*uClr*1.15*lim*mid;
    }
  }
  if (uBlk > 0.0005 || uWht < 0.9995 || abs(uGam) > 0.001){
    res = clamp((res - uBlk)/max(uWht - uBlk, 0.05), 0.0, 1.0);
    res = pow(res, vec3(exp2(-uGam)));
  }
  if (uVib > 0.001){
    float mx2 = max(res.r, max(res.g, res.b)), mn2 = min(res.r, min(res.g, res.b));
    float sat = (mx2 - mn2)/max(mx2, 1e-3);
    float t = (res.g - res.b)/max(res.r - res.b, 1e-3);
    float skin = (res.r >= res.g && res.g >= res.b) ? smoothstep(0.12, 0.3, t)*(1.0 - smoothstep(0.62, 0.85, t))*smoothstep(0.12, 0.25, sat)*(1.0 - smoothstep(0.55, 0.8, sat)) : 0.0;
    float k = uVib*(1.0 - sat)*(1.0 - uSkn*skin);
    res = mix(vec3(dot(res, LW)), res, 1.0 + k*1.1);
  }
  if (uGra > 0.001){
    float Lc = dot(res, LW);
    float cell = max(1.0, floor(float(min(sz.x, sz.y))/540.0 + 0.5))*uGrs;
    vec2 gp = floor(gl_FragCoord.xy/cell) + uSeed*37.0;
    float n = h21(gp) + h21(gp + 11.7) - 1.0;
    res += n*uGra*0.06*(1.0 - 0.6*abs(2.0*Lc - 1.0));
  }
  float dith = (h21(gl_FragCoord.xy) + h21(gl_FragCoord.yx + 17.0) - 1.0)/255.0;
  oCol = vec4(clamp(res + dith*max(uBan, 0.25), 0.0, 1.0), e4.a);
}`;

export const FRAG_LAYER = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vUV;
out vec4 oCol;

uniform sampler2D uTex; uniform sampler2D uBack; uniform sampler3D uLut;
uniform vec2 uFbo; uniform vec2 uSize; uniform vec2 uTexSize;
uniform float uTime; uniform float uOpacity; uniform float uLod;
uniform int uBlendMode; uniform int uFlipSrc; uniform int uHasLut; uniform float uLutN; uniform float uLutMix;
uniform vec4 uCrop; uniform float uCorner; uniform float uFeather;
uniform float uExp, uCon, uSat, uVib, uTmp, uTnt, uHi, uSh, uHue, uFade;
uniform vec4 uLift, uGamma, uGain;
uniform float uVig, uVigS, uGrain, uSharp;
uniform float uBlur, uGlow, uGlowT, uSplit, uSplitAng, uGlitch, uGlitchSpd, uVhs, uVhsSpd, uPixel, uMirror, uWave, uWaveF, uWaveS, uInvert;
uniform float uChroma; uniform vec3 uKey; uniform vec3 uKeyP;
uniform float uWipe; uniform vec2 uWipeDir; uniform float uIris; uniform float uFlashT;

float h11(float p){ p = fract(p*.1031); p *= p+33.33; p *= p+p; return fract(p); }
float h21(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*.1031); p3 += dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }

vec4 tap(vec2 uv, float lod){
  if (uFlipSrc == 1) uv.y = 1.0 - uv.y;
  return textureLod(uTex, uv, lod);
}

vec3 hueShift(vec3 c, float deg){
  float a = radians(deg); float cs = cos(a), sn = sin(a);
  mat3 toYIQ = mat3(0.299,0.596,0.211, 0.587,-0.274,-0.523, 0.114,-0.322,0.312);
  mat3 toRGB = mat3(1.0,1.0,1.0, 0.956,-0.272,-1.106, 0.621,-0.647,1.703);
  vec3 y = toYIQ*c; y.yz = mat2(cs,-sn,sn,cs)*y.yz; return toRGB*y;
}

vec3 blendMode(int m, vec3 b, vec3 s){
  if (m==10) return mix(2.0*b*s, 1.0-2.0*(1.0-b)*(1.0-s), step(0.5,b));
  if (m==11){
    vec3 d = mix(((16.0*b-12.0)*b+4.0)*b, sqrt(b), step(0.25,b));
    return mix(b-(1.0-2.0*s)*b*(1.0-b), b+(2.0*s-1.0)*(d-b), step(0.5,s));
  }
  if (m==12) return mix(2.0*b*s, 1.0-2.0*(1.0-b)*(1.0-s), step(0.5,s));
  if (m==13) return abs(b-s);
  if (m==14) return min(b,s);
  if (m==15) return min(vec3(1.0), b/max(1.0-s,1e-3));
  if (m==16) return b+s-2.0*b*s;
  return s;
}

void main(){
  vec2 uv = vUV;
  float aspect = uSize.x / max(uSize.y, 1.0);

  // ---- UV warps -----------------------------------------------------------
  if (uMirror > 0.5){
    if (uMirror < 1.5) uv.x = uv.x < 0.5 ? uv.x : 1.0-uv.x;
    else if (uMirror < 2.5) uv.y = uv.y < 0.5 ? uv.y : 1.0-uv.y;
    else uv = vec2(uv.x < 0.5 ? uv.x : 1.0-uv.x, uv.y < 0.5 ? uv.y : 1.0-uv.y);
  }
  if (uWave > 0.0){
    uv.x += sin(uv.y*uWaveF + uTime*uWaveS)*uWave*0.04;
    uv.y += cos(uv.x*uWaveF*0.7 + uTime*uWaveS*1.3)*uWave*0.02;
  }
  if (uPixel > 1.0){ vec2 g = uTexSize/uPixel; uv = (floor(uv*g)+0.5)/g; }
  if (uVhs > 0.0){
    float tv = uTime*uVhsSpd;
    float st = floor(tv*30.0);
    float j = h11(floor(uv.y*240.0)+st) - 0.5;
    uv.x += j*0.012*uVhs*step(0.72, h11(floor(uv.y*30.0 + tv*3.0)));
    uv.x += sin(uv.y*4.0 + tv*2.0)*0.002*uVhs;
  }
  if (uGlitch > 0.0){
    float stp = floor(uTime*uGlitchSpd*10.0);
    float band = floor(uv.y*18.0);
    float r = h11(band*1.31 + stp*7.7);
    float on = step(1.0-uGlitch*0.55, r);
    uv.x += (h11(band + stp*3.1)-0.5)*0.25*uGlitch*on;
  }

  // ---- sample ---------------------------------------------------------------
  vec4 col;
  if (uBlur > 0.0){
    float rad = uBlur*0.08;
    vec4 acc = vec4(0.0);
    float rnd = h21(gl_FragCoord.xy)*6.2831;
    for (int i=0;i<20;i++){
      float fi = float(i);
      float r = sqrt((fi+0.5)/20.0);
      float a = fi*2.39996 + rnd;
      acc += tap(uv + vec2(cos(a),sin(a))*r*rad*vec2(1.0, aspect), uLod);
    }
    col = acc/20.0;
  } else col = tap(uv, 0.0);

  if (uSplit > 0.0 || uVhs > 0.0){
    float an = radians(uSplitAng);
    vec2 d = vec2(cos(an), sin(an))*uSplit*0.03 + vec2(uVhs*0.004, 0.0);
    col.r = tap(uv + d, uLod).r;
    col.b = tap(uv - d, uLod).b;
  }
  if (uSharp > 0.0){
    vec2 px = 1.0/uTexSize;
    vec3 n = tap(uv+vec2(px.x,0.0),0.0).rgb + tap(uv-vec2(px.x,0.0),0.0).rgb + tap(uv+vec2(0.0,px.y),0.0).rgb + tap(uv-vec2(0.0,px.y),0.0).rgb;
    col.rgb += (col.rgb - n*0.25)*uSharp*1.6;
  }

  float a = col.a;
  vec3 c = a > 0.0005 ? col.rgb/a : vec3(0.0);

  // ---- keying ---------------------------------------------------------------
  if (uChroma > 0.5){
    vec2 cp = vec2(dot(c, vec3(-0.169,-0.331,0.5)), dot(c, vec3(0.5,-0.419,-0.081)));
    vec2 ck = vec2(dot(uKey, vec3(-0.169,-0.331,0.5)), dot(uKey, vec3(0.5,-0.419,-0.081)));
    float d = distance(cp, ck);
    float sim = uKeyP.x*0.5, sm = uKeyP.y*0.5 + 0.001;
    a *= smoothstep(sim, sim+sm, d);
    float km = max(uKey.r, max(uKey.g, uKey.b));
    if (uKey.g >= km) c.g = mix(c.g, min(c.g, (c.r+c.b)*0.5), uKeyP.z);
    else if (uKey.b >= km) c.b = mix(c.b, min(c.b, (c.r+c.g)*0.5), uKeyP.z);
    else c.r = mix(c.r, min(c.r, (c.g+c.b)*0.5), uKeyP.z);
  }

  // ---- colour grade ---------------------------------------------------------
  c *= exp2(uExp);
  c *= vec3(1.0 + uTmp*0.25 + uTnt*0.07, 1.0 - uTnt*0.15, 1.0 - uTmp*0.25 + uTnt*0.07);
  c = c*(1.0 + uGain.rgb + uGain.a);
  c = c + (uLift.rgb + uLift.a)*0.4*(1.0 - clamp(c,0.0,1.0));
  c = pow(max(c, vec3(0.0)), exp2(-(uGamma.rgb + uGamma.a)));
  c = (c - 0.5)*(1.0 + uCon) + 0.5;
  float l = dot(c, vec3(0.2126,0.7152,0.0722));
  c += uHi*0.45*smoothstep(0.45,1.0,l)*(1.0-l*0.2);
  c += uSh*0.45*(1.0 - smoothstep(0.0,0.55,l));
  l = dot(c, vec3(0.2126,0.7152,0.0722));
  float mx = max(c.r,max(c.g,c.b)), mn = min(c.r,min(c.g,c.b));
  float satNow = (mx-mn)/max(mx,1e-3);
  float s = max(0.0, 1.0 + uSat + uVib*(1.0-satNow));
  c = mix(vec3(l), c, s);
  if (uHue != 0.0) c = hueShift(c, uHue);
  c = c*(1.0 - 0.25*uFade) + 0.1*uFade;
  c = clamp(c, 0.0, 1.0);
  if (uHasLut == 1){
    vec3 lc = texture(uLut, c*((uLutN-1.0)/uLutN) + 0.5/uLutN).rgb;
    c = mix(c, lc, uLutMix);
  }
  if (uInvert > 0.0) c = mix(c, 1.0-c, uInvert);

  // ---- finishing --------------------------------------------------------------
  if (uVig > 0.0){
    vec2 p = (vUV-0.5)*2.0;
    float v = smoothstep(mix(0.95,0.15,uVigS), 1.45, length(p));
    c *= 1.0 - uVig*v;
  }
  if (uGlow > 0.0){
    vec3 g = vec3(0.0); float rnd = h21(gl_FragCoord.xy+3.0)*6.2831;
    for (int i=0;i<16;i++){
      float fi=float(i); float r = sqrt((fi+0.5)/16.0); float an = fi*2.39996 + rnd;
      vec3 sm = tap(uv + vec2(cos(an),sin(an))*r*0.06*vec2(1.0,aspect), 3.0).rgb;
      g += max(sm - uGlowT, 0.0);
    }
    c += g/16.0*uGlow*3.5;
  }
  if (uGrain > 0.0){
    float n = h21(gl_FragCoord.xy + floor(uTime*24.0)*vec2(37.0,17.0)) - 0.5;
    c += n*uGrain*0.35*(1.0 - abs(l-0.5)*0.8);
  }
  if (uVhs > 0.0) c *= 1.0 - uVhs*0.16*(0.5+0.5*sin(gl_FragCoord.y*3.14159));
  c += vec3(uFlashT);

  // ---- mask: crop / rounded corners / feather / transitions -----------------
  vec2 pp = vUV*uSize;
  vec2 lo = vec2(uCrop.x, uCrop.z)*uSize;
  vec2 hi = (1.0 - vec2(uCrop.y, uCrop.w))*uSize;
  vec2 hs = (hi-lo)*0.5;
  vec2 q = abs(pp-(lo+hi)*0.5) - hs + uCorner;
  float sd = length(max(q,0.0)) + min(max(q.x,q.y),0.0) - uCorner;
  float mask = clamp((0.5 - sd)/max(uFeather,1.0), 0.0, 1.0);
  if (uWipe >= 0.0){
    float m = dot(vUV-0.5, uWipeDir) + 0.5;
    float e = uWipe*1.06 - 0.03;
    mask *= 1.0 - smoothstep(e-0.03, e+0.03, m);
  }
  if (uIris >= 0.0){
    float mr = 0.5*length(uSize)/min(uSize.x,uSize.y);
    float r = uIris*mr;
    vec2 pq = (vUV-0.5)*uSize/min(uSize.x,uSize.y);
    mask *= 1.0 - smoothstep(r-0.012, r+0.012, length(pq));
  }
  float outA = a*uOpacity*mask;

  if (uBlendMode >= 10){
    vec3 bk = texture(uBack, gl_FragCoord.xy/uFbo).rgb;
    vec3 r = blendMode(uBlendMode, bk, c);
    oCol = vec4(mix(bk, r, outA), 1.0);
  } else {
    oCol = vec4(c*outA, outA);
  }
}`;

// ---------------------------------------------------------------- generators
const GEN_PRELUDE = `#version 300 es
precision highp float;
uniform vec2 uRes; uniform float uTime; uniform vec4 uP; uniform vec3 uC1; uniform vec3 uC2; uniform float uSeed;
out vec4 o;
float hash11(float p){ p = fract(p*.1031); p *= p+33.33; p *= p+p; return fract(p); }
float hash21(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*.1031); p3 += dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
vec2 hash22(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*vec3(.1031,.1030,.0973)); p3 += dot(p3,p3.yzx+33.33); return fract((p3.xx+p3.yz)*p3.zy); }
float noise(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f);
  return mix(mix(hash21(i),hash21(i+vec2(1.,0.)),f.x), mix(hash21(i+vec2(0.,1.)),hash21(i+vec2(1.,1.)),f.x), f.y); }
float fbm(vec2 p){ float a=.5,s=0.; for(int i=0;i<5;i++){ s+=a*noise(p); p*=2.02; a*=.5; } return s; }
vec3 hsv(float h, float s, float v){ vec3 k = clamp(abs(fract(h+vec3(0.,2./3.,1./3.))*6.-3.)-1.,0.,1.); return v*mix(vec3(1.),k,s); }
vec4 premulMax(vec3 col){ col = max(col, vec3(0.)); float a = clamp(max(col.r,max(col.g,col.b)),0.,1.); return vec4(min(col,vec3(1.)), a); }
vec4 gen(vec2 uv, vec2 q, float asp);
void main(){
  vec2 uv = gl_FragCoord.xy/uRes;
  vec2 q = (gl_FragCoord.xy - 0.5*uRes)/uRes.y;
  o = gen(uv, q, uRes.x/uRes.y);
}
`;

export const GEN_FRAG: Record<string, string> = {
  leak: `vec4 gen(vec2 uv, vec2 q, float asp){
    float t = uTime*uP.y*.35 + uSeed;
    vec3 col = vec3(0.);
    for (int i=0;i<4;i++){ float fi=float(i);
      vec2 c = vec2(.5+.62*sin(t*(.6+fi*.23)+fi*2.1), .5+.55*cos(t*(.45+fi*.19)+fi*1.3));
      float d = length((uv-c)*vec2(1.,.55));
      float pulse = .65+.35*sin(t*2.1+fi*1.7);
      vec3 w = i==0 ? mix(vec3(1.,.42,.08),vec3(.1,.45,1.),uP.z) : i==1 ? mix(vec3(1.,.12,.28),vec3(.6,.2,1.),uP.z)
             : i==2 ? mix(vec3(1.,.78,.3),vec3(.2,.9,1.),uP.z) : mix(vec3(1.,.5,.12),vec3(.3,.6,1.),uP.z);
      col += w*exp(-d*d*7.)*pulse;
    }
    return premulMax(col*uP.x);
  }`,
  burn: `vec4 gen(vec2 uv, vec2 q, float asp){
    float p = fract(uTime*uP.y*.3 + uSeed*.01);
    float n = fbm(vec2(uv.x*3.+uTime*.8, uv.y*2.5));
    float band = exp(-pow((uv.x-(p*1.9-.45))*2.1, 2.));
    float inten = band*(.35+n*1.3);
    vec3 col = mix(vec3(1.,.14,.02), vec3(1.,.82,.4), smoothstep(.3,.95,inten))*inten*1.7;
    col += vec3(1.,.5,.2)*pow(max(0.,sin(uTime*5.+n*6.)),10.)*.3*band;
    return premulMax(col*uP.x);
  }`,
  dust: `vec4 gen(vec2 uv, vec2 q, float asp){
    float fl = floor(uTime*uP.y*12.);
    vec2 g = vec2(uv.x*asp, uv.y)*45.; vec2 id = floor(g);
    float r = hash21(id+fl*13.7);
    float speck = step(1.-.06*uP.x, r) * smoothstep(.55,.0, length(fract(g)-.5+(hash22(id+fl)-.5)*.5));
    float s = hash11(fl+uSeed); float lx = hash11(s*91.7);
    float line = step(.6, s)*smoothstep(.0016,0.,abs(uv.x-lx + (noise(vec2(uv.y*30.,s*9.))-.5)*.004))*step(uv.y, .25+.75*hash11(s*13.));
    float h2 = hash11(fl*1.7+uSeed+9.); vec2 hp = vec2(hash11(h2*7.), hash11(h2*3.));
    float hair = step(.75,h2)*smoothstep(.0035,0.,abs(sin(((uv.x-hp.x)*asp*7.+(uv.y-hp.y)*5.)*3.)*.05-(uv.y-hp.y)*.4)-.0)*smoothstep(.22,.0,length((uv-hp)*vec2(asp,1.)));
    float a = clamp(speck + line*.8 + hair*.7, 0., 1.)*clamp(uP.x*1.4,0.,1.);
    return vec4(vec3(a), a);
  }`,
  grain: `vec4 gen(vec2 uv, vec2 q, float asp){
    vec2 p = floor(gl_FragCoord.xy/max(uP.y,.5)) + floor(uTime*24.)*vec2(37.,17.);
    float n = (hash21(p)-.5)*uP.x*1.4 + .5;
    return vec4(vec3(clamp(n,0.,1.)), 1.);
  }`,
  bokeh: `vec4 gen(vec2 uv, vec2 q, float asp){
    vec3 col = vec3(0.);
    for (int i=0;i<24;i++){ float fi=float(i);
      float h1=hash11(fi*7.3+uSeed), h2=hash11(fi*3.1+1.7), h3=hash11(fi*5.9+4.2);
      float spd = (.03+h2*.05)*uP.y;
      vec2 c = vec2(fract(h1 + sin(uTime*spd*3.+fi)*.05), fract(h3 - uTime*spd));
      float r = (.03+h2*.07)*uP.z;
      float d = length((uv-c)*vec2(asp,1.));
      float disc = smoothstep(r, r*.9, d)*.3; float ring = smoothstep(r*.16, 0., abs(d-r*.9))*.55;
      vec3 tint = mix(vec3(1.,.82,.5), vec3(1.,.45,.8), h2);
      col += tint*(disc+ring)*(.45+.55*(.5+.5*sin(uTime*(.5+h3)+fi)));
    }
    return premulMax(col*uP.x*.8);
  }`,
  flare: `vec4 gen(vec2 uv, vec2 q, float asp){
    float t = uTime*uP.y; vec2 c = vec2(.5+.38*sin(t), .42+.14*cos(t*.7));
    vec2 d = (uv-c)*vec2(asp,1.);
    vec3 tint = mix(vec3(.35,.6,1.), vec3(1.,.6,.25), uP.w);
    float s = exp(-abs(d.y)*70.)*exp(-abs(d.x)*1.3/uP.z);
    float core = exp(-dot(d,d)*700.);
    float halo = exp(-length(d)*6.)*.25;
    vec3 col = tint*s*1.5 + vec3(1.)*core*2. + tint*halo;
    for (int i=0;i<3;i++){ float fi=float(i);
      vec2 gp = c + (vec2(.5)-c)*(.7+fi*.55);
      float gd = length((uv-gp)*vec2(asp,1.));
      col += tint*(smoothstep(.06+fi*.03,.0,gd)*.1 + smoothstep(.012,.0,abs(gd-.07-fi*.03))*.12);
    }
    return premulMax(col*uP.x);
  }`,
  glitchbars: `vec4 gen(vec2 uv, vec2 q, float asp){
    float st = floor(uTime*uP.y*12.); float row = floor(uv.y*28.);
    float r = hash11(row*1.7+st*9.1+uSeed);
    float on = step(1.-.45*uP.x, r);
    float xs = hash11(row+st*3.3), w = .1+.5*hash11(row*2.3+st);
    float inx = step(xs,uv.x)*step(uv.x,xs+w);
    vec3 c = hash11(row+st*5.)>.5 ? vec3(1.,0.,.6) : vec3(0.,1.,1.);
    if (hash11(row*8.+st)>.85) c = vec3(1.);
    float a = on*inx*.85;
    return vec4(c*a, a);
  }`,
  vhsnoise: `vec4 gen(vec2 uv, vec2 q, float asp){
    float sl = .5+.5*sin(gl_FragCoord.y*3.14159);
    float a1 = sl*.25*uP.x;
    float band = fract(uTime*.12*uP.y+uSeed*.01); float tr = smoothstep(.07,0.,abs(uv.y-band));
    float n = hash21(vec2(floor(uv.x*uRes.x*.5), floor(uv.y*uRes.y*.5)) + floor(uTime*30.)*7.);
    float na = (tr*.6+.05)*n*uP.x;
    float a = clamp(a1+na,0.,1.);
    return vec4(vec3(n)*na, a);
  }`,
  sparkle: `vec4 gen(vec2 uv, vec2 q, float asp){
    float acc = 0.;
    for (int L=0; L<2; L++){
      float sc = (L==0 ? 7. : 12.)/uP.z;
      vec2 g = vec2(uv.x*asp, uv.y)*sc + float(L)*17.3; vec2 id = floor(g); vec2 f = fract(g)-.5;
      vec2 p = f-(hash22(id+uSeed)-.5)*.5;
      float keep = step(1.-.5*uP.x, hash21(id+3.7));
      float tw = pow(.5+.5*sin(uTime*uP.y*2.+hash21(id)*40.), 3.);
      float d = length(p);
      float cr = exp(-abs(p.x)*70.)*exp(-abs(p.y)*7.) + exp(-abs(p.y)*70.)*exp(-abs(p.x)*7.);
      acc += keep*tw*(cr*.8 + exp(-d*d*220.))*(L==0 ? 1. : .6);
    }
    acc = min(acc, 1.);
    return vec4(uC1*acc, acc);
  }`,
  snow: `vec4 gen(vec2 uv, vec2 q, float asp){
    float a = 0.;
    for (int L=0; L<3; L++){ float fl=float(L); float sc = (7.+fl*6.)/uP.z;
      vec2 g = vec2(uv.x*asp, uv.y)*sc; g.y -= uTime*(.35+fl*.25)*uP.y*3.;
      g.x += sin(uTime*.6+fl*2.+g.y*.6)*.35 + fl*13.;
      vec2 id = floor(g), f = fract(g)-.5;
      vec2 off = (hash22(id+fl)-.5)*.6; float r = .1+.1*hash21(id*3.1+fl);
      float keep = step(1.-.4*uP.x, hash21(id*1.7+fl));
      a += keep*smoothstep(r, r*.3, length(f-off))*(1.-fl*.18);
    }
    a = clamp(a,0.,1.); return vec4(vec3(a), a);
  }`,
  rain: `vec4 gen(vec2 uv, vec2 q, float asp){
    vec2 p = vec2(q.x + q.y*uP.z, q.y);
    float a = 0.;
    for (int L=0; L<2; L++){ float fl=float(L);
      float gx = p.x*(70.+fl*40.); float id = floor(gx); float fx = fract(gx);
      float speed = (1.6+hash11(id+fl*50.)*1.6)*uP.y*(1.+fl*.4);
      float ph = fract(p.y*(.9+fl*.5) - uTime*speed + hash11(id*3.1+fl)*10.);
      float streak = smoothstep(.26, 0., ph)*smoothstep(0.,.02,ph);
      float line = smoothstep(.24,.0,abs(fx-.5));
      float keep = step(1.-.5*uP.x, hash11(id*7.1+fl));
      a += streak*line*keep*(.95-fl*.25);
    }
    a = clamp(a,0.,1.); return vec4(vec3(.8,.9,1.)*a, a);
  }`,
  confetti: `vec4 gen(vec2 uv, vec2 q, float asp){
    vec3 acc = vec3(0.); float aa = 0.;
    for (int L=0; L<3; L++){ float fl=float(L); float sc = (5.+fl*3.)/uP.z;
      vec2 g = vec2(uv.x*asp, uv.y)*sc; g.y -= uTime*(.5+fl*.3)*uP.y*3.; g.x += sin(uTime*.8+g.y*.8+fl)*.3 + fl*9.;
      vec2 id = floor(g), f = fract(g)-.5; float h = hash21(id+fl*7.);
      vec2 off = (hash22(id)-.5)*.4; f -= off;
      float an = uTime*(1.+h*3.)*uP.y + h*6.28; float cs=cos(an), sn=sin(an);
      f = mat2(cs,-sn,sn,cs)*f;
      float rect = smoothstep(.01,0.,max(abs(f.x)-.09, abs(f.y)-.16)) * step(1.-.4*uP.x, hash21(id*1.3+fl));
      vec3 col = hsv(hash21(id+5.), .75, 1.) * (.7+.3*abs(cos(an*2.)));
      acc += col*rect; aa += rect;
    }
    aa = min(aa,1.); return vec4(min(acc,vec3(1.)), aa);
  }`,
  strobe: `vec4 gen(vec2 uv, vec2 q, float asp){
    float on = step(fract(uTime*uP.x), uP.y);
    return vec4(uC1*on, on);
  }`,
  solid: `vec4 gen(vec2 uv, vec2 q, float asp){ return vec4(uC1, 1.); }`,
  gradient: `vec4 gen(vec2 uv, vec2 q, float asp){
    float an = radians(uP.x); vec2 d = vec2(cos(an), sin(an));
    float t = clamp(dot(uv-.5, d)+.5, 0., 1.);
    return vec4(mix(uC1, uC2, t), 1.);
  }`,
  cinebars: `vec4 gen(vec2 uv, vec2 q, float asp){
    float b = uP.x; float a = clamp(step(uv.y,b)+step(1.-b,uv.y), 0., 1.);
    return vec4(0.,0.,0.,a);
  }`,
};

export function genSource(id: string): string | null {
  const body = GEN_FRAG[id];
  return body ? GEN_PRELUDE + body : null;
}
