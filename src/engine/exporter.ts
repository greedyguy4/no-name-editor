import { createGLCanvas, isWebKitGTK, type GLCanvas } from '../render/glcanvas';
import {
  Input, ALL_FORMATS, BlobSource, CanvasSink, AudioSampleSink, Output, Mp4OutputFormat, WebMOutputFormat,
  CanvasSource, AudioSampleSource, AudioSample, getFirstEncodableVideoCodec, getFirstEncodableAudioCodec,
  type WrappedCanvas,
} from 'mediabunny';
import { needsWholeDecode, wholeSamples } from './sound';
import type { Project, Clip } from '../core/types';
import { Compositor } from '../render/compositor';
import { buildLayers, visibleClips, preRoll, type Provider, type SourceInfo } from '../render/layers';
import { srcTimeAt, valueAt, clipEnd, hexToRgb, projectDuration } from '../core/clipmath';
import { clamp } from '../core/ease';
import { getRT, hasRT } from './rt';
import type { OutSink } from './sink';

export interface ExportOpts {
  res: number;                 // short side in px (0 = project size)
  fps: number;
  quality: 'medium' | 'high' | 'max';
  audio: boolean;
  format: 'mp4' | 'webm';
}

/** A reusable offscreen renderer, so many short renders don't each pay for GL start-up. */
export interface Rig { canvas: GLCanvas; comp: Compositor }
export function createRig(): Rig {
  const canvas = createGLCanvas(16, 16);
  return { canvas, comp: new Compositor(canvas, { float: true, preserve: true }) };
}
/** Render only part of the timeline (used for the preview cache). */
export interface RangeOpts {
  t0: number; t1: number;
  rig?: Rig;                    // reuse this renderer instead of making (and destroying) one
  preview?: boolean;            // read small preview copies of clips where they exist
  keyInt?: number;              // seconds between keyframes
  gate?: () => Promise<void>;   // awaited every few frames; lets the caller pause the render
}

export interface ExportInfo { codec: string; audioCodec: string | null; w: number; h: number; frames: number }

const SR = 48000;
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
const yieldTask = () => new Promise<void>(res => { const c = new MessageChannel(); c.port1.onmessage = () => res(); c.port2.postMessage(0); });

