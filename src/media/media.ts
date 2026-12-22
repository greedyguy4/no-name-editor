import {
  Input, ALL_FORMATS, BlobSource, CanvasSink, AudioBufferSink, Output, Mp4OutputFormat, WebMOutputFormat, BufferTarget,
  Conversion, getFirstEncodableVideoCodec, StreamTarget,
} from 'mediabunny';
import type { MediaRef } from '../core/types';
import { uid } from '../core/types';
import { store } from '../core/store';
import { setRTSource } from '../engine/rt';
import { videoFrameIsGarbled } from '../engine/sanity';

// Runtime (non-serialised) side of imported media: the File itself, preview URL, thumbnails, waveform.
export interface Thumbs { frames: HTMLCanvasElement[]; times: number[] }
export interface MediaRT {
  ref: MediaRef;
  file: Blob;
  url: string;
  bitmap?: ImageBitmap;
  thumbs?: Thumbs;
  peaks?: Float32Array;          // abs-peak per bucket
  lut?: { n: number; data: Uint8Array };
  peaksBusy?: boolean;
  proxyBlob?: Blob;              // the same copy as a Blob (the preview renderer decodes from it)
  proxyUrl?: string;             // small copy used for smooth preview (export always uses the original)
  proxy?: { state: 'queued' | 'busy' | 'ready' | 'failed'; p: number };
}
export const PEAKS_PER_SEC = 40;
export const mediaRT = new Map<string, MediaRT>();
setRTSource(id => mediaRT.get(id));        // the renderer reads media through this

export const isOffline = (id: string) => !mediaRT.has(id);

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|ogv|3gp)$/i;
const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|weba)$/i;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

function kindOf(f: File): MediaRef['kind'] | null {
  if (/\.cube$/i.test(f.name)) return 'lut';
  if (f.type.startsWith('video/') || VIDEO_EXT.test(f.name)) return 'video';
  if (f.type.startsWith('audio/') || AUDIO_EXT.test(f.name)) return 'audio';
  if (f.type.startsWith('image/') || IMAGE_EXT.test(f.name)) return 'image';
  return null;
}

async function withInput<T>(file: Blob, fn: (i: Input) => Promise<T>): Promise<T> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try { return await fn(input); } finally { try { input.dispose(); } catch { /* ignore */ } }
}

function elementProbe(url: string, tag: 'video' | 'audio'): Promise<{ dur: number; w: number; h: number }> {
  return new Promise((res, rej) => {
    const el = document.createElement(tag);
    el.preload = 'metadata';
    el.onloadedmetadata = () => res({ dur: el.duration || 0, w: (el as HTMLVideoElement).videoWidth || 0, h: (el as HTMLVideoElement).videoHeight || 0 });
    el.onerror = () => rej(new Error('This file could not be read'));
    el.src = url;
  });
}

export function parseCube(text: string): { n: number; data: Uint8Array } {
  let n = 0; const vals: number[] = [];
  let dmin = [0, 0, 0], dmax = [1, 1, 1];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('TITLE')) continue;
    if (line.startsWith('LUT_3D_SIZE')) { n = parseInt(line.split(/\s+/)[1], 10); continue; }
    if (line.startsWith('LUT_1D_SIZE')) throw new Error('1D LUTs are not supported (use a 3D .cube)');
    if (line.startsWith('DOMAIN_MIN')) { dmin = line.split(/\s+/).slice(1).map(Number); continue; }
    if (line.startsWith('DOMAIN_MAX')) { dmax = line.split(/\s+/).slice(1).map(Number); continue; }
    const p = line.split(/\s+/).map(Number);
    if (p.length === 3 && p.every(x => isFinite(x))) vals.push(p[0], p[1], p[2]);
  }
  if (!n || vals.length < n * n * n * 3) throw new Error('Invalid .cube file');
  const data = new Uint8Array(n * n * n * 4);
  for (let i = 0; i < n * n * n; i++) {
    for (let c = 0; c < 3; c++) {
      const x = (vals[i * 3 + c] - dmin[c]) / (dmax[c] - dmin[c] || 1);
      data[i * 4 + c] = Math.round(Math.min(1, Math.max(0, x)) * 255);
    }
    data[i * 4 + 3] = 255;
  }
  return { n, data };
}

