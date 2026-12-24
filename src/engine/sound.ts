// Sound for one clip on Linux (WebKitGTK), played through WebAudio from audio the editor decodes itself.
//
// A media element there can't be relied on for files handed to it from memory (blob: URLs): the data reaches the decoder
// damaged often enough that a normal file fails with a decode error. SoundPlayer offers the few members of
// HTMLMediaElement that the preview engine uses, so the engine drives it, and takes its clock from it, like an element.

import { Input, ALL_FORMATS, BlobSource, AudioBufferSink, type AudioSample, type InputAudioTrack } from 'mediabunny';
import { isWebKitGTK } from '../render/glcanvas';

const AHEAD = 0.6;       // seconds of sound queued in advance
const LEAD = 0.05;       // seconds between the first decoded buffer and the moment it is heard

/** Codecs WebKitGTK's streaming audio decoder handles. Vorbis locks it up for the whole page, FLAC errors out. */
export function canStreamDecode(codec: string | null): boolean {
  return !!codec && (codec === 'aac' || codec === 'opus' || codec === 'mp3' || codec === 'ulaw' || codec === 'alaw' || codec.startsWith('pcm-'));
}

const whole = new WeakMap<Blob, Promise<AudioBuffer>>();
/** The fallback for those codecs: decode the whole file at once (kept, so each file is decoded only once). */
export function decodeWhole(file: Blob, ctx: BaseAudioContext): Promise<AudioBuffer> {
  let p = whole.get(file);
  if (!p) {
    p = file.arrayBuffer().then(b => ctx.decodeAudioData(b));
    p.catch(() => whole.delete(file));
    whole.set(file, p);
  }
  return p;
}

/** Must this track be decoded whole (see above)? Applies to Linux only. */
export const needsWholeDecode = (track: InputAudioTrack) => isWebKitGTK && !canStreamDecode(track.codec);
const anyContext = () => new OfflineAudioContext(1, 1, 48000);

/** A track's decoded sound, buffer by buffer. */
export async function* audioBuffers(file: Blob, track: InputAudioTrack, start?: number, end?: number): AsyncGenerator<{ buffer: AudioBuffer; timestamp: number }, void, unknown> {
  if (needsWholeDecode(track)) yield { buffer: await decodeWhole(file, anyContext()), timestamp: 0 };
  else yield* new AudioBufferSink(track).buffers(start, end);
}

/** The whole-file fallback shaped like the samples the exporter reads. */
export async function* wholeSamples(file: Blob): AsyncGenerator<AudioSample, void, unknown> {
  const b = await decodeWhole(file, anyContext());
  yield {
    sampleRate: b.sampleRate, numberOfChannels: b.numberOfChannels, numberOfFrames: b.length, timestamp: 0,
    copyTo: (to: Float32Array, o: { planeIndex: number }) => to.set(b.getChannelData(o.planeIndex)), close() { /* kept */ },
  } as unknown as AudioSample;
}

interface Source { origin: number; sink: AudioBufferSink | null; input: Input }

export class SoundPlayer extends EventTarget {
  paused = true;
  volume = 1;
  private pos = 0;                          // source time where the current run started (or where it is parked)
  private anchor: number | null = null;     // audio-clock time at which `pos` is heard; null until sound is queued
  private rate = 1;
  private ctx: AudioContext | null = null;
  private out: AudioNode | null = null;
  private nodes = new Set<AudioBufferSourceNode>();
  private run = 0;
  private source: Promise<Source | null> | null = null;
  private gone = false; private silent: boolean;

  constructor(private file: Blob, hasAudio: boolean) { super(); this.silent = !hasAudio; }

  /** A clip without sound is never "ready", so the engine doesn't take its clock from it. */
  get readyState() { return this.silent ? 0 : 4; }
  /** True while a playing clip waits for its first sound: the engine leaves it alone until then. */
  get seeking() { return !this.silent && !this.paused && this.anchor === null; }

