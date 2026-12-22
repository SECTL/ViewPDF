/**
 * zoom-blank-probe.js —— 「放大后白屏」现场采集探针（应用内常驻，命令开启）
 *
 * 用法（阅读器打开文档后，DevTools Console 里执行一条）：
 *   __vpZoomProbeArm()          开始监视；然后直接放大复现
 *   __vpZoomProbeNow()          立刻抓一份当前现场
 *   __vpZoomProbeReport()       查看已采集的现场
 *   __vpZoomProbeCopy()         把现场 JSON 复制到剪贴板
 *   __vpZoomProbeStop()         停止监视
 *
 * 开启后全自动：检测到缩放稳定（约 400ms 无比例变化）、可见页内容丢失、
 * 或渲染闸门卡死（手势结束 2 秒后渲染仍被暂停）时，若存在「可见但无成图」的页，
 * 就采集完整现场、自动复制 JSON、自动停止，并在控制台打印一行摘要。
 * 用户无需再输入任何命令。
 *
 * 为什么做进应用而不是控制台粘贴：DevTools 的粘贴保护要求手打本地化的
 * 「允许粘贴」口令，在 WebView2 里经常对不上；命令方式零粘贴。
 *
 * 设计约束：
 *  - **纯只读**：只读字段与纯函数（_dr_renders_paused / _dr_motion_active /
 *    _dr_page_has_display_content / _dr_has_pending_commit），绝不写状态、
 *    绝不触发渲染、绝不改缓存，避免探针本身改变现象。
 *  - 未开启时零成本：不装定时器、不读 DOM，只挂一个全局对象。
 *  - 输出全部是单行 JSON / 字符串：控制台会把嵌套对象折叠成 {…}，
 *    而这里的每个字段都是判据。
 */

const POLL_MS = 100;
const SETTLE_MS = 400;      // 缩放停止后多久算「稳定」
const GIVE_UP_MS = 180000;  // 3 分钟没有任何现场就自动停
const MAX_CAPTURES = 6;

const reader = () => window.documentReaderManager;
const pagesOf = (rd) => rd?.page_manager?.pages_list || [];

const fmt = (n) => {
    const v = Number(n) || 0;
    if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + 'MB';
    if (v >= 1024) return (v / 1024).toFixed(0) + 'KB';
    return v + 'B';
};

/**
 * 独立的可见性判定（**不信任 is_visible**）。
 *
 * is_visible 只由可见性扫描维护，已经实测会两个方向都出错：
 *  - 僵尸（true 但早已滚出视口）：逃过 hidden 差集，被回收/补扫全部跳过；
 *  - 幽灵（false 但就在屏幕上）：扫描漏判，于是永远没有写入者、整页空白。
 * 所以这里另算两套：
 *  - geom：用缓存布局坐标 + 当前 transform 做与扫描同源的数学判定（便宜，无布局读）；
 *  - dom ：页元素与滚动容器的真实 rect 相交（最接近用户所见，代价一次布局读，
 *          只在采集时计算）。
 * null = 无法判定（无缓存矩形 / 无 DOM 元素）。
 */
function pageGeometry(rd, pd, i, withDom = false) {
    const pos = rd._page_positions;
    const ptop = pos?.tops?.[i] ?? pd?._cached_top ?? 0;
    const ph = pos?.heights?.[i] ?? pd?._cached_h ?? 0;
    const cr = rd._cached_container_rect;
    const s = rd.dr_scale || 1;
    const geom = (cr && ph > 0)
        ? (cr.wrapperTop + (ptop + ph) * s > cr.top && cr.wrapperTop + ptop * s < cr.bottom)
        : null;
    let dom = null;
    if (withDom) {
        try {
            const el = pd?.page_element;
            const sc = rd._scroll_container;
            if (el?.getBoundingClientRect && sc?.getBoundingClientRect) {
                const a = el.getBoundingClientRect();
                const b = sc.getBoundingClientRect();
                dom = a.height > 0 && a.bottom > b.top && a.top < b.bottom;
            }
        } catch (_) { /* 采集失败按无法判定 */ }
    }
    return { geom, dom, ptop, ph };
}

