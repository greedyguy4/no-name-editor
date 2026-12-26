// Tiny DOM helpers + inline icon set (no framework: keeps the bundle small and memory low).

type Child = Node | string | number | null | false | undefined;
type Props = { [k: string]: unknown } | null;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const k in props) {
      const v = props[k];
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = String(v);
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v as object);
      else if (k === 'style') el.setAttribute('style', String(v));
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      else if (k === 'dataset') Object.assign(el.dataset, v as object);
      else if (k in el && k !== 'list') (el as unknown as Record<string, unknown>)[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of kids) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const $ = <T extends HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T | null;

const P: Record<string, string> = {
  play: 'M8 5v14l11-7z', pause: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z',
  skipS: 'M6 5v14M19 5v14l-10-7z', skipE: 'M18 5v14M5 5v14l10-7z',
  stepB: 'M15 6l-6 6 6 6', stepF: 'M9 6l6 6-6 6',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3', redo: 'M15 14l5-5-5-5M20 9H10a6 6 0 000 12h3',
  scissors: 'M6 6a3 3 0 100 .01M6 18a3 3 0 100 .01M8.5 8l11 9M8.5 16l11-9',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6',
  copy: 'M8 8h11v12H8zM5 16V4h11', magnet: 'M5 4v7a7 7 0 0014 0V4h-4v7a3 3 0 01-6 0V4zM5 8h4M15 8h4',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 100 6 3 3 0 000-6z',
  eyeOff: 'M3 3l18 18M10.6 6.2A9.6 9.6 0 0112 6c6 0 10 6 10 6a17 17 0 01-3.2 3.7M6.4 7.6A17 17 0 002 12s4 7 10 7a9 9 0 004-1M9.9 9.9a3 3 0 004.2 4.2',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 018 0v3', unlock: 'M6 11h12v9H6zM8 11V8a4 4 0 017.5-2',
  vol: 'M4 9v6h4l5 4V5L8 9zM16 8.5a5 5 0 010 7M18.5 6a8.5 8.5 0 010 12', mute: 'M4 9v6h4l5 4V5L8 9zM17 9l5 6M22 9l-5 6',
  plus: 'M12 5v14M5 12h14', close: 'M6 6l12 12M18 6L6 18', check: 'M5 12l5 5 9-10',
  media: 'M3 5h18v14H3zM3 15l5-5 4 4 3-3 6 6M9 9a1 1 0 100 .01', text: 'M5 6V4h14v2M12 4v16M9 20h6',
  layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5M3 17.5l9 5 9-5', fx: 'M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2zM19 3v4M17 5h4',
  palette: 'M12 3a9 9 0 100 18c1.5 0 2-1 1.5-2s0-2.5 1.5-2.5H18a3 3 0 003-3 9 9 0 00-9-10.5zM7.5 11a1 1 0 100 .01M10 7a1 1 0 100 .01M15 7a1 1 0 100 .01',
  motion: 'M4 12h6M4 7h10M4 17h10M16 8l5 4-5 4z', music: 'M9 18V5l11-2v13M9 18a3 3 0 11-6 0 3 3 0 016 0zM20 16a3 3 0 11-6 0 3 3 0 016 0z',
  wand: 'M4 20L16 8M14 4l1.5 3L19 8.5 15.5 10 14 13l-1.5-3L9 8.5 12.5 7zM5 4v3M3.5 5.5h3', zoomIn: 'M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-5-5M11 8v6M8 11h6', zoomOut: 'M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-5-5M8 11h6',
  fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5', download: 'M12 4v11M7 11l5 5 5-5M4 20h16', folder: 'M3 6h6l2 2h10v11H3z',
  save: 'M5 3h12l3 3v15H5zM8 3v6h8V3M8 21v-7h8v7', diamond: 'M12 3l8 9-8 9-8-9z', flipH: 'M12 3v18M8 7L3 17h5zM16 7l5 10h-5z', flipV: 'M3 12h18M7 8l10-5v5zM7 16l10 5v-5z',
  link: 'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1', gear: 'M12 9a3 3 0 100 6 3 3 0 000-6zM19 12a7 7 0 00-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 00-2-1.2L14 3h-4l-.6 2.7a7 7 0 00-2 1.2l-2.3-1-2 3.4 2 1.5A7 7 0 005 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-1a7 7 0 002 1.2L10 21h4l.6-2.7a7 7 0 002-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z',
  marker: 'M6 3h12v11l-6 7-6-7z', loop: 'M17 2l4 4-4 4M3 11V9a3 3 0 013-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 01-3 3H3',
  home: 'M4 11l8-7 8 7M6 9.5V20h12V9.5', more: 'M5 12h.01M12 12h.01M19 12h.01',
  chev: 'M6 9l6 6 6-6', chevR: 'M9 6l6 6-6 6', menu: 'M4 6h16M4 12h16M4 18h16', ratio: 'M5 3h14v18H5z', safe: 'M4 4h16v16H4zM8 8h8v8H8z',
  waves: 'M3 12h2M7 8v8M11 5v14M15 9v6M19 11v2', bolt: 'M13 2L4 14h7l-1 8 9-12h-7z', grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  star: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z', extract: 'M4 5h10v14H4zM14 9l6 3-6 3', crop: 'M7 3v14h14M3 7h14v14',
};

