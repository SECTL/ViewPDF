/**
 * worker-module-graph.mjs — 执行型探针：从阅读器的 worker 宿主入口出发，递归解析
 * 整条模块图，断言每个说明符都能在仓库里解析到真实文件。
 *
 * 为什么需要它：`SyntaxError: Unexpected token '<'` 出现在 `import('./…')` 的
 * catch 里，含义是「模块图里某个请求返回了 HTML（404 兜底页）而不是 JS」。
 * 静态正则守卫看不见这种断裂——路径本身写得像个正常相对路径，只是相对错了目录
 * （document_reader.js 拆分成 reader/ 子目录时真机踩过：`./render-worker-host.js`
 * 从 `pdf/reader/` 解析，实际文件在 `pdf/`），或者大小写在大小写不敏感的文件系统上
 * “存在”但打包/服务器上 404。
 *
 * 本探针逐段按磁盘目录列表做**区分大小写**的解析（fs.existsSync 在 Windows 上
 * 大小写不敏感，证明不了任何事），并检查：
 *   1. 相对说明符 → 真实文件（非目录、非 HTML、扩展名 .js/.mjs）
 *   2. `new Worker(...)` 的地址必须是 `new URL('<相对路径>', import.meta.url)`
 *      （字符串路径相对页面而非模块，页面入口一变就 404）
 *   3. 所有 `new URL('…', import.meta.url)` 资源（pdf.worker / wasm / cmaps /
 *      standard_fonts / iccs）目标存在
 *   4. 入口链确实接到两个宿主与两个 worker 入口（删掉 import 行也会被抓）
 *   5. 每个走到的模块都能被 `node --input-type=module --check` 解析
 *
 * 用法：node tests/worker-module-graph.mjs [仓库根目录]
 * 退出码非 0 表示失败；每条失败以 `FAIL [标签]` 开头供变异测试匹配。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(HERE, '..'));
const PDF_DIR = path.join(ROOT, 'src', 'modules', 'pdf');
const RENDER_HOSTS = path.join(PDF_DIR, 'reader', 'render-hosts.js');

// pdf.js 的两个 vendored 大包：只断言存在，不递归进它们的内部说明符。
const VENDORED = new Set(['pdf.min.mjs', 'pdf.worker.min.mjs']);

const failures = [];
const fail = (label, detail) => failures.push(`FAIL [${label}] ${detail}`);
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');
const read = (p) => fs.readFileSync(p, 'utf8');

/**
 * 逐段解析路径，区分大小写。
 * @returns {{kind:'file'|'dir'|'other'|'missing'|'case-mismatch', actual?:string, at?:string}}
 */
function exact_stat(abs) {
    const parsed = path.parse(abs);
    let cur = parsed.root;
    const segs = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
    for (const seg of segs) {
        let entries;
        try { entries = fs.readdirSync(cur); } catch { return { kind: 'missing' }; }
        if (entries.includes(seg)) { cur = path.join(cur, seg); continue; }
        // 大小写不敏感文件系统（Windows/macOS）上 existsSync 会成功，但服务器/打包
        // 环境（Linux、Zip、URL 路由）区分大小写，必须在这里就判红。
        const ci = entries.find(e => e.toLowerCase() === seg.toLowerCase());
        if (ci) return { kind: 'case-mismatch', actual: ci, at: cur };
        return { kind: 'missing' };
    }
    try {
        const st = fs.lstatSync(cur);
        if (st.isDirectory()) return { kind: 'dir' };
        if (st.isFile()) return { kind: 'file' };
        return { kind: 'other' };
    } catch { return { kind: 'missing' }; }
}

/**
 * 去掉 // 与 /* *\/ 注释，保留字符串字面量。后续所有扫描都在去注释文本上做：
 * 说明性注释会逐字写出它警告的标识符/说明符，直接扫描原文会让守卫被注释喂饱。
 */