/** 画布归属表：同一块画布对象被多页引用 = 复用/归还竞态的铁证。 */
function canvasOwners(rd) {
    const byCanvas = new Map();
    const pages = pagesOf(rd);
    for (let i = 0; i < pages.length; i++) {
        const pd = pages[i];
        for (const c of [pd?.pdf_canvas, pd?._dr_bmp_canvas]) {
            if (!c) continue;
            if (!byCanvas.has(c)) byCanvas.set(c, []);
            byCanvas.get(c).push(i + 1);
        }
    }
    return byCanvas;
}

/**
 * 画布墨迹比例（0 = 全白，null = 读不到）。
 *
 * hasContent 只回答「标记说已画过」，回答不了「画布上真的有东西」：池化画布
 * 被重设尺寸、GPU 上下文丢失、提交了空白位图，标记都还是对的。这里采样到
 * 48×48 再统计非白像素，用最小的代价把这两种情况分开。
 *
 * 整页 getImageData 太贵且没有必要；bitmaprenderer 画布不能当 2D 读（已绑定
 * 位图上下文），跨域图片污染的画布会抛错，两者都返回 null 而不是 0。
 *
 * getImageData 是同步 GPU 回读：调用方必须限量（见 capture 的 INK_MAX）。
 */
function inkRatio(canvas) {
    if (!canvas || !(canvas.width > 0) || !(canvas.height > 0)) return null;
    try {
        const N = 48;
        const off = document.createElement('canvas');
        off.width = N;
        off.height = N;
        const ctx = off.getContext('2d', { willReadFrequently: true });
        if (!ctx || typeof ctx.getImageData !== 'function') return null;
        ctx.drawImage(canvas, 0, 0, N, N);
        const data = ctx.getImageData(0, 0, N, N).data;
        let ink = 0;
        for (let p = 0; p < data.length; p += 4) {
            if (data[p] < 250 || data[p + 1] < 250 || data[p + 2] < 250) ink++;
        }
        return +(ink / (N * N)).toFixed(4);
    } catch (_) {
        return null;
    }
}

/** 每次采集最多对几页做墨迹抽样（getImageData 是同步回读）。 */
const INK_MAX = 6;

