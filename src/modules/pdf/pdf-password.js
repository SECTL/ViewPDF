/**
 * pdf-password.js —— 加密 PDF 的密码询问 / 重试逻辑
 *
 * 设计要点：
 *  - 所有外部依赖（getDocument / show_dialog / cache）都通过参数注入，
 *    node 测试可以拿真实逻辑配 mock 跑，而不是用正则看源码。
 *  - **密码只存内存**（会话级 Map），绝不写进 config.json；路径为 key，
 *    同一份文档一次启动只问一次，关标签时由调用方 clear。
 *  - 首次尝试不带密码（或带已缓存的密码）：未加密文档永远不会弹框。
 *    只有 pdf.js 抛 PasswordException（NEEDS_PASSWORD / INCORRECT_PASSWORD）
 *    才询问；输错后继续问，直到输对或用户主动取消 —— 不设尝试次数上限。
 */
import { get_pdfjs_assets_base } from './document_loader.js';

/** pdf.js PasswordException 的两个 code（name 判定优先，code 兜底）。 */
export const PASSWORD_CODE = { NEEDS_PASSWORD: 1, INCORRECT_PASSWORD: 2 };

export function is_password_error(err) {
    if (!err) return false;
    if (err.name === 'PasswordException') return true;
    const c = Number(err.code);
    return c === PASSWORD_CODE.NEEDS_PASSWORD || c === PASSWORD_CODE.INCORRECT_PASSWORD;
}

/**
 * 会话密码缓存上限。
 *
 * 缓存以文档路径为 key，正常由关标签时的 clear(path) 回收；任何漏掉的关闭/重载
 * 路径都会让它随会话无界增长，而一个密码字符串本身不大、数量却没有上界。
 * 淘汰只意味着该文档下次打开时重新询问一次密码，没有正确性代价。
 * Map 保序：set 时先删再插即最近使用，超限淘汰最旧。
 */
const PASSWORD_CACHE_MAX = 32;

export function create_password_cache(limit = PASSWORD_CACHE_MAX) {
    const map = new Map();
    const cap = Math.max(1, limit | 0);
    return {
        get(key) { return map.get(key) ?? null; },
        set(key, pwd) {
            map.delete(key);
            map.set(key, pwd);
            while (map.size > cap) map.delete(map.keys().next().value);
        },
        clear(key) { map.delete(key); },
        has(key) { return map.has(key); },
        clear_all() { map.clear(); },
        get size() { return map.size; },
    };
}

/**
 * 打开文档，按需询问密码。
 *
 * @param {object} opts
 * @param {string} opts.file_path          会话缓存 key
 * @param {(password:string)=>object} opts.make_params
 *        每次调用都要返回**全新**的 getDocument 参数（字节路径必须重新 .slice()，
 *        因为 pdf.js 的 worker 会 transfer/detach 传进去的 buffer）。
 * @param {object} opts.cache              create_password_cache()
 * @param {(info:{incorrect:boolean, attempt:number})=>Promise<string|null>} opts.show_dialog
 *        返回密码字符串；null / undefined 表示用户取消。
 * @param {(params:object)=>Promise<object>} [opts.get_document]
 *        默认 window.pdfjsLib.getDocument(params).promise
 * @returns {Promise<{doc:object|null, cancelled:boolean}>}
 */
export async function open_doc_with_password(opts) {
    const cache = opts.cache || create_password_cache();
    const getDoc = opts.get_document || ((params) => {
        const lib = (typeof window !== 'undefined') ? window.pdfjsLib : globalThis.pdfjsLib;
        return lib.getDocument(params).promise;
    });

    // 已缓存的密码先用；没有则传空串（pdf.js 对未加密文档会照常成功，
    // 对加密文档抛 NEEDS_PASSWORD）——这样未加密文档永远不会弹框。
    let pwd = cache.get(opts.file_path);
    let asked = 0;

    for (;;) {
        try {
            const doc = await getDoc(opts.make_params(pwd || ''));
            if (pwd) cache.set(opts.file_path, pwd);
            return { doc, cancelled: false };
        } catch (err) {
            if (!is_password_error(err)) throw err;
            // 没有次数上限：输错就再问一次，只有用户取消才退出。
            // 缓存只在成功时写，输错不会把错误密码留到下一次尝试。
            const incorrect = !!(pwd && pwd.length);
            pwd = await opts.show_dialog({ incorrect, attempt: asked });
            asked++;
            if (pwd === null || pwd === undefined) {
                return { doc: null, cancelled: true };
            }
        }
    }
}

/**
 * 密码输入弹窗。复用 error-dialog 的视觉语言，但内容是密码框。
 * 返回 Promise<string|null>：确认 → 密码；取消 / Esc / 点空白 → null。
 */
