/**
 * settings-update-i18n-probe-mutation.mjs
 *
 * 变异测试：逐条破坏探针守护的不变式，断言 `settings-update-i18n-probe.mjs` 变红。
 *
 * 与仓库里其它变异脚本同一约定：把 `src/`（以及需要时 `src-tauri/src/lib.rs`）
 * 复制到 `os.tmpdir()` 的隔离目录，patch / run / restore 全在那边发生，
 * 仓库源码自始至终只读（AGENTS.md：任何会改文件的测试都不要在真源码上写）。
 *
 * 每条变异必须满足：
 *   · 补丁锚点真实存在（锚点未命中 = 变异是空操作，直接报错）；
 *   · 补丁后语法仍合法（否则 harness 崩溃，看起来像「守卫触发」但其实没跑到断言）；
 *   · 探针退出码非 0，且失败行里出现 expect 指定的标签。
 *
 * 用法：node tests/settings-update-i18n-probe-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PROBE = path.join(ROOT, 'tests', 'settings-update-i18n-probe.mjs');

const RESOLVE = 'modules/update/update-resolve.js';
const AUTO = 'modules/update/auto-update.js';
const HOME = 'modules/update/home-update-entry.js';
const SETTINGS = 'modules/settings/settings.js';
const I18N = 'modules/i18n.js';
const BUILD_ID = 'modules/build-identity.js';
const MAIN = 'main.js';
const INIT = 'init.js';

let pass = 0, fail = 0;
function report(label, ok, detail) {
    if (ok) pass++; else fail++;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (detail ? '   ' + detail : ''));
}

function fresh_copy() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewpdf-sui-'));
    fs.cpSync(path.join(ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
    return dir;
}

function patch(file, pairs) {
    let body = fs.readFileSync(file, 'utf8');
    for (const [from, to] of pairs) {
        if (!body.includes(from)) throw new Error(`补丁锚点未命中 ${path.basename(file)}: ${JSON.stringify(from.slice(0, 80))}`);
        body = body.replace(from, to);
    }
    fs.writeFileSync(file, body);
}

function run(dir, rustLib) {
    const env = { ...process.env, VP_APP_SRC: path.join(dir, 'src') };
    if (rustLib) env.VP_RUST_LIB = rustLib;
    const r = spawnSync(process.execPath, [PROBE], { env, encoding: 'utf8', cwd: ROOT });
    const out = (r.stdout || '') + (r.stderr || '');
    const failed = [...out.matchAll(/^FAIL\s+(.*)$/gm)].map((m) => m[1].trim());
    return { code: r.status, failed, out };
}

/**
 * 每条变异：{ name, file, pairs, expect }。
 * `file` 在隔离的 src 副本里；`rust` 为 true 时改的是 lib.rs 副本。
 */
