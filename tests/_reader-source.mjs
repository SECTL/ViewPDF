/**
 * _reader-source.mjs —— 阅读器源码的统一查找/读取助手（测试专用，不是测试）
 *
 * document_reader.js 自 2026-12 起按功能拆分到 src/modules/pdf/reader/*.js：
 * 源码切片类测试不能再只读 document_reader.js，否则方法搬走后切片为空、
 * 断言会静默变成永真。所有测试统一通过本文件读取「阅读器全部源码」。
 *
 * 约定：
 *  - reader_files() 的顺序是确定的：constants.js 最先（常量先声明），
 *    其余模块按文件名排序，document_reader.js 最后（它的 install 调用必须在
 *    所有 install_xxx 定义之后）。
 *  - read_reader_source() 返回原始拼接文本，适用于正则/计数类断言。
 *  - read_loadable_reader_source() 去掉 import/export，可直接喂给
 *    vm / new Function（类边界切片执行型测试用）。
 */
import fs from 'node:fs';
import path from 'node:path';

const READER_DIR = 'src/modules/pdf/reader';
const CORE_FILE = 'src/modules/pdf/document_reader.js';

/** 阅读器全部源码文件（相对仓库根），顺序确定。 */
export function reader_files(root = process.cwd()) {
    const dir = path.join(root, READER_DIR);
    const split = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort()
            .map((f) => `${READER_DIR}/${f}`)
        : [];
    // constants 最前，核心最后
    split.sort((a, b) => {
        const ac = a.endsWith('/constants.js') ? 0 : 1;
        const bc = b.endsWith('/constants.js') ? 0 : 1;
        return ac - bc || a.localeCompare(b);
    });
    return [...split, CORE_FILE];
}

/** 拼接后的阅读器源码（原始文本，保留 import/export）。 */
export function read_reader_source(root = process.cwd()) {
    return reader_files(root)
        .map((f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n'))
        .join('\n');
}

/** 去掉模块语法（import / export），得到可在 vm / new Function 里执行的拼接源码。 */
export function strip_module_syntax(src) {
    return src
        .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?[ \t]*$/gm, '')
        .replace(/^export\s+default\s+[^;]+;/gm, '')
        .replace(/^export\s+/gm, '');
}

/** 可直接执行的拼接源码（顺序同 reader_files）。 */
export function read_loadable_reader_source(root = process.cwd()) {
    return strip_module_syntax(read_reader_source(root));
}

/**
 * READER_SRC 优先：变异测试把「变异后的拼接源码」写成单个临时文件并指向它，
 * 被测 harness 无需知道拆分结构。未设置时读真实拼接源码。
 */
export function read_reader_source_from_env(root = process.cwd()) {
    const override = process.env.READER_SRC;
    return override
        ? fs.readFileSync(override, 'utf8').replace(/\r\n/g, '\n')
        : read_reader_source(root);
}

/**
 * 按方法名从拼接源码里抠出方法体（大括号配平，兼容 class 与对象字面量两种写法）。
 * 找不到或名字不唯一时抛错——切片失败必须当场炸，不能返回空串让断言永真。
 */
export function extract_reader_method(name, root = process.cwd()) {
    const src = read_reader_source(root);
    const re = new RegExp('(?:^|\\n)    (?:async )?' + name + '\\s*\\([^)]*\\)\\s*\\{', 'g');
    const hits = [...src.matchAll(re)];
    if (hits.length !== 1) {
        throw new Error(`extract_reader_method: ${name} 匹配到 ${hits.length} 处（必须恰好 1 处）`);
    }
    const start = hits[0].index;
    let depth = 0;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) return src.slice(start, i + 1);
        }
    }
    throw new Error(`extract_reader_method: ${name} 大括号未配平`);
}

/**
 * 在拼接源码上做「恰好一次」替换，返回变异后的源码。
 * 锚点出现 0 次或多次都抛错：0 次说明方法已搬家而测试没跟上（会静默变成空操作变异），
 * 多次说明锚点不够特异。
 */
export function mutate_reader_source(from, to, root = process.cwd()) {
    const src = read_reader_source(root);
    const hits = src.split(from).length - 1;
    if (hits !== 1) throw new Error(`mutate_reader_source: 锚点出现 ${hits} 次（必须恰好 1 次）`);
    const mutated = src.replace(from, to);
    if (mutated === src) throw new Error('mutate_reader_source: 空操作变异');
    return mutated;
}
