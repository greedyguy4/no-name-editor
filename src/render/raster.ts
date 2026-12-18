import type { TextSpec, ShapeSpec } from '../core/types';

// Text / shape / camcorder-UI rasterisers. Output is a canvas that the compositor uploads as a texture.
// `w`/`h` are the LOGICAL size in project pixels; the canvas itself may be supersampled.

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export interface Raster { canvas: AnyCanvas; w: number; h: number; key: string }
const newCanvas = (w = 1, h = 1): AnyCanvas => typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: w, height: h }) : new OffscreenCanvas(w, h);

const cache = new Map<string, Raster>();
const MAX = 56;

function remember(r: Raster): Raster {
  cache.set(r.key, r);
  if (cache.size > MAX) {
    const first = cache.keys().next().value as string;
    const old = cache.get(first); if (old) { old.canvas.width = 1; old.canvas.height = 1; }
    cache.delete(first);
  }
  return r;
}
function recall(key: string): Raster | undefined {
  const r = cache.get(key);
  if (r) { cache.delete(key); cache.set(key, r); }
  return r;
}

function mk(w: number, h: number): [AnyCanvas, Ctx2D] {
  const c = newCanvas(Math.max(1, Math.ceil(w)), Math.max(1, Math.ceil(h)));
  return [c, c.getContext('2d', { alpha: true }) as Ctx2D];
}

let scratch: Ctx2D | null = null;
function measureCtx(): Ctx2D {
  if (!scratch) scratch = newCanvas().getContext('2d') as Ctx2D;
  return scratch;
}

const SS_MAX = 4096;

// ------------------------------------------------------------------------ text
interface Word { t: string; x: number; w: number }
interface Line { words: Word[]; w: number }

export function textStepCount(spec: TextSpec): number {
  const t = spec.upper ? spec.text.toUpperCase() : spec.text;
  if (spec.mode === 'type') return t.replace(/\n/g, '').length;
  return t.split(/\s+/).filter(Boolean).length;
}