export interface ImportResult { added: MediaRef[]; errors: string[] }

export async function importFiles(files: File[]): Promise<ImportResult> {
  const added: MediaRef[] = []; const errors: string[] = [];
  for (const f of files) {
    const kind = kindOf(f);
    if (!kind) { errors.push(`${f.name}: unsupported file type`); continue; }
    try { added.push(await registerFile(f, kind)); } catch (e) { errors.push(`${f.name}: ${(e as Error).message}`); }
  }
  return { added, errors };
}

export async function registerFile(f: Blob & { name?: string }, kind: MediaRef['kind'], extra: Partial<MediaRef> = {}): Promise<MediaRef> {
  const name = f.name ?? extra.name ?? 'media';
  const ref: MediaRef = { id: uid('m'), name, kind, dur: 0, w: 0, h: 0, fps: 30, hasAudio: false, size: f.size, ...extra };
  const url = URL.createObjectURL(f);
  const rt: MediaRT = { ref, file: f, url };
  try {
    if (kind === 'lut') {
      rt.lut = parseCube(await f.text());
    } else if (kind === 'image') {
      rt.bitmap = await createImageBitmap(f);
      ref.w = rt.bitmap.width; ref.h = rt.bitmap.height; ref.dur = 5;
    } else {
      try {
        await withInput(f, async input => {
          const vt = kind === 'video' ? await input.getPrimaryVideoTrack() : null;
          const at = await input.getPrimaryAudioTrack();
          if (kind === 'video' && !vt) {
            if (!at) throw new Error('no video track');
            ref.kind = 'audio';                       // audio-only file with a video MIME type
          }
          if (vt) {
            if (!(await vt.canDecode())) throw new Error('This video codec can\'t be decoded on this device');
            ref.w = vt.displayWidth; ref.h = vt.displayHeight;
            try { const st = await vt.computePacketStats(60); if (st.averagePacketRate > 1) ref.fps = Math.round(st.averagePacketRate * 100) / 100; } catch { /* keep default */ }
          }
          ref.hasAudio = !!at;
          ref.dur = await input.computeDuration();
        });
      } catch (e) {
        // mediabunny couldn't open it – let the browser try
        const pr = await elementProbe(url, kind === 'video' ? 'video' : 'audio').catch(() => { throw e; });
        ref.dur = pr.dur; ref.w = pr.w; ref.h = pr.h; ref.hasAudio = true;
      }
      if (!(ref.dur > 0)) throw new Error('could not read duration');
    }
  } catch (e) { URL.revokeObjectURL(url); throw e; }
  mediaRT.set(ref.id, rt);
  store.addMediaRef(ref);
  if (ref.kind === 'video' || ref.kind === 'image') void genThumbs(rt);
  queueProxy(rt);
  if (ref.kind === 'audio') void ensurePeaks(ref.id);
  return ref;
}

/** Re-attach files to media that is "offline" after loading a project, matching by file name (and size). */
export async function relink(files: File[]): Promise<number> {
  let n = 0;
  for (const m of Object.values(store.project.media)) {
    if (mediaRT.has(m.id)) continue;
    const f = files.find(f => f.name === m.name && f.size === m.size) ?? files.find(f => f.name === m.name);
    if (!f) continue;
    const url = URL.createObjectURL(f);
    const rt: MediaRT = { ref: m, file: f, url };
    if (m.kind === 'lut') rt.lut = parseCube(await f.text());
    if (m.kind === 'image') rt.bitmap = await createImageBitmap(f);
    mediaRT.set(m.id, rt); n++;
    if (m.kind === 'video' || m.kind === 'image') void genThumbs(rt);
    if (m.kind === 'audio') void ensurePeaks(m.id);
  }
  store.emit('media');
  return n;
}

