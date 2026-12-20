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
        expect: '3.11',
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
        from: '            if (victim && victim.pm === this.page_manager) this._bitmap_l2_capture(idx, victim);',
        to: '            if (victim) this._bitmap_l2_capture(idx, victim);',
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
        from: '        const is_active_real = !is_prerender && !is_placeholder &&\n            page_data.is_visible && page_index === this.active_page_index;',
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
        label: '挂起字节上限把唯一一条也丢掉',
        file: 'src/modules/pdf/reader/render.js',
        from: '               (this._dr_deferred_commit_bytes() > max_bytes && this._deferred_commits.size > 1)) {',
        to: '               (this._dr_deferred_commit_bytes() > max_bytes)) {',
        expect: '6.7',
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
];

let pass = 0, fail = 0;
for (const m of M) {
    const orig = ORIG.get(m.file);
    if (orig == null) { fail++; console.log('FAIL  [' + m.label + '] 文件不在副本清单: ' + m.file); continue; }
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次（必须恰好 1 次）'); continue; }
    const mutated = orig.replace(m.from, m.to);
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
