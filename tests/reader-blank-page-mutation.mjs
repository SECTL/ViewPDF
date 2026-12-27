/**
 * reader-blank-page-mutation.mjs —— 证明 reader-blank-page.mjs 的每条守卫都能变红
 *
 * 做法：把「变异后的完整阅读器源码」写成临时文件，用 READER_SRC 指给被测
 * harness（_reader-source.mjs 的 read_reader_source_from_env）。仓库源码只读。
 *
 * 用法：node tests/reader-blank-page-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/reader-blank-page.mjs';
const ORIG = read_reader_source();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbp-mut-'));
const srcFile = path.join(tmpDir, 'reader-src.js');

const M = [
    {
        label: '年轻渲染也被 force 掐死',
        expect: '年轻渲染不被再次掐死',
        from: `                        && age > 3000;`,
        to: `                        ;`,
    },
    {
        label: 'force 没有节流（慢页永远画不完）',
        expect: '3 秒内不重复 force',
        from: `                    if (pd._dr_blank_force_at && now - pd._dr_blank_force_at < 3000) {`,
        to: `                    if (false) {`,
    },
    {
        label: '空白兜底没有次数上限（可能空转）',
        expect: '超过 3 次不再武装',
        // 2026-12-27：B2 增加升级期豁免（strikes≥1 不再受 rearm 上限约束），
        // 锚点随源码同步更新；变异语义不变（上限整体移除）。
        from: `        if ((pd._dr_blank_rearm || 0) >= 3 && !(pd._dr_blank_strikes > 0)) return false;`,
        to: `        if (false) return false;`,
    },
    {
        label: '虚拟化 stale 时只重读旧缓存',
        expect: '虚拟化 stale：调用计算',
        from: `        if (this._dom_virtualize()) {
            this._compute_page_layout();
            this._apply_page_positions();
        } else {
            this._batch_read_page_positions();
        }`,
        to: `        this._batch_read_page_positions();`,
    },
    {
        label: '运动中也重算页位置',
        expect: '运动中：延后不重算',
        from: `        if ((this._dr_motion_active?.() === true || this._dr_is_zooming === true) &&
            this._page_positions.tops?.length === this.page_manager.pages_list.length) {`,
        to: `        if (false &&
            this._page_positions.tops?.length === this.page_manager.pages_list.length) {`,
    },
    {
        label: '卡死的承诺永远只等不接管',
        expect: '第二轮接管卡死的承诺',
        from: `const stuck = round >= 1 && !!pd.pdf_render_promise`,
        to: `const stuck = round >= 9 && !!pd.pdf_render_promise`,
    },
    {
        label: '运动中照常补扫（白栅格化）',
        expect: '运动中不补扫',
        from: `            if (this._dr_motion_active?.() === true || this._dr_resize_in_progress?.() === true) {`,
        to: `            if (false) {`,
    },
    {
        label: '补扫不用 force（被参数守卫挡回）',
        expect: '补扫用 force',
        from: `                this._render_pdf_page_direct(pd.index, true);`,
        to: `                this._render_pdf_page_direct(pd.index, false);`,
    },
    {
        label: '翻页不发低清占位（等整页画完）',
        expect: '占位渲染带 is_placeholder',
        from: `            const wants_quick_preview = this._dr_renders_paused()
                || this._dr_flip_window_active?.() === true
                || this._dr_flip_target === page_index;`,
        to: `            const wants_quick_preview = this._dr_renders_paused();`,
    },
    {
        label: '可见页优先级反过来（最远的先渲染）',
        expect: '按距当前页由近到远排序',
        from: `return pages.slice().sort((a, b) => Math.abs(a - center) - Math.abs(b - center));`,
        to: `return pages.slice().sort((a, b) => Math.abs(b - center) - Math.abs(a - center));`,
    },
    {
        label: 'resize 期间不再暂停渲染',
        expect: 'resize 进行中暂停渲染',
        from: `            || this._dr_resize_in_progress?.() === true`,
        to: `            || false`,
    },
    {
        label: 'vis_key 早退退回「只看参数」',
        expect: '空白可见页必须重新驱动渲染',
        from: `            if (was_visible && key !== null && page_data._vis_key === key &&
                (has_content || page_data.pdf_render_promise ||
                 this._dr_has_pending_commit(page_index) || paused_with_content)) return;`,
        to: `            if (was_visible && key !== null && page_data._vis_key === key) return;`,
    },
    {
        label: '早退忽略在途承诺',
        expect: '在途页不重复渲染',
        from: `                (has_content || page_data.pdf_render_promise ||
                 this._dr_has_pending_commit(page_index) || paused_with_content)) return;`,
        to: `                (has_content ||
                 this._dr_has_pending_commit(page_index) || paused_with_content)) return;`,
    },
    {
        label: '早退忽略挂起提交',
        expect: '挂起提交的页不重复渲染',
        from: `                (has_content || page_data.pdf_render_promise ||
                 this._dr_has_pending_commit(page_index) || paused_with_content)) return;`,
        to: `                (has_content || page_data.pdf_render_promise || paused_with_content)) return;`,
    },
    {
        label: '内容判定忽略密度（0.5x 占位被当成达标）',
        expect: '0.5x 占位必须继续升清',
        from: `            const has_content = this._dr_page_has_display_content(page_data) &&
                page_data.pdf_render_css_width > 0 &&
                (page_data.pdf_render_dpr || 0) >= want.target_dpr - 0.001;`,
        to: `            const has_content = this._dr_page_has_display_content(page_data) &&
                page_data.pdf_render_css_width > 0;`,
    },
    {
        label: '留档守卫退回「比较已清零的参数」',
        expect: '离场留档入缓存',
        from: `            if (!pd_after || pd_after !== it.page_data || pd_after.pdf_render_seq !== it.seq) {`,
        to: `            if (!pd_after || pd_after !== it.page_data || pd_after.pdf_render_css_width !== it.css_w || pd_after.pdf_render_dpr !== it.dpr) {`,
    },
    {
        label: '留档不校验文档代次',
        expect: '跨文档快照不得入缓存',
        from: `            const pd_after = this.page_manager === it.pm ? it.pm?.pages_list?.[it.page_index] : null;`,
        to: `            const pd_after = it.pm?.pages_list?.[it.page_index];`,
    },
    {
        label: '翻页动画期照常回收',
        expect: '动画中不回收起点可见页',
        from: `        const prev_visible = this._dr_prev_visible;
        if (this._dr_scan_visible_only || this._dr_flip_anim_timer !== null) {`,
        to: `        const prev_visible = this._dr_prev_visible;
        if (false) {`,
    },
    {
        label: '画布池漏记账',
        expect: '池字节 = 逐块求和',
        from: `        this._display_canvas_pool.push(c);
        this._display_canvas_pool_bytes += bytes;`,
        to: `        this._display_canvas_pool.push(c);`,
    },
    {
        label: '缓存驱逐不保护可见页',
        expect: '可见页条目保留',
        from: `            if (pd?.is_visible || idx === this.active_page_index) continue;`,
        to: `            if (false) continue;`,
    },
    {
        label: '闸门不校验代号（迟到释放误开新持有者）',
        expect: '迟到释放不影响新持有者',
        from: `        if (!gate || gen !== gate.gen) return;   // reset 之前持有者的迟到释放：作废`,
        to: `        if (!gate) return;   // mutated`,
    },
    {
        label: '位图精确命中不校验文档代次',
        expect: '切到新文档后精确命中作废',
        from: `        if (!e || e.pm !== this.page_manager || e.css_w !== css_w || e.dpr !== dpr) return null;`,
        to: `        if (!e || e.css_w !== css_w || e.dpr !== dpr) return null;`,
    },
    {
        label: '位图宽松命中不校验文档代次',
        expect: '切到新文档后宽松命中作废',
        from: `        if (!e || e.pm !== this.page_manager || e.css_w !== css_w || e.dpr < min_dpr) return null;`,
        to: `        if (!e || e.css_w !== css_w || e.dpr < min_dpr) return null;`,
    },
    {
        label: '挂起提交丢弃不校验归属',
        expect: '跨文档挂起提交不入缓存',
        from: `        if (this.page_manager?.pages_list?.[page_index] === job.page_data) {
            this._dr_discard_commit_job(job);
        } else {
            this._dr_drop_commit_job(job);
        }`,
        to: `        this._dr_discard_commit_job(job);`,
    },
    {
        label: '本文档的挂起提交被当成跨文档释放',
        expect: '当前文档挂起提交入缓存',
        from: `        if (this.page_manager?.pages_list?.[page_index] === job.page_data) {
            this._dr_discard_commit_job(job);
        } else {
            this._dr_drop_commit_job(job);
        }`,
        to: `        this._dr_drop_commit_job(job);`,
    },
    {
        label: '标签切走时不清 PDFPage 缓存',
        expect: '切换后 PDFPage 命中作废',
        from: `        this._pdf_page_cache?.clear();`,
        to: `        // mutated`,
    },
    {
        label: '闸门放行后不复查页面是否已可见',
        expect: '等闸门期间变可见：不再预渲染',
        from: `            if (page_data.is_visible || page_data.pdf_render_promise) return;`,
        to: `            if (false) return;`,
    },
    {
        label: '闸门放行后不复查在途承诺',
        expect: '等闸门期间已有在途承诺：不再预渲染',
        from: `            if (page_data.is_visible || page_data.pdf_render_promise) return;`,
        to: `            if (page_data.is_visible) return;`,
    },
    {
        label: '闸门放行后不复查已达标',
        expect: '等闸门期间已达标：不再预渲染',
        from: `            if (this._prerender_already_adequate(page_index, page_data)) return;`,
        to: `            if (false) return;`,
    },
    {
        label: '闸门放行后不复查虚拟化',
        expect: '等闸门期间被虚拟化：不再预渲染',
        from: `            if (page_data.is_virtualized || !page_data.page_element) return;`,
        to: `            if (false) return;`,
    },
    {
        label: '闸门放行后不复查挂载窗口',
        expect: '等闸门期间滚出挂载窗口：不再预渲染',
        from: `            if (this._dom_virtualize() && !this._in_mount_window(page_index)) return;`,
        to: `            if (false) return;`,
    },
    {
        label: '槽位等待没有逃生上限（整屏空白）',
        expect: '槽位长时间不释放：放行本页渲染',
        from: `                if (now_wait - slot_wait_start >= _SLOT_WAIT_MAX_MS &&
                    now_wait - (this._render_slot_escape_at || 0) >= _SLOT_WAIT_MAX_MS) {`,
        to: `                if (false) {`,
    },
    {
        label: '逃生不限制频率（等待者集体冲出）',
        expect: '同一窗口内只放行一个',
        from: `                if (now_wait - slot_wait_start >= _SLOT_WAIT_MAX_MS &&
                    now_wait - (this._render_slot_escape_at || 0) >= _SLOT_WAIT_MAX_MS) {`,
        to: `                if (now_wait - slot_wait_start >= _SLOT_WAIT_MAX_MS) {`,
    },
    {
        label: '同一页强制重渲没有上限（真机刷屏）',
        expect: '同一页反复强制重渲有上限',
        from: `                    if (strikes > 5) {`,
        to: `                    if (false) {`,
    },
    {
        label: '参数变化后不重置强制次数',
        expect: '参数变化后重新允许',
        from: `                    if (pd._dr_blank_strike_key !== pd._vis_key) {`,
        to: `                    if (false) {`,
    },
    {
        label: '早退判据退回「画布存在即可」',
        expect: '0x0 画布不算有内容（不得早退）',
        from: `            const has_content = this._dr_page_has_display_content(page_data) &&`,
        to: `            const has_content = (!!page_data.pdf_canvas || page_data._dr_bmp_active === true) &&
                page_data._dr_canvas_painted !== false &&`,
    },
    {
        label: '有界等待没有超时（承诺永不落地）',
        expect: '永不落地的请求最终被放弃',
        // timeout 仍被创建（超时定时器照旧注册），只是不再参与竞速。
        // 必须把它的 reject 接住：孤儿 timeout 的拒绝会在 Node 里升级成
        // 进程级 uncaught（RenderTimeoutError），harness 当场崩溃、后续断言
        // 全部不执行。接住之后变异仍被 '永不落地的请求最终被放弃' 抓住。
        from: `        return Promise.race([promise, timeout]).finally(() => {`,
        to: `        timeout.catch(() => {});
        return promise.finally(() => {`,
    },
    {
        label: '阶段标记不收尾',
        expect: '阶段标记收尾',
        from: `            page_data._dr_render_stage = 'done';`,
        to: `            // mutated`,
    },
    {
        label: '并集每帧重新分配（O(n) 复制）',
        expect: '并集原地合并（不重复分配）',
        from: `            if (!prev_visible) {
                this._dr_prev_visible = cur_visible;
            } else {
                for (const i of cur_visible) prev_visible.add(i);
            }`,
        to: `            this._dr_prev_visible = prev_visible
                ? new Set([...prev_visible, ...cur_visible])
                : cur_visible;`,
    },
    {
        label: '在途无快照也 force（每帧取消一次）',
        expect: '在途但快照缺失时不 force',
        from: `                : page_data.pdf_render_promise
                    ? false`,
        to: `                : false
                    ? false`,
    },
    {
        label: '强制次数用尽后永久停手（不再自愈）',
        expect: '30 秒后软接管再试一次',
        // 2026-12 F2：软接管间隔改为指数退避（soft_every = min(soft_next||30000, 300000)）。
        // 2026-12-27：锚点改为派发调用本身——B1「到点复查定时器」给软接管加了
        // 第二条 re-arm 路径，杀整个「到点」条件会让复查路径在测试桩的立即排干
        // 语义下空转（挂起到超时、断言不执行）；杀派发调用仍忠实代表「软接管
        // 永不发起」（到点分支照常更新 soft_at，只是不再发起渲染），且有界。
        from: `                            this._render_pdf_page_direct(pd.index, false);`,
        to: `                            // mutated`,
    },
    // ────────── 2026-12-27 现场死循环守卫（DeepSeek_V4.pdf 页 31） ──────────
    {
        label: '复位不看成图（空提交绕过升级）',
        expect: '空提交不复位 strikes',
        // 锚点带 2D 分支尾部（if (cacheable && src_w > 0)）与零拷贝分支的同构守卫块区分。
        from: `            if (this._dr_page_has_display_content(page_data)) {
                page_data._dr_blank_force_at = 0;
                page_data._dr_blank_strikes = 0;
                page_data._dr_blank_strike_key = null;
                page_data._dr_blank_soft_at = 0;
                page_data._dr_blank_soft_next = 0;
            }

            if (cacheable && src_w > 0) {`,
        to: `            page_data._dr_blank_force_at = 0;
            page_data._dr_blank_strikes = 0;
            page_data._dr_blank_strike_key = null;
            page_data._dr_blank_soft_at = 0;
            page_data._dr_blank_soft_next = 0;

            if (cacheable && src_w > 0) {`,
    },
    {
        label: '零尺寸位图被当成成功提交',
        expect: '零尺寸位图提交被拒',
        from: `        if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap &&
            !(source.width > 0 && source.height > 0)) return false;`,
        to: `        if (false) return false;`,
    },
    {
        label: '升级期 rearm 豁免不豁免（驱动饿死）',
        expect: '升级期豁免：rearm 上限不再拦截',
        from: `        if ((pd._dr_blank_rearm || 0) >= 3 && !(pd._dr_blank_strikes > 0)) return false;`,
        to: `        if ((pd._dr_blank_rearm || 0) >= 3) return false;`,
    },
    {
        label: '软接管到点不自排程（静置节奏断裂）',
        expect: '未到点：复查定时器已排程',
        from: `                        } else if (pd._dr_blank_soft_check == null) {`,
        to: `                        } else if (false) {`,
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const hits = ORIG.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log(`FAIL  [${m.label}] 锚点出现 ${hits} 次（必须恰好 1 次）`); continue; }
    const mutated = ORIG.replace(m.from, m.to);
    if (mutated === ORIG) { fail++; console.log(`FAIL  [${m.label}] 空操作变异`); continue; }
    fs.writeFileSync(srcFile, mutated, 'utf8');
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], {
            cwd: process.cwd(), encoding: 'utf8', timeout: 120000,
            env: { ...process.env, READER_SRC: srcFile },
        });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log(`FAIL  [${m.label}] 没抓到（预期 ${m.expect}）`); }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;