// ---------------------------------------------------------------- thumbnails
async function genThumbs(rt: MediaRT) {
  try {
    const frames: HTMLCanvasElement[] = []; const times: number[] = [];
    const small = (src: CanvasImageSource, sw: number, sh: number) => {
      const h = 84, w = Math.max(8, Math.round((sw / sh) * h));
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d')!.drawImage(src, 0, 0, w, h); return c;
    };
    if (rt.ref.kind === 'image' && rt.bitmap) {
      frames.push(small(rt.bitmap, rt.bitmap.width, rt.bitmap.height)); times.push(0);
    } else if (rt.ref.kind === 'video') {
      await withInput(rt.file, async input => {
        const track = await input.getPrimaryVideoTrack(); if (!track) return;
        const sink = new CanvasSink(track, { height: 84 });
        const dur = rt.ref.dur; const n = Math.min(48, Math.max(2, Math.ceil(dur / 0.75)));
        const first = await track.getFirstTimestamp();
        const ts = Array.from({ length: n }, (_, i) => Math.max(first, Math.min(first + dur - 0.05, first + ((i + 0.5) * dur) / n)));
        let i = 0;
        for await (const w of sink.canvasesAtTimestamps(ts)) {
          if (w) { const c = document.createElement('canvas'); c.width = w.canvas.width; c.height = w.canvas.height; c.getContext('2d')!.drawImage(w.canvas as CanvasImageSource, 0, 0); frames.push(c); times.push(ts[i] - first); }
          i++;
        }
      });
    }
    if (frames.length) { rt.thumbs = { frames, times }; store.emit('media'); }
  } catch { /* thumbnails are optional */ }
}

export function thumbAt(id: string, srcTime: number): HTMLCanvasElement | null {
  const th = mediaRT.get(id)?.thumbs; if (!th) return null;
  let lo = 0, hi = th.times.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (th.times[m] <= srcTime) lo = m; else hi = m - 1; }
  return th.frames[lo];
}

// ------------------------------------------------------------------ waveform
export async function ensurePeaks(id: string) {
  const rt = mediaRT.get(id); if (!rt || rt.peaks || rt.peaksBusy) return;
  rt.peaksBusy = true;
  try {
    await withInput(rt.file, async input => {
      const track = await input.getPrimaryAudioTrack(); if (!track) return;
      const sink = new AudioBufferSink(track);
      const total = Math.ceil(rt.ref.dur * PEAKS_PER_SEC) + 2;
      const peaks = new Float32Array(total);
      let tick = 0;
      for await (const { buffer, timestamp } of sink.buffers()) {
        const sr = buffer.sampleRate; const n = buffer.length;
        const chans = Math.min(2, buffer.numberOfChannels);
        const stride = Math.max(1, Math.floor(sr / PEAKS_PER_SEC / 8));
        for (let c = 0; c < chans; c++) {
          const d = buffer.getChannelData(c);
          for (let j = 0; j < n; j += stride) {
            const b = Math.floor((timestamp + j / sr) * PEAKS_PER_SEC);
            if (b >= 0 && b < total) { const a = Math.abs(d[j]); if (a > peaks[b]) peaks[b] = a; }
          }
        }
        if (++tick % 40 === 0) await new Promise(r => setTimeout(r, 0));
      }
      rt.peaks = peaks;
    });
    store.emit('media');
  } catch { /* waveform is optional */ } finally { rt.peaksBusy = false; }
}

