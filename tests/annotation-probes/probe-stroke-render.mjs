/**
 * Flow probe: stroke-renderer rendering cost.
 * Covers constant width, variable width, run-length sensitivity, point count scaling.
 * Run: node tests/annotation-probes/probe-stroke-render.mjs
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setupGlobals, makeCanvas, benchAsync, makeStroke, writeJsonResult } from './probe-util.mjs';

const root = process.cwd();
setupGlobals();
const sr = await import(pathToFileURL(path.join(root, 'src/modules/canvas/stroke-renderer.js')).href);
const ctx = makeCanvas(2048, 2048).getContext('2d');
const results = [];
console.log('=== Flow: stroke-renderer ===');

for (const pts of [20, 40, 100, 200, 500, 1000]) {
  const s = makeStroke(10, pts, 1600, 1);
  results.push(await benchAsync(`render 1 stroke x${pts} (variable width, every 1pt)`, { samples: 30, iters: 10, fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, [s], { penManager: null }); } }));
}
for (const step of [1, 2, 5, 10, 20, 50, 200]) {
  const s = makeStroke(20, 200, 1600, step);
  results.push(await benchAsync(`render 1 stroke x200 (width change every ${step}pt)`, { samples: 30, iters: 10, fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, [s], { penManager: null }); } }));
}
{
  const sConst = makeStroke(30, 200, 1600, 1, { pressureMode: 'const', includeVariableWidths: false });
  results.push(await benchAsync('render 1 stroke x200 (constant width / no variableWidths)', { samples: 30, iters: 10, fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, [sConst], { penManager: null }); } }));
}
{
  const s = makeStroke(40, 200, 1600, 1);
  results.push(await benchAsync('render 1 stroke x200 (cache warm, same object)', { samples: 40, iters: 30, fn: async () => { await sr.renderStrokesToContext(ctx, [s], { penManager: null }); } }));
}

writeJsonResult(path.join(process.cwd(), 'tests/annotation-probes/results-stroke-render.json'), { when: new Date().toISOString(), results: results.map(r => ({ name: r.name, note: r.note||'', ...r.stats })) });
