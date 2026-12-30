// 断言 flip-render-window.mjs 的每条守卫都能被对应变异触发。
//
// 与仓库其它变异测试同一套路：把 src/ 整体复制到 os.tmpdir() 的隔离目录，
// 变异 / 运行 / 还原全部发生在那边，仓库源码自始至终只读（见 AGENTS.md
// 「变异测试的副作用」）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/flip-render-window.mjs';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frw-mut-'));
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
fs.cpSync('tests', path.join(tmpDir, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri', 'src'), { recursive: true });
fs.copyFileSync('src-tauri/src/lib.rs', path.join(tmpDir, 'src-tauri/src/lib.rs'));

const FW = 'src/modules/pdf/reader/flip-window.js';
const PR = 'src/modules/pdf/reader/pages-render.js';
const RD = 'src/modules/pdf/reader/render.js';
const MO = 'src/modules/pdf/reader/motion.js';
const NV = 'src/modules/pdf/reader/navigation.js';
const LANES = 'src/modules/pdf/render-lanes.js';
const DEV = 'src/modules/developer/developer-options.js';

const M = [
    {
        label: '主渲染恢复从 200ms 改成 150ms',
        expect: '停止 + 199ms 仍 stage 1',
        file: FW,
        from: 'export const FLIP_STAGE_MAIN_RESUME_MS = 200;',
        to: 'export const FLIP_STAGE_MAIN_RESUME_MS = 150;',
    },
    {
        label: '其余渲染恢复从 60000ms 改成 500ms',
        expect: '停止 + 59999ms 仍 stage 2',
        file: FW,
        from: 'export const FLIP_STAGE_OTHER_RESUME_MS = 60000;',
        to: 'export const FLIP_STAGE_OTHER_RESUME_MS = 500;',
    },
    {
        label: 'stage 3 不调用复位（窗口不复位到 stage 0）',
        expect: '预渲染恢复后窗口复位到 stage 0（只在此时重置）',
        file: FW,
        from: '                this._dr_flip_window_resume_other();\n                // 窗口复位只在预渲染重新启动（stage 3）这一刻发生：翻页期间\n                // 只不断退回 stage 1 续时，不提前复位。\n                this._dr_flip_window_reset();',
        to: '                this._dr_flip_window_resume_other();',
    },
    {
        label: '新翻页不清旧定时器（两轮窗口叠加）',
        expect: '旧的主渲染定时器已被清掉',
        file: FW,
        from: '        this._dr_flip_win_stage = 1;\n        this._dr_flip_window_clear_timers();',
        to: '        this._dr_flip_win_stage = 1;',
    },
    {
        label: '主渲染定时器丢视图代号守卫',
        expect: '迟到回调不敢推进新视图的阶段',
        file: FW,
        from: '            if (!this.is_open || this._dr_flip_win_gen !== (this._dr_view_generation || 0)) return;\n            if (this._dr_flip_win_stage !== 1) return;',
        to: '            if (this._dr_flip_win_stage !== 1) return;',
    },
    {
        label: '复位不清定时器',
        expect: '切标签：主渲染定时器被清',
        file: FW,
        from: '    _dr_flip_window_reset() {\n        this._dr_flip_window_clear_timers();\n        this._dr_flip_win_stage = 0;',
        to: '    _dr_flip_window_reset() {\n        this._dr_flip_win_stage = 0;',
    },
    {
        label: '主页面不再豁免 stage 1',
        expect: 'stage 1：只派发占位与主页面整页',
        file: FW,
        from: '        if (page_index === this.active_page_index || page_index === this._dr_flip_target) return false;\n',
        to: '',
    },
    {
        label: '预渲染入口不认开发者总开关',
        expect: '开关关闭：预渲染入口直接拒绝',
        file: FW,
        from: '            return !this._dr_flip_window_other_open() || !this._dr_prerender_switch_on();',
        to: '            return !this._dr_flip_window_other_open();',
    },
    {
        label: '60s 恢复段不续跑 idle 队列',
        expect: '运行时打开：续跑 idle 队列',
        file: FW,
        from: '        } else if (this._dr_flip_window_other_open()) {\n            this._check_page_visibility();\n            if (this._prerender_queue?.length > 0 && !this._is_prerendering) {\n                this._process_prerender_queue?.();\n            }\n        }',
        to: '        }'
    },
    {
        label: '渲染入口不接翻页窗口门控',
        expect: 'stage 1：只派发占位与主页面整页',
        file: RD,
        from: '        if (!is_placeholder && this._dr_flip_window_blocks_render?.(is_prerender, page_index) === true) {\n            return;\n        }\n',
        to: '',
    },
    {
        label: 'idle 队列入口不接总闸',
        expect: '开关关闭：idle 队列保持空',
        file: PR,
        from: '        // 预渲染总闸（开发者开关 / 翻页分级窗口 stage 3），见 flip-window.js。\n        if (this._prerender_allowed?.() === false) return;\n        // 缩放停靠中',
        to: '        // 缩放停靠中',
    },
    {
        label: '±10 预暖入口不接总闸',
        expect: '开关关闭：±10 预暖不排 rAF',
        file: PR,
        from: '        // 总闸：开发者开关关闭 / 翻页分级窗口未到 stage 3 时整段不派发。\n        if (this._prerender_nav_allowed?.() === false) return;\n',
        to: '',
    },
    {
        label: '紧急泵启动不接总闸',
        expect: '开关关闭：紧急泵不启动',
        file: PR,
        from: '        if (this._prerender_allowed?.() === false) return;\n        this._dr_prerender_pumping = true;',
        to: '        this._dr_prerender_pumping = true;',
    },
    {
        label: '_prerender_page 入口不接总闸',
        expect: '开关关闭：_prerender_page 零派发',
        file: PR,
        from: '        // 总闸（开发者开关 / 翻页分级窗口）：不进入任何预渲染状态机。\n        if (this._prerender_allowed?.() === false) return;\n',
        to: '',
    },
    {
        label: 'idle 队列消费不接总闸',
        expect: '开关关闭：idle 队列消费零派发',
        file: PR,
        from: '        if (this._prerender_allowed?.() === false) {\n            this._is_prerendering = false;\n            return;\n        }\n        if (this._prerender_queue.length === 0 || !this._prerender_enabled) {',
        to: '        if (this._prerender_queue.length === 0 || !this._prerender_enabled) {',
    },
    {
        label: 'stage 1 不放行占位',
        expect: 'stage 1：新进入视口的页立刻派发 0.5x 占位',
        file: PR,
        from: '            const wants_quick_preview = this._dr_renders_paused()\n                || this._dr_flip_window_active?.() === true\n                || this._dr_flip_target === page_index;',
        to: '            const wants_quick_preview = this._dr_renders_paused()\n                || this._dr_flip_target === page_index;',
    },
    {
        label: '翻页不开启分级窗口',
        expect: '翻页后进入 stage 1',
        file: NV,
        from: '        this._dr_flip_window_begin?.();\n',
        to: '',
    },
    {
        label: '手势接管/视图切换不复位窗口',
        expect: '切标签：窗口复位到 stage 0',
        file: MO,
        from: '        // 分级渲染窗口随动画一起作废：用户手势接管或视图切换后，窗口的\n        // 200ms / 1000ms 计时不再有意义（手势有自己的一套暂停-恢复）。\n        this._dr_flip_window_reset?.();\n',
        to: '',
    },
    {
        label: '预取车道派发不认总开关',
        expect: '开关关闭：预取车道零派发',
        file: LANES,
        from: '        if (!_prerender_switch_allows()) {\n            return _silent_reject(_lane_cancelled_error());\n        }\n        const host = this._prefetch;',
        to: '        const host = this._prefetch;',
    },
    {
        label: 'Rust 默认值把预渲染关掉',
        expect: 'Rust 默认 devPrerender = true',
        file: 'src-tauri/src/lib.rs',
        from: '        "devPrerender": true,',
        to: '        "devPrerender": false,',
    },
    {
        label: 'init.js 镜像退化成只认显式 true',
        expect: 'init.js 镜像',
        file: 'src/init.js',
        from: 'window.__devPrerenderNav = (settings.devPrerenderNav ?? _devPrerenderMaster) !== false;',
        to: 'window.__devPrerenderNav = (settings.devPrerenderNav ?? _devPrerenderMaster) === true;',
    },
    {
        label: 'main.js settings-changed 不同步镜像',
        expect: 'main.js settings-changed 同步镜像',
        file: 'src/main.js',
        from: 'window.__devPrerenderNav = (settings.devPrerenderNav ?? _devPrerenderMaster) !== false;',
        to: 'window.__devPrerenderNav = true;',
    },
    {
        label: '开发者面板回显退化成只认显式 true',
        expect: '开发者页回显兼容旧 devPrerender 默认开',
        file: DEV,
        from: 'devPrerenderNav: (s.devPrerenderNav ?? (s.devPrerender !== false)) !== false,',
        to: 'devPrerenderNav: (s.devPrerenderNav ?? (s.devPrerender !== false)) === true,',
    },
    {
        label: '语言包缺 prerender 文案',
        expect: '9 个语言包都有 prerender / prerenderHint',
        file: 'src/locales/zh-CN.json',
        from: '    "prerender": "预渲染（关闭以排查）",\n',
        to: '',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const p = path.join(tmpDir, m.file);
    const orig = fs.readFileSync(p, 'utf8');
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) {
        fail++;
        console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次');
        continue;
    }
    fs.writeFileSync(p, orig.replace(m.from, m.to), 'utf8');
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 120000 });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    fs.writeFileSync(p, orig, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
