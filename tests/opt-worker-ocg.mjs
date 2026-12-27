/**
 * opt-worker-ocg.mjs -- 渲染 worker「每页重建 OptionalContentConfig」的优化守卫
 *
 * 背景（pdf.js 6.5.438 源码）：PDFPageProxy.render 在调用方不传
 * optionalContentConfigPromise 时执行 `l ||= this._transport.getOptionalContentConfig(w)`。
 * 原始配置由 transport 缓存，但 `new OptionalContentConfig(raw, intent)` 是**每次渲染**
 * 都新建一份：每个图层一个 OptionalContentGroup 进 Map，再对全部图层算一遍
 * MurmurHash。本应用从不切换图层可见性，配置在文档生命周期内不变，按文档构造
 * 一次即可（pdf.js 官方 viewer 也是这么做）。图层多的文档（工程图 / CAD）每页
 * 白付一次 O(图层数) 的构造。
 *
 * 两段：
 *  A. 用仓库内置的真实 pdf.js 量出「构造一份配置」的代价随图层数增长
 *     （信息性数字 + 松断言：只证明代价确实随图层数线性增长，不做绝对阈值断言，
 *      避免在慢机器上抖动）。
 *  B. 把真实 render-worker.js 的 onmessage 体切出来执行（不重写任何语义）：
 *     同一文档 50 次渲染只向 pdf_doc 要一次配置，50 次 render 拿到同一个 promise；
 *     换文档后重新构造一次；关闭后复位；没有该 API 的 pdf_doc 桩照常渲染。
 *
 * 变异：WORKER_SRC_PATH 指向去掉缓存块的副本时，B 段必须以 ocg_calls=50 变红
 * （render-worker-load-stability-mutation 同一手法：只改副本、不碰仓库源码）。
 *
 * 用法：node tests/opt-worker-ocg.mjs
 */
import fs from 'node:fs';
import * as pdfjsLib from '../src/modules/pdf/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc =
    new URL('../src/modules/pdf/pdf.worker.min.mjs', import.meta.url).href;

/* ── Node 24 环境适配（仅当缺失时补全局，不改任何 pdf.js 源码） ─────────────
 * pdf.js 6.5.438 的主线程 + worker 构建依赖两个 Baseline-2026 原生方法：
 *   1. Uint8Array.prototype.toHex()
 *      worker 的 fingerprints getter 每次 getDocument 都会执行
 *      （GetDocRequest → ensureDoc("fingerprints") → a.toHex()），
 *      pdf.js 在 PR #17862 移除了自带的 toHexUtil、改用原生方法。
 *   2. Map.prototype.getOrInsertComputed()
 *      WorkerTransport 用它缓存 GetOptionalContentConfig 等 promise，
 *      worker 内部（annotation map、chunk 请求等）也多处使用。
 * 二者均为 ECMAScript 2027 / Baseline 2026：Chrome·Edge 145+、Firefox 144、
 * Safari 26.2、Node.js 26+ 才有。本应用跑在 WebView2（Edge 145+）上所以真机
 * 正常；而本测试在 Node 24 下经 fake-worker（主线程内 import worker 构建）
 * 跑真实 pdf.js，Node 24.13.0 尚无这两个方法，getDocument 必然抛
 * "a.toHex is not a function" / "getOrInsertComputed is not a function"。
 * 按 MDN / ECMAScript 2027 语义补齐（getOrInsertComputed 的 callback 收到
 * key 参数、仅在缺失时调用并存回结果），使 A 段能以真实 pdf.js 测量。
 * ─────────────────────────────────────────────────────────────────────── */
if (!Uint8Array.prototype.toHex) {
    Uint8Array.prototype.toHex = function toHex() {
        let s = '';
        for (let i = 0; i < this.length; i++) s += this[i].toString(16).padStart(2, '0');
        return s;
    };
}
if (!Map.prototype.getOrInsertComputed) {
    Map.prototype.getOrInsertComputed = function getOrInsertComputed(key, callback) {
        if (this.has(key)) return this.get(key);
        const value = callback(key);
        this.set(key, value);
        return value;
    };
}

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label + (extra ? '  ' + extra : '')); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) =>
    ok(label + `（got=${JSON.stringify(got)} want=${JSON.stringify(want)}）`, Object.is(got, want));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ══════════════════════════════════════════════════════════════════════════
 * A. 真实 pdf.js：OptionalContentConfig 的构造代价 vs 图层数
 * ══════════════════════════════════════════════════════════════════════════ */
