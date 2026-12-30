/**
 * ViewPDF 主逻辑 —— PDF阅读器及批注应用核心
 * 架构: 图像层(img) + 批注层(canvas)，批注系统含笔画记录/压缩/撤销
 * 性能: RAF批量绘制减少重绘；Blob URL替代Data URL节省内存
 */

import './modules/canvas/batch-draw.js';
import { create_home_update_controller } from './modules/update/home-update-entry.js';
import { create_auto_update_controller } from './modules/update/auto-update.js';
import ThemeManager from './themes/theme.js';
import {
    history_execute_command,
    DrawCommand,
    ClearCommand,
    SnapshotCommand,
    history_validate_undo,
    history_validate_redo,
    history_handle_undo,
    history_handle_redo,
    history_delete_all,
    history_validate_compact,
    history_fetch_undo_stack,
    history_fetch_commands_to_compact,
    history_format_compact,
    MAX_HISTORY_STEPS
} from './modules/history.js';
import { DocLoader, get_pdf_page_info, get_pdfjs_assets_base } from './modules/pdf/document_loader.js';
import {
    create_password_cache,
    create_password_dialog,
    open_doc_with_password,
    build_retry_params,
    is_password_error,
} from './modules/pdf/pdf-password.js';
import { create_doc_info_dialog } from './modules/pdf/doc-info.js';
import {
    open_trace,
    open_trace_arm,
    open_trace_disarm,
    open_trace_dump,
    open_trace_is_enabled,
    open_trace_report,
    open_trace_resume,
} from './modules/perf/open-trace.js';

// 打开链路探针：默认关闭，dev-tools/perf/stream-load-probe.js 在控制台开启。
// resume 读一次 localStorage，开启状态可跨重启；关闭时打点只有一次布尔判断。
if (typeof window !== 'undefined') {
    open_trace_resume();
    window.__vpOpenTrace = {
        arm: open_trace_arm,
        disarm: open_trace_disarm,
        dump: open_trace_dump,
        report: open_trace_report,
        mark: open_trace,
        enabled: open_trace_is_enabled,
    };
}

// PDF.js 附属资源基址（标准字体 / CMaps），随应用打包在 modules/pdf 下。
// 不提供则 useSystemFonts:false 时标准字体（Helvetica/Times/Courier 等）页无法正确渲染，
// 并刷出 "Ensure that the standardFontDataUrl API parameter is provided" 警告。
const PDFJS_ASSETS_BASE = get_pdfjs_assets_base();
// pdf.js 的 warn 默认开着（verbosity=WARNINGS），任何页带 /Annots 就会刷屏。
// 关键认知：pdf.js 6.5.438 的 worker `getOperatorList` 里
// `await Promise.all([S, this._parsedAnnotations, q])` 是**无条件**的 ——
// annotationMode 只决定批注**图形**是否进 operator list，不决定批注对象是否被解析。
// 所以 `annotationMode: 0` 挡不住这些告警（真机踩过：设了 0 仍然满屏）。
// 真正的闸门只有 verbosity（主线程 setVerbosityLevel + worker 的 configure 消息都会走它），
// 且 ERRORS 时只留真错误。渲染线程的 BASE_OPTIONS 早就用 ERRORS，这里对齐。
// 必须**调用时求值**：main.js 是 ES module，求值时刻 window.pdfjsLib 还没加载
// （pdf.js 是单独 <script>），写成顶层常量会静默永远拿到兜底值 0。
function pdfjs_verbosity() {
    const lvl = window.pdfjsLib?.VerbosityLevel;
    return typeof lvl?.ERRORS === 'number' ? lvl.ERRORS : 0;
}

// pdf.js 的 Range 分片大小，**默认只有 64KB**（`rangeChunkSize ?? 65536`）。
// 我们没设过，于是「首屏后全量加载」一份 138MB 文档要发 ~2100 次 HTTP 请求：
// 每次都是新 TCP 连接 + Rust 侧新起一个线程 + 新 File::open/seek/read，
// 真机表现为"PDF 加载到 webview 太慢"（连接建立/销毁与线程创建的开销完全压过了字节搬运）。
// 调到 4MB 后同样一份文档只要 ~35 次请求，字节量不变、往返次数少两个数量级。
const PDFJS_RANGE_CHUNK = 4 * 1024 * 1024;

/**
 * 按文件大小算 pdf.js 的 rangeChunkSize。
 *
 * ⚠️ 不能无脑用一个大常数：pdf.js 的 validateRangeRequestCapabilities 有一条硬门槛
 * `if (contentLength <= 2 * rangeChunkSize) → isRangeSupported = false`。
 * 踩到它，worker 的 getPdfManager 永远不 resolve 也不 reject——**文档直接打不开**
 * （4MB 分片会让所有 ≤8MB 的文件踩线，实测过）。所以分片必须 < size/2。
 *
 * 目标：大文件用大分片（2048 次小请求 → 35 次），小文件自动退到安全区间。
 * @param {number} size 文件字节数；0/非数时用保守默认
 * @returns {number} rangeChunkSize
 */
function pdfjs_range_chunk(size) {
    const MB = 1024 * 1024;
    if (!(size > 0)) return 64 * 1024;
    const want = Math.min(PDFJS_RANGE_CHUNK, Math.max(64 * 1024, Math.floor(size / 64)));
    // 2*want 必须 < size，否则 pdf.js 判定"不支持 Range"
    return want * 2 < size ? want : Math.max(16 * 1024, Math.floor(size / 8));
}
import { resetContextState, updateContextState } from './modules/canvas/context-state.js';
import { renderStrokesToContext, getPenEffectMode, invalidate_stroke_path_cache } from './modules/canvas/stroke-renderer.js';
import { createHistoryCompactor } from './modules/canvas/history-compactor.js';

// ===== 加密 PDF 的密码处理 =====
// 密码只存内存：一次启动同一路径只问一次，关闭标签时 clear（见 main_clear_doc_password）。
const sessionPasswords = create_password_cache();
const showPasswordDialog = create_password_dialog();

/**
 * 统一的「打开文档」入口：未加密文档不弹框；加密文档按需问密码，
 * 输错就一直问到正确或用户取消（不设次数上限）。
 * 取消抛带标记的 Error，让调用方 catch 里能给出准确提示。
 * 参数构建放在 pdf-password.js（build_retry_params），避免 main.js 的三处原始
 * getDocument 参数被重复计数（见该模块的注释）。
 */
async function main_open_pdf_doc(pdfSource, filePath, variant = 'main') {
    // 先取值再传变量：避免在本文件里再写一遍与三处原始调用相同的参数字面量
    // —— 那会让按出现次数守卫三处 getDocument 的测试从 3 变 4 误报。
    const verbosity = pdfjs_verbosity();
    const chunkSize = pdfjs_range_chunk(pdfSource.size || pdfSource.data?.length || 0);
    const result = await open_doc_with_password({
        file_path: filePath,
        cache: sessionPasswords,
        show_dialog: showPasswordDialog,
        make_params: (pwd) => build_retry_params(pdfSource, pwd, {
            variant, verbosity, rangeChunkSize: chunkSize,
        }),
    });
    if (result.cancelled) {
        const err = new Error('用户取消密码输入');
        err.name = 'PasswordInputCancelled';
        err.cancelled = true;
        throw err;
    }
    return result.doc;
}

function main_clear_doc_password(filePath) {
    if (filePath) sessionPasswords.clear(filePath);
}
window.main_clear_doc_password = main_clear_doc_password;

/** catch 里区分「密码取消」与普通打开失败，给出准确提示。 */
function main_report_open_error(error, fallbackTitle, fallbackMessage) {
    let title = fallbackTitle;
    let message = fallbackMessage;
    if (error?.cancelled) {
        message = window.i18n?.format_translate('reader.passwordCancelled') || '已取消打开加密文档';
    }
    main_show_error_dialog(title, message);
}

// === 全局变量 ===
let last_canvas_transform = { x: null, y: null, scale: null };


// === PDF.js 配置 ===
function main_init_pdfjs() {
    return DocLoader.init_pdfjs();
}

// 共享的动态加载 Promise：两个标签同时打开文档时只 import 一次。
let _pdfjs_load_promise = null;

/**
 * 启动期预加载 pdf.js（空闲时执行，不抢首屏）。
 *
 * 与 main_wait_pdfjs 共用同一个动态 import promise：预加载还在飞时用户就打开了
 * 文档，main_wait_pdfjs 等的是同一份，不会重复解析。失败时清掉 promise，
 * 首次打开仍会重试。
 */
function main_preload_pdfjs() {
    if (window.pdfjsLib || _pdfjs_load_promise) return _pdfjs_load_promise;
    const start = () => {
        if (window.pdfjsLib || _pdfjs_load_promise) return;
        _pdfjs_load_promise = import('./modules/pdf/pdf.min.mjs')
            .then(() => { DocLoader.init_pdfjs(); })
            .catch((e) => {
                console.error('[pdf] pdf.js 预加载失败:', e);
                _pdfjs_load_promise = null;   // 允许首次打开时重试
            });
    };
    // idle 调度：启动期的布局/首绘优先；timeout 保证忙时也会开始。
    if (typeof requestIdleCallback === 'function') requestIdleCallback(start, { timeout: 2000 });
    else setTimeout(start, 200);
    return null;
}

async function main_wait_pdfjs(maxWait = 10000) {
    // pdf.js 由启动期的 main_preload_pdfjs 统一预加载；这里保留等待式接口，
    // 预加载未完成（或失败重试）时仍然自己发起同一份动态 import。
    if (!window.pdfjsLib) {
        if (!_pdfjs_load_promise) {
            _pdfjs_load_promise = import('./modules/pdf/pdf.min.mjs').catch((e) => {
                console.error('[pdf] pdf.js 加载失败:', e);
                _pdfjs_load_promise = null;   // 允许下次重试
            });
        }
        await _pdfjs_load_promise;
    }
    return DocLoader.wait_pdfjs(maxWait);
}

// === 全局配置 ===

/**
 * 深浅色 = 跟随系统 时，系统一切换 data-mode 就变，画布底色是 JS 写 inline style 的
 * （不走 CSS 变量），所以必须在这里重刷。旧实现切主题是换 <link>，只有一次
 * theme_update_active 回调；新模式是常驻属性，漏掉这个监听就会出现
 * 「界面变暗了、画布还是白的」。
 */
ThemeManager.theme_on_mode_change((mode) => {
    const bg = ThemeManager.theme_fetch_canvas_bg_color();
    DRAW_CONFIG.canvasBgColor = bg;
    main_update_canvas_bg_color(bg);
    console.log('系统深浅色变化 →', mode, bg);
});

// === 工具粗细（画笔 / 橡皮）的唯一定义 ===
// 默认值、合法范围、DRAW_CONFIG 键与笔工具面板模式只在这里写一次：
// 启动回放（init.js）、工具栏预设、设置面板默认点、持久化全部从这里取。
// 范围取整数口径（预设输入框上限 100 / 200），且落在 Rust
// config_sanitize_value 允许的 0.5..500 之内。
const TOOL_SIZE_SPEC = Object.freeze({
    pen: Object.freeze({ key: 'penWidth', mode: 'comment', default: 5, min: 1, max: 100 }),
    eraser: Object.freeze({ key: 'eraserSize', mode: 'eraser', default: 15, min: 1, max: 200 }),
});
window.TOOL_SIZE_SPEC = TOOL_SIZE_SPEC;

const DRAW_CONFIG = {
    penColor: null,
    penWidth: TOOL_SIZE_SPEC.pen.default,
    penSizePresets: [2, 5, 10, 15, 21],
    eraserSize: TOOL_SIZE_SPEC.eraser.default,
    eraserSizePresets: [5, 15, 25, 38, 50],
    frameRateMode: 'high',
    // 拖拽平移松手后的惯性滑动（阅读器/小黑板 move 模式；主画布无拖拽平移不涉及）
    momentumEnabled: true,
    // 批注模式下两指缩放松手后的惯性滑动（默认关；移动模式双指始终无惯性）
    pinchMomentumEnabled: false,
    // 惯性速率档位：slow / normal / fast / ultra → 不同阻力（motion.js 的 DR_MOMENTUM_FRICTION）
    momentumLevel: 'normal',
    // 侧边栏缩略图 2x 超采样（默认关：1x 已够用，开多了占显存）
    sidebarThumbHighRes: false,
    minScale: 0.5,
    maxScale: 3,
    maxScaleImage: 4,
    canvasW: 1000,
    canvasH: 600,
    screenW: 0,
    screenH: 0,
    dprLimit: 2,
    dpr: 1,
    dynamicDprEnabled: true,
    dprMin: 1,
    dprMax: 4,
    dprStep: 0.25,
    imageSmoothingQuality: 'high',
    // baseDpr 由控制器从当前显示器 DPR 推导（全应用唯一 DPR 事实来源），
    // 运行期由 watch_display_dpr() 跟随显示器变化刷新。
    // 这里不再裸读 devicePixelRatio：该读取全应用只允许出现在控制器内。
    baseDpr: window.ResolutionController?.display_dpr?.() || 1,
    canvasBgColor: '#2a2a2a',
    penColors: [
        '#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4',
        '#3b82f6', '#6366f1', '#a855f7', '#ec4899', '#f43f5e',
        '#14b8a6', '#64748b', '#1e293b', '#000000', '#ffffff'
    ],
    penSmoothness: 0.8,
    penEffectMode: 'full',
    penMinWidthRatio: 0.4,
    // 真实笔感：独立宽度模型（压力 0.6–1.4 + 速度 + 首尾包络），
    // 开启时接管「钢笔效果」。默认关，旧路径逐位不变。
    penRealFeelEnabled: false,
    gestureFrameDelta: 60
};

// 选中第一号颜色作为默认笔色
if (DRAW_CONFIG.penColor === null && DRAW_CONFIG.penColors.length > 0) {
    DRAW_CONFIG.penColor = DRAW_CONFIG.penColors[0];
}

// 将配置暴露到全局，供 batch-draw.js 使用
window.DRAW_CONFIG = DRAW_CONFIG;

// 静态倍率 DPR（动态分辨率关闭时的固定倍率）由 ResolutionController 统一派生。
// 此处不再自持一份公式：base*limit 的算法只在控制器里存在一份，
// 外部任何地方都不得直写 DRAW_CONFIG.dpr。
function main_sync_static_dpr() {
    return window.ResolutionController
        ? window.ResolutionController.sync_static_dpr()
        : DRAW_CONFIG.dpr;
}
window.main_sync_static_dpr = main_sync_static_dpr;

function main_fetch_safe_scale() {
    return Math.max(0.001, state.scale || 1);
}
window.main_fetch_safe_scale = main_fetch_safe_scale;

// === 钢笔笔锋效果管理器 ===
// 使用曲面细分算法，根据速度和压感动态调整线宽
// 效果分级: full(完整) | limited(限制) | off(关闭)

class RealPenManager {
    constructor() {
        this.tessellator = null;
        this.cached_tessellated = new WeakMap();
    }

    init_tessellator() {
        if (!this.tessellator && window.penTessellator) {
            this.tessellator = window.penTessellator;
        }
    }
    
    reset() {
        this.invalidate_cache();
        this.init_tessellator();
    }
    
    update_position(x, y, timestamp) {
        return 0;
    }
    
    calc_line_width(baseWidth, velocity, pressure = 0.5) {
        const speedScale = Math.max(0.4, Math.min(2.5, baseWidth / 4));
        const maxSpeed = 2.5 * speedScale;
        const minSpeed = 0.2 * speedScale;
        const clamped = Math.max(0, Math.min(1, (velocity - minSpeed) / (maxSpeed - minSpeed)));
        const eased = clamped * clamped * (3 - 2 * clamped);
        const speedFactor = 1 - eased * 0.75;
        const pressureFactor = 0.85 + (pressure * 0.3);
        return baseWidth * speedFactor * pressureFactor;
    }

    build_tessellated_stroke(stroke, mode = null) {
        this.init_tessellator();
        if (!this.tessellator) return null;
        
        const effect_mode = mode || DRAW_CONFIG.penEffectMode || 'off';
        if (effect_mode === 'off') return null;
        
        if (this.cached_tessellated.has(stroke)) {
            return this.cached_tessellated.get(stroke);
        }
        
        const points = stroke.points;
        const base_width = stroke.lineWidth || DRAW_CONFIG.penWidth;
        const color = stroke.color || DRAW_CONFIG.penColor;
        const storedWidths = stroke.storedWidths;
        
        if (!points || points.length < 1) return null;

        // 有存储宽度时：直接构建 segments，绕过 tessellator 的速度重算
        // 存储宽度来自 batch-draw 的实时计算（含真实指针时序），确保与预览完全一致
        if (storedWidths && storedWidths.length === points.length) {
            const raw = [{ x: points[0].fromX, y: points[0].fromY }];
            for (let i = 0; i < points.length; i++) {
                raw.push({ x: points[i].toX, y: points[i].toY });
            }
            if (raw.length < 2) return null;

            const segments = [];
            for (let i = 0; i < storedWidths.length; i++) {
                segments.push({
                    x1: raw[i].x, y1: raw[i].y,
                    x2: raw[i + 1].x, y2: raw[i + 1].y,
                    line_width: storedWidths[i]
                });
            }

            const result = { segments, color };
            if (result) {
                this.cached_tessellated.set(stroke, result);
            }
            return result;
        }

        // 无存储宽度：走标准 tessellator 速度重算路径
        const raw = [{ x: points[0].fromX, y: points[0].fromY }];
        for (let i = 0; i < points.length; i++) {
            raw.push({ x: points[i].toX, y: points[i].toY });
        }
        if (raw.length < 2) return null;

        const filtered = [raw[0]];
        for (let i = 1; i < raw.length; i++) {
            const prev = filtered[filtered.length - 1];
            const curr = raw[i];
            const dx = curr.x - prev.x;
            const dy = curr.y - prev.y;
            if (dx * dx + dy * dy >= 1) {
                filtered.push(curr);
            }
        }
        if (filtered.length < 2) return null;

        const input_points = filtered;
        if (input_points.length < 2) return null;

        // limited 模式回退：使用常量宽度，不经过速度重算
        if (effect_mode === 'limited') {
            const segments = [];
            for (let i = 0; i < input_points.length - 1; i++) {
                segments.push({
                    x1: input_points[i].x, y1: input_points[i].y,
                    x2: input_points[i + 1].x, y2: input_points[i + 1].y,
                    line_width: base_width
                });
            }
            if (segments.length > 0) {
                const result = { segments, color };
                this.cached_tessellated.set(stroke, result);
                return result;
            }
            return null;
        }

        const stroke_data = [];
        for (let i = 0; i < input_points.length; i++) {
            if (i === 0) {
                stroke_data.push({ fromX: input_points[i].x, fromY: input_points[i].y, toX: input_points[i].x, toY: input_points[i].y });
            } else {
                const prev = input_points[i - 1];
                stroke_data.push({ fromX: prev.x, fromY: prev.y, toX: input_points[i].x, toY: input_points[i].y });
            }
        }

        const result = this.tessellator.tessellator_build_stroke_from_stroke_data(
            { points: stroke_data, lineWidth: base_width, color },
            { density: 1, noStartTaper: stroke.noStartTaper }
        );
        
        if (result) {
            this.cached_tessellated.set(stroke, result);
        }
        return result;
    }

    render_tessellated_stroke(ctx, tessellated_stroke, scaleRatio = 1) {
        this.init_tessellator();
        if (!this.tessellator || !tessellated_stroke) return false;
        
        this.tessellator.tessellator_render_stroke(ctx, tessellated_stroke, scaleRatio);
        return true;
    }
    
    invalidate_cache() {
        this.cached_tessellated = new WeakMap();
        // 细分对象被丢弃后，tessellator 里以旧细分对象为键的 runs 已不可达，
        // 连同体积配额计数一起清掉（否则配额被死条目永久占用）
        if (this.tessellator) this.tessellator.reset_runs_cache();
    }
}

const realPenManager = new RealPenManager();

function main_stroke_clone(strokes, deep = false) {
    if (!strokes || strokes.length === 0) return [];
    if (deep) {
        return strokes.map(stroke => ({
            type: stroke.type,
            points: stroke.points ? stroke.points.map(p => ({ ...p })) : [],
            color: stroke.color,
            lineWidth: stroke.lineWidth,
            eraserSize: stroke.eraserSize,
            eraserSizeRaw: stroke.eraserSizeRaw,
            scale: stroke.scale,
            bounds: stroke.bounds ? { ...stroke.bounds } : undefined,
            variableWidths: stroke.variableWidths ? [...stroke.variableWidths] : null,
            storedWidths: stroke.storedWidths ? [...stroke.storedWidths] : undefined,
            noStartTaper: stroke.noStartTaper,
            savedStrokeHistory: stroke.savedStrokeHistory ? main_stroke_clone(stroke.savedStrokeHistory, true) : undefined,
            savedBaseImageURL: stroke.savedBaseImageURL
        }));
    }
    return strokes.map(stroke => ({
        type: stroke.type,
        points: stroke.points,
        color: stroke.color,
        lineWidth: stroke.lineWidth,
        eraserSize: stroke.eraserSize,
        eraserSizeRaw: stroke.eraserSizeRaw,
        scale: stroke.scale,
        bounds: stroke.bounds,
        variableWidths: stroke.variableWidths,
        storedWidths: stroke.storedWidths,
        noStartTaper: stroke.noStartTaper,
        savedStrokeHistory: stroke.savedStrokeHistory,
        savedBaseImageURL: stroke.savedBaseImageURL
    }));
}

function main_main_stroke_clone_deep(strokes) {
    return main_stroke_clone(strokes, true);
}

// StrokeQuadTree —— 四叉树空间索引，用于快速查找与脏区域相交的笔画
class StrokeQuadTree {
    constructor(boundary, capacity = 8, maxDepth = 6, depth = 0) {
        this.boundary = boundary;
        this.capacity = capacity;
        this.maxDepth = maxDepth;
        this.depth = depth;
        this.strokes = [];
        this.children = null;
        // 节点范围构造后不再改变。相交判定是全部热点中调用最频繁的一处
        // （一次 build 里被调用数十万次），把右/下边界预先算成数字，
        // 省掉判定里每次重复的加法与属性读取。
        this._bx = boundary.x;
        this._by = boundary.y;
        this._br = boundary.x + boundary.width;
        this._bb = boundary.y + boundary.height;
    }

    /**
     * 把包围盒归一化成 4 个数字。历史实现容忍两种形状（{minX..} 或 {x,width..}），
     * 而这份归一化此前发生在**每个节点的每次**相交判定里 —— 同一笔画的包围盒
     * 在一次插入中会被归一化 5^depth 次。抽到入口只做一次，判定退化为纯数值比较。
     */
    static _normalize(b) {
        if (b.minX != null) {
            return { minX: b.minX, maxX: b.maxX, minY: b.minY, maxY: b.maxY };
        }
        return { minX: b.x, maxX: b.x + b.width, minY: b.y, maxY: b.y + b.height };
    }

    /** 已归一化包围盒与本节点范围的相交判定（padding 5，与旧实现逐字一致） */
    _hits_norm(nb) {
        return !(nb.maxX + 5 < this._bx ||
                 nb.minX - 5 > this._br ||
                 nb.maxY + 5 < this._by ||
                 nb.minY - 5 > this._bb);
    }

    insert(stroke) {
        if (!stroke.bounds) return false;
        return this._insert_norm(stroke, StrokeQuadTree._normalize(stroke.bounds));
    }

    /** 插入递归实现：入参须为已归一化包围盒，避免逐层重复归一化 */
    _insert_norm(stroke, nb) {
        if (!this._hits_norm(nb)) return false;

        if (this.children) {
            return this.insert_to_children_norm(stroke, nb);
        }

        this.strokes.push(stroke);

        if (this.strokes.length > this.capacity && this.depth < this.maxDepth) {
            this.subdivide();
        }

        return true;
    }

    insert_to_children(stroke) {
        if (!stroke.bounds) return false;
        return this.insert_to_children_norm(stroke, StrokeQuadTree._normalize(stroke.bounds));
    }

    insert_to_children_norm(stroke, nb) {
        let inserted = false;
        for (const child of this.children) {
            if (child._insert_norm(stroke, nb)) {
                inserted = true;
            }
        }
        return inserted;
    }

    subdivide() {
        const { x, y, width, height } = this.boundary;
        const hw = width / 2;
        const hh = height / 2;

        this.children = [
            new StrokeQuadTree({ x, y, width: hw, height: hh }, this.capacity, this.maxDepth, this.depth + 1),
            new StrokeQuadTree({ x: x + hw, y, width: hw, height: hh }, this.capacity, this.maxDepth, this.depth + 1),
            new StrokeQuadTree({ x, y: y + hh, width: hw, height: hh }, this.capacity, this.maxDepth, this.depth + 1),
            new StrokeQuadTree({ x: x + hw, y: y + hh, width: hw, height: hh }, this.capacity, this.maxDepth, this.depth + 1)
        ];

        for (const stroke of this.strokes) {
            if (!stroke.bounds) continue;
            this.insert_to_children_norm(stroke, StrokeQuadTree._normalize(stroke.bounds));
        }
        this.strokes = [];
    }

    query(range, found = new Set()) {
        return this._query_norm(StrokeQuadTree._normalize(range), found);
    }

    _query_norm(nb, found) {
        if (!this._hits_norm(nb)) return found;

        for (const stroke of this.strokes) {
            if (this._stroke_hits_norm(stroke, nb)) {
                found.add(stroke);
            }
        }

        if (this.children) {
            for (const child of this.children) {
                child._query_norm(nb, found);
            }
        }

        return found;
    }

