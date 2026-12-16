import { store } from '../core/store';
import { toast } from './dom';
import { restoreSynth } from '../media/synth';
import { offlineMedia, openRelink } from './dialogs';

// Project files (.nne) are plain JSON that reference media by name – video bytes never go inside.
// Desktop (Tauri): native dialogs + fs.  Browser: File System Access API, else download / <input>.

const isTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
type FSHandle = { createWritable(): Promise<WritableStream & { write(d: string): Promise<void>; close(): Promise<void> }>; name: string };
let curPath: string | null = null;
let curHandle: FSHandle | null = null;

function fileName() { return (store.project.name || 'Untitled edit').replace(/[^\w\- ]+/g, '').trim() || 'Untitled edit'; }

export async function saveProject(saveAs = false): Promise<boolean> {
  const json = store.serialize();
  try {
    if (isTauri()) {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const { writeTextFile } = await import('@tauri-apps/plugin-fs');
      let path = saveAs ? null : curPath;
      if (!path) path = await save({ defaultPath: fileName() + '.nne', filters: [{ name: 'No name editor project', extensions: ['nne'] }] });
      if (!path) return false;
      await writeTextFile(path, json); curPath = path;
      nameFrom(path);
      toast('Project saved', 'ok', 1600); return true;
    }
    const w = window as unknown as { showSaveFilePicker?: (o: unknown) => Promise<FSHandle> };
    if (typeof w.showSaveFilePicker === 'function') {
      let handle = saveAs ? null : curHandle;
      if (!handle) handle = await w.showSaveFilePicker({ suggestedName: fileName() + '.nne', types: [{ description: 'No name editor project', accept: { 'application/json': ['.nne'] } }] });
      const ws = await handle.createWritable(); await ws.write(json); await ws.close(); curHandle = handle;
      toast('Project saved', 'ok', 1600); return true;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' })); a.download = fileName() + '.nne';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
    toast('Project downloaded', 'ok', 1600); return true;
  } catch (e) {
    if ((e as Error).name === 'AbortError') return false;
    toast('Could not save: ' + (e as Error).message, 'error'); return false;
  }
}

function nameFrom(path: string) {
  const base = path.split(/[\\/]/).pop()?.replace(/\.nne$/i, '');
  if (base && base !== store.project.name) { store.project.name = base; store.emit('ui'); }
}

export async function openProject(): Promise<boolean> {
  try {
    let text: string | null = null;
    if (isTauri()) {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const { readTextFile } = await import('@tauri-apps/plugin-fs');
      const path = await open({ multiple: false, filters: [{ name: 'No name editor project', extensions: ['nne', 'json'] }] });
      if (!path || Array.isArray(path)) return false;
      text = await readTextFile(path); curPath = path; curHandle = null;
    } else {
      const f = await pickFile('.nne,.json,application/json');
      if (!f) return false;
      text = await f.text(); curPath = null; curHandle = null;
    }
    await loadText(text);
    return true;
  } catch (e) { toast('Could not open: ' + (e as Error).message, 'error'); return false; }
}

function pickFile(accept: string): Promise<File | null> {
  return new Promise(res => {
    const i = document.createElement('input'); i.type = 'file'; i.accept = accept;
    i.onchange = () => res(i.files?.[0] ?? null);
    i.addEventListener('cancel', () => res(null));
    i.click();
  });
}

export async function loadText(text: string) {
  store.load(text);
  await restoreSynth();
  store.emit('media');
  afterLoad();
}

export function afterLoad() {
  const off = offlineMedia();
  if (off.length) {
    toast(`${off.length} media file${off.length > 1 ? 's are' : ' is'} offline. Choose the files again to relink them.`, 'info', 6000);
    openRelink();
  }
}

export function newProjectFile() {
  curPath = null; curHandle = null;
  store.reset();
}

/** Restore the last autosaved session on startup. */
export async function restoreSession(): Promise<boolean> {
  if (!store.loadAutosave()) return false;
  await restoreSynth(); store.emit('media');
  return true;
}
