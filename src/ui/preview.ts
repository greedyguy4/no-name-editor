import { h, icon, btn, toast, fmtTC } from './dom';
import { store } from '../core/store';
import { Engine } from '../engine/playback';
import { clipBox, visibleClips } from '../render/layers';
import { ASPECTS, type Clip } from '../core/types';
import { DND, type Payload } from './library';
import { openCanvas, openAbout } from './dialogs';
import { previewCache, segIndex } from '../engine/cache';
import type { PlayRange } from './anim';

type Handle = 'tl' | 'tr' | 'bl' | 'br' | 't' | 'b' | 'l' | 'r' | 'rot' | 'move';

export interface PreviewHooks {
  dropPayload(p: Payload, clipId: string | null): void;
  dropFiles(files: File[]): void;
}

const dims = (id: string) => store.project.media[id] ?? null;

export class Preview {
  readonly el: HTMLElement;
  readonly engine: Engine;
  private stage: HTMLElement; private frame: HTMLElement; private canvas: HTMLCanvasElement;
  private gizmo: HTMLElement; private guideV: HTMLElement; private guideH: HTMLElement; private safe: HTMLElement;
  private perfChip!: HTMLButtonElement;
  private playBtn!: HTMLButtonElement; private timeEl!: HTMLElement; private loopBtn!: HTMLButtonElement; private safeBtn!: HTMLButtonElement;
  private aspectBtns: HTMLButtonElement[] = [];
  private k = 1; private frameKey = ''; private showSafe = false;

  constructor(private hooks: PreviewHooks) {
    this.canvas = h('canvas', { class: 'pv-canvas' });
    this.guideV = h('div', { class: 'guide v' }); this.guideH = h('div', { class: 'guide h' });
    this.safe = h('div', { class: 'safe', style: 'display:none' }, h('span', null, 'Keep text inside this box'));
    this.gizmo = h('div', { class: 'gizmo', style: 'display:none' });
    for (const hd of ['rot-line', 'tl', 'tr', 'bl', 'br', 't', 'b', 'l', 'r', 'rot'] as const) {
      const e = h('div', { class: hd === 'rot-line' ? 'rot-line' : `hnd ${hd.length === 2 ? 'c' : hd === 'rot' ? 'rot' : 'e'} ${hd}`, dataset: { hnd: hd } });
      if (hd !== 'rot-line') e.addEventListener('pointerdown', ev => this.down(ev, hd as Handle));
      this.gizmo.appendChild(e);
    }
    this.frame = h('div', { class: 'frame' }, this.canvas, this.safe, this.guideV, this.guideH, this.gizmo);
    this.stage = h('div', { class: 'stage' }, this.frame);
    this.el = h('section', { class: 'preview' }, this.stage, this.transport());
    this.stage.appendChild(this.perfChip);       // status badge in the corner of the picture, so it never crowds the controls
    this.engine = new Engine(this.canvas);
    this.engine.onPlayState = p => this.playBtn.replaceChildren(icon(p ? 'pause' : 'play', 20));
    this.engine.onError = m => toast(m, 'error', 6000);
    this.engine.onPerf = () => this.updatePerf();
    window.addEventListener('nne:play-range', e => void this.playRange((e as CustomEvent<PlayRange>).detail));

    this.frame.addEventListener('pointerdown', e => { if (e.target === this.canvas || e.target === this.frame || e.target === this.safe) this.down(e, 'move'); });
    this.frame.addEventListener('dblclick', () => { const c = store.primary; if (c?.kind === 'text') window.dispatchEvent(new CustomEvent('nne:edit-text')); });
    new ResizeObserver(() => this.layout()).observe(this.stage);
    // drops
    this.stage.addEventListener('dragover', e => { const t = e.dataTransfer?.types; if (t && (t.includes(DND) || t.includes('Files'))) { e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; this.frame.classList.add('drop'); } });
    this.stage.addEventListener('dragleave', () => this.frame.classList.remove('drop'));
    this.stage.addEventListener('drop', e => {
      this.frame.classList.remove('drop');
      const raw = e.dataTransfer?.getData(DND);
      if (raw) { e.preventDefault(); const hit = this.hit(e.clientX, e.clientY, true); try { this.hooks.dropPayload(JSON.parse(raw) as Payload, hit?.id ?? null); } catch { /* ignore */ } }
      else if (e.dataTransfer?.files.length) { e.preventDefault(); this.hooks.dropFiles([...e.dataTransfer.files]); }
    });

    store.on(c => {
      if (c === 'time') { this.updateTime(); this.updateGizmo(); }
      else if (c === 'selection') this.updateGizmo();
      else if (c === 'project') { this.layout(); this.updateGizmo(); this.updateAspect(); }
      else if (c === 'ui') { this.layout(); this.updateToggles(); this.updatePerf(); }
    });
    this.layout(); this.updateTime(); this.updateAspect(); this.updateToggles();
  }

