import { h, icon, btn, contextMenu, toast, fmtTime, fmtTC } from './dom';
import { store } from '../core/store';
import type { Clip, Track } from '../core/types';
import { clipEnd, srcTimeAt } from '../core/clipmath';
import { GEN_BY_ID, LOOK_BY_ID, TRANSITION_BY_ID } from '../core/catalog';
import { clipBefore, transSpan } from '../render/layers';
import { mediaRT, thumbAt, ensurePeaks, PEAKS_PER_SEC } from '../media/media';
import { DND, type Payload } from './library';
import { detectBeats } from '../media/beats';
import { previewCache } from '../engine/cache';

const HEADER = 118;
const V_H = 58, A_H = 44, RULER_H = 28;
const MIN_Z = 1.5, MAX_Z = 600;

export interface TimelineHooks {
  seek(t: number, scrubbing: boolean): void;
  dropPayload(p: Payload, time: number, trackId: string | null, onClip: string | null): void;
  dropFiles(files: File[], time: number, trackId: string | null): void;
}

interface ClipEl { el: HTMLElement; sig: string; keys: HTMLElement | null }

export class Timeline {
  readonly el: HTMLElement;
  private scroller: HTMLElement; private inner: HTMLElement; private rulerCv: HTMLCanvasElement; private rulerRow: HTMLElement;
  private rowsHost: HTMLElement; private head: HTMLElement; private tc: HTMLElement; private zoomIn: HTMLInputElement;
  private rows = new Map<string, { row: HTMLElement; lane: HTMLElement; th: HTMLElement; sig: string }>();
  private clipEls = new Map<string, ClipEl>();
  private raf = 0; private tipEl: HTMLElement | null = null;
  private btnUndo!: HTMLButtonElement; private btnRedo!: HTMLButtonElement; private btnSnap!: HTMLButtonElement; private btnRipple!: HTMLButtonElement;