export function create_password_dialog(deps = {}) {
    const doc = deps.document || globalThis.document;
    const translate = deps.translate || ((key, fallback) => {
        const v = (typeof window !== 'undefined') ? window.i18n?.format_translate?.(key) : undefined;
        return (typeof v === 'string' && v && v !== key) ? v : fallback;
    });

    return function show_password_dialog({ incorrect = false } = {}) {
        const existing = doc.getElementById('pdfPasswordDialog');
        if (existing) {
            // 第二个文档要弹密码框时，必须先把上一个 Promise 结算掉：
            // 只 remove() 会让它的 await 永远挂起（或随后误判成取消），
            // 与 document_reader 的确认弹窗收口同一口径。
            try { existing.__vp_settle?.(null); } catch (_) {}
            existing.remove();
        }

        const dialog = doc.createElement('div');
        dialog.id = 'pdfPasswordDialog';
        dialog.className = 'error-dialog-overlay';

        const title = incorrect
            ? translate('reader.passwordIncorrect', '密码不正确，请重试')
            : translate('reader.passwordRequired', '此 PDF 已加密');
        const message = translate('reader.enterPassword', '请输入密码以打开此文档');
        const unlock = translate('reader.unlock', '解锁');
        const cancel = translate('common.cancel', '取消');

        // 静态骨架 + textContent 填值：标题/文案可能含不可信文本。
        dialog.innerHTML = `
            <div class="error-dialog pdf-password-dialog">
                <div class="error-icon">🔒</div>
                <div class="error-title"></div>
                <div class="error-message"></div>
                <input type="password" class="pdf-password-input" autocomplete="off" spellcheck="false">
                <div class="error-buttons">
                    <button class="error-btn error-btn-retry" id="pdfPasswordUnlock"></button>
                    <button class="error-btn error-btn-close" id="pdfPasswordCancel"></button>
                </div>
            </div>
        `;
        dialog.querySelector('.error-title').textContent = title;
        dialog.querySelector('.error-message').textContent = message;
        dialog.querySelector('#pdfPasswordUnlock').textContent = unlock;
        dialog.querySelector('#pdfPasswordCancel').textContent = cancel;

        const input = dialog.querySelector('.pdf-password-input');
        doc.body.appendChild(dialog);
        input.focus();
        input.select();

        let promise, resolve;
        if (typeof Promise.withResolvers === 'function') {
            ({ promise, resolve } = Promise.withResolvers());
        } else {
            promise = new Promise((res) => { resolve = res; });
        }
        let done = false;
        const finish = (value) => {
            if (done) return;
            done = true;
            dialog.__vp_settle = null;
            dialog.remove();
            doc.removeEventListener('keydown', on_key, true);
            resolve(value);
        };
        dialog.__vp_settle = finish;
        const submit = () => {
            const v = input.value;
            finish(v.length ? v : null);
        };
        const on_key = (e) => {
            if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); submit(); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
        };
        doc.addEventListener('keydown', on_key, true);
        dialog.querySelector('#pdfPasswordUnlock').addEventListener('click', submit);
        dialog.querySelector('#pdfPasswordCancel').addEventListener('click', () => finish(null));
        dialog.addEventListener('click', (e) => { if (e.target === dialog) finish(null); });
        return promise;
    };
}

/** 构建 getDocument 参数时复用的资源路径（与 main.js 的三处调用同口径）。 */
export function pdfjs_asset_params() {
    const base = get_pdfjs_assets_base();
    return {
        enableXfa: false,
        standardFontDataUrl: base + 'standard_fonts/',
        cMapUrl: base + 'cmaps/',
        cMapPacked: true,
        iccUrl: base + 'iccs/',
        wasmUrl: base + 'wasm/',
        isEvalSupported: false,
    };
}

/**
 * 密码重试专用的完整 getDocument 参数。
 *
 * 刻意放在本模块而不是 main.js：main.js 里三处原始 getDocument 调用的参数字面量
 * 被多条测试按出现次数守卫（disableStream / disableAutoFetch / rangeChunkSize /
 * data.slice / useSystemFonts 等）。重试路径若把同样的字面量再抄一遍，计数会从 3
 * 变成 4，守卫就会误报。这里集中构建，主入口只传 variant 与两个运行时值。
 */
export function build_retry_params(pdfSource, password, options = {}) {
    const word = options.variant === 'word';
    return {
        ...(pdfSource.url
            ? { url: pdfSource.url, disableStream: true }
            : { data: pdfSource.data.slice() }),
        password: password || '',
        ...pdfjs_asset_params(),
        verbosity: options.verbosity,
        rangeChunkSize: options.rangeChunkSize,
        // 主线程按需取字节；全量加载由渲染 worker 独家负责（与 main.js 三处同口径）
        disableAutoFetch: true,
        useSystemFonts: !word,
        ...(word ? {} : { fontExtraProperties: true }),
    };
}
