/**
 * temp-ledger-reclaim.mjs — 临时画布账本孤儿回收的执行型守卫（2026-12 黑屏/卡死事故 F1）。
 *
 * 事故根因：task.cancel() 掐断 pdf.js 算子流后，已 create 未 destroy 的临时画布
 * 成为永久孤儿；快滑合流/抢占/预渲染取消每天都在产生孤儿，账本攒满数量名额后
 * 所有含图渲染一律被拒——真机日志表现为「1x1 needs 4, budget 939524096」
 * （4 字节的 1×1 画布被 896MiB 字节预算拒绝：数量上限冒充字节预算的误导文案），
 * 随后失败→重试→force→再取消形成重渲风暴。
 *
 * 本守卫证明：
 *  1. 名额满时先回收「老化孤儿」（存活超阈值；reset 复用刷新 born_at 保护活画布），
 *     回收后仍满才拒绝；
 *  2. 数量上限的拒绝形状：code=worker-memory / temp_count=true / retryable=true，
 *     经分类器后 kind='temp-count'（与渲染 worker 侧既有约定一致）；字节预算分支
 *     的文案与分类不受影响；
 *  3. _cancel_inflight 顺手回收老化孤儿；close_document 清空账本但保留回收计量；
 *  4. 端到端（真实 factory 包装 + render 路径）同样受益：老孤儿不挡渲染，
 *     年轻孤儿满额时渲染按 temp-count 分类失败；
 *  5. worker 侧镜像（render-worker.js 的 _create_worker_memory 同源切片）：
 *     回收/年轻拒绝/账本扣减/reset 刷新，与主线程宿主同一语义。
 *
 * 用法：node tests/temp-ledger-reclaim.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MainThreadRenderHost } from '../src/modules/pdf/render-main-host.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) =>
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));

// ── 主线程宿主 mock（与 render-main-host.mjs 同构） ──────────────────────
class BitmapMock {
    constructor(w, h) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; }
}
globalThis.ImageBitmap = BitmapMock;

class OffscreenCanvasMock {
    constructor(w, h) { this.width = w; this.height = h; this._ctx = null; }
    getContext() {
        if (!this._ctx) this._ctx = { canvas: this, reset() {}, setTransform() {}, fillRect() {} };
        return this._ctx;
    }
    transferToImageBitmap() { return new BitmapMock(this.width, this.height); }
}
globalThis.OffscreenCanvas = OffscreenCanvasMock;

function makeFakeOrigFactory() {
    return {
        create(w, h) {
            const canvas = { width: w, height: h, style: {} };
            return { canvas, context: {} };
        },
        destroy(entry) {
            if (entry.canvas) { entry.canvas.width = 0; entry.canvas.height = 0; }
            entry.canvas = null; entry.context = null;
        },
        reset(entry, w, h) { if (entry.canvas) { entry.canvas.width = w; entry.canvas.height = h; } },
        getNoAlphaContext(canvas) { return {}; },
    };
}

function makeDoc() {
    const pages = new Map();
    const doc = {
        _transport: { canvasFactory: makeFakeOrigFactory() },
        _nextRender: null,
        async getPage(num) {
            if (!pages.has(num)) {
                pages.set(num, {
                    rotate: 0,
                    cleanup() {},
                    getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
                    render(params) {
                        doc._lastRender = params;
                        const custom = doc._nextRender;
                        if (custom) return custom(params);
                        return { promise: Promise.resolve(), cancel() {} };
                    },
                });
            }
            return pages.get(num);
        },
    };
    return doc;
}

/** 往账本塞一条「经工厂包装创建」的记录（与真实 wrapper 的记账一致）。 */
function seed_temp(host, w, h, age_ms = 0) {
    const rec = host._admit_temp(w, h);
    const entry = { canvas: { width: w, height: h, style: {} }, context: {} };
    rec.entry = entry;
    rec.canvas = entry.canvas;
    rec.born_at = performance.now() - age_ms;
    host._temp_records.set(entry.canvas, rec);  // 账本键 = canvas 对象（见 render-main-host.js _install_canvas_factory）
    return { rec, entry };
}

