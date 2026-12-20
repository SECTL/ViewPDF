// 断言 page-base-width-cache.mjs 的每条守卫都能被对应变异触发。
// 严格照仓库惯例：把源码拼接后写到 os.tmpdir() 的隔离副本里再变异、再跑，
// 仓库源码自始至终只读（README_SRC 环境变量只指向临时文件）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/page-base-width-cache.mjs';
const ORIG = read_reader_source().replace(/\r\n/g, '\n');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pbw-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
const MUTATED = path.join(tmpDir, 'reader-src.js');

const M = [
  {
    label: '缓存命中判断被砍掉（每次调用都读 DOM）',
    expect: '缓存命中：clientWidth 只读一次',
    from: '        if (this._base_width_cache !== null && this._base_width_cache !== undefined) {\n            return this._base_width_cache;\n        }',
    to: '        if (false) {\n            return this._base_width_cache;\n        }',
  },
  {
    label: '失效函数不清空缓存（失效变成空操作）',
    expect: '显式失效后重读 clientWidth',
    from: '    _invalidate_base_width_cache() {\n        this._base_width_cache = null;\n    },',
    to: '    _invalidate_base_width_cache() {\n        // MUT: 不清空\n    },',
  },
  {
    label: '几何变化入口不再同步失效（等 rAF 的一帧里用旧宽度）',
    expect: '几何变化同步失效（不等 rAF 回调）',
    from: '        this._invalidate_base_width_cache();\n        // 缩略图后台预取在尺寸变化期间没有意义：页位置每帧都在动，预取窗口',
    to: '        // 缩略图后台预取在尺寸变化期间没有意义：页位置每帧都在动，预取窗口',
  },
  {
    label: 'ResizeObserver 回调先比较后失效（缓存自锁，永不重读）',
    expect: '容器尺寸变化：回调在比较前失效缓存并重读',
    from: '                this._invalidate_base_width_cache();\n                // observe() 的首次回调报告的是当前尺寸：与上次重布局基准一致时',
    to: '                // observe() 的首次回调报告的是当前尺寸：与上次重布局基准一致时',
  },
  {
    label: '观测结束不失效（关闭期间 resize 后沿用旧宽度）',
    expect: '观测结束（关闭）即失效：下次打开重读容器宽',
    from: '        // 下次 open 必须重读容器宽度（见 _invalidate_base_width_cache 的失效源 3）。\n        this._invalidate_base_width_cache();',
    to: '        // 下次 open 必须重读容器宽度（见 _invalidate_base_width_cache 的失效源 3）。',
  },
  {
    label: '缓存值丢了 200 下限（与未缓存公式不等价）',
    expect: '缓存值与未缓存公式逐档等价（含 200 下限）',
    from: 'this._base_width_cache = Math.max(200, this._scroll_container.clientWidth - 32);',
    to: 'this._base_width_cache = this._scroll_container.clientWidth - 32;',
  },
];

let pass = 0, fail = 0;
for (const m of M) {
  const hits = ORIG.split(m.from).length - 1;
  if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
  const mutated = ORIG.replace(m.from, m.to);
  if (mutated === ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
  fs.writeFileSync(MUTATED, mutated, 'utf8');
  let out = '';
  try {
    out = execFileSync(process.execPath, [HARNESS], {
      cwd: tmpDir, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, READER_SRC: MUTATED },
    });
  } catch (e) {
    out = (e.stdout || '') + (e.stderr || '');
  }
  const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label); }
  else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
