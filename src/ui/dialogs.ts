import { h, btn, toast, icon } from './dom';
import { store } from '../core/store';
import { ASPECTS } from '../core/types';
import { TEXT_STYLES } from '../core/catalog';
import { clipEnd } from '../core/clipmath';
import { exportProject, type ExportOpts } from '../engine/exporter';
import { openSink } from '../engine/sink';
import { mediaRT, relink, isOffline } from '../media/media';

// ------------------------------------------------------------------ modal
export interface ModalHandle { el: HTMLElement; close(): void; body: HTMLElement }
export function modal(title: string, content: Node[], buttons: HTMLElement[] = [], opts: { wide?: boolean; dismiss?: boolean } = {}): ModalHandle {
  const body = h('div', { class: 'modal-body' }, ...content);
  const close = () => { back.remove(); removeEventListener('keydown', onKey, true); };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && opts.dismiss !== false) { e.stopPropagation(); close(); } };
  const card = h('div', { class: 'modal' + (opts.wide ? ' wide' : ''), role: 'dialog', 'aria-label': title },
    h('div', { class: 'modal-head' }, h('b', null, title), opts.dismiss === false ? null : btn(null, { icon: 'close', class: 'ghost', title: 'Close', onclick: close })),
    body, buttons.length ? h('div', { class: 'modal-foot' }, ...buttons) : null);
  const back = h('div', { class: 'modal-back', onpointerdown: (e: Event) => { if (e.target === back && opts.dismiss !== false) close(); } }, card);
  document.body.appendChild(back);
  addEventListener('keydown', onKey, true);
  return { el: card, close, body };
}

const row = (label: string, ctl: Node, hint?: string) => h('label', { class: 'frow' }, h('span', { class: 'fl' }, label), h('span', { class: 'fc' }, ctl), hint ? h('span', { class: 'dim fh' }, hint) : null);
function select<T extends string | number>(opts: [T, string][], val: T, onchange: (v: T) => void): HTMLSelectElement {
  const s = h('select', { class: 'pick', onchange: () => onchange((typeof val === 'number' ? Number(s.value) : s.value) as T) },
    ...opts.map(([v, l]) => h('option', { value: String(v), selected: v === val }, l)));
  return s;
}