export function icon(name: string, size = 16): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', String(size)); svg.setAttribute('height', String(size));
  svg.setAttribute('fill', name === 'play' || name === 'diamond' || name === 'marker' || name === 'star' ? 'currentColor' : 'none');
  svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
  svg.classList.add('ico');
  const path = document.createElementNS(ns, 'path'); path.setAttribute('d', P[name] ?? P.plus); svg.appendChild(path);
  return svg;
}

export function btn(label: string | Node | null, opts: { icon?: string; title?: string; class?: string; onclick?: (e: MouseEvent) => void; disabled?: boolean } = {}): HTMLButtonElement {
  return h('button', { class: 'btn ' + (opts.class ?? ''), title: opts.title, onclick: opts.onclick, disabled: opts.disabled, type: 'button' },
    opts.icon ? icon(opts.icon) : null, label ? (typeof label === 'string' ? h('span', null, label) : label) : null);
}

// ---------------------------------------------------------------- toasts
let toastHost: HTMLElement | null = null;
export function toast(msg: string, kind: 'info' | 'error' | 'ok' = 'info', ms = 3200) {
  if (!toastHost) { toastHost = h('div', { class: 'toasts' }); document.body.appendChild(toastHost); }
  const t = h('div', { class: 'toast ' + kind }, msg);
  toastHost.appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
}

// ------------------------------------------------------------- context menu
export function contextMenu(x: number, y: number, items: ({ label: string; icon?: string; onclick: () => void; danger?: boolean } | 'sep')[]) {
  document.querySelector('.ctx')?.remove();
  const m = h('div', { class: 'ctx', style: { left: x + 'px', top: y + 'px' } },
    ...items.map(it => it === 'sep' ? h('div', { class: 'sep' }) :
      h('button', { class: 'ctx-item' + (it.danger ? ' danger' : ''), onclick: () => { m.remove(); it.onclick(); } }, it.icon ? icon(it.icon, 14) : h('span', { class: 'ico-sp' }), it.label)));
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  if (r.right > innerWidth) m.style.left = (innerWidth - r.width - 6) + 'px';
  if (r.bottom > innerHeight) m.style.top = (innerHeight - r.height - 6) + 'px';
  const close = (e: Event) => { if (!m.contains(e.target as Node)) { m.remove(); removeEventListener('pointerdown', close, true); } };
  setTimeout(() => addEventListener('pointerdown', close, true), 0);
}

export function fmtTime(t: number, fps = 30, frames = true): string {
  t = Math.max(0, t);
  const m = Math.floor(t / 60), s = Math.floor(t % 60), f = Math.floor((t - Math.floor(t)) * fps);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${frames ? '.' + String(f).padStart(2, '0') : ''}`;
}

/** Timecode as HH:MM:SS:FF – the way editors read time. */
export function fmtTC(t: number, fps = 30): string {
  t = Math.max(0, t); const fr = Math.round(fps);
  const total = Math.floor(t * fps + 1e-6); const f = total % fr; const sec = Math.floor(total / fr);
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${p2(Math.floor(sec / 3600))}:${p2(Math.floor(sec / 60) % 60)}:${p2(sec % 60)}:${p2(f)}`;
}

export function colorHex6(c: string): string {
  if (/^#[0-9a-f]{6}/i.test(c)) return c.slice(0, 7);
  if (/^#[0-9a-f]{3}$/i.test(c)) return '#' + c.slice(1).split('').map(x => x + x).join('');
  return '#ffffff';
}
