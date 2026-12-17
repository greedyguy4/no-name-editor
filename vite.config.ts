import { defineConfig } from 'vite';

// Tauri expects a fixed dev port and a build output it can bundle.
// TAURI_DEV_HOST is set by `tauri android dev` so a phone can reach the dev server.
const host = process.env.TAURI_DEV_HOST;

// Shown in File > About, so a tester can tell which build they are running.
const build = (process.env.GITHUB_SHA || '').slice(0, 7) || 'dev';
const stamp = `${build} · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export default defineConfig({
  clearScreen: false,
  define: { __BUILD__: JSON.stringify(stamp) },
  server: {
    port: 1420, strictPort: true, host: host || '127.0.0.1',
    hmr: host ? { protocol: 'ws', host, port: 1421 } : undefined,
  },
  build: { target: 'es2022', outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 1500 },
});