/** 一页的完整现场。全部字段只读。 */
function pageSnapshot(rd, pd, i, owners = null, inkBudget = null) {
    const el = pd?.page_element;
    const c = pd?.pdf_canvas;
    const b = pd?._dr_bmp_canvas;
    const rect = el?.getBoundingClientRect?.();
    const cr = rd._cached_container_rect;
    const s = rd.dr_scale || 1;
    const { geom, dom, ptop, ph } = pageGeometry(rd, pd, i, true);
    const hasContent = rd._dr_page_has_display_content?.(pd) === true;
    const visual = cr
        ? `${Math.round(cr.wrapperTop + ptop * s)}..${Math.round(cr.wrapperTop + (ptop + ph) * s)}`
          + ` / view ${Math.round(cr.top)}..${Math.round(cr.bottom)}`
        : 'no-rect';
    return {
        page: i + 1,
        mode: pd?.render_mode || '',
        visible: pd?.is_visible === true,
        // 两套独立几何：与 is_visible 对照即可看出是僵尸还是幽灵。
        geom,
        dom,
        virtualized: pd?.is_virtualized === true,
        loaded: pd?.loaded === true,
        el: el
            ? `style=${el.style?.width || '?'}x${el.style?.height || '?'}`
              + ` rect=${rect ? Math.round(rect.width) + 'x' + Math.round(rect.height) : '?'}`
              + ` inDoc=${el.isConnected === true}`
            : 'none',
        canvas: c
            ? `${c.width}x${c.height} painted=${pd._dr_canvas_painted}`
              + ` inDom=${c.parentNode === el} display=${c.style?.display || 'default'}`
            : 'none',
        bmp: b
            ? `active=${pd._dr_bmp_active} attached=${b.parentNode === el}`
              + ` ${b.width}x${b.height} display=${b.style?.display || 'default'}`
            : 'none',
        cssW: pd?.pdf_render_css_width ?? 0,
        dpr: pd?.pdf_render_dpr ?? 0,
        seq: pd?.pdf_render_seq ?? 0,
        inflight: pd?.pdf_render_inflight
            ? `${pd.pdf_render_inflight.css_w}@${pd.pdf_render_inflight.dpr}`
            : 'none',
        promise: pd?.pdf_render_promise
            ? `${Math.round(performance.now() - (pd.pdf_render_started_at || performance.now()))}ms`
            : 'none',
        pendingCommit: rd._dr_has_pending_commit?.(i) === true,
        workerReq: rd._render_host?.has_page_request?.(pd.page_num) === true,
        workerActive: pd?._dr_render_worker_active === true,
        mainTask: !!pd?.pdf_render_task,
        placeholderDone: pd?._dr_placeholder_done === true,
        commitPendingFlag: pd?._dr_commit_pending === true,
        blank: `rearm=${pd?._dr_blank_rearm || 0} strikes=${pd?._dr_blank_strikes || 0}`
            + ` forceAt=${pd?._dr_blank_force_at || 0}`,
        visKey: pd?._vis_key ?? null,
        box: `${Math.round(ptop)}x${Math.round(ph)}`,
        visual,
        hasContent,
        // 实际墨迹：0 = 画布全白（标记说画过、像素是白的），null = 读不到
        // （bitmaprenderer / 未画 / 跨域污染 / 本次采集的抽样名额已用完）。
        ink: (c && (dom === true || geom === true) && inkBudget && inkBudget.left > 0)
            ? (inkBudget.left--, inkRatio(c)) : null,
        // 判定依据拆开：hasContent 为 true 时到底是哪一项让它成立。
        contentWhy: !hasContent ? 'none'
            : (c && c.width > 0)
                ? `canvas ${c.width}x${c.height} painted=${pd._dr_canvas_painted}`
                : `bmp ${b?.width}x${b?.height} active=${pd._dr_bmp_active}`,
        // 位图缓存里是否有本文档该页的副本（有 = 确实画过，可零栅格化回贴）。
        l1: rd._page_bitmap_cache?.has?.(i) === true,
        l2: rd._page_bitmap_l2?.has?.(i) === true,
        // 画布双引用 / 画布同时在空闲池里：复用竞态的直接证据。
        canvasOwners: c && owners ? (owners.get(c) || []).join(',') : '',
        bmpOwners: b && owners ? (owners.get(b) || []).join(',') : '',
        canvasInPool: c && Array.isArray(rd._display_canvas_pool)
            ? rd._display_canvas_pool.includes(c) : false,
        bmpInPool: b && Array.isArray(rd._display_canvas_pool)
            ? rd._display_canvas_pool.includes(b) : false,
        // 空白补扫会不会选中这一页（与 _dr_arm_blank_sweep 的判据同源）。
        sweepPick: pd?.is_visible === true && pd?.render_mode === 'pdfjs' && !hasContent,
    };
}

/** 宿主条目的紧凑身份：页码 + 车道（P=预渲染、T=缩略图）+ 调用方代次。 */
const laneTag = (p) => `${p?.pageNum ?? '?'}`
    + `${p?.is_thumb ? 'T' : p?.is_prerender ? 'P' : ''}`
    + `${p?.seq != null ? '@' + p.seq : ''}`;
const hostEntries = (map) => (map ? [...map.values()].map(laneTag).join(' ') : '');
const hostQueueEntries = (arr) => (arr ? arr.map(laneTag).join(' ') : '');