export function rasterText(spec: TextSpec, CW: number, CH: number, step: number): Raster {
  const stepKey = spec.mode === 'static' ? 0 : step;
  const key = `T|${CW}x${CH}|${stepKey}|${JSON.stringify(spec)}`;
  const hit = recall(key); if (hit) return hit;

  const fontPx = Math.max(6, (spec.size / 100) * CH);
  const ctx = measureCtx();
  const fontStr = `${spec.italic ? 'italic ' : ''}${spec.weight} ${fontPx}px ${spec.font}`;
  ctx.font = fontStr;
  (ctx as unknown as { letterSpacing: string }).letterSpacing = `${(spec.spacing / 100) * fontPx}px`;
  const text = spec.upper ? spec.text.toUpperCase() : spec.text;
  const maxW = Math.max(fontPx, spec.maxW * CW);
  const space = ctx.measureText(' ').width;

  // layout into lines (respecting manual newlines)
  const lines: Line[] = [];
  for (const para of text.split('\n')) {
    const words = para.split(/ +/).filter(Boolean);
    let cur: Word[] = []; let x = 0;
    for (const w of words) {
      const ww = ctx.measureText(w).width;
      if (cur.length && x + space + ww > maxW) {
        lines.push({ words: cur, w: x }); cur = []; x = 0;
      }
      const wx = cur.length ? x + space : 0;
      cur.push({ t: w, x: wx, w: ww }); x = wx + ww;
    }
    lines.push({ words: cur, w: x });
  }
  const blockW = Math.max(1, ...lines.map(l => l.w));
  const lineH = fontPx * spec.lineH;
  const blockH = lineH * lines.length;

  const strokePx = (spec.strokeW / 100) * fontPx;
  const glowPx = spec.glow > 0 ? fontPx * 0.35 * spec.glow : 0;
  const shadowPx = (spec.shadow / 100) * fontPx;
  const bgPad = spec.bg ? (spec.bgPad / 100) * fontPx : 0;
  const pad = Math.ceil(strokePx + Math.max(glowPx * 2, shadowPx * 1.6) + bgPad + 4);

  const logicalW = blockW + pad * 2, logicalH = blockH + pad * 2;
  const ss = Math.min(1.5, SS_MAX / Math.max(logicalW, logicalH));
  const [cv, g] = mk(logicalW * ss, logicalH * ss);
  g.scale(ss, ss);
  g.font = fontStr; g.textBaseline = 'alphabetic'; g.lineJoin = 'round'; g.miterLimit = 2;
  (g as unknown as { letterSpacing: string }).letterSpacing = `${(spec.spacing / 100) * fontPx}px`;

  if (spec.bg) {
    g.fillStyle = spec.bg;
    const r = Math.min((spec.bgRadius / 100) * fontPx, (blockH + bgPad * 2) / 2);
    const x0 = pad - bgPad, y0 = pad - bgPad, ww = blockW + bgPad * 2, hh = blockH + bgPad * 2;
    g.beginPath(); g.roundRect(x0, y0, ww, hh, r); g.fill();
  }

  let fillStyle: string | CanvasGradient = spec.color;
  if (spec.color2) {
    const gr = g.createLinearGradient(0, pad, 0, pad + blockH);
    gr.addColorStop(0, spec.color); gr.addColorStop(1, spec.color2); fillStyle = gr;
  }

  // which words are drawn / highlighted
  let wordIdx = 0; let charBudget = spec.mode === 'type' ? step : Infinity;
  const ascent = fontPx * 0.8 + (lineH - fontPx) / 2;
  lines.forEach((ln, li) => {
    const ox = pad + (spec.align === 'center' ? (blockW - ln.w) / 2 : spec.align === 'right' ? blockW - ln.w : 0);
    const y = pad + li * lineH + ascent;
    for (const w of ln.words) {
      let shown = w.t; let color: string | CanvasGradient = fillStyle;
      if (spec.mode === 'type') {
        if (charBudget <= 0) { wordIdx++; continue; }
        if (charBudget < w.t.length) shown = w.t.slice(0, charBudget);
        charBudget -= w.t.length + 1;
      } else if (spec.mode === 'words') {
        if (wordIdx === step) color = spec.hl;
      } else if (spec.mode === 'pop') {
        if (wordIdx > step) { wordIdx++; continue; }
        if (wordIdx === step) color = spec.hl;
      }
      const x = ox + w.x;
      if (glowPx > 0) {
        g.save(); g.shadowColor = spec.glowColor; g.shadowBlur = glowPx * ss; g.fillStyle = spec.glowColor;
        // shadowBlur is in device px: scale handled by ss above
        g.fillText(shown, x, y); g.fillText(shown, x, y); g.restore();
      }
      if (shadowPx > 0) {
        g.save(); g.shadowColor = spec.shadowColor; g.shadowBlur = shadowPx * ss; g.shadowOffsetY = shadowPx * 0.25 * ss;
        g.fillStyle = typeof color === 'string' ? color : spec.color; g.fillText(shown, x, y); g.restore();
      }
      if (strokePx > 0) { g.lineWidth = strokePx * 2; g.strokeStyle = spec.strokeColor; g.strokeText(shown, x, y); }
      g.fillStyle = color; g.fillText(shown, x, y);
      wordIdx++;
    }
  });
  return remember({ canvas: cv, w: logicalW, h: logicalH, key });
}

