import { Input, ALL_FORMATS, BlobSource, CanvasSink, AudioBufferSink } from 'mediabunny';
import type { MediaRef } from '../core/types';
import { uid } from '../core/types';
import { store } from '../core/store';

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
}
export const PEAKS_PER_SEC = 40;
export const mediaRT = new Map<string, MediaRT>();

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