    intersects(bounds) {
        return this._hits_norm(StrokeQuadTree._normalize(bounds));
    }

    /**
     * 笔画与本节点范围的相交判定。
     * 入参为已归一化范围：改造前这里直接读 range.x / range.x + range.width，
     * 全应用唯一的调用方（tile-renderer 的 rebuild_tile）传的正是
     * {x, y, width, height} 形状，故语义完全一致。
     */
    _stroke_hits_norm(stroke, nb) {
        if (!stroke.bounds) return true;
        const padding = Math.max(stroke.lineWidth || 5, stroke.eraserSize || 5);
        return !(stroke.bounds.maxX + padding < nb.minX ||
                 stroke.bounds.minX - padding > nb.maxX ||
                 stroke.bounds.maxY + padding < nb.minY ||
                 stroke.bounds.minY - padding > nb.maxY);
    }

    stroke_intersects(stroke, range) {
        return this._stroke_hits_norm(stroke, StrokeQuadTree._normalize(range));
    }

    clear() {
        this.strokes = [];
        this.children = null;
    }

    build(strokes) {
        this.clear();
        for (const stroke of strokes) {
            this.insert(stroke);
        }
    }
}

// 全局四叉树索引
let strokeQuadTree = null;

// === 全局状态 ===

let state = {
    drawMode: 'move',
    isDrawing: false,
    isDragging: false,
    isScaling: false,
    isZooming: false,         // 双指缩放进行中，用于延迟 tile/overlay 更新
    canvasX: 0,
    canvasY: 0,
    scale: 1,
    lastX: 0,
    lastY: 0,
    startDragX: 0,
    startDragY: 0,
    _pinchResidualDrag: false,
    _pinchResidualDragFingerId: null,
    startScale: 1,
    startDistanceSq: 0,
    startScaleX: 0,
    startScaleY: 0,
    startCanvasX: 0,
    startCanvasY: 0,
    startFinger0CX: 0,
    startFinger0CY: 0,

    // 弹性 overscroll 状态
    _isOverscrolling: false,
    _overscrollDisplayX: 0,
    _overscrollDisplayY: 0,

    // 惯性（动量）系统
    _gestureVx: 0,
    _gestureVy: 0,
    _lastCanvasX: 0,
    _lastCanvasY: 0,
    _momentumRaf: null,

    strokeHistory: [],
    baseImageURL: null,
    baseImageObj: null,
    baseImageLoadId: 0,
    moveBound: {
        minX: 0, maxX: 0,
        minY: 0, maxY: 0
    },
    currentImage: null,
    imageList: [],
    currentImageIndex: -1,
    fileList: [],
    currentFolderIndex: -1,
    currentFolderPageIndex: -1,
    loadingPdfMd5: new Set(),
    loadedPages: new Set(),
    currentPressure: 0.5,
    currentVelocity: 0,
    currentLineWidth: 0,
    lastLineWidth: 0,
    settingsOpen: false
};

// === 源ID管理系统 ===
// 统一管理所有源（摄像头、图片、文档）的缩放和批注数据

let sourceIdCounters = {
    pic: 0,
    doc: 0
};

const _MD5_SINE_TABLE = Array.from({ length: 64 }, (_, i) =>
    Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0
);
const _MD5_SHIFTS = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
];

// MD5 统一实现：同步与流式两条路径共用同一套「常数级 scratch + 压缩函数」，
// 保证逐位一致。原同步实现会分配一份与文件大小成正比的 padded 副本（O(M) 内存），
// 大文档（数百 MB）导入时即 OOM；这里改成流式分块， scratch 固定 128/64/64 字节。
const _md5_add32 = (a, b) => (a + b) >>> 0;
const _md5_rotl = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;
const _md5_pad = new Uint8Array(128);   // 前 64B：单块补齐；后 64B：used>=56 时的第二块
const _md5_tail = new Uint8Array(64);   // 不足一块的尾部 + 0x80 + 长度
const _md5_m = new Uint32Array(16);     // 压缩函数复用的消息字（避免每块分配）

function _md5_compress(st, block, off) {
    const m = _md5_m;
    for (let i = 0; i < 16; i++) {
        const j = off + i * 4;
        m[i] = (block[j] | (block[j + 1] << 8) | (block[j + 2] << 16) | (block[j + 3] << 24)) >>> 0;
    }
    let a = st.a, b = st.b, c = st.c, d = st.d;
    const shifts = _MD5_SHIFTS;
    const table = _MD5_SINE_TABLE;
    for (let i = 0; i < 64; i++) {
        let f, g;
        if (i < 16) { f = (b & c) | (~b & d); g = i; }
        else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
        else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
        else { f = c ^ (b | ~d); g = (7 * i) % 16; }
        const tmp = d;
        d = c;
        c = b;
        b = _md5_add32(b, _md5_rotl(_md5_add32(_md5_add32(a, f >>> 0),
            _md5_add32(table[i], m[g])), shifts[i]));
        a = tmp;
    }
    st.a = _md5_add32(st.a, a);
    st.b = _md5_add32(st.b, b);
    st.c = _md5_add32(st.c, c);
    st.d = _md5_add32(st.d, d);
}

function _md5_new_state() {
    return { a: 0x67452301, b: 0xefcdab89, c: 0x98badcfe, d: 0x10325476,
        len: 0, buf: new Uint8Array(64), bufLen: 0 };
}

function _md5_update(st, data) {
    if (!data || !data.length) return;
    st.len += data.length;
    let pos = 0;
    if (st.bufLen > 0) {
        const take = Math.min(64 - st.bufLen, data.length);
        st.buf.set(data.subarray(0, take), st.bufLen);
        st.bufLen += take;
        pos = take;
        if (st.bufLen === 64) { _md5_compress(st, st.buf, 0); st.bufLen = 0; }
    }
    while (pos + 64 <= data.length) { _md5_compress(st, data, pos); pos += 64; }
    if (pos < data.length) { st.buf.set(data.subarray(pos), 0); st.bufLen = data.length - pos; }
}

function _md5_final_hex(st) {
    const bitLo = (st.len * 8) >>> 0;                 // 字节数 < 2^29 时的低位
    const bitHi = Math.floor(st.len / 0x20000000);    // len >> 29（bit 长度高 32 位）
    _md5_pad.fill(0);
    _md5_pad[0] = 0x80;
    for (let i = 0; i < 8; i++) {
        const byte = i < 4 ? (bitLo >>> (i * 8)) & 0xff : (bitHi >>> ((i - 4) * 8)) & 0xff;
        _md5_pad[56 + i] = byte;
        _md5_pad[120 + i] = byte;
    }
    const used = st.bufLen;
    if (used < 56) {
        _md5_tail.fill(0);
        if (used > 0) _md5_tail.set(st.buf.subarray(0, used), 0);
        _md5_tail[used] = 0x80;
        for (let i = 0; i < 8; i++) _md5_tail[56 + i] = _md5_pad[56 + i];
        _md5_compress(st, _md5_tail, 0);
    } else {
        _md5_tail.fill(0);
        _md5_tail.set(st.buf.subarray(0, used), 0);
        _md5_tail[used] = 0x80;
        _md5_compress(st, _md5_tail, 0);
        _md5_compress(st, _md5_pad, 64);
    }
    const word_to_hex = (word) => {
        let out = '';
        for (let i = 0; i < 4; i++) out += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
        return out;
    };
    return word_to_hex(st.a) + word_to_hex(st.b) + word_to_hex(st.c) + word_to_hex(st.d);
}

function main_calculate_md5(bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const st = _md5_new_state();
    _md5_update(st, data);
    return _md5_final_hex(st);
}

async function main_calculate_md5_streaming(bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const st = _md5_new_state();
    const CHUNK = 1024 * 1024;   // 1MB 分块：内存恒定，且不长时间霸占主线程
    let blocks = 0;
    for (let off = 0; off < data.length; off += CHUNK) {
        _md5_update(st, data.subarray(off, Math.min(off + CHUNK, data.length)));
        // 每 4MB 让出一次事件循环（大文件导入时进度条/交互不被哈希阻塞）
        if (++blocks % 4 === 0) await new Promise(r => setTimeout(r, 0));
    }
    return _md5_final_hex(st);
}

let currentSourceId = null;

// === 文件哈希统一入口：体积阈值 + 流式 + 会话备忘 ===
// 小文件走同步（无调度开销），大文件走流式（常数内存 + 让出主线程）。
// 同一路径+大小在本次会话内备忘，重复打开不再重算整份字节。
const _MD5_STREAM_THRESHOLD = 4 * 1024 * 1024;
const _FILE_HASH_MEMO_MAX = 128;
const _fileHashMemo = new Map();   // filePath -> { size, fp, md5 }（fp=首尾采样指纹）
// 会话备忘的 O(1) 内容指纹：采首尾各 32B + 长度。
// 只按「路径 + size」备忘会在「同路径同大小但内容被覆盖」时复用旧 md5 ——
// main_check_file_open 会据此误判为「已打开」而吞掉新文件内容。
function _hash_fingerprint(bytes) {
    const n = bytes.length;
    let h = (n * 2654435761) >>> 0;
    const edge = Math.min(32, n);
    for (let i = 0; i < edge; i++) {
        h = Math.imul(h ^ bytes[i], 16777619) >>> 0;
        h = Math.imul(h ^ bytes[n - 1 - i], 16777619) >>> 0;
    }
    return h;
}

// === 文档内容身份：采样指纹 + 旧 MD5 映射 ===
// 打开 PDF 走 URL 流式时整份 MD5 只能在后台算，打开那一刻 fileMd5 是 null。
// 采样指纹由 Rust 同步算出（大小 + 头/中/尾固定块，成本与文件大小无关），
// 用来在 MD5 到达前稳定标识文档；映射表把「采样指纹 → 已验证的完整 MD5」
// 持久化，升级前写下的 md5_<md5> 批注缓存因此仍能命中，而不是永久失联。
const FILE_IDENTITY_KEY = 'viewstage_file_identity_v1';
const FILE_IDENTITY_MAX = 256;

function main_valid_identity_md5(v) {
    return (typeof v === 'string' && /^[0-9a-f]{32}$/.test(v)) ? v : null;
}

/** file_fingerprint 命令返回 { algo, size, hex }；只接受 32 位十六进制摘要。 */
function main_valid_fingerprint(v) {
    if (typeof v === 'string') return main_valid_identity_md5(v);
    if (v && typeof v === 'object') return main_valid_identity_md5(v.hex);
    return null;
}

function main_identity_read() {
    try {
        const raw = JSON.parse(window.localStorage?.getItem(FILE_IDENTITY_KEY) || '{}');
        if (raw && typeof raw === 'object' && raw.by_fp && typeof raw.by_fp === 'object') return raw;
    } catch (_) {}
    return { by_fp: {} };
}

/** fp → 已验证 MD5。同一 fp 出现两份不同 MD5 时视为采样碰撞，永久拒绝该 fp。 */
function main_identity_lookup(fp) {
    if (!fp) return null;
    const entry = main_identity_read().by_fp[fp];
    if (!entry || entry.ambiguous) return null;
    return main_valid_identity_md5(entry.md5);
}

function main_identity_record(fp, md5, filePath) {
    if (!fp || !main_valid_identity_md5(md5)) return;
    const index = main_identity_read();
    const prev = index.by_fp[fp];
    if (prev?.ambiguous) return; // 一旦判定碰撞就不再复活
    if (prev && prev.md5 && prev.md5 !== md5) {
        // 采样区间外的差异不可见：同一个 fp 对应两个不同 MD5 就是碰撞的实证。
        // 标记后 lookup 永远返回 null（退回路径 id），绝不把批注指向另一份文档。
        index.by_fp[fp] = { ambiguous: true, md5: null, path: filePath || prev.path || null, t: Date.now() };
        console.warn('[pdf-identity] 采样指纹碰撞，已弃用该指纹:', fp);
    } else {
        index.by_fp[fp] = { md5, path: filePath || prev?.path || null, t: Date.now() };
    }
    const keys = Object.keys(index.by_fp);
    if (keys.length > FILE_IDENTITY_MAX) {
        keys.sort((a, b) => (index.by_fp[a]?.t || 0) - (index.by_fp[b]?.t || 0));
        for (const k of keys.slice(0, keys.length - FILE_IDENTITY_MAX)) delete index.by_fp[k];
    }
    try { window.localStorage?.setItem(FILE_IDENTITY_KEY, JSON.stringify(index)); } catch (_) {}
}

/**
 * 完整 MD5 到达：只追加别名（以及持久映射），绝不改已锁定的主 id。
 * @returns {boolean} 是否被接受，供调用方决定要不要重写 last-doc。
 */
function main_apply_document_md5(folder, md5) {
    const valid = main_valid_identity_md5(md5);
    if (!folder || !valid) return false;
    folder.fileMd5 = valid;
    const alias = `md5_${valid}`;
    const aliases = folder._annotations_cache_aliases;
    if (Array.isArray(aliases) && !aliases.includes(alias)) aliases.unshift(alias);
    if (folder.fileFingerprint) {
        main_identity_record(folder.fileFingerprint, valid, folder.filePath || folder.reloadPath);
    }
    return true;
}

/** 采样指纹到达（可能在打开之后）：补字段/别名，并把迟到的 MD5 映射补齐。 */
function main_note_folder_fingerprint(folder, fp) {
    if (!folder || !fp) return;
    if (!folder.fileFingerprint) folder.fileFingerprint = fp;
    if (!folder._identityMd5) folder._identityMd5 = main_identity_lookup(fp);
    if (folder.fileMd5) main_identity_record(fp, folder.fileMd5, folder.filePath || folder.reloadPath);
    const alias = `fp_${fp}`;
    const aliases = folder._annotations_cache_aliases;
    if (Array.isArray(aliases) && !aliases.includes(alias)) aliases.push(alias);
}

/** 结算来源里的指纹承诺（O(1)，失败返回 null 由调用方退回路径 id）。 */
async function main_resolve_fingerprint(source) {
    if (!source) return null;
    const direct = main_valid_fingerprint(source.fingerprint);
    if (direct) return direct;
    if (source.fingerprintPromise) {
        try { return main_valid_fingerprint(await source.fingerprintPromise); } catch (_) { return null; }
    }
    return null;
}

async function main_file_md5(uint8Array, filePath = null) {
    const fp = filePath ? _hash_fingerprint(uint8Array) : 0;
    if (filePath) {
        const memo = _fileHashMemo.get(filePath);
        if (memo && memo.size === uint8Array.length && memo.fp === fp) return memo.md5;
    }
    const md5 = uint8Array.length >= _MD5_STREAM_THRESHOLD
        ? await main_calculate_md5_streaming(uint8Array)
        : main_calculate_md5(uint8Array);
    if (filePath) {
        if (_fileHashMemo.size >= _FILE_HASH_MEMO_MAX) {
            _fileHashMemo.delete(_fileHashMemo.keys().next().value);
        }
        _fileHashMemo.set(filePath, { size: uint8Array.length, fp, md5 });
    }
    return md5;
}

/**
 * 读文件 + 算哈希的原生快路径。
 * Rust 读一次文件、算一次 MD5，字节以 binary IPC 回传（前端拿 ArrayBuffer），
 * 哈希按 path+size+mtime 缓存后由 file_hash_take 取回。
 * 任何一步失败都回退到 fs.readFile + main_file_md5 —— 新命令只是加速，不承担正确性。
 */
async function main_load_pdf_bytes(filePath) {
    const core = window.__TAURI__?.core;
    if (core?.invoke) {
        try {
            const buffer = await core.invoke('file_read_with_hash', { path: filePath });
            if (buffer instanceof ArrayBuffer) {
                const md5 = await core.invoke('file_hash_take', { path: filePath });
                if (typeof md5 === 'string' && /^[0-9a-f]{32}$/.test(md5)) {
                    return { bytes: new Uint8Array(buffer), md5, native: true };
                }
            }
        } catch (e) {
            console.warn('[native-io] 原生读取失败，回退前端路径:', e);
        }
    }
    const { fs } = window.__TAURI__;
    const fileData = await fs.readFile(filePath);
    const bytes = fileData instanceof Uint8Array ? fileData : new Uint8Array(fileData);
    const md5 = await main_file_md5(bytes, filePath);
    return { bytes, md5, native: false };
}

/**
 * Word 导入的读取入口：原生转换命令按路径自己读文件，这里只需要 MD5。
 *
 * 旧写法对 Word 也走 main_load_pdf_bytes：file_read_with_hash 把**整份** Word
 * 文件经 IPC 搬进前端，随后 nativeRead 分支又把它整个丢掉（fileDataForConvert
 * 只在回退路径才 Array.from）。一份 50MB 的 docx 就是 50MB 的无用 IPC 搬运与
 * 一份前端 ArrayBuffer 峰值。file_hash_compute 只回 32 字符，而且带
 * path+size+mtime 会话缓存（重开同一文件零读盘）。
 *
 * 回退路径保持原样：哈希拿不到时仍走 main_load_pdf_bytes（字节 + md5），
 * 旧的字节转换命令需要那份字节。任何一步失败都以旧路径为准，不承担正确性。
 * @returns {Promise<{bytes: Uint8Array|null, md5: string, nativeRead: boolean}>}
 */
async function main_read_word_source(filePath) {
    const core = window.__TAURI__?.core;
    if (core?.invoke) {
        try {
            const md5 = await core.invoke('file_hash_compute', { path: filePath });
            if (typeof md5 === 'string' && /^[0-9a-f]{32}$/.test(md5)) {
                return { bytes: null, md5, nativeRead: true };
            }
        } catch (e) {
            console.warn('[word-io] 原生哈希失败，回退整份读取:', e);
        }
    }
    const payload = await main_load_pdf_bytes(filePath);
    return { bytes: payload.bytes, md5: payload.md5, nativeRead: payload.native };
}

/**
 * 取得 pdf.js 的文档来源：优先本地 loopback HTTP URL（阶段 B），
 * 失败回退原来的字节路径。哈希另起后台命令，绝不占首屏关键路径。
 *
 * @returns {Promise<{url?:string, data?:Uint8Array, md5?:string}>}
 */
async function main_get_pdf_source(filePath) {
    const core = window.__TAURI__?.core;
    if (core?.invoke) {
        try {
            window.__vpOpenTrace?.mark?.('source:start');
            // 采样指纹与流服务并行启动：O(1) 读 ~1MB，打开流程稍后（建 folder 时）结算。
            // 失败只退回路径 id，不阻断打开。
            const fingerprintPromise = core.invoke('file_fingerprint', { path: filePath })
                .then((r) => main_valid_fingerprint(r))
                .catch((e) => {
                    console.warn('[pdf-fingerprint] 采样指纹失败，退回路径 id:', e);
                    return null;
                });
            const info = await core.invoke('file_stream_start', { path: filePath });
            const url = info?.url;
            const size = Number(info?.size) || 0;
            if (typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//.test(url)) {
                // 后台算哈希（只回 32 字符，192MB 的字节不再经 IPC 搬一次）。
                // 返回 promise 让调用方在哈希到达后回填 folder.fileMd5。
                // 大文档偶发哈希失败不能静默吞掉：Rust 侧已经分块读 + 一次重试，
                // 这里再试一次；仍失败才返回 null，批注缓存会走稳定路径 id（不依赖 md5）。
                const validMd5 = (md5) => (typeof md5 === 'string' && /^[0-9a-f]{32}$/.test(md5)) ? md5 : null;
                const computeHash = async () => {
                    try {
                        return validMd5(await core.invoke('file_hash_compute', { path: filePath }));
                    } catch (e) {
                        console.warn('[pdf-hash] 后台哈希失败，重试一次:', e);
                        try {
                            return validMd5(await core.invoke('file_hash_compute', { path: filePath }));
                        } catch (e2) {
                            console.warn('[pdf-hash] 后台哈希二次失败，改用稳定路径 id（批注不受影响）:', e2);
                            return null;
                        }
                    }
                };
                const hashPromise = computeHash();
                window.__vpOpenTrace?.mark?.('source:ready', { size, ranged: true, path: filePath });
                return { url, size, chunkSize: pdfjs_range_chunk(size), hashPromise, fingerprintPromise, streamPath: filePath };
            }
        } catch (e) {
            console.warn('[pdf-stream] 本地流服务不可用，回退字节路径:', e);
        }
    }
    const payload = await main_load_pdf_bytes(filePath);
    window.__vpOpenTrace?.mark?.('source:ready', { size: payload.bytes?.length || 0, ranged: false, path: filePath });
    return { data: payload.bytes, md5: payload.md5 };
}

/**
 * 归还一条 loopback 流登记。
 *
 * PDF_STREAM 在 Rust 侧按路径常驻，谁登记谁负责停：标签关闭 / 打开失败时必须还回去，
 * 否则每打开过一个不同的文件就永久多一条登记（token + 计数器）到进程退出。
 *
 * 只在**没有别的标签**还用同一路径时才真的停：关掉一个标签不能把另一个标签
 * 正在 Range 读取的 URL 打死。占位标签还没有 _streamPath，但它的 reloadPath
 * 就是即将登记的路径，所以两个字段都算「仍在使用」。
 */
function main_release_pdf_stream(streamPath) {
    if (!streamPath) return;
    const stillUsed = (state.fileList || []).some(
        f => f && (f._streamPath === streamPath || f.reloadPath === streamPath));
    if (stillUsed) return;
    // 非 Tauri 环境（浏览器里直接开 index.html 调试）invoke 不存在：
    // 整链都可选，不能对 undefined 调 .catch。
    window.__TAURI__?.core?.invoke('file_stream_stop', { path: streamPath })?.catch?.(() => {});
}

/** 把来源挂到 pdfDoc：URL 给渲染 worker 自取；字节路径保留 transfer 快路 */
function main_attach_pdf_source(pdfDoc, source) {
    if (!pdfDoc || !source) return pdfDoc;
    // 系统字体补全开关随文档走：渲染 worker 据此决定用 FontFace 路径（能正确显示
    // 未嵌入字体的特殊字符），不必把每页渲染赶回主线程。
    Object.defineProperty(pdfDoc, '_vpUseSystemFonts', {
        value: window.__systemFontFallback === true, writable: true, configurable: true, enumerable: false
    });
    if (source.url) {
        Object.defineProperty(pdfDoc, '_vpPdfUrl', {
            value: source.url, writable: true, configurable: true, enumerable: false
        });
        // 分片大小随文档走：渲染线程宿主要把它转交给渲染 worker，
        // 否则 worker 用 BASE_OPTIONS 里的固定值，与主线程口径不一致。
        if (Number(source.chunkSize) > 0) {
            Object.defineProperty(pdfDoc, '_vpRangeChunk', {
                value: source.chunkSize, writable: true, configurable: true, enumerable: false
            });
        }
    } else if (source.data) {
        main_attach_worker_source(pdfDoc, source.data);
    }
    return pdfDoc;
}

/**
 * 按路径快速去重（md5 走后台，来不及在打开前判定）。
 *
 * ⚠️ 必须跳过 is_loading 的占位标签：调用方在打开前刚 push 了一个同路径占位，
 * 不加这个判断会把自己认成「已打开」，main_switch_to_tab 后直接 return ——
 * 表现就是「点开文档，立刻回主页」。_loadingPaths 同理：那是本次导入自己加的标记，
 * 不能当去重依据。只认**已完成加载**的同路径标签。
 */
function main_check_file_open_path(filePath) {
    const found = (state.fileList || []).findIndex(
        f => f && !f.is_loading && f.filePath === filePath);
    if (found !== -1) {
        main_switch_to_tab(found);
        return true;
    }
    return false;
}

/**
 * 把「原始文件字节」挂到 pdfDoc 上，供渲染 Worker 直接 transfer。
 *
 * 关键在所有权：getDocument 收到的必须是 **副本** —— pdf.js 自己的 worker
 * 可能 transfer/detach 传入的 buffer；原始那份留在主线程没人持有，才能安全地
 * 移交给渲染 Worker。这样原本 Worker 装载时的 getData() + set() 两次全量拷贝
 * 就省掉了（45MB 扫描版每开一次省约 90MB 临时分配）。
 *
 * 非完整视图（有 byteOffset 或底层 buffer 更大）不能整体 transfer，
 * 直接不挂，Worker 会走原来的复制回退。
 */
function main_attach_worker_source(pdfDoc, bytes) {
    if (!pdfDoc || !(bytes instanceof Uint8Array)) return pdfDoc;
    if (bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength) return pdfDoc;
    Object.defineProperty(pdfDoc, '_vpSourceBytes', {
        value: bytes, writable: true, configurable: true, enumerable: false
    });
    return pdfDoc;
}

// Word 转换要把 Uint8Array 经 Tauri IPC(JSON) 传给 Rust：JSON 会把 TypedArray
// 序列化成 {"0":..}，因此必须 Array.from 成普通数组。这一步本身改不动（要改
// 得动 Rust 端），能守的是转换前的体积上限：超限直接给可读提示，不让窗口 OOM/卡死。
const _WORD_MAX_BYTES = 50 * 1024 * 1024;

let sourceDataStore = {};

const MAX_SOURCE_CACHE = 50;

// 生成源ID
function main_create_source_id(type, pageIndex = null) {
    if (type === 'cam') {
        return 'cam';
    } else if (type === 'pic') {
        sourceIdCounters.pic++;
        return `pic-${sourceIdCounters.pic}`;
    } else if (type === 'doc') {
        if (pageIndex !== null && pageIndex !== undefined) {
            return `doc-${sourceIdCounters.doc}-${pageIndex}`;
        } else {
            console.error('[错误] main_create_source_id: 文档类型必须提供pageIndex参数');
            sourceIdCounters.doc++;
            return `doc-${sourceIdCounters.doc}-unknown`;
        }
    }
    
    console.error(`[错误] main_create_source_id: 未知的类型参数: ${type}`);
    return `unknown-${Date.now()}`;
}