  constructor(private hooks: TimelineHooks) {
    this.rulerCv = h('canvas', { class: 'ruler' });
    this.rulerRow = h('div', { class: 'ruler-row' }, h('div', { class: 'ruler-corner' }, h('span', { class: 'tc' })), this.rulerCv);
    this.tc = this.rulerRow.querySelector('.tc') as HTMLElement;
    this.rowsHost = h('div', { class: 'rows' });
    this.head = h('div', { class: 'playhead' }, h('i'));
    this.inner = h('div', { class: 'tl-inner' }, this.rulerRow, this.rowsHost, this.head);
    this.scroller = h('div', { class: 'tl-scroll' }, this.inner);
    this.zoomIn = h('input', { type: 'range', class: 'rng zoom', min: 0, max: 1000, step: 1, title: 'Zoom', oninput: () => this.setZoom(this.fromSlider(+this.zoomIn.value), true) });
    this.el = h('section', { class: 'timeline' }, this.toolbar(), this.scroller);

    this.scroller.addEventListener('scroll', () => this.drawRuler(), { passive: true });
    let lastSegs = -1; let rq = 0;
    previewCache.onChange(() => { const n = previewCache.stats().segments; if (n === lastSegs || rq) return; lastSegs = n; rq = requestAnimationFrame(() => { rq = 0; this.drawRuler(); }); });
    new ResizeObserver(() => { this.queue(); }).observe(this.scroller);
    this.scroller.addEventListener('wheel', e => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const rect = this.scroller.getBoundingClientRect();
        const x = e.clientX - rect.left - HEADER + this.scroller.scrollLeft; const tAt = x / store.settings.zoom;
        this.setZoom(store.settings.zoom * Math.exp(-e.deltaY * 0.0015), true);
        this.scroller.scrollLeft = tAt * store.settings.zoom - (e.clientX - rect.left - HEADER);
      }
    }, { passive: false });
    this.rulerCv.addEventListener('pointerdown', e => this.scrub(e));
    this.rulerCv.addEventListener('contextmenu', e => this.rulerMenu(e));
    this.rowsHost.addEventListener('pointerdown', e => { if (e.target === this.rowsHost) store.select([]); });

    // OS file + library drops
    this.scroller.addEventListener('dragover', e => {
      const t = e.dataTransfer?.types; if (!t || !(t.includes(DND) || t.includes('Files'))) return;
      e.preventDefault(); e.dataTransfer!.dropEffect = 'copy';
      this.rowsHost.querySelectorAll('.lane.drop').forEach(l => l.classList.remove('drop'));
      this.laneAt(e.clientX, e.clientY)?.classList.add('drop');
    });
    this.scroller.addEventListener('dragleave', e => { if (e.target === this.scroller) this.rowsHost.querySelectorAll('.lane.drop').forEach(l => l.classList.remove('drop')); });
    this.scroller.addEventListener('drop', e => {
      this.rowsHost.querySelectorAll('.lane.drop').forEach(l => l.classList.remove('drop'));
      const lane = this.laneAt(e.clientX, e.clientY); const time = this.timeAtX(e.clientX);
      const trackId = lane?.dataset.track ?? null;
      const raw = e.dataTransfer?.getData(DND);
      if (raw) {
        e.preventDefault();
        const clipEl = (e.target as HTMLElement).closest('.clip') as HTMLElement | null;
        try { this.hooks.dropPayload(JSON.parse(raw) as Payload, time, trackId, clipEl?.dataset.id ?? null); } catch { /* ignore */ }
      } else if (e.dataTransfer?.files.length) { e.preventDefault(); this.hooks.dropFiles([...e.dataTransfer.files], time, trackId); }
    });

    store.on(c => {
      if (c === 'time') this.updatePlayhead();
      else if (c === 'selection') { this.queue(); }
      else this.queue();
    });
    this.setZoom(store.settings.zoom, false);
    this.render();
  }

  // ---------------------------------------------------------------- toolbar
  private toolbar(): HTMLElement {
    const s = store.settings;
    this.btnUndo = btn(null, { icon: 'undo', class: 'ghost', title: 'Undo (Ctrl+Z)', onclick: () => store.undo() });
    this.btnRedo = btn(null, { icon: 'redo', class: 'ghost', title: 'Redo (Ctrl+Y)', onclick: () => store.redo() });
    this.btnSnap = btn(null, { icon: 'magnet', class: 'ghost', title: 'Snapping', onclick: () => { store.set('snap', !store.settings.snap); this.syncToggles(); } });
    this.btnRipple = btn(null, { icon: 'link', class: 'ghost', title: 'Ripple delete on the main track', onclick: () => { store.set('ripple', !store.settings.ripple); this.syncToggles(); } });
    const bar = h('div', { class: 'tl-bar' },
      this.btnUndo, this.btnRedo, h('span', { class: 'vsep' }),
      btn('Split', { icon: 'scissors', title: 'Split at playhead (S)', onclick: () => { if (!store.splitSelectedAtPlayhead()) toast('Put the playhead inside a clip to split it', 'info'); } }),
      btn(null, { icon: 'copy', class: 'ghost', title: 'Duplicate (Ctrl+D)', onclick: () => store.sel.length && store.duplicate(store.sel) }),
      btn(null, { icon: 'trash', class: 'ghost', title: 'Delete (Del)', onclick: () => store.sel.length && store.deleteClips(store.sel) }),
      h('span', { class: 'vsep' }),
      btn('Marker', { icon: 'marker', class: 'ghost', title: 'Add marker at playhead (M)', onclick: () => store.addMarker(store.time) }),
      btn('Beats', { icon: 'waves', class: 'ghost pro-only', title: 'Find the beat of the selected music or video and add markers on it', onclick: () => void this.beats() }),
      this.btnSnap, this.btnRipple,
      h('span', { class: 'grow' }),
      btn(null, { icon: 'plus', class: 'ghost pro-only', title: 'Add overlay track', onclick: () => store.addTrack('v') }),
      btn(null, { icon: 'music', class: 'ghost pro-only', title: 'Add audio track', onclick: () => store.addTrack('a') }),
      h('span', { class: 'vsep' }),
      btn(null, { icon: 'zoomOut', class: 'ghost', title: 'Zoom out', onclick: () => this.setZoom(store.settings.zoom / 1.4, true) }), this.zoomIn,
      btn(null, { icon: 'zoomIn', class: 'ghost', title: 'Zoom in', onclick: () => this.setZoom(store.settings.zoom * 1.4, true) }),
      btn(null, { icon: 'fit', class: 'ghost', title: 'Fit whole edit', onclick: () => this.fit() }));
    void s;
    this.syncToggles();
    return bar;
  }
  private syncToggles() { this.btnSnap.classList.toggle('on', store.settings.snap); this.btnRipple.classList.toggle('on', store.settings.ripple); }

  private async beats() {
    const c = store.primary && store.primary.media && (store.primary.kind === 'audio' || store.primary.kind === 'video') ? store.primary
      : store.clips.filter(x => x.kind === 'audio' && x.media).sort((a, b) => b.dur - a.dur)[0];
    if (!c) { toast('Select a music or video clip first', 'info'); return; }
    toast('Analysing audio', 'info', 1800);
    try {
      const bt = await detectBeats(c);
      if (!bt.length) { toast('No clear beat found in that clip', 'info'); return; }
      store.commit(p => { for (const t of bt) if (!p.markers.some(m => Math.abs(m - t) < 0.05)) p.markers.push(t); p.markers.sort((a, b) => a - b); });
      toast(`${bt.length} beat markers added. Clips snap to them.`, 'ok', 3500);
    } catch (e) { toast('Beat detection failed: ' + (e as Error).message, 'error'); }
  }

  // ----------------------------------------------------------------- zoom
  private toSlider(z: number) { return Math.round((Math.log(z / MIN_Z) / Math.log(MAX_Z / MIN_Z)) * 1000); }
  private fromSlider(v: number) { return MIN_Z * Math.pow(MAX_Z / MIN_Z, v / 1000); }
  setZoom(z: number, rerender: boolean) {
    z = Math.min(MAX_Z, Math.max(MIN_Z, z));
    store.settings.zoom = z; store.saveSettings();
    this.zoomIn.value = String(this.toSlider(z));
    if (rerender) this.queue();
  }
  fit() {
    const w = this.scroller.clientWidth - HEADER - 40; const d = Math.max(store.duration, 3);
    this.setZoom(w / d, true); this.scroller.scrollLeft = 0;
  }

  // ---------------------------------------------------------------- geometry
  private get z() { return store.settings.zoom; }
  private xOf(t: number) { return t * this.z; }
  timeAtX(clientX: number): number {
    const r = this.scroller.getBoundingClientRect();
    return Math.max(0, (clientX - r.left - HEADER + this.scroller.scrollLeft) / this.z);
  }
  private laneAt(x: number, y: number): HTMLElement | null {
    for (const el of document.elementsFromPoint(x, y)) if (el instanceof HTMLElement && el.classList.contains('lane')) return el;
    // between rows: nearest row by y
    let best: HTMLElement | null = null, bd = 1e9;
    this.rowsHost.querySelectorAll<HTMLElement>('.lane').forEach(l => { const r = l.getBoundingClientRect(); const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0; if (d < bd) { bd = d; best = l; } });
    return bd < 24 ? best : null;
  }
  private snapTime(t: number, exclude: Set<string>, extra: number[] = []): number {
    if (!store.settings.snap) return t;
    const thr = 9 / this.z; let best = t, bd = thr;
    for (const p of [...store.snapPoints(exclude), ...extra]) { const d = Math.abs(p - t); if (d < bd) { bd = d; best = p; } }
    return best;
  }

  // --------------------------------------------------------------- scrubbing
  private scrub(e: PointerEvent) {
    if (e.button !== 0) return;
    const rect = () => this.scroller.getBoundingClientRect();
    // marker hit?
    const x0 = e.clientX - rect().left - HEADER + this.scroller.scrollLeft;
    const mk = store.project.markers.find(m => Math.abs(this.xOf(m) - x0) < 6);
    const go = (ev: PointerEvent, first = false) => {
      let t = this.timeAtX(ev.clientX);
      if (store.settings.snap && !ev.altKey) t = this.snapTime(t, new Set());
      const fps = store.project.fps; t = Math.round(t * fps) / fps;
      this.hooks.seek(t, !first || true);
      this.autoScroll(true);
    };
    this.rulerCv.setPointerCapture(e.pointerId);
    if (mk !== undefined) this.hooks.seek(mk, true); else go(e, true);
    const mv = (ev: PointerEvent) => go(ev);
    const up = () => { this.rulerCv.removeEventListener('pointermove', mv); this.rulerCv.removeEventListener('pointerup', up); this.rulerCv.removeEventListener('pointercancel', up); };
    this.rulerCv.addEventListener('pointermove', mv); this.rulerCv.addEventListener('pointerup', up); this.rulerCv.addEventListener('pointercancel', up);
  }
  private rulerMenu(e: MouseEvent) {
    e.preventDefault();
    const t = this.timeAtX(e.clientX); const near = store.project.markers.find(m => Math.abs(m - t) < 8 / this.z);
    contextMenu(e.clientX, e.clientY, [
      { label: 'Add marker here', icon: 'marker', onclick: () => store.addMarker(t) },
      ...(near !== undefined ? [{ label: 'Delete this marker', icon: 'trash', onclick: () => store.removeMarker(near) }] : []),
      { label: 'Clear all markers', icon: 'close', onclick: () => store.commit(p => { p.markers = []; }) },
    ]);
  }

  // ---------------------------------------------------------------- playhead
  private updatePlayhead() {
    const x = HEADER + this.xOf(store.time);
    this.head.style.transform = `translateX(${x}px)`;
    this.tc.textContent = fmtTC(store.time, store.project.fps);
    if (store.playing) this.autoScroll(false);
  }
  private autoScroll(force: boolean) {
    const sc = this.scroller; const x = this.xOf(store.time); const vw = sc.clientWidth - HEADER;
    if (x < sc.scrollLeft + 10) { sc.scrollLeft = Math.max(0, x - 40); }
    else if (x > sc.scrollLeft + vw - 40) { sc.scrollLeft = force ? x - vw + 80 : x - 60; }
  }

  // ------------------------------------------------------------------ render
  private queue() { if (this.raf) return; this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); }); }

  private render() {
    const p = store.project; const z = this.z;
    this.btnUndo.disabled = !store.canUndo; this.btnRedo.disabled = !store.canRedo; this.syncToggles();
    const vw = Math.max(0, this.scroller.clientWidth - HEADER);
    const secs = Math.max(store.duration + 15, vw / z);
    this.inner.style.width = HEADER + secs * z + 'px';

    // tracks
    const seen = new Set<string>();
    let prev: HTMLElement | null = null;
    for (const t of p.tracks) {
      seen.add(t.id);
      let r = this.rows.get(t.id);
      if (!r) {
        const lane = h('div', { class: 'lane', dataset: { track: t.id } });
        lane.addEventListener('pointerdown', e => this.laneDown(e, lane));
        const th = h('div', { class: 'th' });
        const row = h('div', { class: 'track-row', dataset: { track: t.id } }, th, lane);
        r = { row, lane, th, sig: '' }; this.rows.set(t.id, r);
      }
      const hgt = t.kind === 'v' ? V_H : A_H;
      r.row.style.height = hgt + 'px';
      r.row.classList.toggle('audio', t.kind === 'a'); r.row.classList.toggle('muted', t.mute || t.hide); r.row.classList.toggle('locked', t.lock);
      const sig = `${t.name}|${t.mute}|${t.hide}|${t.lock}|${t.kind}|${t.id === store.mainTrack.id}`;
      if (sig !== r.sig) { r.sig = sig; this.fillHeader(r.th, t); }
      r.lane.style.width = secs * z + 'px';
      // keep DOM order
      if (r.row.parentElement !== this.rowsHost || r.row.previousElementSibling !== prev) this.rowsHost.insertBefore(r.row, prev ? prev.nextSibling : this.rowsHost.firstChild);
      prev = r.row;
    }
    for (const [id, r] of this.rows) if (!seen.has(id)) { r.row.remove(); this.rows.delete(id); }

    // clips
    const live = new Set<string>();
    for (const c of Object.values(p.clips)) {
      live.add(c.id);
      const lane = this.rows.get(c.track)?.lane; if (!lane) continue;
      this.syncClip(c, lane);
    }
    for (const [id, ce] of this.clipEls) if (!live.has(id)) { ce.el.remove(); this.clipEls.delete(id); }

    // markers are drawn in the ruler
    this.rulerRow.style.width = HEADER + secs * z + 'px';
    this.drawRuler(); this.updatePlayhead();
  }

  private fillHeader(th: HTMLElement, t: Track) {
    const isMain = t.id === store.mainTrack.id;
    const name = h('span', { class: 'tname', title: 'Double-click to rename', ondblclick: () => {
      const inp = h('input', { class: 'tname-in', value: t.name, onblur: () => store.renameTrack(t.id, inp.value), onkeydown: (e: KeyboardEvent) => { e.stopPropagation(); if (e.key === 'Enter') inp.blur(); } });
      name.replaceWith(inp); inp.focus(); inp.select();
    } }, t.name);
    const flag = (ic: string, ic2: string, on: boolean, title: string, f: 'mute' | 'hide' | 'lock') =>
      btn(null, { icon: on ? ic2 : ic, class: 'mini ghost' + (on ? ' on' : ''), title, onclick: () => store.setTrackFlag(t.id, f, !on) });
    th.replaceChildren(
      h('div', { class: 'th-top' }, name, isMain ? h('span', { class: 'pill' }, 'main') : null),
      h('div', { class: 'th-btns' },
        t.kind === 'v' ? flag('eye', 'eyeOff', t.hide, t.hide ? 'Show track' : 'Hide track', 'hide') : flag('vol', 'mute', t.mute, t.mute ? 'Unmute track' : 'Mute track', 'mute'),
        flag('unlock', 'lock', t.lock, t.lock ? 'Unlock track' : 'Lock track', 'lock')));
    th.oncontextmenu = e => {
      e.preventDefault();
      contextMenu(e.clientX, e.clientY, [
        { label: 'Add overlay track', icon: 'plus', onclick: () => store.addTrack('v') }, { label: 'Add audio track', icon: 'music', onclick: () => store.addTrack('a') },
        { label: 'Delete (if empty)', icon: 'trash', danger: true, onclick: () => { if (!store.deleteTrack(t.id)) toast('Only empty extra tracks can be deleted', 'info'); } },
      ]);
    };
  }

  // -------------------------------------------------------------- clip elements
  private syncClip(c: Clip, lane: HTMLElement) {
    let ce = this.clipEls.get(c.id);
    const z = this.z; const w = Math.max(3, c.dur * z);
    const rt = c.media ? mediaRT.get(c.media) : undefined;
    const sig = [c.kind, c.name, Math.round(w), c.media, c.src.toFixed(3), c.p.spd ?? 1, JSON.stringify(c.kf.spd ?? ''), c.mute ? 1 : 0, rt?.thumbs ? rt.thumbs.frames.length : 0, rt?.peaks ? 1 : 0, rt ? 1 : 0,
      c.trans ? c.trans.type + c.trans.dur : '', c.kind !== 'audio' && clipBefore(store.project, c) ? 'cut' : '', c.animIn ? c.animIn.dur : '', c.animOut ? c.animOut.dur : '', c.blend, c.look ?? '', c.gen?.id ?? '', c.fx.length, store.settings.mode].join('|');
    if (!ce) {
      const el = h('div', { class: 'clip', dataset: { id: c.id } });
      el.addEventListener('pointerdown', e => this.clipDown(e, c.id));
      el.addEventListener('contextmenu', e => { e.preventDefault(); if (!store.sel.includes(c.id)) store.select([c.id]); this.clipMenu(e); });
      el.addEventListener('dblclick', () => store.select([c.id]));
      ce = { el, sig: '', keys: null }; this.clipEls.set(c.id, ce);
    }
    if (ce.el.parentElement !== lane) lane.appendChild(ce.el);
    const el = ce.el;
    el.style.left = this.xOf(c.start) + 'px'; el.style.width = w + 'px';
    el.className = `clip k-${c.kind}` + (store.sel.includes(c.id) ? ' sel' : '') + (rt === undefined && c.media ? ' offline' : '') + (c.mute ? ' muted' : '') + (w < 46 ? ' tiny' : '');
    if (ce.sig !== sig) { ce.sig = sig; this.fillClip(ce, c, w, rt); }
    this.syncKeys(ce, c);
  }

  private fillClip(ce: ClipEl, c: Clip, w: number, rt: ReturnType<typeof mediaRT.get>) {
    const el = ce.el; const lane = el.parentElement; const H = (lane?.parentElement?.classList.contains('audio') ? A_H : V_H) - 6;
    const kids: Node[] = [];
    if ((c.kind === 'video' || c.kind === 'image') && rt?.thumbs) kids.push(this.thumbCanvas(c, w, H));
    else if (c.kind === 'audio' && rt) { if (!rt.peaks) void ensurePeaks(c.media!); kids.push(this.waveCanvas(c, w, H)); }
    if (c.trans) {
      const { pre, post } = transSpan(c, clipBefore(store.project, c));
      kids.push(h('div', { class: 'trans', style: { width: (pre + post) * this.z + 'px', left: -pre * this.z + 'px' }, title: 'Transition: ' + (TRANSITION_BY_ID[c.trans.type]?.name ?? c.trans.type) }));
    }
    if (c.animIn) kids.push(h('div', { class: 'anim-in', style: { width: Math.min(c.dur, c.animIn.dur) * this.z + 'px' } }));
    if (c.animOut) kids.push(h('div', { class: 'anim-out', style: { width: Math.min(c.dur, c.animOut.dur) * this.z + 'px' } }));
    const spd = c.kf.spd ? 0 : (c.p.spd ?? 1);
    const kindIcon: Record<string, string> = { video: 'media', image: 'media', audio: 'music', text: 'text', shape: 'layers', gen: 'fx', adjust: 'palette' };
    const badges: string[] = [];
    if (c.kf.spd) badges.push('ramp'); else if (Math.abs(spd - 1) > 0.005) badges.push(spd.toFixed(2).replace(/\.?0+$/, '') + '×');
    if (c.look && LOOK_BY_ID[c.look]) badges.push('look');
    if (c.fx.length) badges.push('fx×' + c.fx.length);
    if (c.blend !== 'normal') badges.push(c.blend);
    kids.push(h('div', { class: 'cl-label' }, icon(kindIcon[c.kind] ?? 'layers', 12), h('span', { class: 'nm' }, c.name), badges.length ? h('span', { class: 'badges' }, badges.join(', ')) : null));
    kids.push(h('div', { class: 'edge l' }), h('div', { class: 'edge r' }));
    // the small square between two clips, for choosing the transition of that cut
    if (c.kind !== 'audio' && w >= 24 && clipBefore(store.project, c)) kids.push(h('button', {
      type: 'button', class: 'cut' + (c.trans ? ' on' : ''), title: c.trans ? 'Change the transition' : 'Add a transition here',
      onpointerdown: (e: PointerEvent) => e.stopPropagation(),
      onclick: (e: Event) => { e.stopPropagation(); store.select([c.id]); window.dispatchEvent(new CustomEvent('nne:pick-transition')); },
    }, icon('motion', 11)));
    el.replaceChildren(...kids);
    ce.keys = null;
    (el.querySelector('.edge.l') as HTMLElement).addEventListener('pointerdown', e => this.edgeDown(e, c.id, 'l'));
    (el.querySelector('.edge.r') as HTMLElement).addEventListener('pointerdown', e => this.edgeDown(e, c.id, 'r'));
  }

  private thumbCanvas(c: Clip, w: number, H: number): HTMLCanvasElement {
    const cw = Math.max(1, Math.min(2400, Math.round(w))); const cv = h('canvas', { class: 'thumbs', width: cw, height: H });
    const g = cv.getContext('2d')!; const k = cw / w;
    const first = thumbAt(c.media!, 0);
    if (!first) return cv;
    const tw = Math.max(20, (first.width / first.height) * H);
    for (let x = 0; x < w; x += tw) {
      const lt = Math.min(c.dur, (x + tw / 2) / this.z);
      const th = thumbAt(c.media!, c.kind === 'image' ? 0 : Math.max(0, srcTimeAt(c, lt)));
      if (th) g.drawImage(th, x * k, 0, tw * k, H);
    }
    return cv;
  }

  private waveCanvas(c: Clip, w: number, H: number): HTMLCanvasElement {
    const cw = Math.max(1, Math.min(3000, Math.round(w))); const cv = h('canvas', { class: 'wave', width: cw, height: H });
    const peaks = mediaRT.get(c.media!)?.peaks; if (!peaks) return cv;
    const g = cv.getContext('2d')!; g.fillStyle = 'rgba(255,255,255,0.75)'; const mid = H / 2;
    for (let x = 0; x < cw; x++) {
      const lt = Math.min(c.dur, (x / cw) * c.dur);
      const i = Math.floor(Math.max(0, srcTimeAt(c, lt)) * PEAKS_PER_SEC);
      let m = 0; const n = Math.max(1, Math.ceil((c.dur / cw) * (c.p.spd ?? 1) * PEAKS_PER_SEC));
      for (let j = 0; j < n; j++) m = Math.max(m, peaks[i + j] ?? 0);
      const a = Math.min(1, Math.pow(m, 0.7)) * mid * 0.95; g.fillRect(x, mid - a, 1, Math.max(1, a * 2));
    }
    return cv;
  }

  /** Keyframe diamonds for selected clips. */
  private syncKeys(ce: ClipEl, c: Clip) {
    const want = store.sel.includes(c.id) && Object.keys(c.kf).length > 0;
    if (!want) { ce.keys?.remove(); ce.keys = null; return; }
    const times = new Set<number>(); for (const k in c.kf) for (const kf of c.kf[k]) times.add(Math.round(kf.t * 1000) / 1000);
    const sig = [...times].join();
    if (!ce.keys) { ce.keys = h('div', { class: 'kd-row' }); ce.el.appendChild(ce.keys); }
    if (ce.keys.dataset.sig === sig + '|' + this.z) return;
    ce.keys.dataset.sig = sig + '|' + this.z;
    ce.keys.replaceChildren(...[...times].map(t => {
      const d = h('i', { class: 'kd', style: { left: t * this.z + 'px' }, title: 'Keyframe. Drag to move it, click to jump to it.' });
      d.addEventListener('pointerdown', e => this.keyDown(e, c.id, t));
      return d;
    }));
  }

  // ---------------------------------------------------------------- interaction
  private laneDown(e: PointerEvent, lane: HTMLElement) {
    if (e.target !== lane || e.button !== 0) return;
    store.select([]);
    const t = this.timeAtX(e.clientX); const fps = store.project.fps;
    this.hooks.seek(Math.round(t * fps) / fps, true);
  }

  private tip(text: string | null, x = 0, y = 0) {
    if (text === null) { this.tipEl?.remove(); this.tipEl = null; return; }
    if (!this.tipEl) { this.tipEl = h('div', { class: 'drag-tip' }); document.body.appendChild(this.tipEl); }
    this.tipEl.textContent = text; this.tipEl.style.left = x + 14 + 'px'; this.tipEl.style.top = y - 30 + 'px';
  }

  private clipDown(e: PointerEvent, id: string) {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.edge,.kd')) return;
    const c0 = store.clip(id); if (!c0) return;
    const tr = store.track(c0.track); if (tr?.lock) { store.select([id]); return; }
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    if (additive) { store.select(store.sel.includes(id) ? store.sel.filter(x => x !== id) : [...store.sel, id]); return; }
    const wasSelected = store.sel.includes(id);
    if (!wasSelected) store.select([id]);
    const ids = [...store.sel]; const group = new Set(ids);
    const x0 = e.clientX, y0 = e.clientY; const base = c0.start; let moved = false;
    const el = e.currentTarget as HTMLElement;
    const mv = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 4 && Math.abs(ev.clientY - y0) < 4) return;
      if (!moved) { moved = true; store.busy = true; el.classList.add('dragging'); }
      const cur = store.clip(id); if (!cur) return;
      let want = base + (ev.clientX - x0) / this.z;
      if (store.settings.snap && !ev.altKey) {
        const pts = store.snapPoints(group); const thr = 9 / this.z; let bd = thr, adj = 0;
        for (const p of pts) { const d1 = p - want, d2 = p - (want + cur.dur); if (Math.abs(d1) < bd) { bd = Math.abs(d1); adj = d1; } if (Math.abs(d2) < bd) { bd = Math.abs(d2); adj = d2; } }
        want += adj;
      }
      want = Math.max(0, want);
      let newTrack: string | undefined;
      if (ids.length === 1) {
        const lane = this.laneAt(ev.clientX, ev.clientY); const tid = lane?.dataset.track;
        if (tid && tid !== cur.track) {
          const t2 = store.track(tid);
          if (t2 && !t2.lock && (t2.kind === 'a') === (cur.kind === 'audio')) {
            const s = store.findSlot(tid, cur.dur, want, group);
            if (s !== null && Math.abs(s - want) < 1e-3) newTrack = tid;
          }
        }
      }
      store.moveClips(ids, want - cur.start, newTrack);
      this.tip(`${fmtTime(store.clip(id)?.start ?? 0, store.project.fps)}`, ev.clientX, ev.clientY);
    };
    const up = () => {
      window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      store.busy = false; el.classList.remove('dragging'); this.tip(null);
      if (!moved && wasSelected && ids.length > 1) store.select([id]);
    };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  }

  private edgeDown(e: PointerEvent, id: string, side: 'l' | 'r') {
    if (e.button !== 0) return; e.stopPropagation(); e.preventDefault();
    const c0 = store.clip(id); if (!c0) return;
    if (store.track(c0.track)?.lock) return;
    if (!store.sel.includes(id)) store.select([id]);
    const alt = e.altKey;
    const x0 = e.clientX; const origEdge = side === 'l' ? c0.start : clipEnd(c0);
    const ex = new Set([id]); store.busy = true;
    const mv = (ev: PointerEvent) => {
      let t = origEdge + (ev.clientX - x0) / this.z;
      t = this.snapTime(t, ex);
      if (side === 'l') store.trimStart(id, t, alt); else store.trimEnd(id, t, alt);
      const c = store.clip(id); if (!c) return;
      const spd = c.p.spd ?? 1;
      this.tip(alt ? `Stretch ${c.dur.toFixed(2)} s, speed ${spd.toFixed(2)}x` : `${c.dur.toFixed(2)} s`, ev.clientX, ev.clientY);
    };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); store.busy = false; this.tip(null); };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  }

  private keyDown(e: PointerEvent, id: string, t0: number) {
    e.stopPropagation(); e.preventDefault();
    const c0 = store.clip(id); if (!c0) return;
    const x0 = e.clientX; let cur = t0; let moved = false;
    const mv = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 3) return;
      if (!moved) { moved = true; store.busy = true; }
      const fps = store.project.fps; let nt = t0 + (ev.clientX - x0) / this.z;
      nt = Math.round(nt * fps) / fps;
      if (store.settings.snap) { const ph = store.time - c0.start; if (Math.abs(ph - nt) < 8 / this.z) nt = ph; }
      nt = Math.max(0, Math.min(c0.dur, nt));
      if (Math.abs(nt - cur) > 1e-6) { store.moveKeysAt(id, cur, nt); cur = nt; }
    };
    const up = () => {
      window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); store.busy = false;
      if (!moved) this.hooks.seek((store.clip(id)?.start ?? 0) + t0, true);
    };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  }

  private clipMenu(e: MouseEvent) {
    const ids = store.sel; const c = store.primary;
    contextMenu(e.clientX, e.clientY, [
      { label: 'Split at playhead', icon: 'scissors', onclick: () => { if (!store.splitSelectedAtPlayhead()) toast('Put the playhead inside the clip first', 'info'); } },
      { label: 'Duplicate', icon: 'copy', onclick: () => store.duplicate(ids) },
      ...(c && (c.kind === 'video' || c.kind === 'image') ? [
        'sep' as const,
        { label: 'Fit to frame', icon: 'fit', onclick: () => ids.forEach(i => store.fitClip(i, 'fit')) },
        { label: 'Fill frame (crop)', icon: 'fit', onclick: () => ids.forEach(i => store.fitClip(i, 'fill')) },
        { label: 'Stretch to fill', icon: 'fit', onclick: () => ids.forEach(i => store.fitClip(i, 'stretch')) },
        { label: 'Use as overlay (Screen)', icon: 'layers', onclick: () => ids.forEach(i => store.setBlend(i, 'screen')) },
      ] : []),
      'sep',
      { label: 'Delete', icon: 'trash', danger: true, onclick: () => store.deleteClips(ids) },
      { label: 'Delete and leave a gap', icon: 'trash', danger: true, onclick: () => store.deleteClips(ids, false) },
    ]);
  }

  // ------------------------------------------------------------------- ruler
  private drawRuler() {
    const cv = this.rulerCv; const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(10, this.scroller.clientWidth - HEADER);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(RULER_H * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(RULER_H * dpr); }
    cv.style.width = w + 'px'; cv.style.height = RULER_H + 'px';
    const g = cv.getContext('2d')!; g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, RULER_H);
    const css = getComputedStyle(this.el); const dim = css.getPropertyValue('--dim').trim() || '#888', line = css.getPropertyValue('--line').trim() || '#333', acc = css.getPropertyValue('--time').trim() || '#ff7a2e';
    const z = this.z; const off = this.scroller.scrollLeft; const t0 = off / z, t1 = (off + w) / z;
    const steps = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];
    const major = steps.find(s => s * z >= 90) ?? 3600; const minor = major / (major >= 60 ? 6 : major >= 10 ? 5 : major >= 1 ? 5 : 5);
    g.font = '10px system-ui, sans-serif'; g.textBaseline = 'top';
    g.strokeStyle = line; g.fillStyle = dim; g.lineWidth = 1; g.beginPath();
    for (let t = Math.floor(t0 / minor) * minor; t <= t1; t += minor) {
      const x = Math.round(t * z - off) + 0.5; const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
      g.moveTo(x, isMajor ? 12 : 20); g.lineTo(x, RULER_H);
    }
    g.stroke();
    for (let t = Math.ceil(t0 / major) * major; t <= t1; t += major) {
      const x = Math.round(t * z - off);
      g.fillText(major < 1 ? t.toFixed(2) + 's' : fmtTime(t, store.project.fps, false), x + 4, 2);
    }
    // parts of the timeline that have a rendered preview (smooth playback) get a bar along the bottom edge
    g.fillStyle = acc; g.globalAlpha = 0.85;
    for (const r of previewCache.ranges()) {
      const x0 = Math.max(0, r.t0 * z - off), x1 = Math.min(w, r.t1 * z - off); if (x1 > x0) g.fillRect(x0, RULER_H - 3, x1 - x0, 3);
    }
    g.globalAlpha = 1;
    // markers
    g.fillStyle = acc;
    for (const m of store.project.markers) {
      const x = m * z - off; if (x < -8 || x > w + 8) continue;
      g.beginPath(); g.moveTo(x - 4, 14); g.lineTo(x + 4, 14); g.lineTo(x + 4, 22); g.lineTo(x, RULER_H - 1); g.lineTo(x - 4, 22); g.closePath(); g.fill();
    }
  }
}
