/**
 * render-pipeline-probe-mutation.mjs —— 断言 render-pipeline-probe.mjs 的每条守卫都能被对应变异触发
 *
 * 做法：把探针、_reader-source 与它读取的真实源码复制到 os.tmpdir() 的隔离目录，
 * 每次只改写一个文件（仓库源码自始至终只读），用 cwd 指向副本运行探针，
 * 期望输出里出现指定的 FAIL 标签。锚点必须恰好出现一次，0 次或多次都当场失败
 * （0 次 = 源码搬家而变异没跟上，会静默变成空操作；多次 = 锚点不够特异）。
 *
 * 用法：node tests/render-pipeline-probe-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/render-pipeline-probe.mjs';
const SOURCE_HELPER = 'tests/_reader-source.mjs';

/** 探针运行所需的最小源码树（相对仓库根）。 */
const TREES = [
    'src/modules/pdf/document_reader.js',
    'src/modules/pdf/render-worker-host.js',
    'src/modules/pdf/render-lanes.js',
    'src/modules/pdf/render-main-host.js',
    'src/modules/pdf/render-worker.js',
    'src/modules/pdf/pdf-password.js',
    // render-worker-host 依赖打开链路探针（默认关闭时零成本）
    'src/modules/perf/open-trace.js',
];
const READER_DIR = 'src/modules/pdf/reader';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpp-mut-'));
function copyInto(rel) {
    const dst = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(rel, dst);
    return fs.readFileSync(rel, 'utf8');
}
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync(SOURCE_HELPER, path.join(tmpDir, SOURCE_HELPER));

const ORIG = new Map();
for (const rel of TREES) ORIG.set(rel, copyInto(rel));
for (const f of fs.readdirSync(READER_DIR)) {
    if (!f.endsWith('.js')) continue;
    const rel = READER_DIR + '/' + f;
    ORIG.set(rel, copyInto(rel));
}