// 保存当前源数据
function main_save_current_source_data() {
    if (!currentSourceId) return;
    
    const keys = Object.keys(sourceDataStore);
    if (keys.length >= MAX_SOURCE_CACHE && !sourceDataStore[currentSourceId]) {
        let oldestKey = null;
        let oldestTime = Infinity;
        
        for (const key of keys) {
            if (sourceDataStore[key].timestamp < oldestTime) {
                oldestTime = sourceDataStore[key].timestamp;
                oldestKey = key;
            }
        }
        
        if (oldestKey) {
            delete sourceDataStore[oldestKey];
            console.log(`[源管理] 缓存已满,移除最旧的源: ${oldestKey}`);
        }
    }
    
    sourceDataStore[currentSourceId] = {
        scale: state.scale,
        canvasX: state.canvasX,
        canvasY: state.canvasY,
        strokeHistory: main_main_stroke_clone_deep(state.strokeHistory),
        baseImageURL: state.baseImageURL,
        timestamp: Date.now()
    };
    
    console.log(`[源管理] 保存数据: ${currentSourceId}, 缩放: ${state.scale.toFixed(2)}, 笔画: ${state.strokeHistory.length}`);
}

// 加载指定源数据
function main_load_source_data(sourceId) {
    if (!sourceId) {
        console.warn('[源管理] main_load_source_data: sourceId为空,跳过加载');
        return;
    }
    
    const data = sourceDataStore[sourceId];
    if (data) {
        state.scale = data.scale || 1;
        state.canvasX = data.canvasX || -(DRAW_CONFIG.canvasW - DRAW_CONFIG.screenW) / 2;
        state.canvasY = data.canvasY || -(DRAW_CONFIG.canvasH - DRAW_CONFIG.screenH) / 2;
        state.strokeHistory = main_main_stroke_clone_deep(data.strokeHistory || []);
        state.baseImageURL = data.baseImageURL || null;
        state.baseImageObj = null;
        history_delete_all();
        
        data.timestamp = Date.now();
        
        console.log(`[源管理] 加载数据: ${sourceId}, 缩放: ${state.scale.toFixed(2)}, 笔画: ${state.strokeHistory.length}`);
    } else {
        // 新源，使用默认值
        state.scale = 1;
        state.canvasX = -(DRAW_CONFIG.canvasW - DRAW_CONFIG.screenW) / 2;
        state.canvasY = -(DRAW_CONFIG.canvasH - DRAW_CONFIG.screenH) / 2;
        state.strokeHistory = [];
        state.baseImageURL = null;
        state.baseImageObj = null;
        history_delete_all();
        
        console.log(`[源管理] 新源初始化: ${sourceId}`);
    }
    
    currentSourceId = sourceId;
}


let dom = {};  // DOM 元素引用缓存

// 主页「有可用更新」入口：默认关闭，与设置面板解耦。
const homeUpdateEntry = create_home_update_controller({
    open_update_settings: () => main_open_update_settings(),
});
homeUpdateEntry.bind();
window.homeUpdateEntry = homeUpdateEntry;

// 自动更新控制器：周期检查 + 后台静默下载。按钮的显隐仍归 homeUpdateEntry
// （一次检查的结论通过 apply_result 交给它），这里只负责「查 / 下 / 装」。
// 定时器只活在主窗口：OOBE 与设置面板都是短生命周期窗口，定时器等不到下一次触发。
const autoUpdate = create_auto_update_controller({
    home: homeUpdateEntry,
    open_update_settings: () => main_open_update_settings(),
});
window.autoUpdate = autoUpdate;

// 将 dom 暴露到全局，供 batch-draw.js 使用
window.dom = dom;
window.state = state;

const historyCompactor = createHistoryCompactor({
    state,
    cloneStrokeDeep: (strokes) => main_main_stroke_clone_deep(strokes),
    fetchOffscreenCanvas: () => main_fetch_offscreen_canvas(),
    releaseOffscreenCanvas: (c) => main_release_offscreen_canvas(c),
    renderAllStrokes: (bounds) => main_render_all_strokes(bounds),
    loadBaseImage: (url) => main_load_base_image(url),
    penManager: () => realPenManager,
    historyValidateCompact: history_validate_compact,
    historyFetchUndoStack: history_fetch_undo_stack,
    historyFetchCommandsToCompact: history_fetch_commands_to_compact,
    historyFormatCompact: history_format_compact,
    SnapshotCommand,
});

let cachedCanvasRect = null;

// 依赖画布几何的缓存。
//
// 可见域与移动边界都由「画布尺寸 + 屏幕尺寸」决定，而命中判定此前只看视图
// 状态（scale / canvasX / canvasY）—— 几何变化被完全漏掉：窗口 resize 后
// 可见域塌缩/停留在旧尺寸（它决定哪些瓦片参与 DPR 升降与 idle 回收）、
// 平移夹取范围也停在旧尺寸。用一个几何版本号把它们与几何绑死，
// 比在每条改动几何的路径上记得手动清缓存可靠。
let main_geometry_version = 0;
let cachedVisibleRect = null;
let cachedVisibleRectScale = null;
let cachedVisibleRectX = null;
let cachedVisibleRectY = null;
let cachedVisibleRectVersion = null;
let cachedMoveBoundScale = null;
let cachedMoveBoundVersion = null;

const OFFSCREEN_MAX_PHYSICAL = 3840;
const OFFSCREEN_POOL_MAX = 2;
const OFFSCREEN_POOL_IDLE_MS = 30000;
const _offscreenPool = [];
let _offscreenPoolTimer = null;

function main_clear_offscreen_pool() {
    for (const entry of _offscreenPool) {
        entry.canvas = null;
        entry.ctx = null;
    }
    _offscreenPool.length = 0;
}

function main_schedule_offscreen_pool_evict() {
    clearTimeout(_offscreenPoolTimer);
    _offscreenPoolTimer = setTimeout(() => {
        _offscreenPoolTimer = null;
        main_clear_offscreen_pool();
    }, OFFSCREEN_POOL_IDLE_MS);
}

function main_fetch_offscreen_canvas() {
    clearTimeout(_offscreenPoolTimer);
    // 离屏画布与瓦片同为**内容空间**（逻辑尺寸 canvasW×canvasH），
    // 故分辨率须走瓦片档而非静态倍率——放大时静态倍率会让合成结果发虚。
    const dpr = window.ResolutionController
        ? window.ResolutionController.calc_tile_dpr(state.scale || 1)
        : (DRAW_CONFIG.dpr || 1);
    let w = DRAW_CONFIG.canvasW * dpr;
    let h = DRAW_CONFIG.canvasH * dpr;
    if (w > OFFSCREEN_MAX_PHYSICAL || h > OFFSCREEN_MAX_PHYSICAL) {
        const s = OFFSCREEN_MAX_PHYSICAL / Math.max(w, h);
        w = Math.round(w * s);
        h = Math.round(h * s);
    }
    let entry = null, reused = false;
    // 与瓦片离屏池同一口径：只有尺寸完全相同才复用。「>=」命中后再赋
    // width/height 会重分配 backing store，等于白找一遍。
    for (let i = _offscreenPool.length - 1; i >= 0; i--) {
        const e = _offscreenPool[i];
        if (e.canvas.width === w && e.canvas.height === h) {
            entry = _offscreenPool.splice(i, 1)[0];
            reused = true;
            break;
        }
    }
    if (!entry) {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { alpha: true });
        entry = { canvas, ctx };
    }
    entry.ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (reused) entry.ctx.clearRect(0, 0, w, h);
    entry.ctx.scale(w / DRAW_CONFIG.canvasW, h / DRAW_CONFIG.canvasH);
    return entry;
}

function main_release_offscreen_canvas(offscreen) {
    if (_offscreenPool.length < OFFSCREEN_POOL_MAX) {
        _offscreenPool.push(offscreen);
    }
    main_schedule_offscreen_pool_evict();
}

function main_delete_cached_rect() {
    cachedCanvasRect = null;
}


// 监听系统关联打开的PDF文件
function main_setup_pdf_file_open() {
    if (!window.__TAURI__) {
        console.log('非 Tauri 环境，跳过文件打开监听');
        return;
    }
    
    console.log('开始注册文件打开事件监听...');
    
    const { listen } = window.__TAURI__.event;
    
    listen('file-opened', (event) => {
        console.log('========== 收到文件打开事件 ==========');
        console.log('完整事件对象:', JSON.stringify(event, null, 2));
        console.log('Payload 类型:', typeof event.payload);
        console.log('Payload 内容:', event.payload);
        
        let filePath = event.payload;
        
        if (typeof filePath === 'string') {
            if (filePath.startsWith('file://')) {
                filePath = decodeURIComponent(filePath.replace('file://', ''));
            }
            console.log('最终文件路径:', filePath);
            main_load_pdf_from_path(filePath, true);
        } else {
            console.error('无法解析文件路径，payload:', event.payload);
            main_show_error_dialog(
                window.i18n?.format_translate('errors.fileError') || '文件错误',
                window.i18n?.format_translate('errors.fileParseError') || '无法解析文件路径'
            );
        }
    }).then(async () => {
        console.log('file-opened 事件监听注册成功');
        // 冷启动（文件关联双击 .pdf）时，Rust 在前端监听就绪前就发出了事件，
        // 那次 emit 会静默丢失。这里在监听注册完成后主动拉取一次启动文件，
        // 补齐「打开应用后还要再点一次文件」的缺口。命令一次性消费，不会重复加载。
        if (window.__TAURI__) {
            try {
                const { invoke } = window.__TAURI__.core;
                const startupPath = await invoke('app_take_startup_file');
                if (typeof startupPath === 'string' && startupPath.length > 0) {
                    console.log('冷启动文件参数:', startupPath);
                    main_load_pdf_from_path(startupPath, true);
                }
            } catch (err) {
                console.warn('拉取冷启动文件参数失败:', err);
            }
        }
    }).catch(err => {
        console.error('注册 file-opened 事件监听失败:', err);
    });
    
    listen('opener://open-file', (event) => {
        console.log('========== 收到 opener 事件 ==========');
        console.log('完整事件对象:', JSON.stringify(event, null, 2));
        
        let filePath = null;
        
        if (typeof event.payload === 'string') {
            filePath = event.payload;
        } else if (event.payload && typeof event.payload === 'object') {
            filePath = event.payload.path || event.payload.url || event.payload.filePath || event.payload.uri;
        }
        
        if (filePath) {
            if (filePath.startsWith('file://')) {
                filePath = decodeURIComponent(filePath.replace('file://', ''));
            }
            console.log('最终文件路径:', filePath);
            main_load_pdf_from_path(filePath, true);
        }
    }).catch(err => {
        console.log('opener 事件监听可选:', err);
    });
    
    listen('settings-changed', (event) => {
        const settings = event.payload;
        console.log('收到设置更改通知:', settings);

        // 同一事件里多个分支都要刷笔面板：只查一次 DOM。
        let penPanel;
        const getPenPanel = () => {
            if (penPanel === undefined) penPanel = document.querySelector('.pen-control-panel');
            return penPanel;
        };
        
        // 动态分辨率相关设置统一经 ResolutionController 写入（含 dprLimit——
        // 此前遗漏该键，"画面精度"保存后既不进 DRAW_CONFIG 也无从生效），
        // 再由已注册的渲染上下文（主画布 / 阅读器 / 黑板）各自刷新。
        // 控制器内部会在 dprLimit/baseDpr 变更时自动重算静态倍率 DRAW_CONFIG.dpr。
        const dpr_changed = window.ResolutionController
            ? window.ResolutionController.update_settings(settings)
            : [];
        // 开发者高压模式：系数变化同样要重建全部 DPR 上下文，并且按新系数
        // 重放渲染档位预算（位图宽上限/缓存/画布池都是 apply_perf_tier 写入的）。
        const pressure_changed = window.ResolutionController
            ? window.ResolutionController.apply_dev_pressure(settings)
            : false;
        if (dpr_changed.length > 0 || pressure_changed) {
            window.ResolutionController?.refresh_all(true);
        }
        if (pressure_changed) {
            window.documentReaderManager?.apply_perf_tier?.(
                window.__renderPerfTier, window.__highMemoryMode === true,
                window.__extremeLowSpecMode === true);
        }

        if (settings.penColors && Array.isArray(settings.penColors)) {
            DRAW_CONFIG.penColors = settings.penColors
                .filter(color => {
                    if (typeof color === 'object' && color !== null) return typeof color.r === 'number';
                    return typeof color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(color);
                })
                .map(color => {
                    if (typeof color === 'object' && color.r !== undefined) {
                        return main_calc_rgb_to_hex(color.r, color.g, color.b);
                    }
                    return color;
                });
            if (DRAW_CONFIG.penColors.length === 0) {
                DRAW_CONFIG.penColors = ['#3498db', '#2ecc71', '#e74c3c', '#f39c12', '#9b59b6'];
            }
            if (!DRAW_CONFIG.penColors.includes(DRAW_CONFIG.penColor)) {
                DRAW_CONFIG.penColor = DRAW_CONFIG.penColors[0] || null;
            }
            const colorContainer = document.querySelector('.pen-control-panel .pen-color-buttons');
            if (colorContainer) colorContainer.replaceChildren();
            main_update_color_buttons(getPenPanel());
            console.log('画笔颜色已更改:', DRAW_CONFIG.penColors);
        }
        
        if (settings.penWidth !== undefined) {
            main_apply_tool_size('pen', settings.penWidth);
        }
        if (settings.eraserSize !== undefined) {
            main_apply_tool_size('eraser', settings.eraserSize);
        }
        
        if (settings.penSizePresets && Array.isArray(settings.penSizePresets)) {
            DRAW_CONFIG.penSizePresets = settings.penSizePresets
                .filter(n => typeof n === 'number' && n > 0 && n <= 100);
            if (DRAW_CONFIG.penSizePresets.length === 0) {
                DRAW_CONFIG.penSizePresets = [2, 5, 10, 15, 21];
            }
            const panel = getPenPanel();
            if (panel?.dataset.mode === 'comment') panel.querySelector('.pen-size-presets')?.replaceChildren();
            console.log('画笔预设已更改:', DRAW_CONFIG.penSizePresets);
        }
        
        if (settings.eraserSizePresets && Array.isArray(settings.eraserSizePresets)) {
            DRAW_CONFIG.eraserSizePresets = settings.eraserSizePresets
                .filter(n => typeof n === 'number' && n > 0 && n <= 200);
            if (DRAW_CONFIG.eraserSizePresets.length === 0) {
                DRAW_CONFIG.eraserSizePresets = [5, 15, 25, 38, 50];
            }
            const panel = getPenPanel();
            if (panel?.dataset.mode === 'eraser') panel.querySelector('.pen-size-presets')?.replaceChildren();
            if (window.blackboardManager?.drawing_engine) {
                window.blackboardManager.drawing_engine.refresh_eraser_hint_size();
            }
            console.log('橡皮擦预设已更改:', DRAW_CONFIG.eraserSizePresets);
        }
        
        // 外观：深浅色 / 强调色 / 工具栏位置。payload 是全量 settings，
        // 所以无脑整体应用即可 —— 主题包删除后这三个键就是外观的全部来源。
        if (settings.themeMode !== undefined || settings.themeAccent !== undefined
            || settings.toolbarPosition !== undefined) {
            ThemeManager.theme_apply_settings(settings);
            const canvasBgColor = ThemeManager.theme_fetch_canvas_bg_color();
            DRAW_CONFIG.canvasBgColor = canvasBgColor;
            main_update_canvas_bg_color(canvasBgColor);
            if (settings.toolbarPosition !== undefined) {
                // 工具栏换了位置/宽度，侧边栏 bottom 让位要按新几何重算。
                window.documentReaderManager?._sync_sidebar_toolbar_band?.();
            }
            console.log('外观已更改:', settings.themeMode, settings.themeAccent, settings.toolbarPosition);
        }


        if (settings.penMinWidthRatio !== undefined && DRAW_CONFIG.developerMode) {
            DRAW_CONFIG.penMinWidthRatio = settings.penMinWidthRatio;
        }
        if (settings.penRealFeelEnabled !== undefined) {
            DRAW_CONFIG.penRealFeelEnabled = settings.penRealFeelEnabled === true;
        }
        if (settings.maxScaleImage !== undefined && DRAW_CONFIG.developerMode) {
            DRAW_CONFIG.maxScaleImage = settings.maxScaleImage;
        }
        if (settings.gestureFrameDelta !== undefined && DRAW_CONFIG.developerMode) {
            DRAW_CONFIG.gestureFrameDelta = settings.gestureFrameDelta;
        }

        if (settings.momentumEnabled !== undefined) {
            DRAW_CONFIG.momentumEnabled = settings.momentumEnabled;
        }
        if (settings.pinchMomentumEnabled !== undefined) {
            DRAW_CONFIG.pinchMomentumEnabled = settings.pinchMomentumEnabled;
        }
        if (settings.momentumLevel !== undefined) {
            DRAW_CONFIG.momentumLevel = settings.momentumLevel;
        }
        if (settings.sidebarThumbHighRes !== undefined) {
            // 缩略图缓存是本次会话的旧位图；按需求「重启后生效」，这里只同步配置，
            // 不热刷侧边栏（下次启动按新分辨率栅格化）。
            DRAW_CONFIG.sidebarThumbHighRes = settings.sidebarThumbHighRes === true;
        }

        // 渲染性能档位：阅读器是唯一消费者（其余字段全在 DocumentReaderManager 内）。
        // apply_perf_tier 内部自带「清位图缓存 + 按新 keep 窗口回收 + 可见页重渲染」，
        // 所以这里不需要额外提示重启——降档立即生效（这正是低配机用户需要的：
        // 卡的时候希望马上缓解，而不是重启一次）。
        // 高内存模式：与档位一起下发。单独切换开关（事件只带该键）时也要立即
        // 用当前档位重算，因此用全局镜像记住上次档位，任何一键变化都整体重放。
        if (settings.highMemoryMode !== undefined) {
            window.__highMemoryMode = settings.highMemoryMode === true;
        }
        if (settings.extremeLowSpecMode !== undefined) {
            // 与高内存模式互斥（极低优先）：apply_perf_tier 内部裁决，这里只留镜像。
            window.__extremeLowSpecMode = settings.extremeLowSpecMode === true;
        }
        if (settings.renderPerfTier !== undefined) {
            window.__renderPerfTier = settings.renderPerfTier;
        }
        if (settings.gpuTextureBudgetMB !== undefined) {
            // 聚合纹理预算上限（MB）：改了要立即重放档位，否则要等下次切档才生效。
            window.__gpuTextureBudgetMB = Number(settings.gpuTextureBudgetMB) > 0
                ? Number(settings.gpuTextureBudgetMB) : 1024;
        }
        if (settings.highMemoryMode !== undefined || settings.renderPerfTier !== undefined
            || settings.extremeLowSpecMode !== undefined || settings.gpuTextureBudgetMB !== undefined) {
            window.documentReaderManager?.apply_perf_tier?.(
                window.__renderPerfTier, window.__highMemoryMode === true,
                window.__extremeLowSpecMode === true);
        }
        // 实验性渲染开关（L2 位图缓存 / 批注预加载 / 画布冷备）：先同步全局镜像，
        // 再重放档位预算 —— apply_perf_tier 从全局读取这三个开关，据此重算
        // 缓存/画布池上限。只在补丁里真的带了对应键时才改镜像（全量事件无妨）。
        if (settings.devL2BitmapCache !== undefined || settings.devAnnotationPreload !== undefined
            || settings.devCanvasSpill !== undefined) {
            if (settings.devL2BitmapCache !== undefined) {
                window.__devL2BitmapCache = settings.devL2BitmapCache === true;
            }
            if (settings.devAnnotationPreload !== undefined) {
                window.__devAnnotationPreload = settings.devAnnotationPreload === true;
            }
            if (settings.devCanvasSpill !== undefined) {
                window.__devCanvasSpill = settings.devCanvasSpill === true;
            }
            window.documentReaderManager?.apply_perf_tier?.(
                window.__renderPerfTier, window.__highMemoryMode === true,
                window.__extremeLowSpecMode === true);
        }
        // 预渲染开关（开发者排查用，正向键、默认开启，按功能拆分）：只同步镜像
        // 并让阅读器立即收尾，不重放 apply_perf_tier —— 不改缓存/画布池上限。
        // 阅读器负责停泵/清队/续跑（见 flip-window.js）。
        if (settings.devPrerender !== undefined || settings.devPrerenderNav !== undefined ||
            settings.devPrerenderScroll !== undefined || settings.devPrerenderPrefetch !== undefined) {
            const _devPrerenderMaster = settings.devPrerender !== false;
            window.__devPrerenderNav = (settings.devPrerenderNav ?? _devPrerenderMaster) !== false;
            window.__devPrerenderScroll = (settings.devPrerenderScroll ?? _devPrerenderMaster) !== false;
            window.__devPrerenderPrefetch = (settings.devPrerenderPrefetch ?? _devPrerenderMaster) !== false;
            window.__devPrerender = window.__devPrerenderNav && window.__devPrerenderScroll && window.__devPrerenderPrefetch;
            window.documentReaderManager?._dr_on_prerender_switch?.();
        }

        // 复杂文字兼容模式：开关本身只影响「新打开的文档」，因为 pdf.js 的
        // useSystemFonts 是 getDocument 的构造参数，不能在已打开的文档上改。
        // 这里仍然同步全局值，让本次会话里随后打开的文档立即用上新选择。
        if (settings.systemFontFallback !== undefined) {
            window.__systemFontFallback = settings.systemFontFallback === true;
        }

        // 实验性纯文字直排：与系统字体补全一致，只影响之后打开的文档。
        // 不在运行时热切换两种页面表示——那需要对所有可见页拆除/重建，
        // 实验阶段不值得引入竞态；提示文案已写明需重新打开文档。
        if (settings.experimentalTextLayer !== undefined) {
            window.__experimentalTextLayer = settings.experimentalTextLayer === true;
        }

        // 应用内快捷更新开关：运行时改动立即生效（下一次点更新走对应路径）
        if (settings.inAppUpdate !== undefined) {
            window.__inAppUpdateEnabled = settings.inAppUpdate !== false;
        }

        // 主页更新入口：仅当自动检查开启且有更新时才显示
        // 自动更新必须先跑：它同步置起 checkStarted，主页入口才能据此跳过自己的
        // 那份请求。反过来先叫入口会发两条 checkForUpdate（开关/通道每次变化都重复）。
        window.autoUpdate?.on_settings_changed(settings);
        window.homeUpdateEntry?.on_settings_changed(settings);

        // 遥测开关：立即生效，不等下一个心跳周期。
        // 关掉必须 telemetry_stop()（清定时器），否则关开关后还会继续发最多一条；
        // 打开则补一次启动上报，用户不必重启应用。
        // 心跳内部每次也会重读开关，所以这里是「更快」而不是「唯一」判据 ——
        // 事件丢了最多延迟一个周期，不会漏发。
        if (settings.telemetryEnabled !== undefined) {
            import('./modules/telemetry/telemetry.js').then(m => {
                // 与 telemetry_is_enabled 的 opt-in 默认保持一致：只有显式 true 才启动，
                // 缺省/未配置视为关闭，关开关时仍立即清定时器。
                if (settings.telemetryEnabled === true) {
                    m.telemetryInit();
                } else {
                    m.telemetry_stop();
                }
            }).catch(err => {
                console.warn('[telemetry] 开关变更处理失败:', err);
            });
        }

        }).catch(err => {
        console.error('settings-changed 事件监听失败:', err);
    });
    
}


const PDF_INITIAL_RENDER_PAGES = 20;

