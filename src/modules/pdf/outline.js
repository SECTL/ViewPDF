/**
 * outline.js —— PDF 书签 / 大纲树
 *
 * 纯数据逻辑（resolve_outline_dest）与 DOM 渲染（create_outline_controller）分离，
 * 两边都能在 node 测试中真跑。所有外部依赖（getOutline / getDestination / getPageIndex）
 * 都从 pdfDoc 上注入，测试用 mock 即可。
 */

/**
 * 把 outline 项的 dest 解析成 0-based 页码。
 * pdf.js getDestination 返回 [ref, ...]，ref 是 {num, gen}（1-based），
 * getPageIndex(ref) 才给出 0-based 下标。
 */
export async function resolve_outline_dest(pdfDoc, dest) {
    if (!pdfDoc || dest === null || dest === undefined) return -1;
    try {
        const resolved = (typeof pdfDoc.getDestination === 'function')
            ? await pdfDoc.getDestination(dest)
            : dest;
        const ref = Array.isArray(resolved) ? resolved[0] : resolved;
        if (!ref) return -1;
        if (typeof ref === 'number') return ref;
        if (typeof pdfDoc.getPageIndex !== 'function') return -1;
        const idx = await pdfDoc.getPageIndex(ref);
        return (typeof idx === 'number' && idx >= 0) ? idx : -1;
    } catch (_) {
        return -1;
    }
}

/**
 * 大纲树的最大嵌套深度（同时也是渲染深度）。
 *
 * 大纲来自 PDF 的 Outlines 字典，可以任意深地自引用/嵌套；递归的 count 与
 * build_list 会先爆栈，深树渲染出来的 DOM 也没有意义。超过该深度时不再
 * 下钻：计数与渲染用同一个限制，保证「N 项」提示与树内容一致。
 */
export const MAX_OUTLINE_DEPTH = 64;

/** 是否还允许向下一层（计数与渲染共用，两者才不会给出不同的大纲）。 */
function _outline_can_nest(depth) {
    return depth < MAX_OUTLINE_DEPTH;
}

/** 递归统计节点数（用于「大纲 N 项」提示，也便于测试）。 */
export function count_outline(items, depth = 0) {
    let n = 0;
    for (const it of items || []) {
        n++;
        if (_outline_can_nest(depth) && Array.isArray(it?.items)) n += count_outline(it.items, depth + 1);
    }
    return n;
}

/**
 * 创建大纲控制器。
 * @param {object} deps
 * @param {(pdfDoc:object)=>Promise<Array>} [deps.get_outline]  默认 pdfDoc.getOutline()
 * @param {(dest:any)=>Promise<number>} [deps.resolve_dest]     默认 resolve_outline_dest(pdfDoc, dest)
 */
