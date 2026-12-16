import { store } from '../core/store';
import { registerFile } from './media';
import type { MediaRef } from '../core/types';

// Procedurally generated sound effects – zero downloads, zero licensing, generated on demand.
const SR = 44100;

function gen(dur: number, fn: (t: number, i: number, n: number) => number): Float32Array {
  const n = Math.floor(dur * SR); const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = fn(i / SR, i, n);
  let peak = 0; for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(out[i]));
  const k = peak > 0 ? 0.9 / peak : 1;
  for (let i = 0; i < n; i++) out[i] *= k;
  // tiny fades to avoid clicks
  const f = Math.min(n >> 1, 220);
  for (let i = 0; i < f; i++) { out[i] *= i / f; out[n - 1 - i] *= i / f; }
  return out;
}

function toWav(data: Float32Array): Blob {
  const buf = new ArrayBuffer(44 + data.length * 2); const v = new DataView(buf);
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + data.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, data.length * 2, true);
  for (let i = 0; i < data.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, data[i])) * 32767, true);
  return new Blob([buf], { type: 'audio/wav' });
}

const rnd = () => Math.random() * 2 - 1;
const TAU = Math.PI * 2;

export interface SoundDef { id: string; name: string; icon: string; dur: number; make: () => Float32Array }

export const SOUNDS: SoundDef[] = [
  { id: 'whoosh', name: 'Whoosh', icon: '〰', dur: 0.9, make: () => { let y = 0, z = 0; return gen(0.9, (t) => {
      const p = t / 0.9; const env = Math.pow(Math.sin(Math.PI * p), 2); const a = 0.015 + 0.3 * Math.sin(Math.PI * p);
      y += a * (rnd() - y); z += a * (y - z); return (y - z) * 6 * env; }); } },
  { id: 'swoosh2', name: 'Fast swipe', icon: '➤', dur: 0.45, make: () => { let y = 0; return gen(0.45, (t) => {
      const p = t / 0.45; const env = Math.pow(Math.sin(Math.PI * Math.min(1, p * 1.2)), 1.5) * (1 - p * 0.4);
      y += (0.05 + 0.5 * p) * (rnd() - y); return y * 3 * env; }); } },
  { id: 'boom', name: 'Impact boom', icon: '💥', dur: 1.6, make: () => { let y = 0, ph = 0; return gen(1.6, (t) => {
      const f = 38 + 90 * Math.exp(-t * 9); ph += (TAU * f) / SR; y += 0.08 * (rnd() - y);
      return (Math.sin(ph) * Math.exp(-t * 2.2) + y * 1.4 * Math.exp(-t * 14)); }); } },
  { id: 'hit', name: 'Hard hit', icon: '▮', dur: 0.5, make: () => { let y = 0, ph = 0; return gen(0.5, (t) => {
      ph += (TAU * (55 + 120 * Math.exp(-t * 30))) / SR; y += 0.4 * (rnd() - y);
      return Math.sin(ph) * Math.exp(-t * 9) + y * Math.exp(-t * 28) * 0.9; }); } },
  { id: 'riser', name: 'Riser', icon: '↗', dur: 3, make: () => { let y = 0, ph = 0; return gen(3, (t) => {
      const p = t / 3; ph += (TAU * (180 + 2200 * p * p)) / SR; y += (0.02 + 0.5 * p) * (rnd() - y);
      return (Math.sin(ph) * 0.4 + (rnd() - y) * 0.5 * p) * Math.pow(p, 1.6); }); } },
  { id: 'drop', name: 'Bass drop', icon: '↘', dur: 2, make: () => { let ph = 0; return gen(2, (t) => {
      ph += (TAU * (30 + 190 * Math.exp(-t * 3.5))) / SR; return Math.tanh(Math.sin(ph) * 2.2) * Math.exp(-t * 1.1); }); } },
  { id: 'pop', name: 'Pop', icon: '●', dur: 0.18, make: () => { let ph = 0; return gen(0.18, (t) => {
      ph += (TAU * (200 + 900 * Math.exp(-t * 45))) / SR; return Math.sin(ph) * Math.exp(-t * 28); }); } },
  { id: 'click', name: 'Click', icon: '·', dur: 0.06, make: () => { let y = 0; return gen(0.06, (t) => { y += 0.7 * (rnd() - y); return y * Math.exp(-t * 90); }); } },
  { id: 'zap', name: 'Glitch zap', icon: '⚡', dur: 0.45, make: () => { let f = 400, ph = 0; return gen(0.45, (t, i) => {
      if (i % 1800 === 0) f = 150 + Math.random() * 1800; ph += (TAU * f) / SR;
      return (Math.sign(Math.sin(ph)) * 0.5 + rnd() * 0.25) * (1 - t / 0.45); }); } },
  { id: 'shimmer', name: 'Shimmer', icon: '✦', dur: 1.8, make: () => gen(1.8, (t) => {
      let s = 0; for (let k = 1; k <= 5; k++) s += Math.sin(TAU * 880 * k * 1.01 * t + k) / k;
      return s * Math.exp(-t * 2.2) * (0.7 + 0.3 * Math.sin(TAU * 9 * t)); }) },
  { id: 'ding', name: 'Ding', icon: '🔔', dur: 1.2, make: () => gen(1.2, (t) => (Math.sin(TAU * 1046 * t) + 0.5 * Math.sin(TAU * 1568 * t) + 0.25 * Math.sin(TAU * 2637 * t)) * Math.exp(-t * 4.5)) },
  { id: 'scratch', name: 'Record scratch', icon: '◎', dur: 0.7, make: () => { let ph = 0; return gen(0.7, (t) => {
      const f = 900 * Math.sin(TAU * 3.2 * t) * (1 - t / 0.7) + 120; ph += (TAU * Math.abs(f)) / SR;
      return (Math.sign(Math.sin(ph)) * 0.35 + rnd() * 0.3) * Math.exp(-t * 2.5); }); } },
];

export async function ensureSound(id: string): Promise<MediaRef | null> {
  const def = SOUNDS.find(s => s.id === id); if (!def) return null;
  const existing = Object.values(store.project.media).find(m => m.synth === id);
  if (existing) return existing;
  const blob = toWav(def.make());
  const file = Object.assign(blob, { name: `${def.name}.wav` });
  return registerFile(file, 'audio', { synth: id, name: `${def.name}.wav` });
}

/** After loading a project, rebuild generated sounds (they have no file on disk). */
export async function restoreSynth() {
  const { mediaRT } = await import('./media');
  for (const m of Object.values(store.project.media)) {
    if (!m.synth || mediaRT.has(m.id)) continue;
    const def = SOUNDS.find(s => s.id === m.synth); if (!def) continue;
    const file = Object.assign(toWav(def.make()), { name: m.name });
    await registerFile(file, 'audio', { synth: m.synth, name: m.name, id: m.id });
  }
}