async function main_load_pdf_from_path(filePath, autoOpen = false) {
    window.__vpOpenTrace?.mark?.('open:start', { file: String(filePath || '').split(/[\\/]/).pop() || '' });
    if (currentSourceId) {
        main_save_current_source_data();
    }
    
    console.log('开始加载文件:', filePath);
    
    const fileName_lower = filePath.toLowerCase();
    const isWord = fileName_lower.endsWith('.docx') || fileName_lower.endsWith('.doc');
    
    // 占位标签索引：autoOpen 时立即建标签并进入阅读器视图，
    // 加载动画显示在标签（阅读器区域）内，而非盖在首页的全屏遮罩上
    let _importIdx = -1;
    // 本次打开登记的 loopback 流：成功时交给标签（folder._streamPath），
    // 失败时必须在 finally 里还回去，否则 PDF_STREAM 里永远留着一条无人持有的登记。
    let registeredStreamPath = null;
    let streamOwned = false;
    if (autoOpen) {
        // 去重必须在创建占位标签**之前**：否则 «已打开» 的文件还会先多出一个
        // is_loading 占位；而读文件后的检查又会跳过占位，导致两个标签并存。
        if (main_check_file_open_path(filePath)) return;
        state._loadingPaths = state._loadingPaths || new Set();
        // 同一路径正在导入则跳过，避免重复占位标签
        if (state._loadingPaths.has(filePath)) return;
        const fileName = filePath.split(/[\\/]/).pop().replace(/\.(pdf|docx|doc)$/i, '');
        const placeholder = {
            name: fileName,
            pages: [],
            is_loading: true,
            isPdf: !isWord,
            totalPages: 0,
            docNumber: -1,
            fileMd5: null,
            filePath: filePath,
            reloadPath: filePath,
            _last_used: Date.now()
        };
        state.fileList.push(placeholder);
        _importIdx = state.fileList.length - 1;
        state._loadingPaths.add(filePath);
        main_reveal_reader_view(_importIdx);
        main_update_tabs();
        main_update_ui_state();
    }

    // 导入期的加载指示：autoOpen 直接切入阅读器（不再显示加载层），否则退回原全屏遮罩（行为不变）
    function main_show_loading_overlay(msg) {
        if (_importIdx < 0) DocLoader.show_loading_overlay(msg);
    }
    function main_hide_loading_overlay() {
        if (_importIdx >= 0) main_cancel_import_view(_importIdx);
        else DocLoader.hide_loading_overlay();
    }

    // 检查是否已打开
    function main_check_file_open(md5) {
        // md5 为 null 时不能 findIndex：所有「哈希还没算完」的标签 fileMd5 都是 null，
        // 会把新文件误判成已打开并切到别人的标签。路径去重由 main_check_file_open_path 负责。
        if (!md5) return false;
        const found = state.fileList.findIndex(f => f && f.fileMd5 === md5);
        if (found !== -1) {
            console.log('文件已打开，切换到已有标签:', found);
            if (autoOpen) {
                main_switch_to_tab(found);
            }
            return true;
        }
        return false;
    }
    
    if (isWord) {
        main_show_loading_overlay(window.i18n?.format_translate('loading.detectingOffice') || '正在检测 Office 软件...');
        
        const { invoke } = window.__TAURI__.core;
        const { fs } = window.__TAURI__;
        
        let detection;
        try {
            detection = await invoke('office_detect_all');
            console.log('Office 检测结果:', detection);
            if (detection.recommended === 'None') {
                main_hide_loading_overlay();
                main_show_error_dialog(
                    window.i18n?.format_translate('errors.officeNotInstalled') || 'Office 未安装',
                    window.i18n?.format_translate('errors.officeNotInstalledDesc') || '未检测到可用的 Office 软件\n\n请安装以下软件之一：\n• Microsoft Word\n• WPS Office\n• LibreOffice\n\n或将 Word 文档另存为 PDF 后导入'
                );
    
                return;
            }
        } catch (e) {
            main_hide_loading_overlay();
            console.log('检测 Office 失败:', e);
            main_show_error_dialog(
                window.i18n?.format_translate('errors.officeDetectFailed') || '检测失败',
                window.i18n?.format_translate('errors.officeDetectFailedDesc') || '检测 Office 软件失败，请重试'
            );

            return;
        }
        
        main_update_loading_progress(window.i18n?.format_translate('loading.readingFile') || '正在读取文件...');
        
        let uint8Array;
        let fileMd5;
        let nativeRead = false;
        try {
            // 原生转换命令自己按路径读文件：这里只要 MD5，不搬整份 Word 字节
            // （见 main_read_word_source）。回退路径仍返回字节。
            const source = await main_read_word_source(filePath);
            uint8Array = source.bytes;
            fileMd5 = source.md5;
            nativeRead = source.nativeRead;
            console.log('文件大小:', nativeRead ? '原生路径（字节不经 IPC）' : uint8Array.length, '字节');
        } catch (readError) {
            main_hide_loading_overlay();
            console.error('文件读取失败:', readError);
            main_show_error_dialog(
                window.i18n?.format_translate('errors.readFailed') || '读取失败',
                window.i18n?.format_translate('errors.readFailedDesc') || '无法读取文件'
            );

            return;
        }
        // 体积上限只约束回退路径（原生路径不需要把字节搬进 IPC）
        if (!nativeRead && uint8Array.length > _WORD_MAX_BYTES) {
            main_hide_loading_overlay();
            main_show_error_dialog(
                window.i18n?.format_translate('errors.convertFailed') || '转换失败',
                window.i18n?.format_translate('errors.docxTooLargeDesc') || 'Word 文件超过 50MB，无法转换，请拆分后重试'
            );
            return;
        }
        // 与 PDF 路径一致：加载中去重，避免同一 Word 文件并发打开产生重复标签
        if (main_check_file_open(fileMd5) || state.loadingPdfMd5.has(fileMd5)) {
            main_hide_loading_overlay();
            uint8Array = null;
            return;
        }
        state.loadingPdfMd5.add(fileMd5);
        
        main_update_loading_progress(window.i18n?.format_translate('loading.processingWord') || '正在处理 Word 文档...');
        
        const fileName = filePath.split(/[\\/]/).pop();
        // 原生路径：Rust 按路径自己读，省掉 Array.from + JSON 数组 IPC。
        // 回退路径：保留旧的字节入参命令，并把大文件挡在 Array.from 之前。
        let fileDataForConvert = null;
        if (!nativeRead) fileDataForConvert = Array.from(uint8Array);
        uint8Array = null;
        
        let pdfPath = null;
        try {
            pdfPath = nativeRead
                ? await invoke('office_convert_docx_to_pdf_path', {
                    path: filePath,
                    fileName: fileName,
                    fileMd5: fileMd5
                })
                : await invoke('office_convert_docx_to_pdf_bytes', {
                    fileData: fileDataForConvert,
                    fileName: fileName,
                    fileMd5: fileMd5
                });
            console.log('Word 文档已转换为 PDF:', pdfPath);
        } catch (convertError) {
            if (nativeRead) {
                // 新命令失败时重试旧字节路径（此时上面已释放 uint8Array，需重读）
                try {
                    const { fs: fsFallback } = window.__TAURI__;
                    const raw = await fsFallback.readFile(filePath);
                    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
                    if (bytes.length <= _WORD_MAX_BYTES) {
                        pdfPath = await invoke('office_convert_docx_to_pdf_bytes', {
                            fileData: Array.from(bytes),
                            fileName: fileName,
                            fileMd5: fileMd5
                        });
                        console.log('Word 文档已转换为 PDF（字节路径回退）:', pdfPath);
                    }
                } catch (retryError) {
                    console.warn('Word 转换字节路径回退失败:', retryError);
                }
            }
            if (pdfPath) {
                // 回退成功，继续走后续流程
            } else {
                main_hide_loading_overlay();
                console.error('Word 转换失败:', convertError);
                const errorMsg = String(convertError);
                let friendlyMsg = window.i18n?.format_translate('errors.wordConvertFailed') || 'Word 文档转换失败';

                if (errorMsg.includes('Office') || errorMsg.includes('Word') || errorMsg.includes('WPS')) {
                    friendlyMsg = window.i18n?.format_translate('errors.officeCallFailed') || 'Office 软件调用失败\n\n可能的原因：\n• Office 软件未正确安装\n• 文件被其他程序占用\n• 文件格式不支持';
                }

                main_show_error_dialog(
                    window.i18n?.format_translate('errors.convertFailed') || '转换失败',
                    friendlyMsg,
                    () => {
                        main_load_pdf_from_path(filePath);
                    }
                );

                // 这里在下方那个 try 之前就 return，走不到它的 finally。
                // 不清标记的话「重试」和重新打开同一文件都会被加载去重直接吞掉，
                // 只能重启应用才能恢复。
                state.loadingPdfMd5.delete(fileMd5);
                return;
            }
        }
        
        main_update_loading_progress(window.i18n?.format_translate('loading.renderingPage') || '正在加载页面...');
        
        let wordPdfDoc = null;
        try {
            const pdfReady = await main_wait_pdfjs();
            if (!pdfReady) {
                main_hide_loading_overlay();
                console.error('PDF.js 库加载超时');
                main_show_error_dialog(
                    window.i18n?.format_translate('errors.loadFailed') || '加载失败',
                    window.i18n?.format_translate('errors.pdfLoadTimeout') || 'PDF 库加载超时\n\n请重启应用后重试'
                );
    
                return;
            }
            
            const pdfSource = await main_get_pdf_source(pdfPath);
            registeredStreamPath = pdfSource.streamPath || null;
            try {
                wordPdfDoc = await pdfjsLib.getDocument({
                    // URL 路径按 Range 自取（转换结果在缓存目录）；失败回退字节
                    ...(pdfSource.url ? { url: pdfSource.url, disableStream: true } : { data: pdfSource.data.slice() }),
                    enableXfa: false,
                    // 显示车道合并到主线程后，主线程文档是全量加载的唯一负责人
                    // （disableAutoFetch:false）：预取车道按需 Range 只取附近页，不再重复拉全文。
                    // 旧口径是渲染 worker 全量 + 主线程按需；合并后若仍写 true 就没人全量加载了。
                    // ⚠️ disableStream 仍必须 true：让 pdf.js 取消首次全量流改走 206 Range，
                    // 否则 Chromium ERR_CONTENT_LENGTH_MISMATCH（真机踩过）。
                    disableAutoFetch: false,
                    useSystemFonts: false,
                    isEvalSupported: false,
                    standardFontDataUrl: PDFJS_ASSETS_BASE + 'standard_fonts/',
                    cMapUrl: PDFJS_ASSETS_BASE + 'cmaps/',
                    cMapPacked: true,
                    // DeviceCMYK 缺 /N 时的兜底 ICC 配置：缺失时 CMYK 页颜色会偏色
                    iccUrl: PDFJS_ASSETS_BASE + 'iccs/',
                    // 扫描页 JBIG2/JPEG2000 解码器：pdf.js 6 走 WASM，缺失时整页静默空白
                    wasmUrl: PDFJS_ASSETS_BASE + 'wasm/',
                    // 仅报告错误级日志（getDocument 只认参数里的 verbosity，全局赋值无效），
                    // 抑制 PDF 内嵌字体触发的 "TT: undefined function" 等噪音警告
                    verbosity: pdfjs_verbosity(),
                    // Word 转换产物也可能走 URL 路径：同样把分片调大，避免上千次小请求
                    rangeChunkSize: pdfjs_range_chunk(pdfSource.size)
                }).promise;
            } catch (e) {
                if (!is_password_error(e)) throw e;
                wordPdfDoc = await main_open_pdf_doc(pdfSource, pdfPath, 'word');
            }
            main_attach_pdf_source(wordPdfDoc, pdfSource);
            console.log('PDF加载成功，页数:', wordPdfDoc.numPages);
            
            const totalPages = wordPdfDoc.numPages;
            const fileName = filePath.split(/[/\\]/).pop().replace(/\.(pdf|docx|doc)$/i, '');
            const docNumber = sourceIdCounters.doc++;
            
            // 并行优化：仅读取首页真实尺寸，其余按首页估算；首屏即时渲染，剩余尺寸后台并行回填
            const firstInfo = await get_pdf_page_info(wordPdfDoc, 1, docNumber);
            const pages = new Array(totalPages);
            pages[0] = firstInfo;
            for (let i = 1; i < totalPages; i++) {
                pages[i] = {
                    full: null,
                    thumbnail: null,
                    pageNum: i + 1,
                    sourceId: docNumber !== null ? `doc-${docNumber}-${i + 1}` : null,
                    loaded: false,
                    width: firstInfo.width,
                    height: firstInfo.height,
                    renderMode: 'pdfjs'
                };
            }

            const folder = {
                name: fileName,
                pages: pages,
                isPdf: true,
                pdfDoc: wordPdfDoc,
                totalPages: totalPages,
                docNumber: docNumber,
                fileMd5: fileMd5,
                // 来源与重载信息：Word 转换产物可能被缓存清理，不做后台卸载
                fromWord: true,
                filePath: filePath,
                // 这条标签的 loopback 流登记在**转换产物**路径上（不是 docx），
                // 关闭标签时按它归还（见 main_release_pdf_stream）。
                _streamPath: registeredStreamPath,
                _pages_estimated: true,
                _last_used: Date.now()
            };

            wordPdfDoc = null;
            
            // 保存到最近打开文件列表
            window.main_add_recent_file?.(filePath);
            
            // 导入完成：填充占位标签并打开（首屏立即渲染；剩余页尺寸后台并行回填）
            main_finish_import_view(_importIdx, folder, autoOpen);
            streamOwned = true;

        } catch (error) {
            if (wordPdfDoc) {
                try { wordPdfDoc.destroy(); } catch (_) {}
                wordPdfDoc = null;
            }
            main_hide_loading_overlay();
            console.error('文件导入失败:', error);
            main_report_open_error(error,
                window.i18n?.format_translate('errors.importFailed') || '导入失败',
                window.i18n?.format_translate('errors.importFailedDesc') || '文件导入失败，请确保文件格式正确');

        } finally {
            state.loadingPdfMd5.delete(fileMd5);
            // 打开失败（或没走到标签）：登记没人持有，立刻归还。
            if (!streamOwned) main_release_pdf_stream(registeredStreamPath);
        }

        return;
    }
    
    main_show_loading_overlay(window.i18n?.format_translate('loading.importingFile') || '正在导入文件...');
    let loadingPdfMd5 = null;
    let loadedPdfDoc = null;
    
    try {
        const pdfReady = await main_wait_pdfjs();
        window.__vpOpenTrace?.mark?.('pdfjs:ready', { ok: !!pdfReady });
        if (!pdfReady) {
            main_hide_loading_overlay();
            console.error('PDF.js 库加载超时');
            main_show_error_dialog(
                window.i18n?.format_translate('errors.loadFailed') || '加载失败',
                window.i18n?.format_translate('errors.pdfLoadTimeout') || 'PDF 库加载超时\n\n请重启应用后重试'
            );

            return;
        }
        
        const { fs } = window.__TAURI__;
        
        let pdfSource;
        try {
            // 阶段 B：本地 HTTP URL（pdf.js 按 Range 自取，字节不再整份过 IPC），
            // 失败自动回退原来的原生字节路径
            pdfSource = await main_get_pdf_source(filePath);
            registeredStreamPath = pdfSource.streamPath || null;
            console.log('PDF来源:', pdfSource.url ? 'http-range' : 'bytes',
                        'MD5:', pdfSource.md5 || '(后台计算)');
        } catch (readError) {
            console.error('文件读取失败:', readError);
            main_hide_loading_overlay();
            main_show_error_dialog(
                window.i18n?.format_translate('errors.readFailed') || '读取失败',
                window.i18n?.format_translate('errors.readFailedDesc') || '无法读取文件'
            );

            return;
        }

        if (main_check_file_open_path(filePath)) {
            pdfSource = null;
            main_hide_loading_overlay();
            return;
        }
        state._loadingPaths = state._loadingPaths || new Set();
        state._loadingPaths.add(filePath);
        loadingPdfMd5 = pdfSource.md5 || null;
        const pdfUrl = pdfSource.url || null;
        const pdfBytes = pdfSource.data || null;
        const sourceMd5 = pdfSource.md5 || null;
        const hashPromise = pdfSource.hashPromise || null;
        const fingerprintPromise = pdfSource.fingerprintPromise || null;
        // ⚠️ source 在 attach 之后会被置 null 释放大字节引用；folder 还要用文件总长，
        // 必须先抄下来。早先这里直接读 pdfSource.size，等于每次打开 PDF 都抛
        // TypeError，落入下方 catch 变成「导入失败」弹窗。
        const sourceSize = pdfSource.size || 0;
        // 文档解析的起点：与 document:ready 配对，把「等传输」和「解析」分开。
        window.__vpOpenTrace?.mark?.('document:start');
        try {
            loadedPdfDoc = await pdfjsLib.getDocument({
                // URL 路径：pdf.js 自己按 Range 拉。disableStream 是关键：让 pdf.js
                // 主动取消首次全量流、改走 206 Range —— 否则 disableAutoFetch 的中途
                // cancel 会让 Chromium 报 ERR_CONTENT_LENGTH_MISMATCH → network error；
                // 而只发前缀又会让它误判文件总长 → InvalidPDFException（都真机踩过）。
                ...(pdfUrl ? { url: pdfUrl, disableStream: true } : { data: pdfBytes.slice() }),
                enableXfa: false,
                verbosity: pdfjs_verbosity(),
                // Range 分片大小：不设的话 pdf.js 用默认 64KB，全量加载会發出上千次
                // 小请求（每次一个新连接 + Rust 一个新线程），这就是"加载到 webview 慢"的主因。
                // 必须按文件大小算——分片 ≥ size/2 会让 pdf.js 判定"不支持 Range"，文档直接打不开。
                rangeChunkSize: pdfjs_range_chunk(pdfSource.size),
                // 主线程文档负责全量加载（见上方 Word 路径说明），预取车道按需 Range。
                disableAutoFetch: false,
                // 这两项让 getTextContent 的 styles 出现 fontSubstitution，用于检测未嵌入字体。
                // 检测由主线程做（仅前 3 页）；显示车道也复用这份主线程文档，系统字体补全
                // 直接沿用这里的 useSystemFonts / fontExtraProperties。
                useSystemFonts: true,
                fontExtraProperties: true,
                isEvalSupported: false,
                standardFontDataUrl: PDFJS_ASSETS_BASE + 'standard_fonts/',
                cMapUrl: PDFJS_ASSETS_BASE + 'cmaps/',
                cMapPacked: true,
                // DeviceCMYK 缺 /N 时的兜底 ICC 配置：缺失时 CMYK 页颜色会偏色
                iccUrl: PDFJS_ASSETS_BASE + 'iccs/',
                // JBIG2/JPEG2000 等扫描页解码器：pdf.js 6 走 WASM，缺失时整页静默空白
                wasmUrl: PDFJS_ASSETS_BASE + 'wasm/'
            }).promise;
        } catch (e) {
            // 加密文档：原调用不带密码必然抛 PasswordException（NEEDS_PASSWORD）。
            // 从这里转入统一密码入口：按会话缓存 / 弹窗取密码，输错继续问到正确或取消。
            // 未加密文档永远不会走到这里，零额外开销。
            if (!is_password_error(e)) throw e;
            loadedPdfDoc = await main_open_pdf_doc(pdfSource, filePath, 'main');
        }
        main_attach_pdf_source(loadedPdfDoc, pdfSource);
        pdfSource = null;
        window.__vpOpenTrace?.mark?.('document:ready', { pages: loadedPdfDoc.numPages });
        console.log('PDF加载成功，页数:', loadedPdfDoc.numPages);
        
        const totalPages = loadedPdfDoc.numPages;
        const fileName = filePath.split(/[/\\]/).pop().replace(/\.(pdf|docx|doc)$/i, '');
        const docNumber = sourceIdCounters.doc++;
        
        // 并行优化：仅读取首页真实尺寸（1 次 getPage，极快），其余页按首页尺寸估算；
        // reader.open 立即用真实首页尺寸渲染首屏，剩余真实尺寸由 reader 在后台并行回填。
        const firstInfo = await get_pdf_page_info(loadedPdfDoc, 1, docNumber);
        window.__vpOpenTrace?.mark?.('page1:ready', { w: firstInfo.width, h: firstInfo.height });
        const pages = new Array(totalPages);
        pages[0] = firstInfo;
        for (let i = 1; i < totalPages; i++) {
            pages[i] = {
                full: null,
                thumbnail: null,
                pageNum: i + 1,
                sourceId: docNumber !== null ? `doc-${docNumber}-${i + 1}` : null,
                loaded: false,
                width: firstInfo.width,
                height: firstInfo.height,
                renderMode: 'pdfjs'
            };
        }

        const fileFingerprint = fingerprintPromise
            ? await fingerprintPromise.catch(() => null) : null;
        window.__vpOpenTrace?.mark?.('fingerprint:ready', { valid: !!fileFingerprint });
        const folder = {
            name: fileName,
            pages: pages,
            isWord: false,
            pdfDoc: loadedPdfDoc,
            pdfUrl: pdfUrl,
            // 本标签的 loopback 流登记路径：关闭标签时据此归还（PDF_STREAM 按路径常驻）。
            _streamPath: registeredStreamPath,
            // 文件总长：LRU 重载复用 pdfUrl 时不再打 file_stream_start，
            // 靠它算 rangeChunkSize（否则退回 64KB 兜底，又变两千次小请求）
            _pdfSize: sourceSize,
            totalPages: totalPages,
            docNumber: docNumber,
            fileMd5: sourceMd5,
            // O(1) 内容指纹（URL 路径打开时 md5 还是 null）：批注缓存 id 的稳定来源，
            // 与路径无关，改名/移动后仍命中。_identityMd5 是上次完整 MD5 的持久映射，
            // 只用于让旧的 md5_<md5> 缓存仍可命中。
            fileFingerprint: fileFingerprint || null,
            _identityMd5: main_identity_lookup(fileFingerprint),
            // 后台 LRU 卸载后可按此路径重新加载
            filePath: filePath,
            reloadPath: filePath,
            _pages_estimated: true,
            _last_used: Date.now()
        };
        
        loadedPdfDoc = null;

        // 后台哈希到达后回填 md5：最近列表/去重/Word 转换缓存用得上。
        // 批注缓存 id 已在 _get_annotations_cache_id 里锁定，不会因此漂移。
        //
        // md5 到达后还要**重写一次 last-doc 状态**：否则 config.json 里的
        // file_md5 永远是 null（打开那一刻哈希还没算完），重启后按 md5 定位
        // 文档的分支全部失效，只能退回 folder_index——而它会随标签顺序变化。
        // 这就是"为什么 file_md5 是 null"的答案：哈希故意不在首屏关键路径上。
        if (hashPromise) {
            hashPromise.then(async (md5) => {
                if (typeof md5 !== 'string' || !/^[0-9a-f]{32}$/.test(md5)) return;
                folder.fileMd5 = md5;
                // 主 id 已锁定：这里只补 md5 别名 + fp→md5 持久映射（旧缓存下次仍可命中）。
                main_apply_document_md5(folder, md5);
                const reader = window.documentReaderManager;
                if (reader?.is_open && reader._active_folder === folder) {
                    try { await reader._save_last_doc_state(); } catch (_) {}
                }
            }).catch(() => {});
        }
        
        // 保存到最近打开文件列表
        window.main_add_recent_file?.(filePath);
        
        // 导入完成：填充占位标签并打开（首屏立即渲染；剩余页尺寸后台并行回填）
        window.__vpOpenTrace?.mark?.('folder:ready', { pages: totalPages });
        main_finish_import_view(_importIdx, folder, autoOpen);
        streamOwned = true;
    } catch (error) {
        if (loadedPdfDoc) {
            try { loadedPdfDoc.destroy(); } catch (_) {}
            loadedPdfDoc = null;
        }
        main_hide_loading_overlay();
        console.error('文件导入失败:', error);
        main_report_open_error(error,
            window.i18n?.format_translate('errors.importFailed') || '导入失败',
            window.i18n?.format_translate('errors.importFailedDesc') || '文件导入失败，请确保文件格式正确');
    } finally {
        // URL 路径没有 md5：用路径清理 loading 标记；字节路径兼容旧行为
        if (loadingPdfMd5) state.loadingPdfMd5.delete(loadingPdfMd5);
        if (state._loadingPaths) state._loadingPaths.delete(filePath);
        // 打开失败（或被去重到已打开的标签）：登记没人持有，立刻归还。
        if (!streamOwned) main_release_pdf_stream(registeredStreamPath);
    }
}

// ===== 窗口尺寸响应 =====
//
// 主画布几何基准（DRAW_CONFIG.screenW/screenH/canvasW/canvasH）的唯一写入处。
//
// 这套逻辑原先只挂在 main_handle_resize 上，而它自首次提交起就没有任何调用者
// —— 于是 screenW/screenH 恒为 0：可见域塌缩到 21x21（瓦片分辨率与显存回收
// 全部失准）、移动边界恒为「画布任意拖动」、#canvasWrapper 从不写
// width/height（CSS 里它是 contain: paint，零盒尺寸会把整块内容裁掉）。
// 现由「启动首帧几何对齐 + resize 事件」两条路径共同驱动。

const RESIZE_DEBOUNCE_MS = 150;
let resizeTimeout = null;
let resizeRetryTimer = null;
/**
 * 拖拽期间逐帧做「轻量几何对齐」，瓦片网格重建仍旧防抖。此闩记录「还有一次
 * 重建没做」：轻量对齐已经把 DRAW_CONFIG.screenW/H 推到最终值，防抖到点时
 * `main_sync_screen_size()` 会据此判定「尺寸没变」而直接 return —— 网格就永远
 * 不会按新尺寸重建（实测表现：几何 lag 归零、但画布重分配 0 次，旧尺寸网格
 * 一直被沿用）。所以重建入口必须看这个闩，而不是看屏幕尺寸是否变化。
 */
let _resize_needs_rebuild = false;
let _resize_light_raf = null;

/**
 * 窗口尺寸变化入口：轻量几何逐帧跟、完整重建防抖合并；
 * 最大化/还原过渡期延后重试而非丢弃。
 */
function main_handle_resize() {
    main_delete_cached_rect();
    // 逐帧（rAF 合并）把几何对齐到当前窗口尺寸，让画布 / 图像层 / 视图变换
    // 在拖拽期间跟着窗口走。此前是「整体防抖」，代价是画布在整个拖拽期间完全
    // 不动 —— 实测「容器宽 − 已应用屏幕宽」一路涨到 420px，读起来就是
    // 「窗口在动、内容僵住」。几何对齐不含瓦片重建，是纯样式/变换写入，很便宜。
    _resize_needs_rebuild = true;
    main_schedule_light_geometry();

    if (resizeTimeout) clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(() => {
        resizeTimeout = null;
        // 过渡（~300ms 动画）期间读到的是中间尺寸，此时重排会按错误尺寸重建
        // 一次。与阅读器 / 小黑板同一策略：跳过并延后重试，过渡结束后必定补
        // 一次对齐。原实现在过渡期直接 return —— 若之后不再有 resize 事件
        // 送达，就会永久停在中间尺寸。
        if (_windowTransitioning) {
            if (resizeRetryTimer) clearTimeout(resizeRetryTimer);
            resizeRetryTimer = setTimeout(() => {
                resizeRetryTimer = null;
                main_handle_resize();
            }, 250);
            return;
        }
        // 顺手核对基准 DPR：显示器缩放比变化（跨屏拖动 / 系统缩放）常伴随窗口
        // 尺寸变化，而 matchMedia 的 resolution 查询并非在所有环境都派发 change
        // —— 只依赖它会让「尺寸变了但基准倍率没跟」，瓦片层按旧密度栅格化
        window.ResolutionController?.refresh_display_dpr();
        main_flush_resize_rebuild();
    }, RESIZE_DEBOUNCE_MS);
}

