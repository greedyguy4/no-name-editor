import { h, icon, btn, toast, colorHex6 } from './dom';
import { store } from '../core/store';
import type { Clip, Blend, TextSpec, ShapeSpec, Ease, AnimSpec, EaseName } from '../core/types';
import { BLENDS } from '../core/types';
import {
  type PDef, TRANSFORM, CROP, SPEED, VOLUME, COLOR_BASIC, COLOR_FINISH, WHEELS, LOOK_MIX, LUT_MIX, LOOKS, FX_DEFS, FX_BY_ID, ENHANCE, ENHANCE_PRESETS,
  ANIMS, ANIM_BY_ID, TRANSITIONS, TRANSITION_BY_ID, EASINGS, type AnimDef, type TransMeta, GEN_BY_ID, FONTS, fontLabel, TEXT_STYLES, pdefOf,
} from '../core/catalog';
import { TRANSITION_GROUPS, DIR_NAMES, SHADER_BY_ID, type TransDir } from '../render/transitions';
import { setAnim, baseDur, showAnim, playAnim, transitionEverywhere, type AnimSlot } from './anim';
import { valueAt, hasKeys, clipEnd } from '../core/clipmath';
import { EASE_PRESETS, applyEase, clamp } from '../core/ease';
import { clipBox, clipBefore } from '../render/layers';
import { mediaRT, importFiles } from '../media/media';
import { openCanvas } from './dialogs';
import { lookThumb } from './thumbs';
import { autoEnhance, applyPreset, removeEnhance, compareEnhance, isAnalysing, onEnhanceBusy } from './enhance';

const closed = new Set<string>();
const simpleOnlyColor = ['c.exp', 'c.con', 'c.sat', 'c.tmp'];

/** Marks a pointer interaction as one continuous gesture (single undo step). */
function gesture(el: HTMLElement) {
  const on = () => { store.busy = true; };
  const off = () => { store.busy = false; };
  el.addEventListener('pointerdown', on); el.addEventListener('pointerup', off); el.addEventListener('pointercancel', off); el.addEventListener('change', off);
}

export class Inspector {
  readonly el: HTMLElement;
  private body: HTMLElement;
  private refreshers: (() => void)[] = [];
  private sig = '';
  private shown = '';

  constructor() {
    this.body = h('div', { class: 'insp-body' });
    this.el = h('aside', { class: 'inspector' }, this.body);
    store.on(c => {
      if (c === 'selection' || c === 'media') this.rebuild();
      else if (c === 'ui') { if (this.signature() !== this.sig) this.rebuild(); }
      else if (c === 'project') { if (this.signature() !== this.sig) this.rebuild(); else this.refresh(); }
      else if (c === 'time') this.refresh();
    });
    onEnhanceBusy(() => this.rebuild());
    this.rebuild();
  }

  private refresh() { for (const r of this.refreshers) r(); }

  private signature(): string {
    const c = store.primary; if (!c) return 'none:' + store.sel.length;
    return [store.sel.join(), c.kind, store.settings.mode, c.blend, c.look ?? '', c.lut ?? '', c.animIn?.type, c.animOut?.type, c.trans?.type, c.trans ? !!clipBefore(store.project, c) : '',
      c.fx.map(f => f.id + (f.on ? '1' : '0')).join(), isAnalysing(c.id) ? 'busy' : '', c.text?.mode, c.shape?.type, c.gen?.id, c.mute ? 1 : 0, c.text?.color2 ? 1 : 0, c.shape?.fill2 ? 1 : 0, !!c.text?.bg].join('|');
  }

  private rebuild() {
    const scroll = this.body.scrollTop;
    this.refreshers = [];
    this.sig = this.signature();
    const sel = store.sel.map(i => store.clip(i)).filter((c): c is Clip => !!c);
    const c = store.primary;
    const frag: Node[] = [];
    if (!c) frag.push(this.empty());
    else {
      frag.push(this.header(c, sel.length));
      const pro = store.settings.mode === 'pro';
      const vis = c.kind === 'video' || c.kind === 'image';
      const layer = c.kind !== 'audio';
      if (c.kind === 'text') frag.push(this.sec('text', 'Text', this.textSection(c)));
      if (c.kind === 'shape') frag.push(this.sec('shape', 'Shape', this.shapeSection(c)));
      if (c.kind === 'gen') frag.push(this.sec('gen', 'Overlay', this.genSection(c)));
      if (vis) frag.push(this.sec('frame', 'Frame', this.frameSection(c)));
      if (vis) {
        frag.push(this.sec('quality', 'Quality enhancer', this.qualitySection(c, pro)));
        const fine = pro && c.fx.some(x => x.id === 'enhance') ? this.fineTuneSection(c) : [];
        if (fine.length) frag.push(this.sec('qualityfine', 'Enhancer fine-tuning', fine));
      }
      if (layer && c.kind !== 'adjust') frag.push(this.sec('xf', 'Position & size', this.transformSection(c, pro)));
      if (c.kind === 'video' || c.kind === 'audio') frag.push(this.sec('speed', 'Speed', this.speedSection(c)));
      if (layer) frag.push(this.sec('blend', c.kind === 'adjust' ? 'Opacity' : 'Overlay & blend', this.blendSection(c)));
      if (layer && c.kind !== 'gen') frag.push(this.sec('color', 'Look & colour', this.colorSection(c, pro)));
      if (layer) frag.push(this.sec('fx', 'Effects', this.fxSection(c)));
      if (layer && c.kind !== 'adjust') frag.push(this.sec('motion', 'Animation', this.motionSection(c)));
      if (c.kind === 'video' || c.kind === 'audio') frag.push(this.sec('audio', 'Audio', this.audioSection(c)));
      if (pro && layer) frag.push(this.sec('keys', 'Keyframes', this.keySection(c)));
    }
    this.body.replaceChildren(...frag);
    this.body.scrollTop = scroll;
    this.refresh();
  }

  // ------------------------------------------------------------ structure
  private sec(id: string, title: string, content: Node[]): HTMLElement {
    const open = !closed.has(id);
    const head = h('button', { class: 'sec-head', type: 'button', onclick: () => { if (closed.has(id)) closed.delete(id); else closed.add(id); wrap.classList.toggle('closed'); } },
      icon('chev', 14), h('span', null, title));
    const wrap = h('section', { class: 'sec' + (open ? '' : ' closed') }, head, h('div', { class: 'sec-body' }, ...content));
    return wrap;
  }

  private empty(): HTMLElement {
    const p = store.project;
    const kv = (k: string, v: string, extra?: Node) => h('div', { class: 'kv' }, h('span', { class: 'dim' }, k), h('b', null, v), extra ?? null);
    return h('div', { class: 'insp-empty' },
      h('p', { class: 'dim' }, 'Select a clip on the timeline or the preview to edit it.'),
      h('div', { class: 'kvs' },
        kv('Canvas', `${p.w} x ${p.h}`, btn('Change', { class: 'mini', onclick: () => openCanvas() })),
        kv('Frame rate', `${p.fps} fps`), kv('Length', store.duration.toFixed(1) + ' s')));
  }

