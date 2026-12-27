import { h, icon, btn, toast, fmtTime } from './dom';
import { store } from '../core/store';
import { GENS, FX_DEFS, LOOKS, ANIMS, TRANSITIONS, TEXT_STYLES, ENHANCE_PRESETS } from '../core/catalog';
import { visualIds, autoEnhance, applyPreset, removeEnhance, compareEnhance, isAnalysing, onEnhanceBusy } from './enhance';
import { TEMPLATES, runTemplate } from '../core/templates';
import { mediaRT, importFiles, thumbAt, isOffline } from '../media/media';
import { SOUNDS, ensureSound } from '../media/synth';
import { openCaptions } from './dialogs';
import { hasLookSource, lookThumb } from './thumbs';
import { TRANSITION_GROUPS, SHADER_BY_ID } from '../render/transitions';
import { setAnim, playAnim, clipAtNearestCut, type AnimSlot } from './anim';
import { clipBefore } from '../render/layers';

export type Payload =
  | { t: 'media'; id: string } | { t: 'gen'; id: string } | { t: 'text'; id: string } | { t: 'shape'; id: string }
  | { t: 'sound'; id: string } | { t: 'fx'; id: string } | { t: 'look'; id: string } | { t: 'anim'; id: string; slot: 'in' | 'out' | 'trans' };

export const DND = 'application/x-nne';
function draggable(el: HTMLElement, p: Payload) {
  el.draggable = true;
  el.addEventListener('dragstart', e => { e.dataTransfer!.setData(DND, JSON.stringify(p)); e.dataTransfer!.effectAllowed = 'copy'; el.classList.add('dragging'); });
  el.addEventListener('dragend', () => el.classList.remove('dragging'));
}

const TABS: { id: string; label: string; icon: string }[] = [
  { id: 'media', label: 'Media', icon: 'media' }, { id: 'templates', label: 'Templates', icon: 'wand' },
  { id: 'text', label: 'Text', icon: 'text' }, { id: 'overlays', label: 'Overlays', icon: 'layers' },
  { id: 'quality', label: 'Quality', icon: 'wand' }, { id: 'effects', label: 'Effects', icon: 'fx' }, { id: 'looks', label: 'Looks', icon: 'palette' },
  { id: 'motion', label: 'Motion', icon: 'motion' }, { id: 'sounds', label: 'Sounds', icon: 'music' },
];

export class Library {
  readonly el: HTMLElement;
  private body: HTMLElement;
  private tab = 'media';
  private tabBtns = new Map<string, HTMLElement>();
  private fileInput: HTMLInputElement;
  private audioCtx: AudioContext | null = null;
  private motionKind: 'trans' | 'in' | 'out' = 'trans';
  private motionGroup = 'All';
  private motionQuery = '';
  private motionRows: { el: HTMLElement; id: string }[] = [];