function make_ocg_pdf(ocg_count) {
    const objs = [];
    objs[1] = '<< /Type /Catalog /Pages 2 0 R OC_PLACEHOLDER >>';
    objs[2] = '<< /Type /Pages /Count 1 /Kids [3 0 R] >>';
    objs[3] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>';
    objs[4] = '<< /Length 0 >>\nstream\nendstream';
    const refs = [];
    for (let i = 0; i < ocg_count; i++) {
        objs[5 + i] = `<< /Type /OCG /Name (Layer ${i}) >>`;
        refs.push(`${5 + i} 0 R`);
    }
    objs[1] = objs[1].replace('OC_PLACEHOLDER', ocg_count
        ? `/OCProperties << /OCGs [${refs.join(' ')}] /D << /Order [${refs.join(' ')}] /ON [${refs.join(' ')}] >> >>`
        : '');
    const count = 4 + ocg_count;
    let out = '%PDF-1.4\n';
    const offsets = [];
    for (let i = 1; i <= count; i++) {
        offsets[i] = out.length;
        out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
    }
    const xref = out.length;
    out += `xref\n0 ${count + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= count; i++) out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    out += `trailer\n<< /Size ${count + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return new TextEncoder().encode(out);
}

async function ocg_cost_us(ocg_count, iters = 300) {
    const task = pdfjsLib.getDocument({
        data: make_ocg_pdf(ocg_count),
        isEvalSupported: false,
        verbosity: pdfjsLib.VerbosityLevel.ERRORS,
    });
    const doc = await task.promise;
    for (let i = 0; i < 30; i++) await doc.getOptionalContentConfig();  // 预热
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) await doc.getOptionalContentConfig();
    const us = (performance.now() - t0) / iters * 1000;
    await task.destroy();
    await sleep(0);
    return us;
}

const us_none = await ocg_cost_us(0);
const us_many = await ocg_cost_us(1000);
console.log(`MEASURE 每次 page.render 重建 OptionalContentConfig：0 层 ${us_none.toFixed(2)}µs，1000 层 ${us_many.toFixed(2)}µs`);
ok('A 构造代价随图层数增长（证明它确实是 O(图层数) 的工作）',
    us_many > us_none * 10, `0 层=${us_none.toFixed(2)}µs 1000 层=${us_many.toFixed(2)}µs`);

/* ══════════════════════════════════════════════════════════════════════════
 * B. 真实 onmessage 体：同一文档只取一次配置
 * ══════════════════════════════════════════════════════════════════════════ */
const WORKER_SRC = fs.readFileSync(process.env.WORKER_SRC_PATH || 'src/modules/pdf/render-worker.js', 'utf8');
const body_match = /self\.onmessage = async \(e\) => \{([\s\S]*?)\n\};/.exec(WORKER_SRC);
if (!body_match) throw new Error('找不到 render-worker onmessage');
const ONMESSAGE_BODY = body_match[1];

class FakeOffscreenCanvas {
    constructor(w, h) { this.width = w; this.height = h; FakeOffscreenCanvas.allocs++; }
    getContext() {
        return { reset() {}, setTransform() {}, fillRect() {}, set fillStyle(_) {} };
    }
    transferToImageBitmap() { return { width: this.width, height: this.height, close() {} }; }
}
FakeOffscreenCanvas.allocs = 0;

function make_doc(with_api) {
    const d = {
        numPages: 10, ocg_calls: 0, destroyed: 0,
        async getPage() { return page; },
        async destroy() { d.destroyed++; },
    };
    if (with_api) {
        d.getOptionalContentConfig = function () {
            d.ocg_calls++;
            return Promise.resolve({ isVisible: () => true, renderingIntent: 1 });
        };
    }
    return d;
}

// 当前 worker 应该持有的文档（由 getDocument mock 更新；render 的 mock 用它模拟
// pdf.js 的真实行为：没有 optionalContentConfigPromise 就每次向文档要一份）。
let current_doc = null;
let next_doc = null;
const render_opts = [];
const page = {
    rotate: 0,
    getViewport: ({ scale = 1 } = {}) => ({ width: 200 * scale, height: 200 * scale }),
    render(opts) {
        render_opts.push(opts);
        if (!opts.optionalContentConfigPromise
            && typeof current_doc?.getOptionalContentConfig === 'function') {
            current_doc.getOptionalContentConfig();
        }
        return { promise: Promise.resolve(), cancel() {} };
    },
};

const posted = [];
const self_stub = { postMessage: (m) => posted.push(m) };
const pdfjsLibMock = {
    getDocument: () => {
        current_doc = next_doc;
        return { promise: Promise.resolve(next_doc) };
    },
};

const onmessage = new Function(
    'self', 'pdfjsLib', 'BASE_OPTIONS', 'render_tasks', 'page_cache', 'measure_page_cache',
    '_get_page', 'OffscreenCanvas', 'pdf_doc',
    'return async (e) => {' + ONMESSAGE_BODY + '\n}'
)(self_stub, pdfjsLibMock, {}, new Map(), new Map(), new Map(),
    async () => page, FakeOffscreenCanvas, null);