// ----------------------------------------------------------------------- shapes
export function rasterShape(s: ShapeSpec, CW: number, CH: number): Raster {
  const key = `S|${CW}x${CH}|${JSON.stringify(s)}`;
  const hit = recall(key); if (hit) return hit;
  const sc = CH / 1080;
  const bw = Math.max(2, s.w * CW), bh = Math.max(2, s.type === 'line' ? Math.max(s.h * CH, 4 * sc) : s.h * CH);
  const sw = s.strokeW * sc;
  const pad = Math.ceil(sw / 2 + 2);
  const lw = bw + pad * 2, lh = bh + pad * 2;
  const ss = Math.min(1.5, SS_MAX / Math.max(lw, lh));
  const [cv, g] = mk(lw * ss, lh * ss);
  g.scale(ss, ss);
  const x = pad, y = pad;
  let fill: string | CanvasGradient = s.fill;
  if (s.fill2) {
    const a = (s.angle * Math.PI) / 180; const cx = x + bw / 2, cy = y + bh / 2;
    const dx = (Math.cos(a) * bw) / 2, dy = (Math.sin(a) * bh) / 2;
    const gr = g.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy);
    gr.addColorStop(0, s.fill); gr.addColorStop(1, s.fill2); fill = gr;
  }
  g.beginPath();
  switch (s.type) {
    case 'rect': case 'line': g.rect(x, y, bw, bh); break;
    case 'round': g.roundRect(x, y, bw, bh, Math.min(bw, bh) * s.radius); break;
    case 'ellipse': g.ellipse(x + bw / 2, y + bh / 2, bw / 2, bh / 2, 0, 0, Math.PI * 2); break;
    case 'triangle': g.moveTo(x + bw / 2, y); g.lineTo(x + bw, y + bh); g.lineTo(x, y + bh); g.closePath(); break;
    case 'star': {
      const cx = x + bw / 2, cy = y + bh / 2;
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? 1 : 0.42; const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const px = cx + Math.cos(a) * (bw / 2) * r, py = cy + Math.sin(a) * (bh / 2) * r;
        if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
      }
      g.closePath(); break;
    }
  }
  g.fillStyle = fill; g.fill();
  if (sw > 0) { g.lineWidth = sw; g.strokeStyle = s.strokeColor; g.lineJoin = 'round'; g.stroke(); }
  return remember({ canvas: cv, w: lw, h: lh, key });
}

// ------------------------------------------------------------- camcorder overlay
export function rasterRec(CW: number, CH: number, tick: number): Raster {
  const secs = Math.floor(tick / 2);
  const key = `R|${CW}x${CH}|${tick}`;
  const hit = recall(key); if (hit) return hit;
  const [cv, g] = mk(CW, CH);
  const u = CH / 1080;
  const m = 56 * u, L = 70 * u, lw = 5 * u;
  g.strokeStyle = 'rgba(255,255,255,0.92)'; g.lineWidth = lw; g.lineCap = 'butt';
  const corner = (x: number, y: number, dx: number, dy: number) => { g.beginPath(); g.moveTo(x + dx * L, y); g.lineTo(x, y); g.lineTo(x, y + dy * L); g.stroke(); };
  corner(m, m, 1, 1); corner(CW - m, m, -1, 1); corner(m, CH - m, 1, -1); corner(CW - m, CH - m, -1, -1);
  g.fillStyle = '#fff'; g.font = `600 ${44 * u}px Consolas, "Courier New", monospace`; g.textBaseline = 'top';
  if (tick % 2 === 0) { g.fillStyle = '#ff2a2a'; g.beginPath(); g.arc(m + 28 * u, m + 120 * u, 17 * u, 0, Math.PI * 2); g.fill(); }
  g.fillStyle = '#fff'; g.fillText('REC', m + 62 * u, m + 100 * u);
  const mm = String(Math.floor(secs / 60)).padStart(2, '0'), ss = String(secs % 60).padStart(2, '0');
  g.textAlign = 'right'; g.fillText(`00:${mm}:${ss}`, CW - m, m + 100 * u);
  g.textAlign = 'left'; g.font = `600 ${34 * u}px Consolas, "Courier New", monospace`;
  g.fillText('SP  ▶', m, CH - m - 52 * u);
  g.textAlign = 'right'; g.fillText('BATT ▮▮▮▯', CW - m, CH - m - 52 * u);
  // centre cross
  g.lineWidth = 3 * u; g.strokeStyle = 'rgba(255,255,255,0.6)';
  g.beginPath(); g.moveTo(CW / 2 - 24 * u, CH / 2); g.lineTo(CW / 2 + 24 * u, CH / 2); g.moveTo(CW / 2, CH / 2 - 24 * u); g.lineTo(CW / 2, CH / 2 + 24 * u); g.stroke();
  return remember({ canvas: cv, w: CW, h: CH, key });
}