// ------------------------------------------------------------------ export
let exporting = false;
export function openExport(beforeStart: () => void = () => {}) {
  const p = store.project;
  if (exporting) { toast('An export is already running', 'info'); return; }
  if (store.duration <= 0) { toast('Add something to the timeline first', 'info'); return; }
  const short = Math.min(p.w, p.h);
  const resOpts: [number, string][] = [];
  const dims = (s: number) => { const k = s / short; return `${Math.round(p.w * k / 2) * 2}×${Math.round(p.h * k / 2) * 2}`; };
  for (const s of [2160, 1440, 1080, 720, 540, 360]) if (s < short) resOpts.push([s, `${s}p  (${dims(s)})`]);
  resOpts.unshift([0, `Original  (${p.w}×${p.h})`]);
  const o: ExportOpts = { res: 0, fps: p.fps, quality: 'high', audio: true, format: 'mp4' };
  if (short > 1080) o.res = 1080;
  const bar = h('div', { class: 'bar' }, h('i'));
  const msg = h('div', { class: 'dim', style: 'min-height:1.4em' });
  const prog = h('div', { class: 'prog', style: 'display:none' }, bar, msg);
  const form = h('div', { class: 'form' },
    row('Resolution', select(resOpts, o.res, v => { o.res = v; })),
    row('Frame rate', select<number>([[24, '24 fps'], [30, '30 fps'], [60, '60 fps']], o.fps, v => { o.fps = v; })),
    row('Quality', select<string>([['medium', 'Good (smaller file)'], ['high', 'High'], ['max', 'Maximum']], o.quality, v => { o.quality = v as ExportOpts['quality']; })),
    row('Format', select<string>([['mp4', 'MP4 (H.264), plays everywhere'], ['webm', 'WebM (VP9)']], o.format, v => { o.format = v as ExportOpts['format']; })),
    row('Audio', h('input', { type: 'checkbox', checked: true, onchange: (e: Event) => { o.audio = (e.target as HTMLInputElement).checked; } })),
    h('div', { class: 'hint' }, `Length ${store.duration.toFixed(1)} s. Long videos are written to disk as they render.`));
  const ac = new AbortController();
  let m: ModalHandle;
  const go = btn('Export', { icon: 'download', class: 'primary', onclick: async () => {
    beforeStart();
    const name = (p.name || 'edit').replace(/[^\w\- ]+/g, '').trim() || 'edit';
    const sink = await openSink(`${name}.${o.format}`, o.format);
    if (!sink) return;
    exporting = true; go.disabled = true; form.style.display = 'none'; prog.style.display = '';
    cancel.textContent = 'Cancel';
    const t0 = performance.now();
    try {
      const info = await exportProject(JSON.parse(JSON.stringify(store.project)), o, sink, (f, t) => {
        (bar.firstElementChild as HTMLElement).style.width = Math.round(f * 100) + '%';
        const el = (performance.now() - t0) / 1000; const eta = f > 0.02 ? el / f - el : 0;
        msg.textContent = `${t}, ${Math.round(f * 100)}%` + (eta > 1 ? `, about ${Math.ceil(eta)} s left` : '');
      }, ac.signal);
      const r = await sink.finish();
      (bar.firstElementChild as HTMLElement).style.width = '100%';
      msg.innerHTML = '';
      msg.append(h('b', { class: 'ok' }, 'Done! '), `${info.w}×${info.h}, ${info.frames} frames (${info.codec}${info.audioCodec ? ' + ' + info.audioCodec : ''}).`,
        r.path ? ` Saved to ${r.path}` : sink.where === 'memory' ? ' Your browser downloaded the file.' : ' Saved.');
      cancel.textContent = 'Close';
    } catch (e) {
      await sink.abort();
      if (ac.signal.aborted) { toast('Export cancelled'); m.close(); } else {
        msg.textContent = 'Export failed: ' + (e as Error).message; msg.classList.add('err'); cancel.textContent = 'Close';
      }
    } finally { exporting = false; }
  } });
  const cancel = btn('Close', { onclick: () => { if (exporting) ac.abort(); else m.close(); } });
  m = modal('Export video', [form, prog], [cancel, go], { dismiss: false });
}

// ------------------------------------------------------------------ captions
const SRT_T = /(\d+):(\d\d):(\d\d)[,.](\d{1,3})\s*-->\s*(\d+):(\d\d):(\d\d)[,.](\d{1,3})/;
const toSec = (h_: string, m: string, s: string, ms: string) => +h_ * 3600 + +m * 60 + +s + +ms.padEnd(3, '0') / 1000;
export function parseSrt(txt: string): { text: string; start: number; dur: number }[] | null {
  if (!SRT_T.test(txt)) return null;
  const out: { text: string; start: number; dur: number }[] = [];
  for (const block of txt.replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    const ti = lines.findIndex(l => SRT_T.test(l)); if (ti < 0) continue;
    const m = lines[ti].match(SRT_T)!;
    const a = toSec(m[1], m[2], m[3], m[4]), b = toSec(m[5], m[6], m[7], m[8]);
    const text = lines.slice(ti + 1).join('\n').replace(/<[^>]+>/g, '');
    if (text && b > a) out.push({ text, start: a, dur: b - a });
  }
  return out.length ? out : null;
}

