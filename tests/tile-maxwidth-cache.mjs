/**
 * add_stroke should cache computed maxRenderWidth on stroke (no behavior change, avoids repeat scans).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let pass=0, fail=0;
function ok(name, cond, msg=''){ if(cond){pass++; console.log('PASS  '+name);} else {fail++; console.log('FAIL  '+name+(msg?'  '+msg:'')); } }

globalThis.window = globalThis;
globalThis.document = { createElement(){ return {width:256,height:256,style:{},getContext(){ return {save(){},restore(){},beginPath(){},moveTo(){},lineTo(){},quadraticCurveTo(){},stroke(){},clearRect(){},setTransform(){},drawImage(){},clip(){},rect(){},getImageData(){return {data:new Uint8ClampedArray(4),width:1,height:1};},putImageData(){},globalAlpha:1,globalCompositeOperation:'source-over',lineWidth:1,lineCap:'round',lineJoin:'round',strokeStyle:'#000',fillStyle:'#000'}; }, toDataURL(){return'';}, remove(){} }; }, body:{appendChild(){},removeChild(){}}, documentElement:{style:{}} };
globalThis.performance = performance;
globalThis.requestAnimationFrame = (cb)=>setTimeout(()=>cb(performance.now()),0);
globalThis.cancelAnimationFrame = (id)=>clearTimeout(id);
globalThis.Path2D = class { moveTo(){} lineTo(){} quadraticCurveTo(){} rect(){} closePath(){} };

const root = process.cwd();
const sr = await import(pathToFileURL(path.join(root,'src/modules/canvas/stroke-renderer.js')).href);
window.main_render_strokes_to_context = (ctx, strokes) => sr.renderStrokesToContext(ctx, strokes, { penManager: null });
window.penTessellator = null;
window.DRAW_CONFIG = { penEffectMode: 'off' };
window.state = { strokeHistory: [] };
window.main_fetch_visible_rect = () => null;
window.ResolutionController = { getEffectiveDprCap: () => 2, get_effective_dpr_cap: () => 2 };

const trSrc = fs.readFileSync(path.join(root,'src/modules/canvas/tile-renderer.js'),'utf8');
const TileRenderer = (new Function(trSrc + '\n; return typeof TileRenderer !== "undefined" ? TileRenderer : globalThis.TileRenderer;'))();

function makeRenderer() {
  const container = { appendChild(){}, removeChild(){}, style:{}, querySelectorAll(){return [];}, getBoundingClientRect(){ return {left:0,top:0,width:512,height:512}; } };
  const tr = new TileRenderer({ container, canvasW:512, canvasH:512, pageWidth:512, pageHeight:512, dpr:1, strokeHistoryRef:[], getVisibleRect:()=>({x:0,y:0,width:512,height:512}) });
  tr._schedule_dpr_update = ()=>{};
  tr._cancel_pending_rebuild = ()=>{};
  // manual minimal grid
  const info = { col:0,row:0,key:'0_0', rect:{x:0,y:0,width:512,height:512}, dpr:1, canvas: container.__c || (container.__c = globalThis.document.createElement('canvas')), ctx:null };
  info.ctx = info.canvas.getContext('2d');
  tr.tileInfos = [info];
  tr._tileMap = new Map([['0_0', info]]);
  tr._gridCols=1; tr._gridRows=1; tr._canvasW=512; tr._canvasH=512;
  return tr;
}

{
  const tr = makeRenderer();
  const stroke = { type:'draw', color:'#000', lineWidth:2, points:[{fromX:10,fromY:10,toX:20,toY:20}], storedWidths:[7], bounds:{minX:10,minY:10,maxX:20,maxY:20} };
  tr.add_stroke(stroke);
  ok('add_stroke caches maxRenderWidth when missing', stroke.maxRenderWidth === 7, 'got '+stroke.maxRenderWidth);
}
{
  const tr = makeRenderer();
  const stroke = { type:'draw', color:'#000', lineWidth:9, points:[{fromX:10,fromY:10,toX:20,toY:20}], storedWidths:[3], bounds:{minX:10,minY:10,maxX:20,maxY:20} };
  tr.add_stroke(stroke);
  ok('cached maxRenderWidth includes lineWidth baseline', stroke.maxRenderWidth === 9, 'got '+stroke.maxRenderWidth);
}
{
  const tr = makeRenderer();
  const stroke = { type:'draw', color:'#000', lineWidth:2, points:[{fromX:10,fromY:10,toX:20,toY:20}], storedWidths:[4], maxRenderWidth:99, bounds:{minX:10,minY:10,maxX:20,maxY:20} };
  tr.add_stroke(stroke);
  ok('precomputed maxRenderWidth is preserved', stroke.maxRenderWidth === 99, 'got '+stroke.maxRenderWidth);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail?1:0);