const BUDGET = { canvas_bytes: 64 * 1024 * 1024, temp_canvas_max: 2 };

console.log('=== 1. 主线程宿主账本（单元级） ===');
{
    // 1.1-1.2 名额满且全部年轻 → 拒绝；错误形状是「数量上限」而非字节预算
    const host = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
    seed_temp(host, 10, 10);
    seed_temp(host, 10, 10);
    let err = null;
    try { host._admit_temp(10, 10); } catch (e) { err = e; }
    ok('1.1 年轻孤儿满额被结构化拒绝', !!err && err.code === 'worker-memory');
    eq('1.1b 拒绝带 temp_count 标记', err?.temp_count, true);
    eq('1.1c 拒绝可重试（与既有 memory 分类同口径）', err?.retryable, true);
    ok('1.2 拒绝文案报告数量上限而非字节预算',
        !!err && /count limit: 2\/2/.test(err.message) && !/budget 67108864/.test(err.message),
        err?.message);

    // 1.3-1.4 老化孤儿 → 名额满时先回收再准入；画布归零、字节扣账、计量累加。
    // 注册一个已取消窗口覆盖出生时刻：取消掐断算子流 → 真孤儿 → 清零合法。
    for (const [, rec] of host._temp_records) rec.born_at = performance.now() - 10000;
    host._task_windows.set(0, {
        start: performance.now() - 11000,
        cancelled_at: performance.now() - 9000,
        end: performance.now() - 8000,
    });
    const canvases = [...host._temp_records.values()].map((r) => r.canvas);
    const before_bytes = host._canvas_bytes;
    const rec3 = host._admit_temp(10, 10);
    ok('1.3 老孤儿被回收后新请求成功', !!rec3 && host._temp_reclaims === 2);
    eq('1.4 回收后在账记录只剩新申请（未入表，由 wrapper 负责）', host._temp_records.size, 0);
    ok('1.4b 被回收画布 backing store 已归零', canvases.every((c) => c.width === 0 && c.height === 0));
    eq('1.4c 账本字节先扣旧再记新（2×400 扣掉 + 400 新增）', host._canvas_bytes, before_bytes - 800 + 400);
    host.close_document(false);

    // 1.5 reset 复用刷新 born_at → 活画布不被回收
    const host2 = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
    const a = seed_temp(host2, 10, 10, 10000);   // 老
    const b = seed_temp(host2, 10, 10);          // 年轻
    host2._resize_temp(b.rec, 20, 20);           // reset 复用 = 活动信号
    const rec = host2._admit_temp(10, 10);       // 名额满 → 回收只应命中 a
    eq('1.5 reset 刷新出生时刻后仅老记录被回收', host2._temp_reclaims, 1);
    ok('1.5b 活记录（刚 reset 过）仍在账', host2._temp_records.has(b.entry.canvas) && !!rec);
    host2.close_document(false);

    // 1.6 字节预算分支不受影响：无 temp_count 标记、文案仍是 budget
    const host3 = new MainThreadRenderHost({
        lane: 'display', memory_budget: { canvas_bytes: 1000, temp_canvas_max: 10 },
    });
    let byte_err = null;
    try { host3._admit_temp(100, 100); } catch (e) { byte_err = e; }
    ok('1.6 字节超限走 budget 文案', !!byte_err && /budget exceeded/.test(byte_err.message));
    eq('1.6b 字节分支无 temp_count 标记', byte_err?.temp_count, undefined);
    host3.close_document(false);

    // 1.7 _cancel_inflight 顺手回收老化孤儿（取消即清理，不等名额满）
    const host4 = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
    seed_temp(host4, 10, 10, 10000);
    seed_temp(host4, 10, 10, 10000);
    host4._inflight.set(999, {
        key: null, bytes: 0, settled: false, cancelled: false,
        task: { cancel() {} }, reject() {},
    });
    host4._cancel_inflight(999, false);
    eq('1.7 取消路径回收了老化孤儿', host4._temp_reclaims, 2);
    host4.close_document(false);

    // 1.8 close_document 清空账本，但回收计量保留（诊断口径）
    const host5 = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
    const s5 = seed_temp(host5, 10, 10, 10000);
    host5._task_windows.set(0, {
        start: performance.now() - 11000,
        cancelled_at: performance.now() - 9000,
        end: performance.now() - 8000,
    });
    host5._reclaim_temp_orphans();
    eq('1.8 前置：回收计量已累加', host5._temp_reclaims, 1);
    host5.close_document(false);
    eq('1.8b close 后账本清空', host5._temp_records.size, 0);
    eq('1.8c close 后字节归零', host5._canvas_bytes, 0);
    ok('1.8d close 时孤儿画布已归零', s5.entry.canvas.width === 0 && s5.entry.canvas.height === 0);
    eq('1.8e 回收计量跨 close 保留', host5._temp_reclaims, 1);

    // 1.8f-j 任务窗口归属判据（2027-01 真机五案守卫）：清零活画布会让后续
    // endDrawing 对零尺寸画布 drawImage 抛 InvalidStateError——大页渲染可合法
    // 超过 5s 孤儿窗口，回收必须区分「真孤儿（已取消窗口内）」与「活持有」。
    {
        // 活窗口（在途未取消）：出账但不清零
        const hostL = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
        const sl = seed_temp(hostL, 10, 10, 10000);
        hostL._task_windows.set(1, { start: performance.now() - 10500, cancelled_at: 0, end: 0 });
        hostL._reclaim_temp_orphans();
        eq('1.8f 活窗口画布出账（防账本假活）', hostL._temp_records.size, 0);
        ok('1.8g 活窗口画布不清零（可能仍被 pdf.js 持有）',
            sl.entry.canvas.width === 10 && sl.entry.canvas.height === 10);
        hostL.close_document(false);

        // 未知来源（无窗口，如回退车道渲染）：只出账不清零，backing store 交 GC
        const hostU = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
        const su = seed_temp(hostU, 10, 10, 10000);
        hostU._reclaim_temp_orphans();
        eq('1.8h 未知来源画布出账', hostU._temp_records.size, 0);
        ok('1.8i 未知来源画布不清零', su.entry.canvas.width === 10 && su.entry.canvas.height === 10);
        hostU.close_document(false);

        // 已取消窗口内：真孤儿 → 清零（确定性释放保留）
        const hostC = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
        const sc = seed_temp(hostC, 10, 10, 10000);
        hostC._task_windows.set(1, {
            start: performance.now() - 11000,
            cancelled_at: performance.now() - 9000,
            end: performance.now() - 8000,
        });
        hostC._reclaim_temp_orphans();
        ok('1.8j 已取消窗口内的画布清零（算子流已掐断，永不再绘制）',
            sc.entry.canvas.width === 0 && sc.entry.canvas.height === 0);
        hostC.close_document(false);
    }

    // 1.9-1.12 小额软性超限（2027-01 真机缩略图批量失败事故守卫）：
    // 显示车道形状的预算（有 temp_byte_cap 字节硬闸兜底）下，满员/满字节时
    // ≤4MB 的小额申请允许超限准入（拒绝会掐断算子流、级联泄漏同伴画布把
    // 车道顶死）；>4MB 的大额申请仍结构化拒绝；软性计量只记小额放行。
    const SOFT_BUDGET = {
        canvas_bytes: 64 * 1024 * 1024, temp_canvas_max: 2, temp_byte_cap: 96 * 1024 * 1024,
    };
    const host6 = new MainThreadRenderHost({ lane: 'display', memory_budget: SOFT_BUDGET });
    seed_temp(host6, 10, 10);
    seed_temp(host6, 10, 10);
    let soft_rec = null, soft_err = null;
    try { soft_rec = host6._admit_temp(102, 107); } catch (e) { soft_err = e; }
    ok('1.9 满员时小额申请软性超限准入（一案形状 102x107=43656B）',
        !!soft_rec && !soft_err, soft_err?.message);
    eq('1.9b 软性超限计量累加', host6._temp_soft_overadmits, 1);
    // 1.10 数量闸纯金丝雀（二案形状：2502x3539=35418312B 大页在 29/4 满员下
    // 被 4MB 软阈值误杀——有字节硬闸时满员对任何尺寸放行，内存安全交给字节闸）
    let big_rec = null, big_err = null;
    try { big_rec = host6._admit_temp(2048, 2048); } catch (e) { big_err = e; }
    ok('1.10 有字节硬闸时满员大额申请（16MB）也放行（数量闸纯金丝雀）',
        !!big_rec && !big_err, big_err?.message);
    eq('1.10b 软性计量累加（2 次超限准入）', host6._temp_soft_overadmits, 2);
    host6.close_document(false);

    const host7 = new MainThreadRenderHost({
        lane: 'display',
        memory_budget: { canvas_bytes: 64 * 1024 * 1024, temp_canvas_max: 32, temp_byte_cap: 4096 },
    });
    seed_temp(host7, 32, 32);   // 4096B → 字节闸顶满
    let b_rec = null, b_err = null;
    try { b_rec = host7._admit_temp(16, 16); } catch (e) { b_err = e; }
    ok('1.11 字节闸满时小额申请（1KB）软性超限准入', !!b_rec && !b_err, b_err?.message);
    eq('1.11b 软性计量累加', host7._temp_soft_overadmits, 1);
    let b_big = null;
    try { host7._admit_temp(2048, 1024); } catch (e) { b_big = e; }
    ok('1.12 字节闸满时大额申请（8MB）拒绝形状为 temp-byte',
        !!b_big && b_big.temp_byte === true);
    host7.close_document(false);

    // 1.13-1.14 总预算闸满：小额（≤4MB）软放行，大额结构化拒绝（memory 形状）
    const host8 = new MainThreadRenderHost({
        lane: 'display',
        memory_budget: { canvas_bytes: 8192, temp_canvas_max: 32, temp_byte_cap: 64 * 1024 * 1024 },
    });
    host8._admit_temp(16, 16);                                  // 1KB，预算未满
    let mid_rec = null, mid_err = null;
    try { mid_rec = host8._admit_temp(64, 64); } catch (e) { mid_err = e; }   // 16KB → 预算满
    ok('1.13 总预算闸满时小额申请软性超限准入', !!mid_rec && !mid_err, mid_err?.message);
    let bud_err = null;
    try { host8._admit_temp(2048, 2048); } catch (e) { bud_err = e; }
    ok('1.14 总预算闸满时大额申请（16MB）拒绝形状为 budget exceeded',
        !!bud_err && /budget exceeded/.test(bud_err.message), bud_err?.message);
    eq('1.14b 大额拒绝不进软性计量', host8._temp_soft_overadmits, 1);
    host8.close_document(false);

    // 1.15-1.17 字节闸弹性上限（2027-01-01 用户口径）：常态 8MB；存在未满足
    // 渲染需求（has_demand）时暂时扩到 24MB，空闲自动收回。
    const host9 = new MainThreadRenderHost({
        lane: 'display',
        memory_budget: { temp_byte_cap: 8 * 1024 * 1024, temp_byte_cap_burst: 24 * 1024 * 1024 },
    });
    host9._admit_temp(1024, 1024);   // 4MB
    host9._admit_temp(1024, 1024);   // 4MB → 常态字节闸满
    let cap_err = null;
    try { host9._admit_temp(2048, 2048); } catch (e) { cap_err = e; }   // 16MB
    ok('1.15 无需求时常态字节闸硬拒（16MB > 8MB）',
        !!cap_err && cap_err.temp_byte === true && /8388608/.test(cap_err.message),
        cap_err?.message);
    host9._pending.set(999, {});     // 模拟未满足渲染需求 → 弹性上限生效
    let burst_rec = null, burst_err = null;
    try { burst_rec = host9._admit_temp(2048, 2048); } catch (e) { burst_err = e; }
    ok('1.16 有渲染需求时弹性字节闸放行（8+16=24MB ≤ 24MB）',
        !!burst_rec && !burst_err, burst_err?.message);
    eq('1.17 弹性放行后 temp 字节入账', host9._temp_bytes, 24 * 1024 * 1024);
    // 1.18 有渲染需求时字节闸纯金丝雀（四案形状：169/192MB alive 拒绝 38.7MB
    // SMask 烘焙画布）——弹性并发下 2 个大页显示渲染各自合法持有 scratch/烘焙/
    // 组画布，任何静态阈值都会误杀；需求期拒绝的代价（掐断算子流 → 级联泄漏
    // 同伴画布）远大于放行，真内存压力由总预算闸（1024MB，2027-01 保守上调）兜底。
    host9._pending.set(888, {});
    let over_rec = null, over_err = null;
    try { over_rec = host9._admit_temp(4096, 4096); } catch (e) { over_err = e; }   // 64MB > burst 24MB
    ok('1.18 有需求时字节闸纯金丝雀（64MB > burst 也放行）',
        !!over_rec && !over_err, over_err?.message);
    host9._pending.clear();
    host9.close_document(false);
}