/** 全局现场：只放与白屏有关的账本。 */
function globalSnapshot(rd) {
    const host = rd._render_host;
    return {
        zoom: {
            zooming: rd._dr_is_zooming === true,
            pauseUntil: Math.round(rd._render_pause_until || 0),
            lastZoomFinish: Math.round(rd._dr_last_zoom_finish_at || 0),
            zoomDeadline: Math.round(rd._dr_zoom_deadline || 0),
            rendersPaused: rd._dr_renders_paused?.() === true,
            motion: rd._dr_motion_active?.() === true,
            resize: rd._dr_resize_in_progress?.() === true,
            scale: +(rd.dr_scale || 0).toFixed(5),
            canvasX: Math.round(rd.dr_canvas_x),
            canvasY: Math.round(rd.dr_canvas_y),
            rotation: rd._page_rotation | 0,
        },
        render: {
            inFlight: rd._render_in_flight,
            cap: rd._RENDER_MAX,
            overCap: (rd._render_in_flight || 0) > (rd._RENDER_MAX || 0),
            escapeAt: Math.round(rd._render_slot_escape_at || 0),
            pauseTimer: rd._render_resume_timer != null,
            deferred: rd._deferred_commits?.size || 0,
            deferredBytes: fmt(rd._dr_deferred_commit_bytes?.() || 0),
            flushing: rd._dr_flushing_commits === true,
            flushScheduled: rd._dr_flush_scheduled === true,
            idleSwaps: rd._idle_canvas_swaps?.size || 0,
        },
        host: host ? {
            available: host.available === true,
            inflight: host._inflight?.size || 0,
            queue: host._queue?.length || 0,
            pending: host._pending?.size || 0,
            byPage: host._by_page?.size || 0,
            inflightBytes: fmt(host._inflight_bytes || 0),
            maxInflight: host._max_inflight,
            throttled: host._max_inflight === 1,
            // 在途/排队条目的逐条身份：卡死时就是它们永远不来回复。
            // 形如 "p170 seq=12" 或 "p170P"（P=预渲染、T=缩略图）。
            inflightEntries: hostEntries(host._inflight),
            queueEntries: hostQueueEntries(host._queue),
            thumbEntries: hostQueueEntries(host._thumb_queue),
            byPageEntries: host._by_page
                ? [...host._by_page].map(([k, v]) => `${k}->${v}`).join(',')
                : '',
        } : { available: false },
        cache: {
            l1: rd._page_bitmap_cache?.size || 0,
            l1Bytes: fmt(rd._bitmap_cache_bytes || 0),
            l1Max: fmt(rd._bitmap_cache_max_bytes || 0),
            l2: rd._page_bitmap_l2?.size || 0,
            l2Bytes: fmt(rd._bitmap_l2_bytes || 0),
            pool: rd._display_canvas_pool?.length || 0,
            poolBytes: fmt(rd._display_canvas_pool_bytes || 0),
            spill: rd._display_canvas_spill?.length || 0,
            pressure: rd._texture_pressure_level || 0,
        },
    };
}

/** 采集一份现场：只保留「有关」的页（可见 / 几何在屏 / 有画布 / 有承诺 / 挂起 / 在活动页附近）。 */
function capture(rd, reason) {
    const pages = pagesOf(rd);
    const active = rd.active_page_index ?? -1;
    const picked = [];
    for (let i = 0; i < pages.length; i++) {
        const pd = pages[i];
        if (!pd) continue;
        const near = active >= 0 && Math.abs(i - active) <= 3;
        const { geom } = pageGeometry(rd, pd, i);
        if (!pd.is_visible && geom !== true && !pd.pdf_canvas && !pd._dr_bmp_canvas
            && !pd.pdf_render_promise && !near && !rd._dr_has_pending_commit?.(i)) continue;
        picked.push(i);
        if (picked.length >= 40) break;
    }
    const owners = canvasOwners(rd);
    const inkBudget = { left: INK_MAX };
    const snap = {
        at: new Date().toISOString(),
        reason,
        docPages: pages.length,
        active: active + 1,
        ...globalSnapshot(rd),
        pages: picked.map((i) => pageSnapshot(rd, pages[i], i, owners, inkBudget)),
    };
    // 「在屏」以真实几何为准，不信任 is_visible：dom 可用取 dom，否则退回 geom，
    // 两者都无法判定时才用 is_visible 兜底（与旧行为一致）。
    const onScreen = (p) => p.dom === true || (p.dom == null && (p.geom === true || (p.geom == null && p.visible)));
    const blank = snap.pages.filter((p) => onScreen(p) && !p.hasContent);
    snap.blankOnScreen = blank.map((p) => p.page);
    snap.blankNoWriter = blank
        .filter((p) => p.promise === 'none' && !p.pendingCommit && !p.workerReq && !p.mainTask)
        .map((p) => p.page);
    // 两个方向的标记错误：僵尸（可见但几何不在屏）与幽灵（几何在屏但不可见）。
    snap.zombies = snap.pages.filter((p) => p.visible && p.geom === false).map((p) => p.page);
    snap.ghosts = snap.pages.filter((p) => p.geom === true && !p.visible).map((p) => p.page);
    // 兼容旧入口：上次的「可见但空白」。
    snap.blankVisible = snap.pages.filter((p) => p.visible && !p.hasContent).map((p) => p.page);
    // 补扫会选中的页（与 _dr_arm_blank_sweep 判据同源）与真正在屏的空白页对照：
    // 前者是「会被修」，后者是「该被修」。两者不一致就是可见性/内容判定的错。
    snap.sweepPick = snap.pages.filter((p) => p.sweepPick).map((p) => p.page);
    snap.missedBySweep = snap.pages
        .filter((p) => onScreen(p) && !p.hasContent && !p.sweepPick)
        .map((p) => p.page);
    // 画布被多页共享或同时还在空闲池里：复用竞态的铁证。
    snap.sharedCanvases = snap.pages
        .filter((p) => (p.canvasOwners && p.canvasOwners.includes(',')) ||
            (p.bmpOwners && p.bmpOwners.includes(',')) || p.canvasInPool || p.bmpInPool)
        .map((p) => p.page);
    // 「标记说有内容、像素却是全白」：hasContent 证明不了画布上有东西。
    // ink===0 才是铁证（ink 为 null 表示读不到，不作判断）。
    snap.allWhite = snap.pages
        .filter((p) => onScreen(p) && p.hasContent && p.ink === 0)
        .map((p) => p.page);
    // 真正可疑的页 = 在屏且无成图 ∪ 在屏且全白。
    snap.suspicious = [...new Set([...snap.blankOnScreen, ...snap.allWhite])];
    return snap;
}

