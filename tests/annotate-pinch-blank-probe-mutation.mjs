/**
 * annotate-pinch-blank-probe-mutation.mjs —— 证明 annotate-pinch-blank-probe.mjs 的守卫能变红
 *
 * 做法：把「变异后的完整阅读器源码」写成临时文件，用 READER_SRC 指给被测
 * harness（_reader-source.mjs 的 read_reader_source_from_env）。仓库源码只读，
 * 变异只发生在 os.tmpdir() 里。
 *
 * 用法：node tests/annotate-pinch-blank-probe-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/annotate-pinch-blank-probe.mjs';
const ORIG = read_reader_source();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apbp-mut-'));
const srcFile = path.join(tmpDir, 'reader-src.js');

const M = [
    {
        label: '批注捏合收尾退回「只取消 150ms 定时器」（旧行为，不补跑）',
        expect: 'S2-BG 松手瞬间页 2 被标记可见',
        from: `            if (this.draw_mode === 'move') {
                this._dr_cancel_zoom_debounce();`,
        to: `            if (true) {
                this._dr_cancel_zoom_debounce();`,
    },
    {
        label: '收尾时不同步 overlay DPR',
        expect: 'S2-OVL 松手瞬间 overlay DPR 已按最终比例同步',
        from: `            // 缩放结束后按统一控制器重算 overlay DPR 再恢复显示
            this.batch_draw.overlay.sync_dpr_now(this.dr_scale || 1);`,
        to: `            // 缩放结束后按统一控制器重算 overlay DPR 再恢复显示`,
    },
    {
        label: '取消路径不同步 overlay DPR',
        expect: 'S4 取消后 overlay DPR 已同步到当前比例',
        from: `                // 与 _dr_finish_zooming 同一口径：只 show 不重算 DPR 会让覆盖层
                // 停在旧密度（取消路径同样刚经历过缩放，如 Ctrl+0 / 翻页强制重绘）。
                this.batch_draw.overlay.sync_dpr_now(this.dr_scale || 1);`,
        to: `                // 与 _dr_finish_zooming 同一口径：只 show 不重算 DPR 会让覆盖层
                // 停在旧密度（取消路径同样刚经历过缩放，如 Ctrl+0 / 翻页强制重绘）。`,
    },
    {
        label: '收尾时不做可见性补扫',
        expect: 'S2-BG 松手瞬间页 2 被标记可见',
        from: `        // 缩放结束后批量重绘可见页 + 更新 tile DPR
        this._check_page_visibility();`,
        to: `        // 缩放结束后批量重绘可见页 + 更新 tile DPR`,
    },
    {
        label: '收尾时不批量刷新可见页瓦片 DPR',
        expect: 'S2-TILE 松手瞬间可见页瓦片 DPR 被批量刷新',
        from: `        if (!this._dr_resize_in_progress?.()) {
            for (const i of this._pages_with_tiles) {
                const pd = this.page_manager.pages_list[i];
                if (pd && (pd.is_visible || this._is_page_near_active(i, this._tile_keep_distance))) {
                    pd.tile_renderer?.update_visible_tile_dpr(this.dr_scale, false, true);
                }
            }
        }`,
        to: ``,
    },
    {
        label: '收尾时不回贴手势期挂起的提交',
        expect: 'S5 松手后挂起提交已回贴（挂起表清空）',
        from: `        // 否则 _dr_commit_pending 守卫会挡住下方批量刷新）
        this._dr_flush_deferred_commits();`,
        to: `        // 否则 _dr_commit_pending 守卫会挡住下方批量刷新）`,
    },
    {
        label: '收尾时不释放 will-change',
        expect: 'S6 松手后 will-change 已释放',
        // 翻页动画进行中会刻意保留合成层（摘掉会让动画跳到终点），
        // 非动画期必须释放；这里删掉释放调用，S6 必须变红。
        from: `        if (this._dr_flip_anim_timer === null) this._dr_schedule_disable_smooth_transform();`,
        to: ``,
    },
    {
        label: '立即收尾不强制重测容器矩形（落点补扫用旧位移）',
        expect: 'S3 松手瞬间离场页恰好回收一次',
        from: `        // 与翻页动画结束 / overscroll 回弹补扫同一口径。
        this._dr_transform_changed = true;`,
        to: `        // 与翻页动画结束 / overscroll 回弹补扫同一口径。`,
    },
    {
        label: '关闭批注模式 40px 缩放启动距离',
        expect: 'S1 间距变化 8px（<40）：仍不缩放',
        from: `        pinch.scaleArmDistance = annotate ? PINCH_ANNOTATE_SCALE_ARM_PX : 0;`,
        to: `        pinch.scaleArmDistance = 0;`,
    },
    {
        label: '缩放中补扫退回全量扫描（运动中提前回收离场页）',
        expect: 'S3 手势期间离场页不被提前回收',
        from: `        this._check_page_visibility({ visible_only: this._dr_is_zooming });`,
        to: `        this._check_page_visibility();`,
    },
    {
        label: '收尾时不恢复 overlay 显示',
        expect: 'S2-OVL 松手瞬间 overlay 已恢复显示',
        from: `            // 缩放结束后按统一控制器重算 overlay DPR 再恢复显示
            this.batch_draw.overlay.sync_dpr_now(this.dr_scale || 1);
            this.batch_draw.overlay.show();`,
        to: `            // 缩放结束后按统一控制器重算 overlay DPR 再恢复显示
            this.batch_draw.overlay.sync_dpr_now(this.dr_scale || 1);`,
    },
    {
        label: '收尾时不清渲染暂停窗口',
        expect: 'S2-PAUSE 松手瞬间渲染暂停窗口已清零',
        from: `        // 立即收尾（捏合抬手）时它可能还剩 ~120ms，留着会挡住下面的真实升清。
        this._render_pause_until = 0;`,
        to: `        // 立即收尾（捏合抬手）时它可能还剩 ~120ms，留着会挡住下面的真实升清。`,
    },
    {
        label: '收尾不结束缩放态',
        expect: 'S2-PAUSE 松手瞬间渲染暂停窗口已清零',
        from: `    _dr_finish_zooming() {
        this._dr_is_zooming = false;`,
        to: `    _dr_finish_zooming() {`,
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
    else {
        fail++;
        console.log(`FAIL  [${m.label}] 没抓到（预期 ${m.expect}）`);
        console.log(out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 6).join('\n'));
    }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;