export function splitScript(txt: string, perCaption: number, start: number, total: number): { text: string; start: number; dur: number }[] {
  const lines = txt.replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean);
  const chunks: string[] = [];
  for (const line of lines) {
    const w = line.split(/\s+/);
    if (lines.length > 1 && perCaption >= 99) { chunks.push(line); continue; }
    for (let i = 0; i < w.length; i += perCaption) chunks.push(w.slice(i, i + perCaption).join(' '));
  }
  // time share ∝ characters so longer phrases stay on screen longer
  const weights = chunks.map(c => 6 + c.length); const sum = weights.reduce((a, b) => a + b, 0) || 1;
  let t = start; const out: { text: string; start: number; dur: number }[] = [];
  chunks.forEach((c, i) => { const d = (weights[i] / sum) * total; out.push({ text: c, start: t, dur: d }); t += d; });
  return out;
}

export function openCaptions() {
  const sel = store.primary;
  const hasRange = !!sel && sel.kind !== 'adjust';
  const a = hasRange ? sel!.start : 0, b = hasRange ? clipEnd(sel!) : Math.max(store.duration, 3);
  let per = 3, style = 'bold';
  const ta = h('textarea', { class: 'ta', rows: 7, placeholder: 'Paste a script. It is split into captions and spread over the selected clip, or over the whole video.\n\nPaste or load an .srt file to use its own timings.' });
  const info = h('div', { class: 'hint' });
  const upd = () => {
    const srt = parseSrt(ta.value);
    info.textContent = srt ? `${srt.length} timed captions found in SRT.` : hasRange ? `Spreads over “${sel!.name}” (${(b - a).toFixed(1)} s).` : `Spreads over the whole edit (${(b - a).toFixed(1)} s).`;
  };
  ta.addEventListener('input', upd); upd();
  const file = h('input', { type: 'file', accept: '.srt,.vtt,.txt', style: 'display:none', onchange: async () => { const f = file.files?.[0]; if (f) { ta.value = await f.text(); upd(); } } });
  const m = modal('Captions', [
    ta, h('div', { class: 'frow' }, btn('Load .srt / .txt', { icon: 'folder', onclick: () => file.click() }), file),
    row('Words per caption', select<number>([[1, '1 (karaoke)'], [2, '2'], [3, '3'], [4, '4'], [6, '6'], [99, 'One line each']], per, v => { per = v; })),
    row('Style', select<string>(TEXT_STYLES.map(s => [s.id, s.name] as [string, string]), style, v => { style = v; })), info,
  ], [btn('Cancel', { onclick: () => m.close() }), btn('Add captions', { class: 'primary', icon: 'check', onclick: () => {
    const txt = ta.value.trim(); if (!txt) { toast('Type or paste some text first', 'info'); return; }
    const items = parseSrt(txt) ?? splitScript(txt, per, a, Math.max(0.5, b - a));
    const patch = { ...(TEXT_STYLES.find(s => s.id === style)?.patch ?? {}) };
    const y = store.project.h > store.project.w ? 0.24 : 0.36;
    store.addCaptions(items, patch, y); toast(`${items.length} captions added. Drag one on the preview to reposition.`, 'ok', 4000); m.close();
  } })], { wide: true });
}

// ------------------------------------------------------------------ relink
export function offlineMedia() { return Object.values(store.project.media).filter(x => !mediaRT.has(x.id) && !x.synth); }
export function openRelink() {
  const list = offlineMedia();
  if (!list.length) { toast('All media is linked', 'ok'); return; }
  const refresh = () => { const left = offlineMedia(); ul.replaceChildren(...left.map(x => h('li', null, icon(x.kind === 'audio' ? 'music' : 'media', 14), ' ', x.name))); if (!left.length) { toast('All media relinked', 'ok'); m.close(); } };
  const ul = h('ul', { class: 'offline-list' });
  const inp = h('input', { type: 'file', multiple: true, style: 'display:none', onchange: async () => { const n = await relink([...(inp.files ?? [])]); toast(n ? `Relinked ${n} file${n > 1 ? 's' : ''}` : 'No matching file names found', n ? 'ok' : 'error'); inp.value = ''; refresh(); } });
  const m = modal('Relink media', [h('p', null, 'Projects store references to your files, not the video itself. Choose the original files again; they are matched by file name.'), ul, inp],
    [btn('Close', { onclick: () => m.close() }), btn('Choose files', { class: 'primary', icon: 'folder', onclick: () => inp.click() })]);
  refresh();
  void isOffline;
}

