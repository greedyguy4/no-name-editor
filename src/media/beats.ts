import { Input, ALL_FORMATS, BlobSource } from 'mediabunny';
import { audioBuffers } from '../engine/sound';
import type { Clip } from '../core/types';
import { mediaRT } from './media';

/**
 * Beat detection: onset strength from a low-band + full-band energy envelope (10 ms hop),
 * tempo from autocorrelation (70–180 BPM), phase from the best-matching comb → a regular beat grid
 * mapped back onto the timeline (honours clip start, in-point and speed).
 */
export async function detectBeats(c: Clip): Promise<number[]> {
  const rt = c.media ? mediaRT.get(c.media) : undefined;
  if (!rt) throw new Error('That media is offline');
  const input = new Input({ source: new BlobSource(rt.file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error('There is no audio in that clip');
    const spd = c.p.spd ?? 1;
    const s0 = c.src, s1 = c.src + c.dur * spd;
    const HOP = 0.01; const n = Math.ceil((s1 - s0) / HOP) + 2;
    const low = new Float32Array(n), full = new Float32Array(n), cnt = new Float32Array(n);
    let lp = 0, tick = 0;
    for await (const { buffer, timestamp } of audioBuffers(rt.file, track, s0, s1)) {
      const sr = buffer.sampleRate; const len = buffer.length; const ch = buffer.numberOfChannels;
      const data = [...Array(ch).keys()].map(i => buffer.getChannelData(i));
      const a = 1 - Math.exp((-2 * Math.PI * 160) / sr); // one-pole low-pass ≈160 Hz (kick / bass)
      for (let i = 0; i < len; i++) {
        let v = 0; for (let k = 0; k < ch; k++) v += data[k][i]; v /= ch;
        lp += a * (v - lp);
        const idx = Math.floor((timestamp + i / sr - s0) / HOP); if (idx < 0 || idx >= n) continue;
        low[idx] += lp * lp; full[idx] += v * v; cnt[idx]++;
      }
      if (++tick % 30 === 0) await new Promise(r => setTimeout(r, 0));
    }
    // onset strength: positive log-energy difference vs. short running mean
    const env = new Float32Array(n);
    const le = (x: number, k: number) => Math.log1p(1000 * Math.sqrt(x / Math.max(1, k)));
    for (let i = 0; i < n; i++) env[i] = 0.65 * le(low[i], cnt[i]) + 0.35 * le(full[i], cnt[i]);
    const onset = new Float32Array(n);
    for (let i = 1; i < n; i++) {
      let m = 0, k = 0; for (let j = Math.max(0, i - 8); j < i; j++) { m += env[j]; k++; }
      onset[i] = Math.max(0, env[i] - m / Math.max(1, k));
    }
    // tempo via autocorrelation
    const minLag = Math.round(60 / 180 / HOP), maxLag = Math.round(60 / 70 / HOP);
    let bestLag = 0, bestScore = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let s = 0; for (let i = lag; i < n; i++) s += onset[i] * onset[i - lag];
      // mild preference for ~120 BPM to avoid half/double tempo flips
      const bpm = 60 / (lag * HOP); s *= 1 + 0.15 * Math.exp(-Math.pow((bpm - 120) / 40, 2));
      if (s > bestScore) { bestScore = s; bestLag = lag; }
    }
    if (!bestLag || bestScore <= 0) return [];
    // phase: which offset in [0, lag) collects the most onset energy
    let bestPhase = 0, bestSum = -1;
    for (let ph = 0; ph < bestLag; ph++) { let s = 0; for (let i = ph; i < n; i += bestLag) s += onset[i]; if (s > bestSum) { bestSum = s; bestPhase = ph; } }
    const beats: number[] = [];
    for (let i = bestPhase; i < n - 1; i += bestLag) {
      const src = s0 + i * HOP; const t = c.start + (src - c.src) / spd;
      if (t >= c.start - 1e-6 && t < c.start + c.dur) beats.push(Math.round(t * 1000) / 1000);
    }
    return beats.slice(0, 2000);
  } finally { input.dispose?.(); }
}
