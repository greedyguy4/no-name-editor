// Checks every enhancer shader against the GLSL ES 3.00 rules Android drivers follow, using glslangValidator
// (apt install glslang-tools).  node tools/gputest/validate.mjs
import { execSync, spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'out');
mkdirSync(join(out, 'glsl'), { recursive: true });
writeFileSync(join(out, 'shaders-entry.ts'), `
import * as S from '../../../src/render/shaders';
import { srShaders, FRAG_SR_JOIN } from '../../../src/render/sr';
import { SR_MODEL } from '../../../src/render/srweights';
export const all: Record<string, string> = { sr_join: FRAG_SR_JOIN };
for (const [k, v] of Object.entries(S)) if (typeof v === 'string' && v.includes('#version')) all[k.toLowerCase()] = v;
srShaders(SR_MODEL).layers.forEach((l, i) => l.passes.forEach((src, o) => { all['sr_layer' + i + '_' + o] = src; }));
`);
execSync(`npx rolldown "${join(out, 'shaders-entry.ts')}" --file "${join(out, 'shaders.mjs')}" --format esm`, { stdio: 'inherit' });
const { all } = await import(pathToFileURL(join(out, 'shaders.mjs')).href);

let failed = 0, biggest = 0;
for (const [name, src] of Object.entries(all)) {
  const stage = /gl_Position/.test(src) ? 'vert' : 'frag';
  const file = join(out, 'glsl', `${name}.${stage}`);
  writeFileSync(file, src.trimStart());
  const r = spawnSync('glslangValidator', [file], { encoding: 'utf8' });
  if (r.error) { console.error('glslangValidator is not installed'); process.exit(2); }
  biggest = Math.max(biggest, src.length);
  if (r.status !== 0) { failed++; console.log(name, r.stdout.slice(0, 800)); }
}
console.log(`${Object.keys(all).length} shaders checked, ${failed} failed, largest ${(biggest / 1024).toFixed(0)} KB`);
process.exit(failed ? 1 : 0);