// ------------------------------------------------------------------ canvas / project settings
export function openCanvas() {
  const p = store.project;
  let w = p.w, h_ = p.h;
  const wi = h('input', { type: 'number', class: 'num', min: 16, max: 8192, value: w, oninput: () => { w = +wi.value; } });
  const hi = h('input', { type: 'number', class: 'num', min: 16, max: 8192, value: h_, oninput: () => { h_ = +hi.value; } });
  const grid = h('div', { class: 'aspect-grid' }, ...ASPECTS.map(a => {
    const r = a.w / a.h; const bw = r >= 1 ? 34 : 34 * r, bh = r >= 1 ? 34 / r : 34;
    return h('button', { class: 'aspect' + (a.w === p.w && a.h === p.h ? ' on' : ''), type: 'button', onclick: () => { w = a.w; h_ = a.h; wi.value = String(w); hi.value = String(h_); [...grid.children].forEach(c => c.classList.remove('on')); (grid.children[ASPECTS.indexOf(a)] as HTMLElement).classList.add('on'); } },
      h('i', { style: { width: bw + 'px', height: bh + 'px' } }), h('b', null, a.id), h('span', null, a.name.replace(/ \d+:\d+$/, '')));
  }));
  let fps = p.fps; let bg = p.bg;
  const m = modal('Canvas & project', [
    grid, row('Size (px)', h('span', { class: 'inline' }, wi, ' × ', hi)),
    row('Frame rate', select<number>([[24, '24'], [25, '25'], [30, '30'], [50, '50'], [60, '60']], fps, v => { fps = v; })),
    row('Background', h('input', { type: 'color', value: p.bg, oninput: (e: Event) => { bg = (e.target as HTMLInputElement).value; } })),
    h('div', { class: 'hint' }, 'Changing the canvas keeps your clips; use Fit / Fill / Stretch in the inspector to re-frame footage.'),
  ], [btn('Cancel', { onclick: () => m.close() }), btn('Apply', { class: 'primary', icon: 'check', onclick: () => {
    w = Math.max(16, Math.round(w / 2) * 2); h_ = Math.max(16, Math.round(h_ / 2) * 2);
    if (w !== p.w || h_ !== p.h) store.setAspect(w, h_);
    if (fps !== p.fps) store.setFps(fps);
    if (bg !== p.bg) store.setBg(bg);
    m.close();
  } })]);
}

// ------------------------------------------------------------------ shortcuts help
export function openShortcuts() {
  const rows: [string, string][] = [['Space', 'Play / pause'], ['S', 'Split at playhead'], ['Delete', 'Delete selected (ripple on Main)'], ['Ctrl+Z / Ctrl+Y', 'Undo / redo'],
    ['Ctrl+D', 'Duplicate'], ['M', 'Add marker'], ['← / →', 'Step one frame (Shift = 1 s)'], ['Home / End', 'Jump to start / end'], ['K', 'Add / remove keyframe on Position'],
    ['Alt + drag a clip edge', 'Stretch the clip in time (changes speed)'], ['Ctrl + wheel', 'Zoom timeline'], ['Drag on preview', 'Move; corners scale, side handles STRETCH, top knob rotates'],
    ['Ctrl+S / Ctrl+O', 'Save / open project']];
  const m = modal('Keyboard shortcuts', [h('table', { class: 'keys' }, ...rows.map(([k, d]) => h('tr', null, h('td', null, h('kbd', null, k)), h('td', null, d))))], [btn('Close', { class: 'primary', onclick: () => m.close() })]);
}