// ------------------------------------------------------------------ video feed
class VideoFeed {
  private it: AsyncGenerator<WrappedCanvas | null, void, unknown>;
  private constructor(private input: Input, it: AsyncGenerator<WrappedCanvas | null, void, unknown>) { this.it = it; }
  static async create(clip: Clip, f0: number, f1: number, fps: number, longEdge: number, preview = false): Promise<VideoFeed> {
    const rt = getRT(clip.media!)!;
    const input = new Input({ source: new BlobSource(preview && rt.proxyBlob ? rt.proxyBlob : rt.file), formats: ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error(`${rt.ref.name} has no video`);
    const first = await track.getFirstTimestamp();
    const dur = rt.ref.dur;
    const opts: ConstructorParameters<typeof CanvasSink>[1] = { poolSize: 3 };
    const native = Math.max(track.displayWidth, track.displayHeight);
    const f = preview ? 1.25 : 2;      // previews don't need the extra detail
    if (native > longEdge * f) { const to = Math.round(longEdge * f); if (track.displayWidth >= track.displayHeight) opts.width = to; else opts.height = to; }
    const sink = new CanvasSink(track, opts);
    function* stamps() {
      for (let f = f0; f <= f1; f++) {
        const lt = Math.min(f / fps - clip.start, clip.dur);
        yield first + clamp(srcTimeAt(clip, lt), 0, Math.max(0, dur - 1e-3));
      }
    }
    return new VideoFeed(input, sink.canvasesAtTimestamps(stamps()));
  }
  async next(): Promise<WrappedCanvas | null> { const r = await this.it.next(); return r.done ? null : r.value; }
  close() { void this.it.return(); try { this.input.dispose(); } catch { /* ignore */ } }
}

// ---------------------------------------------------------------- audio feed
class AudioReader {
  private chunks: { s0: number; len: number; ch: Float32Array[] }[] = [];
  private cur = 0; private done = false;
  sr = SR; first = 0;
  private constructor(private input: Input, private gen: AsyncGenerator<AudioSample, void, unknown>) {}
  static async create(clip: Clip, startSrc: number, endSrc: number): Promise<AudioReader | null> {
    const rt = getRT(clip.media!); if (!rt) return null;
    const input = new Input({ source: new BlobSource(rt.file), formats: ALL_FORMATS });
    const track = await input.getPrimaryAudioTrack();
    const whole = !!track && needsWholeDecode(track);        // Linux, Vorbis and FLAC (see sound.ts)
    if (!track || (!whole && !(await track.canDecode()))) { input.dispose(); return null; }
    const first = whole ? 0 : await track.getFirstTimestamp();
    // AudioSample (WebCodecs) rather than AudioBuffer: works inside a worker too
    const samples = whole ? wholeSamples(rt.file) : new AudioSampleSink(track).samples(Math.max(0, first + startSrc - 0.25), first + endSrc + 0.25);
    const r = new AudioReader(input, samples);
    r.first = first;
    return r;
  }
  async need(frame: number) {
    while (!this.done) {
      const last = this.chunks[this.chunks.length - 1];
      if (last && last.s0 + last.len > frame) return;
      const n = await this.gen.next();
      if (n.done) { this.done = true; return; }
      const b = n.value; this.sr = b.sampleRate;
      const ch: Float32Array[] = [];
      for (let c = 0; c < Math.min(2, b.numberOfChannels); c++) {
        const a = new Float32Array(b.numberOfFrames); b.copyTo(a, { planeIndex: c, format: 'f32-planar' }); ch.push(a);
      }
      this.chunks.push({ s0: Math.round(b.timestamp * b.sampleRate), len: b.numberOfFrames, ch });
      b.close();
    }
  }
  private at(c: number, i: number): number {
    const ch = this.chunks;
    while (this.cur > 0 && ch[this.cur].s0 > i) this.cur--;
    while (this.cur < ch.length - 1 && ch[this.cur].s0 + ch[this.cur].len <= i) this.cur++;
    const k = ch[this.cur]; if (!k || i < k.s0 || i >= k.s0 + k.len) return 0;
    return k.ch[Math.min(c, k.ch.length - 1)][i - k.s0];
  }
  sample(c: number, pos: number): number {
    const i = Math.floor(pos), f = pos - i; const a = this.at(c, i);
    return a + (this.at(c, i + 1) - a) * f;
  }
  trim(minFrame: number) {
    while (this.chunks.length > 2 && this.chunks[0].s0 + this.chunks[0].len < minFrame - 8) { this.chunks.shift(); this.cur = Math.max(0, this.cur - 1); }
  }
  close() { void this.gen.return(); try { this.input.dispose(); } catch { /* ignore */ } }
}

function audioClips(p: Project): Clip[] {
  const out: Clip[] = [];
  for (const id in p.clips) {
    const c = p.clips[id];
    if (c.kind !== 'audio' && c.kind !== 'video') continue;
    const m = p.media[c.media ?? '']; if (!m || !m.hasAudio || !hasRT(m.id) || c.mute) continue;
    const tr = p.tracks.find(t => t.id === c.track); if (!tr || tr.mute || (tr.kind === 'v' && tr.hide)) continue;
    out.push(c);
  }
  return out;
}

class Mixer {
  private readers = new Map<string, AudioReader | null>();
  constructor(private p: Project, readonly clips: Clip[], private tEnd = Infinity) {}
  private gain(c: Clip, lt: number): number {
    let g = valueAt(c, 'vol', clamp(lt, 0, c.dur));
    if (c.fadeIn && c.fadeIn > 0) g *= clamp(lt / c.fadeIn, 0, 1);
    if (c.fadeOut && c.fadeOut > 0) g *= clamp((c.dur - lt) / c.fadeOut, 0, 1);
    return g;
  }
  /** Returns planar stereo [L…, R…] for n frames starting at t0 seconds. */
  async block(t0: number, n: number): Promise<Float32Array> {
    const out = new Float32Array(n * 2); const t1 = t0 + n / SR;
    for (const c of this.clips) {
      if (c.start >= t1 || clipEnd(c) <= t0) continue;
      let r = this.readers.get(c.id);
      if (r === undefined) {
        // start reading where this block starts, not at the beginning of the clip
        const l0 = clamp(t0 - c.start, 0, c.dur), l1 = clamp(this.tEnd - c.start, 0, c.dur);
        r = await AudioReader.create(c, l0 <= 0 ? c.src : srcTimeAt(c, l0), srcTimeAt(c, l1)); this.readers.set(c.id, r);
      }
      if (!r) continue;
      const j0 = Math.max(0, Math.ceil((c.start - t0) * SR)), j1 = Math.min(n, Math.floor((clipEnd(c) - t0) * SR));
      if (j1 <= j0) continue;
      const pos = (j: number) => (r!.first + srcTimeAt(c, t0 + j / SR - c.start)) * r!.sr;
      await r.need(pos(j1 - 1) + 4);
      const GS = 64; const gains: number[] = [];
      for (let j = j0; j < j1 + GS; j += GS) gains.push(this.gain(c, t0 + j / SR - c.start));
      for (let j = j0; j < j1; j++) {
        const k = (j - j0) / GS, ki = Math.floor(k), g = gains[ki] + (gains[ki + 1] - gains[ki]) * (k - ki);
        const pp = pos(j);
        out[j] += g * r.sample(0, pp); out[n + j] += g * r.sample(1, pp);
      }
      r.trim(pos(j0));
    }
    for (let i = 0; i < out.length; i++) { // soft limiter
      const x = out[i], a = Math.abs(x);
      if (a > 0.9) out[i] = Math.sign(x) * (0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1));
    }
    return out;
  }
  close() { for (const r of this.readers.values()) r?.close(); }
}

// ----------------------------------------------------------------- provider
class ExportProvider implements Provider {
  cur = new Map<string, WrappedCanvas | null>();
  dims = new Map<string, { w: number; h: number }>();
  constructor(private comp: Compositor) {}
  media(clip: Clip): SourceInfo | null {
    const rt = getRT(clip.media ?? ''); if (!rt) return null;
    const key = 'c:' + clip.id; const has = this.comp.hasTexture(key);
    if (clip.kind === 'image') return has ? { src: null, w: rt.ref.w, h: rt.ref.h } : rt.bitmap ? { src: rt.bitmap, w: rt.bitmap.width, h: rt.bitmap.height } : null;
    const wc = this.cur.get(clip.id);
    if (wc) { const d = { w: wc.canvas.width, h: wc.canvas.height }; this.dims.set(clip.id, d); return { src: wc.canvas as TexImageSource, ...d }; }
    const d = this.dims.get(clip.id);
    return has && d ? { src: null, ...d } : null;
  }
  has(key: string) { return this.comp.hasTexture(key); }
  lut(id: string) { return getRT(id)?.lut ?? null; }
}

// -------------------------------------------------------------------- export
export async function exportProject(
  p: Project, o: ExportOpts, sink: OutSink,
  onProgress: (frac: number, msg: string) => void, signal: AbortSignal, range?: RangeOpts,
): Promise<ExportInfo> {
  const dur = projectDuration(p);
  if (dur <= 0) throw new Error('Nothing to export yet');
  const fps = o.fps;
  const N = Math.max(1, Math.round(dur * fps));
  const F0 = range ? clamp(Math.round(range.t0 * fps), 0, N - 1) : 0;
  const F1 = range ? clamp(Math.round(range.t1 * fps), F0 + 1, N) : N;
  const T0 = F0 / fps, T1 = F1 / fps, NF = F1 - F0;
  const k = o.res > 0 ? o.res / Math.min(p.w, p.h) : 1;
  const W = even(p.w * k), H = even(p.h * k);

  const fmt = o.format === 'webm' ? new WebMOutputFormat() : new Mp4OutputFormat();
  const bpp = o.quality === 'max' ? 0.26 : o.quality === 'high' ? 0.15 : 0.09;
  const bitrate = Math.round(W * H * fps * bpp);
  const vcodec = await getFirstEncodableVideoCodec(fmt.getSupportedVideoCodecs(), { width: W, height: H, bitrate, frameRate: fps });
  if (!vcodec) throw new Error('This device can\'t encode video at this size. Try a lower resolution.');

  const aClips = o.audio ? audioClips(p) : [];
  const acodec = aClips.length ? await getFirstEncodableAudioCodec(fmt.getSupportedAudioCodecs(), { numberOfChannels: 2, sampleRate: SR }) : null;

  const rig = range?.rig;
  const canvas = rig ? rig.canvas : createGLCanvas(W, H);
  if (rig) { canvas.width = W; canvas.height = H; }
  const comp = rig ? rig.comp : new Compositor(canvas, { float: true, preserve: true });
  comp.setSize(W, H);
  const prov = new ExportProvider(comp);

  const output = new Output({ format: fmt, target: sink.target });
  // On WebKitGTK a frame is taken from a 2D canvas that the finished picture was copied into, never straight from the WebGL canvas.
  const bridge = isWebKitGTK && typeof document !== 'undefined' ? document.createElement('canvas') : null;
  const bctx = bridge ? bridge.getContext('2d', { alpha: false }) : null;
  if (bridge) { bridge.width = W; bridge.height = H; }
  const vsrc = new CanvasSource(bridge ?? canvas, { codec: vcodec, bitrate, keyFrameInterval: range?.keyInt ?? 2 });
  output.addVideoTrack(vsrc, { frameRate: fps });
  let asrc: AudioSampleSource | null = null;
  if (acodec) { asrc = new AudioSampleSource({ codec: acodec, bitrate: 192_000 }); output.addAudioTrack(asrc); }
  await output.start();

  const mixer = new Mixer(p, aClips, T1);
  const feeds = new Map<string, VideoFeed>();
  const [bgr, bgg, bgb] = hexToRgb(p.bg);
  const AB = SR / 2; const totalA = Math.ceil(NF / fps * SR); let audioDone = 0;
  const lastFrameOf = (c: Clip) => Math.min(F1 - 1, Math.ceil(clipEnd(c) * fps - 1e-6) - 1);

  try {
    for (let f = F0; f < F1; f++) {
      if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
      const t = f / fps;
      const vis = visibleClips(p, t);
      prov.cur.clear();
      for (const c of vis) {
        if (c.kind !== 'video' || !hasRT(c.media ?? '')) continue;
        let feed = feeds.get(c.id);
        if (!feed) { feed = await VideoFeed.create(c, f, Math.max(f, lastFrameOf(c)), fps, Math.max(W, H), !!range?.preview); feeds.set(c.id, feed); }
        prov.cur.set(c.id, await feed.next());
        if (f >= lastFrameOf(c)) { feed.close(); feeds.delete(c.id); comp.dropTexture('c:' + c.id); }
      }
      const layers = buildLayers(p, t, prov);
      comp.render(layers, [bgr, bgg, bgb], p.w, p.h);
      if (bctx) bctx.drawImage(canvas as CanvasImageSource, 0, 0, W, H);
      await vsrc.add((f - F0) / fps, 1 / fps);

      if (asrc) {
        while (audioDone < totalA && audioDone / SR < (f - F0 + 1) / fps + 0.25) {
          const n = Math.min(AB, totalA - audioDone);
          const data = await mixer.block(T0 + audioDone / SR, n);
          const s = new AudioSample({ data, format: 'f32-planar', numberOfChannels: 2, sampleRate: SR, timestamp: audioDone / SR });
          await asrc.add(s); s.close(); audioDone += n;
        }
      }
      if (f % 6 === 0) { onProgress((f - F0 + 1) / NF, `Rendering frame ${f - F0 + 1} of ${NF}`); await yieldTask(); if (range?.gate) await range.gate(); }
    }
    if (asrc) while (audioDone < totalA) {
      const n = Math.min(AB, totalA - audioDone);
      const data = await mixer.block(T0 + audioDone / SR, n);
      const s = new AudioSample({ data, format: 'f32-planar', numberOfChannels: 2, sampleRate: SR, timestamp: audioDone / SR });
      await asrc.add(s); s.close(); audioDone += n;
    }
    onProgress(1, 'Finishing file…');
    await output.finalize();
  } catch (e) {
    try { await output.cancel(); } catch { /* ignore */ }
    await sink.abort();
    throw e;
  } finally {
    for (const fd of feeds.values()) fd.close();
    mixer.close(); if (!rig) comp.dispose();
  }
  void preRoll;
  return { codec: vcodec, audioCodec: acodec, w: W, h: H, frames: NF };
}
