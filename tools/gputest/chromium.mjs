// Open a page in Edge (the engine behind WebView2 on Windows) or Chromium through Playwright.
//   node tools/gputest/chromium.mjs URL [--channel msedge] [--angle d3d11-warp|swiftshader]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i < 0 ? def : process.argv[i + 1]; };
const angle = arg('angle', 'swiftshader');
const browser = await chromium.launch({
  channel: arg('channel', undefined),
  args: ['--use-gl=angle', `--use-angle=${angle}`, '--ignore-gpu-blocklist', ...(angle === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : [])],
});
const page = await browser.newPage();
page.on('console', m => console.log('page:', m.text().slice(0, 500)));
await page.goto(process.argv[2]);
await page.waitForFunction(() => document.body.textContent === 'done', null, { timeout: 600_000 });
await browser.close();