const MUTATIONS = [
    {
        name: '版本核心数字段退回 Number 比较（超过 2^53 的两个版本被判相等）',
        file: RESOLVE,
        pairs: [['    const c = compare_numeric_strings(va.core_raw[i], vb.core_raw[i]);', '    const c = 0;']],
        expect: 'A1 超长数字段按真实数值比较（core）',
    },
    {
        name: '预发布数字标识符退回 Number 比较',
        file: RESOLVE,
        pairs: [['  if (a_num && b_num) return compare_numeric_strings(na, nb);', '  if (a_num && b_num) return Number(na) - Number(nb);']],
        expect: 'A2 超长数字段按真实数值比较（预发布段）',
    },
    {
        name: '2xx 只要带 latest 就算 ok（无 tag 会被显示成「已是最新」）',
        file: RESOLVE,
        pairs: [['    return (typeof tag === \'string\' && tag.trim()) ? CHANNEL_PROBE_OK : CHANNEL_PROBE_ERROR;', '    return CHANNEL_PROBE_OK;']],
        expect: 'A14 2xx 但 latest 没有 tag',
    },
    {
        // 关掉开关后 autoDownload 也是派生值 false，所以「静默下载」这一半已由档位
        // 本身挡住；真正能观察到的后果是旧结论被发布给主页入口（D3 的 hasUpdate）。
        name: '检查途中关闭自动更新后仍发布旧结论',
        file: AUTO,
        pairs: [['            if (!enabled) return;\n', '\n']],
        expect: 'D3 检查途中关闭自动更新',
    },
    {
        name: '切通道后仍把旧通道结论当成当前结论发布',
        file: AUTO,
        pairs: [['            result = checkPending ? null : r;', '            result = r;']],
        expect: 'D5 切通道后旧通道结论不推给主页入口',
    },
    {
        name: '入口在检查途中被关闭后仍被在途结论点亮',
        file: HOME,
        pairs: [['            if (!enabled) return;\n', '\n']],
        expect: 'E1 检查途中关闭后，在途结论不能重新点亮 hasUpdate',
    },
    {
        name: '启动加载语言后不同步 <html lang>',
        file: I18N,
        pairs: [[
            '        if (typeof document !== \'undefined\' && document.documentElement && this._loaded_locale) {\n            document.documentElement.lang = this._loaded_locale;\n        }\n',
            '',
        ]],
        expect: 'G2 启动后 <html lang>',
    },
    {
        name: '原生 Sanitizer 路径不再过滤 href 协议',
        file: SETTINGS,
        pairs: [['            if (!settings_safe_update_href(a.getAttribute(\'href\'))) a.removeAttribute(\'href\');', '            void a;']],
        expect: 'H4 原生 Sanitizer 路径',
    },
    {
        name: '原生 Sanitizer 路径不再过滤 class 取值',
        file: SETTINGS,
        pairs: [[
            '            const keep = String(el.getAttribute(\'class\') || \'\').split(/\\s+/).filter(c => c === \'changelog-empty\');\n            if (keep.length) el.setAttribute(\'class\', keep.join(\' \'));\n            else el.removeAttribute(\'class\');',
            '            void el;',
        ]],
        expect: 'H6 原生路径',
    },
    {
        name: '非字符串 changelog 不先归一（渲染兜底再抛 TypeError）',
        file: SETTINGS,
        pairs: [['        const text = typeof md === \'string\' ? md : (md == null ? \'\' : String(md));', '        const text = md;']],
        expect: 'H10 非字符串 changelog 不抛错',
    },
    {
        name: '广播失败被当成保存失败（UI 谎报保存失败、快照不更新）',
        file: MAIN,
        pairs: [[
            '    } catch (error) {\n        console.error(\'广播设置变更失败:\', error);\n    }\n    return true;',
            '    } catch (error) {\n        console.error(\'广播设置变更失败:\', error);\n        return false;\n    }\n    return true;',
        ]],
        expect: 'I2 落盘成功但广播失败仍返回 true',
    },
    {
        name: '通道保存失败时不提示、不回显、仍按未保存的通道重查',
        file: SETTINGS,
        pairs: [[
            '            const saved = await settings_save_all_local({ updateChannel: channel });\n            if (!saved) {',
            '            const saved = await settings_save_all_local({ updateChannel: channel });\n            if (false) {',
        ]],
        expect: 'I14 通道保存失败',
    },
    {
        name: '检查失败被缓存成已有结论（更新页再也没有重试入口）',
        file: SETTINGS,
        pairs: [[
            '            _updateChecked = false;\n            _updateResult = null;\n            _upd.status.replaceChildren();',
            '            _updateChecked = true;\n            _updateResult = null;\n            _upd.status.replaceChildren();',
        ]],
        expect: 'I22 检查失败不被缓存成已有结论',
    },
    {
        name: 'get_version_override 返回内部对象（调用方一改就污染状态）',
        file: BUILD_ID,
        pairs: [['  return _override ? { ..._override } : null;', '  return _override;']],
        expect: 'F9 get_version_override 返回副本',
    },
    {
        name: '启动回放漏掉帧率模式（开关只落盘、永不生效）',
        file: INIT,
        pairs: [[
            "            if (['low', 'adaptive', 'high'].includes(settings.frameRateMode)) {\n                window.DRAW_CONFIG.frameRateMode = settings.frameRateMode;\n            }\n",
            '',
        ]],
        expect: 'R1 启动回放帧率模式',
    },
    {
        name: '被替换的确认框直接移除（旧 await 永久悬挂）',
        file: SETTINGS,
        pairs: [[
            '                existing._vp_settle?.(false);\n                existing.remove();',
            '                existing.remove();',
        ]],
        expect: 'I2b 被替换的确认框结算为 false',
    },
    {
        name: 'Rust defaults 少登记一个键（默认值与类型校验一起失效）',
        rust: true,
        pairs: [['        "updateChannel": "stable",', '        "updateChannelRenamed": "stable",']],
        expect: 'J1 Rust defaults 登记 updateChannel',
    },
    {
        name: '旧自动更新键迁移后没有删除（两个事实来源并存）',
        rust: true,
        pairs: [['        m.remove("autoCheckUpdate");', '        /* kept */']],
        expect: 'J3b 旧的自动更新开关迁移为档位并删除旧键',
    },
];

for (const m of MUTATIONS) {
    const dir = fresh_copy();
    let rustLib = null;
    try {
        if (m.rust) {
            rustLib = path.join(dir, 'lib.rs');
            fs.copyFileSync(path.join(ROOT, 'src-tauri', 'src', 'lib.rs'), rustLib);
            patch(rustLib, m.pairs);
        } else {
            patch(path.join(dir, 'src', m.file), m.pairs);
        }
        const r = run(dir, rustLib);
        const hit = r.code !== 0 && r.failed.some((l) => l.includes(m.expect));
        report('变异被抓到：' + m.name, hit,
            hit ? '' : `exit=${r.code} 未出现预期失败「${m.expect}」；FAIL 行=${JSON.stringify(r.failed.slice(0, 5))}`);
    } catch (e) {
        report('变异被抓到：' + m.name, false, '变异本身无效：' + e.message);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

console.log('\n==================== 汇总 ====================');
console.log('  PASS ' + pass + '   FAIL ' + fail);
if (fail > 0) process.exitCode = 1;