  constructor() {
    this.fileInput = h('input', { type: 'file', multiple: true, accept: 'video/*,audio/*,image/*,.cube,.mkv,.mov', style: 'display:none', onchange: () => this.pickFiles() });
    const tabs = h('div', { class: 'tabs' }, ...TABS.map(t => {
      const b = h('button', { class: 'tab', title: t.label, onclick: () => this.setTab(t.id) }, t.label);
      this.tabBtns.set(t.id, b); return b;
    }));
    this.body = h('div', { class: 'lib-body' });
    this.el = h('aside', { class: 'library panel' }, tabs, this.body, this.fileInput);
    this.setTab('media');
    store.on(c => {
      if ((c === 'media' || c === 'project') && this.tab === 'media') this.renderMedia();
      else if (c === 'media' && this.tab === 'looks') this.renderLooks();
      else if ((c === 'selection' || c === 'project') && this.tab === 'quality') this.renderQuality();
      else if ((c === 'selection' || c === 'project') && this.tab === 'motion') this.markMotion();
    });
    onEnhanceBusy(() => { if (this.tab === 'quality') this.renderQuality(); });
    this.el.addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); this.el.classList.add('drop'); } });
    this.el.addEventListener('dragleave', () => this.el.classList.remove('drop'));
    this.el.addEventListener('drop', e => { this.el.classList.remove('drop'); if (e.dataTransfer?.files.length) { e.preventDefault(); void this.addFiles([...e.dataTransfer.files]); } });
  }

  setTab(id: string) {
    this.tab = id;
    for (const [k, b] of this.tabBtns) b.classList.toggle('on', k === id);
    this.body.replaceChildren();
    ({ media: () => this.renderMedia(), templates: () => this.renderTemplates(), text: () => this.renderText(), overlays: () => this.renderOverlays(), quality: () => this.renderQuality(),
      effects: () => this.renderEffects(), looks: () => this.renderLooks(), motion: () => this.renderMotion(), sounds: () => this.renderSounds() } as Record<string, () => void>)[id]();
    this.body.scrollTop = 0;
  }

  openImport() { this.fileInput.click(); }
  private async pickFiles() { const f = [...(this.fileInput.files ?? [])]; this.fileInput.value = ''; await this.addFiles(f); }

  /** Import files and (optionally) put them on the timeline. */
  async addFiles(files: File[], autoAdd = false) {
    if (!files.length) return [];
    toast(`Importing ${files.length} file${files.length > 1 ? 's' : ''}`);
    const { added, errors } = await importFiles(files);
    for (const e of errors) toast(e, 'error', 5000);
    if (autoAdd) for (const m of added) if (m.kind !== 'lut') store.addMediaClip(m.id);
    if (added.length && this.tab !== 'media') this.setTab('media');
    return added;
  }

  private head(title: string, ...right: (Node | null)[]) { return h('div', { class: 'lib-head' }, h('span', { class: 'ttl' }, title), h('span', { class: 'grow' }), ...right); }

  // ---------------------------------------------------------------- Media
  private renderMedia() {
    const items = Object.values(store.project.media).filter(m => m.kind !== 'lut' && !m.synth);
    const grid = h('div', { class: 'grid cols2' });
    for (const m of items) {
      const off = isOffline(m.id);
      const th = h('div', { class: 'thumb wide' });
      if (m.kind === 'audio') th.append(h('div', { class: 'aud' }, icon('music', 26)));
      else {
        const src = thumbAt(m.id, 0);
        if (src) { const c = document.createElement('canvas'); c.width = src.width; c.height = src.height; c.getContext('2d')!.drawImage(src, 0, 0); th.append(c); }
      }
      const card = h('div', { class: 'tile' + (off ? ' off' : ''), title: m.name }, th,
        h('div', { class: 'badge' }, m.kind === 'image' ? 'Photo' : fmtTime(m.dur, 30, false)),
        off ? h('div', { class: 'off-badge' }, 'Offline') : null,
        h('div', { class: 'cap' }, m.name),
        h('div', { class: 'hover-actions' },
          btn(null, { icon: 'plus', title: m.kind === 'audio' ? 'Add to timeline' : 'Add to main track', class: 'mini', onclick: e => { e.stopPropagation(); this.addMedia(m.id, false); } }),
          m.kind !== 'audio' ? btn(null, { icon: 'layers', title: 'Add as overlay', class: 'mini', onclick: e => { e.stopPropagation(); this.addMedia(m.id, true); } }) : null));
      card.addEventListener('dblclick', () => this.addMedia(m.id, false));
      if (!off) draggable(card, { t: 'media', id: m.id });
      grid.append(card);
    }
    this.body.replaceChildren(
      this.head('Project media', btn('Import', { icon: 'plus', onclick: () => this.openImport() })),
      items.length ? grid : h('div', { class: 'empty' }, h('p', null, 'No media yet.'), h('p', { class: 'dim' }, 'Import files or drop them here. Double-click a clip to add it; the layers button adds it as an overlay.')));
  }
  private addMedia(id: string, overlay: boolean) {
    if (isOffline(id)) { toast('That file is offline. Use File > Relink media.', 'error'); return; }
    store.addMediaClip(id, { overlay });
  }

  // ------------------------------------------------------------- Templates
  private renderTemplates() {
    const list = h('div', { class: 'list' }, ...TEMPLATES.map(t =>
      h('button', { class: 'row', type: 'button', title: t.desc, onclick: () => { const e = runTemplate(t); if (e) toast(e, 'error'); else toast(t.name + ' applied', 'ok', 1600); } },
        h('span', { class: 'rname' }, t.name), h('span', { class: 'rdesc' }, t.desc), h('span', { class: 'rtag' }, t.needs === 'clip' ? 'Selected clip' : 'At playhead'))));
    this.body.replaceChildren(this.head('Templates'), h('div', { class: 'hint' }, 'Select a clip, then pick a template. Everything it adds is a normal clip you can edit.'), list);
  }

  // ------------------------------------------------------------------ Text
  private renderText() {
    const grid = h('div', { class: 'grid cols2' }, ...TEXT_STYLES.map(s => {
      const p = s.patch;
      const sty: Record<string, string> = {
        fontFamily: p.font ?? 'inherit', fontWeight: String(p.weight ?? 700), color: p.color2 ? 'transparent' : (p.color ?? '#fff'),
        fontStyle: p.italic ? 'italic' : 'normal', textTransform: p.upper ? 'uppercase' : 'none',
      };
      if (p.color2) { sty.backgroundImage = `linear-gradient(${p.color},${p.color2})`; sty.webkitBackgroundClip = 'text'; sty.backgroundClip = 'text'; }
      if (p.strokeW) { sty.webkitTextStroke = `${Math.max(1, (p.strokeW ?? 0) / 4)}px ${p.strokeColor ?? '#000'}`; sty.paintOrder = 'stroke fill'; }
      if (p.glow) sty.textShadow = `0 0 8px ${p.glowColor}, 0 0 18px ${p.glowColor}`;
      else if (p.shadow) sty.textShadow = `0 2px ${Math.round((p.shadow ?? 0) / 4)}px ${p.shadowColor ?? '#000'}`;
      if (p.bg) { sty.background = p.bg; sty.padding = '2px 8px'; }
      const card = h('div', { class: 'tile', title: s.name, onclick: () => this.addText(s.id) },
        h('div', { class: 'thumb wide textprev' }, h('span', { style: sty }, s.sample)), h('div', { class: 'cap' }, s.name));
      draggable(card, { t: 'text', id: s.id }); return card;
    }));
    this.body.replaceChildren(
      this.head('Text', btn('Add text', { icon: 'text', onclick: () => this.addText('bold') }), btn('Captions', { onclick: () => openCaptions(), title: 'Create captions from a script or .srt file' })),
      h('div', { class: 'hint' }, 'Click a style to add it. With a text clip selected, a style restyles that clip.'), grid);
  }
  addText(styleId: string, at?: number) {
    const st = TEXT_STYLES.find(s => s.id === styleId); if (!st) return;
    const c = store.primary;
    if (c && c.kind === 'text' && at === undefined) store.edit(c.id, cc => { Object.assign(cc.text!, st.patch); });
    else store.addText(st.patch, 3, at);
  }

  // --------------------------------------------------------------- Overlays
  private renderOverlays() {
    const cats = [...new Set(GENS.map(g => g.cat))];
    const frag: Node[] = [this.head('Overlays')];
    for (const cat of cats) {
      frag.push(h('div', { class: 'group' }, cat));
      frag.push(h('div', { class: 'list tight' }, ...GENS.filter(g => g.cat === cat).map(g => {
        const row = h('button', { class: 'row', type: 'button', title: g.name, onclick: () => store.addGen(g.id) },
          h('span', { class: 'rname' }, g.name), h('span', { class: 'rtag' }, g.dur + ' s'));
        draggable(row, { t: 'gen', id: g.id }); return row;
      })));
    }
    frag.push(h('div', { class: 'group' }, 'Shapes'));
    const shapes: { id: string; name: string; patch: Parameters<typeof store.addShape>[0] }[] = [
      { id: 'rect', name: 'Rectangle', patch: { type: 'rect' } }, { id: 'round', name: 'Rounded', patch: { type: 'round' } },
      { id: 'ellipse', name: 'Ellipse', patch: { type: 'ellipse', w: 0.4, h: 0.4 * (store.project.w / store.project.h) } },
      { id: 'triangle', name: 'Triangle', patch: { type: 'triangle', w: 0.3, h: 0.2 } }, { id: 'star', name: 'Star', patch: { type: 'star', w: 0.3, h: 0.3 * (store.project.w / store.project.h), fill: '#ffe14a' } },
      { id: 'line', name: 'Line', patch: { type: 'line', w: 0.7, h: 0.004 } }];
    frag.push(h('div', { class: 'list tight' }, ...shapes.map(sh => h('button', { class: 'row', type: 'button', title: sh.name, onclick: () => store.addShape(sh.patch) }, h('span', { class: 'rname' }, sh.name)))));
    frag.push(h('div', { class: 'hint' }, 'Your own overlay videos (light leaks, particles, green screens): import them, then use the layers button on the clip. File names with leak, burn or glow pick Screen blending automatically; green picks the green-screen key.'));
    this.body.replaceChildren(...frag);
  }

  // ---------------------------------------------------------------- Quality
  private renderQuality() {
    const ids = visualIds();
    const clips = ids.map(i => store.clip(i)!);
    const on = clips.filter(c => c.fx.some(f => f.id === 'enhance'));
    const working = ids.some(isAnalysing);
    const frag: Node[] = [this.head('Quality enhancer')];
    frag.push(h('div', { class: 'hint' }, 'Make footage look professional: remove noise and compression blocks, sharpen, upscale, and balance light and colour. Works on the selected video or picture.'));
    if (!ids.length) frag.push(h('div', { class: 'hint warn' }, 'Select a video or picture on the timeline to enhance it.'));
    frag.push(h('div', { class: 'btn-row' },
      btn(working ? 'Analysing…' : 'Auto Enhance', { icon: 'wand', class: 'primary', disabled: !ids.length || working, title: 'Measure the footage and choose the settings for it', onclick: () => void autoEnhance(ids) }),
      on.length ? btn(on.every(c => c.fx.find(f => f.id === 'enhance')!.on) ? 'Show original' : 'Show enhanced', { title: 'Switch the enhancer off and on to compare', onclick: () => compareEnhance(ids) }) : null,
      on.length ? btn('Remove', { class: 'ghost', title: 'Take the enhancer off the selected clips', onclick: () => removeEnhance(ids) }) : null));
    frag.push(h('div', { class: 'hint' }, 'Auto Enhance checks noise, softness, compression, size, exposure and colour, then fills in the settings below. Every setting stays adjustable in the clip\'s Quality enhancer section.'));
    frag.push(h('div', { class: 'group' }, 'Presets'));
    frag.push(h('div', { class: 'list tight' }, ...ENHANCE_PRESETS.map(pr =>
      h('button', { class: 'row', type: 'button', disabled: !ids.length, title: pr.blurb, onclick: () => applyPreset(pr.id, ids) }, h('span', { class: 'rname' }, pr.name), h('span', { class: 'rdesc' }, pr.blurb)))));
    frag.push(h('div', { class: 'group' }, 'What it can and can\'t do'));
    frag.push(h('div', { class: 'hint' }, 'It cleans, sharpens and enlarges real detail using advanced image processing on your graphics card. It does not invent detail the way AI upscalers do, so very low-resolution or badly damaged footage improves a lot but will not become native 4K. Upscaling never goes past the size the clip is shown at in your project.'));
    this.body.replaceChildren(...frag);
  }

  // ---------------------------------------------------------------- Effects
  private renderEffects() {
    const cats = [...new Set(FX_DEFS.filter(f => f.id !== 'enhance').map(f => f.cat))];
    const frag: Node[] = [this.head('Effects', btn('Adjustment layer', { icon: 'layers', title: 'Grade or apply effects to everything underneath', onclick: () => store.addAdjust() }))];
    frag.push(h('div', { class: 'hint' }, 'Applies to the selected clips. An adjustment layer affects every clip beneath it.'));
    frag.push(h('button', { class: 'row', type: 'button', onclick: () => this.setTab('quality') }, h('span', { class: 'rname' }, 'Quality enhancer'), h('span', { class: 'rdesc' }, 'Denoise, sharpen, upscale and auto-correct footage. Opens the Quality tab.')));
    for (const cat of cats) {
      frag.push(h('div', { class: 'group' }, cat));
      frag.push(h('div', { class: 'list tight' }, ...FX_DEFS.filter(f => f.cat === cat && f.id !== 'enhance').map(f => {
        const row = h('button', { class: 'row', type: 'button', title: f.name, onclick: () => this.applyFx(f.id) }, h('span', { class: 'rname' }, f.name));
        draggable(row, { t: 'fx', id: f.id }); return row;
      })));
    }
    this.body.replaceChildren(...frag);
  }
  /** Move the playhead onto the clip when it isn't visible there, so the change can be seen straight away. */
  private reveal(id: string, at?: (c: import('../core/types').Clip) => number) {
    const c = store.clip(id); if (!c) return;
    const pre = c.trans?.dur ?? 0;
    if (!at && store.time >= c.start - pre && store.time < c.start + c.dur) return;
    store.setTime(Math.max(0, at ? at(c) : c.start + Math.min(c.dur / 2, 1)));
  }
  applyFx(id: string) {
    const ids = store.sel.filter(i => store.clip(i) && store.clip(i)!.kind !== 'audio');
    if (!ids.length) { toast('Select a clip first, or drop the effect onto one', 'info'); return; }
    for (const i of ids) store.addFx(i, id);
    this.reveal(ids[0]);
  }

  // ------------------------------------------------------------------ Looks
  private renderLooks() {
    const withPics = hasLookSource();
    const item = (id: string | null, name: string) => {
      const url = withPics ? lookThumb(id) : '';
      const card = url
        ? h('div', { class: 'tile', title: name, onclick: () => this.applyLook(id) }, h('div', { class: 'thumb look', style: { backgroundImage: `url(${url})` } }), h('div', { class: 'cap' }, name))
        : h('button', { class: 'row', type: 'button', title: name, onclick: () => this.applyLook(id) }, h('span', { class: 'rname' }, name));
      if (id) draggable(card, { t: 'look', id }); return card;
    };
    const items = [item(null, 'None'), ...LOOKS.map(l => item(l.id, l.name))];
    this.body.replaceChildren(
      this.head('Looks', btn('Import LUT', { icon: 'plus', title: 'Import a .cube LUT', onclick: () => this.importLut() })),
      h('div', { class: 'hint' }, withPics ? 'Previews use your own footage. With no clip selected, a look is added as an adjustment layer over the whole edit.' : 'With no clip selected, a look is added as an adjustment layer over the whole edit. Import a video or photo to see previews on your own footage.'),
      h('div', { class: withPics ? 'grid cols3' : 'list tight' }, ...items));
  }
  applyLook(id: string | null) {
    const ids = store.sel.filter(i => { const c = store.clip(i); return c && c.kind !== 'audio'; });
    if (!ids.length) {
      if (!id) return;
      const a = store.addAdjust(); store.edit(a.id, c => { c.look = id; c.p.look = 1; c.name = 'Look: ' + LOOKS.find(l => l.id === id)!.name; });
      return;
    }
    for (const i of ids) store.edit(i, c => { if (id) { c.look = id; c.p.look = 1; delete c.kf.look; } else delete c.look; });
    this.reveal(ids[0]);
  }
  private importLut() {
    const inp = h('input', { type: 'file', accept: '.cube', onchange: async () => {
      const f = inp.files?.[0]; if (!f) return;
      const { added, errors } = await importFiles([f]); errors.forEach(e => toast(e, 'error'));
      const lut = added[0]; if (!lut) return;
      const ids = store.sel.filter(i => store.clip(i) && store.clip(i)!.kind !== 'audio');
      if (!ids.length) { const a = store.addAdjust(); ids.push(a.id); }
      for (const i of ids) store.edit(i, c => { c.lut = lut.id; c.p.lutMix = 1; });
      toast('LUT applied: ' + lut.name, 'ok');
    } });
    inp.click();
  }

  // ----------------------------------------------------------------- Motion
  private renderMotion() {
    const kinds = [['trans', 'Transitions'], ['in', 'In'], ['out', 'Out']] as const;
    const switcher = h('div', { class: 'chips speed-row motion-kind' }, ...kinds.map(([id, name]) =>
      h('button', { class: 'chip' + (this.motionKind === id ? ' on' : ''), type: 'button', onclick: () => { this.motionKind = id; this.setTab('motion'); } }, name)));
    const list = h('div', { class: 'motion-list' });
    const frag: Node[] = [this.head('Motion'), switcher];
    this.motionRows = [];
    const slot = this.motionKind;
    const row = (a: { id: string; name: string }) => {
      const el = h('button', { class: 'row', type: 'button', title: a.name, onclick: () => this.applyAnim(slot, a.id) }, h('span', { class: 'rname' }, a.name));
      draggable(el, { t: 'anim', id: a.id, slot }); this.motionRows.push({ el, id: a.id }); return el;
    };
    if (slot === 'trans') {
      const fill = () => {
        this.motionRows = [];
        const q = this.motionQuery.trim().toLowerCase();
        const groups = q || this.motionGroup === 'All' ? TRANSITION_GROUPS : [this.motionGroup];
        const parts: Node[] = [];
        for (const g of groups) {
          const found = TRANSITIONS.filter(t => t.group === g && (!q || t.name.toLowerCase().includes(q) || g.toLowerCase() === q));
          if (found.length) parts.push(h('div', { class: 'group' }, g), h('div', { class: 'list tight cols2' }, ...found.map(row)));
        }
        list.replaceChildren(...(parts.length ? parts : [h('div', { class: 'hint' }, 'No transition has that name.')]));
        this.markMotion();
      };
      const search = h('input', { type: 'search', class: 'motion-search', placeholder: `Search ${TRANSITIONS.length} transitions`, value: this.motionQuery,
        oninput: () => { this.motionQuery = search.value; fill(); }, onkeydown: (e: KeyboardEvent) => e.stopPropagation() });
      const cats = h('div', { class: 'chips motion-cats' }, ...['All', ...TRANSITION_GROUPS].map(g =>
        h('button', { class: 'chip' + (this.motionGroup === g ? ' on' : ''), type: 'button', onclick: () => {
          this.motionGroup = g; this.motionQuery = ''; search.value = '';
          [...cats.children].forEach(e => e.classList.toggle('on', e.textContent === g)); fill();
        } }, g)));
      frag.push(search, cats, h('div', { class: 'hint' }, 'Goes between a clip and the one before it. Select the clip after the cut, or the nearest cut to the playhead is used. Speed, direction and colour are under Animation in the clip settings.'), list);
      this.body.replaceChildren(...frag);
      fill();
    } else {
      list.append(h('div', { class: 'list tight cols2' }, ...ANIMS.map(row)));
      frag.push(h('div', { class: 'hint' }, slot === 'in' ? 'How the selected clip appears. Set its speed under Animation in the clip settings.' : 'How the selected clip leaves. Set its speed under Animation in the clip settings.'), list);
      this.body.replaceChildren(...frag);
      this.markMotion();
    }
  }
  /** Highlight what the selected clip is using. */
  private markMotion() {
    const c = store.primary;
    const cur = this.motionKind === 'in' ? c?.animIn?.type : this.motionKind === 'out' ? c?.animOut?.type : c?.trans?.type;
    for (const r of this.motionRows) r.el.classList.toggle('on', r.id === cur);
  }
  /** Open the transition list (used by the cut buttons on the timeline). */
  showTransitions() { this.motionKind = 'trans'; this.setTab('motion'); }
  applyAnim(slot: 'in' | 'out' | 'trans', id: string) {
    const field: AnimSlot = slot === 'in' ? 'animIn' : slot === 'out' ? 'animOut' : 'trans';
    let ids = store.sel.filter(i => store.clip(i) && store.clip(i)!.kind !== 'audio');
    if (slot === 'trans') {
      // the ones that carry on after the cut also work as an opening, on a clip with nothing before it
      const opens = (SHADER_BY_ID[id]?.lead ?? 1) < 1;
      // a transition needs a cut: without a selection that has one, take the cut nearest the playhead
      const atCut = ids.filter(i => clipBefore(store.project, store.clip(i)!));
      if (atCut.length) ids = atCut;
      else {
        const near = clipAtNearestCut(store.time);
        if (near) { store.select([near.id]); ids = [near.id]; }
        else ids = ids.filter(i => opens || store.clip(i)!.start > 0.05);
      }
      if (!ids.length) { toast('A transition goes between two clips. Put two clips next to each other first.', 'info', 4000); return; }
    } else if (!ids.length) { toast('Select a clip first, or drop onto one', 'info'); return; }
    store.commit(p => { for (const i of ids) { const c = p.clips[i]; if (c) setAnim(c, field, id); } });
    this.markMotion();
    playAnim(ids[0], field);
  }

  // ----------------------------------------------------------------- Sounds
  private renderSounds() {
    const list = h('div', { class: 'list' }, ...SOUNDS.map(s => {
      const row = h('div', { class: 'row sound', title: 'Double-click to add at the playhead' },
        btn(null, { icon: 'play', class: 'mini', title: 'Preview', onclick: e => { e.stopPropagation(); void this.previewSound(s.id); } }),
        h('span', { class: 'rname' }, s.name), h('span', { class: 'rtag' }, s.dur.toFixed(1) + ' s'),
        btn(null, { icon: 'plus', class: 'mini', title: 'Add to timeline', onclick: e => { e.stopPropagation(); void this.addSound(s.id); } }));
      row.addEventListener('dblclick', () => void this.addSound(s.id));
      draggable(row, { t: 'sound', id: s.id }); return row;
    }));
    this.body.replaceChildren(this.head('Sound effects'), h('div', { class: 'hint' }, 'Generated on this computer. Import your own music in Media, and use Beats on the timeline to mark its rhythm.'), list);
  }
  async addSound(id: string, at?: number) {
    const m = await ensureSound(id); if (!m) return;
    const sfx = store.project.tracks.filter(t => t.kind === 'a')[1] ?? store.project.tracks.find(t => t.kind === 'a');
    store.addMediaClip(m.id, { start: at ?? store.time, track: sfx?.id });
  }
  private async previewSound(id: string) {
    const m = await ensureSound(id); if (!m) return;
    const rt = mediaRT.get(m.id); if (!rt) return;
    this.audioCtx ??= new AudioContext();
    try {
      await this.audioCtx.resume();
      const buf = await this.audioCtx.decodeAudioData(await rt.file.arrayBuffer());
      const src = this.audioCtx.createBufferSource(); src.buffer = buf; src.connect(this.audioCtx.destination); src.start();
    } catch { toast('Could not play the preview', 'error'); }
  }
}