const open_msg = (id) => ({ data: { type: 'open', id, data: new Uint8Array([1]) } });
const render_msg = (req) => ({ data: { type: 'render', req, pageNum: 1, cssW: 200, dpr: 1, rotation: 0 } });

// ---- B1. 同一文档 50 次渲染 ----
const doc1 = make_doc(true);
next_doc = doc1;
await onmessage(open_msg(1));
for (let i = 1; i <= 50; i++) await onmessage(render_msg(i));
eq('B1 同一文档 50 次渲染只向 pdf_doc 要一次配置', doc1.ocg_calls, 1);
eq('B1 50 次渲染全部完成', render_opts.filter(o => o.type === undefined).length >= 50, true);
const ocg_promises = render_opts.slice(-50).map(o => o.optionalContentConfigPromise);
eq('B1 每次 render 都带上配置', ocg_promises.every(p => p), true);
eq('B1 50 次 render 拿到同一个 promise', new Set(ocg_promises).size, 1);
eq('B1 缓存的 promise 就是传下去的那个', self_stub.__vp_ocg_config, ocg_promises[0]);
eq('B1 render-done 全部发出', posted.filter(m => m.type === 'render-done').length, 50);

// ---- B2. 关闭后复位 ----
await onmessage({ data: { type: 'close' } });
eq('B2 close 后缓存复位', self_stub.__vp_ocg_config, null);

// ---- B3. 换文档：新文档重新取一次，旧文档不再被访问 ----
const doc2 = make_doc(true);
next_doc = doc2;
await onmessage(open_msg(2));
render_opts.length = 0;
await onmessage(render_msg(51));
eq('B3 新文档重新取一次配置', doc2.ocg_calls, 1);
eq('B3 旧文档没有被再次访问', doc1.ocg_calls, 1);
eq('B3 新文档的 render 带配置', !!render_opts[0]?.optionalContentConfigPromise, true);

// ---- B4. 没有该 API 的桩：照常渲染（探针切片兼容，不是生产分支） ----
const doc3 = make_doc(false);
next_doc = doc3;
await onmessage(open_msg(3));
render_opts.length = 0;
await onmessage(render_msg(52));
eq('B4 无 API 的桩照常渲染完成', posted.filter(m => m.type === 'render-done' && m.req === 52).length, 1);
eq('B4 无 API 时不传配置', render_opts[0]?.optionalContentConfigPromise, undefined);
eq('B4 无 API 时缓存保持为空', self_stub.__vp_ocg_config, null);

/* ══════════════════════════════════════════════════════════════════════════
 * C. 整页画布池的尺寸上限：4K 整页 > 32MiB（显示车道默认），池结构性不命中
 * ══════════════════════════════════════════════════════════════════════════
 * 这一节只量「分配次数」，不下结论：一次整页 OffscreenCanvas 分配的真实毫秒
 * 在 Node 里量不到（探针画布是 mock），所以它只作为决策表里的「待浏览器探针」。
 */
const MB = 1024 * 1024;
async function count_allocs(cssW, pool_max_bytes, n = 3) {
    self_stub.__vp_render_canvas_pool = {
        map: new Map(), bytes: 0, max_entries: 1, max_bytes: pool_max_bytes,
    };
    FakeOffscreenCanvas.allocs = 0;
    for (let i = 0; i < n; i++) await onmessage({ data: { type: 'render', req: 1000 + i, pageNum: 2, cssW, dpr: 1, rotation: 0 } });
    return { allocs: FakeOffscreenCanvas.allocs, pool_bytes: self_stub.__vp_render_canvas_pool.bytes };
}
// 3000×3000×4 = 36MB > 32MiB：显示车道默认池上限装不下 4K 整页
const a_4k_32 = await count_allocs(3000, 32 * MB);
// 同样的页，池上限放到 128MiB：一次分配之后全部复用
const a_4k_128 = await count_allocs(3000, 128 * MB);
// 1080p 量级（1200×1200×4 = 5.76MB）在默认上限内本来就复用
const a_fhd_32 = await count_allocs(1200, 32 * MB);
console.log(`MEASURE 整页画布分配次数（3 次渲染）：4K 尺寸/32MiB 池 ${a_4k_32.allocs}，`
    + `4K 尺寸/128MiB 池 ${a_4k_128.allocs}，1080p 尺寸/32MiB 池 ${a_fhd_32.allocs}`);
eq('C 4K 整页在默认 32MiB 池上限下每次渲染都重新分配', a_4k_32.allocs, 3);
eq('C 池上限够大时 4K 整页可复用（3 次只有 1 次分配）', a_4k_128.allocs, 1);
eq('C 1080p 整页在默认上限内本来就能复用', a_fhd_32.allocs, 1);
eq('C 4K 整页入池后占用 36MB（决策表里的常驻代价）', a_4k_128.pool_bytes, 3000 * 3000 * 4);

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
