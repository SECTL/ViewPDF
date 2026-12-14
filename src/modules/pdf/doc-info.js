/**
 * doc-info.js —— PDF 文档信息（元数据 + 安全权限）对话框
 *
 * 设计要点：
 *  - 纯函数 collect_metadata / describe_permissions 负责把 pdf.js 的数据形状
 *    归一化成 [{label, value}]，node 测试可以直接跑；DOM 弹性部分通过 deps 注入。
 *  - pdf.js 的 Info 字典键名大小写不固定（Title/TITLE 都见过），逐项大小写不敏感读取。
 *  - 日期是 PDF 的 D:YYYYMMDDHHmmSS 格式，需转成可读本地时间；解析失败原样显示。
 */

/** pdf.js 6.5.438 的权限位（来自 worker 的 PermissionFlag）。 */
export const PERMISSION_FLAGS = [
    { bit: 4, key: 'print' },
    { bit: 8, key: 'modify' },
    { bit: 16, key: 'copy' },
    { bit: 32, key: 'annotate' },
    { bit: 256, key: 'fillForm' },
    { bit: 512, key: 'accessibility' },
    { bit: 1024, key: 'assemble' },
    { bit: 2048, key: 'printHigh' },
];

/** 大小写不敏感地从 Info 对象取值。 */
function pick(info, key) {
    if (!info) return '';
    if (info[key] !== undefined && info[key] !== null) return String(info[key]);
    const lower = key.toLowerCase();
    for (const k of Object.keys(info)) {
        if (k.toLowerCase() === lower) {
            const v = info[k];
            return (v === undefined || v === null) ? '' : String(v);
        }
    }
    return '';
}