console.log('\n=== 2. 端到端：真实 factory 包装 + render 路径 ===');
{
    // 2.1 包装工厂 create→destroy 正常记账/出账
    const doc = makeDoc();
    const host = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
    await host.ensure_document(doc);
    doc._nextRender = () => {
        const f = doc._transport.canvasFactory;
        const a = f.create(10, 10);
        const b = f.create(10, 10);
        eq('2.1 包装工厂把两条 temp 记入账本', host._temp_records.size, 2);
        f.destroy(a);
        f.destroy(b);
        return { promise: Promise.resolve(), cancel() {} };
    };
    await host.render(1, 300, 1);
    eq('2.1b destroy 后账本出账', host._temp_records.size, 0);
    eq('2.1c 渲染完成后字节归零', host._canvas_bytes, 0);

    // 2.2 账本里躺着老孤儿：渲染中的 temp 申请触发回收，渲染照常完成
    seed_temp(host, 10, 10, 10000);
    seed_temp(host, 10, 10, 10000);
    let rendered_ok = false;
    doc._nextRender = () => {
        const f = doc._transport.canvasFactory;
        const a = f.create(10, 10);   // 名额满 → 先回收两条老孤儿 → 成功
        rendered_ok = !!a && a.canvas.width === 10;
        f.destroy(a);
        return { promise: Promise.resolve(), cancel() {} };
    };
    const r22 = await host.render(1, 300, 1).then(() => true, () => false);
    ok('2.2 老孤儿不挡渲染（回收后 create 成功）', r22 && rendered_ok && host._temp_reclaims >= 2);

    // 2.3 年轻孤儿占满名额：渲染失败且分类为 temp-count（不是笼统 memory）
    seed_temp(host, 10, 10);
    seed_temp(host, 10, 10);
    doc._nextRender = () => {
        const f = doc._transport.canvasFactory;
        f.create(10, 10);   // 年轻满额 → 抛 temp_count
        return { promise: Promise.resolve(), cancel() {} };
    };
    const r23 = await host.render(1, 300, 1).then(() => null, (e) => e);
    eq('2.3 渲染失败分类为 temp-count', r23?.kind, 'temp-count');
    eq('2.3b 分类后仍保留 memory 语义（可重试）', r23?.memory, true);

    host.close_document();

    // 2.4（独立宿主，避免 2.3 残留记录干扰）pdf.js 6.x endGroup 形状：
    //     destroy 用现场构造的新 {canvas, context} 调（min 源
    //     `destroy({canvas: n.canvas, context: n})`）——账本键必须是 canvas 对象；
    //     按 entry 身份记账每页含透明组内容永久泄漏一笔记账（2027-01-01 真机
    //     95.7/96MB 与 170/192MB alive 假象的根因）。
    const doc4 = makeDoc();
    const host4 = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
    await host4.ensure_document(doc4);
    doc4._nextRender = () => {
        const f = doc4._transport.canvasFactory;
        const entry = f.create(2048, 2048);   // 16MB 透明组画布
        eq('2.4a create 后在账 1 条', host4._temp_records.size, 1);
        f.destroy({ canvas: entry.canvas, context: entry.context });  // 全新包装对象
        eq('2.4b fresh-object destroy 后记账出账', host4._temp_records.size, 0);
        return { promise: Promise.resolve(), cancel() {} };
    };
    const r24 = await host4.render(1, 300, 1).then(() => true, () => false);
    ok('2.4 渲染正常完成', r24);
    eq('2.4c 字节归零（entry 键会残留 16MB 假在账）', host4._canvas_bytes, 0);
    host4.close_document();
}

