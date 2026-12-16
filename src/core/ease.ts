import type { Ease, Keyframe } from './types';

// --- Cubic bezier easing (same maths as CSS cubic-bezier) -------------------
function bezier(x1: number, y1: number, x2: number, y2: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sx = (t: number) => ((ax * t + bx) * t + cx) * t;
  const dx = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
  let t = x;
  for (let i = 0; i < 6; i++) { // Newton
    const err = sx(t) - x;
    if (Math.abs(err) < 1e-6) break;
    const d = dx(t);
    if (Math.abs(d) < 1e-6) break;
    t -= err / d;
  }
  if (t < 0 || t > 1) { // bisection fallback
    let lo = 0, hi = 1; t = x;
    for (let i = 0; i < 24; i++) { const v = sx(t); if (v < x) lo = t; else hi = t; t = (lo + hi) / 2; }
  }
  return ((ay * t + by) * t + cy) * t;
}

function bounceOut(x: number): number {
  const n1 = 7.5625, d1 = 2.75;
  if (x < 1 / d1) return n1 * x * x;
  if (x < 2 / d1) return n1 * (x -= 1.5 / d1) * x + 0.75;
  if (x < 2.5 / d1) return n1 * (x -= 2.25 / d1) * x + 0.9375;
  return n1 * (x -= 2.625 / d1) * x + 0.984375;
}

export const EASE_PRESETS: Record<string, [number, number, number, number]> = {
  linear: [0, 0, 1, 1], in: [0.42, 0, 1, 1], out: [0, 0, 0.58, 1], inout: [0.42, 0, 0.58, 1],
  back: [0.34, 1.56, 0.64, 1], expoOut: [0.16, 1, 0.3, 1], expoIn: [0.7, 0, 0.84, 0],
};

export function applyEase(e: Ease, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (Array.isArray(e)) return bezier(e[0], e[1], e[2], e[3], x);
  switch (e) {
    case 'hold': return 0;
    case 'linear': return x;
    case 'in': return bezier(0.42, 0, 1, 1, x);
    case 'out': return bezier(0, 0, 0.58, 1, x);
    case 'inout': return bezier(0.42, 0, 0.58, 1, x);
    case 'back': return bezier(0.34, 1.56, 0.64, 1, x);
    case 'bounce': return bounceOut(x);
    case 'elastic': {
      const c4 = (2 * Math.PI) / 3;
      return Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * c4) + 1;
    }
  }
  return x;
}

/** Value of a keyframed property at clip-local time t. Falls back when there are no keys. */
export function interp(kfs: Keyframe[] | undefined, t: number, fallback: number): number {
  if (!kfs || kfs.length === 0) return fallback;
  const n = kfs.length;
  if (t <= kfs[0].t) return kfs[0].v;
  if (t >= kfs[n - 1].t) return kfs[n - 1].v;
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (kfs[m].t <= t) lo = m; else hi = m; }
  const a = kfs[lo], b = kfs[hi];
  const span = b.t - a.t;
  if (span <= 1e-9) return b.v;
  const k = applyEase(a.e, (t - a.t) / span);
  return a.v + (b.v - a.v) * k;
}

export function ease01(e: Ease, x: number): number { return applyEase(e, Math.min(1, Math.max(0, x))); }

export const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