/** 拖拽期间的轻量几何对齐（rAF 合并，一帧最多一次）。 */
function main_schedule_light_geometry() {
    if (_resize_light_raf !== null) return;
    _resize_light_raf = requestAnimationFrame(() => {
        _resize_light_raf = null;
        // 最大化/还原过渡期读到的是中间尺寸；过渡结束后由防抖那条路径补一次对齐
        if (_windowTransitioning) return;
        main_sync_screen_size({ light: true });
    });
}

/**
 * 防抖到点后的「完整重建」入口。
 * 这里刻意不复用 `main_sync_screen_size()`：拖拽期间的轻量几何对齐已经把
 * `DRAW_CONFIG.screenW/H` 推到最终尺寸，那个函数会据此判定「尺寸没变」而
 * 直接 return，瓦片网格再也不会按新尺寸重建。所以判据换成 `_resize_needs_rebuild`。
 */
function main_flush_resize_rebuild() {
    const container = dom.canvasContainer;
    if (!container) return;
    const w = Math.max(1, container.clientWidth || window.innerWidth);
    const h = Math.max(1, container.clientHeight || window.innerHeight);
    const sizeChanged = w !== DRAW_CONFIG.screenW || h !== DRAW_CONFIG.screenH;
    if (!_resize_needs_rebuild && !sizeChanged) return;
    _resize_needs_rebuild = false;
    main_update_canvas_size(w, h);
}

/**
 * 注册尺寸响应。
 * DOM resize 覆盖窗口尺寸变化；Tauri 的 onResized 额外覆盖显示器缩放比变化
 * （跨屏拖动 / 系统缩放调整）这类不一定产生 DOM resize 的情形。
 * 末尾补一次首帧几何对齐：启动期没有内容，只对齐几何不建瓦片（省显存）。
 */
function main_setup_resize_handling() {
    window.addEventListener('resize', main_handle_resize, { passive: true });
    try {
        const tw = window.__TAURI__?.window;
        if (tw?.getCurrentWindow) {
            const win = tw.getCurrentWindow();
            if (typeof win?.onResized === 'function') {
                const p = win.onResized(() => main_handle_resize());
                if (p && typeof p.catch === 'function') p.catch(() => {});
            }
        }
    } catch (_) {}
    main_sync_screen_size({ light: true });
}

/**
 * 以容器实尺寸为准与 DRAW_CONFIG 对齐。
 * @param {{light?: boolean}} [opts] light=true 只对齐几何基准，不做重建
 *   （首帧用：此时没有内容，建瓦片纯属空占显存）
 *
 * 注意：**resize 路径已不再走这里的默认分支**。它在拖拽期间已经用 light 把几何
 * 推到最终尺寸，走到这里时 `w === screenW` 会命中上面那行 return，重活就永远不会做。
 * 防抖到点后的重建入口是 `main_flush_resize_rebuild()`（判据是 `_resize_needs_rebuild`
 * 闩，而不是尺寸是否变化）。保留默认分支只为兼容外部（Tauri 注入侧）的直接调用。
 */
function main_sync_screen_size(opts = {}) {
    const container = dom.canvasContainer;
    if (!container) return false;
    const w = Math.max(1, container.clientWidth || window.innerWidth);
    const h = Math.max(1, container.clientHeight || window.innerHeight);
    if (w === DRAW_CONFIG.screenW && h === DRAW_CONFIG.screenH) return false;
    if (opts.light) main_apply_canvas_geometry(w, h);
    else main_update_canvas_size(w, h);
    return true;
}

/** 几何相关缓存统一失效（版本号推进即让它们全部落空）。 */
function main_invalidate_geometry_caches() {
    main_geometry_version++;
    cachedCanvasRect = null;
}

/**
 * 几何基准对齐，不含瓦片 / 笔画重建：
 * 屏幕尺寸 → 画布尺寸 → 派生静态倍率 → 包装器与图片层盒尺寸 →
 * 几何缓存失效 → 移动边界 / 位置 / 变换。
 * @returns {boolean} 几何是否发生变化
 */
function main_apply_canvas_geometry(newScreenW, newScreenH) {
    const w = Math.max(1, Math.floor(newScreenW));
    const h = Math.max(1, Math.floor(newScreenH));
    const oldW = DRAW_CONFIG.screenW;
    const oldH = DRAW_CONFIG.screenH;
    if (w === oldW && h === oldH) return false;

    DRAW_CONFIG.screenW = w;
    DRAW_CONFIG.screenH = h;
    DRAW_CONFIG.canvasW = Math.max(1, Math.floor(w * 2));
    DRAW_CONFIG.canvasH = Math.max(1, Math.floor(h * 2));

    // 静态倍率由控制器派生（动态分辨率关闭时瓦片/页面均取它）
    main_sync_static_dpr();

    // 视图保持：画布尺寸与屏幕同比例变化，把平移量按同比例缩放即可保持
    // 「视野内是画布的同一相对区域」。这里不能套用阅读器 / 小黑板那条
    // 「视口中心的内容点不动」规则 —— 它们的画布尺寸固定、视口在画布内移动；
    // 主画布的画布尺寸随屏幕一起变大，保持内容点不动会让画布边缘移进视野、
    // 露出容器底色。首帧对齐无旧值可比，保持原样。
    if (oldW > 0 && oldH > 0) {
        state.canvasX *= w / oldW;
        state.canvasY *= h / oldH;
    }

    // 图像层的盒尺寸是「按屏幕尺寸等比放入画布再居中」的派生量，不能在这里
    // 直接写成 canvasW×canvasH —— 那会让图像被拉伸成 2 倍、同时丢掉居中
    // （left/top 还是旧的），而批注层瓦片是随几何正常重建的：两层几何就此
    // 不同步。有图时交给图像层自己的布局函数按新屏幕尺寸重算，无图时保持
    // 满画布的空盒（导出合成等路径按此判定）。
    if (state.currentImage) {
        main_render_image_centered(state.currentImage);
    } else if (dom.imageElement) {
        dom.imageElement.style.width = DRAW_CONFIG.canvasW + 'px';
        dom.imageElement.style.height = DRAW_CONFIG.canvasH + 'px';
    }
    if (dom.canvasWrapper) {
        dom.canvasWrapper.style.width = DRAW_CONFIG.canvasW + 'px';
        dom.canvasWrapper.style.height = DRAW_CONFIG.canvasH + 'px';
    }

    main_invalidate_geometry_caches();
    main_update_move_bound();
    main_update_canvas_position();
    main_update_canvas_transform();
    return true;
}

// 重入守卫：完整重建含 await（重绘笔画），窗口连续变化时若并发执行，
// 两次的 destroy / init_tiles 会与对方的重绘交错
let _canvas_size_rebuilding = false;
let _canvas_size_pending = null;

async function main_update_canvas_size(newScreenW, newScreenH) {
    if (_canvas_size_rebuilding) {
        _canvas_size_pending = [newScreenW, newScreenH];
        return;
    }
    _canvas_size_rebuilding = true;
    try {
        let target = [newScreenW, newScreenH];
        while (target) {
            _canvas_size_pending = null;
            await main_rebuild_canvas_for_size(target[0], target[1]);
            target = _canvas_size_pending;
        }
    } finally {
        _canvas_size_rebuilding = false;
    }
}

/** 几何对齐 + 重内容（瓦片网格重建 / 图片重排 / 笔画重绘）。 */
async function main_rebuild_canvas_for_size(newScreenW, newScreenH) {
    main_apply_canvas_geometry(newScreenW, newScreenH);

    // 固定内容尺寸瓦片：画布尺寸变化只增删边缘块，既有瓦片的矩形与内容
    // （笔迹/底图缓存）保持有效，不再全量重光栅化 —— 消除 resize 结算冻结
    // （旧实现 destroy+init+全量重绘，3000 笔迹 ~739ms 整帧冻结）。
    // 新进入网格的边缘块由 resize_grid 标脏：可见区同步补齐，其余 idle 分片。
    if (window.tileRenderer && dom.canvasWrapper) {
        window.tileRenderer.resize_grid(dom.canvasWrapper);
        window.tileRenderer.rebuild_visible();
        // 屏幕尺寸变化可能改变目标 DPR：既有瓦片按渐进队列逐步对齐，
        // 不在此帧批量 realloc（settle 后由渐进泵分帧完成）
        window.tileRenderer.update_visible_tile_dpr(state.scale, false, false);
    }

    // 注：主画布没有实时预览覆盖层（笔迹直接落瓦片层），窗口尺寸变化时不需
    // 同步任何覆盖层。将来若接入，在此处对主画布的 OverlayManager 调 resize。

    // 图像层布局已由 main_apply_canvas_geometry（几何唯一写入者）按新屏幕
    // 尺寸重算，此处不再重复调用，避免同一几何被两处各自写一遍。

    // 不保存 / 恢复 state.scale/canvasX/canvasY：这段区间不写视图状态，
    // 而 await 期间用户若平移/缩放，恢复旧值会把刚做的操作回滚。
    // 几何对齐里已按同比例缩放平移量，正是应有的结果。
    // （旧实现此处还有一次 main_render_all_strokes 全量重绘 —— 固定瓦片
    // 保留内容后已无必要，该调用连同 resize 冻结一并移除。）
    main_update_move_bound();
    main_update_canvas_position();
    main_update_canvas_transform();

    console.log(`窗口调整: 屏幕 ${newScreenW}x${newScreenH}, 画布 ${DRAW_CONFIG.canvasW}x${DRAW_CONFIG.canvasH}, DPR ${DRAW_CONFIG.dpr.toFixed(2)}`);
}

// 更新画布背景颜色
function main_update_canvas_bg_color(color) {
    if (dom.canvasContainer) {
        dom.canvasContainer.style.backgroundColor = color;
    }
    if (dom.canvasWrapper) {
        dom.canvasWrapper.style.backgroundColor = color;
    }
}

function main_update_move_bound() {
    // 命中判定必须同时覆盖几何版本：边界由画布尺寸与屏幕尺寸共同决定，
    // 只看 scale 会让窗口 resize 后仍沿用旧尺寸算出的夹取范围
    if (cachedMoveBoundScale === state.scale && cachedMoveBoundVersion === main_geometry_version) {
        return;
    }
    cachedMoveBoundScale = state.scale;
    cachedMoveBoundVersion = main_geometry_version;
    
    const screenW = DRAW_CONFIG.screenW;
    const screenH = DRAW_CONFIG.screenH;
    const scaledW = DRAW_CONFIG.canvasW * state.scale;
    const scaledH = DRAW_CONFIG.canvasH * state.scale;
    
    if (scaledW >= screenW) {
        state.moveBound.minX = -(scaledW - screenW);
        state.moveBound.maxX = 0;
    } else {
        state.moveBound.minX = (screenW - scaledW) / 2;
        state.moveBound.maxX = (screenW - scaledW) / 2;
    }
    
    if (scaledH >= screenH) {
        state.moveBound.minY = -(scaledH - screenH);
        state.moveBound.maxY = 0;
    } else {
        state.moveBound.minY = (screenH - scaledH) / 2;
        state.moveBound.maxY = (screenH - scaledH) / 2;
    }
}

function main_update_canvas_position() {
    const eps = 0.001;
    state.canvasX = Math.max(state.moveBound.minX - eps, Math.min(state.moveBound.maxX + eps, state.canvasX));
    state.canvasY = Math.max(state.moveBound.minY - eps, Math.min(state.moveBound.maxY + eps, state.canvasY));
}

function main_fetch_visible_rect() {
    // 命中判定覆盖几何版本：可见域由画布尺寸与屏幕尺寸共同决定，
    // 只看视图状态会让窗口 resize 后仍返回旧尺寸算出的可见域
    if (cachedVisibleRectScale === state.scale &&
        cachedVisibleRectX === state.canvasX &&
        cachedVisibleRectY === state.canvasY &&
        cachedVisibleRectVersion === main_geometry_version &&
        cachedVisibleRect) {
        return cachedVisibleRect;
    }

    cachedVisibleRectScale = state.scale;
    cachedVisibleRectX = state.canvasX;
    cachedVisibleRectY = state.canvasY;
    cachedVisibleRectVersion = main_geometry_version;
    
    // 确保缩放系数 > 0，防止除以零
    const scale = Math.max(0.01, state.scale || 1);
    const screenW = DRAW_CONFIG.screenW || 1;
    const screenH = DRAW_CONFIG.screenH || 1;
    
    let visibleX = Math.max(0, -state.canvasX / scale);
    let visibleY = Math.max(0, -state.canvasY / scale);
    let visibleW = Math.min(DRAW_CONFIG.canvasW - visibleX, screenW / scale);
    let visibleH = Math.min(DRAW_CONFIG.canvasH - visibleY, screenH / scale);
    
    const padding = 10;
    visibleX = Math.max(0, visibleX - padding);
    visibleY = Math.max(0, visibleY - padding);
    visibleW = Math.min(DRAW_CONFIG.canvasW - visibleX, visibleW + padding * 2);
    visibleH = Math.min(DRAW_CONFIG.canvasH - visibleY, visibleH + padding * 2);
    
    cachedVisibleRect = {
        x: visibleX,
        y: visibleY,
        width: visibleW,
        height: visibleH
    };
    
    return cachedVisibleRect;
}

function main_update_color_buttons(panel) {
    panel = panel || document.querySelector('.pen-control-panel');
    if (!panel) return;
    const mode = panel.dataset.mode;
    if (mode === 'comment') {
        panel.querySelectorAll('.pen-color-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.color === DRAW_CONFIG.penColor);
        });
    }
    const currentSize = mode === 'eraser' ? DRAW_CONFIG.eraserSize : DRAW_CONFIG.penWidth;
    panel.querySelectorAll('.size-preset-btn').forEach(btn => {
        btn.classList.toggle('active', parseInt(btn.dataset.size) === currentSize);
    });
    const label = panel.querySelector('.pen-size-label');
    if (label) label.textContent = currentSize + 'px';
}

// === 工具粗细：单一写入口 ===
// 工具栏预设、设置面板「默认粗细」圆点、启动回放、settings-changed 全部走
// main_set_tool_size / main_apply_tool_size；别处不再直接赋值 DRAW_CONFIG。

/** 收进 TOOL_SIZE_SPEC 的范围。返回 null 表示输入无效（不写状态、不落盘）。 */
function main_clamp_tool_size(kind, value) {
    const spec = TOOL_SIZE_SPEC[kind];
    if (!spec) return null;
    // 只接受数字或数字字符串：null / undefined / 布尔 / 对象都不能被 Number()
    // 悄悄转成 0 或 1 再写进配置。
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && value.trim() === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.min(spec.max, Math.max(spec.min, Math.round(n)));
}

/** 只写内存并刷新 UI（启动 / settings-changed 回放用）。 */
function main_apply_tool_size(kind, value) {
    const spec = TOOL_SIZE_SPEC[kind];
    if (!spec) return false;
    const size = main_clamp_tool_size(kind, value);
    if (size === null) return false;
    DRAW_CONFIG[spec.key] = size;
    main_refresh_tool_size_ui(kind);
    return true;
}

/** 唯一改值入口：校验 → 写 DRAW_CONFIG → 刷新镜像 UI → 落盘一次。 */
async function main_set_tool_size(kind, value, opts = {}) {
    const spec = TOOL_SIZE_SPEC[kind];
    if (!spec || !main_apply_tool_size(kind, value)) return false;
    if (opts.persist !== false) {
        await main_persist_tool_size(spec.key, DRAW_CONFIG[spec.key]);
    }
    return true;
}

/** 刷新所有镜像同一份粗细的 UI：笔面板、橡皮光标提示、设置面板默认点。 */
function main_refresh_tool_size_ui(kind) {
    const spec = TOOL_SIZE_SPEC[kind];
    if (!spec) return;
    const panel = document.querySelector('.pen-control-panel');
    if (panel && panel.dataset.mode === spec.mode) main_update_color_buttons(panel);
    if (kind === 'eraser') {
        window.blackboardManager?.drawing_engine?.refresh_eraser_hint_size?.();
        const reader = window.documentReaderManager;
        if (reader?._eraser_hint?.classList?.contains('active')) {
            // 阅读器提示圈每次 show 都从 DRAW_CONFIG 重算尺寸。
            reader._show_eraser_hint?.();
        }
    }
    window.settings_sync_tool_size?.(kind, DRAW_CONFIG[spec.key]);
}

/**
 * 设置写盘的唯一底层实现：settings.js 的 settings_save_all_local 也委托到这里。
 * 设置面板是懒加载模块，工具栏改粗细时它可能还没加载，所以实现必须住在常驻的
 * main.js，而不是只在面板打开后才存在的模块里。
 */
async function main_save_settings_patch(patch) {
    if (!window.__TAURI__) return false;
    const { invoke } = window.__TAURI__.core;
    try {
        await invoke('settings_save_all', { settings: patch });
    } catch (error) {
        console.error('保存设置失败:', error);
        return false;
    }
    // 广播失败不等于保存失败：配置已经落盘，若在这里返回 false，调用方会
    // 提示「保存失败」并拒绝更新内存快照，UI 反而与磁盘不一致。
    try {
        const { emit } = window.__TAURI__.event;
        await emit('settings-changed', patch);
    } catch (error) {
        console.error('广播设置变更失败:', error);
    }
    return true;
}

function main_persist_tool_size(key, size) {
    const patch = { [key]: size };
    // 设置面板已加载时走它的入口（顺带更新 _loadedSettings 快照）；
    // 未加载时直接走同一个底层写盘函数。
    if (typeof window.settings_save_all_local === 'function') {
        return window.settings_save_all_local(patch);
    }
    return main_save_settings_patch(patch);
}

function main_show_pen_control_panel(triggerBtn, mode) {
    let panel = document.querySelector('.pen-control-panel');
    if (!panel) {
        panel = document.createElement('div');
        panel.className = 'pen-control-panel';
        panel.innerHTML = `
            <div class="pen-color-buttons" id="penPanelColors"></div>
            <div class="pen-size-presets" id="penPanelSizes"></div>
            <span class="pen-size-label" id="penPanelSizeLabel"></span>
            <div class="eraser-clear-sep" id="eraserClearSep"></div>
            <div class="eraser-clear-track" id="eraserClearTrack">
                <input type="range" min="0" max="100" value="0" class="eraser-clear-slider" id="eraserClearSlider">
                <span class="eraser-hint-text" id="eraserHintText">拖动清空笔迹</span>
            </div>
        `;
        document.body.appendChild(panel);

        const clearSlider = panel.querySelector('.eraser-clear-slider');
        const hintText = panel.querySelector('.eraser-hint-text');
        if (clearSlider) {
            clearSlider.addEventListener('input', () => {
                const pct = clearSlider.value;
                clearSlider.style.setProperty('--fill', pct + '%');
                if (hintText) hintText.classList.toggle('hidden', pct !== '0');
                if (pct === '100') {
                    if (window.blackboardManager?.is_open) {
                        window.blackboardManager.handle_clear();
                    } else if (window.documentReaderManager?.is_open) {
                        window.documentReaderManager.handle_clear();
                    } else {
                        main_delete_all_drawings();
                    }
                    clearSlider.value = '0';
                    clearSlider.style.setProperty('--fill', '0%');
                    // 清空完成后自动收纳面板（此前需手动点图标收回）
                    panel.classList.remove('visible');
                }
            });
            clearSlider.addEventListener('pointerup', () => {
                if (clearSlider.value === '100') return;
                clearSlider.value = '0';
                clearSlider.style.setProperty('--fill', '0%');
                if (hintText) hintText.classList.remove('hidden');
            });
            clearSlider.style.setProperty('--fill', '0%');
        }

        document.addEventListener('mousedown', (e) => {
            if (panel.classList.contains('visible') && !panel.contains(e.target)) {
                const triggerEl = document.getElementById(panel.dataset.triggerId);
                if (triggerEl && !triggerEl.contains(e.target)) {
                    panel.classList.remove('visible');
                }
            }
        }, true);
    }

    if (panel.classList.contains('visible') && panel.dataset.triggerId === triggerBtn.id) {
        panel.classList.remove('visible');
        return;
    }

    // 先把触发按钮的几何读出来：下面要写面板内容与样式，写完再读就是一次
    // 强制同步布局。位置计算需要的只有这两个矩形，集中到最后一起写。
    const rect = triggerBtn.getBoundingClientRect();

    panel.dataset.mode = mode;
    panel.dataset.triggerId = triggerBtn.id;

    const colorContainer = panel.querySelector('.pen-color-buttons');
    const sizeContainer = panel.querySelector('.pen-size-presets');
    const sizeLabel = panel.querySelector('.pen-size-label');

    if (mode === 'comment') {
        colorContainer.style.display = '';
        // 首次构建颜色按钮，之后仅切换 active 状态
        if (!colorContainer.children.length) {
            const colors = DRAW_CONFIG.penColors || [];
            colors.forEach((color) => {
                const btn = document.createElement('button');
                btn.className = 'pen-color-btn';
                btn.dataset.color = color;
                btn.style.background = color;
                const isLight = color.toLowerCase() === '#ffffff' || color.toLowerCase() === '#fff';
                btn.classList.add(isLight ? 'light-color' : 'dark-color');
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    DRAW_CONFIG.penColor = color;
                    main_update_color_buttons(panel);
                    panel.classList.remove('visible');
                });
                colorContainer.appendChild(btn);
            });
        }
        // 仅切换 active 状态，不重建 DOM
        colorContainer.querySelectorAll('.pen-color-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.color === DRAW_CONFIG.penColor);
        });
    } else {
        colorContainer.style.display = 'none';
    }

    // 尺寸按钮同理：首次构建，之后切换 active
    if (!sizeContainer.children.length || sizeContainer._lastMode !== mode) {
        sizeContainer.replaceChildren();
        sizeContainer._lastMode = mode;
        const presets = mode === 'eraser' ? DRAW_CONFIG.eraserSizePresets : DRAW_CONFIG.penSizePresets;
        presets.forEach((size) => {
            const btn = document.createElement('button');
            btn.className = 'size-preset-btn';
            btn.dataset.size = size;
            btn.style.setProperty('--dot-size', Math.max(4, Math.min(size * 1.2, 24)) + 'px');
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                // 唯一入口：写 DRAW_CONFIG、刷新面板/光标/设置面板圆点并落盘。
                main_set_tool_size(mode === 'eraser' ? 'eraser' : 'pen', size);
                panel.classList.remove('visible');
            });
            sizeContainer.appendChild(btn);
        });
    }
    const currentSize = mode === 'eraser' ? DRAW_CONFIG.eraserSize : DRAW_CONFIG.penWidth;
    sizeContainer.querySelectorAll('.size-preset-btn').forEach(btn => {
        const sz = parseInt(btn.dataset.size);
        btn.classList.toggle('active', sz === currentSize);
        btn.style.setProperty('--dot-color', mode === 'eraser' ? 'var(--color-muted)' : (DRAW_CONFIG.penColor || '#888'));
    });

    sizeLabel.textContent = currentSize + 'px';

    const clearSep = panel.querySelector('.eraser-clear-sep');
    const clearTrack = panel.querySelector('.eraser-clear-track');
    if (clearSep && clearTrack) {
        clearSep.style.display = mode === 'eraser' ? '' : 'none';
        clearTrack.style.display = mode === 'eraser' ? '' : 'none';
    }

    // 读 → 写分离：显示后再量一次面板尺寸（这是唯一不可避免的强制布局），
    // 之后只写位置，不再回读。
    panel.classList.add('visible');
    const panelRect = panel.getBoundingClientRect();
    let left = rect.left + (rect.width - panelRect.width) / 2;
    let top = rect.bottom + 8;
    if (left < 8) left = 8;
    if (left + panelRect.width > window.innerWidth - 8) {
        left = window.innerWidth - panelRect.width - 8;
    }
    if (top + panelRect.height > window.innerHeight - 8) {
        top = rect.top - panelRect.height - 8;
    }
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
}

/** 收起笔工具面板（选色/尺寸/清屏滑条）。书写起笔时调用，
 *  因 InputSource 的 pointerdown 会 preventDefault 抑制兼容 mousedown，
 *  面板自带的"点击外部关闭"在触屏/手写笔下不生效。 */
window.main_hide_pen_control_panel = function () {
    const panel = document.querySelector('.pen-control-panel');
    if (panel) panel.classList.remove('visible');
};

function main_update_ui_state() {
    const startupScreen = document.getElementById('startupScreen');
    if (startupScreen) {
        const reader = window.documentReaderManager;
        const hasOpenDoc = window.state?.fileList?.length > 0 &&
            (reader?.is_open === true || !!reader?._switching ||
             window.state.fileList.some(f => f && f.is_loading));
        startupScreen.style.display = hasOpenDoc ? 'none' : 'flex';
    }
    main_update_tabs();
}

// ====== 导入期直接切入阅读器（替代覆盖首页的全屏遮罩）======
// 点击打开文档时立即创建占位标签并滑入阅读器面板，直接进入阅读器视图，
// PDF 在原位渲染（不再在阅读器内显示加载层）。导入完成后再填充占位标签并 open()。