  get currentTime() {
    if (this.paused || this.anchor === null || !this.ctx) return this.pos;
    const heard = this.ctx.currentTime - (this.ctx.outputLatency || 0);
    return this.pos + Math.max(0, heard - this.anchor) * this.rate;
  }
  set currentTime(t: number) { this.halt(); this.pos = t; this.start(); }

  get playbackRate() { return this.rate; }
  set playbackRate(r: number) {
    if (r === this.rate) return;
    const at = this.currentTime; this.halt(); this.rate = r; this.pos = at; this.start();
  }

  attach(ctx: AudioContext, out: AudioNode) { this.ctx = ctx; this.out = out; this.start(); }

  play(): Promise<void> {
    if (this.paused) { this.paused = false; this.start(); }
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.pos = this.currentTime; this.paused = true; this.halt();
  }

  // (the engine releases elements with these)
  getAttribute(_name: string) { return this.gone ? null : 'sound'; }
  removeAttribute(_name: string) { this.gone = true; this.halt(); }
  load() { if (this.gone) void this.source?.then(s => { try { s?.input.dispose(); } catch { /* ignore */ } }); }
  remove() { /* never in the document */ }

  private halt() {
    this.run++; this.anchor = null;
    for (const n of this.nodes) { n.onended = null; try { n.stop(); } catch { /* not started */ } n.disconnect(); }
    this.nodes.clear();
  }

  private start() {
    if (this.paused || this.gone || this.silent || !this.ctx || !this.out) return;
    void this.queue(++this.run);
  }

  private open(): Promise<Source | null> {
    return this.source ??= (async () => {
      const input = new Input({ source: new BlobSource(this.file), formats: ALL_FORMATS });
      const audio = await input.getPrimaryAudioTrack();
      if (!audio) { this.silent = true; input.dispose(); return null; }
      // source times are counted from where the picture starts, the same as sinkframes.ts
      const video = await input.getPrimaryVideoTrack();
      const origin = video ? await video.getFirstTimestamp() : Math.max(0, await audio.getFirstTimestamp());
      const stream = canStreamDecode(audio.codec) && await audio.canDecode();
      return { origin, input, sink: stream ? new AudioBufferSink(audio) : null };
    })();
  }

  /** Decode from `pos` onwards and queue the sound a little ahead of the audio clock, until halted. */
  private async queue(run: number) {
    try {
      const src = await this.open();
      const ctx = this.ctx!;
      if (!src || run !== this.run) return;
      const from = this.pos, rate = this.rate;
      /** `t` = where this buffer starts, in seconds after `from`. */
      const add = (buffer: AudioBuffer, t: number) => {
        const anchor = this.anchor ??= ctx.currentTime + LEAD;
        const when = anchor + t / rate;
        const skip = Math.max(0, ctx.currentTime - when) * rate;
        if (skip >= buffer.duration) return;
        const n = ctx.createBufferSource();
        n.buffer = buffer; n.playbackRate.value = rate; n.connect(this.out!);
        n.start(Math.max(when, ctx.currentTime), skip);
        n.onended = () => { this.nodes.delete(n); n.disconnect(); };
        this.nodes.add(n);
      };
      if (!src.sink) {
        const all = await decodeWhole(this.file, ctx);
        if (run === this.run) add(all, -from);
        return;
      }
      for await (const { buffer, timestamp } of src.sink.buffers(src.origin + from)) {
        if (run !== this.run) return;
        const t = timestamp - src.origin - from;
        add(buffer, t);
        while (run === this.run && this.anchor !== null && this.anchor + t / rate - ctx.currentTime > AHEAD) {
          await new Promise(r => setTimeout(r, 100));
        }
        if (run !== this.run) return;
      }
    } catch {
      if (run === this.run && !this.gone) { this.silent = true; this.dispatchEvent(new Event('error')); }
    }
  }
}
