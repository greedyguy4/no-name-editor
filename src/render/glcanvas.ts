// Where WebGL 2 can draw without being on screen.
//
// Chromium (Windows, Android) and Safari can run WebGL 2 on an OffscreenCanvas, in a worker or on the main thread.
// WebKitGTK (Linux) cannot: there, getContext('webgl2') on an OffscreenCanvas returns null. A plain <canvas> that is
// never added to the page works everywhere on the main thread, and mediabunny and VideoFrame accept it, so it is the fallback.
// Inside a worker there is no <canvas>, so a worker on such a system reports "not available" and the caller renders on
// the main thread instead.

export type GLCanvas = HTMLCanvasElement | OffscreenCanvas;

let offscreenOK: boolean | undefined;
/** True when an OffscreenCanvas can give out a WebGL 2 context in the current thread. */
export function offscreenGL2(): boolean {
  if (offscreenOK !== undefined) return offscreenOK;
  try {
    if (typeof OffscreenCanvas === 'undefined') return (offscreenOK = false);
    const c = new OffscreenCanvas(1, 1);
    const gl = c.getContext('webgl2') as WebGL2RenderingContext | null;
    offscreenOK = !!gl;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch { offscreenOK = false; }
  return offscreenOK;
}

export function createGLCanvas(w = 16, h = 16): GLCanvas {
  if (offscreenGL2()) return new OffscreenCanvas(w, h);
  if (typeof document !== 'undefined') { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
  throw new Error('WebGL2 is not available on this device');
}

/** WebKitGTK (Linux): the engine behind Tauri on Linux. Video and WebGL surfaces that are handed over directly (a <video> uploaded
 *  as a texture, a WebGL canvas turned into a VideoFrame) go through GStreamer / DMABuf buffer sharing there, and on some graphics
 *  drivers that shows up as noise, a black strip or a blank picture. Copying through an ordinary 2D canvas is always plain memory. */
export const isWebKitGTK: boolean = (() => {
  try {
    const ua = navigator.userAgent;
    return /AppleWebKit/.test(ua) && !/Chrome|Chromium|CriOS|Edg\/|Android|iPhone|iPad|Macintosh/.test(ua) && /Linux|X11/.test(ua);
  } catch { return false; }
})();