function main_reveal_reader_view(idx) {
    const reader = window.documentReaderManager;
    const panel = document.getElementById('documentReaderPanel');
    if (panel && !panel.classList.contains('active')) panel.classList.add('active');
    const startup = document.getElementById('startupScreen');
    if (startup) startup.style.display = 'none';
    if (reader && idx >= 0) reader._loading_index = idx;
    // 导入期即显示阅读器内加载层（覆盖首页/解析/首屏渲染，直至首屏 DOM 渲染完成）
    if (reader && !document.getElementById('loadingOverlay')) reader._show_reader_loading();
}

function main_cancel_import_view(idx) {
    const reader = window.documentReaderManager;
    const folder = (idx >= 0) ? state.fileList[idx] : null;
    if (folder && folder.is_loading) {
        const p = folder.filePath;
        state.fileList.splice(idx, 1);
        if (reader && reader.folder_index > idx) reader.folder_index--;
        if (state._loadingPaths && p) state._loadingPaths.delete(p);
    }
    if (reader) {
        reader._loading_index = null;
        reader._hide_reader_loading();
        // 没有其他已打开文档时才收起阅读器面板、回到首页
        if (!reader.is_open) {
            const panel = document.getElementById('documentReaderPanel');
            if (panel) panel.classList.remove('active');
        }
    }
    main_update_tabs();
    main_update_ui_state();
}

// ====== 复杂文字：检测文档是否需要系统字体，并征询用户 ======
// pdf.js 在 fontExtraProperties + useSystemFonts 下会把「未嵌入、被系统字体替换」
// 的字体写进 textContent.styles[name].fontSubstitution；InvalidPDFjsFont_* 是
// 字体解析失败的兜底名。任一出现即说明文档里有字形需要系统字体才能正确显示。
const _fontFallbackAskedFolders = new WeakSet();
const FONT_FALLBACK_SCAN_PAGES = 3;

async function main_document_needs_system_font(doc) {
    if (!doc) return false;
    try {
        const n = Math.min(FONT_FALLBACK_SCAN_PAGES, doc.numPages || 0);
        for (let p = 1; p <= n; p++) {
            const page = await doc.getPage(p);
            const tc = await page.getTextContent({ disableNormalization: true });
            const styles = tc?.styles || {};
            for (const name of Object.keys(styles)) {
                if (styles[name]?.fontSubstitution || /^InvalidPDFjsFont_/.test(name)) return true;
            }
        }
    } catch (e) {
        console.warn('[font-fallback] 检测失败（按不需要处理）:', e);
    }
    return false;
}

async function main_ask_system_font_fallback(folder) {
    if (!folder || window.__systemFontFallback === true) return;
    if (_fontFallbackAskedFolders.has(folder)) return;
    _fontFallbackAskedFolders.add(folder);
    if (!(await main_document_needs_system_font(folder.pdfDoc))) return;

    const t = (k, fb) => window.i18n?.format_translate(k) || fb;
    const dialog = document.createElement('dialog');
    dialog.className = 'font-fallback-dialog';

    const title = document.createElement('h3');
    title.textContent = t('settings.systemFontDetectTitle', '检测到特殊字体');
    const body = document.createElement('p');
    body.textContent = t('settings.systemFontDetectBody',
        '该文档含有未嵌入的字体，部分字符（如音符）可能显示为方框。是否启用系统字体补全？启用后渲染会变慢。');
    const row = document.createElement('div');
    row.className = 'font-fallback-buttons';

    const later = document.createElement('button');
    later.type = 'button';
    later.textContent = t('settings.systemFontDetectLater', '暂不');
    const enable = document.createElement('button');
    enable.type = 'button';
    enable.className = 'primary';
    enable.textContent = t('settings.systemFontDetectEnable', '启用补全');

    const close = (yes) => {
        if (dialog.open) dialog.close();
        dialog.remove();
        if (!yes) return;
        (async () => {
            try {
                // 先同步内存标志，确保紧随其后的重渲染立刻走主线程路径，
                // 不等 settings-changed 的异步分发（落盘失败时至少本次会话生效）。
                window.__systemFontFallback = true;
                if (window.__TAURI__) {
                    const { invoke } = window.__TAURI__.core;
                    const { emit } = window.__TAURI__.event;
                    await invoke('settings_save_all', { settings: { systemFontFallback: true } });
                    await emit('settings-changed', { systemFontFallback: true });
                } else {
                    window.__systemFontFallback = true;
                }
                // 让已打开的文档立即用新口径重渲染：更新 pdfDoc 上的标志，
                // 关闭 worker 里的旧文档（ensure_document 下次会以新 flag 重新 open）。
                // 不再需要"回主线程慢路径"——worker 的 FontFace 路径已能补字。
                const reader = window.documentReaderManager;
                if (reader?.is_open) {
                    const folder = reader._get_active_folder?.();
                    if (folder?.pdfDoc) {
                        Object.defineProperty(folder.pdfDoc, '_vpUseSystemFonts', {
                            value: true, writable: true, configurable: true, enumerable: false
                        });
                    }
                    reader._render_host?.close_document?.();
                    if (reader._render_host) reader._render_host._open_failed_doc = null;
                    reader.apply_perf_tier?.(reader.render_perf_tier || 'balanced');
                }
            } catch (e) {
                console.error('[font-fallback] 启用失败:', e);
            }
        })();
    };
    later.addEventListener('click', () => close(false));
    enable.addEventListener('click', () => close(true));
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(false); });

    dialog.append(title, body, row);
    row.append(later, enable);
    document.body.appendChild(dialog);
    dialog.showModal();
}

/**
 * 字体探测要解析 1–3 页文字层：推迟到首帧提交之后再做，避免与首屏渲染
 * 抢主线程和 pdf.js worker。用 idle 轮询 `_pending_first_render`，
 * 文档已被换掉则放弃（提示只属于那个文档）。
 */
function main_ask_font_fallback_after_first_render(folder) {
    const reader = window.documentReaderManager;
    const schedule = (fn) => {
        if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 2000 });
        else setTimeout(fn, 200);
    };
    let attempts = 0;
    const attempt = () => {
        if (!reader) return;
        // 打开还在进行（或首帧未提交）：等下一次空闲，最多重排 20 次（约几十秒上限）。
        if ((!reader.is_open || reader._pending_first_render) && ++attempts < 20) {
            schedule(attempt);
            return;
        }
        if (reader._active_folder !== folder) return;
        main_ask_system_font_fallback(folder);
    };
    schedule(attempt);
}

function main_finish_import_view(idx, folder, autoOpen) {
    const reader = window.documentReaderManager;
    if (idx >= 0 && state.fileList[idx]) {
        // 导入完成：用真实数据填充占位标签，再打开（避免重复标签）
        const ph = state.fileList[idx];
        Object.assign(ph, folder);
        ph.is_loading = false;
        if (state._loadingPaths && ph.filePath) state._loadingPaths.delete(ph.filePath);
        if (reader) {
            reader._loading_index = null;
            reader.open(idx);
            main_ask_font_fallback_after_first_render(ph);
        }
    } else {
        // 非 autoOpen：沿用原行为（仅入列，autoOpen 才打开）；
        // 退回全屏遮罩时必须在此收起，否则遮罩残留
        DocLoader.hide_loading_overlay();
        state.fileList.push(folder);
        if (autoOpen && reader) {
            reader.open(state.fileList.length - 1);
            main_ask_font_fallback_after_first_render(folder);
        }
    }
}

// ====== 标签栏交互增强（快捷键 / 中键 / 右键菜单 / 横向滚轮） ======

/** 关闭标签右键菜单 */
function main_hide_tab_context_menu() {
    const existing = document.getElementById('titlebarTabContextMenu');
    if (!existing) return;
    if (existing._dismiss_handler) {
        document.removeEventListener('mousedown', existing._dismiss_handler, true);
        existing._dismiss_handler = null;
    }
    existing.remove();
}

/**
 * 标签右键菜单：关闭 / 关闭其他 / 关闭右侧。
 * 批量关闭从末尾向前逐个执行，避免 splice 导致索引位移。
 */
function main_show_tab_context_menu(event, tabIndex) {
    main_hide_tab_context_menu();
    const file_list = state.fileList || [];
    const translate = (key, fallback) => window.i18n?.format_translate(key) || fallback;

    const items = [
        { label: translate('tabs.close', '关闭标签'), action: () => main_close_tab(tabIndex) }
    ];
    if (file_list.length > 1) {
        items.push({
            label: translate('tabs.closeOthers', '关闭其他标签'),
            action: async () => {
                for (let i = file_list.length - 1; i >= 0; i--) {
                    if (i !== tabIndex) await main_close_tab(i);
                }
            }
        });
    }
    if (tabIndex >= 0 && tabIndex < file_list.length - 1) {
        items.push({
            label: translate('tabs.closeRight', '关闭右侧标签'),
            action: async () => {
                for (let i = file_list.length - 1; i > tabIndex; i--) {
                    await main_close_tab(i);
                }
            }
        });
    }

    const menu = document.createElement('div');
    menu.id = 'titlebarTabContextMenu';
    menu.className = 'tab-context-menu';
    for (const item of items) {
        const btn = document.createElement('button');
        btn.className = 'tab-context-menu-item';
        btn.textContent = item.label;
        btn.addEventListener('click', () => {
            main_hide_tab_context_menu();
            item.action();
        });
        menu.appendChild(btn);
    }
    document.body.appendChild(menu);

    // 视口内钳制，避免菜单溢出屏幕
    const rect = menu.getBoundingClientRect();
    const x = Math.max(4, Math.min(event.clientX, window.innerWidth - rect.width - 8));
    const y = Math.max(4, Math.min(event.clientY, window.innerHeight - rect.height - 8));
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';

    // 点击菜单外任意位置即关闭
    const dismiss = (e) => {
        if (!menu.contains(e.target)) main_hide_tab_context_menu();
    };
    menu._dismiss_handler = dismiss;
    setTimeout(() => document.addEventListener('mousedown', dismiss, true), 0);
}

/** 全局标签快捷键：Esc 关右键菜单/设置、Ctrl+W 关当前文档标签、Ctrl+Tab 循环切换 */
function main_setup_tab_hotkeys() {
    if (window.__tabHotkeysBound) return;
    window.__tabHotkeysBound = true;
    document.addEventListener('keydown', (e) => {
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;

        if (e.key === 'Escape') {
            // 右键菜单打开时：仅关闭菜单并阻断阅读器的 Esc（避免误关底层文档）
            if (document.getElementById('titlebarTabContextMenu')) {
                e.preventDefault();
                e.stopImmediatePropagation();
                main_hide_tab_context_menu();
                return;
            }
            const panel = document.getElementById('settingsPanel');
            if (state.settingsOpen && panel && panel.style.display === 'flex') {
                e.preventDefault();
                // 阻断传播：否则关闭设置后阅读器 keydown 里的面板守卫已失效，
                // 同一次 Esc 会继续把底层文档也关掉
                e.stopImmediatePropagation();
                main_close_settings();
            }
            return;
        }

        if (!(e.ctrlKey || e.metaKey)) return;

        // Ctrl+W：关闭当前激活的文档标签
        if (e.key === 'w' || e.key === 'W') {
            e.preventDefault();
            const reader = window.documentReaderManager;
            if (reader?.is_open === true && reader.folder_index >= 0) {
                main_close_tab(reader.folder_index);
            }
            return;
        }

        // Ctrl+Tab / Ctrl+Shift+Tab：在文档标签间循环切换
        if (e.key === 'Tab') {
            e.preventDefault();
            const reader = window.documentReaderManager;
            if (!reader || reader.is_open !== true) return;
            const len = state.fileList.length;
            if (len < 2) return;
            const next = e.shiftKey
                ? (reader.folder_index - 1 + len) % len
                : (reader.folder_index + 1) % len;
            main_switch_to_tab(next);
        }
    });
}

/** 标签栏纵向滚轮映射为横向滚动（标签过多溢出时可用滚轮浏览） */
function main_setup_tabs_wheel() {
    const el = document.getElementById('titlebarTabs');
    if (!el || el._wheel_mapped) return;
    el._wheel_mapped = true;
    el.addEventListener('wheel', (e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            el.scrollLeft += e.deltaY;
            e.preventDefault();
        }
    }, { passive: false });
    // 滚动/尺寸变化时同步两侧渐隐提示。scroll 是高频事件，每次都要读
    // scrollWidth（强制布局），因此用 rAF 合批：一帧最多读一次。
    el.addEventListener('scroll', main_schedule_tabs_scroll_fade, { passive: true });
    window.addEventListener('resize', main_schedule_tabs_scroll_fade);
    main_update_tabs_scroll_fade();
}

// scroll/resize 的 rAF 合批入口（同一帧内只排一次）。
let _tabs_fade_raf = 0;
function main_schedule_tabs_scroll_fade() {
    if (_tabs_fade_raf) return;
    _tabs_fade_raf = requestAnimationFrame(() => {
        _tabs_fade_raf = 0;
        main_update_tabs_scroll_fade();
    });
}

/** 依据滚动位置切换标签栏两侧渐隐（fade-left / fade-right 类） */
function main_update_tabs_scroll_fade() {
    const el = document.getElementById('titlebarTabs');
    if (!el) return;
    const max_scroll = el.scrollWidth - el.clientWidth;
    const scrollable = max_scroll > 4;
    el.classList.toggle('fade-left', scrollable && el.scrollLeft > 2);
    el.classList.toggle('fade-right', scrollable && el.scrollLeft < max_scroll - 2);
}

// 同一任务里 main_update_tabs 常被连调两三次（切标签前后 + main_update_ui_state）。
// 每次都是全量 replaceChildren：标签节点与它们的点击/中键/右键/拖拽监听全部重建。
// 状态没变时直接跳过；重试定时器也必须有出口（旧实现容器缺失时每 200ms 永久重试）。
let _tabs_render_sig = null;
let _tabs_retry_timer = null;
let _tabs_retry_count = 0;

function _tabs_state_signature() {
    const reader = window.documentReaderManager;
    const settingsPanel = document.getElementById('settingsPanel');
    const settingsVisible = !!(settingsPanel && settingsPanel.style.display === 'flex');
    const files = (state.fileList || [])
        .map(f => (f && f.name ? f.name : '') + (f && f.is_loading ? '\u0001L' : ''))
        .join('\u0001');
    return [
        files,
        reader?.is_open === true ? 1 : 0,
        reader?._switching || 0,
        reader?._loading_index ?? -1,
        reader?.folder_index ?? -1,
        state.settingsOpen ? 1 : 0,
        settingsVisible ? 1 : 0,
        window.i18n?.current_locale || '',
    ].join('\u0002');
}

function main_update_tabs() {
    const tabsContainer = document.getElementById('titlebarTabs');
    if (!tabsContainer) {
        if (_tabs_retry_timer || _tabs_retry_count >= 25) return;
        _tabs_retry_timer = setTimeout(() => {
            _tabs_retry_timer = null;
            _tabs_retry_count++;
            main_update_tabs();
        }, 200);
        return;
    }
    _tabs_retry_count = 0;
    if (_tabs_retry_timer) {
        clearTimeout(_tabs_retry_timer);
        _tabs_retry_timer = null;
    }
    const sig = _tabs_state_signature();
    if (sig === _tabs_render_sig) return;
    _tabs_render_sig = sig;
    const fileList = state.fileList || [];
    const isReaderOpen = window.documentReaderManager?.is_open === true;

    tabsContainer.replaceChildren();

    const settingsPanel = document.getElementById('settingsPanel');
    const settingsVisible = settingsPanel && settingsPanel.style.display === 'flex';

    // 主页标签（固定第一位，不可拖拽）
    const homeTab = document.createElement('button');
    homeTab.className = 'titlebar-tab';
    if (!isReaderOpen && !settingsVisible && !window.documentReaderManager?._switching) homeTab.classList.add('active');
    const homeLabel = document.createElement('span');
    homeLabel.className = 'tab-label';
    homeLabel.textContent = window.i18n?.format_translate('toolbar.home') || '主页';
    homeTab.appendChild(homeLabel);
    homeTab.addEventListener('click', () => main_switch_home());
    tabsContainer.appendChild(homeTab);

    // 设置标签（可拖拽）
    if (state.settingsOpen) {
        const settingsTab = document.createElement('button');
        settingsTab.className = settingsVisible ? 'titlebar-tab active' : 'titlebar-tab';
        settingsTab.dataset.tabType = 'settings';
        const settingsLabel = document.createElement('span');
        settingsLabel.className = 'tab-label';
        settingsLabel.textContent = window.i18n?.format_translate('settings.title') || '设置';
        settingsTab.appendChild(settingsLabel);
        const close = document.createElement('span');
        close.className = 'tab-close';
        close.textContent = '×';
        close.addEventListener('click', (e) => {
            e.stopPropagation();
            main_close_settings();
        });
        settingsTab.appendChild(close);
        // 中键点击关闭设置伪标签
        settingsTab.addEventListener('auxclick', (e) => {
            if (e.button === 1) {
                e.preventDefault();
                e.stopPropagation();
                main_close_settings();
            }
        });
        settingsTab.addEventListener('click', () => {
            if (settingsTab._dragJustHappened) { settingsTab._dragJustHappened = false; return; }
            const panel = document.getElementById('settingsPanel');
            if (!state.settingsOpen) {
                main_show_settings_window();
            } else if (panel && panel.style.display !== 'flex') {
                const drToolbar = document.getElementById('drToolbar');
                if (drToolbar) drToolbar.style.display = 'none';
                panel.style.display = 'flex';
                main_update_tabs();
            }
        });
        tabsContainer.appendChild(settingsTab);
    }

    // 文档标签（可拖拽）
    fileList.forEach((folder, index) => {
        const tab = document.createElement('button');
        tab.className = 'titlebar-tab';
        tab.dataset.index = index;
        tab.dataset.tabType = 'doc';
        // 防御性判断：仅在阅读器打开或正在切往该标签时高亮，
        // 否则 folder_index 残留时会出现主页与文档标签同时高亮；
        // 切换进行中也高亮目标标签，保证大文档加载期间有明确的视觉反馈；
        // 导入占位标签（is_loading）同样高亮，加载动画期间标签即处于激活态
        const reader_mgr = window.documentReaderManager;
        const isActiveDoc = reader_mgr && !settingsVisible &&
            (reader_mgr.is_open === true || !!reader_mgr._switching ||
             reader_mgr._loading_index === index) &&
            reader_mgr.folder_index === index;
        const isLoadingThis = reader_mgr && reader_mgr._loading_index === index && !settingsVisible;
        if (isActiveDoc || isLoadingThis) {
            tab.classList.add('active');
        }

        const label = document.createElement('span');
        label.className = 'tab-label';
        label.textContent = folder.name || window.i18n?.format_translate('tabs.document') || '文档';
        tab.appendChild(label);
        tab.title = folder.name || '';

        const close = document.createElement('span');
        close.className = 'tab-close';
        close.textContent = '×';
        close.addEventListener('click', (e) => {
            e.stopPropagation();
            main_close_tab(parseInt(tab.dataset.index));
        });
        tab.appendChild(close);

        tab.addEventListener('click', () => {
            if (tab._dragJustHappened) { tab._dragJustHappened = false; return; }
            main_switch_to_tab(parseInt(tab.dataset.index));
        });

        // 中键点击直接关闭该标签
        tab.addEventListener('auxclick', (e) => {
            if (e.button !== 1) return;
            e.preventDefault();
            e.stopPropagation();
            main_close_tab(parseInt(tab.dataset.index));
        });

        // 右键菜单：关闭 / 关闭其他 / 关闭右侧
        tab.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            main_show_tab_context_menu(e, parseInt(tab.dataset.index));
        });

        _enable_tab_drag(tab, tabsContainer);
        tabsContainer.appendChild(tab);
    });

    // 任务栏窗口标题跟随当前文档（缓存上次值，变化才发 IPC）
    let win_title = 'ViewPDF';
    const active_reader = window.documentReaderManager;
    if (active_reader?.is_open === true && active_reader.folder_index >= 0 &&
        state.fileList[active_reader.folder_index]) {
        win_title = `${state.fileList[active_reader.folder_index].name} - ViewPDF`;
    }
    if (win_title !== window.__lastWinTitle) {
        window.__lastWinTitle = win_title;
        try {
            const p = window.__TAURI__?.window?.getCurrentWindow()?.setTitle(win_title);
            p?.catch?.(() => {});
        } catch (_) {}
    }

    // 标签重建后同步滚动渐隐状态（布局在下一帧才稳定）
    requestAnimationFrame(main_update_tabs_scroll_fade);
}

/** 给标签绑定拖拽排序（绕过 Tauri drag-region 拦截） */
function _enable_tab_drag(tab, tabsContainer) {
    tab.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('.tab-close')) return;
        e.preventDefault();
        e.stopPropagation();
        const startX = e.clientX;
        const startY = e.clientY;
        const tabRect = tab.getBoundingClientRect();
        const offsetX = e.clientX - tabRect.left;
            let clone = null;
            let dragging = false;
            let currentOverPos = -1;
            let currentHalf = 'right';
            let cachedTabs = [];
            let cachedTabRects = [];

        const onMouseMove = (e2) => {
            const dx = e2.clientX - startX;
            const dy = e2.clientY - startY;
            if (!dragging && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
                dragging = true;
                tab.classList.add('dragging');
                clone = tab.cloneNode(true);
                clone.className = 'titlebar-tab tab-drag-clone';
                clone.style.position = 'fixed';
                clone.style.zIndex = '9999';
                clone.style.pointerEvents = 'none';
                clone.style.width = tabRect.width + 'px';
                clone.style.height = tabRect.height + 'px';
                clone.style.left = (e.clientX - offsetX) + 'px';
                clone.style.top = tabRect.top + 'px';
                clone.style.transition = 'none';
                document.body.appendChild(clone);
                // 缓存标签列表，拖拽期间不会变化
                cachedTabs = Array.from(tabsContainer.querySelectorAll('.titlebar-tab'));
                cachedTabRects = cachedTabs.map(t => t.getBoundingClientRect());
            }
            if (!dragging) return;
            if (clone) clone.style.left = (e2.clientX - offsetX) + 'px';
            // 检测悬停目标
            const allTabs = cachedTabs;
            const myPos = allTabs.indexOf(tab);
            let foundPos = myPos;
            let foundHalf = 'right';
            for (let i = 0; i < allTabs.length; i++) {
                if (allTabs[i] === tab) continue;
                const r = cachedTabRects[i];
                if (e2.clientX >= r.left && e2.clientX <= r.right) {
                    foundPos = i;
                    foundHalf = e2.clientX < r.left + r.width / 2 ? 'left' : 'right';
                    break;
                }
            }
            // 超出最后标签右侧
            if (allTabs.length > 0 && allTabs[allTabs.length - 1] !== tab && e2.clientX > cachedTabRects[allTabs.length - 1].right) {
                foundPos = allTabs.length - 1;
                foundHalf = 'right';
            }
            if (foundPos !== currentOverPos || foundHalf !== currentHalf) {
                currentOverPos = foundPos;
                currentHalf = foundHalf;
                allTabs.forEach(t => t.classList.remove('drag-over-left', 'drag-over-right'));
                const target = allTabs[foundPos];
                if (target && target !== tab) {
                    target.classList.add(foundHalf === 'left' ? 'drag-over-left' : 'drag-over-right');
                }
            }
        };

        const onMouseUp = () => {
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
            tab.classList.remove('dragging');
            if (clone) { clone.remove(); clone = null; }
            tabsContainer.querySelectorAll('.titlebar-tab').forEach(t => {
                t.classList.remove('drag-over-left', 'drag-over-right');
            });
            if (!dragging) return;
            // 计算插入位置
            const allTabs = Array.from(tabsContainer.querySelectorAll('.titlebar-tab'));
            const fromPos = allTabs.indexOf(tab);
            let toPos = currentOverPos;
            if (currentHalf === 'right') toPos++;
            // 主页标签固定第一位，不允许把文档/设置标签插到它左侧
            if (toPos < 1) toPos = 1;
            if (fromPos === toPos || fromPos === toPos - 1) return;
            // 在 DOM 中移动标签
            if (toPos > fromPos) {
                tabsContainer.insertBefore(tab, allTabs[toPos]?.nextSibling || null);
            } else {
                tabsContainer.insertBefore(tab, allTabs[toPos]);
            }
            // 根据新的 DOM 顺序重建 fileList
            _sync_tabs_from_dom(tabsContainer);
            tab._dragJustHappened = true;
        };

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
    });
}

/** 从 DOM 标签顺序同步 fileList 和 folder_index */
function _sync_tabs_from_dom(tabsContainer) {
    const allTabs = Array.from(tabsContainer.querySelectorAll('.titlebar-tab'));
    const oldFileList = [...state.fileList];
    const newFileList = [];
    let oldFolderIndex = window.documentReaderManager?.folder_index ?? -1;
    let newFolderIndex = -1;

    for (const t of allTabs) {
        const type = t.dataset.tabType;
        if (type === 'settings') continue; // 设置标签跳过
        const oldIdx = parseInt(t.dataset.index);
        if (type === 'doc' && !isNaN(oldIdx) && oldFileList[oldIdx]) {
            if (oldIdx === oldFolderIndex) newFolderIndex = newFileList.length;
            newFileList.push(oldFileList[oldIdx]);
        }
    }
    state.fileList = newFileList;
    if (newFolderIndex >= 0) {
        window.documentReaderManager.folder_index = newFolderIndex;
    }
    allTabs.forEach(t => {
        if (t.dataset.tabType === 'doc') {
            const folder = oldFileList[parseInt(t.dataset.index)];
            t.dataset.index = state.fileList.indexOf(folder);
        }
    });
}