console.log('\n=== 3. worker 侧镜像（render-worker.js 账本同源切片） ===');
{
    const WORKER_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/pdf/render-worker.js'), 'utf8');
    const s = WORKER_SRC.indexOf('// ===== 画布内存账本');
    const e = WORKER_SRC.indexOf('// 无 DOM 滤镜工厂', s);
    if (s < 0 || e <= s) throw new Error('render-worker.js 账本切片边界缺失');
    const MEM_SRC = WORKER_SRC.slice(s, e);
    const build = new Function('self', MEM_SRC + '\nreturn { memory: _worker_memory };');

    const mk_memory = () => {
        const { memory } = build({});
        memory.temp_max = 2;
        return memory;
    };

    // 3.1 数量闸金丝雀化（2027-01-01 真机 p22 worker-render 超时回退守卫）：
    // 有字节预算（cap_bytes>0）兜底时满额只回收 + 计量，任何尺寸放行——
    // 单渲染可嵌套多级透明组，实测一页同时持有 6 块全页级组画布，2 名额
    // 静态闸必然误杀；字节压力由 reserve 执法。
    const m1 = mk_memory();
    m1.admit_temp(10, 10);
    m1.admit_temp(10, 10);
    let wrec = null, werr = null;
    try { wrec = m1.admit_temp(10, 10); } catch (err) { werr = err; }
    ok('3.1 worker 有字节预算时满额放行（数量闸金丝雀）', !!wrec && !werr, werr?.message);
    eq('3.1b 金丝雀计量累加', m1.temp_soft_overadmits, 1);
    eq('3.1c 年轻记录不被回收', m1.temp_reclaims, 0);
    // （cap_bytes=0 的「无字节预算旧调用方」分支在生产不可达：worker 账本
    //   cap_bytes 恒为 WORKER_CANVAS_BUDGET_BYTES=1GB，reserve 会先执法，
    //   故此处不再模拟。）
    // 3.1d reserve 字节闸满：小额（≤4MB）软放行、大额拒绝（真内存压力）
    const m1c = mk_memory();
    m1c.cap_bytes = 4096;
    m1c.cap_total_bytes = 4096;
    m1c.admit_temp(16, 16);            // 1KB，预算未满
    m1c.admit_temp(32, 32);            // 4KB → 字节闸顶满
    let ws_rec = null, ws_err = null;
    try { ws_rec = m1c.admit_temp(16, 16); } catch (err) { ws_err = err; }
    ok('3.1d 字节闸满时小额申请（1KB）软性超限准入', !!ws_rec && !ws_err, ws_err?.message);
    let wb_err = null;
    try { m1c.admit_temp(2048, 2048); } catch (err) { wb_err = err; }
    ok('3.1e 字节闸满时大额申请（16MB）拒绝', !!wb_err && wb_err.retryable === true,
        wb_err?.message);

    // 3.2-3.3 老化孤儿 → 回收成功 + 账本扣减
    const m2 = mk_memory();
    const ra = m2.admit_temp(10, 10);
    const rb = m2.admit_temp(10, 10);
    ra.born_at = performance.now() - 10000;
    rb.born_at = performance.now() - 10000;
    const bytes_before = m2.temp_bytes;
    const rc = m2.admit_temp(10, 10);
    ok('3.2 老孤儿被回收后新申请成功', !!rc && m2.temp_reclaims === 2);
    eq('3.3 账本字节：扣两条旧、记一条新', m2.temp_bytes, bytes_before - 800 + 400);

    // 3.4 resize_temp 刷新 born_at → 活画布不被回收
    const m3 = mk_memory();
    const qa = m3.admit_temp(10, 10);
    const qb = m3.admit_temp(10, 10);
    qa.born_at = performance.now() - 10000;
    m3.resize_temp(qb, 2000);
    m3.admit_temp(10, 10);
    eq('3.4 仅老记录被回收', m3.temp_reclaims, 1);
    ok('3.4b 刚 reset 的记录仍在账', m3.temp_records.has(qb));
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) {
    console.log('失败断言:\n  ' + failures.join('\n  '));
    process.exit(1);
}