// Developer harness: exposes the engine on window for automated tests. Not part of the shipped app.
import { store, makeClip } from '../src/core/store';
import { Engine } from '../src/engine/playback';
import { exportProject } from '../src/engine/exporter';
import { openSink } from '../src/engine/sink';
import { importFiles } from '../src/media/media';
import { LOOKS } from '../src/core/catalog';

const cv = document.getElementById('cv') as HTMLCanvasElement;
const engine = new Engine(cv);
Object.assign(window, { store, engine, exportProject, openSink, importFiles, makeClip, LOOKS });
(window as unknown as { ready: boolean }).ready = true;