/** 一行摘要：足够在控制台直接看出结论，完整 JSON 另行复制。 */
function summaryOf(snap) {
    const onScreen = (p) => p.dom === true || (p.dom == null && (p.geom === true || (p.geom == null && p.visible)));
    const blank = snap.pages.filter((p) => onScreen(p) && !p.hasContent);
    const head = blank.slice(0, 4).map((p) =>
        `p${p.page}{visible=${p.visible} geom=${p.geom} dom=${p.dom}`
        + ` canvas=${p.canvas} bmp=${p.bmp} cssW=${p.cssW} dpr=${p.dpr}`
        + ` seq=${p.seq} promise=${p.promise} pend=${p.pendingCommit}`
        + ` workerReq=${p.workerReq} visual=${p.visual}}`).join(' ');
    return `reason=${snap.reason} scale=${snap.zoom.scale} active=${snap.active}`
        + ` blankOnScreen=[${snap.blankOnScreen}] noWriter=[${snap.blankNoWriter}]`
        + ` sweepPick=[${snap.sweepPick}] missedBySweep=[${snap.missedBySweep}]`
        + ` shared=[${snap.sharedCanvases}]`
        + ` zombies=[${snap.zombies}] ghosts=[${snap.ghosts}]`
        + ` render={inFlight=${snap.render.inFlight} deferred=${snap.render.deferred}}`
        + ` host={inflight=${snap.host.inflight} queue=${snap.host.queue}} ${head}`;
}

async function copyText(text) {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return 'clipboard';
        }
    } catch (_) { /* 无焦点/无权限，继续兜底 */ }
    try {
        if (typeof copy === 'function') { copy(text); return 'copy()'; }
    } catch (_) { /* 同上 */ }
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok ? 'execCommand' : 'none';
    } catch (_) { return 'none'; }
}

/** 当前监视会话（arm 时重建）。 */
let session = null;

/** 便宜的空白判定：不建快照，只做纯数学几何 + 成图检查。
 *  不信任 is_visible：候选页取「几何在屏 ∪ 标记可见 ∪ 活动页附近」。
 *  **不做真实 rect 测量**：轮询每 100ms 一次，getBoundingClientRect 会强制
 *  布局，探针自己就成了卡顿源。rect 只在真正采集时算一次。 */
function screenProblems(rd) {
    const pages = pagesOf(rd);
    const active = rd.active_page_index ?? -1;
    const out = [];
    for (let i = 0; i < pages.length; i++) {
        const pd = pages[i];
        if (!pd) continue;
        const { geom } = pageGeometry(rd, pd, i);
        const near = active >= 0 && Math.abs(i - active) <= 2;
        if (geom !== true && pd.is_visible !== true && !near) continue;
        const onScreen = geom === true || pd.is_visible === true || near;
        if (!onScreen) continue;
        if (rd._dr_page_has_display_content?.(pd) !== true || pd.is_visible !== true) out.push(i + 1);
    }
    return out;
}

