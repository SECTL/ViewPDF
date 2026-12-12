// 「这个提交自洽吗」检查：src/ 里每一个 data-icon="X" / theme_fetch_icon('X') 的引用，
// 在 src/themes/icons/ 下都要有对应的 X.svg。
//
// 这条检查的由来：document_reader.js 引用过 data-icon="arrow-clockwise"，而该 SVG
// 从未入库 —— 在任何一次全新 clone 上，页面旋转按钮的图标都是空白，*且不报错*
// （theme_fetch_icon_path 回落到字面名，<img> 拿到一个 404）。
//
// 2026-12 主题重构前这里按「两个主题包 × theme.json icons 映射」各查一遍；主题包
// 删除后图标统一放在 src/themes/icons/，因此只查一份，但「引用必须存在」的口径不变。
//
// 单独跑：node tests/icon-refs-resolve.mjs [仓库根目录]
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.argv[2] || '.';
const ICON_DIR = path.join(ROOT, 'src', 'themes', 'icons');

let pass = 0, fail = 0;
const ok = (label, got) => {
  const o = !!got;
  if (o) pass++; else fail++;
  console.log((o ? 'PASS  ' : 'FAIL  ') + label + (o ? '' : '   ← 引用存在但素材缺失'));
};

// 递归收集 src 下的 .js（跳过 pdf.min.mjs / worker，那是第三方压缩产物）
const jsFiles = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js') && !/pdf\.(min|worker)\.min?\.m?js$/.test(e.name)) jsFiles.push(p);
  }
})(path.join(ROOT, 'src'));

// 三种引用写法都算：markup 里的 data-icon、JS 里的 img('x')、theme_fetch_icon('x')
const refs = new Map();   // 图标名 -> 引用它的文件
const add = (name, file) => {
  if (!name) return;
  if (!refs.has(name)) refs.set(name, new Set());
  refs.get(name).add(path.relative(ROOT, file));
};
for (const f of jsFiles) {
  const src = fs.readFileSync(f, 'utf8');
  for (const m of src.matchAll(/data-icon="([^"]+)"/g)) add(m[1], f);
  for (const m of src.matchAll(/\bimg\('([^']+)'/g)) add(m[1], f);
  for (const m of src.matchAll(/theme_fetch_icon\(\s*'([^']+)'/g)) add(m[1], f);
}

console.log(`扫描 ${jsFiles.length} 个 JS 文件，收集到 ${refs.size} 个图标引用\n`);

// theme.js 的两层改写都要按它自己的定义来，测试里不另抄一份：
//   · ICON_ALIASES（原 theme.json 的 icons 映射，约 20 个别名）
//   · move → move-cursor 重定向（users 开了 moveCursorIcon 才生效）
// 抄一份就会漂移：别名表改了、测试还按旧表查，于是「引用指向不存在的文件」查不出来。
const themeSrc = fs.readFileSync(path.join(ROOT, 'src', 'themes', 'theme.js'), 'utf8');
const aliasBlock = /const ICON_ALIASES = \{([\s\S]*?)\n\};/.exec(themeSrc);
const ALIASES = aliasBlock
  ? Object.fromEntries([...aliasBlock[1].matchAll(/(?:'([^']+)'|(\w+)):\s*'([^']+)'/g)]
      .map((m) => [m[1] || m[2], m[3]]))
  : {};
ok('theme.js 定义了 ICON_ALIASES（原 theme.json 的 icons 映射）', Object.keys(ALIASES).length >= 15);
// 这几个是真实引用依赖的映射（data-icon 名 ≠ 文件名），少任何一个就是空白图标
for (const [k, v] of [['about', 'info'], ['undo', 'reply'], ['update', 'arrow-repeat'],
  ['canvas', 'shapes'], ['theme-icon', 'color'], ['app-settings', 'gear']]) {
  ok(`ICON_ALIASES 含 ${k} → ${v}`, ALIASES[k] === v);
}
const moveCursorRedirect = /'move-cursor'/.test(themeSrc) &&
  /theme_fetch_icon_path[\s\S]{0,600}?'move-cursor'/.test(themeSrc);
ok('theme.js 仍保留 move → move-cursor 重定向', moveCursorRedirect);

function resolve(name) {
  let n = name === 'move' && moveCursorRedirect ? 'move-cursor' : name;
  n = ALIASES[n] || n;
  return n;
}

const missing = [];
for (const [name, users] of [...refs].sort()) {
  const file = resolve(name);
  const p = path.join(ICON_DIR, `${file}.svg`);
  if (fs.existsSync(p)) {
    pass++;
  } else {
    fail++;
    missing.push(`  icons/${file}.svg  ← ${[...users].join(', ')}（引用名 ${name}）`);
  }
}

// 反向：目录里没人引用的图标也该被发现（留着不是错误，但值得看一眼）
const onDisk = fs.existsSync(ICON_DIR)
  ? fs.readdirSync(ICON_DIR).filter((n) => n.endsWith('.svg')).map((n) => n.slice(0, -4))
  : [];
const resolvedTargets = new Set([...refs.keys()].map(resolve));
const unused = onDisk.filter((n) => !resolvedTargets.has(n));
console.log(`图标目录共 ${onDisk.length} 个，其中 ${unused.length} 个无代码引用：${unused.join(', ') || '无'}`);

if (missing.length) {
  console.log('\n缺失的素材：');
  for (const l of missing) console.log(l);
  console.log('\n症状：对应按钮的 <img> 拿到一个 404，图标空白且控制台无报错');
}
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;