  // ---------------------------------------------------------------- transport
  private rangeRun = 0;
  /** Play one short stretch (an animation or a transition), then rest on a frame from inside it. */
  private async playRange(r: PlayRange) {
    const run = ++this.rangeRun;
    this.engine.pause(); this.engine.seek(r.from);
    await this.engine.play();
    let last = r.from;
    const watch = () => {
      if (run !== this.rangeRun || !this.engine.playing) return;
      const t = store.time, end = Math.min(r.to, store.duration - 0.02);
      const wrapped = t < last - 0.2 && t < 0.2;                          // loop mode went back to the start
      if (t >= end || wrapped) { this.engine.pause(); this.engine.seek(r.rest); return; }
      if (t < last - 0.2 || t > last + 1) return;                         // the playhead was moved by hand: leave it alone
      last = Math.max(last, t);
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  }

  private transport(): HTMLElement {
    this.playBtn = btn(icon('play', 20), { class: 'play-btn', title: 'Play / pause (Space)', onclick: () => this.engine.toggle() });
    this.timeEl = h('div', { class: 'time' });
    this.perfChip = h('button', { type: 'button', class: 'chip perf-chip', style: 'display:none', title: 'The preview is running in a lighter mode so it stays smooth. Export is always full quality. Click for details.', onclick: () => openAbout(this.engine) }, 'Light preview');
    this.loopBtn = btn(null, { icon: 'loop', class: 'ghost', title: 'Loop playback', onclick: () => store.set('loop', !store.settings.loop) });
    this.safeBtn = btn(null, { icon: 'safe', class: 'ghost', title: 'Show TikTok / Reels safe zone', onclick: () => { this.showSafe = !this.showSafe; this.updateToggles(); } });
    const quality = h('select', { class: 'pick mini', title: 'Preview quality (export is always full quality)', onchange: () => store.set('previewRes', +quality.value) },
      ...[[0, 'Auto'], [480, 'Low'], [720, 'Med'], [1280, 'High']].map(([v, l]) => h('option', { value: String(v), selected: store.settings.previewRes === v }, l)));
    const asp = h('div', { class: 'aspects' }, ...['9:16', '16:9', '1:1', '4:5'].map(id => {
      const a = ASPECTS.find(x => x.id === id)!;
      const b = h('button', { class: 'chip', type: 'button', title: a.name, onclick: () => { store.setAspect(a.w, a.h); } }, id);
      b.dataset.id = id; this.aspectBtns.push(b); return b;
    }), btn(null, { icon: 'gear', class: 'ghost mini', title: 'Canvas size & project settings', onclick: () => openCanvas() }));
    return h('div', { class: 'transport' },
      asp, h('span', { class: 'grow' }),
      btn(null, { icon: 'skipS', class: 'ghost', title: 'Go to start (Home)', onclick: () => this.engine.seek(0) }),
      btn(null, { icon: 'stepB', class: 'ghost', title: 'Previous frame (←)', onclick: () => this.engine.step(-1) }),
      this.playBtn,
      btn(null, { icon: 'stepF', class: 'ghost', title: 'Next frame (→)', onclick: () => this.engine.step(1) }),
      btn(null, { icon: 'skipE', class: 'ghost', title: 'Go to end (End)', onclick: () => { this.engine.pause(); this.engine.seek(store.duration); } }),
      this.timeEl, h('span', { class: 'grow' }), this.safeBtn, this.loopBtn, quality);
  }
  private updatePerf() {
    const e = this.engine; const live = previewCache.mode === 'live';
    const ov = previewCache.overall(); const here = previewCache.partProgress(segIndex(store.time));
    let text = '', tip = '';
    if (e.waiting) { text = `Rendering ${Math.round(Math.max(0, here) * 100)}%`; tip = 'Getting this part of the edit ready so it plays smoothly. Playback continues by itself.'; }
    else if (e.rendered) { text = 'Rendered'; tip = 'Playing a pre-rendered copy of your edit so it stays smooth. Export is always full quality. Click for details.'; }
    else if (!live && ov.busy && ov.ready < ov.total) { text = `Rendering ${Math.round(ov.p * 100)}%`; tip = 'Rendering your edit in the background so playback is smooth. You can keep editing; changes are re-rendered automatically.'; }
    else if (live && e.reduced && store.settings.previewRes === 0) { text = 'Light'; tip = 'The preview is running in a lighter mode so it stays smooth. Export is always full quality. Click for details.'; }
    this.perfChip.style.display = text ? '' : 'none';
    if (text) { this.perfChip.textContent = text; this.perfChip.title = tip; }
  }
  private updateTime() {
    this.timeEl.textContent = '';
    this.timeEl.append(h('b', null, fmtTC(store.time, store.project.fps)), h('span', { class: 'dim' }, fmtTC(store.duration, store.project.fps)));
  }
  private updateToggles() { this.loopBtn.classList.toggle('on', store.settings.loop); this.safeBtn.classList.toggle('on', this.showSafe); this.safe.style.display = this.showSafe ? '' : 'none'; }
  private updateAspect() {
    const p = store.project; const r = p.w / p.h;
    for (const b of this.aspectBtns) { const a = ASPECTS.find(x => x.id === b.dataset.id)!; b.classList.toggle('on', Math.abs(a.w / a.h - r) < 0.002); }
  }

  // ------------------------------------------------------------------ layout
  layout() {
    const p = store.project; const box = this.stage.getBoundingClientRect();
    const pad = 14; const bw = Math.max(40, box.width - pad * 2), bh = Math.max(40, box.height - pad * 2);
    const k = Math.min(bw / p.w, bh / p.h);
    const fw = Math.floor(p.w * k), fh = Math.floor(p.h * k);
    const key = `${fw}x${fh}|${p.w}x${p.h}`;
    this.k = fw / p.w;
    if (key !== this.frameKey) {
      this.frameKey = key;
      this.frame.style.width = fw + 'px'; this.frame.style.height = fh + 'px';
      this.canvas.style.width = fw + 'px'; this.canvas.style.height = fh + 'px';
      this.updateGizmo();
    }
    this.engine.applySize({ w: fw, h: fh });
    // safe-zone rectangle (TikTok / Reels: top bar, caption + buttons at bottom/right)
    const tall = p.h > p.w * 1.2;
    Object.assign(this.safe.style, { left: (tall ? 5 : 6) + '%', right: (tall ? 14 : 6) + '%', top: (tall ? 8 : 6) + '%', bottom: (tall ? 22 : 10) + '%' });
  }

  // ------------------------------------------------------------------ gizmo
  private box(c: Clip) { return clipBox(store.project, c, store.time, dims); }

  private updateGizmo() {
    const c = store.primary; const b = c && c.kind !== 'audio' && c.kind !== 'adjust' ? this.box(c) : null;
    if (!c || !b || store.playing) { this.gizmo.style.display = 'none'; return; }
    const lt = store.time - c.start; if (lt < -0.001 || lt > c.dur + 0.001) { this.gizmo.style.display = 'none'; return; }
    const k = this.k; const w = Math.abs(b.w) * k, hh = Math.abs(b.h) * k;
    Object.assign(this.gizmo.style, { display: '', left: b.cx * k + 'px', top: b.cy * k + 'px', width: w + 'px', height: hh + 'px', transform: `translate(-50%,-50%) rotate(${b.rot}deg)` });
    this.gizmo.classList.toggle('small', Math.min(w, hh) < 46);
    this.gizmo.classList.toggle('full', c.kind === 'gen');
  }

  /** Topmost clip under a client position. */
  private hit(cx: number, cy: number, ignoreSel = false): Clip | null {
    const r = this.frame.getBoundingClientRect(); const k = this.k || 1;
    const px = (cx - r.left) / k, py = (cy - r.top) / k;
    const p = store.project;
    const list = visibleClips(p, store.time).reverse();
    for (const c of list) {
      if (c.kind === 'adjust' || c.kind === 'audio') continue;
      if (c.kind === 'gen' && !(store.sel.includes(c.id) && !ignoreSel)) continue;
      const b = this.box(c); if (!b) continue;
      const a = (-b.rot * Math.PI) / 180; const dx = px - b.cx, dy = py - b.cy;
      const lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a);
      if (Math.abs(lx) <= Math.abs(b.w) / 2 && Math.abs(ly) <= Math.abs(b.h) / 2) return c;
    }
    return null;
  }

