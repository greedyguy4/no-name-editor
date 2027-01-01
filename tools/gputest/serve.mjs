// Builds the test page, serves it, waits for one result and judges it.
//   node tools/gputest/serve.mjs [--port 8765] [--timeout 600] [--expect "Direct3D"] [--save-reference]
import { createServer } from 'node:http';
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'out');
const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i < 0 ? def : process.argv[i + 1]; };
const port = +arg('port', 8765), timeout = +arg('timeout', 600), expect = arg('expect', '');
const saveReference = process.argv.includes('--save-reference');

mkdirSync(out, { recursive: true });
execSync(`npx rolldown "${join(here, 'page.ts')}" --file "${join(out, 'page.js')}" --format iife --platform browser`, { stdio: 'inherit' });

const files = {
  '/index.html': ['text/html', () => '<!doctype html><meta charset="utf-8"><title>Enhancer check</title><body>running…<script src="page.js"></script>'],
  '/page.js': ['text/javascript', () => readFileSync(join(out, 'page.js'))],
  '/reference.json': ['application/json', () => (!saveReference && existsSync(join(here, 'reference.json')) ? readFileSync(join(here, 'reference.json')) : '{}')],
};

function judge(r) {
  const bad = [];
  if (r.fatal) return ['page crashed: ' + r.fatal];
  console.log('renderer :', r.renderer, '\nbrowser  :', r.ua, '\nfloat targets:', r.floatTargets);
  if (expect && !r.renderer.includes(expect)) bad.push(`renderer is not ${expect}`);
  console.log('probe    :', JSON.stringify(r.probe));
  for (const c of r.cases) if (c.features) console.log('features :', c.name, JSON.stringify(c.features));
  console.log('case              first ms  frame ms  PSNR vs truth  PSNR vs reference  network');
  for (const c of r.cases) {
    console.log([c.name.padEnd(17), String(c.firstFrameMs).padStart(8), String(c.frameMs).padStart(9), String(c.psnrTruth).padStart(14),
      String(c.psnrReference ?? '-').padStart(18), String(c.networkRan).padStart(8)].join(' '));
    if (c.error) bad.push(`${c.name}: ${c.error}`);
    if (c.glError) bad.push(`${c.name}: GL error ${c.glError}`);
    if (c.enhancerFailed) bad.push(`${c.name}: the enhancer shaders failed`);
    if (c.messages?.length) { console.log(c.messages.join('\n')); bad.push(`${c.name}: messages on the console`); }
    if (c.networkRan !== c.network) bad.push(`${c.name}: the upscaling network ${c.network ? 'did not run' : 'ran'}`);
    if (c.psnrReference !== undefined && c.psnrReference < 36) bad.push(`${c.name}: differs from the reference (${c.psnrReference} dB)`);
  }
  return bad;
}

const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname.replace(/^\/$/, '/index.html');
  if (req.method === 'POST' && path === '/result') {
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      res.end('ok');
      const r = JSON.parse(Buffer.concat(chunks).toString());
      for (const c of r.cases ?? []) if (c.png) writeFileSync(join(out, c.name + '.png'), Buffer.from(c.png.split(',')[1], 'base64'));
      writeFileSync(join(out, 'result.json'), JSON.stringify(r, (k, v) => (k === 'png' ? undefined : v), 2));
      const bad = judge(r);
      if (saveReference && !bad.length) writeFileSync(join(here, 'reference.json'), JSON.stringify(Object.fromEntries(r.cases.map(c => [c.name, c.png]))));
      // the log is the one thing that can always be read back from a build machine
      if (bad.length) for (const c of r.cases ?? []) if (c.png) console.log('PICTURE', c.name, c.png.split(',')[1]);
      console.log(bad.length ? 'FAILED\n  ' + bad.join('\n  ') : 'PASSED');
      process.exit(bad.length ? 1 : 0);
    });
    return;
  }
  const f = files[path];
  if (!f) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': f[0], 'cache-control': 'no-store' });
  res.end(f[1]());
});
server.listen(port, () => console.log(`waiting for the page at http://localhost:${port}/`));
setTimeout(() => { console.log('FAILED\n  no result from the page within ' + timeout + ' s'); process.exit(1); }, timeout * 1000);