export function create_outline_controller(deps = {}) {
    const doc = deps.document || globalThis.document;
    const translate = deps.translate || ((key, fallback) => {
        const v = (typeof window !== 'undefined') ? window.i18n?.format_translate?.(key) : undefined;
        return (typeof v === 'string' && v && v !== key) ? v : fallback;
    });
    let pdfDoc = null;
    let items = [];
    let rendered = false;
    // 加载代次：load / clear 都会 +1。异步 getOutline 返回时若已被更新的
    // 加载取代（切文档、关文档），旧结果绝不能写回 items —— 否则关掉文档后
    // 整棵大纲树（及其 dest 引用）仍被控制器持有。
    let load_gen = 0;

    async function load(nextPdfDoc) {
        const gen = ++load_gen;
        pdfDoc = nextPdfDoc || null;
        rendered = false;
        if (!pdfDoc || typeof pdfDoc.getOutline !== 'function') { items = []; return items; }
        try {
            const run = deps.get_outline || ((d) => d.getOutline());
            const next = (await run(pdfDoc)) || [];
            if (gen !== load_gen) return items; // 已被更新的 load / clear 取代
            items = next;
        } catch (_) {
            if (gen === load_gen) items = [];
        }
        return items;
    }

    /**
     * 建一层列表。事件不挂在每个节点上：整棵树只在根 ul 上挂一个委托监听
     * （见 render），几千条书签不再是几千个监听器 + 闭包（审计 F12）。
     * labels 由 render 算一次传下来，避免每个节点重复查 i18n。
     */
    function build_list(list, depth, labels) {
        const ul = doc.createElement('ul');
        ul.className = 'dr-outline-list';
        if (depth > 0) ul.classList.add('dr-outline-nested');
        for (const item of list) {
            const li = doc.createElement('li');
            li.className = 'dr-outline-item';
            const row = doc.createElement('div');
            row.className = 'dr-outline-row';

            const has_children = _outline_can_nest(depth) && Array.isArray(item.items) && item.items.length > 0;
            if (has_children) {
                const toggle = doc.createElement('button');
                toggle.type = 'button';
                toggle.className = 'dr-outline-toggle';
                toggle.dataset.action = 'toggle';
                toggle.setAttribute('aria-label', labels.collapse);
                toggle.textContent = '▾';
                row.appendChild(toggle);
            } else {
                const spacer = doc.createElement('span');
                spacer.className = 'dr-outline-toggle-spacer';
                row.appendChild(spacer);
            }

            const title = doc.createElement('button');
            title.type = 'button';
            title.className = 'dr-outline-title';
            title.textContent = String(item.title || '');
            title.title = String(item.title || '');
            title.dataset.action = 'navigate';
            // dest 是任意结构（数组 / 字符串 / 对象），放不进 dataset，挂在节点上。
            title._vpDest = item.dest;
            row.appendChild(title);
            li.appendChild(row);

            if (has_children) li.appendChild(build_list(item.items, depth + 1, labels));
            ul.appendChild(li);
        }
        return ul;
    }

    /** 根节点上的唯一监听：按 data-action 分派（折叠 / 跳转）。 */
    async function handle_click(e, labels, onNavigate) {
        const btn = e.target;
        const action = btn?.dataset?.action;
        if (!action) return;
        e.stopPropagation();
        if (action === 'toggle') {
            const li = btn.closest ? btn.closest('.dr-outline-item') : null;
            const nested = li?.querySelector(':scope > .dr-outline-list');
            if (!nested) return;
            const collapsed = nested.hidden;
            nested.hidden = !collapsed;
            btn.textContent = collapsed ? '▾' : '▸';
            btn.setAttribute('aria-label', collapsed ? labels.collapse : labels.expand);
            return;
        }
        if (action === 'navigate') {
            const gen = load_gen;
            const resolve = deps.resolve_dest || ((dest) => resolve_outline_dest(pdfDoc, dest));
            const page = await resolve(btn._vpDest);
            // 解析期间文档已切换/关闭：旧 dest 的页码在新文档里毫无意义
            if (gen !== load_gen) return;
            if (page >= 0) onNavigate?.(page);
        }
    }

    function render(container, onNavigate) {
        if (!container) return;
        container.textContent = '';
        rendered = true;
        if (!items.length) {
            const empty = doc.createElement('div');
            empty.className = 'dr-outline-empty';
            empty.textContent = translate('reader.outline.empty', '此文档没有书签');
            container.appendChild(empty);
            return;
        }
        const labels = {
            collapse: translate('reader.outline.collapse', '折叠'),
            expand: translate('reader.outline.expand', '展开'),
        };
        const root = build_list(items, 0, labels);
        root.addEventListener('click', (e) => handle_click(e, labels, onNavigate || (() => {})));
        container.appendChild(root);
    }

    function clear(container) {
        load_gen++; // 作废在途 getOutline，防止关闭后结果回填
        if (container) container.textContent = '';
        items = [];
        rendered = false;
        pdfDoc = null;
    }

    return {
        load,
        render,
        clear,
        get_items: () => items,
        count: () => count_outline(items),
        is_rendered: () => rendered,
    };
}
