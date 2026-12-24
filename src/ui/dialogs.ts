import { h, btn, toast, icon } from './dom';
import { store } from '../core/store';
import { ASPECTS } from '../core/types';
import { TEXT_STYLES } from '../core/catalog';
import { clipEnd } from '../core/clipmath';
import { exportProject, type ExportOpts } from '../engine/exporter';
import { openSink } from '../engine/sink';
import { mediaRT, relink, isOffline, proxiesEnabled, setProxiesEnabled, onProxyChange } from '../media/media';
import type { Engine } from '../engine/playback';
import { gpuInfo, hostName, isLinux, getPreviewIssue } from '../engine/perf';
import { previewCache, canPlayRendered, type PlayMode } from '../engine/cache';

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
    exporting = true; previewCache.hold(true); go.disabled = true; form.style.display = 'none'; prog.style.display = '';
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
    } finally { exporting = false; previewCache.hold(false); }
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

// ------------------------------------------------------------------ about + diagnostics
export function openAbout(engine: Engine) {
  const gpu = gpuInfo(engine.gl);
  const dec = (mime: string) => { try { return document.createElement('video').canPlayType(mime) ? 'yes' : 'no'; } catch { return 'no'; } };
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  const line = (k: string, v: string | Node) => h('tr', null, h('td', { class: 'dim' }, k), h('td', null, v));
  const live = h('table', { class: 'keys diag' });
  const copies = h('div', { class: 'diag-copies' });
  const cacheLine = h('div', { class: 'dim' });
  const result = h('div', { class: 'hint' }, 'Speed test draws the current frame many times and reports how long each takes.');
  const paint = () => {
    const s = engine.snapshot();
    live.replaceChildren(
      line('Preview mode', `${s.levelName}${s.draft ? ' (simple effects)' : ''} · ${Math.round(s.scale * 100)}% size · up to ${s.fpsCap} fps`),
      line('Playing at', s.fps ? `${s.fps.toFixed(0)} fps` : 'not playing'),
      line('Layers', `${s.layers} on screen (${s.fastLayers} on the fast path)`),
      line('Skipped frames', String(s.dropped)));
    const cs = previewCache.stats(); const ov = previewCache.overall();
    cacheLine.textContent = `Rendered preview: ${ov.ready} of ${ov.total} parts around the playhead ready · ${cs.segments} kept (${(cs.bytes / 1048576).toFixed(0)} MB) · rendered ${cs.worker ? 'in the background' : 'in the editor'}${ov.busy && ov.ready < ov.total ? ` · ${Math.round(ov.p * 100)}%` : ''}`;
    const items = Object.values(store.project.media).filter(m => m.kind === 'video').map(m => {
      const st = mediaRT.get(m.id)?.proxy;
      const txt = !mediaRT.has(m.id) ? 'offline' : !st ? (mediaRT.get(m.id)?.proxyUrl ? 'ready' : 'not needed') : st.state === 'busy' ? `making ${Math.round(st.p * 100)}%` : st.state === 'queued' ? 'waiting' : st.state === 'ready' ? 'ready' : 'could not be made';
      return h('tr', null, h('td', null, m.name), h('td', { class: 'dim' }, txt));
    });
    copies.replaceChildren(items.length ? h('table', { class: 'keys diag' }, ...items) : h('div', { class: 'dim' }, 'No video in this project yet.'));
  };
  paint();
  const timer = setInterval(paint, 700);
  const off = onProxyChange(paint);
  const check = h('input', { type: 'checkbox', checked: proxiesEnabled(), onchange: () => setProxiesEnabled(check.checked) });
  const m = modal('About and diagnostics', [
    h('table', { class: 'keys diag' },
      line('Build', __BUILD__),
      line('Graphics', `${gpu.renderer || 'unknown'}${gpu.software ? '  (software drawing, no graphics card in use)' : ''}`),
      line('Processor', `${navigator.hardwareConcurrency || '?'} threads${mem ? `, ${mem}+ GB memory` : ''}`),
      line('Can play', `H.264 ${dec('video/mp4; codecs="avc1.640028"')} · HEVC ${dec('video/mp4; codecs="hvc1.1.6.L93.B0"')} · VP9 ${dec('video/webm; codecs="vp9"')}`),
      line('Video encoder', 'VideoEncoder' in window ? 'available' : 'missing'),
      line('System', hostName()),
      ...(getPreviewIssue() ? [line('Last preview problem', getPreviewIssue())] : [])),
    ...(isLinux() && (dec('video/mp4; codecs="avc1.640028"') === 'no' || !('VideoEncoder' in window))
      ? [h('div', { class: 'hint warn' }, 'This system cannot play or encode H.264 yet. Install the GStreamer plugins (gstreamer1.0-plugins-good, gstreamer1.0-plugins-bad and gstreamer1.0-libav on Debian and Ubuntu), restart the editor, and check again. WebM export works without them.')]
      : []),
    ...(gpu.software ? [h('div', { class: 'hint warn' }, 'This computer is drawing the preview on the processor because no graphics acceleration is available. The preview runs at a lower size to stay smooth. Export is not affected. Updating the graphics driver usually fixes this.')] : []),
    h('h4', null, 'Preview'), live,
    h('h4', null, 'Playback'),
    ...(!canPlayRendered ? [h('div', { class: 'hint' }, 'On Linux the preview draws your edit live, from frames the editor decodes itself. Export is always full quality.')] : [
    h('div', { class: 'diag-actions' }, ...(['rendered', 'live'] as PlayMode[]).map(m =>
      btn({ rendered: 'Rendered (recommended)', live: 'Live' }[m], { class: previewCache.mode === m ? 'primary' : '', onclick: ev => {
        previewCache.setMode(m); (ev.currentTarget as HTMLElement).parentElement!.querySelectorAll('button').forEach(b => b.classList.remove('primary')); (ev.currentTarget as HTMLElement).classList.add('primary');
      } }))),
    h('div', { class: 'hint' }, 'Rendered plays a finished copy of your edit that is prepared ahead of the playhead and refreshed automatically after every change, so it is smooth on any device. Live draws the edit as it plays, which can stutter on heavy edits.'),
    cacheLine]),
    h('div', { class: 'diag-actions' },
      btn('Run speed test', { onclick: () => {
        result.textContent = 'Testing…';
        setTimeout(() => {
          const r = engine.benchmark(24);
          const fps = 1000 / Math.max(0.01, r.ms);
          result.textContent = `One frame takes ${r.ms.toFixed(1)} ms at ${r.w}×${r.h} with ${r.layers} layer${r.layers === 1 ? '' : 's'} (about ${fps >= 1000 ? '1000+' : Math.round(fps)} fps). ` +
            (r.ms < 12 ? 'That is plenty for smooth playback.' : r.ms < 28 ? 'Good for 30 fps playback.' : 'Too slow for full speed, so the preview will use a lighter mode.');
        }, 30);
      } }),
      btn('Reset preview mode', { onclick: () => { engine.resetLevel(); paint(); toast('Preview mode reset', 'ok'); } }),
      ...(canPlayRendered ? [btn('Clear rendered preview', { onclick: () => { void previewCache.clear().then(paint); } })] : [])),
    result,
    h('h4', null, 'Small preview copies'),
    h('label', { class: 'check' }, check, ' Make small copies of big or high frame rate clips for smooth playback'),
    copies,
    h('div', { class: 'hint' }, 'Copies are only used in the preview. Export always uses your original files.'),
  ], [btn('Close', { class: 'primary', onclick: () => m.close() })], { wide: true });
  // stop the refresh timer however the dialog is closed (button, Esc, backdrop)
  const mo = new MutationObserver(() => { if (!document.body.contains(m.el)) { clearInterval(timer); off(); mo.disconnect(); } });
  mo.observe(document.body, { childList: true });
}
