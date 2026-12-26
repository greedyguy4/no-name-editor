import { h, icon, btn, contextMenu, toast } from './dom';
import { store } from '../core/store';
import { clipEnd } from '../core/clipmath';
import { Library, type Payload } from './library';
import { Inspector } from './inspector';
import { Timeline } from './timeline';
import { Preview } from './preview';
import { openExport, openRelink, openShortcuts, openCanvas, openCaptions, offlineMedia, openAbout } from './dialogs';
import { saveProject, openProject, afterLoad } from './files';
import { Home } from './home';
import { save, startAutosave, currentId } from './session';
import { recoverProjects } from '../core/projects';
import { mediaRT, proxySummary, onProxyChange } from '../media/media';

const TL_KEY = 'nne.tlheight';

export class App {
  readonly root: HTMLElement;
  readonly lib = new Library();
  readonly insp = new Inspector();
  readonly preview: Preview;
  readonly timeline: Timeline;
  readonly home: Home;
  private empty: HTMLElement;
  private shownEdit: string | null = null;
  private nameIn!: HTMLInputElement;
  private modeBtns: HTMLButtonElement[] = [];

  constructor(host: HTMLElement) {
    this.preview = new Preview({
      dropPayload: (p, clipId) => this.dropOnPreview(p, clipId),
      dropFiles: files => void this.lib.addFiles(files, true),
    });
    this.timeline = new Timeline({
      seek: (t, scrub) => { if (scrub) this.engine.pause(); this.engine.seek(t); },
      dropPayload: (p, t, trackId, clipId) => this.dropOnTimeline(p, t, trackId, clipId),
      dropFiles: (files, t, trackId) => void this.dropFilesAt(files, t, trackId),
    });
    this.empty = this.emptyState();
    this.preview.el.appendChild(this.empty);
    this.home = new Home({ entered: () => this.entered(), openFile: () => this.open() });

    const split = h('div', { class: 'split', title: 'Drag to resize the timeline' });
    this.root = h('div', { class: 'app' }, this.topbar(), this.lib.el, this.preview.el, this.insp.el, split, this.timeline.el, this.mobileTabs());
    host.replaceChildren(this.root, this.home.el);
    this.initSplit(split);
    this.syncMode();

    store.on(c => {
      if (c === 'ui') this.syncMode();
      if (c === 'project' || c === 'media') this.syncEmpty();
      if (c === 'project' && document.activeElement !== this.nameIn) this.nameIn.value = store.project.name;
    });
    window.addEventListener('keydown', e => this.key(e));
    window.addEventListener('nne:pick-transition', () => { this.lib.showTransitions(); if (matchMedia('(max-width: 900px)').matches) this.root.dataset.panel = 'lib'; });
    window.addEventListener('nne:edit-text', () => { const ta = this.insp.el.querySelector<HTMLTextAreaElement>('textarea.ta'); ta?.focus(); ta?.select(); });
    // OS-level file drops anywhere else
    window.addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
    window.addEventListener('drop', e => { if (e.dataTransfer?.files.length && !e.defaultPrevented) { e.preventDefault(); if (!this.home.visible) void this.lib.addFiles([...e.dataTransfer.files], true); } });
    this.syncEmpty();
  }

  get engine() { return this.preview.engine; }

