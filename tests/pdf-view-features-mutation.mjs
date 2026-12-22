/**
 * pdf-view-features-mutation.mjs —— 三个新模块守卫的变异自检
 *
 * 把 src/ 复制到 os.tmpdir() 的隔离副本，逐个破坏源码，再跑对应的执行型 harness，
 * 确认每条守卫真的会变红。只在临时副本里写，仓库源码自始至终只读。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const FILES = [
  // pdf-password.js 会 import 它（get_pdfjs_assets_base），副本里缺了会让
  // harness 在 import 阶段就崩掉，变异被误判成「没抓到」。
  'src/modules/pdf/document_loader.js',
  'src/modules/pdf/pdf-password.js',
  'src/modules/pdf/doc-info.js',
  'src/modules/pdf/outline.js',
];
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));
const PWD = 'src/modules/pdf/pdf-password.js';
const META = 'src/modules/pdf/doc-info.js';
const OUTL = 'src/modules/pdf/outline.js';

const HP = 'tests/pdf-password.mjs';
const HM = 'tests/doc-info.mjs';
const HO = 'tests/outline.mjs';

const M = [
  // ── 密码：异常判定 ──
  {
    label: '密码错误不再识别（输错当普通异常抛出）',
    harness: HP, expect: 'PasswordException by name', file: PWD,
    edits: [{
      from: `if (err.name === 'PasswordException') return true;
    const c = Number(err.code);
    return c === PASSWORD_CODE.NEEDS_PASSWORD || c === PASSWORD_CODE.INCORRECT_PASSWORD;`,
      to: 'return false;',
    }],
  },
  {
    label: '首次不再用缓存密码（每次都弹框）',
    harness: HP, expect: '没有再弹', file: PWD,
    edits: [{ from: 'let pwd = cache.get(opts.file_path);', to: 'let pwd = null;' }],
  },
  {
    label: '取消后仍继续问（取消无效）',
    harness: HP, expect: '取消标记', file: PWD,
    edits: [{
      from: `if (pwd === null || pwd === undefined) {
                return { doc: null, cancelled: true };
            }`, to: 'if (false) {\n                return { doc: null, cancelled: true };\n            }',
    }],
  },
  {
    label: '又加回 3 次上限（无上限约定失效）',
    harness: HP, expect: '问了 10 次', file: PWD,
    edits: [{
      from: `        } catch (err) {
            if (!is_password_error(err)) throw err;
            // 没有次数上限：输错就再问一次，只有用户取消才退出。`,
      to: `        } catch (err) {
            if (!is_password_error(err)) throw err;
            if (asked >= 3) return { doc: null, cancelled: false };`,
    }],
  },

  // ── 元数据 ──
  {
    label: '权限位少一项（高质量打印丢失）',
    harness: HM, expect: '8 项权限', file: META,
    edits: [{ from: "{ bit: 2048, key: 'printHigh' },", to: '' }],
  },
  {
    label: '空值不再显示破折号',
    harness: HM, expect: '空值用破折号', file: META,
    edits: [{
      from: "const val = (s) => (s && String(s).trim()) ? String(s).trim() : none;",
      to: 'const val = (s) => String(s || "");',
    }],
  },
  {
    label: '大小写不敏感读取失效（AUTHOR 读不到）',
    harness: HM, expect: '作者大小写不敏感', file: META,
    edits: [{ from: 'if (k.toLowerCase() === lower) {', to: 'if (k === lower) {' }],
  },
  {
    label: 'PDF 日期解析不出时不再原样返回',
    harness: HM, expect: '非法原样', file: META,
    edits: [{ from: "    if (!m) return s;", to: "    if (!m) return '';" }],
  },

  // ── 大纲 ──
  {
    label: 'dest 解析不再转 0-based',
    harness: HO, expect: '第一页', file: OUTL,
    edits: [{ from: 'const idx = await pdfDoc.getPageIndex(ref);', to: 'const idx = ref.num;' }],
  },
  {
    label: '嵌套计数失效',
    harness: HO, expect: '嵌套', file: OUTL,
    edits: [{ from: 'if (_outline_can_nest(depth) && Array.isArray(it?.items)) n += count_outline(it.items, depth + 1);', to: '' }],
  },
  {
    label: 'getOutline 异常不吞（整份文档打不开）',
    harness: HO, expect: 'getOutline 异常', file: OUTL,
    edits: [{
      from: `} catch (_) {
            if (gen === load_gen) items = [];`, to: `} catch (_) {
            throw new Error('boom');`,
    }],
  },
  {
    label: '解析不到 ref 时返回页码而非 -1',
    harness: HO, expect: '解析不到 ref', file: OUTL,
    edits: [{ from: 'if (!ref) return -1;', to: 'if (false) return -1;' }],
  },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfview-feat-mut-'));
for (const f of FILES) {
  fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
  fs.writeFileSync(path.join(tmp, f), ORIG[f], 'utf8');
}
for (const h of new Set(M.map(m => m.harness))) {
  fs.mkdirSync(path.dirname(path.join(tmp, h)), { recursive: true });
  fs.copyFileSync(h, path.join(tmp, h));
}

let pass = 0, fail = 0;
for (const m of M) {
  // 每个变异都写全新副本，避免上一个变异残留
  let src = ORIG[m.file];
  let bad = false;
  for (const e of m.edits) {
    const hits = src.split(e.from).length - 1;
    if (hits !== 1) { bad = true; console.log(`FAIL  [${m.label}] 锚点 "${e.from.slice(0, 28)}" 出现 ${hits} 次`); break; }
    src = src.replace(e.from, e.to);
  }
  if (bad) { fail++; continue; }
  for (const f of FILES) fs.writeFileSync(path.join(tmp, f), ORIG[f], 'utf8');
  fs.writeFileSync(path.join(tmp, m.file), src, 'utf8');
  let out = '';
  try {
    out = execFileSync(process.execPath, [m.harness], { cwd: tmp, encoding: 'utf8', timeout: 60000 });
  } catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log(`PASS  ${m.label}`); }
  else { fail++; console.log(`FAIL  ${m.label} 没抓到（预期 ${m.expect}）`); }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exit(1);
void ROOT;