/** 抓到一个「真的白屏」的现场：保存、复制、摘要、停表。 */
function finalize(rd, reason) {
    const snap = capture(rd, reason);
    // blankOnScreen：标记/几何都说没有成图；allWhite：标记说有、像素全白。
    // 后者正是「页框在、hasContent=true、用户看到白屏」的形态。
    if (snap.suspicious.length === 0) return false;
    session.captures.push(snap);
    window.__vpZoomProbeLast = snap;
    const json = JSON.stringify(snap, null, 2);
    stop(true);
    console.warn('[zoom-probe] 已捕获放大白屏现场：' + summaryOf(snap));
    copyText(json).then((how) => {
        if (how === 'none') {
            console.warn('[zoom-probe] 剪贴板不可用，请运行 __vpZoomProbeCopy() 或从控制台复制下面这段：');
            console.log(json);
        } else {
            console.warn(`[zoom-probe] 现场已自动复制（${how}）：直接 Ctrl+V 发给开发者即可`);
        }
    });
    return true;
}

function evaluate(rd, reason) {
    if (!session || session.stopped || session.captures.length) return false;
    // 先做便宜判定：真正采集要逐页 getBoundingClientRect，不能每 100ms 跑一遍。
    if (screenProblems(rd).length === 0) return false;
    return finalize(rd, reason);
}

function tick() {
    const s = session;
    if (!s || s.stopped) return;
    const rd = reader();
    if (!rd || rd.is_open !== true) return;
    const now = performance.now();
    if (now - s.armedAt > GIVE_UP_MS && !s.captures.length) {
        console.warn('[zoom-probe] 3 分钟未捕获到现场，已自动停止（可用 __vpZoomProbeNow() 手动抓）');
        stop(true);
        return;
    }

    // 缩放跟踪：比例一变就重置稳定计时；只在「真的缩放过」之后才评估空白，
    // 否则打开文档的瞬态也会被当成白屏。
    const scale = rd.dr_scale || 0;
    if (scale !== s.lastScale) {
        s.lastScale = scale;
        s.lastScaleAt = now;
        s.zoomed = true;
    }
    const zooming = rd._dr_is_zooming === true;
    const justFinished = s.lastZooming === true && zooming === false;
    s.lastZooming = zooming;
    const settled = s.zoomed && !zooming && (now - s.lastScaleAt) > SETTLE_MS;

    // 内容丢失：可见页上一拍有成图、这一拍没有。不要求缩放过：滚动/翻页
    // 同样会丢掉写入者（实测 339/588 页白屏时一次缩放都没有），而这正是
    // 最难复现的那类。「曾经有 → 现在没有」本身足够排除打开时的瞬态。
    {
        const pages = pagesOf(rd);
        for (let i = 0; i < pages.length; i++) {
            const pd = pages[i];
            if (!pd || pd.is_visible !== true) { s.lastContent.delete(i); continue; }
            const has = rd._dr_page_has_display_content?.(pd) === true;
            const was = s.lastContent.get(i);
            s.lastContent.set(i, has);
            if (was === true && has === false) s.contentLost = true;
        }
    }

    // 在屏空白且无写入者，持续 1.2 秒：不依赖缩放，也不信 is_visible。
    // 写入者（在途承诺 / 挂起提交 / 宿主请求 / 主线程任务）存在时只是在慢慢画，
    // 不计；全部消失且仍无成图，说明没有任何路径会再驱动这一页。
    {
        const pages = pagesOf(rd);
        const active = rd.active_page_index ?? -1;
        for (let i = 0; i < pages.length; i++) {
            const pd = pages[i];
            if (!pd || pd.render_mode !== 'pdfjs') continue;
            const { geom } = pageGeometry(rd, pd, i);
            const near = active >= 0 && Math.abs(i - active) <= 1;
            if (geom !== true && !near) { s.blankSince.delete(i); continue; }
            const has = rd._dr_page_has_display_content?.(pd) === true;
            const writer = !!pd.pdf_render_promise
                || rd._dr_has_pending_commit?.(i) === true
                || rd._render_host?.has_page_request?.(pd.page_num) === true
                || !!pd.pdf_render_task;
            if (has || writer) { s.blankSince.delete(i); continue; }
            const since = s.blankSince.get(i) || now;
            s.blankSince.set(i, since);
            if (now - since >= 1200) {
                s.blankSince.delete(i);
                s.blankStuck = `p${i + 1} ${Math.round(now - since)}ms`;
                break;
            }
        }
    }

    // 渲染闸门卡死：手势早已结束（无运动），暂停却不解除。此时所有渲染都在
    // _render_pdf_page_direct 的第一道闸门前被静默挡回（seq 不涨），页面永远
    // 补不上。持续 2 秒即采集，不必等用户再缩放。
    const pausedNow = rd._dr_renders_paused?.() === true && rd._dr_motion_active?.() !== true;
    if (pausedNow) {
        if (!s.pausedSince) s.pausedSince = now;
    } else {
        s.pausedSince = 0;
    }
    if (s.pausedSince && now - s.pausedSince >= 2000) {
        evaluate(rd, `renders-paused ${Math.round(now - s.pausedSince)}ms`
            + ` zooming=${rd._dr_is_zooming === true}`
            + ` resize=${rd._dr_resize_in_progress?.() === true}`);
        s.pausedSince = now; // 每 2 秒复查一次，不逐帧采集
    }

    if (justFinished || settled) {
        evaluate(rd, `zoom-settled scale=${scale.toFixed(4)}`);
        // 评估过一轮就重新计稳定窗口：空白可能在渲染落地后才出现，
        // 每 ~400ms 复查一次（便宜判定），而不是每 100ms 逐页测 rect。
        if (session === s) s.lastScaleAt = now;
    }
    if (s.contentLost) {
        s.contentLost = false;
        evaluate(rd, `content-lost scale=${scale.toFixed(4)}`);
    }
    if (s.blankStuck) {
        const why = s.blankStuck;
        s.blankStuck = null;
        evaluate(rd, `blank-no-writer ${why} scale=${scale.toFixed(4)}`);
    }
}