const M = [
    /* ── 画布池 / 临时画布池 ── */
    {
        label: '零尺寸画布也入池',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        if (!(c.width > 0) || !(c.height > 0)) return;\n',
        to: '',
        expect: '1.6',
    },
    {
        label: '同一块画布重复归还重复记账',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        if (!c || c.__pooled) return;',
        to: '        if (!c) return;',
        expect: '1.7',
    },
    {
        label: '池满时不做「最小者先出」',
        file: 'src/modules/pdf/reader/cache.js',
        // 源码在「新块更小」分支里补了显式 backing-store 归还，锚点随之更新：
        // 变异仍是把该分支整体短路，让池无条件淘汰最小块。
        from: '            if (min.width * min.height >= c.width * c.height) {',
        to: '            if (false) {',
        expect: '1.8',
    },
    {
        label: '池字节记账错误',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        this._display_canvas_pool_bytes += bytes;',
        to: '        this._display_canvas_pool_bytes += bytes * 2;',
        expect: '1.2',
    },
    {
        label: '取用时不复位画布身份',
        file: 'src/modules/pdf/reader/cache.js',
        from: "                c.className = 'doc-reader-pdf-canvas';",
        to: "                c.className = '';",
        expect: '1.12',
    },
    {
        label: '临时画布不受字节预算约束',
        file: 'src/modules/pdf/reader/cache.js',
        from: '            && pooled + bytes <= max_bytes) {',
        to: '            && pooled + bytes <= max_bytes * 2) {',
        expect: '2.3',
    },

    /* ── L1 / L2 ── */
    {
        label: 'L1 命中不校验文档代次',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        if (!e || e.pm !== this.page_manager || e.css_w !== css_w || e.dpr !== dpr) return null;',
        to: '        if (!e || e.css_w !== css_w || e.dpr !== dpr) return null;',
        expect: '3.4',
    },
    {
        label: 'peek 忽略 min_dpr（占位挡住留档）',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        if (!e || e.pm !== this.page_manager || e.css_w !== css_w || e.dpr < min_dpr) return null;',
        to: '        if (!e || e.pm !== this.page_manager || e.css_w !== css_w) return null;',
        expect: '3.6',
    },
    {
        label: '占位位图顶替全清位图',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        if (is_placeholder && prev && prev.pm === this.page_manager && !prev.placeholder) {',
        to: '        if (false) {',
        expect: '3.7',
    },
    {
        label: '同页替换不关闭旧位图',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        // 同页旧条目作废（参数已变化，保留无意义）\n        this._bitmap_cache_delete(page_index);',
        to: '        // 同页旧条目作废（参数已变化，保留无意义）',
        expect: '3.9',
    },
    {
        label: '预算驱逐连可见页一起清',
        file: 'src/modules/pdf/reader/cache.js',
        from: '            if (pd?.is_visible || idx === this.active_page_index) continue;',
        to: '            if (false) continue;',
        // 单条超预算时两轮兜底都会驱逐可见页，看不出差别；3.11c 用「预算够一条、
        // 一条可见一条不可见」区分第一轮是否先跳过可见页。
        expect: '3.11c',
    },
    {
        label: 'borrow 刷新 LRU（缩略图挤掉正文回访页）',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        if (!e || e.pm !== this.page_manager) return null;\n        if (!e.bitmap',
        to: '        if (!e || e.pm !== this.page_manager) return null;\n        if (e) e.last_use = performance.now();\n        if (!e.bitmap',
        expect: '3.12',
    },
    {
        label: 'L2 预算为 0 仍编码',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        if (!(this._bitmap_l2_max_bytes > 0)) return;\n',
        to: '',
        expect: '4.1',
    },
    {
        label: '编码令牌失效（迟到旧编码覆盖新条目）',
        file: 'src/modules/pdf/reader/cache.js',
        from: '                if (this._bitmap_l2_pending.get(page_index) !== token) return;',
        to: '',
        expect: '4.5',
    },
    {
        label: '跨文档残留按新文档编码进 L2',
        file: 'src/modules/pdf/reader/cache.js',
        // 驱逐逻辑收敛到 evict_one 后，归属校验随之搬入；锚点只盯住 pm 校验本身，
        // 不绑它前面的其它条件（该文件由别的 slice 维护，条件还在演化）。
        from: 'victim.pm === this.page_manager) this._bitmap_l2_capture(idx, victim);',
        to: 'true) this._bitmap_l2_capture(idx, victim);',
        expect: '4.7',
    },
    {
        label: 'L2 解码不校验渲染代次',
        file: 'src/modules/pdf/reader/cache.js',
        from: '            if (page_data.pdf_render_seq !== my_seq) return false;',
        to: '            if (false) return false;',
        expect: '4.11',
    },

    /* ── 提交 / 挂起表 ── */
    {
        label: '活动页不再直通 48ms 节流',
        file: 'src/modules/pdf/reader/render.js',
        from: '        const is_active_real = !is_prerender && !is_placeholder &&\n            page_data.is_visible && page_index === this.active_page_index &&\n            !this.is_drawing;',
        to: '        const is_active_real = false;',
        expect: '5.2',
    },
    {
        label: '过期结果被当作已提交',
        file: 'src/modules/pdf/reader/render.js',
        from: '        if (page_data.pdf_render_seq !== my_seq) return false;',
        to: '        if (page_data.pdf_render_seq !== my_seq) return true;',
        expect: '5.20',
    },
    {
        label: '占位改为重分配画布',
        file: 'src/modules/pdf/reader/render.js',
        from: '        const _ph_stretch = is_placeholder && canvas.width > 0 && canvas.height > 0;',
        to: '        const _ph_stretch = false;',
        expect: '5.27',
    },
    {
        label: '离屏预渲染不再延到 idle',
        file: 'src/modules/pdf/reader/render.js',
        from: '            if (!page_data.is_visible && is_prerender && !is_placeholder &&\n                cacheable && typeof ImageBitmap !== \'undefined\' && source instanceof ImageBitmap) {',
        to: '            if (false) {',
        expect: '5.31',
    },
    {
        label: '参数过期不做收敛检查',
        file: 'src/modules/pdf/reader/render.js',
        from: '            if (want.css_w !== css_w || want.target_dpr !== target_dpr) {',
        to: '            if (false) {',
        expect: '5.37',
    },
    {
        label: '跨文档挂起任务写进新文档 L1',
        file: 'src/modules/pdf/reader/render.js',
        from: '            if (prev.page_data === job.page_data) this._dr_discard_commit_job(prev);\n            else this._dr_drop_commit_job(prev);',
        to: '            this._dr_discard_commit_job(prev);',
        expect: '6.4',
    },
    {
        label: '挂起字节上限不再执行（唯一一条也留下）',
        file: 'src/modules/pdf/reader/render.js',
        from: '               this._dr_deferred_commit_bytes() > max_bytes) {',
        to: '               false) {',
        expect: '6.7',
    },
    {
        label: '空白可见页的唯一写入者被上限挤掉时不提交（留下白屏）',
        file: 'src/modules/pdf/reader/render.js',
        from: '            if (job && job.page_data?.is_visible && !(job.page_data.pdf_render_css_width > 0) &&',
        to: '            if (false && job.page_data?.is_visible && !(job.page_data.pdf_render_css_width > 0) &&',
        expect: '6.7g',
    },
    {
        label: '丢弃挂起任务不区分预渲染',
        file: 'src/modules/pdf/reader/render.js',
        from: '            const score = (job.is_prerender ? 1e6 : 0) + dist;',
        to: '            const score = dist;',
        expect: '6.9',
    },

    /* ── 预渲染 / 布局 ── */
    {
        label: '闸门 reset 不作废旧代号',
        file: 'src/modules/pdf/reader/pages-render.js',
        from: '        gate.gen++;',
        to: '        gate.gen += 0;',
        expect: '7.6',
    },
    {
        label: '预渲染不看字节预算',
        file: 'src/modules/pdf/reader/pages-render.js',
        from: '        if (!this._prerender_fits_budget(this._prerender_queue[0])) {',
        to: '        if (false) {',
        expect: '7.1',
    },
    {
        label: '已虚拟化页也预渲染',
        file: 'src/modules/pdf/reader/pages-render.js',
        from: '        if (pd.is_virtualized || !pd.page_element) return false;',
        to: '        if (!pd.page_element) return false;',
        expect: '7.8',
    },
    {
        label: '仅宽度变化才置脏位置缓存',
        file: 'src/modules/pdf/reader/layout.js',
        from: '        const size_changed = cur_w !== safe_w || cur_h !== safe_h;',
        to: '        const size_changed = cur_w !== safe_w;',
        expect: '8.3',
    },
    {
        label: '基准页宽缓存永不失效',
        file: 'src/modules/pdf/reader/layout.js',
        from: '    _invalidate_base_width_cache() {\n        this._base_width_cache = null;\n    },',
        to: '    _invalidate_base_width_cache() {\n        void 0;\n    },',
        expect: '8.6',
    },

    /* ── 渲染线程宿主 ── */
    {
        label: '缩略图与正文共用合流键',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '        const key = opts.coalesce_key\n            ? `${opts.coalesce_key}:${pageNum}`\n            : (is_thumb ? `thumb:${pageNum}` : pageNum);',
        to: '        const key = pageNum;',
        expect: '9.6',
    },
    {
        label: '换目标时把可见页的排队预渲染也清掉',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '                (keep_page_indices && keep_page_indices.has(item.pageNum - 1))) {',
        to: '                (keep_page_indices && keep_page_indices.has(item.pageNum))) {',
        expect: '9.9',
    },
    {
        label: '预渲染排队上限失效',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '                if (count >= limit && oldest) {',
        to: '                if (false && oldest) {',
        expect: '9.13',
    },
    {
        label: '旧请求晚到时仍取消新请求',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '                if (seq != null && prev_meta?.seq != null && prev_meta.seq > seq) {',
        to: '                if (false) {',
        expect: '9.40',
    },
    {
        label: '正文不再抢占在途预渲染',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '                        if (p.is_prerender) preempt_id = id; // Map 迭代序=插入序，取最新',
        to: '                        if (false) preempt_id = id;',
        expect: '9.16',
    },
    {
        label: 'close 不自增文档代号（在途 open 被钉成永久失败）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '        this._doc_generation++;',
        to: '        this._doc_generation += 0;',
        expect: '9.18',
    },
    {
        label: 'transfer 后不清空原始字节引用',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '                pdfDoc._vpSourceBytes = null;',
        to: '',
        expect: '9.23',
    },
    {
        label: 'measure 抢正文渲染槽位',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '        if (this._inflight.size === 0 && this._queue.length === 0 && this._thumb_queue.length === 0) {',
        to: '        if (true) {',
        expect: '9.28',
    },
    {
        label: '字节闸门挡住正文时不抢占在途预渲染（4K 实际并发 1，翻页等整份后台栅格化）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '            if (!is_thumb && !is_prerender && (this._inflight.size >= this._max_inflight || byte_blocked)) {',
        to: '            if (!is_thumb && !is_prerender && this._inflight.size >= this._max_inflight) {',
        expect: '9.33',
    },
    {
        label: '字节闸门不再豁免空在途（单页超上限永远不派发）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '        return this._max_inflight_bytes > 0 && this._inflight.size > 0 &&',
        to: '        return this._max_inflight_bytes > 0 &&',
        expect: '9.48',
    },
    {
        label: '_drain 不再执行字节闸门（4K 两条在途 = 156MB）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: `            if (this._max_inflight_bytes > 0 && this._inflight.size > 0 &&
                this._byte_gate_blocked(item.est_bytes)) {`,
        to: `            if (false && this._inflight.size > 0 &&
                this._byte_gate_blocked(item.est_bytes)) {`,
        expect: '9.37',
    },
    {
        label: '在途位图完成后不释放字节额度（闸门永久卡死）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '        if (bytes) this._inflight_bytes = Math.max(0, this._inflight_bytes - bytes);',
        to: '        if (false) this._inflight_bytes = Math.max(0, this._inflight_bytes - bytes);',
        expect: '9.36b',
    },
    {
        label: '清空在途表时字节账本不归零（worker 崩溃一次就永久卡住闸门）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: `        // 在途表已清空：字节账本一并归零（否则一次 worker 崩溃就永久卡住字节闸门）
        this._inflight_bytes = 0;`,
        to: '        // 在途表已清空：字节账本一并归零（否则一次 worker 崩溃就永久卡住字节闸门）',
        expect: '9.47',
    },
    {
        // 合流取代在途请求时必须向 worker 发 cancel：否则旧请求继续栅格化，
        // 与新请求重复做同一份工作（9.50 数 cancel 次数）。
        label: '合流不向 worker 取消在途旧请求',
        file: 'src/modules/pdf/render-worker-host.js',
        from: `                    try { this._worker?.postMessage({ type: 'cancel', req: prev_id }); } catch (_) {}`,
        to: `                    void 0;`,
        expect: '9.50',
    },
    {
        // 旧请求必须当场按取消语义 reject（不等 worker 回复）：不拒绝时调用方
        // 永远挂着，9.1 的 settle 会超时。
        label: '合流不拒绝旧请求（调用方永久挂起）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: `                    old.reject(_cancelled_error());`,
        to: `                    void 0;`,
        expect: '9.1',
    },

    /* ── 空闲预载 ── */
    {
        label: '空闲预载不检查文档代次（回调执行前）',
        file: 'src/modules/pdf/reader/pages-render.js',
        from: '            // 文档已换（切标签/重开）：本回调排的是旧文档的号，直接作废。\n            if (this.page_manager !== pm) return;',
        to: '            // 文档已换（切标签/重开）：本回调排的是旧文档的号，直接作废。',
        expect: '10.2',
    },
    {
        label: '空闲预载不检查文档代次（await 之后）',
        file: 'src/modules/pdf/reader/pages-render.js',
        from: '                            if (this.is_open && this.page_manager === pm) {',
        to: '                            if (this.is_open) {',
        expect: '10.4',
    },

    /* ── 渲染线程内存账本 / 有界重启 ── */
    {
        label: '画布账本字节上限失效（pdf.js 临时画布可无限堆）',
        file: 'src/modules/pdf/render-worker.js',
        from: '            if (canvas_used + need > this.cap_bytes || total_used + need > this.cap_total_bytes) {',
        to: '            if (false) {',
        expect: '12.18',
    },
    {
        label: '临时画布条数上限失效（大量小画布绕开字节账本）',
        file: 'src/modules/pdf/render-worker.js',
        // F1（2026-12 卡死事故）后 admit_temp 是两段检查：名额满先回收孤儿
        // （reclaim_temp_orphans），回收后仍满才拒绝。变异必须同时覆盖两段：
        // 只破坏一段时另一段照样拒绝，守卫保持绿 → 变异会被 MISSED。
        from: `            if (this.temp_records.size >= this.temp_max) {
                // 名额满：先回收取消渲染泄漏的孤儿（见 WORKER_TEMP_ORPHAN_MIN_AGE_MS），
                // 回收后仍满才拒绝——否则快滑合流/抢占取消攒下的孤儿会让预渲染
                // 车道永久拒掉一切含图页面（与主线程宿主同一根因、同一修法）。
                this.reclaim_temp_orphans();
            }
            if (this.temp_records.size >= this.temp_max) {
                this.rejected++;
                throw _worker_memory_error('temp-count', bytes, this.total_bytes(), this.cap_bytes);
            }`,
        to: `            if (false) {
                this.reclaim_temp_orphans();
            }
            if (false) {
                this.rejected++;
                throw _worker_memory_error('temp-count', bytes, this.total_bytes(), this.cap_bytes);
            }`,
        expect: '12.16',
    },
    {
        label: '整页请求不做尺寸校验就分配画布',
        file: 'src/modules/pdf/render-worker.js',
        from: '        admit_page(width, height) {\n            this.check_size(width, height);',
        to: '        admit_page(width, height) {',
        expect: '12.33',
    },
    {
        label: '崩溃后永久禁用（不做有界重启）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '        if (crashes >= this._max_crashes_in_window) {',
        to: '        if (false) {',
        expect: '13.13',
    },
    {
        label: '崩溃后不设退避（立刻重建、崩溃-重启抖动）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '            this._restart_not_before = now + this._restart_backoff_ms * (2 ** (crashes - 1));',
        to: '            this._restart_not_before = 0;',
        expect: '13.9',
    },
    {
        label: '崩溃不着文档代号（在途 open 把文档钉成永久失败）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '        this._doc_generation += 1;',
        to: '        this._doc_generation += 0;',
        expect: '13.20',
    },
    {
        label: '字节闸门不再触发可见页抢占（可见页排在预渲染之后）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '            const byte_blocked = !is_thumb && !is_prerender && this._byte_gate_blocked(est_bytes);',
        to: '            const byte_blocked = false;',
        expect: '14.2',
    },
    {
        label: '解析页缓存不再按近邻窗口丢弃投机条目',
        file: 'src/modules/pdf/render-worker.js',
        from: '                    if (Math.abs(num - current_page_num) <= radius) continue;',
        to: '                    if (true) continue;',
        expect: '12.59',
    },
    {
        label: '响应发送失败后不补发等价错误（宿主请求永久悬着）',
        file: 'src/modules/pdf/render-worker.js',
        from: '            if (fallback) {',
        to: '            if (false) {',
        expect: '12.54',
    },
    {
        label: '发送失败的位图不释放（永久常驻位图内存）',
        file: 'src/modules/pdf/render-worker.js',
        from: '                    if (!sent) { try { bitmap.close(); } catch (_) {} }',
        to: '                    if (false) { try { bitmap.close(); } catch (_) {} }',
        expect: '12.56b',
    },
    {
        label: '全局兜底不再注册 error 监听',
        file: 'src/modules/pdf/render-worker.js',
        from: "self.addEventListener?.('error', (e) => {",
        to: "self.addEventListener?.('noop-error', (e) => {",
        expect: '12.74',
    },
    {
        label: '整页池上限放大到能常驻 8K 整页（投机保留）',
        file: 'src/modules/pdf/render-worker.js',
        from: '                    max_bytes: memory?.pool_max_bytes || 32 * 1024 * 1024,',
        to: '                    max_bytes: 512 * 1024 * 1024,',
        expect: '12.63',
    },

    /* ── 看门狗 / GPU 上下文丢失 / 迟到的 open ── */
    {
        label: '派发不挂渲染看门狗（永不回复的请求永久占用槽位与字节账本）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: "        this._arm_watchdog(p, 'render', this._render_timeout_ms);",
        to: '',
        expect: '15.3',
    },
    {
        label: '超时不向 worker 发 cancel',
        file: 'src/modules/pdf/render-worker-host.js',
        from: "        if (kind === 'render' && entry.reqId != null) {",
        to: '        if (false) {',
        expect: '15.5',
    },
    {
        label: '宽限期到期不拒绝调用方（请求永久悬着）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '        entry.reject(err);',
        to: '',
        expect: '15.3',
    },
    {
        label: '宽限期到期不重启无响应的线程',
        file: 'src/modules/pdf/render-worker-host.js',
        from: "        this._on_worker_down('watchdog: ' + kind + ' timeout');",
        to: '        void 0;',
        expect: '15.6',
    },
    {
        label: 'open 不挂看门狗（open 串行链可永久卡住）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: "        this._arm_watchdog(entry, 'open', this._open_timeout_ms);",
        to: '',
        expect: '15.10',
    },
    {
        label: 'measure 不挂看门狗（measure 车道永久悬着）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: "                    this._arm_watchdog(p, 'measure', this._render_timeout_ms);",
        to: '',
        expect: '15.27',
    },
    {
        label: 'measure 排队无上限（后台回填可无界堆积）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '            if (this._measure_queue.length >= this._measure_queue_max) {',
        to: '            if (false) {',
        expect: '15.49',
    },
    {
        label: '超时后 cancel 得到确认却被当成普通取消（页面永远停在占位）',
        file: 'src/modules/pdf/render-worker-host.js',
        from: '                    const err = p.timed_out && msg.cancelled',
        to: '                    const err = false && msg.cancelled',
        expect: '15.42',
    },
    {
        label: 'GPU 失败后不降 DPR 重试',
        file: 'src/modules/pdf/reader/render.js',
        from: '                                if (!gpu_retry_used && this._is_gpu_render_error(err)',
        to: '                                if (false && this._is_gpu_render_error(err)',
        expect: '15.33',
    },
    {
        label: 'GPU 失败对已有内容的页也重试（折腾画面）',
        file: 'src/modules/pdf/reader/render.js',
        from: '                                    && attempt_dpr > 0.5 && !(page_data.pdf_render_css_width > 0)) {',
        to: '                                    && attempt_dpr > 0.5) {',
        expect: '15.36',
    },
    {
        label: 'GPU 重试失败后仍按全分辨率回主线程',
        file: 'src/modules/pdf/reader/render.js',
        from: '                                target_dpr = Math.max(0.5, Math.min(target_dpr, attempt_dpr));',
        to: '                                target_dpr = target_dpr;',
        expect: '15.39',
    },
    {
        label: '上下文丢失不再分类为 gpu（当普通 other 处理）',
        file: 'src/modules/pdf/render-worker.js',
        from: '                    const gpu = !cancelled && !tooLarge && !memoryErr &&',
        to: '                    const gpu = false && !cancelled && !tooLarge && !memoryErr &&',
        expect: '12.80',
    },
    {
        label: 'close 后迟到的 open 仍安装文档（复活已关闭文档）',
        file: 'src/modules/pdf/render-worker.js',
        from: '                if (my_gen !== (self.__vp_doc_generation || 0)) {',
        to: '                if (false) {',
        expect: '12.84',
    },
    {
        label: '被取代的 open 不销毁刚打开的文档（泄漏）',
        file: 'src/modules/pdf/render-worker.js',
        from: '                    try { await opened_doc.destroy(); } catch (_) {}',
        to: '',
        expect: '12.85',
    },

    /* ── 密码 ── */
    {
        label: '错误缓存密码不再标记 incorrect',
        file: 'src/modules/pdf/pdf-password.js',
        from: '            const incorrect = !!(pwd && pwd.length);',
        to: '            const incorrect = false;',
        expect: '11.2',
    },
    {
        label: '成功后不更新会话密码缓存',
        file: 'src/modules/pdf/pdf-password.js',
        from: '            if (pwd) cache.set(opts.file_path, pwd);',
        to: '            if (false) cache.set(opts.file_path, pwd);',
        expect: '11.3',
    },

    /* ── 双渲染车道 ── */
    {
        label: 'worker 接受任意大的车道预算（不再夹回单 worker 上限）',
        file: 'src/modules/pdf/render-worker.js',
        from: '                return Math.min(cur, max, n);',
        to: '                return n;',
        expect: '16.3b',
    },
    {
        label: '预渲染被路由回显示车道',
        file: 'src/modules/pdf/render-lanes.js',
        from: '        const host = this._prefetch;\n        if (!host) {',
        to: '        const host = null;\n        if (!host) {',
        expect: '16.6',
    },
    {
        label: '预取派发不看显示车道需求',
        file: 'src/modules/pdf/render-lanes.js',
        // 显示需求由两道串联闸门拒绝（_prefetch_gate_idle 与 _prefetch_dispatch_allowed）：
        // 只拆一道另一道仍会挡住派发，探针抓不到。两条一起拆才证明这道判据真的在起作用。
        edits: [
            { from: '        if (this._display_busy()) return false;', to: '        if (false) return false;' },
            {
                from: 'return !this._throttled && !this._display_faulted && !this._display_busy();',
                to: 'return !this._throttled && !this._display_faulted;',
            },
        ],
        expect: '16.8',
    },
    {
        label: '字节路径也创建预取车道',
        file: 'src/modules/pdf/render-lanes.js',
        from: '        const url = pdfDoc?._vpPdfUrl;\n        return typeof url === \'string\' && /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\//.test(url);',
        to: '        return true;',
        expect: '16.10',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const orig = ORIG.get(m.file);
    if (orig == null) { fail++; console.log('FAIL  [' + m.label + '] 文件不在副本清单: ' + m.file); continue; }
    const edits = m.edits || [{ from: m.from, to: m.to }];
    let mutated = orig;
    let anchorErr = null;
    for (const e of edits) {
        const hits = mutated.split(e.from).length - 1;
        if (hits !== 1) { anchorErr = '锚点出现 ' + hits + ' 次（必须恰好 1 次）'; break; }
        mutated = mutated.replace(e.from, e.to);
    }
    if (anchorErr) { fail++; console.log('FAIL  [' + m.label + '] ' + anchorErr); continue; }
    if (mutated === orig) { fail++; console.log('FAIL  [' + m.label + '] 空操作变异'); continue; }
    const dst = path.join(tmpDir, m.file);
    fs.writeFileSync(dst, mutated, 'utf8');
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 120000 });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    fs.writeFileSync(dst, orig, 'utf8');
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else {
        fail++;
        console.log('FAIL  [' + m.label + '] 探针没抓到（预期 FAIL 标签含 ' + m.expect + '）');
        const tail = out.split('\n').filter(l => l.trim()).slice(-8);
        if (tail.length) console.log(tail.map(l => '        ' + l).join('\n'));
    }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