// ------------------------------------------------------------ preview proxies
// Big or high-frame-rate clips are hard to play back smoothly on laptops and phones. In the background
// we make a small copy (about 540p, at most 30 fps) and the preview plays that instead. Export
// always reads the original file, so the final video is never affected.
const PROXY_LONG = 960;
const PROXY_DIR = 'nne-proxy';
const hasOpfs = () => typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory;
async function proxyDir(): Promise<FileSystemDirectoryHandle | null> {
  try { return hasOpfs() ? await (await navigator.storage.getDirectory()).getDirectoryHandle(PROXY_DIR, { create: true }) : null; } catch { return null; }
}
let swept = false;
/** Remove copies left behind by earlier sessions. */
async function sweepProxies() {
  if (swept) return; swept = true;
  try {
    const d = await proxyDir(); if (!d) return;
    const names: string[] = [];
    for await (const [n] of d.entries()) names.push(n);
    for (const n of names) await d.removeEntry(n).catch(() => { /* in use */ });
  } catch { /* ignore */ }
}
type ProxyListener = () => void;
const proxyListeners = new Set<ProxyListener>();
const proxyReadyListeners = new Set<(mediaId: string) => void>();
export function onProxyChange(cb: ProxyListener) { proxyListeners.add(cb); return () => proxyListeners.delete(cb); }
export function onProxyReady(cb: (mediaId: string) => void) { proxyReadyListeners.add(cb); return () => proxyReadyListeners.delete(cb); }
/** Set when a smooth-preview copy was thrown away; shown in the diagnostics. */
export let proxyProblem = '';
export function proxiesEnabled(): boolean { try { return localStorage.getItem('nne.proxies') !== '0'; } catch { return true; } }
export function setProxiesEnabled(on: boolean) { try { localStorage.setItem('nne.proxies', on ? '1' : '0'); } catch { /* ignore */ } if (on) for (const rt of mediaRT.values()) queueProxy(rt); }
/** Overall state for the status chip: how many copies are being made and how far along they are. */
export function proxySummary(): { active: number; progress: number } {
  let n = 0, p = 0;
  for (const rt of mediaRT.values()) if (rt.proxy && (rt.proxy.state === 'queued' || rt.proxy.state === 'busy')) { n++; p += rt.proxy.p; }
  return { active: n, progress: n ? p / n : 1 };
}

function needsProxy(rt: MediaRT): boolean {
  const r = rt.ref; if (r.kind !== 'video' || !r.w || !r.h) return false;
  // Copies are written to disk where possible; without disk storage they live in memory, so only smaller clips qualify.
  if (r.dur > 4 * 3600) return false;
  if (!hasOpfs() && (r.dur > 900 || r.size > 1.5e9)) return false;
  const bitrate = (r.size * 8) / Math.max(1, r.dur);
  return Math.max(r.w, r.h) > 1280 || r.fps > 31 || bitrate > 15e6;
}