/** PDF 日期 D:YYYYMMDDHHmmSS+HH'mm' → 可读字符串；失败时原样返回。 */
export function format_pdf_date(raw) {
    if (!raw) return '';
    const s = String(raw).trim();
    const m = s.match(/^D?:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/);
    if (!m) return s;
    const [, y, mo = '01', d = '01', h = '00', mi = '00', sec = '00'] = m;
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${sec}`;
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return s;
    try {
        return dt.toLocaleString();
    } catch (_) {
        return s;
    }
}

/**
 * 把 getMetadata / Info / folder 归一化成可展示的分组。
 * @returns {Array<{title:string, rows:Array<{label:string, value:string}>}>}
 */
export function collect_metadata(t) {
    const info = t?.info || {};
    const folder = t?.folder || {};
    const translate = t.translate || ((key, fallback) => fallback);
    const L = (k, fb) => translate(k, fb);
    const none = L('reader.none', '—');
    const val = (s) => (s && String(s).trim()) ? String(s).trim() : none;

    const basic = [
        { label: L('reader.metadata.title', '标题'), value: val(pick(info, 'Title')) },
        { label: L('reader.metadata.author', '作者'), value: val(pick(info, 'Author')) },
        { label: L('reader.metadata.subject', '主题'), value: val(pick(info, 'Subject')) },
        { label: L('reader.metadata.keywords', '关键字'), value: val(pick(info, 'Keywords')) },
        { label: L('reader.metadata.creator', '创建工具'), value: val(pick(info, 'Creator')) },
        { label: L('reader.metadata.producer', 'PDF 生成器'), value: val(pick(info, 'Producer')) },
        { label: L('reader.metadata.creationDate', '创建时间'), value: val(format_pdf_date(pick(info, 'CreationDate'))) },
        { label: L('reader.metadata.modificationDate', '修改时间'), value: val(format_pdf_date(pick(info, 'ModDate'))) },
        { label: L('reader.metadata.pdfVersion', 'PDF 版本'), value: val(pick(info, 'PDFFormatVersion')) },
        { label: L('reader.metadata.pages', '页数'), value: val(String(folder.totalPages || t.pageCount || '')) },
    ];

    const perm = Number(t.permissions);
    const security = [];
    security.push({
        label: L('reader.metadata.encryption', '加密'),
        value: t.encrypted ? L('common.yes', '是') : L('common.no', '否'),
    });
    if (Number.isFinite(perm) && perm > 0) {
        security.push({
            label: L('reader.metadata.permissions', '权限'),
            value: describe_permissions(perm, translate).join(' · '),
        });
    }

    const file = [];
    if (t.fileSize) file.push({ label: L('reader.metadata.fileSize', '文件大小'), value: format_bytes(t.fileSize) });
    if (t.fileMd5 && /^[0-9a-f]{32}$/.test(t.fileMd5)) {
        file.push({ label: L('reader.metadata.md5', 'MD5'), value: t.fileMd5 });
    } else if (t.md5Pending) {
        // 后台哈希还在算：先留出这一行，调用方拿到 hash 后按 label 回填。
        // URL 路径默认没有现成 md5，不画这一行的话回填永远找不到目标节点。
        file.push({ label: L('reader.metadata.md5', 'MD5'), value: '…' });
    }

    const groups = [
        { title: L('reader.metadata.basic', '基本信息'), rows: basic },
        { title: L('reader.metadata.security', '安全'), rows: security },
    ];
    if (file.length) groups.push({ title: L('toolbar.file', '文件'), rows: file });
    return groups;
}

export function describe_permissions(perm, translate = (k, fb) => fb) {
    const out = [];
    for (const f of PERMISSION_FLAGS) {
        const label = translate('reader.permission.' + f.key, f.key);
        const allowed = (Number(perm) & f.bit) !== 0;
        out.push(label + ': ' + (allowed ? translate('common.yes', '是') : translate('common.no', '否')));
    }
    return out;
}

export function format_bytes(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '—';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let x = v;
    while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
    return (i === 0 ? String(Math.round(x)) : x.toFixed(1)) + ' ' + units[i];
}

/**
 * 创建对话框控制器。deps.translate / document 可注入以便测试。
 */
export function create_doc_info_dialog(deps = {}) {
    const doc = deps.document || globalThis.document;
    const translate = deps.translate || ((key, fallback) => {
        const v = (typeof window !== 'undefined') ? window.i18n?.format_translate?.(key) : undefined;
        return (typeof v === 'string' && v && v !== key) ? v : fallback;
    });
    let current = null;
    // 在途 open 的代号：close() / 再次 open() 都会 +1，await 回来的旧调用据此作废。
    // 连点两次时旧实现会 append 两个对话框，current 只指向第二个，
    // 第一个的 keydown 捕获监听与 DOM 永远不释放（审计 F16）。
    let open_gen = 0;

    function close() {
        open_gen++;
        if (!current) return;
        doc.removeEventListener('keydown', current.onKey, true);
        current.el.remove();
        // 只为「看属性」而临时打开的文档在关闭时销毁，不能占着一份 pdfDoc
        try { current.onClose?.(); } catch (_) {}
        current = null;
    }

    /** 异步数据（后台 MD5）到达后就地更新某一行，无需重开弹窗。 */
    function set_field(label, value) {
        if (!current || !label) return;
        for (const row of current.el.querySelectorAll('.dr-meta-row')) {
            const l = row.querySelector('.dr-meta-label');
            if (l && l.textContent === label) {
                const v = row.querySelector('.dr-meta-value');
                if (v) v.textContent = value;
                return;
            }
        }
    }

    async function open(pdfDoc, folder, options = {}) {
        if (!pdfDoc || !doc?.body) return;
        close();
        const gen = open_gen;
        const info = (typeof pdfDoc.getMetadata === 'function') ? await pdfDoc.getMetadata() : {};
        // await 期间被 close()（或新的 open()）作废：本次结果已过期，
        // 绝不能再挂一个 current 之外的对话框。
        if (gen !== open_gen) return;
        let permissions = null;
        try { permissions = (typeof pdfDoc.getPermissions === 'function') ? pdfDoc.getPermissions() : null; } catch (_) {}
        let fileSize = folder?._pdfSize || folder?.fileSize || 0;
        if (!fileSize && folder?.pdfDoc?._vpPdfBytesSize) fileSize = folder.pdfDoc._vpPdfBytesSize;
        const groups = collect_metadata({
            info: info?.info || info,
            folder,
            permissions,
            encrypted: !!(pdfDoc._vpPassword || info?.info?.IsEncrypted),
            fileSize,
            fileMd5: folder?.fileMd5,
            md5Pending: !!folder?._md5Pending,
            pageCount: pdfDoc.numPages,
            translate,
        });

        const dialog = doc.createElement('div');
        dialog.id = 'drDocInfoDialog';
        dialog.className = 'error-dialog-overlay';
        const card = doc.createElement('div');
        card.className = 'error-dialog dr-doc-info-dialog';
        const title = doc.createElement('div');
        title.className = 'error-title';
        title.textContent = translate('reader.docInfo', '文档信息');
        card.appendChild(title);

        const body = doc.createElement('div');
        body.className = 'dr-meta-body';
        for (const g of groups) {
            const sec = doc.createElement('div');
            sec.className = 'dr-meta-section';
            const h = doc.createElement('div');
            h.className = 'dr-meta-section-title';
            h.textContent = g.title;
            sec.appendChild(h);
            for (const row of g.rows) {
                const r = doc.createElement('div');
                r.className = 'dr-meta-row';
                const l = doc.createElement('span');
                l.className = 'dr-meta-label';
                l.textContent = row.label;
                const v = doc.createElement('span');
                v.className = 'dr-meta-value';
                v.textContent = row.value;
                r.appendChild(l); r.appendChild(v);
                sec.appendChild(r);
            }
            body.appendChild(sec);
        }
        card.appendChild(body);

        const buttons = doc.createElement('div');
        buttons.className = 'error-buttons';
        const btn = doc.createElement('button');
        btn.className = 'error-btn error-btn-close';
        btn.textContent = translate('common.close', '关闭');
        btn.addEventListener('click', close);
        buttons.appendChild(btn);
        card.appendChild(buttons);

        dialog.appendChild(card);
        dialog.addEventListener('click', (e) => { if (e.target === dialog) close(); });
        const onKey = (e) => { if (e.key === 'Escape') close(); };
        doc.addEventListener('keydown', onKey, true);
        doc.body.appendChild(dialog);
        current = {
            el: dialog, onKey,
            onClose: (typeof options?.onClose === 'function') ? options.onClose : null
        };
        btn.focus();
    }

    return { open, close, set_field, destroy: close };
}