function strip_comments(src) {
    let out = '';
    let i = 0;
    let state = null; // null | 'sq' | 'dq' | 'tpl' | 'line' | 'block'
    while (i < src.length) {
        const c = src[i], n = src[i + 1];
        if (state === null) {
            if (c === '/' && n === '/') { state = 'line'; out += '  '; i += 2; continue; }
            if (c === '/' && n === '*') { state = 'block'; out += '  '; i += 2; continue; }
            if (c === "'") state = 'sq';
            else if (c === '"') state = 'dq';
            else if (c === '`') state = 'tpl';
            out += c; i++; continue;
        }
        if (state === 'line') { if (c === '\n') { state = null; out += c; } else out += ' '; i++; continue; }
        if (state === 'block') {
            if (c === '*' && n === '/') { state = null; out += '  '; i += 2; }
            else { out += (c === '\n' ? '\n' : ' '); i++; }
            continue;
        }
        // 字符串状态：原样保留（含转义）
        out += c;
        if (c === '\\') { out += src[i + 1] ?? ''; i += 2; continue; }
        if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) state = null;
        i++;
    }
    return out;
}

/** 从 `(` 处切出实参列表（顶层逗号分隔，尊重嵌套括号与字符串）。 */
function call_args(src, open_idx) {
    const args = [];
    let depth = 0;
    let start = open_idx + 1;
    let state = null;
    for (let i = open_idx; i < src.length; i++) {
        const c = src[i];
        if (state) {
            if (c === '\\') { i++; continue; }
            if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) state = null;
            continue;
        }
        if (c === "'") { state = 'sq'; continue; }
        if (c === '"') { state = 'dq'; continue; }
        if (c === '`') { state = 'tpl'; continue; }
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') {
            depth--;
            if (depth === 0) { args.push(src.slice(start, i).trim()); return args; }
        } else if (c === ',' && depth === 1) {
            args.push(src.slice(start, i).trim());
            start = i + 1;
        }
    }
    return null;
}

/** 收集 `new X(` 调用的实参列表。 */
function scan_new_calls(src, name) {
    const out = [];
    const re = new RegExp('\\bnew\\s+' + name + '\\s*\\(', 'g');
    let m;
    while ((m = re.exec(src))) {
        const open = m.index + m[0].length - 1;
        const args = call_args(src, open);
        if (args && args.length) out.push(args);
    }
    return out;
}

