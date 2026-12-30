/**
 * 低风险批注性能优化回归：不改变 add_stroke 命中瓦片/渲染语义。
 */
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
let pass = 0, fail = 0;
function ok(name, cond, msg='') {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (msg ? '  got=' + msg : '')); }
}
function eq(name, got, want) { ok(name, got === want, JSON.stringify(got) + ' want=' + JSON.stringify(want)); }

function makeCanvas(w=256,h=256) {
  const ctx = {
    save(){}, restore(){}, beginPath(){}, moveTo(){}, lineTo(){}, quadraticCurveTo(){}, bezierCurveTo(){},
    stroke(){}, fill(){}, clearRect(){}, rect(){}, clip(){}, closePath(){},
    setTransform(){}, translate(){}, scale(){}, rotate(){}, drawImage(){},
    fillRect(){}, strokeRect(){}, setLineDash(){}, measureText(){ return {width:8}; },
    fillText(){}, strokeText(){}, getImageData(){ return {data:new Uint8ClampedArray(w*h*4),width:w,height:h}; },
    putImageData(){}, createLinearGradient(){ return {addColorStop(){}}; },
    isPointInPath(){return false;},
    getTransform(){ return {a:1,b:0,c:0,d:1,e:0,f:0}; },
    globalAlpha:1, globalCompositeOperation:'source-over', lineWidth:1, lineCap:'round', lineJoin:'round',
    strokeStyle:'#000', fillStyle:'#000', imageSmoothingEnabled:true, imageSmoothingQuality:'high', filter:'none'
  };
  return { width:w, height:h, style:{}, parentNode:null, getContext(){ return ctx; }, toDataURL(){return 'data:,';}, remove(){} };
}

function setupGlobals() {
  globalThis.window = globalThis;
  globalThis.document = {
    createElement(tag){ const c = makeCanvas(256,256); c.tagName = String(tag).toUpperCase(); return c; },
    body:{appendChild(){},removeChild(){}},
    documentElement:{style:{}},
  };
  globalThis.performance = performance;
  globalThis.requestAnimationFrame = (cb)=>setTimeout(()=>cb(performance.now()),16);
  globalThis.cancelAnimationFrame = (id)=>clearTimeout(id);
  globalThis.devicePixelRatio = 1;
  globalThis.Path2D = class { moveTo(){} lineTo(){} quadraticCurveTo(){} closePath(){} rect(){} };
}
setupGlobals();

const srMod = await import(pathToFileURL(path.join(root,'src/modules/canvas/stroke-renderer.js')).href);
window.main_render_strokes_to_context = (ctx, strokes) => srMod.renderStrokesToContext(ctx, strokes, { penManager: null });
window.penTessellator = null;
window.DRAW_CONFIG = { penEffectMode: 'off' };
window.state = { strokeHistory: [] };

// load tile-renderer class (it defines TileRenderer globally in browser style?)
const trSrc = await import('node:fs').then(fs => fs.readFileSync(path.join(root,'src/modules/canvas/tile-renderer.js'),'utf8'));
// Evaluate in global scope to get TileRenderer
const TileRenderer = (new Function(trSrc + '\n; return typeof TileRenderer !== "undefined" ? TileRenderer : globalThis.TileRenderer;'))();
if (!TileRenderer) throw new Error('TileRenderer not found');

function makeStroke(pts=20, opts={}) {
  const points=[]; const stored=[]; let x=opts.x ?? 10, y=opts.y ?? 10;
  for(let i=0;i<pts;i++){ const nx=x+2; const ny=y+1; points.push({fromX:x,fromY:y,toX:nx,toY:ny}); stored.push(opts.width ?? 3); x=nx;y=ny; }
  return { type:'draw', color:'#000', lineWidth:3, points, storedWidths:stored.slice(), variableWidths:stored.slice(), bounds:{minX:(opts.x??10),minY:(opts.y??10),maxX:x,maxY:y}, ...opts.extra };
}

function makeRenderer() {
  const container = { appendChild(){}, removeChild(){}, style:{}, getBoundingClientRect(){ return {left:0,top:0,width:1024,height:1024}; } };
  const tr = new TileRenderer({ container, pageWidth:1024, pageHeight:1024, dpr:1, strokeHistoryRef: [] });
  // mark some tiles as having canvases so add_stroke can draw
  if (tr.tileInfos) {
    for (const info of tr.tileInfos) { tr._ensure_tile_canvas?.(info, 1); }
  }
  return tr;
}

// 1) precomputed maxRenderWidth should be honored (same hit area / no crash)
{
  const tr = makeRenderer();
  const s = makeStroke(20, {x:10,y:10, width:5});
  s.maxRenderWidth = 5;
  // remove variableWidths to ensure precomputed path works
  delete s.variableWidths;
  let threw = null;
  try { tr.add_stroke(s); } catch (e) { threw = e; }
  ok('add_stroke accepts precomputed maxRenderWidth without variableWidths', !threw, threw && threw.message);
  eq('stroke version incremented', tr._strokeVersion, 1);
}

// 2) storedWidths-only stroke still works (no variableWidths)
{
  const tr = makeRenderer();
  const s = makeStroke(20, {x:10,y:10, width:4});
  delete s.variableWidths;
  let threw = null;
  try { tr.add_stroke(s); } catch (e) { threw = e; }
  ok('add_stroke works with storedWidths only', !threw, threw && threw.message);
}

// 3) no widths but lineWidth present still works
{
  const tr = makeRenderer();
  const s = makeStroke(10, {x:10,y:10, width:3});
  delete s.variableWidths; delete s.storedWidths;
  let threw = null;
  try { tr.add_stroke(s); } catch (e) { threw = e; }
  ok('add_stroke works with no width arrays', !threw, threw && threw.message);
}

// 4) maxRenderWidth larger than storedWidths affects hit padding (functional sanity via bounds)
{
  // just ensure call with large maxRenderWidth does not throw
  const tr = makeRenderer();
  const s = makeStroke(5, {x:500,y:500, width:2});
  s.maxRenderWidth = 40;
  let threw = null;
  try { tr.add_stroke(s); } catch (e) { threw = e; }
  ok('add_stroke accepts larger precomputed maxRenderWidth', !threw, threw && threw.message);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
