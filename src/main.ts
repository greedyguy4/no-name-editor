import '@fontsource/barlow-semi-condensed/latin-400.css';
import '@fontsource/barlow-semi-condensed/latin-500.css';
import '@fontsource/barlow-semi-condensed/latin-600.css';
import './styles.css';
import { App } from './ui/app';
import { toast } from './ui/dom';
import { store } from './core/store';
import { previewCache } from './engine/cache';
import { mediaRT } from './media/media';

const host = document.getElementById('app')!;
try {
  const app = new App(host);
  void app.start();
  (window as unknown as { __nne?: App }).__nne = app;
  (window as unknown as { __dbg?: unknown }).__dbg = { store, previewCache, mediaRT };   // handy for support and tests
} catch (e) {
  host.innerHTML = `<div style="padding:40px;font:15px system-ui;color:#eee"><h2>No name editor can't start</h2><p>${(e as Error).message}</p><p style="color:#999">The editor needs WebGL 2 and WebCodecs (Windows 10/11 WebView2 or any current Chromium browser).</p></div>`;
  console.error(e);
}
window.addEventListener('unhandledrejection', ev => { console.error(ev.reason); toast(String((ev.reason as Error)?.message ?? ev.reason), 'error', 5000); });