/** 静态 import/export-from + 动态 import() 的说明符。输入必须已去注释。 */
function scan_specifiers(src) {
    const s = src.replace(/\bimport\.meta\b/g, 'import_meta');
    const specs = [];
    // 动态：import('x')
    for (const m of s.matchAll(/\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g)) specs.push(m[2]);
    // 非字面量动态 import 无法静态核验（模板串拼接），直接判红。
    if (/\bimport\s*\(\s*(?!['"])/.test(s.replace(/\bimport_meta\b/g, ''))) {
        fail('dynamic-import-nonliteral', '存在非字面量 import(...)，模块图无法静态核验');
    }
    // 静态：import 'x' / import … from 'x' / export … from 'x'
    for (const m of s.matchAll(/(?:^|[;}\n])\s*(?:import|export)\s+(?!\()(?:[^;'"]*?\bfrom\s*)?['"]([^'"]+)['"]/g)) {
        specs.push(m[1]);
    }
    return [...new Set(specs)];
}

const visited = new Set();
const queue = [RENDER_HOSTS];
const worker_entries = new Set();
let url_count = 0, syntax_count = 0;

function enqueue_module(abs) {
    if (!visited.has(abs)) queue.push(abs);
}

function check_target(file, spec, missing_label) {
    const abs = path.resolve(path.dirname(file), spec);
    const st = exact_stat(abs);
    const wants_dir = spec.endsWith('/');
    if (st.kind === 'missing') { fail(missing_label, `${rel(file)} -> ${spec} 不存在（${rel(abs)}）`); return null; }
    if (st.kind === 'case-mismatch') {
        fail('case-mismatch', `${rel(file)} -> ${spec} 大小写与磁盘不一致（磁盘上是 ${st.actual}）`);
        return null;
    }
    if (wants_dir) {
        if (st.kind !== 'dir') fail('not-a-dir', `${rel(file)} -> ${spec} 期望目录，实际是 ${st.kind}`);
        return abs;
    }
    if (st.kind !== 'file') { fail('not-a-file', `${rel(file)} -> ${spec} 不是文件（${st.kind}）`); return null; }
    return abs;
}

while (queue.length) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);

    const src = read(file);
    const stripped = strip_comments(src);

    // ---- 模块说明符 ----
    for (const spec of scan_specifiers(stripped)) {
        if (!spec.startsWith('.')) {
            fail('bare-specifier', `${rel(file)} -> ${spec} 不是相对说明符（浏览器直接加载，无裸说明符解析）`);
            continue;
        }
        const abs = check_target(file, spec, 'missing-module');
        if (!abs) continue;
        if (!/\.(m?js)$/.test(spec)) {
            fail('not-js', `${rel(file)} -> ${spec} 不是 .js/.mjs 模块`);
            continue;
        }
        const content = read(abs);
        if (/^\s*</.test(content) || /^\s*<!doctype/i.test(content)) {
            fail('html-module', `${rel(file)} -> ${spec} 内容是 HTML（404 兜底页），不是 JS`);
            continue;
        }
        if (!VENDORED.has(path.basename(abs))) enqueue_module(abs);
    }

    // ---- new Worker(...) ----
    for (const args of scan_new_calls(stripped, 'Worker')) {
        const arg = args[0];
        const m = arg.match(/^new\s+URL\(\s*(['"])([^'"]+)\1\s*,\s*(.+?)\s*\)$/s);
        if (!m || m[3] !== 'import.meta.url') {
            fail('worker-not-url', `${rel(file)}: new Worker(${arg.slice(0, 80)}) 必须用 new URL('<相对路径>', import.meta.url) 创建`);
            continue;
        }
        const abs = check_target(file, m[2], 'worker-url-target');
        if (abs) { worker_entries.add(abs); enqueue_module(abs); }
    }

    // ---- new URL('…', import.meta.url) 资源 ----
    for (const args of scan_new_calls(stripped, 'URL')) {
        const m = args[0]?.match(/^(['"])([^'"]+)\1$/s);
        if (!m || args[1] !== 'import.meta.url') continue;
        url_count++;
        check_target(file, m[2], 'resource-url-target');
    }

    // ---- 语法 ----
    if (!VENDORED.has(path.basename(file))) {
        const r = spawnSync(process.execPath, ['--input-type=module', '--check'], {
            input: src, encoding: 'utf8', timeout: 30000,
        });
        syntax_count++;
        if (r.status !== 0) {
            fail('syntax-error', `${rel(file)}: ${((r.stderr || '').split('\n').find(l => l.trim()) || 'node --check 失败').trim()}`);
        }
    }
}

// ---- 入口链断言（删掉 import 行/workerSrc 行也会被抓） ----
const rh = strip_comments(read(RENDER_HOSTS));
if (!/import\(\s*['"]\.\.\/render-worker-host\.js['"]\s*\)/.test(rh)) {
    fail('host-chain', `${rel(RENDER_HOSTS)} 未接到 ../render-worker-host.js`);
}
if (!/import\(\s*['"]\.\.\/maintenance-worker-host\.js['"]\s*\)/.test(rh)) {
    fail('host-chain', `${rel(RENDER_HOSTS)} 未接到 ../maintenance-worker-host.js`);
}
for (const name of ['render-worker.js', 'maintenance-worker.js']) {
    const abs = path.join(PDF_DIR, name);
    if (!worker_entries.has(abs)) fail('worker-entry', `${name} 未被任何 new Worker(new URL(...)) 引用`);
    if (!visited.has(abs)) fail('worker-entry', `${name} 不在模块图里`);
}
const rw = strip_comments(read(path.join(PDF_DIR, 'render-worker.js')));
if (!/GlobalWorkerOptions\.workerSrc\s*=\s*new\s+URL\(/.test(rw)) {
    fail('worker-src', 'render-worker.js 未用 new URL(..., import.meta.url) 设置 pdf.js 的 workerSrc');
}
if (!/\bfrom\s*['"]\.\/pdf\.min\.mjs['"]/.test(rw)) {
    fail('pdfjs-import', 'render-worker.js 未静态导入 ./pdf.min.mjs');
}

if (failures.length) {
    for (const f of failures) console.log(f);
    console.log(`\n${failures.length} failure(s) in worker module graph`);
    process.exit(1);
}
console.log(`PASS worker-module-graph: ${visited.size} modules, ${worker_entries.size} worker entries, ${url_count} import.meta URLs, ${syntax_count} syntax checks`);
