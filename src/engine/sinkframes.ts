// Preview frames decoded with WebCodecs (through mediabunny), so no <video> element takes part in drawing the picture.
//
// On Linux (WebKitGTK) this is the only picture path. Painting a <video> element there runs a GPU conversion for every
// frame that can hand back noise, or nothing at all. Elsewhere it is the fallback for files the built-in player can't open.
//
// Decoding is streamed: one decoder walks forward through the file as playback moves, so each frame is decoded once. It is
// restarted only when the wanted time jumps (a seek, a loop, a step backwards). Frames arrive asynchronously; the canvas
// keeps the last picture until the next one is ready.

import { Input, ALL_FORMATS, BlobSource, VideoSampleSink, EncodedPacketSink, type VideoSample } from 'mediabunny';

const EPS = 1e-3;
const JUMP = 1.5;          // seconds: asking this much further ahead than last time is a seek, not playback
const LAG_SHOW = 90;       // ms: when decoding falls behind, still show a picture this often
const BEHIND = 1;          // seconds behind at which a later keyframe is looked for, to skip ahead to

export class SinkFrames {
  private input: Input | null = null;
  private sink: VideoSampleSink | null = null;
  private packets: EncodedPacketSink | null = null;
  private checkedAt = 0;
  private opening: Promise<void> | null = null;
  private frames: AsyncGenerator<VideoSample, void, unknown> | null = null;
  private ahead: VideoSample | null = null;       // decoded early: its time hasn't come yet
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private first = 0; private dw = 0; private dh = 0;
  private from = 0; private to = -1;               // the stretch of the clip the picture on the canvas covers
  private target = 0;
  private restart = true;                          // (re)start the decoder at the target
  private drawn = false;                           // the running decoder has put a picture on the canvas
  private ended = false;
  private busy = false; private gone = false;
  private shownAt = 0;
  failed = false;
  /** Changes every time a new picture arrives, so the caller knows when to upload it again. */
  serial = 0;

  /** `size` is the long side of the picture wanted, in pixels. */
  constructor(private blob: Blob, private size: number, private onChange: () => void) {}

  resize(size: number) {
    if (size > this.size * 1.2) this.restart = true;          // decode this spot again, sharper
    else if (size > this.size * 0.8) return;
    this.size = size;
  }

  /** The newest picture for source time `t` (null until the first one has been decoded). */
  request(t: number): HTMLCanvasElement | null {
    if (t < this.from - EPS || t > this.target + JUMP) this.restart = true;
    this.target = t;
    const current = t < this.to - EPS || (this.ended && t >= this.from);
    if (!this.failed && !this.busy && (this.restart || !current)) void this.pump();
    return this.serial ? this.canvas : null;
  }

  private open(): Promise<void> {
    return this.opening ??= (async () => {
      this.input = new Input({ source: new BlobSource(this.blob), formats: ALL_FORMATS });
      const track = await this.input.getPrimaryVideoTrack();
      if (!track || !(await track.canDecode())) throw new Error('cannot decode');
      this.first = await track.getFirstTimestamp();
      this.dw = track.displayWidth; this.dh = track.displayHeight;
      this.sink = new VideoSampleSink(track);
      this.packets = new EncodedPacketSink(track);
    })();
  }

  private stop() {
    this.ahead?.close(); this.ahead = null;
    void this.frames?.return().catch(() => { /* already closed */ });
    this.frames = null;
  }

  private async pump() {
    this.busy = true;
    try {
      await this.open();
      while (this.sink && !this.gone) {
        if (this.restart) {
          this.stop();
          this.restart = false; this.drawn = false; this.ended = false;
          this.from = this.target; this.to = -1;
          this.frames = this.sink.samples(this.first + Math.max(0, this.target));
        }
        let s = this.ahead; this.ahead = null;
        if (!s) {
          const r = await this.frames!.next();
          if (r.done) { this.ended = true; break; }
          s = r.value;
        }
        if (this.gone || this.restart) { s.close(); continue; }     // the caller jumped while this was decoding
        const want = this.first + this.target;                      // (read again: it moves while decoding)
        if (this.drawn && s.timestamp > want + EPS) { this.ahead = s; this.to = s.timestamp - this.first; break; }
        const end = s.timestamp + s.duration;
        const late = end <= want + EPS;                             // a frame playback has already passed
        const now = performance.now();
        // a slow machine must not drift further and further behind the sound: jump to a keyframe that is closer
        if (want - end > BEHIND && now - this.checkedAt > 500) {
          this.checkedAt = now;
          const key = await this.packets!.getKeyPacket(want, { metadataOnly: true });
          if (key && key.timestamp > end + BEHIND / 2) { s.close(); this.restart = true; continue; }
        }
        if (late && now - this.shownAt < LAG_SHOW) { s.close(); continue; }
        this.paint(s);
        this.from = s.timestamp - this.first; this.to = end - this.first;
        s.close();
        this.drawn = true; this.shownAt = now; this.serial++;
        this.onChange();
        if (!late) break;
      }
    } catch {
      if (!this.gone) { this.failed = true; this.onChange(); }
    } finally { this.busy = false; }
  }

  private paint(s: VideoSample) {
    const k = Math.min(1, this.size / Math.max(this.dw, this.dh));
    const w = Math.max(2, Math.round(this.dw * k)), h = Math.max(2, Math.round(this.dh * k));
    const cv = this.canvas ??= document.createElement('canvas');
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    // willReadFrequently keeps the canvas in ordinary memory, so the upload to WebGL never goes through a shared GPU buffer
    this.ctx ??= cv.getContext('2d', { alpha: false, willReadFrequently: true })!;
    s.draw(this.ctx, 0, 0, w, h);
  }

  dispose() {
    this.gone = true;
    this.stop();
    try { this.input?.dispose(); } catch { /* ignore */ }
    this.input = null; this.sink = null; this.packets = null;
  }
}