  private down(e: PointerEvent, hnd: Handle) {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    this.engine.pause();
    let c = store.primary;
    if (hnd === 'move') {
      const hit = this.hit(e.clientX, e.clientY);
      if (!hit) { store.select([]); return; }
      if (!store.sel.includes(hit.id)) store.select([hit.id]);
      c = hit;
    }
    if (!c) return;
    const id = c.id; const tr = store.track(c.track); if (tr?.lock) return;
    const b0 = this.box(c); if (!b0) return;
    const W = store.project.w, H = store.project.h;
    const fr = this.frame.getBoundingClientRect(); const k = this.k || 1;
    const toProj = (ev: PointerEvent): [number, number] => [(ev.clientX - fr.left) / k, (ev.clientY - fr.top) / k];
    const [sx0, sy0] = [store.val(c, 'sx'), store.val(c, 'sy')]; const x0 = store.val(c, 'x'), y0 = store.val(c, 'y'), rot0 = store.val(c, 'rot');
    const [p0x, p0y] = toProj(e);
    const th = (rot0 * Math.PI) / 180; const ax = Math.cos(th), ay = Math.sin(th); // local x axis
    const bx = -Math.sin(th), by = Math.cos(th);                                       // local y axis
    const halfW = Math.abs(b0.w) / 2, halfH = Math.abs(b0.h) / 2;
    store.busy = true; this.gizmo.classList.add('active');
    const guides = (gx: number | null, gy: number | null) => {
      this.guideV.style.display = gx === null ? 'none' : ''; if (gx !== null) this.guideV.style.left = gx * k + 'px';
      this.guideH.style.display = gy === null ? 'none' : ''; if (gy !== null) this.guideH.style.top = gy * k + 'px';
    };
    const sgn = (v: number) => (v < 0 ? -1 : 1);

    const mv = (ev: PointerEvent) => {
      const [px, py] = toProj(ev);
      if (hnd === 'move') {
        let nx = x0 + (px - p0x) / W, ny = y0 + (py - p0y) / H;
        let gx: number | null = null, gy: number | null = null;
        if (store.settings.snap && !ev.altKey) {
          const thr = 7 / k; const cx = W / 2 + nx * W, cy = H / 2 + ny * H;
          const hw = Math.abs(b0.w) / 2 * Math.cos(Math.abs(th)) + Math.abs(b0.h) / 2 * Math.sin(Math.abs(th));
          const hh = Math.abs(b0.h) / 2 * Math.cos(Math.abs(th)) + Math.abs(b0.w) / 2 * Math.sin(Math.abs(th));
          const xs: [number, number][] = [[cx, W / 2], [cx - hw, 0], [cx + hw, W], [cx - hw, W * 0.05], [cx + hw, W * 0.95]];
          const ys: [number, number][] = [[cy, H / 2], [cy - hh, 0], [cy + hh, H]];
          let bd = thr; for (const [v, t] of xs) if (Math.abs(v - t) < bd) { bd = Math.abs(v - t); nx += (t - v) / W; gx = t; }
          bd = thr; for (const [v, t] of ys) if (Math.abs(v - t) < bd) { bd = Math.abs(v - t); ny += (t - v) / H; gy = t; }
        }
        guides(gx, gy);
        store.setValues(id, { x: nx, y: ny });
      } else if (hnd === 'rot') {
        let a = (Math.atan2(py - b0.cy, px - b0.cx) * 180) / Math.PI + 90;
        // keep within ±360 of the starting rotation (continuous)
        while (a - rot0 > 180) a -= 360; while (a - rot0 < -180) a += 360;
        if (ev.shiftKey) a = Math.round(a / 15) * 15;
        store.setValues(id, { rot: a });
      } else if (hnd.length === 2) {
        // corner: uniform scale from the centre (Shift = free transform)
        const dx = px - b0.cx, dy = py - b0.cy;
        if (ev.shiftKey) {
          const fx = Math.max(0.02, Math.abs(dx * ax + dy * ay) / Math.max(1e-3, halfW)), fy = Math.max(0.02, Math.abs(dx * bx + dy * by) / Math.max(1e-3, halfH));
          store.setValues(id, { sx: sx0 * fx, sy: sy0 * fy });
        } else {
          const d0 = Math.hypot(p0x - b0.cx, p0y - b0.cy) || 1; const f = Math.max(0.02, Math.hypot(dx, dy) / d0);
          store.setValues(id, { sx: sx0 * f, sy: sy0 * f });
        }
      } else {
        // edge: STRETCH one axis. The opposite edge stays put (Alt = stretch from the centre).
        const horizontal = hnd === 'l' || hnd === 'r';
        const dir = hnd === 'r' || hnd === 'b' ? 1 : -1;
        const ux = horizontal ? ax : bx, uy = horizontal ? ay : by;
        const half0 = horizontal ? halfW : halfH;
        const proj = (px - b0.cx) * ux + (py - b0.cy) * uy;      // pointer along the axis, relative to centre
        if (ev.altKey) {
          const f = Math.max(0.02, Math.abs(proj) / Math.max(1e-3, half0));
          store.setValues(id, horizontal ? { sx: sx0 * f } : { sy: sy0 * f });
        } else {
          const full0 = half0 * 2; const fixed = -dir * half0;          // opposite edge position along axis
          let newFull = (proj - fixed) * dir; newFull = Math.max(full0 * 0.02, newFull);
          const f = newFull / full0; const centre = fixed + (dir * newFull) / 2; const shift = centre; // along axis, relative to old centre
          const ncx = b0.cx + ux * shift, ncy = b0.cy + uy * shift;
          store.setValues(id, horizontal ? { sx: sx0 * f, x: x0 + (ncx - b0.cx) / W + 0, y: y0 + (ncy - b0.cy) / H } : { sy: sy0 * f, x: x0 + (ncx - b0.cx) / W, y: y0 + (ncy - b0.cy) / H });
        }
      }
    };
    const up = () => {
      removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      store.busy = false; this.gizmo.classList.remove('active'); guides(null, null);
    };
    addEventListener('pointermove', mv); addEventListener('pointerup', up); addEventListener('pointercancel', up);
    void sgn;
  }
}
