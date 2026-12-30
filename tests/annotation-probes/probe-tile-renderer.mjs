/**
 * Flow probe: tile-renderer add_stroke / rebuild costs.
 * Uses real TileRenderer source (no modification) with mocked DOM/canvas.
 * Run: node tests/annotation-probes/probe-tile-renderer.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setupGlobals, makeCanvas, bench, benchAsync, makeStroke, makeStrokes, writeJsonResult } from './probe-util.mjs';

const root = process.cwd();
setupGlobals();

const sr = await import(pathToFileURL(path.join(root, 'src/modules/canvas/stroke-renderer.js')).href);
globalThis.window = globalThis;
window.main_render_strokes_to_context = (ctx, strokes) => sr.renderStrokesToContext(ctx, strokes, { penManager: null });
window.penTessellator = null;
window.DRAW_CONFIG = { penEffectMode: 'off' };
window.state = { strokeHistory: [] };
window.main_fetch_visible_rect = () => null; // fallback
window.ResolutionController = { getEffectiveDprCap: () => 2, get_effective_dpr_cap: () => 2 };

const trSrc = fs.readFileSync(path.join(root, 'src/modules/canvas/tile-renderer.js'), 'utf8');
const TileRenderer = (new Function(trSrc + '\n; return typeof TileRenderer !== "undefined" ? TileRenderer : globalThis.TileRenderer;'))();
if (!TileRenderer) throw new Error('TileRenderer not found');

function makeRenderer({ w = 2048, h = 2048, dpr = 1 } = {}) {
  const container = { appendChild() {}, removeChild() {}, style: {}, querySelectorAll() { return []; }, getBoundingClientRect() { return { left: 0, top: 0, width: w, height: h }; } };
  const tr = new TileRenderer({
    container,
    canvasW: w, canvasH: h,
    pageWidth: w, pageHeight: h,
    dpr,
    strokeHistoryRef: [],
    getVisibleRect: () => ({ x: 0, y: 0, width: w, height: h }),
  });
  // manual grid setup (robust against internal API shape)
  const TILE = 512;
  const cols = Math.max(1, Math.ceil(w / TILE));
  const rows = Math.max(1, Math.ceil(h / TILE));
  tr.tileInfos = [];
  tr._tileMap = new Map();
  tr._gridCols = cols; tr._gridRows = rows;
  tr._wrapper = container;
  tr._canvasW = w; tr._canvasH = h;
  tr._pageWidth = w; tr._pageHeight = h;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const rect = { x: c * TILE, y: r * TILE, width: Math.min(TILE, w - c*TILE), height: Math.min(TILE, h - r*TILE) };
      const key = c + '_' + r;
      const info = { col:c, row:r, key, rect, dpr, canvas:null, ctx:null };
      if (typeof tr._ensure_tile_canvas === 'function') tr._ensure_tile_canvas(info, dpr);
      if (!info.canvas && typeof tr._create_tile_canvas === 'function') {
        const made = tr._create_tile_canvas(info, dpr);
        if (made?.canvas) { info.canvas = made.canvas; info.ctx = made.ctx; info.dpr = made.dpr; }
      }
      if (!info.canvas) { // fallback mock canvas
        const mc = makeCanvas(Math.max(1, Math.ceil(rect.width*dpr)), Math.max(1, Math.ceil(rect.height*dpr)));
        info.canvas = mc; info.ctx = mc.getContext('2d');
      }
      tr.tileInfos.push(info);
      tr._tileMap.set(key, info);
    }
  }
  if (typeof tr.get_active_dpr !== 'function') tr.get_active_dpr = () => dpr;
  if (typeof tr.get_active_dpr !== 'function') tr.get_active_dpr = () => dpr;
  tr._schedule_dpr_update = () => {};
  tr._cancel_pending_rebuild = () => {};
  return tr;
}

const results = [];
console.log('=== Flow: tile-renderer ===');

{
  const tr = makeRenderer({ w: 1024, h: 1024, dpr: 1 });
  const stroke = makeStroke(1, 200, 800, 1);
  results.push(bench('tile.add_stroke (1 stroke x200, dpr=1, 1024x1024)', { samples: 60, iters: 30, fn: () => { tr.add_stroke({ ...stroke }); } }));
}
{
  const tr = makeRenderer({ w: 2048, h: 2048, dpr: 2 });
  const stroke = makeStroke(2, 200, 1600, 1);
  results.push(bench('tile.add_stroke (1 stroke x200, dpr=2, 2048x2048)', { samples: 40, iters: 10, fn: () => { tr.add_stroke({ ...stroke }); } }));
}
{
  const tr = makeRenderer({ w: 1024, h: 1024, dpr: 1 });
  const stroke = makeStroke(3, 200, 800, 1);
  stroke.maxRenderWidth = 5;
  results.push(bench('tile.add_stroke (1 stroke x200, precomputed maxRenderWidth)', { samples: 60, iters: 50, fn: () => { tr.add_stroke({ ...stroke }); } }));
}
{
  const tr = makeRenderer({ w: 1024, h: 1024, dpr: 1 });
  const stroke = makeStroke(4, 200, 800, 1, { includeVariableWidths: false });
  delete stroke.maxRenderWidth;
  results.push(bench('tile.add_stroke (1 stroke x200, storedWidths only, no precompute)', { samples: 60, iters: 30, fn: () => { tr.add_stroke({ ...stroke }); } }));
}

{
  const tr = makeRenderer({ w: 2048, h: 2048, dpr: 1 });
  const all = makeStrokes(1000, 200, { spread: 1600, stepWidthEvery: 1 });
  tr._strokeHistory = all;
  tr.strokeHistoryRef = all;
  tr._strokeVersion = all.length;
  const infos = (tr.tileInfos || []).filter(i => i && i.canvas);
  const info = infos[Math.floor(infos.length / 2)] || infos[0];
  if (info) {
    const r = info.rect || { x: info.x || 0, y: info.y || 0, width: info.width || 512, height: info.height || 512 };
    const intersecting = all.filter(s => {
      const b = s.bounds;
      return !(b.maxX < r.x || b.minX > r.x + r.width || b.maxY < r.y || b.minY > r.y + r.height);
    });
    console.log(`rebuild target tile rect=${JSON.stringify(r)} intersecting=${intersecting.length}/${all.length} tiles=${infos.length}`);
    results.push(await benchAsync(`tile.rebuild_tile (1 tile, ${intersecting.length}/${all.length} strokes, cold cache)`, { samples: 12, iters: 1, fn: async () => {
      sr.invalidate_stroke_path_cache();
      info.dirty = true;
      if (typeof tr.rebuild_tile === 'function') await tr.rebuild_tile(info);
    }}));
    results.push(await benchAsync(`tile.rebuild_tile (1 tile, ${intersecting.length}/${all.length} strokes, warm cache)`, { samples: 20, iters: 1, fn: async () => {
      info.dirty = true;
      if (typeof tr.rebuild_tile === 'function') await tr.rebuild_tile(info);
    }}));
  } else {
    console.log(`SKIP rebuild_tile: no initialized tile canvases (tileInfos=${(tr.tileInfos||[]).length})`);
  }
}

{
  const tr = makeRenderer({ w: 2048, h: 2048, dpr: 1 });
  const all = makeStrokes(1000, 200, { spread: 1600, stepWidthEvery: 1 });
  tr._strokeHistory = all;
  tr.strokeHistoryRef = all;
  tr._strokeVersion = all.length;
  const infos = (tr.tileInfos || []).filter(i => i && i.canvas);
  console.log(`full-rebuild setup: tiles=${infos.length} strokes=${all.length}`);
  if (infos.length > 0 && typeof tr.rebuild_all === 'function') {
    results.push(await benchAsync(`tile.rebuild_all (${infos.length} tiles, 1000x200 strokes, cold cache)`, { samples: 5, iters: 1, fn: async () => {
      sr.invalidate_stroke_path_cache();
      for (const info of infos) { info.dirty = true; tr.dirty?.add?.(info.key); }
      await tr.rebuild_all();
    }}));
  } else if (infos.length > 0) {
    results.push(await benchAsync(`tile.manual rebuild all tiles (${infos.length} tiles, 1000x200, cold cache)`, { samples: 5, iters: 1, fn: async () => {
      sr.invalidate_stroke_path_cache();
      for (const info of infos) { info.dirty = true; await tr.rebuild_tile(info); }
    }}));
  } else {
    console.log('SKIP full tile rebuild: no initialized tile canvases');
  }
}

writeJsonResult(path.join(root, 'tests/annotation-probes/results-tile-renderer.json'), { when: new Date().toISOString(), results: results.map(r => ({ name: r.name, note: r.note||'', ...r.stats })) });