async function main_switch_home() {
    if (state.settingsOpen) main_hide_settings();
    if (window.documentReaderManager?.is_open) {
        await window.documentReaderManager.close();
        window.documentReaderManager.folder_index = -1;
    }
    main_update_tabs();
    main_update_ui_state();
}

function main_hide_settings() {
    const panel = document.getElementById('settingsPanel');
    if (panel) panel.style.display = 'none';
    // 如果阅读器还开着，恢复其工具栏
    if (window.documentReaderManager?.is_open) {
        const drToolbar = document.getElementById('drToolbar');
        if (drToolbar) drToolbar.style.display = '';
    }
}

async function main_switch_to_tab(index) {
    if (state.settingsOpen) main_hide_settings();
    const fileList = state.fileList || [];
    if (index < 0 || index >= fileList.length) return;
    // 导入占位标签尚未就绪，忽略切换/点击（避免打开空页）
    if (fileList[index]?.is_loading) return;
    const reader = window.documentReaderManager;
    if (!reader) return;
    if (reader.is_open && reader.folder_index === index) {
        main_update_tabs();
        return;
    }
    // 计数器而非布尔值：并发切换（快速连点标签）时，
    // 先完成的切换不会提前解除保护（pdfDoc.destroy 守卫依赖它）
    reader._switching = (reader._switching || 0) + 1;
    main_update_tabs();
    try {
        await reader.switch_to(index);
    } finally {
        reader._switching = Math.max(0, (reader._switching || 0) - 1);
    }
    main_update_tabs();
    main_update_ui_state();
}

async function main_close_tab(index) {
    const fileList = state.fileList || [];
    if (index < 0 || index >= fileList.length) return;
    // 导入中的占位标签不允许关闭（后台导入仍在写入该标签，关闭会导致索引错位/数据串写）
    if (fileList[index]?.is_loading) return;
    const reader = window.documentReaderManager;
    // 正在打开的目标标签不允许此时关闭：open() 尚未完成，
    // 提前移除会 revoke 其页面 blob URL 并使索引错位、批注缓存串写
    if (reader?._switching && fileList[index] === reader?._active_folder) {
        console.log('[tabs] 切换进行中，跳过对目标标签的关闭');
        return;
    }
    const isReaderOpen = reader?.is_open === true;
    if (isReaderOpen && reader?.folder_index === index) {
        await reader.close();
        reader.folder_index = -1;
    }
    const folder = fileList[index];
    if (state.fileList[index] !== folder) return;
    // 加密文档的会话密码随标签一起清除：重开同一路径应重新询问，不跨标签残留。
    if (folder?.filePath) main_clear_doc_password(folder.filePath);
    if (folder?.reloadPath && folder.reloadPath !== folder.filePath) {
        main_clear_doc_password(folder.reloadPath);
    }
    // 视图常驻：若关闭的是非活动（已 detach 保活）标签，显式丢弃其 detached DOM，
    // 释放 GPU 内存，避免 _tab_views 按 folder 对象持有引用导致泄漏
    if (reader?.discard_tab_view) reader.discard_tab_view(folder);
    if (folder?.docNumber !== undefined) {
        main_delete_pdf_blob_urls(folder.docNumber);
    }
    // 析构成功（或本来就没有解析态）才允许归还流登记：在途切换 / destroy 失败时
    // pdfDoc 可能仍在使用那个 URL。
    let doc_released = !folder?.pdfDoc;
    if (folder?.pdfDoc?.destroy && !reader?._switching) {
        try {
            await folder.pdfDoc.destroy();
            doc_released = true;
        } catch (error) {
            console.error('PDF 资源释放失败:', error);
        }
    }
    state.fileList.splice(index, 1);
    // 标签已经移出列表，此时归还它的 loopback 流登记。
    // PDF_STREAM 按路径常驻，不主动停就会每打开过一个文件就多一条到进程退出。
    if (doc_released) main_release_pdf_stream(folder?._streamPath);
    if (isReaderOpen && reader && reader.folder_index > index) {
        reader.folder_index--;
    } else if (reader && reader.folder_index >= state.fileList.length) {
        reader.folder_index = -1;
    }
    main_update_tabs();
    main_update_ui_state();
}

let _windowTransitioning = false;
let _windowTransitionTimer = null;

function main_set_window_transitioning() {
    _windowTransitioning = true;
    if (_windowTransitionTimer) clearTimeout(_windowTransitionTimer);
    // 400ms 覆盖最大化动画时间（~300ms），确保动画结束后才恢复 resize 处理
    _windowTransitionTimer = setTimeout(() => {
        _windowTransitioning = false;
        _windowTransitionTimer = null;
    }, 400);
}

function main_is_window_transitioning() {
    return _windowTransitioning;
}

function main_hide_window() {
    if (window.__TAURI__) {
        main_set_window_transitioning();
        const { getCurrentWindow } = window.__TAURI__.window;
        getCurrentWindow().minimize().catch(() => {});
    }
}

function main_toggle_maximize() {
    if (window.__TAURI__) {
        main_set_window_transitioning();
        const { getCurrentWindow } = window.__TAURI__.window;
        getCurrentWindow().toggleMaximize().catch(() => {});
    }
}

// 切换窗口系统全屏（独占整块显示器、隐藏系统标题栏，等同 F11）。
// 依赖 capability 里的 core:window:allow-set-fullscreen —— 它**不在**
// core:window:default 里，漏了这条权限时调用会被 ACL 拒绝，表现为按钮毫无反应。
async function main_toggle_fullscreen() {
    if (!window.__TAURI__) return false;
    const { getCurrentWindow } = window.__TAURI__.window;
    // 读当前态再置反，而不是无脑置 true：全屏还能被系统途径退出
    // （Win+↑、任务栏右键、其它窗口的「全屏」菜单），按钮必须能把它关回去。
    const current = await main_fetch_fullscreen();
    // Windows 上从「最大化」直接进全屏会留下任务栏高度的黑边：最大化窗口的
    // 恢复区域是工作区（排除了任务栏），setFullscreen 沿用这块区域就不会铺满
    // 整屏。进全屏前先还原为普通窗口，退出后由用户自行决定是否再最大化。
    // 用能力检测而非裸调用：测试里的极简 mock 只提供 setFullscreen/isFullscreen。
    if (!current) {
        try {
            const win = getCurrentWindow();
            if (typeof win.isMaximized === 'function' && await win.isMaximized()
                && typeof win.unmaximize === 'function') {
                await win.unmaximize();
            }
        } catch (_) { /* 还原失败不阻断全屏切换 */ }
    }
    try {
        await getCurrentWindow().setFullscreen(!current);
        return !current;
    } catch (e) {
        console.warn('[main] 切换全屏失败:', e);
        return current;
    }
}

// 当前是否全屏。isFullscreen 属于 core:window:default 覆盖的只读 is* 查询。
async function main_fetch_fullscreen() {
    if (!window.__TAURI__) return false;
    try {
        const { getCurrentWindow } = window.__TAURI__.window;
        return (await getCurrentWindow().isFullscreen()) === true;
    } catch (_) {
        return false;
    }
}

// 切换标题栏窗口控件样式：macOS 红绿灯（左置）/ Windows 经典（右置 ─ ▢ ✕）
// 两套控件组独立存在于 DOM，靠 #titlebar.macos-mode 类二选一显示
function main_apply_titlebar_style(macos_style) {
    document.getElementById('titlebar')?.classList.toggle('macos-mode', !!macos_style);
}

// 跟踪窗口最大化状态：驱动 Windows 样式最大化按钮 ▢/❐ 图标与提示文字切换
function main_setup_maximize_state_sync() {
    if (!window.__TAURI__) return;
    const { getCurrentWindow } = window.__TAURI__.window;
    const titlebar = document.getElementById('titlebar');
    const maxButtons = ['btnTitleMaximizeWin', 'btnTitleMaximizeMac']
        .map(id => document.getElementById(id))
        .filter(Boolean);
    let syncing = false;
    let pending = false;
    let sync_timer = null;
    const sync = async () => {
        if (syncing) { pending = true; return; }
        syncing = true;
        try {
            const maximized = await getCurrentWindow().isMaximized();
            titlebar?.classList.toggle('is-maximized', maximized);
            for (const btn of maxButtons) {
                btn.title = maximized ? '还原' : '最大化';
            }
        } catch (_) {} finally {
            syncing = false;
            if (pending) { pending = false; sync(); }
        }
    };
    // 拖拽改变窗口大小会连续产生大量 onResized；isMaximized 是跨进程调用，
    // 每个事件都发一次只会让 IPC 排队。等尺寸稳定 150ms 再查一次。
    const schedule_sync = () => {
        if (sync_timer) clearTimeout(sync_timer);
        sync_timer = setTimeout(() => { sync_timer = null; sync(); }, 150);
    };
    getCurrentWindow().onResized(() => { schedule_sync(); }).catch(() => {});
    sync();
}

function main_submit_close_window() {
    if (window.__TAURI__) {
        const { getCurrentWindow } = window.__TAURI__.window;
        getCurrentWindow().close().catch(() => {});
    }
}

// 绑定所有事件
function main_setup_all_events() {
    // 标题栏按钮（mac/win 两套控件组共用同一处理器）
    const titleButtonBindings = [
        ['btnTitleMinimizeWin', main_hide_window],
        ['btnTitleMinimizeMac', main_hide_window],
        ['btnTitleMaximizeWin', main_toggle_maximize],
        ['btnTitleMaximizeMac', main_toggle_maximize],
        ['btnTitleCloseWin', main_submit_close_window],
        ['btnTitleCloseMac', main_submit_close_window],
    ];
    for (const [btnId, handler] of titleButtonBindings) {
        document.getElementById(btnId)?.addEventListener('click', handler);
    }
    main_setup_maximize_state_sync();
    main_setup_undo_keyboard();
    main_update_tabs();

    // 标签栏交互增强：快捷键 + 横向滚轮（一次性注册）
    main_setup_tab_hotkeys();
    main_setup_tabs_wheel();

    // 主画布滚轮：Ctrl+滚轮=缩放，普通滚轮=上下平移
    if (dom.canvasContainer) {
        dom.canvasContainer.addEventListener('wheel', (e) => {
            if (e.ctrlKey) {
                e.preventDefault();
                const max_scale = DRAW_CONFIG.maxScaleImage || 3;
                const min_scale = DRAW_CONFIG.minScale || 0.5;
                const delta = e.deltaY > 0 ? -0.1 : 0.1;
                const new_scale = Math.max(min_scale, Math.min(max_scale, state.scale + delta));

                if (new_scale !== state.scale) {
                    const rect = dom.canvasContainer.getBoundingClientRect();
                    const mouse_x = e.clientX - rect.left;
                    const mouse_y = e.clientY - rect.top;

                    const old_scale = state.scale;
                    const ratio = new_scale / old_scale;
                    state.canvasX = mouse_x - (mouse_x - state.canvasX) * ratio;
                    state.canvasY = mouse_y - (mouse_y - state.canvasY) * ratio;
                    state.scale = new_scale;

                    main_update_move_bound();
                    main_update_canvas_transform();
                }
            } else {
                // 普通滚轮 = 上下平移
                e.preventDefault();
                const scroll_speed = 2;
                state.canvasY -= e.deltaY * scroll_speed;

                // 仅在画布超出屏幕时 clamp 边界
                const screenH = DRAW_CONFIG.screenH || window.innerHeight;
                const scaledH = DRAW_CONFIG.canvasH * state.scale;
                if (scaledH > screenH) {
                    state.canvasY = Math.max(-(scaledH - screenH), Math.min(0, state.canvasY));
                }

                main_update_canvas_transform();
            }
        }, { passive: false });
    }

    // 窗口尺寸响应：主画布几何基准 + 启动首帧对齐
    main_setup_resize_handling();
}

// 设置笔触样式
function main_update_pen_style() {
    main_reset_context_state();
}


function main_update_canvas_transform() {
    if (last_canvas_transform.x === state.canvasX && 
        last_canvas_transform.y === state.canvasY && 
        last_canvas_transform.scale === state.scale) {
        return;
    }
    
    const scaleChanged = last_canvas_transform.scale !== state.scale;
    last_canvas_transform.x = state.canvasX;
    last_canvas_transform.y = state.canvasY;
    last_canvas_transform.scale = state.scale;

    // 仅缩放标记交互：手势冻结的目的是"目标 DPR 每帧都在变，重建完立刻作废"，
    // 纯平移不改变目标，冻结反而让平移中新进入视野的低分辨率瓦片
    // 被按不可见块对待、整段平移期间发糊。平移期间按可见块立即补齐。
    if (scaleChanged) {
        window.ResolutionController?.mark_interaction();
    }

    dom.canvasWrapper.style.transform = 'translate3d(' + state.canvasX + 'px, ' + state.canvasY + 'px, 0) scale(' + state.scale + ')';

    // 平移也做轻量 DPR 检查：新进入视野的瓦片若分辨率不足（或缩小后
    // 需降级），手势冻结会顺延到停止后渐进处理。内部仅 16 块扫描，开销可忽略。
    if (window.tileRenderer) {
        window.tileRenderer.update_visible_tile_dpr(state.scale, false, true);
    }
}

/**
 * 收尾主画布挂起的绘制状态。
 *
 * 主画布**没有实时预览覆盖层**：笔迹直接落到瓦片层，不存在"把当前笔画提交为
 * DrawCommand"的路径。历史上那套 main_start_stroke / main_save_stroke_point
 * 随覆盖层一起失去调用者，已删除。
 * 阅读器与小黑板在切入各自模式前会调用本函数，目的是确保共享的
 * batchDrawManager 不留挂起命令。
 *
 * 注意：batch_draw_handle_end() 内部已包含 flush，此处无需重复调用。
 */
async function main_submit_stroke() {
    await batchDrawManager.batch_draw_handle_end();
    batchDrawManager.batch_draw_delete_all();
}

async function main_render_all_strokes(bounds) {
    main_reset_context_state();
    const tr = window.tileRenderer;
    if (!tr) return;

    if (state.strokeHistory.length === 0 && !state.baseImageObj) {
        tr.mark_strokes_changed();
        tr.for_each((info) => {
            const ctx = info.ctx;
            const dpr = info.dpr;
            ctx.save();
            ctx.setTransform(dpr, 0, 0, dpr, -info.rect.x * dpr, -info.rect.y * dpr);
            ctx.clearRect(info.rect.x, info.rect.y, info.rect.width, info.rect.height);
            ctx.restore();
        });
        tr.dirty.clear();
        return;
    }

    tr.mark_strokes_changed();

    if (bounds && isFinite(bounds.minX) && isFinite(bounds.minY) &&
                  isFinite(bounds.maxX) && isFinite(bounds.maxY)) {
        const infos = tr.infos_for_segment(
            bounds.minX, bounds.minY,
            bounds.maxX, bounds.maxY
        );
        for (const info of infos) {
            tr.dirty.add(info.key);
        }
    } else {
        tr.mark_all();
    }

    // 渐进全量重建：可见块同步首绘，其余 idle 分片补齐（加载/换底图不再整帧冻结）
    tr.rebuild_progressive();
}

function get_pen_effect_mode() { return getPenEffectMode(); }
window.get_pen_effect_mode = get_pen_effect_mode;

function main_reset_context_state() { resetContextState(); }
window.main_reset_context_state = main_reset_context_state;

function main_update_context_state(ctx, s) { updateContextState(ctx, s); }
window.main_update_context_state = main_update_context_state;

/**
 * 作废全部「按笔画对象缓存」的渲染几何缓存（笔锋细分 + 常量宽度 Path2D）。
 *
 * ⚠️ 这是**唯一入口**。这些缓存都以笔画对象标识作键、看不到对象内部的变化，
 * 因此任何对已有 stroke.points / lineWidth 的**原地改写**都必须调用本函数，
 * 否则渲染会继续沿用改写前的几何 —— 表现为批注画在旧位置，位移大到越出
 * 所属瓦片时整块瓦片空白（reader 缩放窗口/页内缩放后批注消失即此因）。
 *
 * 现有调用点：
 *  - document_reader._scale_page_annotations（窗口尺寸变化后缩放批注坐标）
 *  - main_handle_undo（撤销会换上克隆出的笔画对象）
 *  - settings 切笔锋模式（penEffectMode 决定走哪条渲染分支）
 */
function main_invalidate_stroke_geometry_caches() {
    realPenManager.invalidate_cache();
    invalidate_stroke_path_cache();
}
window.main_invalidate_stroke_geometry_caches = main_invalidate_stroke_geometry_caches;

/**
 * 按原始顺序逐个绘制笔画：draw/comment 用 source-over，erase 用 destination-out
 * @param {CanvasRenderingContext2D} ctx
 * @param {Array} strokes - 笔画数组
 */
async function main_render_strokes_to_context(ctx, strokes) {
    return renderStrokesToContext(ctx, strokes, {
        penManager: realPenManager
    });
}
window.main_render_strokes_to_context = main_render_strokes_to_context;

async function main_handle_undo() {
    historyCompactor.cancelCompaction();
    state.baseImageLoadId++;
    state.compactSnapshotId = (state.compactSnapshotId || 0) + 1;
    main_invalidate_stroke_geometry_caches();
    await history_handle_undo();
    historyCompactor.initCompaction();
    console.log('撤销操作');
}

async function main_handle_redo() {
    historyCompactor.cancelCompaction();
    state.baseImageLoadId++;
    state.compactSnapshotId = (state.compactSnapshotId || 0) + 1;
    main_invalidate_stroke_geometry_caches();
    await history_handle_redo();
    historyCompactor.initCompaction();
    console.log('重做操作');
}
window.main_handle_undo = main_handle_undo;
window.main_handle_redo = main_handle_redo;

/**
 * 主画布全局撤销/重做快捷键（Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z）。
 * 黑板与阅读器各自有同款快捷键与专属历史，打开时让位；
 * 输入框聚焦、设置面板覆盖时不劫持。
 */
function main_setup_undo_keyboard() {
    document.addEventListener('keydown', (e) => {
        const target = document.activeElement;
        const tag = target?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
        if (window.blackboardManager?.is_open) return;
        if (window.documentReaderManager?.is_open) return;
        const sp = document.getElementById('settingsPanel');
        if (sp && sp.style.display === 'flex') return;

        if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
            e.preventDefault();
            if (e.shiftKey) {
                if (history_validate_redo()) main_handle_redo();
            } else if (history_validate_undo()) {
                main_handle_undo();
            }
            return;
        }
        if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
            e.preventDefault();
            if (history_validate_redo()) main_handle_redo();
        }
    });
}

function main_update_history_button_status() {
    // 工具栏现在由reader/blackboard自己管理
}

// 清空画布
function main_delete_draw_canvas() {
    if (window.tileRenderer) {
        window.tileRenderer.destroy_all();
        window.tileRenderer.init_tiles(dom.canvasWrapper);
    }
    main_reset_context_state();
}

function main_calc_rgb_to_hex(r, g, b) {
    return '#' + [r, g, b].map(x => {
        const hex = x.toString(16);
        return hex.length === 1 ? '0' + hex : hex;
    }).join('');
}

function main_update_mode(mode) {
    state.drawMode = mode;
    if (dom.canvasWrapper) {
        dom.canvasWrapper.classList.toggle('drawing', mode !== 'move');
    }
}

async function main_delete_all_drawings() {
    if (state.strokeHistory.length === 0 && !state.baseImageObj) return;
    
    const cmd = new ClearCommand({
        savedStrokeHistory: [...state.strokeHistory],
        savedBaseImageURL: state.baseImageURL,
        strokeHistoryRef: state.strokeHistory,
        baseImageURLRef: { get value() { return state.baseImageURL; }, set value(v) { state.baseImageURL = v; } },
        baseImageObjRef: { get value() { return state.baseImageObj; }, set value(v) { state.baseImageObj = v; } },
        redrawFn: () => main_render_all_strokes(),
        loadBaseImageFn: (url) => main_load_base_image(url)
    });
    await history_execute_command(cmd);

    main_delete_draw_canvas();

    if (currentSourceId) {
        main_save_current_source_data();
    }

    // 清空后检查是否需要后台压缩（超过 MAX_HISTORY_STEPS 时 idle 期合并命令）
    historyCompactor.initCompaction();

    if (state.drawMode === 'eraser') {
        main_update_mode('comment');
    }
    
    console.log('清空所有批注');
}

function main_load_base_image(url) {
    const loadId = ++state.baseImageLoadId;
    const img = new Image();
    img.onload = () => {
        if (loadId === state.baseImageLoadId) {
            state.baseImageObj = img;
            if (window.tileRenderer) window.tileRenderer.mark_all();
            main_render_all_strokes();
        }
    };
    img.onerror = () => {
        console.error('base image 加载失败:', url ? url.substring(0, 50) + '...' : 'null');
        if (loadId === state.baseImageLoadId) {
            state.baseImageObj = null;
            if (window.tileRenderer) window.tileRenderer.mark_all();
            main_render_all_strokes();
        }
    };
    img.src = url;
}


function main_save_merged_canvas() {
    console.log('执行拍照功能');
    const offscreen = main_fetch_offscreen_canvas();
    const mergedCtx = offscreen.ctx;
    
    mergedCtx.fillStyle = '#3a3a3a';
    mergedCtx.fillRect(0, 0, DRAW_CONFIG.canvasW, DRAW_CONFIG.canvasH);
    
    if (dom.imageElement.src) {
        mergedCtx.drawImage(dom.imageElement, 
            parseFloat(dom.imageElement.style.left) || 0, 
            parseFloat(dom.imageElement.style.top) || 0, 
            parseFloat(dom.imageElement.style.width) || DRAW_CONFIG.canvasW, 
            parseFloat(dom.imageElement.style.height) || DRAW_CONFIG.canvasH
        );
    }
    const tr = window.tileRenderer;
    if (tr) {
        for (const info of tr.tileInfos) {
            if (info.canvas) {
                mergedCtx.drawImage(
                    info.canvas,
                    0, 0,
                    info.canvas.width, info.canvas.height,
                    info.rect.x, info.rect.y,
                    info.rect.width, info.rect.height
                );
            }
        }
    }
    
    const link = document.createElement('a');
    link.download = `photo_${Date.now()}.png`;
    link.href = offscreen.canvas.toDataURL('image/png');
    link.click();
    
    main_release_offscreen_canvas(offscreen);
}

// ===== 设置面板懒加载 =====
// 面板标记与样式不再随 index.html 启动加载（减小初始 DOM/CSSOM 开销），
// 首次打开时注入：<link> 样式一次 + 面板标记一次，此后常驻隐藏复用。
let _settings_ensure_promise = null;

function settings_ensure_dom() {
    if (document.getElementById('settingsPanel')) return Promise.resolve();
    if (_settings_ensure_promise) return _settings_ensure_promise;
    _settings_ensure_promise = (async () => {
        // 懒加载样式表（仅首次）
        if (!document.getElementById('settingsLazyStyle')) {
            const link = document.createElement('link');
            link.id = 'settingsLazyStyle';
            link.rel = 'stylesheet';
            link.href = 'modules/settings/settings.css';
            // 面板会在本 Promise resolve 后立刻 display:flex。不等样式加载完，
            // 首次打开就会闪一帧无样式的裸标记。onerror 也放行，避免加载失败时
            // 面板永远打不开。
            const loaded = new Promise(resolve => {
                link.addEventListener('load', resolve, { once: true });
                link.addEventListener('error', resolve, { once: true });
            });
            document.head.appendChild(link);
            await Promise.race([
                loaded,
                new Promise(resolve => setTimeout(resolve, 2000)),
            ]);
        }
        // 懒加载面板标记（仅首次，走 ES Module 缓存）
        const { SETTINGS_PANEL_HTML } = await import('./modules/settings/settings-panel.js');
        const tpl = document.createElement('template');
        tpl.innerHTML = SETTINGS_PANEL_HTML;
        const injected = tpl.content.firstElementChild;
        if (!injected || injected.id !== 'settingsPanel') throw new Error('设置面板标记格式异常');
        // 与原静态位置同级：挂在 .main-function 下（canvas / 阅读器面板的兄弟节点）
        const host = document.querySelector('.main-function')
            || document.querySelector('.container')
            || document.body;
        host.appendChild(injected);
        // 注入前 i18n 扫描与主题图标扫描都覆盖不到该子树，这里补一次
        window.i18n?.render_page_texts?.();
        window.ThemeManager?.theme_load_icons?.();
    })().catch(err => {
        _settings_ensure_promise = null; // 失败允许下次重试
        throw err;
    });
    return _settings_ensure_promise;
}

async function main_show_settings_window() {
    const panel = document.getElementById('settingsPanel');
    if (state.settingsOpen && panel?.style.display === 'flex') {
        main_close_settings();
        return;
    }
    state.settingsOpen = true;
    const startup = document.getElementById('startupScreen');
    if (startup) startup.style.display = 'none';

    // 隐藏阅读器工具栏
    const drToolbar = document.getElementById('drToolbar');
    if (drToolbar) drToolbar.style.display = 'none';

    main_update_tabs();

    try {
        await settings_ensure_dom();
    } catch (err) {
        console.error('设置面板 DOM 加载失败:', err);
        state.settingsOpen = false;
        const st = document.getElementById('startupScreen');
        if (st && !window.documentReaderManager?.is_open) st.style.removeProperty('display');
        main_update_tabs();
        return;
    }

    // 加载期间可能已被切走（切主页/打开文档）
    if (!state.settingsOpen) return;
    const loaded = document.getElementById('settingsPanel');
    if (!loaded) return;
    loaded.style.display = 'flex';

    // 动态加载设置模块（ES Module 缓存保证仅初始化一次）
    import('./modules/settings/settings.js')
        .then(m => m.init_settings_panel())
        .catch(err => console.error('设置模块加载失败:', err));

    main_update_tabs();
}