  private header(c: Clip, n: number): HTMLElement {
    const kindIcon: Record<string, string> = { video: 'media', image: 'media', audio: 'music', text: 'text', shape: 'layers', gen: 'fx', adjust: 'palette' };
    const name = h('input', { class: 'name-in', value: c.name, spellcheck: false, onchange: () => store.edit(c.id, cc => { cc.name = name.value; }) });
    return h('div', { class: 'insp-head' }, icon(kindIcon[c.kind] ?? 'layers', 18), name,
      n > 1 ? h('span', { class: 'pill' }, `+${n - 1}`) : null,
      btn(null, { icon: 'copy', class: 'ghost', title: 'Duplicate (Ctrl+D)', onclick: () => store.duplicate(store.sel) }),
      btn(null, { icon: 'trash', class: 'ghost', title: 'Delete', onclick: () => store.deleteClips(store.sel) }));
  }

  // ------------------------------------------------------------ primitives
  private reg(fn: () => void) { this.refreshers.push(fn); }

  /** Keyframe diamond + prev/next for one or more property keys. */
  private keyButtons(id: string, keys: string[]): HTMLElement {
    const k0 = keys[0];
    const dia = btn(null, { icon: 'diamond', class: 'key', title: 'Add or remove a keyframe at the playhead', onclick: () => store.toggleKeys(id, keys) });
    const prev = btn(null, { icon: 'stepB', class: 'key pro-only', title: 'Previous keyframe', onclick: () => store.jumpKey(id, k0, -1) });
    const next = btn(null, { icon: 'stepF', class: 'key pro-only', title: 'Next keyframe', onclick: () => store.jumpKey(id, k0, 1) });
    this.reg(() => {
      const c = store.clip(id); if (!c) return;
      const any = keys.some(k => hasKeys(c, k)); const here = keys.every(k => store.keyAt(c, k));
      dia.classList.toggle('on', here); dia.classList.toggle('has', any && !here);
      prev.disabled = next.disabled = !any;
    });
    return h('span', { class: 'keys' }, prev, dia, next);
  }

  private slider(id: string, d: PDef, o: { label?: string; keys?: boolean; get?: (c: Clip) => number; set?: (v: number) => void; noKey?: boolean } = {}): HTMLElement {
    const disp = d.disp ?? 1;
    const dec = Math.max(0, Math.min(3, Math.ceil(-Math.log10(d.step * disp) - 1e-9)));
    const fmt = (v: number) => (v * disp).toFixed(dec);
    const range = h('input', { type: 'range', class: 'rng', min: d.min, max: d.max, step: d.step });
    const num = h('input', { type: 'text', class: 'num', inputMode: 'decimal' });
    const unit = d.unit ? h('span', { class: 'unit' }, d.unit) : null;
    const apply = (v: number) => {
      v = Math.min(d.max * 4, Math.max(d.min < 0 ? d.min * 4 : d.min, v));
      if (o.set) o.set(v); else store.setValue(id, d.k, v);
    };
    range.addEventListener('input', () => apply(+range.value));
    num.addEventListener('change', () => { const v = parseFloat(num.value.replace(',', '.')); if (isFinite(v)) apply(v / disp); this.refresh(); });
    num.addEventListener('keydown', e => { if (e.key === 'Enter') num.blur(); e.stopPropagation(); });
    gesture(range);
    const label = h('span', { class: 'lab', title: 'Double-click to reset', ondblclick: () => apply(d.def) }, o.label ?? d.label);
    this.reg(() => {
      const c = store.clip(id); if (!c) return;
      const v = o.get ? o.get(c) : store.val(c, d.k);
      range.value = String(v);
      if (document.activeElement !== num) num.value = fmt(v);
      const keyed = hasKeys(c, d.k); range.classList.toggle('keyed', keyed);
    });
    const keyable = !o.noKey && o.keys !== false;
    return h('div', { class: 'srow' }, label, range, h('span', { class: 'numwrap' }, num, unit), keyable ? this.keyButtons(id, [d.k]) : h('span', { class: 'keys' }));
  }

