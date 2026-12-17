// Preview performance governor.
//
// The preview has to stay playable on any machine, from a gaming PC to a phone with a modest GPU or a
// laptop that falls back to software rendering. Export is never affected: it always renders at full quality.
//
// Levels, from best to lightest. The engine starts at the level that suits the device and moves down
// by itself while playing whenever it cannot keep up. Auto preview quality only.

export interface Level { scale: number; fpsCap: number; draft: boolean; name: string }
export const LEVELS: Level[] = [
  { scale: 1,    fpsCap: 60, draft: false, name: 'Full' },
  { scale: 0.75, fpsCap: 60, draft: false, name: 'Reduced' },
  { scale: 0.5,  fpsCap: 60, draft: false, name: 'Light' },
  { scale: 0.34, fpsCap: 24, draft: false, name: 'Lighter' },
  { scale: 0.34, fpsCap: 15, draft: true,  name: 'Lightest' },
];

export interface GpuInfo { renderer: string; vendor: string; software: boolean; version: string; maxTex: number }
let cached: GpuInfo | null = null;

const SOFT = /swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic|lavapipe|mesa offscreen/i;

export function gpuInfo(gl: WebGL2RenderingContext): GpuInfo {
  if (cached) return cached;
  let renderer = '', vendor = '';
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    renderer = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
    vendor = String(gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : gl.VENDOR) ?? '');
  } catch { /* ignore */ }
  cached = { renderer, vendor, software: SOFT.test(renderer + ' ' + vendor), version: String(gl.getParameter(gl.VERSION) ?? ''), maxTex: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number };
  return cached;
}

export const isAndroid = () => typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);

/** Where to begin, before any measurement. */
export function startLevel(gl: WebGL2RenderingContext): number {
  const g = gpuInfo(gl);
  if (g.software) return 2;
  const cores = navigator.hardwareConcurrency || 8;
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
  if (isAndroid() || cores <= 4 || mem <= 4) return 1;
  return 0;
}

export interface PerfSnapshot {
  level: number; levelName: string; scale: number; fpsCap: number; draft: boolean;
  fps: number; drawMs: number; layers: number; fastLayers: number; dropped: number;
}