/** 从主页入口直接进入「设置 → 更新」页。
 *  先确保设置面板已打开（main_show_settings_window 自带 toggle 语义），
 *  再等 settings.js 初始化完成，最后跳到 pageUpdate。 */
async function main_open_update_settings() {
    const panel = document.getElementById('settingsPanel');
    if (!(state.settingsOpen && panel?.style.display === 'flex')) {
        state.settingsOpen = false; // 强制走"打开"分支而不是 toggle 关闭
        await main_show_settings_window();
    }
    try {
        const m = await import('./modules/settings/settings.js');
        await m.settings_open_update_page?.();
    } catch (err) {
        console.error('打开更新设置失败:', err);
    }
}

function main_close_settings() {
    if (!state.settingsOpen) return;
    state.settingsOpen = false;
    const panel = document.getElementById('settingsPanel');
    if (panel) panel.style.display = 'none';
    // 如果阅读器还开着，恢复其工具栏
    if (window.documentReaderManager?.is_open) {
        const drToolbar = document.getElementById('drToolbar');
        if (drToolbar) drToolbar.style.display = '';
    }
    const startup = document.getElementById('startupScreen');
    if (startup) startup.style.removeProperty('display');
    main_update_tabs();
    main_update_ui_state();
}

async function main_open_folder() {
    if (window.__TAURI__?.dialog) {
        try {
            const { open } = window.__TAURI__.dialog;
            const selected = await open({
                directory: true,
                multiple: false,
                title: '选择文件夹'
            });
            if (selected) {
                window.main_add_recent_file?.(selected);
            }
        } catch (error) {
            console.error('打开文件夹失败:', error);
        }
    }
}


function main_update_image_rotation_fallback(img, direction) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    
    if (direction === 'left') {
        canvas.width = img.height;
        canvas.height = img.width;
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.drawImage(img, -img.width / 2, -img.height / 2);
    } else {
        canvas.width = img.height;
        canvas.height = img.width;
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(img, -img.width / 2, -img.height / 2);
    }
    
    return canvas.toDataURL('image/png');
}

function main_load_pdf() {
    // 使用 Tauri 对话框获取完整文件路径
    if (window.__TAURI__?.dialog) {
        window.__TAURI__.dialog.open({
            multiple: false,
            filters: [{
                name: '文档',
                extensions: ['pdf', 'docx', 'doc']
            }]
        }).then(async (filePath) => {
            if (filePath) {
                const path = Array.isArray(filePath) ? filePath[0] : filePath;
                await main_load_pdf_from_path(path, true);
            }
        }).catch(err => {
            console.error('打开文件对话框失败:', err);
        });
    } else {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.pdf,.docx,.doc';
        input.onchange = async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            alert('请使用 Tauri 环境打开文件');
        };
        input.click();
    }
}

function main_show_loading_overlay(message) {
    DocLoader.show_loading_overlay(message);
}

function main_update_loading_progress(message) {
    DocLoader.update_loading_progress(message);
}

function main_hide_loading_overlay() {
    DocLoader.hide_loading_overlay();
}

function main_show_error_dialog(title, message, retryCallback = null) {
    DocLoader.show_error_dialog(title, message, retryCallback);
}

/**
 * 关闭应用询问对话框（笔迹保存选「每次关闭时询问」时由退出流程调用）。
 * 只询问笔迹——浏览记录由自身开关决定，不参与弹窗。
 * 复用 error-dialog 主题样式；返回 Promise<'save'|'discard'>。
 * 刻意不提供点空白关闭/取消：用户此刻的意图就是关闭应用，只需决定存不存。
 */
function main_show_close_confirm_dialog() {
    const t = (key, fallback) => window.i18n?.format_translate?.(key) || fallback;
    const existing = document.getElementById('closeConfirmDialog');
    if (existing) existing.remove();

    const dialog = document.createElement('div');
    dialog.id = 'closeConfirmDialog';
    dialog.className = 'error-dialog-overlay';
    dialog.innerHTML = `
        <div class="error-dialog">
            <div class="error-title">${t('closeDialog.title', '关闭应用')}</div>
            <div class="error-message">${t('closeDialog.message', '是否保存本次批注笔迹，下次启动时恢复？')}</div>
            <div class="error-buttons">
                <button class="error-btn error-btn-retry" id="closeConfirmSave">${t('closeDialog.save', '保存并关闭')}</button>
                <button class="error-btn error-btn-close" id="closeConfirmDiscard">${t('closeDialog.discard', '不保存关闭')}</button>
            </div>
        </div>
    `;
    document.body.appendChild(dialog);

    // Promise.withResolvers 在旧 WebView 中不可用，按能力检测回退到经典构造式。
    // resolve 由下方点击事件在 executor 之外调用；done 幂等（重复 remove/结算无副作用）。
    let promise, resolve;
    if (typeof Promise.withResolvers === 'function') {
        ({ promise, resolve } = Promise.withResolvers());
    } else {
        promise = new Promise((res) => { resolve = res; });
    }

    const done = (choice) => {
        dialog.remove();
        resolve(choice);
    };
    document.getElementById('closeConfirmSave')?.addEventListener('click', () => done('save'));
    document.getElementById('closeConfirmDiscard')?.addEventListener('click', () => done('discard'));
    return promise;
}
window.main_show_close_confirm_dialog = main_show_close_confirm_dialog;

// === 图像导入功能 ===
// 图片导入、拍照保存、PDF处理


// imageList 无上限时每个 blob URL 都被永久钉在内存里（唯一的重置函数目前没有
// 调用点），与 sourceDataStore（50）同口径按最旧淘汰。
const MAX_IMAGE_LIST_CACHE = 50;

function main_revoke_image_blob(imgData) {
    if (!imgData) return;
    if (imgData.full && imgData.full.startsWith('blob:')) {
        URL.revokeObjectURL(imgData.full);
    }
    if (imgData.thumbnail && imgData.thumbnail.startsWith('blob:') && imgData.thumbnail !== imgData.full) {
        URL.revokeObjectURL(imgData.thumbnail);
    }
}

async function main_save_image_to_list_no_highlight(img, name, captureFilter) {
    const blob = await fetch(img.src).then(r => r.blob());
    const blobUrl = URL.createObjectURL(blob);
    
    const imgData = {
        full: blobUrl,
        thumbnail: blobUrl,
        name: name,
        width: img.width,
        height: img.height,
        sourceId: main_create_source_id('pic'),
        captureFilter: captureFilter || null
    };
    
    state.imageList.push(imgData);
    while (state.imageList.length > MAX_IMAGE_LIST_CACHE) {
        main_revoke_image_blob(state.imageList.shift());
    }
}

window.main_save_image_to_list_no_highlight = main_save_image_to_list_no_highlight;
window.main_delete_all_drawings = main_delete_all_drawings;

function main_render_image_centered(img) {
    main_delete_image_layer();
    
    const screenW = DRAW_CONFIG.screenW;
    const screenH = DRAW_CONFIG.screenH;
    
    const imgRatio = img.width / img.height;
    const screenRatio = screenW / screenH;
    
    let drawW, drawH, drawX, drawY;
    
    if (imgRatio > screenRatio) {
        drawW = screenW;
        drawH = screenW / imgRatio;
    } else {
        drawH = screenH;
        drawW = screenH * imgRatio;
    }
    
    const canvasW = DRAW_CONFIG.canvasW;
    const canvasH = DRAW_CONFIG.canvasH;
    
    drawX = (canvasW - drawW) / 2;
    drawY = (canvasH - drawH) / 2;
    
    dom.imageElement.src = img.src;
    dom.imageElement.style.left = drawX + 'px';
    dom.imageElement.style.top = drawY + 'px';
    dom.imageElement.style.width = drawW + 'px';
    dom.imageElement.style.height = drawH + 'px';
}

function main_delete_image_layer() {
    dom.imageElement.src = '';
    dom.imageElement.style.left = '0';
    dom.imageElement.style.top = '0';
    dom.imageElement.style.width = DRAW_CONFIG.canvasW + 'px';
    dom.imageElement.style.height = DRAW_CONFIG.canvasH + 'px';
}

function main_delete_image_blob_urls() {
    state.imageList.forEach(imgData => main_revoke_image_blob(imgData));
}

function main_delete_pdf_blob_urls(docNumber) {
    const folder = state.fileList.find(f => f.docNumber === docNumber);
    if (folder) {
        folder.pages.forEach(page => {
            if (page.full && page.full.startsWith('blob:')) {
                URL.revokeObjectURL(page.full);
            }
            if (page.thumbnail && page.thumbnail.startsWith('blob:') && page.thumbnail !== page.full) {
                URL.revokeObjectURL(page.thumbnail);
            }
        });
    }
}

function main_delete_all_pdf_blob_urls() {
    DocLoader.revoke_all_document_blob_urls();
}

// ====== 后台文档内存管理（LRU 卸载 + 懒重载） ======

// 同时保持解析态（pdfDoc）的最大文档数；超出时卸载最久未使用的后台文档。
// 卸载仅销毁 pdfDoc（内存大头），pages 元数据与批注保留，切回时按 reloadPath 懒重载。
const MAX_LOADED_DOCS = 6;

/**
 * 确保文件夹的 pdfDoc 处于已加载状态；后台被卸载的文档在此处重新加载。
 * @returns {Promise<boolean>} 是否可用（加载失败返回 false，调用方放弃打开）
 */
async function main_ensure_folder_doc(folder) {
    if (!folder) return false;
    if (folder.pdfDoc) return true;
    if (!folder.reloadPath) {
        console.warn('[tabs] 文档缺少重载路径，无法恢复:', folder.name);
        return false;
    }
    try {
        const ready = await main_wait_pdfjs();
        if (!ready) return false;
        // S4：URL 路径的后台重载不再重新走一遍 file_stream_start。流服务按路径
        // 常驻（PDF_STREAM 以文件路径为 key，标签存续期间一直有效），首次打开拿到的
        // folder.pdfUrl 在标签关闭前都有效 —— LRU 重载复用它即可，省掉一个 IPC
        // 往返和一次「旧 URL 刚被替换」的竞态。地址失效（服务被清理/格式不符）时
        // 才回落到统一入口重新获取。
        let pdfSource = null;
        if (folder.pdfUrl && /^http:\/\/127\.0\.0\.1:\d+\//.test(folder.pdfUrl)) {
            // chunkSize 必须一起复用：重载时不再打 file_stream_start 就拿不到 size，
            // 少了它 pdfjs_range_chunk 会退回 64KB 兜底 —— 一份 138MB 文档又变回
            // 两千多次小请求，正是这次要治的那个病。
            // chunkSize 本身也要一起复用：main_attach_pdf_source 只在这个字段 >0 时
            // 才往 pdfDoc 上挂 _vpRangeChunk，渲染 worker 靠它覆盖 BASE_OPTIONS 的
            // 64KB 兜底。少传一次，重载后的文档又会发几千次小 Range 请求。
            pdfSource = {
                url: folder.pdfUrl,
                size: folder._pdfSize || 0,
                chunkSize: pdfjs_range_chunk(folder._pdfSize || 0)
            };
        }
        if (!pdfSource) {
            // 与首次打开同口径：优先本地流 URL，失败回退字节路径。
            // 统一走同一入口避免两处读取行为漂移。
            pdfSource = await main_get_pdf_source(folder.reloadPath);
            // 回落路径可能重新登记了流：让标签记住它，关闭时才能归还。
            if (pdfSource.streamPath) folder._streamPath = pdfSource.streamPath;
        }
        let doc;
        try {
            doc = await pdfjsLib.getDocument({
                ...(pdfSource.url ? { url: pdfSource.url, disableStream: true } : { data: pdfSource.data.slice() }),
                enableXfa: false,
                verbosity: pdfjs_verbosity(),
                // 分片大小与首次打开同口径（按文件大小算，见 pdfjs_range_chunk 注释）
                rangeChunkSize: pdfjs_range_chunk(pdfSource.size),
                // 主线程文档负责全量加载（与首次打开同口径），预取车道按需 Range
                disableAutoFetch: false,
                // 与首次打开同口径（检测元数据始终可用）。
                useSystemFonts: true,
                fontExtraProperties: true,
                isEvalSupported: false,
                standardFontDataUrl: PDFJS_ASSETS_BASE + 'standard_fonts/',
                cMapUrl: PDFJS_ASSETS_BASE + 'cmaps/',
                cMapPacked: true,
                // DeviceCMYK 缺 /N 时的兜底 ICC 配置：缺失时 CMYK 页颜色会偏色
                iccUrl: PDFJS_ASSETS_BASE + 'iccs/',
                // JBIG2/JPEG2000 等扫描页解码器：pdf.js 6 走 WASM，缺失时整页静默空白
                wasmUrl: PDFJS_ASSETS_BASE + 'wasm/'
            }).promise;
        } catch (e) {
            // 后台重载：密码已缓存时静默复用，否则按需询问（同首次打开口径）。
            if (!is_password_error(e)) throw e;
            doc = await main_open_pdf_doc(pdfSource, folder.reloadPath, 'main');
        }
        main_attach_pdf_source(doc, pdfSource);
        folder.pdfUrl = pdfSource.url || null;
        folder.pdfDoc = doc;
        folder.totalPages = doc.numPages;
        // 后台重载不会重开阅读器：主 id 已锁定，这里只补迟到的身份信息
        // （fileMd5 / fp 别名 / fp→md5 映射），下次打开或去重时用得上。
        if (pdfSource.fingerprintPromise) {
            pdfSource.fingerprintPromise
                .then((fp) => main_note_folder_fingerprint(folder, fp))
                .catch(() => {});
        }
        if (pdfSource.hashPromise) {
            pdfSource.hashPromise
                .then((md5) => main_apply_document_md5(folder, md5))
                .catch(() => {});
        }
        console.log('[tabs] 已重新加载后台文档:', folder.name);
        return true;
    } catch (e) {
        console.error('[tabs] 后台文档重载失败:', folder?.name, e);
        return false;
    }
}

/**
 * 文件行上的「文件属性」：对**指定文件**展示元数据与安全权限。
 * 入口挂在主页每个文件行上，不在侧边栏、也不在阅读器工具栏。
 *
 * 已打开的文档直接用它的 pdfDoc（被后台 LRU 卸载时走
 * main_ensure_folder_doc 恢复，重试口径与首次打开一致）；
 * 未打开的 PDF 只为其读一次来源、拿 metadata 后即销毁，
 * 不进标签列表、不进首屏关键路径。Word 需先转换，提示先打开。
 */
async function main_show_file_info(filePath) {
    if (!filePath) return;
    const title = window.i18n?.format_translate?.('reader.fileProperties') || '文件属性';
    const isWord = /\.(docx|doc)$/i.test(filePath);
    let folder = (state.fileList || []).find(f => f && !f.is_loading && f.filePath === filePath);
    // 只为看属性而打开的临时文档，关闭弹窗时必须销毁并清掉会话密码
    let transient = null;
    let pendingSource = null;
    const dropTransient = () => {
        if (!transient) return;
        try { transient.doc.destroy?.(); } catch (_) {}
        transient = null;
        main_clear_doc_password(filePath);
        // 临时看的这份文件没有标签持有它：流服务按路径常驻，不主动停就会
        // 一直留一个线程 + 监听 socket 到进程退出。
        if (pendingSource?.url && window.__TAURI__?.core?.invoke) {
            window.__TAURI__.core.invoke('file_stream_stop', { path: filePath }).catch(() => {});
            pendingSource = null;
        }
    };
    try {
        if (!folder) {
            if (isWord) {
                main_show_error_dialog(
                    title,
                    window.i18n?.format_translate?.('reader.docInfoOpenFirst') || '请先打开此文档，再查看文件属性'
                );
                return;
            }
            if (!(await main_wait_pdfjs())) return;
            const source = await main_get_pdf_source(filePath);
            pendingSource = source;
            const doc = await main_open_pdf_doc(source, filePath, 'main');
            // 后台哈希不该挡住弹窗：大文件在慢盘上算 MD5 要几秒，先显示面板，
            // 结果到了再就地填 MD5 那一行。
            const transientFingerprint = await main_resolve_fingerprint(source);
            transient = { doc, folder: null };
            transient.folder = {
                name: filePath.split(/[\\/]/).pop().replace(/\.(pdf|docx|doc)$/i, ''),
                filePath: filePath,
                reloadPath: filePath,
                // dialog.open 读的是 folder.pdfDoc；漏掉它时未打开的文档会静默不弹窗，
                // 而且 onClose 不触发 → 临时 doc / 密码 / loopback 流服务全泄漏。
                pdfDoc: doc,
                _pdfSize: source.size || source.data?.length || 0,
                fileMd5: source.md5 || null,
                // 与阅读器同口径：采样指纹先锁定内容身份，整份 MD5 到达后补别名/映射。
                fileFingerprint: transientFingerprint,
                _identityMd5: main_identity_lookup(transientFingerprint),
                // URL 路径的 MD5 在后台算：先画占位行，hashPromise 到达后 set_field 回填。
                _md5Pending: !!(source.hashPromise),
                totalPages: doc.numPages,
            };
            folder = transient.folder;
        } else if (!(await main_ensure_folder_doc(folder))) {
            return;
        }
        const dialog = create_doc_info_dialog();
        await dialog.open(folder.pdfDoc, folder, {
            onClose: dropTransient,
        });
        if (pendingSource?.hashPromise) {
            const md5Label = window.i18n?.format_translate?.('reader.metadata.md5') || 'MD5';
            pendingSource.hashPromise.then(hash => {
                if (hash) dialog.set_field?.(md5Label, hash);
                // 弹窗关了也要留映射：下次打开同一文件可命中旧的 md5 缓存。
                main_apply_document_md5(folder, hash);
            }).catch(() => {});
        }
    } catch (err) {
        if (err?.cancelled) { dropTransient(); return; }
        console.warn('[main] 读取文件属性失败:', err);
        dropTransient();
        main_show_error_dialog(title, window.i18n?.format_translate?.('errors.readFailedDesc') || '无法读取文件');
    }
}

/**
 * 卸载最久未使用的后台文档 pdfDoc，控制多标签场景的常驻内存。
 * 仅处理 PDF 来源标签（Word 转换产物可能被缓存清理，标记 fromWord 的跳过）。
 */
function main_evict_background_docs(activeFolder = window.documentReaderManager?._active_folder) {
    const loaded = state.fileList.filter(f => f?.pdfDoc);
    if (loaded.length <= MAX_LOADED_DOCS) return;
    const candidates = loaded
        .filter(f => f !== activeFolder && !f.fromWord)
        .sort((a, b) => (a._last_used || 0) - (b._last_used || 0));
    let excess = loaded.length - MAX_LOADED_DOCS;
    for (const f of candidates) {
        if (excess <= 0) break;
        excess--;
        const doc = f.pdfDoc;
        f.pdfDoc = null;
        try { doc.destroy(); } catch (e) {
            console.error('[tabs] 卸载后台文档失败:', f.name, e);
        }
        console.log('[tabs] 内存优化：已卸载后台文档', f.name);
    }
}

// ===== 最近打开文件 =====
const RECENT_FILES_KEY = 'viewstage_recent_files';
const MAX_RECENT_FILES = 20;

function main_add_recent_file(filePath) {
    try {
        let files = JSON.parse(localStorage.getItem(RECENT_FILES_KEY) || '[]');
        if (!Array.isArray(files)) files = [];
        const now = Date.now();
        files = files.filter(f => {
            const p = typeof f === 'string' ? f : (f.path || '');
            return p !== filePath;
        });
        const entry = { path: filePath, name: filePath.split(/[/\\]/).pop(), time: now };
        if (window.__TAURI__) {
            window.__TAURI__.core.invoke('file_fetch_stat', { path: filePath }).then(size => {
                if (size == null) return;
                // 不能改写本次调用捕获的 files 数组：连续打开两个文件时，两个快照
                // 各自回写，先返回的那条会把另一个文件刚加的条目整个覆盖掉。
                // 重新读盘、只改自己那一条，再渲染最新列表。
                let latest;
                try { latest = JSON.parse(localStorage.getItem(RECENT_FILES_KEY) || '[]'); } catch (_) { return; }
                if (!Array.isArray(latest)) return;
                const idx = latest.findIndex(f => (typeof f === 'string' ? f : f?.path) === filePath);
                if (idx === -1) return;
                // 老版本 recent 列表里可能还有纯字符串条目；ES 模块是严格模式，
                // 直接给字符串挂 .size 会抛 TypeError 并被 .catch 吞掉，
                // 结果是大小和列表重渲染都静默丢失。
                if (typeof latest[idx] === 'string') {
                    latest[idx] = { path: latest[idx], name: latest[idx].split(/[/\\]/).pop(), time: Date.now() };
                }
                latest[idx].size = size;
                localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(latest));
                // 只补这一个字段：整表重渲染会重建每一行的节点与监听（打开一个
                // 文件时第二次全量重建）。行不在屏幕上（被过滤/被移除）才回退。
                if (!window.main_update_recent_file_row?.(filePath, size)) {
                    window.main_render_recent_files?.(latest);
                }
            }).catch(() => {});
        }
        files.unshift(entry);
        if (files.length > MAX_RECENT_FILES) files = files.slice(0, MAX_RECENT_FILES);
        localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(files));
        window.main_render_recent_files?.(files);
    } catch (e) {
        console.warn('保存最近文件失败:', e);
    }
}

/** 从「最近文件」里移除一条（文件行上的 ✕ 按钮调用）。 */
function main_remove_recent_file(filePath) {
    try {
        let files = JSON.parse(localStorage.getItem(RECENT_FILES_KEY) || '[]');
        if (!Array.isArray(files)) files = [];
        files = files.filter(f => (typeof f === 'string' ? f : f?.path) !== filePath);
        localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(files));
        window.main_render_recent_files?.(files);
    } catch (e) {
        console.warn('移除最近文件失败:', e);
    }
}

function main_load_recent_files() {
    try {
        let files = JSON.parse(localStorage.getItem(RECENT_FILES_KEY) || '[]');
        if (!Array.isArray(files)) files = [];
        files = files.filter(f => {
            if (typeof f === 'string') return f;
            return f && f.path;
        });
        window.main_render_recent_files?.(files);
    } catch (e) {
        console.warn('读取最近文件失败:', e);
    }
}



window.main_setup_all_events = main_setup_all_events;
window.main_setup_pdf_file_open = main_setup_pdf_file_open;
window.main_show_error_dialog = main_show_error_dialog;
window.main_handle_resize = main_handle_resize;
window.main_sync_screen_size = main_sync_screen_size;
window.main_apply_canvas_geometry = main_apply_canvas_geometry;
window.main_submit_stroke = main_submit_stroke;
window.main_update_mode = main_update_mode;
window.main_update_canvas_bg_color = main_update_canvas_bg_color;
window.main_calc_rgb_to_hex = main_calc_rgb_to_hex;
window.main_update_color_buttons = main_update_color_buttons;
window.main_show_pen_control_panel = main_show_pen_control_panel;
window.main_set_tool_size = main_set_tool_size;
window.main_apply_tool_size = main_apply_tool_size;
window.main_save_settings_patch = main_save_settings_patch;
window.main_update_ui_state = main_update_ui_state;
window.main_delete_image_blob_urls = main_delete_image_blob_urls;
window.main_delete_all_pdf_blob_urls = main_delete_all_pdf_blob_urls;
window.main_load_pdf = main_load_pdf;
window.main_load_pdf_from_path = main_load_pdf_from_path;
window.main_show_settings_window = main_show_settings_window;
window.main_open_update_settings = main_open_update_settings;
window.main_close_settings = main_close_settings;
window.main_open_folder = main_open_folder;
window.main_update_move_bound = main_update_move_bound;
window.main_update_pen_style = main_update_pen_style;
window.main_update_canvas_transform = main_update_canvas_transform;
window.main_init_pdfjs = main_init_pdfjs;
window.main_preload_pdfjs = main_preload_pdfjs;
window.main_hide_window = main_hide_window;
window.main_toggle_maximize = main_toggle_maximize;
window.main_toggle_fullscreen = main_toggle_fullscreen;
window.main_fetch_fullscreen = main_fetch_fullscreen;
window.main_apply_titlebar_style = main_apply_titlebar_style;
window.main_submit_close_window = main_submit_close_window;
window.main_is_window_transitioning = main_is_window_transitioning;
window.main_add_recent_file = main_add_recent_file;
window.main_load_recent_files = main_load_recent_files;
window.main_wait_pdfjs = main_wait_pdfjs;
window.main_render_image_centered = main_render_image_centered;
window.main_render_all_strokes = main_render_all_strokes;
window.main_fetch_visible_rect = main_fetch_visible_rect;
window.main_update_tabs = main_update_tabs;
window.main_switch_home = main_switch_home;
window.main_switch_to_tab = main_switch_to_tab;
window.main_close_tab = main_close_tab;
window.main_ensure_folder_doc = main_ensure_folder_doc;
window.main_show_file_info = main_show_file_info;
window.main_remove_recent_file = main_remove_recent_file;
window.main_evict_background_docs = main_evict_background_docs;
window.StrokeQuadTree = StrokeQuadTree;

// 标签栏首绘不在这里抢跑：i18n 的语言包要等 settings IPC + locale fetch，
// 100ms 定时器经常先到，main_update_tabs 里的 format_translate('toolbar.home')
// 就会在语言尚未加载时告警（界面只剩兜底文案）。
// init.js 的 main_init_all 在 await i18n.init_from_settings(settings) 之后
// 已经调用一次 main_update_tabs；容器晚到时它自身还有有界重试（200ms × 25）。
