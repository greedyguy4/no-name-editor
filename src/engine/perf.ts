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

/** The last reason the rendered preview could not be used (shown in diagnostics so a problem can be reported precisely). */
let previewIssue = '';
export const setPreviewIssue = (why: string) => { previewIssue = why; };
export const getPreviewIssue = () => previewIssue;
/** A short, plain explanation for a preview failure code. */
export function previewIssueText(why: string): string {
  if (/garbled/i.test(why)) return 'this graphics driver turned the video into noise';
  if (/blocked/i.test(why)) return 'the system blocked playback until you press play again';
  if (/timeout/i.test(why)) return 'the video decoder took too long to start';
  if (/webgl/i.test(why)) return 'WebGL 2 is not available in the render worker';
  if (/render/i.test(why)) return 'a preview section could not be drawn';
  return '';
}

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
/** Desktop Linux (Android reports 'Linux' in its user agent too, so it is excluded). */
export const isLinux = () => typeof navigator !== 'undefined' && /linux|x11/i.test(navigator.userAgent) && !isAndroid();

/** Which web view hosts the editor: WebView2 on Windows, WebKitGTK on Linux, the system WebView on Android. */
export function hostName(): string {
  if (isAndroid()) return 'Android';
  if (isLinux()) return 'Linux';
  if (typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent)) return 'Windows';
  if (typeof navigator !== 'undefined' && /mac/i.test(navigator.userAgent)) return 'macOS';
  return 'Browser';
}

/** What to tell someone when the editor cannot start, in terms of the system they are on. */
export function startupHelp(): string {
  if (isLinux()) return 'The editor needs WebGL 2 and WebCodecs. On Linux that means WebKitGTK 2.44 or newer (libwebkit2gtk-4.1) with the GStreamer plugins installed: gstreamer1.0-plugins-good, gstreamer1.0-plugins-bad and gstreamer1.0-libav on Debian and Ubuntu, or the equivalent packages on your distribution. The AppImage already includes them.';
  if (isAndroid()) return 'The editor needs WebGL 2 and WebCodecs. Update Android System WebView (or Chrome) from the Play Store and try again.';
  return 'The editor needs WebGL 2 and WebCodecs (Windows 10/11 WebView2 or any current Chromium browser).';
}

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