  private color(label: string, get: () => string, set: (hex: string) => void, allowClear = false): HTMLElement {
    const inp = h('input', { type: 'color', class: 'color' });
    inp.addEventListener('input', () => { const old = get(); const alpha = old && /^#[0-9a-f]{8}$/i.test(old) ? old.slice(7) : ''; set(inp.value + alpha); });
    this.reg(() => { inp.value = colorHex6(get() || '#000000'); });
    const clear = allowClear ? btn(null, { icon: 'close', class: 'mini ghost', title: 'None', onclick: () => set('') }) : null;
    return h('div', { class: 'srow compact' }, h('span', { class: 'lab' }, label), inp, clear);
  }

  private chips<T extends string>(items: { id: T; name: string }[], cur: () => T | undefined, pick: (id: T) => void, cls = ''): HTMLElement {
    const wrap = h('div', { class: 'chips ' + cls });
    const els = items.map(it => h('button', { class: 'chip', type: 'button', onclick: () => pick(it.id) }, it.name));
    wrap.append(...els);
    this.reg(() => { const v = cur(); els.forEach((e, i) => e.classList.toggle('on', items[i].id === v)); });
    return wrap;
  }

  private select(label: string, opts: [string, string][], get: () => string, set: (v: string) => void): HTMLElement {
    const s = h('select', { class: 'pick', onchange: () => set(s.value) }, ...opts.map(([v, n]) => h('option', { value: v }, n)));
    this.reg(() => { s.value = get(); });
    return h('div', { class: 'srow compact' }, h('span', { class: 'lab' }, label), s);
  }

  private toggle(label: string, get: () => boolean, set: (v: boolean) => void): HTMLElement {
    const cb = h('input', { type: 'checkbox', onchange: () => set(cb.checked) });
    this.reg(() => { cb.checked = get(); });
    return h('label', { class: 'srow compact tog' }, h('span', { class: 'lab' }, label), cb);
  }

  // ------------------------------------------------------------ frame / transform
  private frameSection(c: Clip): Node[] {
    const id = c.id;
    return [
      h('div', { class: 'frame-btns' },
        h('button', { class: 'big-choice', type: 'button', title: 'Whole picture visible (letterbox)', onclick: () => store.fitClip(id, 'fit') }, h('i', { class: 'fit' }), h('b', null, 'Fit')),
        h('button', { class: 'big-choice', type: 'button', title: 'Fill the frame, crop the overflow', onclick: () => store.fitClip(id, 'fill') }, h('i', { class: 'fill' }), h('b', null, 'Fill')),
        h('button', { class: 'big-choice', type: 'button', title: 'Stretch the picture to exactly fill the frame', onclick: () => store.fitClip(id, 'stretch') }, h('i', { class: 'stretch' }), h('b', null, 'Stretch'))),
      h('div', { class: 'btn-row' },
        btn('Flip horizontal', { onclick: () => store.flip(id, 'x') }), btn('Flip vertical', { onclick: () => store.flip(id, 'y') }),
        btn('Reset', { onclick: () => store.edit(id, cc => { for (const k of ['x', 'y', 'sx', 'sy', 'rot']) { delete cc.kf[k]; } cc.p.x = 0; cc.p.y = 0; cc.p.sx = 1; cc.p.sy = 1; cc.p.rot = 0; }) })),
    ];
  }

  private transformSection(c: Clip, pro: boolean): Node[] {
    const id = c.id;
    const out: Node[] = [];
    // 3×3 placement grid: fast "pin to corner" for overlays, stickers, logos
    const place = (gx: number, gy: number) => {
      const cc = store.clip(id); if (!cc) return;
      const b = clipBox(store.project, cc, store.time, mid => store.project.media[mid] ?? null); if (!b) return;
      const W = store.project.w, H = store.project.h; const m = 0.04;
      const ex = Math.abs(b.w) / 2 / W, ey = Math.abs(b.h) / 2 / H;
      store.setValues(id, { x: gx === 0 ? 0 : gx * Math.max(0, 0.5 - ex - m), y: gy === 0 ? 0 : gy * Math.max(0, 0.5 - ey - m) });
    };
    out.push(h('div', { class: 'place' },
      h('div', { class: 'grid3' }, ...[-1, 0, 1].flatMap(gy => [-1, 0, 1].map(gx => h('button', { type: 'button', class: 'cell', title: 'Place here', onclick: () => place(gx, gy) }, h('i'))))),
      h('div', { class: 'dim sm' }, 'Pin to corner or edge')));
    // uniform size (keeps current stretch)
    const uni: PDef = { k: 'sx', label: 'Size', min: 0.02, max: 4, step: 0.005, def: 1, disp: 100, unit: '%' };
    out.push(this.slider(id, uni, {
      label: 'Size',
      get: cc => Math.abs(store.val(cc, 'sx')),
      set: v => { const cc = store.clip(id); if (!cc) return; const sx = store.val(cc, 'sx'), sy = store.val(cc, 'sy'); const r = Math.abs(sx) > 1e-4 ? Math.abs(sy) / Math.abs(sx) : 1;
        store.setValues(id, { sx: Math.sign(sx || 1) * v, sy: Math.sign(sy || 1) * v * r }); },
      noKey: true,
    }));
    const sizeRow = out[out.length - 1] as HTMLElement;
    const keys = sizeRow.querySelector('.keys');
    if (keys) keys.replaceWith(this.keyButtons(id, ['sx', 'sy']));
    out.push(this.slider(id, { ...TRANSFORM[2], label: 'Stretch width' }));
    out.push(this.slider(id, { ...TRANSFORM[3], label: 'Stretch height' }));
    out.push(this.slider(id, TRANSFORM[0]), this.slider(id, TRANSFORM[1]));
    out.push(this.slider(id, TRANSFORM[4]), this.slider(id, TRANSFORM[5]));
    if (pro) { out.push(h('div', { class: 'sub-head' }, 'Crop & mask')); for (const d of CROP) out.push(this.slider(id, d)); }
    else out.push(this.slider(id, CROP[4]));
    return out;
  }

  // ------------------------------------------------------------ speed
  private speedSection(c: Clip): Node[] {
    const id = c.id;
    const chips = [0.25, 0.5, 1, 1.5, 2, 4];
    const s = h('div', { class: 'speed-chips' }, ...chips.map(v => h('button', { class: 'chip', type: 'button', onclick: () => store.setSpeed(id, v) }, v + '×')));
    this.reg(() => { const cc = store.clip(id); if (!cc) return; const cur = store.val(cc, 'spd'); [...s.children].forEach((e, i) => e.classList.toggle('on', Math.abs(chips[i] - cur) < 0.01)); });
    return [
      s,
      this.slider(id, SPEED, { set: v => store.setSpeed(id, v) }),
      h('div', { class: 'hint' }, 'Speed changes the clip length. Keyframe Speed for ramps, or Alt+drag a clip edge to stretch by hand.'),
      h('div', { class: 'btn-row' }, btn('Slow-mo dip', { title: 'Ease down to 0.3x in the middle of the clip', onclick: () => {
        store.edit(id, cc => { const d = cc.dur; delete cc.kf.spd; cc.kf.spd = [{ t: 0, v: 1, e: 'inout' }, { t: d * 0.35, v: 1, e: 'inout' }, { t: d * 0.5, v: 0.3, e: 'inout' }, { t: d * 0.65, v: 1, e: 'inout' }, { t: d, v: 1, e: 'inout' }]; });
      } }), btn('Clear ramp', { onclick: () => store.clearKeys(id, 'spd') })),
    ];
  }

  // ------------------------------------------------------------ blend / overlay
  private blendSection(c: Clip): Node[] {
    const id = c.id; const out: Node[] = [];
    if (c.kind === 'adjust') { out.push(this.slider(id, TRANSFORM[5])); out.push(h('div', { class: 'hint' }, 'Its look and effects apply to everything underneath. Drag its edges on the timeline to set the range.')); return out; }
    out.push(h('div', { class: 'quick-row' },
      h('button', { class: 'quick', type: 'button', title: 'Makes black transparent (Screen blend). For light leaks, fire, smoke and particles.', onclick: () => { store.setBlend(id, 'screen'); toast('Black removed (Screen blend)', 'ok', 1400); } }, 'Remove black'),
      h('button', { class: 'quick', type: 'button', title: 'White becomes see-through', onclick: () => { store.setBlend(id, 'multiply'); toast('White removed (Multiply blend)', 'ok', 1400); } }, 'Remove white'),
      h('button', { class: 'quick', type: 'button', title: 'Key out a green screen', onclick: () => { store.addFx(id, 'chroma'); store.setBlend(id, 'normal'); } }, 'Remove green')));
    out.push(this.chips<Blend>(BLENDS, () => store.clip(id)?.blend, b => store.setBlend(id, b), 'blends'));
    out.push(this.slider(id, TRANSFORM[5]));
    return out;
  }

  // ------------------------------------------------------------ colour
  private colorSection(c: Clip, pro: boolean): Node[] {
    const id = c.id; const out: Node[] = [];
    const lookTile = (lid: string | null, name: string) => {
      const url = lookThumb(lid);
      return h('button', { class: url ? 'look-tile' : 'look-tile plain', type: 'button', title: name, onclick: () => store.edit(id, cc => { if (lid) { cc.look = lid; cc.p.look = cc.p.look ?? 1; } else delete cc.look; }) },
        url ? h('i', { style: { backgroundImage: `url(${url})` } }) : null, h('span', null, name));
    };
    const tiles = [lookTile(null, 'None'), ...LOOKS.map(l => lookTile(l.id, l.name))];
    this.reg(() => { const cc = store.clip(id); tiles.forEach((t, i) => t.classList.toggle('on', i === 0 ? !cc?.look : LOOKS[i - 1].id === cc?.look)); });
    out.push(h('div', { class: 'look-strip' }, ...tiles));
    if (c.look) out.push(this.slider(id, LOOK_MIX));
    const basic = pro ? COLOR_BASIC : COLOR_BASIC.filter(d => simpleOnlyColor.includes(d.k));
    for (const d of basic) out.push(this.slider(id, d));
    if (!pro) { out.push(h('div', { class: 'hint pro-hint' }, 'Pro mode adds highlights, shadows, colour wheels and LUTs.')); return out; }

    out.push(h('div', { class: 'sub-head' }, 'Colour wheels'));
    out.push(h('div', { class: 'wheels' }, ...WHEELS.map(w => this.wheel(id, w.id, w.name))));
    out.push(h('div', { class: 'sub-head' }, 'Finish'));
    for (const d of COLOR_FINISH) out.push(this.slider(id, d));
    out.push(h('div', { class: 'sub-head' }, 'LUT'));
    const lutName = h('span', { class: 'dim' });
    this.reg(() => { const cc = store.clip(id); lutName.textContent = cc?.lut ? (store.project.media[cc.lut]?.name ?? 'LUT') : 'none'; });
    out.push(h('div', { class: 'btn-row' }, lutName, btn('Import .cube', { icon: 'plus', onclick: () => this.pickLut(id) }), btn('Remove', { onclick: () => store.edit(id, cc => { delete cc.lut; }) })));
    if (c.lut) out.push(this.slider(id, LUT_MIX));
    return out;
  }

  private pickLut(id: string) {
    const inp = h('input', { type: 'file', accept: '.cube', onchange: async () => {
      const f = inp.files?.[0]; if (!f) return;
      const { added, errors } = await importFiles([f]); errors.forEach(e => toast(e, 'error'));
      if (added[0]) store.edit(id, cc => { cc.lut = added[0].id; cc.p.lutMix = 1; });
    } });
    inp.click();
  }

  /** Hue/saturation puck (lift/gamma/gain) + master slider. */
  private wheel(id: string, w: string, name: string): HTMLElement {
    const S = 84, R = S / 2 - 6, K = 0.4;
    const cv = h('canvas', { class: 'wheel', width: S * 2, height: S * 2, style: `width:${S}px;height:${S}px` });
    const g = cv.getContext('2d')!; g.scale(2, 2);
    const draw = (px: number, py: number) => {
      g.clearRect(0, 0, S, S);
      const img = g.createImageData(S * 2, S * 2);
      for (let y = 0; y < S * 2; y++) for (let x = 0; x < S * 2; x++) {
        const dx = x / 2 - S / 2, dy = y / 2 - S / 2; const r = Math.hypot(dx, dy); const i = (y * S * 2 + x) * 4;
        if (r > R + 0.5) continue;
        const hue = (Math.atan2(dy, dx) / (2 * Math.PI) + 1) % 1; const sat = Math.min(1, r / R);
        const f = (n: number) => { const k = (n + hue * 6) % 6; return 1 - Math.max(0, Math.min(k, 4 - k, 1)); };
        const a = 0.2 + 0.8 * sat; img.data[i] = (0.14 + (f(5) - 0.14) * sat) * 255 * a / a; img.data[i + 1] = (0.14 + (f(3) - 0.14) * sat) * 255; img.data[i + 2] = (0.14 + (f(1) - 0.14) * sat) * 255; img.data[i + 3] = 255;
      }
      g.putImageData(img, 0, 0);
      g.setTransform(2, 0, 0, 2, 0, 0);
      g.strokeStyle = '#fff'; g.lineWidth = 1.5; g.beginPath(); g.arc(S / 2 + px, S / 2 + py, 4.5, 0, 7); g.stroke();
      g.strokeStyle = '#000a'; g.lineWidth = 1; g.beginPath(); g.arc(S / 2 + px, S / 2 + py, 5.8, 0, 7); g.stroke();
    };
    const kr = `c.${w}.r`, kg = `c.${w}.g`, kb = `c.${w}.b`, km = `c.${w}.m`;
    const SQ3 = Math.sqrt(3);
    const fromValues = () => {
      const c = store.clip(id); if (!c) return [0, 0];
      const r = store.val(c, kr), gg = store.val(c, kg), b = store.val(c, kb);
      return [((r - 0.5 * gg - 0.5 * b) / K) * R, (((SQ3 / 2) * (gg - b)) / K) * R];
    };
    const set = (e: PointerEvent) => {
      const rc = cv.getBoundingClientRect();
      let x = e.clientX - rc.left - S / 2, y = e.clientY - rc.top - S / 2;
      const m = Math.hypot(x, y); if (m > R) { x *= R / m; y *= R / m; }
      const vx = (x / R) * K, vy = (y / R) * K;
      store.setValues(id, { [kr]: (2 / 3) * vx, [kg]: -vx / 3 + vy / SQ3, [kb]: -vx / 3 - vy / SQ3 });
    };
    let drag = false;
    cv.addEventListener('pointerdown', e => { drag = true; store.busy = true; cv.setPointerCapture(e.pointerId); set(e); });
    cv.addEventListener('pointermove', e => { if (drag) set(e); });
    const up = () => { drag = false; store.busy = false; };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('dblclick', () => store.setValues(id, { [kr]: 0, [kg]: 0, [kb]: 0 }));
    this.reg(() => { const [px, py] = fromValues(); draw(Math.max(-R, Math.min(R, px)), Math.max(-R, Math.min(R, py))); });
    const mDef: PDef = { k: km, label: 'Master', min: -1, max: 1, step: 0.001, def: 0 };
    return h('div', { class: 'wheel-box' }, h('div', { class: 'dim sm' }, name), cv, this.slider(id, mDef, { label: 'Master' }));
  }

  // ------------------------------------------------------------ quality enhancer
  private qualitySection(c: Clip, pro: boolean): Node[] {
    const id = c.id; const out: Node[] = [];
    const f = c.fx.find(x => x.id === 'enhance');
    const work = isAnalysing(id);
    out.push(h('div', { class: 'btn-row' },
      btn(work ? 'Analysing…' : f ? 'Auto Enhance again' : 'Auto Enhance', { icon: 'wand', class: 'primary', disabled: work, title: 'Measure this clip and choose the settings for it', onclick: () => void autoEnhance([id]) }),
      f ? h('button', { class: 'btn ghost mini', type: 'button', title: f.on ? 'Show the original to compare' : 'Show the enhanced picture', onclick: () => compareEnhance([id]) }, icon(f.on ? 'eye' : 'eyeOff', 14)) : null,
      f ? btn(null, { icon: 'close', class: 'mini ghost', title: 'Remove the enhancer from this clip', onclick: () => removeEnhance([id]) }) : null));
    out.push(h('div', { class: 'quick-row' }, ...ENHANCE_PRESETS.map(pr => h('button', { class: 'quick', type: 'button', title: pr.blurb, onclick: () => applyPreset(pr.id, [id]) }, pr.name))));
    if (!f) {
      out.push(h('div', { class: 'hint' }, 'One click fixes noise, softness, compression blocks, size, light and colour. Pick a preset for a quick start, or Auto Enhance to have the clip measured first.'));
      return out;
    }
    let group = '';
    for (const d of ENHANCE) {
      if (d.adv || (!pro && !d.simple) || (c.kind === 'image' && d.k === 'tmp')) continue;
      if (d.group && d.group !== group) { group = d.group; out.push(h('div', { class: 'sub-head' }, group)); }
      out.push(this.slider(id, { ...d, k: `fx.enhance.${d.k}` }, { label: d.label }));
    }
    if (!pro) out.push(h('div', { class: 'hint pro-hint' }, 'Pro mode adds temporal noise, compression blocks, banding, deblur, highlight recovery and film grain.'));
    out.push(h('div', { class: 'hint' }, c.kind === 'video'
      ? 'Works on the original footage before it is scaled. Upscaling stops at the size the clip is shown at. Temporal noise compares neighbouring frames, so it acts during playback and export.'
      : 'Works on the original picture before it is scaled. Upscaling stops at the size the picture is shown at.'));
    return out;
  }

  /** Pro: every engine setting behind the sliders above (search window, motion range, halo guard, levels, grain size ...). */
  private fineTuneSection(c: Clip): Node[] {
    const id = c.id; const out: Node[] = [];
    let group = '';
    for (const d of ENHANCE) {
      if (!d.adv || (c.kind !== 'video' && (d.k === 'tmr' || d.k === 'tgd'))) continue;
      if (d.group && d.group !== group) { group = d.group; out.push(h('div', { class: 'sub-head' }, group)); }
      out.push(this.slider(id, { ...d, k: `fx.enhance.${d.k}` }, { label: d.label }));
    }
    out.push(btn('Reset fine-tuning', { class: 'mini', title: 'Put every fine-tuning value back to its default', onclick: () => store.edit(id, cc => {
      const x = cc.fx.find(q => q.id === 'enhance'); if (x) for (const d of ENHANCE) if (d.adv) x.p[d.k] = d.def;
    }) }));
    out.push(h('div', { class: 'hint' }, 'The defaults suit most footage. Search range (0 = automatic) and motion range trade speed for accuracy; keep detail decides how much fine texture the noise filter protects, and colour blend how freely it smooths colour noise. Halo guard and ghost guard stop the sharpener and the temporal filter from leaving artefacts. Black point, white point and midtones are a final levels pass.'));
    return out;
  }

  // ------------------------------------------------------------ effects
  private fxSection(c: Clip): Node[] {
    const id = c.id; const out: Node[] = [];
    for (const f of c.fx) {
      const def = FX_BY_ID[f.id]; if (!def || f.id === 'enhance') continue;           // the enhancer has its own section
      const on = h('button', { class: 'btn ghost mini', type: 'button', title: 'Enable / disable', onclick: () => store.edit(id, cc => { const x = cc.fx.find(q => q.id === f.id); if (x) x.on = !x.on; }) }, icon(f.on ? 'eye' : 'eyeOff', 14));
      const rm = btn(null, { icon: 'close', class: 'mini ghost', title: 'Remove', onclick: () => store.removeFx(id, f.id) });
      const body: Node[] = def.params.map(p => this.slider(id, { ...p, k: `fx.${f.id}.${p.k}` }, { label: p.label }));
      if (f.id === 'chroma') body.push(this.color('Key colour', () => { const x = store.clip(id)?.fx.find(q => q.id === 'chroma'); return x ? rgbHex(x.p.kr, x.p.kg, x.p.kb) : '#00ff00'; },
        hex => store.edit(id, cc => { const x = cc.fx.find(q => q.id === 'chroma'); if (x) { const [r, g, b] = hexRgb(hex); x.p.kr = r; x.p.kg = g; x.p.kb = b; } })));
      out.push(h('div', { class: 'fx-card' + (f.on ? '' : ' off') }, h('div', { class: 'fx-head' }, h('b', null, def.name), h('span', { class: 'grow' }), on, rm), ...body));
    }
    const sel = h('select', { class: 'pick', onchange: () => { if (sel.value) { store.addFx(id, sel.value); sel.value = ''; } } },
      h('option', { value: '' }, 'Add effect'),
      ...[...new Set(FX_DEFS.filter(d => d.id !== 'enhance').map(d => d.cat))].map(cat => h('optgroup', { label: cat }, ...FX_DEFS.filter(d => d.cat === cat && d.id !== 'enhance').map(d => h('option', { value: d.id }, d.name)))));
    out.push(sel);
    return out;
  }

  // ------------------------------------------------------------ animation
  private motionSection(c: Clip): Node[] {
    return [
      ...this.animBlock(c, 'animIn', 'In'),
      ...this.animBlock(c, 'animOut', 'Out'),
      ...this.animBlock(c, 'trans', 'Transition'),
      h('div', { class: 'hint' }, 'A transition plays over the end of the previous clip on the same track; some carry on into this one. To move a clip by hand, use the keyframe buttons next to Position, Size and Rotation.'),
    ];
  }

  private animBlock(c: Clip, slot: AnimSlot, title: string): Node[] {
    const id = c.id; const spec = c[slot];
    const option = (a: { id: string; name: string }) => h('option', { value: a.id }, a.name);
    const options = slot === 'trans'
      ? TRANSITION_GROUPS.map(g => h('optgroup', { label: g }, ...TRANSITIONS.filter(t => t.group === g).map(option)))
      : ANIMS.map(option);
    const pick = h('select', { class: 'pick', 'aria-label': title, onchange: () => {
      store.edit(id, cc => setAnim(cc, slot, pick.value)); if (pick.value) playAnim(id, slot);
    } }, h('option', { value: '' }, 'None'), ...options);
    this.reg(() => { pick.value = store.clip(id)?.[slot]?.type ?? ''; });
    const head = h('div', { class: 'srow compact anim-head' }, h('span', { class: 'lab' }, title), pick,
      spec ? btn(null, { icon: 'play', class: 'mini ghost', title: 'Play it', onclick: () => playAnim(id, slot) }) : h('span'));
    if (!spec) return [head];

    const def: TransMeta | AnimDef | undefined = slot === 'trans' ? TRANSITION_BY_ID[spec.type] : ANIM_BY_ID[spec.type];
    const tr = slot === 'trans' ? def as TransMeta | undefined : undefined;
    const base = baseDur(slot, spec.type);
    /** One change to this animation: a single undo step per control while dragging. */
    const change = (key: string, fn: (a: AnimSpec, cc: Clip) => void) => {
      store.edit(id, cc => { const a = cc[slot]; if (a) fn(a, cc); }, `anim:${id}:${slot}:${key}`);
      showAnim(id, slot);
    };
    const current = () => store.clip(id)?.[slot];
    const body: Node[] = [];
    if (slot === 'trans' && !clipBefore(store.project, c)) body.push((SHADER_BY_ID[spec.type]?.lead ?? 1) < 1
      ? h('div', { class: 'hint' }, 'No clip comes right before this one, so it plays as an opening on this clip.')
      : h('div', { class: 'hint warn' }, 'There is no clip right before this one on its track. Move it up against the previous clip so there is something to change from.'));

    const speeds: { id: string; name: string; k: number }[] = [{ id: 'slow', name: 'Slow', k: 2 }, { id: 'normal', name: 'Normal', k: 1 }, { id: 'fast', name: 'Fast', k: 0.6 }, { id: 'vfast', name: 'Very fast', k: 0.35 }];
    const lengthOf = (k: number) => Math.round(base * k * 20) / 20;
    body.push(this.chips(speeds, () => speeds.find(v => Math.abs((current()?.dur ?? 0) - lengthOf(v.k)) < 0.001)?.id,
      v => { change('dur', a => { a.dur = lengthOf(speeds.find(x => x.id === v)!.k); }); playAnim(id, slot); }, 'speed-row'));
    body.push(this.slider(id, { k: `anim.${slot}.dur`, label: 'Length', min: 0.1, max: 3, step: 0.05, def: base, unit: ' s' }, {
      noKey: true, get: cc => cc[slot]?.dur ?? base, set: v => change('dur', (a, cc) => { a.dur = clamp(v, 0.05, slot === 'trans' ? 10 : cc.dur); }),
    }));
    body.push(this.select('Speed curve', [['', 'Default'], ...EASINGS.map(e => [e.id, e.name] as [string, string])],
      () => { const e = current()?.ease; return typeof e === 'string' ? e : ''; },
      v => { change('ease', a => { if (v) a.ease = v as EaseName; else delete a.ease; }); playAnim(id, slot); }));
    if (def?.amt) body.push(this.slider(id, { k: `anim.${slot}.amt`, label: def.amt, min: 0, max: 2, step: 0.05, def: 1, disp: 100, unit: '%' }, {
      noKey: true, get: cc => cc[slot]?.amt ?? 1, set: v => change('amt', a => { a.amt = clamp(v, 0, 3); }),
    }));
    const dirs = tr?.dirs;
    if (dirs) body.push(this.select('Direction', dirs.map(d => [d, DIR_NAMES[d]] as [string, string]),
      () => { const d = current()?.dir as TransDir; return dirs.includes(d) ? d : dirs[0]; },
      v => { change('dir', a => { a.dir = v; }); playAnim(id, slot); }));
    if (tr?.color) body.push(this.color('Colour', () => current()?.color ?? tr.color!, v => change('color', a => { a.color = v; })));
    if (tr && tr.soft !== undefined) body.push(this.slider(id, { k: `anim.${slot}.soft`, label: 'Soft edge', min: 0, max: 1, step: 0.01, def: tr.soft, disp: 100, unit: '%' }, {
      noKey: true, get: cc => cc[slot]?.soft ?? tr.soft!, set: v => change('soft', a => { a.soft = clamp(v, 0, 1); }),
    }));
    const row: Node[] = [btn('Reset', { class: 'mini', title: 'Back to how it was designed', onclick: () => store.edit(id, cc => { const a = cc[slot]; if (a) cc[slot] = { type: a.type, dur: base }; }) })];
    if (slot === 'trans') row.push(btn('Use on every cut', { class: 'mini', title: 'Put this transition, with these settings, on every cut of this track', onclick: () => {
      const n = transitionEverywhere(id); toast(n === 1 ? 'Set on 1 cut' : `Set on ${n} cuts`, 'ok', 1600);
    } }));
    body.push(h('div', { class: 'btn-row' }, ...row));
    return [head, h('div', { class: 'anim-body' }, ...body)];
  }

  // ------------------------------------------------------------ audio
  private audioSection(c: Clip): Node[] {
    const id = c.id;
    const out: Node[] = [];
    out.push(this.slider(id, VOLUME));
    out.push(this.toggle('Mute clip', () => !!store.clip(id)?.mute, v => store.edit(id, cc => { cc.mute = v; })));
    const fade = (label: string, field: 'fadeIn' | 'fadeOut') => this.slider(id, { k: field, label, min: 0, max: 5, step: 0.05, def: 0, unit: ' s' }, {
      noKey: true, get: cc => cc[field] ?? 0, set: v => store.edit(id, cc => { cc[field] = v; }, `fade:${id}:${field}`),
    });
    out.push(fade('Fade in', 'fadeIn'), fade('Fade out', 'fadeOut'));
    return out;
  }

  // ------------------------------------------------------------ keyframes (pro)
  private keySection(c: Clip): Node[] {
    const id = c.id; const out: Node[] = [];
    const info = h('div', { class: 'dim sm' });
    const cur = (): { c: Clip; lt: number } | null => { const cc = store.clip(id); return cc ? { c: cc, lt: store.time - cc.start } : null; };
    const keysHere = (): { key: string; idx: number }[] => {
      const x = cur(); if (!x) return []; const res: { key: string; idx: number }[] = [];
      for (const key in x.c.kf) { const i = x.c.kf[key].findIndex(k => Math.abs(k.t - x.lt) < 0.5 / store.project.fps); if (i >= 0) res.push({ key, idx: i }); }
      return res;
    };
    const setEase = (e: Ease) => store.edit(id, cc => { const lt = store.time - cc.start; for (const key in cc.kf) for (const k of cc.kf[key]) if (Math.abs(k.t - lt) < 0.5 / store.project.fps) k.e = e; }, `ease:${id}`);
    const presets = h('div', { class: 'chips' }, ...[...Object.keys(EASE_PRESETS), 'hold', 'bounce', 'elastic'].map(n => h('button', { class: 'chip', type: 'button', onclick: () => setEase(n === 'hold' || n === 'bounce' || n === 'elastic' ? (n as Ease) : EASE_PRESETS[n]) }, n)));
    // bezier editor
    const SZ = 120, PAD = 14; const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg'); svg.setAttribute('viewBox', `0 0 ${SZ + PAD * 2} ${SZ + PAD * 2}`); svg.setAttribute('class', 'bez');
    const mkEl = (t: string, a: Record<string, string | number>) => { const e = document.createElementNS(svgNS, t); for (const k in a) e.setAttribute(k, String(a[k])); svg.appendChild(e); return e; };
    mkEl('rect', { x: PAD, y: PAD, width: SZ, height: SZ, fill: 'none', stroke: 'var(--line)' });
    const curve = mkEl('path', { fill: 'none', stroke: 'var(--signal)', 'stroke-width': 2 });
    const l1 = mkEl('line', { stroke: 'var(--dim)' }), l2 = mkEl('line', { stroke: 'var(--dim)' });
    const hd1 = mkEl('circle', { r: 6, fill: 'var(--text)', style: 'cursor:grab' }), hd2 = mkEl('circle', { r: 6, fill: 'var(--text)', style: 'cursor:grab' });
    let bez: [number, number, number, number] = [0.42, 0, 0.58, 1];
    const P = (x: number, y: number): [number, number] => [PAD + x * SZ, PAD + (1 - y) * SZ];
    const drawBez = () => {
      const [a, b] = P(0, 0), [c2, d] = P(1, 1), [x1, y1] = P(bez[0], bez[1]), [x2, y2] = P(bez[2], bez[3]);
      curve.setAttribute('d', `M${a} ${b} C${x1} ${y1} ${x2} ${y2} ${c2} ${d}`);
      l1.setAttribute('x1', String(a)); l1.setAttribute('y1', String(b)); l1.setAttribute('x2', String(x1)); l1.setAttribute('y2', String(y1));
      l2.setAttribute('x1', String(c2)); l2.setAttribute('y1', String(d)); l2.setAttribute('x2', String(x2)); l2.setAttribute('y2', String(y2));
      hd1.setAttribute('cx', String(x1)); hd1.setAttribute('cy', String(y1)); hd2.setAttribute('cx', String(x2)); hd2.setAttribute('cy', String(y2));
    };
    const drag = (hd: SVGElement, which: 1 | 2) => {
      let on = false;
      hd.addEventListener('pointerdown', e => { on = true; store.busy = true; hd.setPointerCapture(e.pointerId); e.preventDefault(); });
      hd.addEventListener('pointermove', e => {
        if (!on) return; const r = svg.getBoundingClientRect(); const k = (SZ + PAD * 2) / r.width;
        const x = Math.min(1, Math.max(0, ((e.clientX - r.left) * k - PAD) / SZ)); const y = Math.min(2, Math.max(-1, 1 - ((e.clientY - r.top) * k - PAD) / SZ));
        if (which === 1) { bez[0] = x; bez[1] = y; } else { bez[2] = x; bez[3] = y; }
        drawBez(); setEase([...bez] as Ease);
      });
      const up = () => { on = false; store.busy = false; }; hd.addEventListener('pointerup', up); hd.addEventListener('pointercancel', up);
    };
    drag(hd1, 1); drag(hd2, 2);
    this.reg(() => {
      const kh = keysHere();
      if (!kh.length) { info.textContent = 'Move the playhead onto a keyframe to edit its easing.'; svg.style.opacity = '0.35'; presets.style.opacity = '0.5'; return; }
      const x = cur()!; const e = x.c.kf[kh[0].key][kh[0].idx].e;
      info.textContent = `${kh.length} keyframe${kh.length > 1 ? 's' : ''} at the playhead. Easing applies to the segment after it.`;
      svg.style.opacity = '1'; presets.style.opacity = '1';
      if (Array.isArray(e)) bez = [...e] as typeof bez; else if (typeof e === 'string' && EASE_PRESETS[e]) bez = [...EASE_PRESETS[e]] as typeof bez;
      else { const pts = [0.25, 0.5, 0.75].map(q => applyEase(e, q)); bez = [0.33, pts[0] > 0.2 ? 0.8 : 0.1, 0.66, pts[2] > 0.8 ? 0.95 : 0.6]; }
      drawBez();
    });
    drawBez();
    out.push(info, presets, h('div', { class: 'bez-wrap' }, svg));
    out.push(h('div', { class: 'btn-row' },
      btn('Delete keys here', { onclick: () => { const x = cur(); if (x) store.deleteKeysAt(id, x.lt); } }),
      btn('Clear all animation', { onclick: () => store.edit(id, cc => { for (const k of Object.keys(cc.kf)) { const v = valueAt(cc, k, store.time - cc.start); delete cc.kf[k]; if (k.startsWith('fx.')) { const [, fid, p] = k.split('.'); const f = cc.fx.find(q => q.id === fid); if (f) f.p[p] = v; } else cc.p[k] = v; } }) })));
    void clipEnd; void pdefOf;
    return out;
  }

  // ------------------------------------------------------------ text
  private textSection(c: Clip): Node[] {
    const id = c.id; const out: Node[] = [];
    const T = <K extends keyof TextSpec>(k: K, v: TextSpec[K], key?: string) => store.edit(id, cc => { if (cc.text) { cc.text[k] = v; if (k === 'text') cc.name = String(v).slice(0, 24) || 'Text'; } }, key);
    const ta = h('textarea', { class: 'ta', rows: 3, spellcheck: false, oninput: () => T('text', ta.value, `txt:${id}`) });
    ta.addEventListener('keydown', e => e.stopPropagation());
    this.reg(() => { const t = store.clip(id)?.text; if (t && document.activeElement !== ta && ta.value !== t.text) ta.value = t.text; });
    out.push(ta);
    out.push(h('div', { class: 'style-strip' }, ...TEXT_STYLES.map(s => h('button', { class: 'chip', type: 'button', title: s.name, onclick: () => store.edit(id, cc => { Object.assign(cc.text!, s.patch); }) }, s.name))));
    out.push(this.select('Font', FONTS.map(f => [f, fontLabel(f)] as [string, string]), () => store.clip(id)?.text?.font ?? FONTS[0], v => T('font', v)));
    const num = (label: string, k: 'size' | 'strokeW' | 'shadow' | 'glow' | 'spacing' | 'lineH' | 'maxW' | 'bgPad' | 'bgRadius', min: number, max: number, step: number, disp = 1) =>
      this.slider(id, { k: 'txt.' + k, label, min, max, step, def: 0, disp }, { noKey: true, get: cc => (cc.text?.[k] as number) ?? 0, set: v => T(k, v as never, `t:${id}:${k}`) });
    out.push(num('Size', 'size', 1, 30, 0.1));
    out.push(this.select('Weight', [['400', 'Regular'], ['500', 'Medium'], ['600', 'Semi-bold'], ['700', 'Bold'], ['800', 'Extra bold'], ['900', 'Black']], () => String(store.clip(id)?.text?.weight ?? 800), v => T('weight', +v)));
    out.push(h('div', { class: 'btn-row' },
      ...(['left', 'center', 'right'] as const).map(a => h('button', { class: 'btn mini', type: 'button', onclick: () => T('align', a) }, a[0].toUpperCase() + a.slice(1))),
      this.toggleBtn('B/I', () => !!store.clip(id)?.text?.italic, v => T('italic', v), 'Italic'), this.toggleBtn('AA', () => !!store.clip(id)?.text?.upper, v => T('upper', v), 'Uppercase')));
    out.push(this.color('Colour', () => store.clip(id)?.text?.color ?? '#ffffff', v => T('color', v, `tc:${id}`)));
    out.push(this.color('Gradient to', () => store.clip(id)?.text?.color2 ?? '', v => T('color2', v || undefined, `tc2:${id}`), true));
    out.push(this.color('Outline colour', () => store.clip(id)?.text?.strokeColor ?? '#000000', v => T('strokeColor', v, `ts:${id}`)));
    out.push(num('Outline width', 'strokeW', 0, 30, 0.5));
    out.push(this.color('Shadow colour', () => store.clip(id)?.text?.shadowColor ?? '#000000', v => T('shadowColor', v, `tsh:${id}`)));
    out.push(num('Shadow blur', 'shadow', 0, 80, 1));
    out.push(this.color('Glow colour', () => store.clip(id)?.text?.glowColor ?? '#ffffff', v => T('glowColor', v, `tg:${id}`)));
    out.push(num('Glow size', 'glow', 0, 1, 0.01, 100));
    out.push(this.color('Background', () => store.clip(id)?.text?.bg ?? '', v => T('bg', v, `tb:${id}`), true));
    if (c.text?.bg) { out.push(num('Padding', 'bgPad', 0, 100, 1), num('Corner', 'bgRadius', 0, 100, 1)); }
    out.push(this.select('Animation', [['static', 'None'], ['type', 'Typewriter'], ['words', 'Word highlight (karaoke)'], ['pop', 'Pop-in words']], () => store.clip(id)?.text?.mode ?? 'static', v => T('mode', v as TextSpec['mode'])));
    if (c.text?.mode === 'words') out.push(this.color('Highlight', () => store.clip(id)?.text?.hl ?? '#ffe14a', v => T('hl', v, `th:${id}`)));
    if (c.text && c.text.mode !== 'static') {
      const speeds = [{ id: '0.5', name: 'Slow' }, { id: '1', name: 'Normal' }, { id: '2', name: 'Fast' }, { id: '3', name: 'Very fast' }];
      out.push(this.chips(speeds, () => String(store.clip(id)?.text?.speed ?? 1), v => T('speed', +v), 'speed-row'));
      out.push(this.slider(id, { k: 'txt.speed', label: 'Effect speed', min: 0.1, max: 6, step: 0.05, def: 1, unit: '\u00d7' }, { noKey: true, get: cc => cc.text?.speed ?? 1, set: v => T('speed', v, `t:${id}:speed`) }));
      out.push(this.slider(id, { k: 'txt.delay', label: 'Start after', min: 0, max: 10, step: 0.05, def: 0, unit: ' s' }, { noKey: true, get: cc => cc.text?.delay ?? 0, set: v => T('delay', v, `t:${id}:delay`) }));
    }
    out.push(num('Letter spacing', 'spacing', -10, 60, 0.5), num('Line height', 'lineH', 0.7, 2.5, 0.01), num('Wrap width', 'maxW', 0.2, 1, 0.01, 100));
    return out;
  }

  private toggleBtn(label: string, get: () => boolean, set: (v: boolean) => void, title: string): HTMLElement {
    const b = h('button', { class: 'btn mini', type: 'button', title, onclick: () => set(!get()) }, label);
    this.reg(() => b.classList.toggle('on', get())); return b;
  }

  // ------------------------------------------------------------ shape
  private shapeSection(c: Clip): Node[] {
    const id = c.id; const out: Node[] = [];
    const S = <K extends keyof ShapeSpec>(k: K, v: ShapeSpec[K], key?: string) => store.edit(id, cc => { if (cc.shape) cc.shape[k] = v; }, key);
    out.push(this.select('Type', [['rect', 'Rectangle'], ['round', 'Rounded'], ['ellipse', 'Ellipse'], ['triangle', 'Triangle'], ['star', 'Star'], ['line', 'Line']], () => store.clip(id)?.shape?.type ?? 'rect', v => S('type', v as ShapeSpec['type'])));
    out.push(this.color('Fill', () => store.clip(id)?.shape?.fill ?? '#ffffff', v => S('fill', v, `sf:${id}`)));
    out.push(this.color('Gradient to', () => store.clip(id)?.shape?.fill2 ?? '', v => S('fill2', v, `sf2:${id}`), true));
    const n = (label: string, k: 'w' | 'h' | 'strokeW' | 'radius' | 'angle', min: number, max: number, step: number, disp = 1) =>
      this.slider(id, { k: 'shp.' + k, label, min, max, step, def: 0, disp }, { noKey: true, get: cc => (cc.shape?.[k] as number) ?? 0, set: v => S(k, v as never, `sp:${id}:${k}`) });
    out.push(n('Width', 'w', 0.01, 2, 0.005, 100), n('Height', 'h', 0.001, 2, 0.005, 100));
    if (c.shape?.fill2) out.push(n('Gradient angle', 'angle', 0, 360, 1));
    if (c.shape?.type === 'round') out.push(n('Roundness', 'radius', 0, 0.5, 0.01, 100));
    out.push(this.color('Outline colour', () => store.clip(id)?.shape?.strokeColor ?? '#000000', v => S('strokeColor', v, `ss:${id}`)), n('Outline width', 'strokeW', 0, 60, 0.5));
    return out;
  }

  // ------------------------------------------------------------ generated overlay
  private genSection(c: Clip): Node[] {
    const id = c.id; const def = c.gen ? GEN_BY_ID[c.gen.id] : undefined; const out: Node[] = [];
    if (!def) return out;
    if (def.colors >= 1) out.push(this.color(def.colors > 1 ? 'Colour A' : 'Colour', () => store.clip(id)?.gen?.c1 ?? '#ffffff', v => store.edit(id, cc => { cc.gen!.c1 = v; }, `g1:${id}`)));
    if (def.colors >= 2) out.push(this.color('Colour B', () => store.clip(id)?.gen?.c2 ?? '#000000', v => store.edit(id, cc => { cc.gen!.c2 = v; }, `g2:${id}`)));
    for (const p of def.params) out.push(this.slider(id, p));
    out.push(this.slider(id, TRANSFORM[5]));
    out.push(h('div', { class: 'btn-row' }, btn('Shuffle pattern', { icon: 'wand', onclick: () => store.edit(id, cc => { cc.gen!.seed = Math.floor(Math.random() * 1000); }) })));
    return out;
  }
}

// ---------------------------------------------------------------- helpers
function hexRgb(hex: string): [number, number, number] {
  const s = colorHex6(hex).slice(1); return [parseInt(s.slice(0, 2), 16) / 255, parseInt(s.slice(2, 4), 16) / 255, parseInt(s.slice(4, 6), 16) / 255];
}
function rgbHex(r = 0, g = 0.8, b = 0.1): string {
  const f = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, '0');
  return '#' + f(r) + f(g) + f(b);
}
void mediaRT;
