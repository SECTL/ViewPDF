/**
 * Run all annotation flow probes.
 * Run: node tests/annotation-probes/run-all.mjs
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

const dir = path.join(process.cwd(), 'tests/annotation-probes');
const files = [
  'probe-pen-feel.mjs',
  'probe-input-save-point.mjs',
  'probe-batch-draw.mjs',
  'probe-submit-commit.mjs',
  'probe-stroke-render.mjs',
  'probe-tile-renderer.mjs',
  'probe-1000x200-full-vs-incremental.mjs',
];
let failed = 0;
for (const f of files) {
  const p = path.join(dir, f);
  if (!fs.existsSync(p)) { console.log(`SKIP ${f} (missing)`); continue; }
  console.log(`\n${'='.repeat(72)}\nRUN ${f}\n${'='.repeat(72)}`);
  const r = spawnSync(process.execPath, [p], { cwd: process.cwd(), stdio: 'inherit' });
  if (r.status !== 0) { failed++; console.log(`FAIL ${f} exit=${r.status}`); }
}
console.log(`\n${'='.repeat(72)}`);
console.log(`done. failed=${failed}/${files.length}`);
process.exit(failed ? 1 : 0);
