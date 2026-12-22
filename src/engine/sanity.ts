// Detects a picture that is digital noise instead of a video frame.
//
// Some graphics drivers hand back uninitialised GPU memory for a decoded frame: every pixel a random colour, often
// with a black strip where the buffer was never filled. Footage, even very noisy footage, changes only a little between
// neighbouring pixels; random colours change by about 170 (summed over R, G and B). So the mean difference between
// neighbouring pixels cleanly tells the two apart, and a clip full of hard graphics stays far below the limit.

const LIMIT = 110;                   // mean |difference| of neighbouring pixels, R+G+B summed
let probe: HTMLCanvasElement | null = null;

/** Mean difference between neighbouring pixels in a 160x90 piece taken from the middle of the picture at full resolution. */
export function roughness(src: CanvasImageSource, sw: number, sh: number): number {
  const w = Math.min(160, sw), h = Math.min(90, sh);
  if (w < 8 || h < 8) return 0;
  probe ??= document.createElement('canvas');
  probe.width = w; probe.height = h;
  const ctx = probe.getContext('2d', { willReadFrequently: true, alpha: false })!;
  ctx.drawImage(src, Math.floor((sw - w) / 2), Math.floor((sh - h) / 2), w, h, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  let sum = 0, n = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w - 1; x++) {
    const i = (y * w + x) * 4;
    sum += Math.abs(d[i] - d[i + 4]) + Math.abs(d[i + 1] - d[i + 5]) + Math.abs(d[i + 2] - d[i + 6]); n++;
  }
  return n ? sum / n : 0;
}

export function looksGarbled(src: CanvasImageSource, w: number, h: number): boolean {
  try { return roughness(src, w, h) > LIMIT; } catch { return false; }
}

/** Load a video file on its own, take a frame from the middle and test it. Returns null when the file cannot be played at all. */
export async function videoFrameIsGarbled(url: string, timeoutMs = 12000): Promise<boolean | null> {
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
  const wait = (ev: string) => new Promise<boolean>(res => {
    const to = setTimeout(() => { clean(); res(false); }, timeoutMs);
    const ok = () => { clean(); res(true); }, bad = () => { clean(); res(false); };
    const clean = () => { clearTimeout(to); v.removeEventListener(ev, ok); v.removeEventListener('error', bad); };
    v.addEventListener(ev, ok); v.addEventListener('error', bad);
  });
  try {
    if (v.readyState < 2 && !(await wait('loadeddata'))) return null;
    if (isFinite(v.duration) && v.duration > 0.5) { const s = wait('seeked'); v.currentTime = v.duration * 0.4; if (!(await s)) return null; }
    if (v.videoWidth < 2) return null;
    return looksGarbled(v, v.videoWidth, v.videoHeight);
  } catch { return null; }
  finally { v.removeAttribute('src'); v.load(); }
}
