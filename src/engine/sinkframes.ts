// A second way to get video frames for the live preview: decode them with WebCodecs (through mediabunny) instead of playing
// the file in a <video> element. It is the fallback for systems whose built-in player can't open a file (large H.264 on some
// Linux set-ups), is too slow to start, or hands back a picture that is only noise. Frames arrive asynchronously, so the
// newest one decoded so far is shown while the one for the current time is being fetched.

import { Input, ALL_FORMATS, BlobSource, CanvasSink } from 'mediabunny';

type Frame = HTMLCanvasElement | OffscreenCanvas;

export class SinkFrames {
  private input: Input | null = null;
  private sink: CanvasSink | null = null;
  private opening: Promise<void> | null = null;
  private busy = false;
  private target = -1;                       // the time the caller wants now
  private latest: { t: number; canvas: Frame } | null = null;
  private fps = 30;
  failed = false;
  /** Changes every time a new picture arrives, so the caller knows when to upload again. */
  serial = 0;

  constructor(private blob: Blob, private width: number, private onFrame: () => void) {}

  private open(): Promise<void> {
    return this.opening ??= (async () => {
      try {
        this.input = new Input({ source: new BlobSource(this.blob), formats: ALL_FORMATS });
        const track = await this.input.getPrimaryVideoTrack();
        if (!track || !(await track.canDecode())) throw new Error('cannot decode');
        const st = await track.computePacketStats(30).catch(() => null);
        if (st && st.averagePacketRate > 1) this.fps = Math.min(120, st.averagePacketRate);
        const w = Math.max(2, Math.min(this.width, track.displayWidth));
        this.sink = new CanvasSink(track, { width: w });
      } catch { this.failed = true; }
    })();
  }

  /** The best picture available for source time `t` (null until the first one has been decoded). */
  request(t: number): Frame | null {
    this.target = t;
    if (!this.failed && !this.busy && (!this.latest || Math.abs(this.latest.t - t) > 0.5 / this.fps)) void this.pump();
    return this.latest?.canvas ?? null;
  }

  private async pump() {
    this.busy = true;
    try {
      await this.open();
      while (this.sink && !this.failed) {
        const want = this.target;
        if (this.latest && Math.abs(this.latest.t - want) <= 0.5 / this.fps) break;
        const w = await this.sink.getCanvas(Math.max(0, want));
        if (!w) { this.failed = !this.latest; break; }
        this.latest = { t: w.timestamp, canvas: w.canvas }; this.serial++;
        this.onFrame();
        if (Math.abs(this.target - want) <= 0.5 / this.fps) break;   // else the caller moved on: fetch the newer time
      }
    } catch { this.failed = true; }
    finally { this.busy = false; }
  }

  dispose() { try { this.input?.dispose(); } catch { /* ignore */ } this.input = null; this.sink = null; }
}
