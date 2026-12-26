// Which saved edit is open, keeping it saved, and bringing its media back when it is opened again.
import { store } from '../core/store';
import {
  addProject, blankProject, dropPending, factsOf, getProject, keepPending, listProjects, parseProject, putProject, removeProject,
} from '../core/projects';
import { mediaRT, relink, thumbAt } from '../media/media';
import { recall, sweepVault, vaultKey } from '../media/vault';
import { restoreSynth } from '../media/synth';
import { toast } from './dom';
import { forgetFile } from './files';
import type { Project } from '../core/types';

let current: string | null = null;
let savedJson = '';
let savedThumb = '';
let timer = 0;
let chain: Promise<void> = Promise.resolve();

export const currentId = () => current;

/** A small picture of the edit: the first frame of the first video or photo on the main track. */
function thumbOf(p: Project): string | undefined {
  const main = [...p.tracks].reverse().find(t => t.kind === 'v')?.id;
  const first = Object.values(p.clips)
    .filter(c => (c.kind === 'video' || c.kind === 'image') && c.media)
    .sort((a, b) => Number(b.track === main) - Number(a.track === main) || a.start - b.start)[0];
  const src = first ? thumbAt(first.media!, first.src) : null;
  if (!src || !src.width) return undefined;
  const cv = document.createElement('canvas');
  const k = 200 / Math.max(p.w, p.h);
  cv.width = Math.max(2, Math.round(p.w * k)); cv.height = Math.max(2, Math.round(p.h * k));
  const s = Math.max(cv.width / src.width, cv.height / src.height);
  cv.getContext('2d')!.drawImage(src, (cv.width - src.width * s) / 2, (cv.height - src.height * s) / 2, src.width * s, src.height * s);
  return cv.toDataURL('image/jpeg', 0.72);
}

/** Write the open edit to the library now. Resolves when it is on disk. */
export function save(): Promise<void> {
  clearTimeout(timer);
  const id = current; if (!id) return chain;
  const json = store.serialize();
  const thumb = thumbOf(store.project);
  const changed = json !== savedJson;
  if (!changed && (!thumb || thumb === savedThumb)) return chain;
  const facts = factsOf(store.project);
  savedJson = json; if (thumb) savedThumb = thumb;
  chain = chain.then(async () => {
    const prev = await getProject(id);
    if (!prev) return;                                        // deleted in the meantime
    await putProject({ ...prev, ...facts, json, thumb: thumb ?? prev.thumb, updated: changed ? Date.now() : prev.updated });
    dropPending();
  }).catch(e => { savedJson = ''; toast('Could not save the edit: ' + (e as Error).message, 'error', 6000); });
  return chain;
}

export function startAutosave() {
  store.on(c => {
    if (!current || (c !== 'project' && c !== 'media' && c !== 'ui')) return;
    clearTimeout(timer); timer = window.setTimeout(() => void save(), 600);
  });
  const closing = () => { if (current && store.serialize() !== savedJson) keepPending(current, store.serialize()); void save(); };
  window.addEventListener('pagehide', closing);
  window.addEventListener('beforeunload', closing);
  document.addEventListener('visibilitychange', () => { if (document.hidden) void save(); });
}

/** Find the files of the open edit again: from the app's own copies, and by rebuilding generated sounds. */
async function restoreMedia(id: string) {
  const missing = Object.values(store.project.media).filter(m => !m.synth && !mediaRT.has(m.id));
  const files: File[] = [];
  for (const m of missing) { const f = await recall(m.name, m.size); if (f) files.push(f); }
  if (current !== id) return;
  if (files.length) await relink(files);
  await restoreSynth();
  store.emit('media');
}

export async function openEdit(id: string): Promise<boolean> {
  if (id === current) return true;
  await save();
  const rec = await getProject(id);
  if (!rec) { toast('That edit is no longer there', 'error'); return false; }
  current = null;                                            // nothing is saved while the new one loads
  clearTimeout(timer);
  store.load(rec.json);
  forgetFile();
  savedJson = store.serialize(); savedThumb = rec.thumb ?? '';
  current = id;
  try { await restoreMedia(id); } catch (e) { console.error(e); }
  return true;
}

export async function newEdit(name: string, size?: { w: number; h: number }): Promise<void> {
  await save();
  const rec = await addProject(blankProject(name, size));
  await openEdit(rec.id);
}

/** Bring a project file from disk into the list and open it. */
export async function importEdit(json: string, fileName?: string): Promise<void> {
  const p = parseProject(json);
  if (fileName && (!p.name || p.name === 'Untitled edit')) p.name = fileName;
  await save();
  const rec = await addProject(p);
  await openEdit(rec.id);
}

export async function renameEdit(id: string, name: string): Promise<void> {
  name = name.trim().slice(0, 80); if (!name) return;
  if (id === current) { store.setName(name); await save(); return; }
  const rec = await getProject(id); if (!rec) return;
  const p = parseProject(rec.json); p.name = name;
  await putProject({ ...rec, name, json: JSON.stringify(p) });
}

export async function duplicateEdit(id: string): Promise<void> {
  if (id === current) await save();
  const rec = await getProject(id); if (!rec) return;
  const p = parseProject(rec.json); p.name = `${p.name} copy`;
  await addProject(p, { thumb: rec.thumb });
}

export async function deleteEdit(id: string): Promise<void> {
  if (id === current) {
    current = null; clearTimeout(timer); dropPending();
    await chain;
    store.reset(); forgetFile();
  }
  await removeProject(id);
  // drop copies of files no other edit uses
  const keep = new Set<string>();
  const add = (p: Project) => { for (const m of Object.values(p.media)) keep.add(vaultKey(m.name, m.size)); };
  for (const r of await listProjects()) { try { add(parseProject(r.json)); } catch { /* unreadable: keep nothing for it */ } }
  if (current) add(store.project);
  await sweepVault(keep);
}