  // ---------------------------------------------------------------- top bar
  private topbar(): HTMLElement {
    this.nameIn = h('input', { class: 'proj-name', value: store.project.name, spellcheck: false, title: 'Project name',
      oninput: () => store.setName(this.nameIn.value), onkeydown: (e: KeyboardEvent) => { e.stopPropagation(); if (e.key === 'Enter') this.nameIn.blur(); } });
    const file = btn('File', { class: 'ghost', onclick: e => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      contextMenu(r.left, r.bottom + 4, [
        { label: 'All edits, or start a new one', icon: 'home', onclick: () => void this.goHome() },
        { label: 'Open project…  (Ctrl+O)', icon: 'folder', onclick: () => void this.open() },
        { label: 'Save  (Ctrl+S)', icon: 'save', onclick: () => void saveProject(false) },
        { label: 'Save as…', icon: 'save', onclick: () => void saveProject(true) },
        'sep',
        { label: 'Import media…', icon: 'media', onclick: () => this.lib.openImport() },
        { label: offlineMedia().length ? `Relink media (${offlineMedia().length} offline)…` : 'Relink media…', icon: 'link', onclick: () => openRelink() },
        { label: 'Captions from script or SRT…', icon: 'text', onclick: () => openCaptions() },
        'sep',
        { label: 'Canvas & project settings…', icon: 'gear', onclick: () => openCanvas() },
        { label: 'Keyboard shortcuts', icon: 'menu', onclick: () => openShortcuts() },
        { label: 'About and diagnostics…', icon: 'gear', onclick: () => openAbout(this.engine) },
      ]);
    } });
    const seg = h('div', { class: 'seg', title: 'Simple shows the essentials. Pro shows every control: keyframe easing, colour wheels, LUTs, masks and blend modes.' },
      ...(['simple', 'pro'] as const).map(m => { const b = h('button', { type: 'button', onclick: () => store.set('mode', m) }, m === 'simple' ? 'Simple' : 'Pro'); b.dataset.mode = m; this.modeBtns.push(b); return b; }));
    return h('header', { class: 'topbar' },
      h('div', { class: 'logo' }, 'No name editor'),
      btn('Home', { icon: 'home', class: 'ghost', title: 'All your edits: open another or start a new one', onclick: () => void this.goHome() }),
      file, this.nameIn, h('span', { class: 'grow' }), this.proxyChip(), seg,
      btn('Export', { class: 'primary', title: 'Export video (Ctrl+E)', onclick: () => openExport(() => this.engine.pause()) }));
  }

  /** Small status shown while smooth-preview copies of heavy clips are being made in the background. */
  private proxyChip(): HTMLElement {
    const chip = h('button', { type: 'button', class: 'chip proxy-chip', style: 'display:none', title: 'Making small copies of big clips so the preview plays smoothly. You can keep editing; export always uses the originals.', onclick: () => openAbout(this.engine) });
    const paint = () => {
      const s = proxySummary();
      if (!s.active) { chip.style.display = 'none'; return; }
      chip.style.display = ''; chip.textContent = `Preparing smooth preview ${Math.round(s.progress * 100)}%`;
    };
    onProxyChange(paint);
    return chip;
  }

  private syncMode() {
    document.body.dataset.mode = store.settings.mode;
    this.modeBtns.forEach(b => b.classList.toggle('on', b.dataset.mode === store.settings.mode));
  }

  private mobileTabs(): HTMLElement {
    const mk = (id: string, label: string, ic: string) => { const b = h('button', { type: 'button', class: 'mt', onclick: () => { const cur = this.root.dataset.panel; this.root.dataset.panel = cur === id ? '' : id; } }, icon(ic, 18), h('span', null, label)); return b; };
    return h('nav', { class: 'mobile-tabs' }, mk('lib', 'Add', 'plus'), mk('insp', 'Edit', 'gear'));
  }

  private initSplit(split: HTMLElement) {
    const apply = (px: number) => document.documentElement.style.setProperty('--tl-h', Math.round(px) + 'px');
    try { const v = +(localStorage.getItem(TL_KEY) || 0); if (v > 120) apply(v); } catch { /* ignore */ }
    split.addEventListener('pointerdown', e => {
      e.preventDefault(); split.setPointerCapture(e.pointerId); split.classList.add('drag');
      const mv = (ev: PointerEvent) => { const hgt = Math.min(window.innerHeight * 0.65, Math.max(150, window.innerHeight - ev.clientY - 4)); apply(hgt); };
      const up = () => { split.removeEventListener('pointermove', mv); split.removeEventListener('pointerup', up); split.classList.remove('drag');
        try { localStorage.setItem(TL_KEY, String(parseInt(getComputedStyle(document.documentElement).getPropertyValue('--tl-h')) || 280)); } catch { /* ignore */ }
        window.dispatchEvent(new Event('resize')); };
      split.addEventListener('pointermove', mv); split.addEventListener('pointerup', up);
    });
  }

  // ------------------------------------------------------------ empty state
  private emptyState(): HTMLElement {
    return h('div', { class: 'empty-state' },
      h('div', { class: 'empty-msg' },
        h('p', null, 'No media yet'),
        h('p', { class: 'dim' }, 'Drop video, photos or audio anywhere in this window.'),
        btn('Import media', { icon: 'plus', class: 'primary', onclick: () => this.lib.openImport() })));
  }
  private syncEmpty() { this.empty.style.display = store.clips.length === 0 && Object.keys(store.project.media).length === 0 ? '' : 'none'; }

  // ------------------------------------------------------------------ drops
  private requireClip(clipId: string | null): boolean {
    if (clipId) store.select([clipId]);
    if (!store.sel.some(i => { const c = store.clip(i); return c && c.kind !== 'audio'; })) { toast('Drop it onto a clip, or select a clip first', 'info'); return false; }
    return true;
  }

  private applyPayload(p: Payload, time: number, clipId: string | null): boolean {
    switch (p.t) {
      case 'gen': store.addGen(p.id, time); return true;
      case 'text': this.lib.addText(p.id, time); return true;
      case 'shape': return true;
      case 'sound': void this.lib.addSound(p.id, time); return true;
      case 'fx': if (this.requireClip(clipId)) this.lib.applyFx(p.id); return true;
      case 'look': if (this.requireClip(clipId)) this.lib.applyLook(p.id); return true;
      case 'anim': if (this.requireClip(clipId)) this.lib.applyAnim(p.slot, p.id); return true;
      default: return false;
    }
  }

  private dropOnTimeline(p: Payload, time: number, trackId: string | null, clipId: string | null) {
    this.engine.pause();
    if (p.t === 'media') {
      const m = store.project.media[p.id]; if (!m) return;
      const tr = trackId ? store.track(trackId) : undefined;
      if (m.kind === 'audio') { store.addMediaClip(p.id, { start: time, track: tr?.kind === 'a' ? tr.id : undefined }); return; }
      if (tr?.kind === 'v' && tr.id !== store.mainTrack.id) { store.addMediaClip(p.id, { overlay: true, start: time, track: tr.id }); return; }
      const dur = m.kind === 'image' ? 3 : m.dur;
      const hitsMain = store.clips.some(c => c.track === store.mainTrack.id && c.start < time + dur - 1e-6 && clipEnd(c) > time + 1e-6);
      store.addMediaClip(p.id, hitsMain ? {} : { start: time });
      return;
    }
    this.applyPayload(p, time, clipId);
  }

  private dropOnPreview(p: Payload, clipId: string | null) {
    this.engine.pause();
    if (p.t === 'media') { store.addMediaClip(p.id, { overlay: store.clips.length > 0 }); return; }
    this.applyPayload(p, store.time, clipId);
  }

  private async dropFilesAt(files: File[], time: number, trackId: string | null) {
    const added = await this.lib.addFiles(files, false);
    const tr = trackId ? store.track(trackId) : undefined; let t = time;
    for (const m of added) {
      if (m.kind === 'lut') continue;
      if (m.kind === 'audio') store.addMediaClip(m.id, { start: t, track: tr?.kind === 'a' ? tr.id : undefined });
      else if (tr?.kind === 'v' && tr.id !== store.mainTrack.id) store.addMediaClip(m.id, { overlay: true, start: t, track: tr.id });
      else store.addMediaClip(m.id);
      t += 0.5;
    }
  }

  // --------------------------------------------------------------- project
  private async goHome() { this.engine.pause(); await save(); await this.home.show(); }
  private async open() { this.engine.pause(); const ok = await openProject(); if (ok) this.entered(); return ok; }
  /** An edit is on screen again: bring the parts that depend on it up to date. */
  private entered() {
    this.home.hide();
    this.nameIn.value = store.project.name;
    this.syncEmpty();
    this.preview.layout();
    this.engine.requestRender();
    if (currentId() !== this.shownEdit) { this.shownEdit = currentId(); afterLoad(); }     // ask for missing files once per opening
  }

  // --------------------------------------------------------------- keyboard
  private key(e: KeyboardEvent) {
    const tgt = e.target as HTMLElement; const typing = tgt.matches('input:not([type=range]):not([type=checkbox]):not([type=color]), textarea, select, [contenteditable]');
    const mod = e.ctrlKey || e.metaKey; const k = e.key.toLowerCase();
    if (document.querySelector('.modal-back') || this.home.visible) return;
    if (mod && k === 's') { e.preventDefault(); void saveProject(e.shiftKey); return; }
    if (mod && k === 'o') { e.preventDefault(); void this.open(); return; }
    if (mod && k === 'e') { e.preventDefault(); openExport(() => this.engine.pause()); return; }
    if (typing) return;
    if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) store.redo(); else store.undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); store.redo(); return; }
    if (mod && k === 'd') { e.preventDefault(); if (store.sel.length) store.duplicate(store.sel); return; }
    if (mod && k === 'a') { e.preventDefault(); store.select(store.clips.map(c => c.id)); return; }
    if (mod) return;
    const fps = store.project.fps;
    switch (e.key) {
      case ' ': e.preventDefault(); this.engine.toggle(); break;
      case 's': case 'S': if (!store.splitSelectedAtPlayhead()) toast('Put the playhead inside a clip to split it', 'info'); break;
      case 'Delete': case 'Backspace': e.preventDefault(); if (store.sel.length) store.deleteClips(store.sel); break;
      case 'm': case 'M': store.addMarker(store.time); break;
      case 'ArrowLeft': e.preventDefault(); this.engine.pause(); this.engine.seek(store.time - (e.shiftKey ? 1 : 1 / fps)); break;
      case 'ArrowRight': e.preventDefault(); this.engine.pause(); this.engine.seek(store.time + (e.shiftKey ? 1 : 1 / fps)); break;
      case 'Home': e.preventDefault(); this.engine.seek(0); break;
      case 'End': e.preventDefault(); this.engine.pause(); this.engine.seek(store.duration); break;
      case 'k': case 'K': { const c = store.primary; if (c && c.kind !== 'audio') store.toggleKeys(c.id, ['x', 'y']); break; }
      case 'Escape': store.select([]); break;
      case '+': case '=': this.timeline.setZoom(store.settings.zoom * 1.3, true); break;
      case '-': this.timeline.setZoom(store.settings.zoom / 1.3, true); break;
      default: break;
    }
  }

  // ----------------------------------------------------------------- start
  async start() {
    await recoverProjects();
    startAutosave();
    await this.home.show();
    this.preview.layout();
    void mediaRT;
  }
}