const proxyQueue: MediaRT[] = []; let proxyRunning = false;
export function queueProxy(rt: MediaRT) {
  if (!proxiesEnabled() || rt.proxyUrl || rt.proxy || !needsProxy(rt)) return;
  rt.proxy = { state: 'queued', p: 0 }; proxyQueue.push(rt); proxyListeners.forEach(f => f());
  void runProxyQueue();
}
async function runProxyQueue() {
  if (proxyRunning) return; proxyRunning = true;
  try {
    while (proxyQueue.length) {
      const rt = proxyQueue.shift()!;
      if (!mediaRT.has(rt.ref.id)) continue;
      try { await makeProxy(rt); } catch { rt.proxy = { state: 'failed', p: 0 }; }
      proxyListeners.forEach(f => f());
    }
  } finally { proxyRunning = false; }
}
async function makeProxy(rt: MediaRT) {
  const r = rt.ref; rt.proxy = { state: 'busy', p: 0 };
  const land = r.w >= r.h; const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  const k = Math.min(1, PROXY_LONG / Math.max(r.w, r.h));
  const W = even(r.w * k), H = even(r.h * k), fps = Math.min(30, r.fps || 30), bitrate = 3_000_000;
  // MP4/H.264 is the best choice where available (hardware decoding everywhere); otherwise WebM.
  let fmt: Mp4OutputFormat | WebMOutputFormat = new Mp4OutputFormat();
  let codec = await getFirstEncodableVideoCodec(['avc'], { width: W, height: H, bitrate, frameRate: fps });
  let mime = 'video/mp4';
  if (!codec) { fmt = new WebMOutputFormat(); codec = await getFirstEncodableVideoCodec(['vp9', 'vp8'], { width: W, height: H, bitrate, frameRate: fps }); mime = 'video/webm'; }
  if (!codec) throw new Error('no encoder');
  const input = new Input({ source: new BlobSource(rt.file), formats: ALL_FORMATS });
  // Write to a file in the app's private storage when possible so long videos don't fill memory.
  await sweepProxies();
  let target: BufferTarget | StreamTarget = new BufferTarget();
  let handle: FileSystemFileHandle | null = null; let dir: FileSystemDirectoryHandle | null = null;
  try {
    dir = await proxyDir();
    if (dir) {
      handle = await dir.getFileHandle(`${r.id}-${Date.now()}.${mime === 'video/mp4' ? 'mp4' : 'webm'}`, { create: true });
      const ws = await handle.createWritable();
      target = new StreamTarget(ws as unknown as WritableStream<never>, { chunked: true, chunkSize: 8 * 1024 * 1024 });
    }
  } catch { handle = null; target = new BufferTarget(); }
  const output = new Output({ format: fmt, target });
  const kbps = r.dur > 1200 ? 1_800_000 : bitrate;
  const conv = await Conversion.init({
    input, output,
    video: { ...(land ? { width: W } : { height: H }), codec, bitrate: kbps, frameRate: fps, keyFrameInterval: 1, forceTranscode: true },
    audio: { bitrate: 96_000 },
  });
  if (!conv.isValid) throw new Error('conversion not possible');
  let lastEmit = 0;
  conv.onProgress = p => { rt.proxy = { state: 'busy', p }; if (p - lastEmit > 0.01) { lastEmit = p; proxyListeners.forEach(f => f()); } };
  try {
    // Stay out of the way: pause the conversion whenever the preview is playing.
    for (;;) {
      const ac = new AbortController();
      const watch = setInterval(() => { if (store.playing) ac.abort(); }, 200);
      try { await conv.execute({ pauseSignal: ac.signal }); } finally { clearInterval(watch); }
      if (conv.state === 'done') break;
      while (store.playing) await new Promise(res => setTimeout(res, 300));
    }
    if (!mediaRT.has(r.id)) { if (handle) await dir!.removeEntry(handle.name).catch(() => {}); return; }
    let blob: Blob;
    if (handle) { const f = await handle.getFile(); blob = new Blob([f], { type: mime }); }
    else { const buf = (target as BufferTarget).buffer; if (!buf) throw new Error('empty proxy'); blob = new Blob([buf], { type: mime }); }
    if (!blob.size) throw new Error('empty proxy');
    // Before the copy is used, check that this system really shows it as a picture. Some graphics drivers decode it as noise;
    // then the original file is used instead (and no more copies are made on this machine).
    const url = URL.createObjectURL(blob);
    const bad = await videoFrameIsGarbled(url);
    if (bad !== false) {
      URL.revokeObjectURL(url);
      if (bad === true) { proxyProblem = 'The smooth-preview copy decoded as noise on this graphics driver, so originals are used.'; try { localStorage.setItem('nne.proxies', '0'); } catch { /* ignore */ } }
      else proxyProblem = 'The smooth-preview copy could not be played here, so originals are used.';
      if (handle) await dir!.removeEntry(handle.name).catch(() => {});
      rt.proxy = { state: 'failed', p: 0 };
      return;
    }
    rt.proxyBlob = blob; rt.proxyUrl = url;
    rt.proxy = { state: 'ready', p: 1 };
    proxyReadyListeners.forEach(f => f(r.id));
  } catch (e) {
    if (handle) await dir!.removeEntry(handle.name).catch(() => {});
    throw e;
  }
}
