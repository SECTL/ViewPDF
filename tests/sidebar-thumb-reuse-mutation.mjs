// 断言 sidebar-thumb-reuse.mjs 的每条守卫都能被对应变异触发。
// 严格照仓库惯例：把变异后的**源码副本**写到 os.tmpdir()，仓库源码自始至终只读。
// 被测 harness 通过 READER_SRC 环境变量读那份副本（见 _reader-source.mjs）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/sidebar-thumb-reuse.mjs';
const ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'str-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
const mutated_file = path.join(tmpDir, 'reader-mutated.js');

const M = [
  {
    label: '借用不再校验文档归属（A 文档位图贴到 B 文档）',
    expect: '跨文档条目不复用',
    from: '        if (!e || e.pm !== this.page_manager) return null;',
    to: '        if (!e) return null;',
  },
  {
    label: '借用接受零尺寸/已 close 的位图',
    expect: '零尺寸位图视为未命中',
    from: '        if (!e.bitmap || !(e.bitmap.width > 0) || !(e.bitmap.height > 0)) return null;',
    to: '        if (!e.bitmap) return null;',
  },
  {
    label: '借用顺手刷新 LRU（挤掉正文还要回访的页）',
    expect: '借用不刷新 LRU 顺序',
    from: '        if (!e.bitmap || !(e.bitmap.width > 0) || !(e.bitmap.height > 0)) return null;\n        return e;',
    to: '        if (!e.bitmap || !(e.bitmap.width > 0) || !(e.bitmap.height > 0)) return null;\n        e.last_use = performance.now();\n        return e;',
  },
  {
    label: '0.5x 占位半成品也拿来复用（更糊）',
    expect: '占位（0.5x 半成品）不复用',
    from: '        if (!entry || entry.placeholder) return null;',
    to: '        if (!entry) return null;',
  },
  {
    label: '允许放大（位图小于目标画布也硬画）',
    expect: '位图小于目标画布时不放大',
    from: '        if (!(bitmap.width >= canvas_w) || !(bitmap.height >= canvas_h)) return null;',
    to: '        if (false) return null;',
  },
  {
    label: '画进画布的不是缓存位图',
    expect: '画布内容来自缓存位图',
    from: '        ctx.drawImage(bitmap,\n            Math.round((canvas_w - dw) / 2)',
    to: '        ctx.drawImage({ width: bitmap.width, height: bitmap.height },\n            Math.round((canvas_w - dw) / 2)',
  },
  {
    label: '编码格式变了（JPEG → PNG）',
    expect: '缩略图按 JPEG 0.7 编码',
    from: "            thumb_el.toBlob(blob => {\n                const url = blob ? URL.createObjectURL(blob) : null;\n                if (url) (this._sidebar_thumb_blob_bytes ??= new Map()).set(url, Number(blob.size) || 0);\n                resolve(url);\n            }, 'image/jpeg', 0.7);",
    to: "            thumb_el.toBlob(blob => {\n                const url = blob ? URL.createObjectURL(blob) : null;\n                if (url) (this._sidebar_thumb_blob_bytes ??= new Map()).set(url, Number(blob.size) || 0);\n                resolve(url);\n            }, 'image/png', 0.7);",
  },
  {
    label: '复用后 close 了缓存位图（别人的所有权）',
    expect: '复用不 close 缓存位图',
    from: '        ctx.drawImage(bitmap,\n            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);',
    to: '        ctx.drawImage(bitmap,\n            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);\n        try { bitmap.close(); } catch (_) {}',
  },
  {
    label: '游离 canvas（预取）被拒绝复用',
    expect: '预取路径（游离 canvas）同样复用',
    from: "        if (!thumb_el || thumb_el.tagName !== 'CANVAS') return null;",
    to: "        if (!thumb_el || thumb_el.tagName !== 'CANVAS' || !thumb_el.isConnected) return null;",
  },
  {
    label: '复用被整个跳过（永远派发 worker）',
    expect: '缓存命中时不派发 worker 渲染',
    from: '                if (await this._sidebar_apply_page_bitmap_thumb(page_index, img)) {',
    to: '                if (false) {',
  },
  {
    label: '复用结果不写缩略图缓存',
    expect: '结果写入缩略图缓存并贴到条目上',
    from: '        this._sidebar_thumbnail_cache.set(page_index, blob_url);\n        this._sidebar_thumbnail_cache_evict();\n        this._set_sidebar_thumbnail_src(thumb_el, page_index, blob_url);',
    to: '        this._sidebar_thumbnail_cache_evict();\n        this._set_sidebar_thumbnail_src(thumb_el, page_index, blob_url);',
  },
  {
    label: '复用结果不贴到条目上',
    expect: '结果写入缩略图缓存并贴到条目上',
    from: '        this._sidebar_thumbnail_cache.set(page_index, blob_url);\n        this._sidebar_thumbnail_cache_evict();\n        this._set_sidebar_thumbnail_src(thumb_el, page_index, blob_url);',
    to: '        this._sidebar_thumbnail_cache.set(page_index, blob_url);\n        this._sidebar_thumbnail_cache_evict();',
  },
  {
    label: '代号变更后旧朝向缩略图仍写回',
    expect: '代号变更后旧缩略图不写回缓存',
    from: '        if (gen !== this._sidebar_thumb_gen) {',
    to: '        if (false) {',
  },
  {
    label: '代号变更后生成的 blob URL 泄漏',
    expect: '代号变更后释放已生成的 blob URL',
    from: '            if (blob_url) URL.revokeObjectURL(blob_url);',
    to: '            /* MUT: 不释放 */',
  },
  {
    label: '代号变更后还继续派发渲染',
    expect: '代号变更后不再派发渲染',
    from: '            if (blob_url) URL.revokeObjectURL(blob_url);\n            return true;',
    to: '            if (blob_url) URL.revokeObjectURL(blob_url);\n            return false;',
  },
  {
    label: '编码失败被当成命中（空白缩略图）',
    expect: '编码失败（toBlob 空）回退渲染',
    from: '        if (!blob_url) return false; // 编码失败：回退渲染链路（画布内容会被覆盖）',
    to: '        if (!blob_url) return true;',
  },
  {
    label: '同页去重被删（单飞队列里同页消费两次）',
    expect: '同页并发只消费一次',
    from: '        if (this._sidebar_thumb_queued.has(page_index)) return;',
    to: '        if (false) return;',
  },
  {
    label: '自建位图不再在 finally 里 close',
    expect: '自建位图仍在 finally 里 close',
    from: '                        try { bitmap.close(); } catch (_) {}',
    to: '                        /* MUT: 不释放 */',
  },
  {
    label: '装入框从 min 改成 max（裁切/越界）',
    expect: '复用与渲染路径装入框',
    from: '        const fit = Math.min(canvas_w / bitmap.width, canvas_h / bitmap.height);',
    to: '        const fit = Math.max(canvas_w / bitmap.width, canvas_h / bitmap.height);',
  },
  {
    label: '居中偏移被去掉（不再与渲染路径同口径）',
    expect: '复用与渲染路径装入框',
    from: '        ctx.drawImage(bitmap,\n            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);',
    to: '        ctx.drawImage(bitmap,\n            0, 0, dw, dh);',
  },
];

let pass = 0, fail = 0;
for (const m of M) {
  const hits = ORIG.split(m.from).length - 1;
  if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
  const mutated = ORIG.replace(m.from, m.to);
  if (mutated === ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
  fs.writeFileSync(mutated_file, mutated, 'utf8');
  let out = '';
  try {
    out = execFileSync(process.execPath, [HARNESS], {
      cwd: tmpDir, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, READER_SRC: mutated_file },
    });
  } catch (e) {
    out = (e.stdout || '') + (e.stderr || '');
  }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label); }
  else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
