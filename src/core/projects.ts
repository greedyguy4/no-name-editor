import { dbAll, dbDelete, dbGet, dbPut } from './db';
import { projectDuration } from './clipmath';
import { newProject, uid, type Project } from './types';

// The list of saved edits shown on the start screen. Each one is a whole project as JSON plus the few facts the
// list needs, so showing the list never has to read the projects apart.

export interface ProjectMeta {
  id: string; name: string; created: number; updated: number;
  dur: number; w: number; h: number; clips: number;
  thumb?: string;          // small JPEG of the first clip in the edit (the person's own footage)
}
export interface ProjectRec extends ProjectMeta { json: string }

export const factsOf = (p: Project) => ({ name: p.name, dur: projectDuration(p), w: p.w, h: p.h, clips: Object.keys(p.clips).length });

export function parseProject(json: string): Project {
  const p = JSON.parse(json) as Project;
  if (!p || p.v !== 1 || !p.tracks || !p.clips) throw new Error('Not a No name editor project');
  p.media ??= {}; p.markers ??= [];
  return p;
}

export async function listProjects(): Promise<ProjectRec[]> {
  return (await dbAll<ProjectRec>('projects')).sort((a, b) => b.updated - a.updated);
}
export const getProject = (id: string) => dbGet<ProjectRec>('projects', id);
export const putProject = (r: ProjectRec) => dbPut('projects', r);
export const removeProject = (id: string) => dbDelete('projects', id);

export async function addProject(p: Project, extra: Partial<ProjectRec> = {}): Promise<ProjectRec> {
  const now = Date.now();
  const rec: ProjectRec = { id: uid('p'), created: now, updated: now, ...factsOf(p), json: JSON.stringify(p), ...extra };
  await putProject(rec);
  return rec;
}

export function blankProject(name: string, size?: { w: number; h: number }): Project {
  const p = newProject();
  p.name = name;
  if (size) { p.w = size.w; p.h = size.h; p.aspectLocked = true; }
  return p;
}

/** "Edit 1", "Edit 2"… the next number not used yet. */
export function nextName(existing: { name: string }[]): string {
  let n = 0;
  for (const e of existing) { const m = /^Edit (\d+)$/.exec(e.name); if (m) n = Math.max(n, +m[1]); }
  return `Edit ${n + 1}`;
}

const PENDING = 'nne.pending';
const OLD_AUTOSAVE = 'nne.autosave.v1';

/** Written synchronously while the window is closing, when there is no time left for the database. */
export function keepPending(id: string, json: string) {
  try { localStorage.setItem(PENDING, JSON.stringify({ id, json, at: Date.now() })); } catch { /* quota */ }
}
export function dropPending() { try { localStorage.removeItem(PENDING); } catch { /* ignore */ } }

/** Run once at startup: finish a save cut off by closing, and bring over the single autosave of earlier versions. */
export async function recoverProjects(): Promise<void> {
  try {
    const raw = localStorage.getItem(PENDING);
    if (raw) {
      const { id, json, at } = JSON.parse(raw) as { id: string; json: string; at: number };
      const rec = await getProject(id);
      if (rec && rec.updated <= at) await putProject({ ...rec, ...factsOf(parseProject(json)), json, updated: at });
      dropPending();
    }
  } catch (e) { console.warn('could not recover the last change', e); }
  try {
    const old = localStorage.getItem(OLD_AUTOSAVE);
    if (old) {
      const p = parseProject(old);
      if (Object.keys(p.clips).length || Object.keys(p.media).length) await addProject(p);
      localStorage.removeItem(OLD_AUTOSAVE);
    }
  } catch (e) { console.warn('could not bring over the earlier autosave', e); }
}