function stop(quiet = false) {
    const s = session;
    if (!s) return;
    s.stopped = true;
    if (s.timer) clearInterval(s.timer);
    s.timer = null;
    if (!quiet) console.log('[zoom-probe] 已停止监视（现场仍可用 __vpZoomProbeReport() 查看）');
}

/** 开始监视（幂等：重复调用重置会话）。 */
function arm() {
    const rd = reader();
    if (!rd) {
        console.warn('[zoom-probe] 找不到 window.documentReaderManager：请先打开一份文档进入阅读器');
        return false;
    }
    if (session?.timer) clearInterval(session.timer);
    session = {
        captures: [],
        stopped: false,
        timer: null,
        armedAt: performance.now(),
        lastScale: rd.dr_scale || 0,
        lastScaleAt: performance.now(),
        zoomed: false,
        lastZooming: rd._dr_is_zooming === true,
        lastContent: new Map(),
        contentLost: false,
        pausedSince: 0,
        blankSince: new Map(),
        blankStuck: null,
    };
    session.timer = setInterval(tick, POLL_MS);
    console.log('[zoom-probe] 已开始：直接在阅读器里放大复现即可。'
        + '检测到白屏会自动抓现场、复制 JSON 并停止。');
    return true;
}

function probe_now(reason = 'manual') {
    const rd = reader();
    if (!rd) { console.warn('[zoom-probe] 阅读器未打开'); return null; }
    if (!session) session = { captures: [], stopped: true, timer: null };
    const snap = capture(rd, reason);
    session.captures.push(snap);
    window.__vpZoomProbeLast = snap;
    console.warn('[zoom-probe] ' + summaryOf(snap));
    return snap;
}

function report() {
    const list = session?.captures || [];
    if (!list.length) {
        console.warn('[zoom-probe] 还没有采集到现场：先放大复现，或运行 __vpZoomProbeNow()');
        return [];
    }
    for (const c of list) console.log(JSON.stringify(c, null, 2));
    return list;
}

function copy() {
    const list = session?.captures || [];
    const json = JSON.stringify(list.length ? list : window.__vpZoomProbeLast || null, null, 2);
    copyText(json).then((how) => console.log(`[zoom-probe] 复制结果：${how}`));
    return json;
}

/**
 * 挂上全局入口。只在 window 存在时执行；未 arm 前不装定时器、不读 DOM。
 * 由 init.js 在启动时调用一次。
 */
export function init_zoom_blank_probe() {
    if (typeof window === 'undefined' || window.__vpZoomProbe) return;
    window.__vpZoomProbe = { arm, now: probe_now, report, copy, stop };
    window.__vpZoomProbeArm = arm;
    window.__vpZoomProbeNow = probe_now;
    window.__vpZoomProbeReport = report;
    window.__vpZoomProbeCopy = copy;
    window.__vpZoomProbeStop = stop;
}
