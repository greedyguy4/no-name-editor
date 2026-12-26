// The start screen: make a new edit and name it, or open one of the saved ones.
import { h, btn, toast, contextMenu, fmtTime } from './dom';
import { modal } from './dialogs';
import { ASPECTS } from '../core/types';
import { listProjects, nextName, parseProject, type ProjectRec } from '../core/projects';
import { persistent } from '../core/db';
import { setVaultEnabled, vaultBytes, vaultEnabled } from '../media/vault';
import { currentId, deleteEdit, duplicateEdit, newEdit, openEdit, renameEdit } from './session';

export interface HomeHooks {
  /** An edit has just been opened (or the person went back to the open one). */
  entered(): void;
  /** Pick a .nne file from disk. Resolves true if one was opened. */
  openFile(): Promise<boolean>;
}

const SHAPES: { id: string; label: string; title: string }[] = [
  { id: '', label: 'Auto', title: 'Take the shape of the first video or photo you add' },
  { id: '9:16', label: '9:16', title: 'TikTok, Reels, Shorts' },
  { id: '16:9', label: '16:9', title: 'YouTube' },
  { id: '1:1', label: '1:1', title: 'Square' },
  { id: '4:5', label: '4:5', title: 'Portrait feed post' },
];

function when(t: number): string {
  const d = new Date(t), now = new Date();
  const mins = Math.floor((now.getTime() - t) / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins} min ago`;
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86400000);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}
const shapeOf = (w: number, h: number) => ASPECTS.find(a => Math.abs(a.w / a.h - w / h) < 0.005)?.id ?? `${w}×${h}`;
const size = (b: number) => b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.max(0, Math.round(b / 1024 ** 2))} MB`;

export class Home {
  readonly el: HTMLElement;
  private grid = h('div', { class: 'edits' });
  private count = h('span', { class: 'dim' });
  private nameIn: HTMLInputElement;
  private search: HTMLInputElement;
  private back: HTMLButtonElement;
  private foot = h('div', { class: 'home-foot' });
  private shape = '';
  private list: ProjectRec[] = [];
  private busy = false;

  constructor(private hooks: HomeHooks) {
    this.nameIn = h('input', { class: 'home-name', type: 'text', spellcheck: false, maxLength: 80, 'aria-label': 'Name of the new edit',
      onkeydown: (e: KeyboardEvent) => { e.stopPropagation(); if (e.key === 'Enter') void this.create(); } });
    this.search = h('input', { class: 'home-search', type: 'text', placeholder: 'Search by name', spellcheck: false, 'aria-label': 'Search your edits',
      oninput: () => this.paint(), onkeydown: (e: KeyboardEvent) => e.stopPropagation() });
    const shapeBtns = SHAPES.map(s => h('button', { type: 'button', class: 'chip', title: s.title, onclick: () => { this.shape = s.id; mark(); } }, s.label));
    const mark = () => shapeBtns.forEach((b, i) => b.classList.toggle('on', SHAPES[i].id === this.shape));
    mark();
    this.back = btn('Back to edit', { class: 'ghost', title: 'Return to the open edit (Esc)', onclick: () => this.leave() });
    this.el = h('div', { class: 'home' },
      h('header', { class: 'home-top' }, h('div', { class: 'logo' }, 'No name editor'), h('span', { class: 'grow' }), this.back,
        btn('Open project file', { icon: 'folder', title: 'Open a .nne file saved earlier', onclick: () => void this.fromFile() })),
      h('div', { class: 'home-body' }, h('div', { class: 'home-inner' },
        h('h2', null, 'New edit'),
        h('div', { class: 'new-row' }, this.nameIn, h('div', { class: 'chips', role: 'group', 'aria-label': 'Canvas shape' }, ...shapeBtns),
          btn('Create', { class: 'primary tall', onclick: () => void this.create() })),
        h('div', { class: 'edits-head' }, h('h2', null, 'Your edits'), this.count, h('span', { class: 'grow' }), this.search),
        this.grid,
        this.foot)));
    this.el.style.display = 'none';
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape' && this.visible && currentId() && !document.querySelector('.modal-back, .ctx')) { e.preventDefault(); this.leave(); }
    });
  }

  get visible() { return this.el.style.display !== 'none'; }

  async show() {
    this.el.style.display = '';
    this.back.style.display = currentId() ? '' : 'none';
    this.search.value = '';
    await this.refresh();
    if (matchMedia('(pointer: fine)').matches) this.nameIn.focus();
  }
  hide() { this.el.style.display = 'none'; }
  private leave() { this.hide(); this.hooks.entered(); }

  async refresh() {
    try { this.list = await listProjects(); }
    catch (e) { this.list = []; toast('Could not read your edits: ' + (e as Error).message, 'error', 6000); }
    this.nameIn.placeholder = nextName(this.list);
    this.back.style.display = currentId() ? '' : 'none';
    this.paint();
    void this.paintFoot();
  }

  private paint() {
    this.count.textContent = this.list.length ? String(this.list.length) : '';
    this.search.style.display = this.list.length > 6 ? '' : 'none';
    const q = this.search.value.trim().toLowerCase();
    const shown = q ? this.list.filter(p => p.name.toLowerCase().includes(q)) : this.list;
    if (!shown.length) {
      this.grid.replaceChildren(h('div', { class: 'edits-empty dim' }, q ? 'No edit has that in its name.' : 'No edits yet. Give one a name above and press Create.'));
      return;
    }
    this.grid.replaceChildren(...shown.map(p => this.card(p)));
  }

  private card(p: ProjectRec): HTMLElement {
    const name = h('div', { class: 'edit-name', title: p.name }, p.name || 'Untitled edit');
    const more = btn(null, { icon: 'more', class: 'ghost more', title: 'Rename, duplicate or delete', onclick: e => { e.stopPropagation(); const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); this.menu(p, name, r.left, r.bottom + 4); } });
    const thumb = h('div', { class: 'edit-thumb' }, p.thumb ? h('img', { src: p.thumb, alt: '' }) : h('span', { class: 'dim' }, p.clips ? '' : 'Empty'));
    const card = h('div', { class: 'edit-card' + (p.id === currentId() ? ' current' : ''), role: 'button', tabIndex: 0, 'aria-label': `Open ${p.name}` },
      thumb,
      h('div', { class: 'edit-info' }, name, more,
        h('div', { class: 'edit-facts dim' }, [when(p.updated), p.clips ? fmtTime(p.dur, 30, false) : null, shapeOf(p.w, p.h)].filter(Boolean).join(' · '))));
    card.addEventListener('click', e => { if (!(e.target as HTMLElement).closest('input, button')) void this.open(p.id); });
    card.addEventListener('keydown', e => { if (e.target === card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); void this.open(p.id); } });
    card.addEventListener('contextmenu', e => { e.preventDefault(); this.menu(p, name, e.clientX, e.clientY); });
    return card;
  }

  private menu(p: ProjectRec, name: HTMLElement, x: number, y: number) {
    contextMenu(x, y, [
      { label: 'Open', icon: 'folder', onclick: () => void this.open(p.id) },
      { label: 'Rename', icon: 'text', onclick: () => this.rename(p, name) },
      { label: 'Duplicate', icon: 'copy', onclick: () => void this.act(() => duplicateEdit(p.id)) },
      { label: 'Save as a file…', icon: 'download', onclick: () => this.download(p) },
      'sep',
      { label: 'Delete…', icon: 'trash', danger: true, onclick: () => this.confirmDelete(p) },
    ]);
  }

  private rename(p: ProjectRec, name: HTMLElement) {
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return; done = true;
      void this.act(async () => { if (keep) await renameEdit(p.id, inp.value); });
    };
    const inp = h('input', { class: 'edit-rename', value: p.name, maxLength: 80, spellcheck: false, onblur: () => finish(true),
      onkeydown: (e: KeyboardEvent) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); } });
    name.replaceWith(inp); inp.focus(); inp.select();
  }

  private download(p: ProjectRec) {
    try {
      parseProject(p.json);
      const a = h('a', { href: URL.createObjectURL(new Blob([p.json], { type: 'application/json' })), download: (p.name.replace(/[^\w\- ]+/g, '').trim() || 'edit') + '.nne' });
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
    } catch (e) { toast('Could not save the file: ' + (e as Error).message, 'error'); }
  }

  private confirmDelete(p: ProjectRec) {
    const m = modal('Delete this edit?', [
      h('p', { style: 'margin:0' }, `"${p.name}" will be removed from your list. This can't be undone.`),
      h('p', { class: 'dim', style: 'margin:0' }, 'The video, photo and audio files you imported from your computer are not touched.'),
    ], []);
    m.el.appendChild(h('div', { class: 'modal-foot' },
      btn('Cancel', { onclick: () => m.close() }),
      btn('Delete', { class: 'danger', onclick: () => { m.close(); void this.act(() => deleteEdit(p.id)); } })));
  }

  /** Run a change to the list, then show the result. */
  private async act(fn: () => Promise<void>) {
    try { await fn(); } catch (e) { toast((e as Error).message, 'error', 5000); }
    await this.refresh();
  }

  private async open(id: string) {
    if (this.busy) return; this.busy = true;
    try { if (await openEdit(id)) this.leave(); else await this.refresh(); }
    catch (e) { toast('Could not open it: ' + (e as Error).message, 'error', 6000); }
    finally { this.busy = false; }
  }

  private async create() {
    if (this.busy) return; this.busy = true;
    const name = this.nameIn.value.trim() || this.nameIn.placeholder;
    const a = ASPECTS.find(a => a.id === this.shape);
    try { await newEdit(name, a ? { w: a.w, h: a.h } : undefined); this.nameIn.value = ''; this.leave(); }
    catch (e) { toast('Could not create it: ' + (e as Error).message, 'error', 6000); }
    finally { this.busy = false; }
  }

  private async fromFile() { if (await this.hooks.openFile()) this.hide(); }

  private async paintFoot() {
    const saved = await persistent();
    const used = await vaultBytes();
    const cb = h('input', { type: 'checkbox', checked: vaultEnabled(), onchange: () => setVaultEnabled(cb.checked) });
    this.foot.replaceChildren(...(saved ? [
      h('label', { class: 'check' }, cb, h('span', null, 'Keep a copy of imported files, so edits open again without choosing them')),
      h('span', { class: 'dim' }, used ? `${size(used)} used. Deleting an edit frees its copies.` : ''),
    ] : [h('span', { class: 'hint warn' }, 'Storage is blocked here, so edits are only kept until you close the app. Save them as files.')]));
  }
}
