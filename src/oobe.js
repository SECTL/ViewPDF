/**
 * ViewPDF OOBE — 首次引导设置
 * 纯原生 JS，滑动向导
 */
import { checkForUpdate, startDownload, installDownload, onProgress, offProgress } from './modules/update/update.js';

const invoke = window.__TAURI__?.core?.invoke;
const _t = (key) => window.i18n?.format_translate(key) ?? key;

// ==================== State ====================
const state = {
  step: 0,
  language: 'zh-CN',
  // 外观：深浅色模式 + 强调色。默认值与 Rust config_fetch_default 一致
  // （themeMode: light / themeAccent: blue），两边不一致就会出现
  // 「OOBE 显示选的和你实际看到的相反」。
  themeMode: 'light',
  themeAccent: 'blue',
  penEffectMode: 'full',
  dynamicDprEnabled: true,
  frameRateMode: 'high',
  renderPerfTier: 'balanced',   // 由 _autoPerfTier() 按硬件预选；用户可改
  blackboardEnabled: true,
  restoreLastDoc: true,
  // 与 Rust 侧 config.json 默认值一致（lib.rs settings_defaults "macosTitleBar": true）。
  // 不一致的话 OOBE 显示的开与用户实际看到的会相反。
  macosTitleBar: true,
  // 同上，对应 settings_defaults "showToolbarText": false（默认**不**显示工具栏文字）。
  // 注意这个默认值与 macosTitleBar 相反：gatherStepData 元素缺失时的兜底必须跟着各自
  // 的默认值走，不能统一回落一个方向。
  showToolbarText: false,
  importedSettings: null,
  updateChecked: false,
  updateResult: null,
  updateSkipRequested: false,
}

let _updateTimeout = null;
let _downloadFilePath = null;

// ==================== 硬件探测 → 渲染档位 ====================
// 档位存在的理由：2026-10-02 的四份真机 trace 证明瓶颈不在主线程
// （CrRendererMain 全程 0 个 ≥50ms 任务，33/33 卡顿帧主线程都空闲），而在
// GPU 纹理吞吐。而纹理量 = 单页位图大小 × 常驻页数 + 位图缓存，各项在不同
// 机器上的最优值差一个数量级（5 代 i5 1366×768 是 9.6MB/页 106MB 常驻；
// 核显 1920 窗 DPR2 不设限时是 77MB/页 847MB 常驻）。所以不能只给一个默认值。
let _deviceInfo = null;      // device_detect_all 的结果（WMI，可能耗时数秒）
let _deviceProbeDone = false;
let _tierPickedByUser = false;   // 用户在 OOBE 里点过档位 → 不得被探测结果覆盖

async function _probeDevice() {
  if (_deviceInfo || _deviceProbeDone) return _deviceInfo;
  _deviceProbeDone = true;
  try {
    const invoke = window.__TAURI__?.core?.invoke;
    if (!invoke) return null;
    // performFinalSave 里原本也调它但丢弃返回值；这里提前调一次用于预选档位。
    // 幂等：它只是读硬件 + 写一份 device.json，重复调用无害。
    _deviceInfo = await invoke('device_detect_all');
  } catch (e) {
    _deviceInfo = null;
  }
  return _deviceInfo;
}

/**
 * 硬件 → 档位。
 *
 * 打分制而非 if-else 链：任一维度都能单独影响档位，后续加维度不用重写判定顺序。
 * 但**分值以「中档」为 0**：只把「明确的短板」记负分、把「明确的优势」记正分。
 * 早先一版把集成显卡直接记 -1，结果 6 核/16GB 的 UHD 630 也被判成 low ——
 * 而实测这类机器跑本应用主体是稳的，卡顿只在快速翻页时出现，判 low 属于过度反应。
 *
 * 权重依据（都是实测过的成本项，不是拍脑袋）：
 * - 内存：图形侧要同时装「常驻页纹理 + 位图缓存」，8GB 机器上这部分就是几百 MB，
 *   和系统本身已经很紧；故 <6GB 直接一票否决判 low。
 * - 核数：应用同时跑主线程 + 渲染线程(pdf.js 栅格化) + 维护线程(批注 JSON)，
 *   ≤4 核会过度订阅（实测渲染线程单页栅格化耗时 129ms~1.2s，核少的按比例更慢）。
 * - 独显：唯一能把「清晰度」和「流畅度」同时放开的硬件前提。没有独显就封顶在
 *   balanced —— 核显纹理走**共享系统内存**，与栅格化抢同一条内存总线，这正是
 *   本项目 GPU 侧卡顿的最主要成因，不该因为「大内存 + 多核」就发 high 许可证。
 * - 独显显存 gpu_dedicated_memory_mb 来自 WMI AdapterRAM，32 位上溢后常见为 0 或
 *   偏小，故只作为「确认有独显」的辅助证据（≥1GB 视为可信），不作为主判据。
 * - HDD：批注走文件缓存，机械盘会明显拖慢落盘与清缓存，顺手扣一分。
 * @returns {'low'|'balanced'|'high'}
 */
function _autoPerfTier(dev) {
  if (!dev) return 'balanced';   // 探测失败 → 中档，不擅自判 low
  const ramMb = Number(dev.total_ram_mb) || 0;
  const cores = Number(dev.cpu_cores) || 0;
  const gpu = String(dev.gpu_name || '').toLowerCase();
  const dedicatedMb = Number(dev.gpu_dedicated_memory_mb) || 0;

  // 内存一票否决：探测得到且确实很低
  if (ramMb > 0 && ramMb < 6144) return 'low';

  let score = 0;
  // 每个维度都先确认「探测到了」再计分。WMI 偶尔会缺字段，此时 Number(...)||0
  // 得到 0，若不判空，0 会被当成「内存极小 / 核心极少」直接把机器打成 low ——
  // 比不判更糟的方向（无谓地牺牲清晰度换流畅度，用户并不会觉得更好）。
  if (ramMb > 0) {
    if (ramMb >= 24576) score += 2;
    else if (ramMb >= 12288) score += 1;
    else if (ramMb < 6144) score -= 4;
  }
  if (cores > 0) {
    if (cores >= 12) score += 1;
    else if (cores <= 2) score -= 2;
    else if (cores <= 4) score -= 1;
  }

  const hasDedicated = dedicatedMb >= 1024 || /rtx|gtx|radeon\s*rx|arc\s*a/.test(gpu);
  if (hasDedicated) score += 1;

  if (String(dev.disk_type || '').toUpperCase() === 'HDD') score -= 1;

  if (score <= -1) return 'low';                             // 明确的短板叠加
  if (score >= 2 && hasDedicated) return 'high';             // 且必须有独显兜底带宽
  return 'balanced';
}

// ==================== Icons ====================
const ICONS = {
  globe: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12.0001 1.99805C17.5238 1.99805 22.0016 6.47589 22.0016 11.9996C22.0016 17.5233 17.5238 22.0011 12.0001 22.0011C6.47638 22.0011 1.99854 17.5233 1.99854 11.9996C1.99854 6.47589 6.47638 1.99805 12.0001 1.99805ZM14.939 16.4993H9.06118C9.71322 18.9135 10.8466 20.5011 12.0001 20.5011C13.1536 20.5011 14.2869 18.9135 14.939 16.4993ZM7.5084 16.4999L4.78591 16.4998C5.74425 18.0328 7.1777 19.2384 8.88008 19.9104C8.3578 19.0906 7.92681 18.0643 7.60981 16.8949L7.5084 16.4999ZM19.2143 16.4998L16.4918 16.4999C16.168 17.8337 15.7004 18.9995 15.119 19.9104C16.716 19.2804 18.0757 18.1814 19.0291 16.7833L19.2143 16.4998ZM7.09351 9.99895H3.7359L3.73115 10.0162C3.57906 10.6525 3.49854 11.3166 3.49854 11.9996C3.49854 13.0558 3.69112 14.0669 4.0431 14.9999L7.21626 14.9995C7.07396 14.0504 6.99854 13.0422 6.99854 11.9996C6.99854 11.3156 7.031 10.6464 7.09351 9.99895ZM15.397 9.99901H8.60316C8.53514 10.6393 8.49853 11.309 8.49853 11.9996C8.49853 13.0591 8.58468 14.0694 8.73827 14.9997H15.2619C15.4155 14.0694 15.5016 13.0591 15.5016 11.9996C15.5016 11.309 15.465 10.6393 15.397 9.99901ZM20.2647 9.99811L16.9067 9.99897C16.9692 10.6464 17.0016 11.3156 17.0016 11.9996C17.0016 13.0422 16.9262 14.0504 16.7839 14.9995L19.9571 14.9999C20.309 14.0669 20.5016 13.0558 20.5016 11.9996C20.5016 11.3102 20.4196 10.64 20.2647 9.99811ZM8.88114 4.08875L8.85823 4.09747C6.81092 4.91218 5.1549 6.49949 4.25023 8.49935L7.29835 8.49972C7.61171 6.74693 8.15855 5.221 8.88114 4.08875ZM12.0001 3.49805L11.8844 3.50335C10.619 3.6191 9.39651 5.62107 8.8288 8.4993H15.1714C14.6052 5.62914 13.388 3.63033 12.1264 3.50436L12.0001 3.49805ZM15.1201 4.08881L15.2269 4.2629C15.8961 5.37537 16.4043 6.83525 16.7018 8.49972L19.7499 8.49935C18.8853 6.58795 17.3343 5.05341 15.4113 4.21008L15.1201 4.08881Z" fill="currentColor"/></svg>',
  checkmark: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4.53033 12.9697C4.23744 12.6768 3.76256 12.6768 3.46967 12.9697C3.17678 13.2626 3.17678 13.7374 3.46967 14.0303L7.96967 18.5303C8.26256 18.8232 8.73744 18.8232 9.03033 18.5303L20.0303 7.53033C20.3232 7.23744 20.3232 6.76256 20.0303 6.46967C19.7374 6.17678 19.2626 6.17678 18.9697 6.46967L8.5 16.9393L4.53033 12.9697Z" fill="currentColor"/></svg>',
  paintBrush: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M5.75 2C5.33579 2 5 2.33579 5 2.75V14.2505C5 15.4932 6.00736 16.5005 7.25 16.5005H9.49976V19.5C9.49976 20.8807 10.619 22 11.9998 22C13.3805 22 14.4998 20.8807 14.4998 19.5V16.5005H16.75C17.9926 16.5005 19 15.4932 19 14.2505V2.75C19 2.33579 18.6642 2 18.25 2H5.75ZM6.5 11.0003V3.5H12.4998V5.25154C12.4998 5.66576 12.8355 6.00154 13.2498 6.00154C13.664 6.00154 13.9998 5.66576 13.9998 5.25154V3.5H14.9998V6.25112C14.9998 6.66534 15.3355 7.00112 15.7498 7.00112C16.164 7.00112 16.4998 6.66534 16.4998 6.25112V3.5H17.5V11.0003H6.5ZM6.5 14.2505V12.5003H17.5V14.2505C17.5 14.6647 17.1642 15.0005 16.75 15.0005H13.7498C13.3355 15.0005 12.9998 15.3363 12.9998 15.7505V19.5C12.9998 20.0523 12.552 20.5 11.9998 20.5C11.4475 20.5 10.9998 20.0523 10.9998 19.5V15.7505C10.9998 15.3363 10.664 15.0005 10.2498 15.0005H7.25C6.83579 15.0005 6.5 14.6647 6.5 14.2505Z" fill="currentColor"/></svg>',
  weatherMoon: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M20.0258 17.0014C17.2639 21.7851 11.1471 23.4241 6.3634 20.6622C5.06068 19.9101 3.964 18.8926 3.12872 17.6797C2.84945 17.2741 3.0301 16.7141 3.49369 16.5482C7.26112 15.1997 9.27892 13.6372 10.4498 11.4021C11.6825 9.04908 12.001 6.47162 11.1387 2.93862C11.0195 2.45008 11.4053 1.98492 11.9075 2.01186C13.4645 2.09539 14.9856 2.54263 16.3649 3.33903C21.1486 6.10088 22.7876 12.2177 20.0258 17.0014ZM11.7785 12.0981C10.5272 14.4867 8.46706 16.1972 4.96104 17.597C5.5693 18.2929 6.29275 18.8894 7.1134 19.3632C11.1796 21.7108 16.3791 20.3176 18.7267 16.2514C21.0744 12.1852 19.6812 6.98571 15.6149 4.63807C14.7379 4.1317 13.7951 3.79168 12.8228 3.62253C13.4699 7.00652 13.0525 9.66622 11.7785 12.0981Z" fill="currentColor"/></svg>',
  weatherSunny: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 2C12.4142 2 12.75 2.33579 12.75 2.75V4.25C12.75 4.66421 12.4142 5 12 5C11.5858 5 11.25 4.66421 11.25 4.25V2.75C11.25 2.33579 11.5858 2 12 2ZM12 17C14.7614 17 17 14.7614 17 12C17 9.23858 14.7614 7 12 7C9.23858 7 7 9.23858 7 12C7 14.7614 9.23858 17 12 17ZM12 15.5C10.067 15.5 8.5 13.933 8.5 12C8.5 10.067 10.067 8.5 12 8.5C13.933 8.5 15.5 10.067 15.5 12C15.5 13.933 13.933 15.5 12 15.5ZM21.25 12.75C21.6642 12.75 22 12.4142 22 12C22 11.5858 21.6642 11.25 21.25 11.25H19.75C19.3358 11.25 19 11.5858 19 12C19 12.4142 19.3358 12.75 19.75 12.75H21.25ZM12 19C12.4142 19 12.75 19.3358 12.75 19.75V21.25C12.75 21.6642 12.4142 22 12 22C11.5858 22 11.25 21.6642 11.25 21.25V19.75C11.25 19.3358 11.5858 19 12 19ZM4.25 12.75C4.66421 12.75 5 12.4142 5 12C5 11.5858 4.66421 11.25 4.25 11.25H2.75C2.33579 11.25 2 11.5858 2 12C2 12.4142 2.33579 12.75 2.75 12.75H4.25ZM4.21967 4.22004C4.51256 3.92715 4.98744 3.92715 5.28033 4.22004L6.78033 5.72004C7.07322 6.01294 7.07322 6.48781 6.78033 6.7807C6.48744 7.0736 6.01256 7.0736 5.71967 6.7807L4.21967 5.2807C3.92678 4.98781 3.92678 4.51294 4.21967 4.22004ZM5.28033 19.7807C4.98744 20.0736 4.51256 20.0736 4.21967 19.7807C3.92678 19.4878 3.92678 19.0129 4.21967 18.72L5.71967 17.22C6.01256 16.9271 6.48744 16.9271 6.78033 17.22C7.07322 17.5129 7.07322 17.9878 6.78033 18.2807L5.28033 19.7807ZM19.7803 4.22004C19.4874 3.92715 19.0126 3.92715 18.7197 4.22004L17.2197 5.72004C16.9268 6.01294 16.9268 6.48781 17.2197 6.7807C17.5126 7.0736 17.9874 7.0736 18.2803 6.7807L19.7803 5.2807C20.0732 4.98781 20.0732 4.51294 19.7803 4.22004ZM18.7197 19.7807C19.0126 20.0736 19.4874 20.0736 19.7803 19.7807C20.0732 19.4878 20.0732 19.0129 19.7803 18.72L18.2803 17.22C17.9874 16.9271 17.5126 16.9271 17.2197 17.22C16.9268 17.5129 16.9268 17.9878 17.2197 18.2807L18.7197 19.7807Z" fill="currentColor"/></svg>',
  contrast: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.6"/><path d="M12 3v18a9 9 0 000-18z" fill="currentColor"/></svg>',
  checkmarkCircle: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 2C17.5228 2 22 6.47715 22 12C22 17.5228 17.5228 22 12 22C6.47715 22 2 17.5228 2 12C2 6.47715 6.47715 2 12 2ZM12 3.5C7.30558 3.5 3.5 7.30558 3.5 12C3.5 16.6944 7.30558 20.5 12 20.5C16.6944 20.5 20.5 16.6944 20.5 12C20.5 7.30558 16.6944 3.5 12 3.5ZM10.75 13.4393L15.2197 8.96967C15.5126 8.67678 15.9874 8.67678 16.2803 8.96967C16.5466 9.23594 16.5708 9.6526 16.3529 9.94621L16.2803 10.0303L11.2803 15.0303C11.0141 15.2966 10.5974 15.3208 10.3038 15.1029L10.2197 15.0303L7.71967 12.5303C7.42678 12.2374 7.42678 11.7626 7.71967 11.4697C7.98594 11.2034 8.4026 11.1792 8.69621 11.3971L8.78033 11.4697L10.75 13.4393L15.2197 8.96967L10.75 13.4393Z" fill="currentColor"/></svg>',
  dismiss: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4.39705 4.55379L4.46967 4.46967C4.73594 4.2034 5.1526 4.1792 5.44621 4.39705L5.53033 4.46967L12 10.939L18.4697 4.46967C18.7626 4.17678 19.2374 4.17678 19.5303 4.46967C19.8232 4.76256 19.8232 5.23744 19.5303 5.53033L13.061 12L19.5303 18.4697C19.7966 18.7359 19.8208 19.1526 19.6029 19.4462L19.5303 19.5303C19.2641 19.7966 18.8474 19.8208 18.5538 19.6029L18.4697 19.5303L12 13.061L5.53033 19.5303C5.23744 19.8232 4.76256 19.8232 4.46967 19.5303C4.17678 19.2374 4.17678 18.7626 4.46967 18.4697L10.939 12L4.46967 5.53033C4.2034 5.26406 4.1792 4.8474 4.39705 4.55379L4.46967 4.46967L4.39705 4.55379Z" fill="currentColor"/></svg>',
};

/**
 * 步骤下标 —— 全文件唯一允许写步骤编号的地方。
 *
 * 别在别处写裸数字。插入/调整步骤时，散落的 `doTransition(7)` 会**静默改变含义**：
 * 本次在「检查更新」后插入「标题栏」步时，就有一批 `doTransition(7)` 从
 * 「去完成页」变成「去标题栏页」—— 数字一模一样，含义变了，肉眼几乎不可能发现。
 *
 * STEPS 由本表派生，两者不可能对不上。
 */
/** OOBE 色块用的强调色清单，必须与 themes/theme.css 的 [data-accent] 一致。 */
const ACCENTS_OOBE = {
  blue: '#3b82f6', green: '#10b981', orange: '#f59e0b', red: '#ef4444',
  violet: '#8b5cf6', cyan: '#06b6d4', pink: '#ec4899', slate: '#64748b',
};

const STEP = {
  language: 0,
  appearance: 1,
  importConfig: 2,
  performance: 3,
  drawing: 4,
  defaultApps: 5,
  checkUpdate: 6,
  titleBar: 7,
  toolbarText: 8,
  complete: 9,
  installing: 10,
};

/** 这些步骤不显示导航栏：检查更新会自动前进，完成页与安装页是终点 */
const STEPS_WITHOUT_NAV = new Set([STEP.checkUpdate, STEP.complete, STEP.installing]);

const STEPS = Object.keys(STEP).map((id) => ({ id }));
const PEN_COLORS = [
  { r: 239, g: 68, b: 68 },
  { r: 249, g: 115, b: 22 },
  { r: 234, g: 179, b: 8 },
  { r: 34, g: 197, b: 94 },
  { r: 6, g: 182, b: 212 },
  { r: 59, g: 130, b: 246 },
  { r: 99, g: 102, b: 241 },
  { r: 168, g: 85, b: 247 },
  { r: 236, g: 72, b: 153 },
  { r: 244, g: 63, b: 94 },
  { r: 20, g: 184, b: 166 },
  { r: 100, g: 116, b: 139 },
  { r: 30, g: 41, b: 59 },
  { r: 0, g: 0, b: 0 },
  { r: 255, g: 255, b: 255 },
]

// ==================== DOM Helpers ====================
const $ = (sel, ctx) => (ctx || document).querySelector(sel);
const $$ = (sel, ctx) => Array.from((ctx || document).querySelectorAll(sel));

function html(strings, ...vals) {
  return strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '');
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'className') e.className = v;
    else if (v !== undefined && v !== null) e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

// ==================== Render ====================
function render() {
  const app = document.getElementById('app');
  app.replaceChildren();
  app.append(renderShell());
  renderPanels();
  updateUI();
}

function renderShell() {
  const frag = document.createDocumentFragment();
  // Progress
  frag.append(el('div', { className: 'progress-track' },
    el('div', { className: 'progress-fill', id: 'progressFill' })
  ));
  // Dots
  const dots = el('div', { className: 'step-dots', id: 'stepDots' });
  STEPS.forEach((_, i) => dots.append(el('div', { className: 'step-dot', 'data-index': i })));
  frag.append(dots);
  // Close
  frag.append(el('div', { className: 'close-btn', id: 'closeBtn' }, '×'));
  // Slide viewport
  const track = el('div', { className: 'slide-track', id: 'slideTrack' });
  const viewport = el('div', { className: 'slide-viewport' });
  viewport.append(track);
  viewport.append(el('div', { className: 'nav-bar', id: 'navBar' }));
  frag.append(viewport);
  return frag;
}

function renderPanels() {
  const track = document.getElementById('slideTrack');
  STEPS.forEach((_, i) => {
    track.append(el('div', { className: 'slide-panel', 'data-step': i }));
  });
  renderStepContent(0);
}

function renderStepContent(stepIndex, direction) {
  const panel = $(`[data-step="${stepIndex}"]`);
  if (!panel) return;
  const tpl = STEP_TPL[stepIndex];
  panel.innerHTML = tpl ? tpl() : '';
  if (stepIndex === STEP.language) setupLanguage();
  else if (stepIndex === STEP.appearance) setupAppearance();
  else if (stepIndex === STEP.importConfig) setupImportConfig();
  else if (stepIndex === STEP.performance) setupPerformance();
  else if (stepIndex === STEP.drawing) setupDrawing();
  else if (stepIndex === STEP.defaultApps) setupDefaultApps();
  else if (stepIndex === STEP.checkUpdate) setupCheckUpdate();
  else if (stepIndex === STEP.titleBar) setupTitleBar();
  else if (stepIndex === STEP.toolbarText) setupToolbarText();
  else if (stepIndex === STEP.complete) setupComplete();
  else if (stepIndex === STEP.installing) setupInstalling();
  applySwitchRoles();
}

function updateUI() {
  const pct = ((state.step + 1) / STEPS.length) * 100;
  const fill = document.getElementById('progressFill');
  if (fill) fill.style.width = pct + '%';

  $$('.step-dot').forEach((d, i) => {
    d.className = 'step-dot';
    if (i === state.step) d.classList.add('active');
    else if (i < state.step) d.classList.add('done');
  });

  const track = document.getElementById('slideTrack');
  if (track) track.style.transform = `translateX(-${state.step * 100}vw)`;

  renderNav();
}

function renderNav() {
  const nav = document.getElementById('navBar');
  if (!nav) return;
  if (STEPS_WITHOUT_NAV.has(state.step)) {
    nav.style.display = 'none';
    return;
  }
  nav.style.display = '';
  const isImport = state.step === STEP.importConfig;

  // 「返回」按钮已移除（引导流程改为单向）。`.nav-left` 是**必须保留的空占位**：
  // .nav-bar 是 justify-content: space-between，只剩 .nav-right 一个 flex item 时
  // 它会被贴到左边，「下一步」整个跑到左侧。删掉这个 div 不会报错，只会静默错位。
  nav.innerHTML = html`
    <div class="nav-left"></div>
    <div class="nav-right">
      <button class="btn btn-primary" id="btnNext" type="button">${isImport ? _t('oobe.importSkip') : _t('common.next')} →</button>
    </div>
  `;

  const nextBtn = document.getElementById('btnNext');
  if (nextBtn) nextBtn.addEventListener('click', nextStep);
}

// ==================== Navigation ====================
function nextStep() {
  if (!validateStep(state.step)) return;
  gatherStepData(state.step);
  doTransition(state.step + 1, 'forward');
}

function doTransition(target) {
  if (_updateTimeout) {
    clearTimeout(_updateTimeout);
    _updateTimeout = null;
  }
  state.step = target;

  const panel = $(`[data-step="${target}"]`);
  if (panel && !panel.hasChildNodes()) renderStepContent(target);

  updateUI();
}

function validateStep(step) {
  if (step === STEP.language) {
    const sel = document.getElementById('languageSelect');
    if (!sel || !sel.value) return false;
  }
  return true;
}

function gatherStepData(step) {
  if (step === STEP.language) {
    const sel = document.getElementById('languageSelect');
    if (sel && sel.value) state.language = sel.value;
  }
  if (step === STEP.appearance) {
    const panel = document.querySelector(`[data-step="${STEP.appearance}"]`);
    const cards = panel?.querySelectorAll('.card.selected[data-theme]') || [];
    // 深浅色与强调色是**两张**卡组，同一个回调写两个 state 字段。
    // 兜底必须跟着 Rust defaults 走（light / blue）：元素缺失时若回落别的值，
    // 等于把没碰过这两组的用户静默改成了另一种外观。
    const modeCard = [...cards].find((c) => c.dataset.theme === 'mode');
    if (modeCard) state.themeMode = modeCard.dataset.value;
    const accentCard = [...cards].find((c) => c.dataset.theme === 'accent');
    if (accentCard) state.themeAccent = accentCard.dataset.value;
  }
  if (step === STEP.titleBar) {
    const tbToggle = document.getElementById('macosTitleBarToggle');
    // 兜底 true：与 Rust 默认值一致。元素不存在时若回落 false，会把没碰过这个
    // 开关的用户静默改成 Windows 经典样式。
    state.macosTitleBar = tbToggle ? tbToggle.checked : true;
  }
  if (step === STEP.toolbarText) {
    const tbtToggle = document.getElementById('toolbarTextToggle');
    // 兜底 false：这个键的 Rust 默认值就是 false（与 macosTitleBar 相反）。
    state.showToolbarText = tbtToggle ? tbtToggle.checked : false;
  }
  if (step === STEP.performance) {
    const frGroup = document.getElementById('frameRateModeGroup');
    const frActive = frGroup?.querySelector('.sp-option-btn.sp-active');
    if (frActive) state.frameRateMode = frActive.dataset.value;
  }
  if (step === STEP.drawing) {
    const dprToggle = document.getElementById('dynamicDprToggle');
    state.dynamicDprEnabled = dprToggle ? dprToggle.checked : true;
    const bbToggle = document.getElementById('blackboardEnabledToggle');
    state.blackboardEnabled = bbToggle ? bbToggle.checked : true;
    const group = document.getElementById('penEffectGroup');
    const active = group?.querySelector('.sp-option-btn.sp-active');
    if (active) state.penEffectMode = active.dataset.value;
  }
  if (step === STEP.defaultApps) {
    const restoreToggle = document.getElementById('restoreLastDocToggle');
    state.restoreLastDoc = restoreToggle ? restoreToggle.checked : true;
  }
}

// ==================== Step Templates ====================
const STEP_TPL = [
  // 0 — Language
  () => html`
    <div class="step-icon">${ICONS.globe}</div>
    <div class="step-title">${_t('oobe.selectLanguage')}</div>
    <div class="step-subtitle">${_t('oobe.selectLanguageDesc')}</div>
    <label class="visually-hidden" for="languageSelect">${_t('oobe.selectLanguage')}</label>
    <select class="lang-list lang-select" id="languageSelect" aria-label="${_t('oobe.selectLanguage')}">
      ${[
        { v: 'zh-CN', label: '简体中文' },
        { v: 'zh-TW', label: '繁體中文' },
        { v: 'en-US', label: 'English' },
        { v: 'ja-JP', label: '日本語' },
        { v: 'ko-KR', label: '한국어' },
        { v: 'fr-FR', label: 'Français' },
        { v: 'de-DE', label: 'Deutsch' },
        { v: 'es-ES', label: 'Español' },
        { v: 'ru-RU', label: 'Русский' },
      ].map(o => html`
        <option value="${o.v}"${o.v === state.language ? ' selected' : ''}>${o.label}</option>
      `).join('')}
    </select>
  `,
  // 1 — Appearance（深浅色 + 强调色）
  () => html`
    <div class="step-icon">${ICONS.paintBrush}</div>
    <div class="step-title">${_t('oobe.selectAppearance')}</div>
    <div class="step-subtitle">${_t('oobe.selectAppearanceDesc')}</div>
    <fieldset class="card-grid" id="modeChoices">
      <legend class="visually-hidden">${_t('settings.themeMode')}</legend>
      ${[
        { v: 'light', label: _t('settings.themeModeLight'), icon: ICONS.weatherSunny },
        { v: 'dark', label: _t('settings.themeModeDark'), icon: ICONS.weatherMoon },
        { v: 'system', label: _t('settings.themeModeSystem'), icon: ICONS.contrast },
      ].map(o => html`
        <label class="card${o.v === state.themeMode ? ' selected' : ''}" data-theme="mode" data-value="${o.v}">
          <input type="radio" name="themeMode" class="theme-radio" id="themeMode-${o.v}" value="${o.v}"${o.v === state.themeMode ? ' checked' : ''}>
          <span class="card-icon">${o.icon}</span>
          <span class="card-title">${o.label}</span>
        </label>
      `).join('')}
    </fieldset>
    <div class="oobe-accent-row">
      <span class="oobe-accent-label">${_t('settings.accentColor')}</span>
      <span class="oobe-accent-swatches">
        ${Object.entries(ACCENTS_OOBE).map(([k, hex]) => html`
          <button type="button" class="oobe-accent-swatch${k === state.themeAccent ? ' selected' : ''}" data-theme="accent" data-value="${k}" style="--swatch:${hex}" aria-pressed="${k === state.themeAccent}" data-i18n-title="settings.accent${k[0].toUpperCase() + k.slice(1)}"></button>
        `).join('')}
      </span>
    </div>
  `,
  // 2 — Import Config
  () => html`
    <div class="step-icon"></div>
    <div class="step-title">${_t('oobe.importConfig')}</div>
    <div class="step-subtitle">${_t('oobe.importConfigDesc')}</div>
    <div style="display:flex;flex-direction:column;align-items:center;gap:16px">
      <button class="btn btn-primary" id="importConfigBtn" type="button">${_t('oobe.importConfigBtn')}</button>
      <div id="importStatus" class="import-status"></div>
    </div>
  `,
  // 3 — Performance
  () => html`
    <div class="step-icon"></div>
    <div class="step-title">${_t('oobe.performance')}</div>
    <div class="step-subtitle">${_t('oobe.performanceDesc')}</div>
    <div class="setting-row">
      <div class="setting-row-label">${_t('settings.frameRateMode')}</div>
      <div class="sp-option-group" id="frameRateModeGroup" data-active="${state.frameRateMode}">
        ${['low', 'adaptive', 'high'].map(v => html`
          <button class="sp-option-btn${state.frameRateMode === v ? ' sp-active' : ''}" type="button" data-value="${v}" aria-pressed="${state.frameRateMode === v ? 'true' : 'false'}">
            ${_t('settings.frameRate' + v.charAt(0).toUpperCase() + v.slice(1))}<span class="sp-check" aria-hidden="true">${state.frameRateMode === v ? '✓' : ''}</span>
          </button>
        `).join('')}
      </div>
    </div>
    <!-- 与上面帧率模式、下面笔效同构：普通 .setting-row（label 左、选项组右）。
         此前这一行带 inline 的竖排 + 拉伸覆盖，是为下方那行说明文字准备的；
         说明移除后，拉伸会把 inline-grid 的选项组撑满整行 520px，
         三等分之后每个按钮宽到约 170px 去装两三个字。 -->
    <div class="setting-row">
      <div class="setting-row-label">${_t('settings.renderPerfTier')}</div>
      <div class="sp-option-group" id="renderPerfTierGroupOobe" data-active="${state.renderPerfTier}">
        ${['low', 'balanced', 'high'].map(v => html`
          <button class="sp-option-btn${state.renderPerfTier === v ? ' sp-active' : ''}" type="button" data-value="${v}" aria-pressed="${state.renderPerfTier === v ? 'true' : 'false'}">
            ${_t('settings.renderPerfTier' + v.charAt(0).toUpperCase() + v.slice(1))}<span class="sp-check" aria-hidden="true">${state.renderPerfTier === v ? '✓' : ''}</span>
          </button>
        `).join('')}
      </div>
    </div>
  `,
  // 4 — Drawing
  () => html`
    <div class="step-icon"></div>
    <div class="step-title">${_t('oobe.drawingSettings')}</div>
    <div class="step-subtitle">${_t('oobe.drawingSettingsDesc')}</div>
    <div class="toggle-row">
      <div>
        <div class="toggle-label" id="dynamicDprLabel">${_t('settings.dynamicResolution')}</div>
        <div class="toggle-desc" id="dynamicDprHint">${_t('settings.dynamicResolutionHint')}</div>
      </div>
      <label class="toggle-switch">
        <input type="checkbox" class="toggle-input" switch id="dynamicDprToggle" aria-labelledby="dynamicDprLabel" aria-describedby="dynamicDprHint" ${state.dynamicDprEnabled ? 'checked' : ''}>
        <span class="toggle-slider"></span>
      </label>
    </div>
    <div class="toggle-row">
      <div>
        <div class="toggle-label" id="blackboardEnabledLabel">${_t('settings.blackboardEnabled')}</div>
        <div class="toggle-desc" id="blackboardEnabledHint">${_t('settings.blackboardEnabledHint')}</div>
      </div>
      <label class="toggle-switch">
        <input type="checkbox" class="toggle-input" switch id="blackboardEnabledToggle" aria-labelledby="blackboardEnabledLabel" aria-describedby="blackboardEnabledHint" ${state.blackboardEnabled ? 'checked' : ''}>
        <span class="toggle-slider"></span>
      </label>
    </div>
    <div class="divider"></div>
    <div class="setting-row">
      <div class="setting-row-label">${_t('settings.penEffect')}</div>
      <div class="sp-option-group" id="penEffectGroup" data-active="${state.penEffectMode}">
        ${['off', 'limited', 'full'].map(v => html`
          <button class="sp-option-btn${state.penEffectMode === v ? ' sp-active' : ''}" type="button" data-value="${v}" aria-pressed="${state.penEffectMode === v ? 'true' : 'false'}">
            ${_t('settings.penEffect' + v.charAt(0).toUpperCase() + v.slice(1))}<span class="sp-check" aria-hidden="true">${state.penEffectMode === v ? '✓' : ''}</span>
          </button>
        `).join('')}
      </div>
    </div>
  `,
  // 5 — Default Apps
  () => html`
    <div class="step-icon"></div>
    <div class="step-title">${_t('oobe.defaultApps')}</div>
    <div class="step-subtitle">${_t('oobe.defaultAppsDesc')}</div>
    <div class="default-apps">
      <div class="app-row">
        <span class="app-row-icon"></span>
        <div class="app-row-info">
          <div class="app-row-name">PDF</div>
          <div class="app-row-desc">${_t('settings.pdfDefaultOpen')}</div>
        </div>
        <span id="pdfDefaultStatus" class="app-status"></span>
        <button class="btn btn-ghost" id="btnSetPdf" type="button">${_t('settings.setDefault')}</button>
      </div>
      <div class="app-row">
        <span class="app-row-icon"></span>
        <div class="app-row-info">
          <div class="app-row-name">Word</div>
          <div class="app-row-desc">${_t('settings.wordDefaultOpen')}</div>
        </div>
        <span id="wordDefaultStatus" class="app-status"></span>
        <button class="btn btn-ghost" id="btnSetWord" type="button">${_t('settings.setDefault')}</button>
      </div>
    </div>
    <div class="divider"></div>
    <div class="toggle-row">
      <div>
        <div class="toggle-label" id="restoreLastDocLabel">${_t('settings.restoreLastDoc')}</div>
        <div class="toggle-desc" id="restoreLastDocHint">${_t('settings.restoreLastDocHint')}</div>
      </div>
      <label class="toggle-switch">
        <input type="checkbox" class="toggle-input" switch id="restoreLastDocToggle" aria-labelledby="restoreLastDocLabel" aria-describedby="restoreLastDocHint" ${state.restoreLastDoc ? 'checked' : ''}>
        <span class="toggle-slider"></span>
      </label>
    </div>
  `,
  // 6 — Check Update
  () => html`
    <div class="step-icon"></div>
    <div class="step-title">${_t('oobe.checkUpdate')}</div>
    <div class="step-subtitle">${_t('oobe.checkUpdateDesc')}</div>
    <div class="update-banner" id="updateBanner" style="display:none"></div>
    <div class="release-notes" id="updateNotes" style="display:none"></div>
    <div class="update-actions" id="updateActions">
      <button class="btn btn-primary" id="btnUpdateDownload" type="button" style="display:none">${_t('oobe.updateNow')}</button>
      <button class="btn btn-ghost" id="btnUpdateSkip" type="button" style="display:none">${_t('oobe.updateLater')}</button>
    </div>
    <div class="update-progress" id="updateProgress" style="display:none">
      <div class="progress-bar"><div class="progress-fill" id="updateProgressBar"></div></div>
      <div class="progress-label" id="updateProgressText">0%</div>
    </div>
    <div id="updateStatus">
      <div class="spinner"></div>
      <div class="update-text">${_t('oobe.checkingUpdate')}</div>
    </div>
    <div class="update-skip-row">
      <button class="btn btn-ghost" id="btnUpdateSkipCheck" type="button">${_t('oobe.updateSkipCheck')}</button>
    </div>
  `,
  // 7 — Title Bar
  () => html`
    <div class="step-icon"></div>
    <div class="step-title">${_t('oobe.titleBar')}</div>
    <div class="step-subtitle">${_t('oobe.titleBarDesc')}</div>
    <div class="toggle-row">
      <div>
        <div class="toggle-label" id="macosTitleBarLabel">${_t('settings.macosTitleBar')}</div>
        <div class="toggle-desc" id="macosTitleBarHint">${_t('settings.macosTitleBarHint')}</div>
      </div>
      <label class="toggle-switch">
        <input type="checkbox" class="toggle-input" switch id="macosTitleBarToggle" aria-labelledby="macosTitleBarLabel" aria-describedby="macosTitleBarHint" ${state.macosTitleBar ? 'checked' : ''}>
        <span class="toggle-slider"></span>
      </label>
    </div>
  `,
  // 8 — Toolbar Text
  () => html`
    <div class="step-icon"></div>
    <div class="step-title">${_t('oobe.toolbarText')}</div>
    <div class="step-subtitle">${_t('oobe.toolbarTextDesc')}</div>
    <div class="toggle-row">
      <div>
        <div class="toggle-label" id="toolbarTextLabel">${_t('settings.toolbarText')}</div>
        <div class="toggle-desc" id="toolbarTextHint">${_t('settings.toolbarTextHint')}</div>
      </div>
      <label class="toggle-switch">
        <input type="checkbox" class="toggle-input" switch id="toolbarTextToggle" aria-labelledby="toolbarTextLabel" aria-describedby="toolbarTextHint" ${state.showToolbarText ? 'checked' : ''}>
        <span class="toggle-slider"></span>
      </label>
    </div>
  `,
  // 9 — Complete
  () => html`
    <div class="checkmark"></div>
    <div class="step-title">${_t('oobe.setupComplete')}</div>
    <div class="step-subtitle">${_t('oobe.configSaved')}</div>
    <div style="margin-top:16px">
      <button class="btn btn-success" id="btnFinishStep" type="button">${_t('oobe.restartApp')}</button>
    </div>
  `,
  // 10 — Installing
  () => html`
    <div class="installing-view">
      <div class="spinner"></div>
      <div class="installing-text" id="installingText">${_t('oobe.saving')}</div>
    </div>
  `,
]

// ==================== Step Setup Functions ====================
function setupLanguage() {
  const select = document.getElementById('languageSelect');
  if (!select) return;
  select.addEventListener('change', async () => {
    const locale = select.value;
    if (window.i18n && locale !== state.language) {
      state.language = locale;
      const scrollTop = select.scrollTop;
      await window.i18n.load_messages(locale);
      window.i18n.render_page_texts();
      localStorage.setItem('language', locale);
      document.documentElement.lang = locale;
      renderStepContent(STEP.language);
      const newSelect = document.getElementById('languageSelect');
      if (newSelect) {
        newSelect.value = locale;
        newSelect.scrollTop = scrollTop;
      }
    }
  });
}

/**
 * 外观步：深浅色卡组 + 强调色色块。两者都做**即时预览** —— OOBE 与主窗口共用
 * 同一份 theme.css，data-mode / data-accent 一改就变，用户点完就能看到结果，
 * 不必等「重启后生效」。
 */
function setupAppearance() {
  const panel = document.querySelector('[data-step="1"]');
  if (!panel) return;

  // 深浅色：radio change
  const modeGrid = panel.querySelector('#modeChoices');
  if (modeGrid) {
    modeGrid.addEventListener('change', (e) => {
      const radio = e.target.closest('input[name="themeMode"]');
      if (!radio || !radio.checked) return;
      const card = radio.closest('.card');
      $$('.card', modeGrid).forEach(c => c.classList.remove('selected'));
      if (card) card.classList.add('selected');
      const mode = radio.value;
      if (!['light', 'dark', 'system'].includes(mode)) return;
      state.themeMode = mode;
      window.ThemeManager?.theme_apply_settings?.({ themeMode: mode });
    });
  }

  // 强调色：按钮 click
  const swatches = panel.querySelectorAll('.oobe-accent-swatch');
  swatches.forEach((sw) => {
    sw.addEventListener('click', () => {
      const key = sw.dataset.value;
      if (!key) return;
      state.themeAccent = key;
      swatches.forEach((s) => {
        const on = s === sw;
        s.classList.toggle('selected', on);
        s.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      window.ThemeManager?.theme_apply_settings?.({ themeAccent: key });
    });
  });
}

function setupTitleBar() {
  // 标题栏样式开关独占一步。不做即时预览 —— OOBE 窗口本身无边框
  // （960x540 no decorations），没有标题栏可供预览。
  document.getElementById('macosTitleBarToggle')?.addEventListener('change', (e) => {
    state.macosTitleBar = e.target.checked;
  });
}

function setupToolbarText() {
  // 同样不做即时预览：OOBE 窗口没有主工具栏。init.js 会在下次启动时应用
  // （theme_set_user_toolbar_text）。
  document.getElementById('toolbarTextToggle')?.addEventListener('change', (e) => {
    state.showToolbarText = e.target.checked;
  });
}

function setupImportConfig() {
  document.getElementById('importConfigBtn')?.addEventListener('click', importConfig);
}

/**
 * 选项组的「选中」一次写全三处：视觉类、无障碍状态、以及非颜色的 ✓ 记号。
 * 只翻 .sp-active 会让色弱用户看不出当前档位，aria-pressed 也不会跟随。
 */
function _setSpActive(group, value) {
  group.querySelectorAll('.sp-option-btn').forEach((btn) => {
    const on = btn.dataset.value === value;
    btn.classList.toggle('sp-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    const check = btn.querySelector('.sp-check');
    if (check) check.textContent = on ? '✓' : '';
  });
}

function setupPerformance() {
  const frGroup = document.getElementById('frameRateModeGroup');
  if (frGroup) {
    frGroup.dataset.active = state.frameRateMode;
    _setSpActive(frGroup, state.frameRateMode);
    frGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.sp-option-btn');
      if (!btn) return;
      const mode = btn.dataset.value;
      state.frameRateMode = mode;
      frGroup.dataset.active = mode;
      _setSpActive(frGroup, mode);
    });
  }

  // 渲染档位：自动预选 + 可手改
  const tierGroup = document.getElementById('renderPerfTierGroupOobe');
  if (tierGroup) {
    const setTier = (tier) => {
      state.renderPerfTier = tier;
      tierGroup.dataset.active = tier;
      _setSpActive(tierGroup, tier);
    };
    tierGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.sp-option-btn');
      if (!btn) return;
      _tierPickedByUser = true;
      setTier(btn.dataset.value);
    });

    // 先渲染 UI（默认 balanced），探测回来后若用户还没动过就换成自动结果
    setTier(state.renderPerfTier);
    _probeDevice().then((dev) => {
      if (_tierPickedByUser) return;    // 用户已选 → 不覆盖
      // 读不到硬件信息就保持默认 balanced：_autoPerfTier 对空输入同样返回
      // balanced，绝不能静默降到 low（守在 verify/perf-tier-scoring.mjs）
      if (!dev) return;
      setTier(_autoPerfTier(dev));
      console.log('[OOBE] 硬件探测 → 渲染档位', dev, '→', state.renderPerfTier);
    });
  }
}

function setupDrawing() {
  const penGroup = document.getElementById('penEffectGroup');
  if (penGroup) {
    penGroup.dataset.active = state.penEffectMode;
    _setSpActive(penGroup, state.penEffectMode);
    penGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.sp-option-btn');
      if (!btn) return;
      const mode = btn.dataset.value;
      state.penEffectMode = mode;
      penGroup.dataset.active = mode;
      _setSpActive(penGroup, mode);
    });
  }
  document.getElementById('dynamicDprToggle')?.addEventListener('change', (e) => {
    state.dynamicDprEnabled = e.target.checked;
  });
  document.getElementById('blackboardEnabledToggle')?.addEventListener('change', (e) => {
    state.blackboardEnabled = e.target.checked;
  });
}

function setupDefaultApps() {
  checkAssociation('pdf', 'pdfDefaultStatus');
  checkAssociation('word', 'wordDefaultStatus');

  document.getElementById('btnSetPdf')?.addEventListener('click', async () => {
    if (!invoke) return;
    try {
      await invoke('filetype_set_icons');
      checkAssociation('pdf', 'pdfDefaultStatus');
    } catch (_) {}
  });

  document.getElementById('btnSetWord')?.addEventListener('click', async () => {
    if (!invoke) return;
    try {
      await invoke('filetype_set_icons');
      checkAssociation('word', 'wordDefaultStatus');
    } catch (_) {}
  });
}

async function checkAssociation(ext, statusElId) {
  const statusEl = document.getElementById(statusElId);
  if (!statusEl || !invoke) return;
  try {
    const cmd = ext === 'pdf' ? 'filetype_validate_pdf_default' : 'filetype_validate_word_default';
    const ok = await invoke(cmd);
    statusEl.innerHTML = ok ? ICONS.checkmarkCircle : ICONS.dismiss;
    statusEl.className = 'app-status ' + (ok ? 'associated' : 'not-associated');
  } catch (_) {
    statusEl.innerHTML = ICONS.dismiss;
    statusEl.className = 'app-status not-associated';
  }
}

function setupComplete() {
  document.getElementById('btnFinishStep')?.addEventListener('click', () => doTransition(STEP.installing));
}

async function setupInstalling() {
  try {
    await performFinalSave();
    if (_downloadFilePath) {
      // 统一走 installDownload：内部按哨兵分流 updater / 旧完整安装包路径
      await installDownload(_downloadFilePath);
    } else {
      await invoke('oobe_submit_complete');
    }
    // 注意：这里**不要**起遥测。OOBE 完成后紧接着就是 oobe_submit_complete →
    // app_restart，本进程连同它的定时器一起没了，第一次心跳必然发不出去。
    // 统计由主窗口重启后的 init.js 负责起（那里 oobe_check_active 已为 false）。
  } catch (err) {
    console.error('Setup failed:', err);
    if (_downloadFilePath) {
      doTransition(STEP.checkUpdate);
    } else {
      doTransition(STEP.complete);
    }
  }
}

async function setupCheckUpdate() {
  const statusEl = document.getElementById('updateStatus');

  // 「跳过检查」与 btnUpdateSkip（稍后再说）是两件事：后者只在**发现新版本**后出现，
  // 而无网/接口挂掉时走的是失败分支，那时页面上一个按钮都没有 —— OOBE 第 6/7/8 步
  // 又都隐藏了导航栏（renderNav），用户只能干等 2s 自动前进或等网络恢复。
  // 所以这里给它一个常驻的独立出口。
  document.getElementById('btnUpdateSkipCheck')
    ?.addEventListener('click', skipUpdateCheck);

  if (state.updateSkipRequested) return;   // 已跳过，别再把界面拉回检查态
  if (state.updateChecked) {
    showUpdateResult(state.updateResult);
  } else {
    if (statusEl) statusEl.innerHTML = `<div class="spinner"></div><div class="update-text">${_t('oobe.checkingUpdate')}</div>`;
    _checkForUpdate();
  }
}

/**
 * 跳过更新检查，直落完成页。
 *
 * 检查是 fire-and-forget（Tauri invoke 没有 abort），所以不能靠取消请求来「停止检查」——
 * 只能记一个标记，让它在途结果回来时闭嘴；否则用户已经翻到完成页了，
 * 一个迟到的 banner 又会被画回第 6 步的面板上。
 */
function skipUpdateCheck() {
  if (state.updateSkipRequested) return;
  state.updateSkipRequested = true;
  // 两个分支各自挂了一个自动前进定时器（失败 2s / 已最新 1.2s），都要作废，
  // 否则用户点了跳过后还会被它再推一次（幂等但会闪一下）。
  if (_updateTimeout) {
    clearTimeout(_updateTimeout);
    _updateTimeout = null;
  }
  const btn = document.getElementById('btnUpdateSkipCheck');
  if (btn) btn.disabled = true;
  doTransition(STEP.titleBar, 'forward');
}

// ==================== Release notes sanitizing ====================
// 分发 API 返回的 release_notes 是不可信远程内容。renderMarkdownSimple 虽然转义了
// 文本，但产出的 HTML 仍必须过白名单才能进 DOM —— 绝不把它的返回值直接塞进 innerHTML。
// Sanitizer API 的元素名按规范是小写：大写名**不参与匹配**，原生 setHTML 会
// 把整棵更新日志剥成空壳（正文消失、面板看起来就是「加载失败」）。
// 本地 DOMParser 兜底仍按 tagName.toUpperCase() 比对，保留大写集合。
const RELEASE_NOTES_ELEMENTS = ['h3', 'h4', 'p', 'ul', 'ol', 'li', 'strong', 'code', 'a', 'br', 'em'];
const RELEASE_NOTES_ELEMENTS_UPPER = RELEASE_NOTES_ELEMENTS.map(t => t.toUpperCase());
const RELEASE_NOTES_ATTRS = ['href', 'title', 'target', 'rel', 'class'];

/**
 * 收敛到白名单，返回可安全赋给 innerHTML 的字符串。
 * 优先浏览器原生 Sanitizer（在游离节点上跑），其次 DOMPurify，最后 DOMParser 手工过滤。
 * 任何一档抛错都继续往下走，绝不回退成原文。
 */
function sanitize_html(html) {
  const src = typeof html === 'string' ? html : '';
  if (!src) return '';

  if (typeof Sanitizer !== 'undefined' && typeof Element !== 'undefined'
      && typeof Element.prototype.setHTML === 'function') {
    try {
      const holder = document.createElement('div');
      holder.setHTML(src, {
        sanitizer: new Sanitizer({
          elements: RELEASE_NOTES_ELEMENTS,
          attributes: RELEASE_NOTES_ATTRS,
        }),
      });
      return holder.innerHTML;
    } catch (_) { /* 实现不支持该配置，走下一档 */ }
  }

  if (typeof window !== 'undefined' && window.DOMPurify?.sanitize) {
    try {
      return window.DOMPurify.sanitize(src, {
        ALLOWED_TAGS: RELEASE_NOTES_ELEMENTS.map(t => t.toLowerCase()),
        ALLOWED_ATTR: RELEASE_NOTES_ATTRS,
      });
    } catch (_) { /* 同上 */ }
  }

  try {
    const allowed = new Set(RELEASE_NOTES_ELEMENTS_UPPER);
    const attrs = new Set(RELEASE_NOTES_ATTRS);
    // 这些标签即使拆掉也绝不能留下其文本内容
    const dropTree = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'TEMPLATE']);
    const parsed = new DOMParser().parseFromString(src, 'text/html');
    const out = document.createElement('div');
    const copy = (from, to) => {
      for (const node of Array.from(from.childNodes)) {
        if (node.nodeType === 3) {
          to.appendChild(document.createTextNode(node.nodeValue || ''));
          continue;
        }
        if (node.nodeType !== 1) continue;
        const tag = node.nodeName.toUpperCase();
        if (dropTree.has(tag)) continue;
        if (!allowed.has(tag)) { copy(node, to); continue; }  // 拆掉未知标签，保留文字
        const safe = document.createElement(tag);
        for (const attr of Array.from(node.attributes)) {
          const name = attr.name.toLowerCase();
          if (name.startsWith('on') || !attrs.has(name)) continue;
          if (name === 'href') {
            // 先去掉控制字符，避免 `java\nscript:` 之类绕过协议判断
            const url = attr.value.trim().replace(/[\u0000-\u001F\u007F]/g, '');
            if (!/^(https?:\/\/|mailto:|#|\/(?!\/))/i.test(url)) continue;
            safe.setAttribute('href', url);
          } else if (name === 'class') {
            // 渲染器只用到 changelog-empty，其余类名不照单全收
            const keep = attr.value.split(/\s+/).filter(c => c === 'changelog-empty');
            if (keep.length) safe.setAttribute('class', keep.join(' '));
          } else if (name === 'target') {
            if (attr.value === '_blank') safe.setAttribute('target', '_blank');
          } else {
            safe.setAttribute(name, attr.value);
          }
        }
        copy(node, safe);
        to.appendChild(safe);
      }
    };
    copy(parsed.body, out);
    return out.innerHTML;
  } catch (_) {
    // 最后一层：整段按文本显示，宁可没格式也不执行远程内容
    const text = document.createElement('div');
    text.textContent = src;
    return text.innerHTML;
  }
}

/** 落地时优先用原生 setHTML(sanitizer)，不支持才退回 innerHTML = 已净化字符串。 */
function setSanitizedHTML(target, html) {
  if (typeof target.setHTML === 'function' && typeof Sanitizer !== 'undefined') {
    try {
      target.setHTML(html, {
        sanitizer: new Sanitizer({
          elements: RELEASE_NOTES_ELEMENTS,
          attributes: RELEASE_NOTES_ATTRS,
        }),
      });
      return;
    } catch (_) { /* 落到 innerHTML + sanitize_html */ }
  }
  target.innerHTML = sanitize_html(html);
}

async function showUpdateResult(result) {
  if (state.updateSkipRequested) return;   // 用户已跳过，别把结果画回上一个面板
  const statusEl = document.getElementById('updateStatus');
  const bannerEl = document.getElementById('updateBanner');
  const downloadBtn = document.getElementById('btnUpdateDownload');
  const skipBtn = document.getElementById('btnUpdateSkip');
  // 有新版本时「跳过检查」撤掉：此刻 btnUpdateSkip（稍后再说）承担的是同一个出口，
  // 两个都留着只是给同一个决定两个按钮。
  const skipCheckBtn = document.getElementById('btnUpdateSkipCheck');
  if (!bannerEl || !statusEl) return;

  if (!result) {
    bannerEl.className = 'update-banner banner-error';
    bannerEl.textContent = _t('oobe.updateCheckFailed');
    bannerEl.style.display = '';
    statusEl.replaceChildren();
    const notesEl = document.getElementById('updateNotes');
    if (notesEl) notesEl.style.display = 'none';
    _updateTimeout = setTimeout(() => doTransition(STEP.titleBar, 'forward'), 2000);
    return;
  }

  // 该通道没有版本（例如没有领先的预发布版）—— 不是失败，按「已是最新」收场
  if (result.channel_empty) {
    bannerEl.className = 'update-banner banner-latest';
    bannerEl.textContent = _t('oobe.updateUpToDate');
    bannerEl.style.display = '';
    const notesEl0 = document.getElementById('updateNotes');
    if (notesEl0) notesEl0.style.display = 'none';
    await new Promise(r => setTimeout(r, 1200));
    if (state.updateSkipRequested) return;
    doTransition(STEP.titleBar, 'forward');
    return;
  }

  if (result.has_update) {
    statusEl.replaceChildren();
    bannerEl.style.display = 'none';
    const notesEl = document.getElementById('updateNotes');
    if (notesEl) {
      if (result.release_notes) {
        setSanitizedHTML(notesEl, renderMarkdownSimple(result.release_notes));
        notesEl.style.display = '';
      } else {
        notesEl.style.display = 'none';
      }
    }
    if (downloadBtn) downloadBtn.style.display = '';
    if (skipBtn) skipBtn.style.display = '';
    if (skipCheckBtn) skipCheckBtn.style.display = 'none';

    document.getElementById('btnUpdateSkip')?.addEventListener('click', () => doTransition(STEP.titleBar, 'forward'));
    document.getElementById('btnUpdateDownload')?.addEventListener('click', async () => {
      if (!invoke || !result.package) return;

      if (_downloadFilePath) {
        doTransition(STEP.installing);
        return;
      }

      try {
        const progressEl = document.getElementById('updateProgress');
        const progressBar = document.getElementById('updateProgressBar');
        const progressText = document.getElementById('updateProgressText');
        if (downloadBtn) downloadBtn.style.display = 'none';
        if (skipBtn) skipBtn.style.display = 'none';
        if (progressEl) progressEl.style.display = '';
        if (progressBar) progressBar.style.width = '0%';
        if (progressText) progressText.textContent = '0%';

        offProgress();
        await onProgress((p) => {
          if (progressBar) progressBar.style.width = p + '%';
          if (progressText) progressText.textContent = Math.round(p) + '%';
        });

        _downloadFilePath = await startDownload(result);

        offProgress();

        if (progressEl) progressEl.style.display = 'none';
        if (downloadBtn) { downloadBtn.style.display = ''; downloadBtn.disabled = false; downloadBtn.textContent = _t('oobe.installNow') || 'Install Now'; }
        if (skipBtn) skipBtn.style.display = 'none';
      } catch (err) {
        console.error('Download failed:', err);
        if (downloadBtn) { downloadBtn.style.display = ''; downloadBtn.disabled = false; downloadBtn.textContent = _t('oobe.updateNow'); }
        if (skipBtn) skipBtn.style.display = '';
        const progEl = document.getElementById('updateProgress');
        if (progEl) progEl.style.display = 'none';
      }
    });
  } else {
    statusEl.replaceChildren();
    bannerEl.className = 'update-banner banner-latest';
    bannerEl.textContent = _t('oobe.updateUpToDate');
    bannerEl.style.display = '';
    const notesEl = document.getElementById('updateNotes');
    if (notesEl) notesEl.style.display = 'none';
    await new Promise(r => setTimeout(r, 1200));
    // 这 1.2s 不可取消，期间可能已被 skipUpdateCheck 推进去了。
    if (state.updateSkipRequested) return;
    doTransition(STEP.titleBar, 'forward');
  }
}

async function _checkForUpdate() {
  const statusEl = document.getElementById('updateStatus');
  const notesEl = document.getElementById('updateNotes');
  if (notesEl) notesEl.style.display = 'none';

  try {
    // OOBE 永远只查正式版通道：预发布是「主动选择」，不该在首次设置流程里
    // 把用户推到测试版上。要预发布得去设置里显式切换。
    // ⚠️ 不能写 `const { result } = await ...` —— checkForUpdate 直接返回结果
    //    对象，没有外层 result 字段，解构出来恒为 undefined，`if (!result)`
    //    会把每次检查都判成失败。oobe-titlebar.mjs 有对应守卫。
    const result = await checkForUpdate({ channel: 'stable' });
    // 用户可能在检查返回前就点了「跳过检查」——结果作废，不再回填。
    if (state.updateSkipRequested) return;
    state.updateChecked = true;
    state.updateResult = result;
    showUpdateResult(result);
  } catch (err) {
    console.warn('Update check failed:', err);
    if (state.updateSkipRequested) return;
    state.updateChecked = true;
    state.updateResult = null;
    if (statusEl) statusEl.replaceChildren();
    const bannerEl = document.getElementById('updateBanner');
    if (bannerEl) {
      bannerEl.className = 'update-banner banner-error';
      bannerEl.textContent = _t('oobe.updateCheckFailed');
      bannerEl.style.display = '';
    }
    _updateTimeout = setTimeout(() => doTransition(STEP.titleBar, 'forward'), 2000);
  }
}

async function performFinalSave() {
  gatherStepData(state.step);

  const finalSettings = mergeSettings();
  // 复用已缓存的探测结果（_probeDevice 内部有 _deviceInfo/_deviceProbeDone）：
  // 这里原本无条件再跑一次完整 WMI 采集并把结果丢弃， finishing OOBE 前
  // 可能白等数秒。
  await _probeDevice();
  await invoke('settings_save_all', { settings: finalSettings });
}

// ==================== Custom Selects ====================
function setupCustomSelects() {
  function closeOneSelect(s) {
    s.classList.remove('open');
    const opts = document.querySelector('body > .select-options[data-owner="' + s.dataset.selectId + '"]');
    if (opts) {
      opts.style.opacity = '0';
      opts.style.visibility = 'hidden';
      setTimeout(() => {
        if (!s.classList.contains('open')) {
          s.appendChild(opts);
          opts.classList.remove('up');
          opts.style.position = '';
          opts.style.left = '';
          opts.style.top = '';
          opts.style.bottom = '';
          opts.style.minWidth = '';
          opts.style.transform = '';
        }
      }, 200);
    }
  }

  function closeAllSelects() {
    $$('.custom-select.open').forEach(s => closeOneSelect(s));
  }

  document.removeEventListener('click', closeAllSelects);
  document.addEventListener('click', closeAllSelects);

  let selectId = 0;
  $$('.custom-select').forEach(select => {
    const selected = select.querySelector('.select-selected');
    if (!selected || select.dataset.selectInitialized) return;
    select.dataset.selectInitialized = 'true';
    const id = 'sel_' + (selectId++);
    select.dataset.selectId = id;
    const opts = select.querySelector('.select-options');
    if (opts) opts.dataset.owner = id;

    selected.addEventListener('click', (e) => {
      e.stopPropagation();
      $$('.custom-select.open').forEach(s => {
        if (s !== select) closeOneSelect(s);
      });
      const isOpen = select.classList.toggle('open');
      if (opts) {
        if (isOpen) {
          const rect = selected.getBoundingClientRect();
          if (opts.parentNode !== document.body) {
            document.body.appendChild(opts);
          }
          opts.style.visibility = 'hidden';
          opts.style.opacity = '1';
          void opts.offsetHeight;
          const spaceBelow = window.innerHeight - rect.bottom;
          const spaceAbove = rect.top;
          const needed = opts.scrollHeight || 180;
          const showUp = select.dataset.selectUp === 'always' || (spaceBelow < needed && spaceAbove > spaceBelow);
          opts.classList.toggle('up', showUp);
          opts.style.position = 'fixed';
          opts.style.left = rect.left + 'px';
          if (showUp) {
            opts.style.top = '';
            opts.style.bottom = (window.innerHeight - rect.top + 4) + 'px';
          } else {
            opts.style.top = (rect.bottom + 4) + 'px';
            opts.style.bottom = '';
          }
          opts.style.minWidth = rect.width + 'px';
          opts.style.opacity = '1';
          opts.style.visibility = 'visible';
          opts.style.transform = 'translateY(0)';
        } else {
          if (opts.parentNode !== select) {
            select.appendChild(opts);
          }
          opts.classList.remove('up');
          opts.style.position = '';
          opts.style.left = '';
          opts.style.top = '';
          opts.style.bottom = '';
          opts.style.minWidth = '';
          opts.style.opacity = '';
          opts.style.visibility = '';
          opts.style.transform = '';
        }
      }
    });

    opts?.addEventListener('click', async (e) => {
      const opt = e.target.closest('.select-option');
      if (!opt) return;
      selected.textContent = opt.textContent;
      $$('.select-option', opts).forEach(o => o.classList.remove('selected'));
      opt.classList.add('selected');
      closeOneSelect(select);
    });
  });
}

function initCustomSelects() {
  setupCustomSelects();
}

document.addEventListener('click', () => {
  $$('.custom-select.open').forEach(s => s.classList.remove('open'));
});

// ==================== Config Import ====================
async function importConfig() {
  try {
    const { open } = window.__TAURI__.dialog;
    const { readTextFile } = window.__TAURI__.fs;

    const filePath = await open({ filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (!filePath) return;

    const jsonStr = await readTextFile(filePath);
    const settings = JSON.parse(jsonStr);

    if (!settings || typeof settings !== 'object' || !settings.language) {
      showImportStatus('error', _t('oobe.importFailed'));
      return;
    }

    state.importedSettings = settings;
    // 导入的旧配置若带渲染档位，沿用它（那是用户在此前的安装里手选/自动落盘的结果），
    // 并锁掉自动探测 —— 重新导入意味着用户想回到那个状态，不该被硬件判定改写。
    if (['low', 'balanced', 'high'].includes(settings.renderPerfTier)) {
      state.renderPerfTier = settings.renderPerfTier;
      _tierPickedByUser = true;
    }
    // 同理接住标题栏样式偏好。mergeSettings 里 OOBE 显式管理的键会**覆盖**导入值，
    // 所以不接进来的话：用户导入 macosTitleBar:false 的旧配置，勾选框仍显示
    // 默认的「开」，保存时又写回 true —— 导入的偏好被静默改掉，且界面上看不出
    // 发生过任何事。
    if (typeof settings.macosTitleBar === 'boolean') {
      state.macosTitleBar = settings.macosTitleBar;
    }
    if (typeof settings.showToolbarText === 'boolean') {
      state.showToolbarText = settings.showToolbarText;
    }
    // 导入后直接跳到「检查更新」，性能/书写/默认应用这几步不会再走，
    // gatherStepData 不会被调用；但 mergeSettings 一律用 state 的默认值写回，
    // 于是导入的这些偏好被静默重置。先把它们接进 state（用户之后再手动
    // 走那几步并改动时，state 自然被覆盖，仍然生效）。
    for (const key of ['penEffectMode', 'dynamicDprEnabled', 'frameRateMode',
                       'blackboardEnabled', 'restoreLastDoc', 'penColors']) {
      if (settings[key] !== undefined) state[key] = settings[key];
    }
    showImportStatus('success', _t('oobe.importSuccess'));
    setTimeout(() => doTransition(STEP.checkUpdate), 800);
  } catch (err) {
    console.error('Import failed:', err);
    showImportStatus('error', _t('oobe.importFailed'));
  }
}

function showImportStatus(type, msg) {
  const el = document.getElementById('importStatus');
  if (!el) return;
  el.textContent = msg;
  el.className = 'import-status ' + type;
}

// ==================== Config Save ====================
function mergeSettings() {
  const base = state.importedSettings ? { ...state.importedSettings } : {
    language: 'zh-CN',
    themeMode: 'light',
    themeAccent: 'blue',
    penColors: PEN_COLORS.map(c => ({ r: c.r, g: c.g, b: c.b })),
  };

  return {
    ...base,
    language: state.language,
    themeMode: state.themeMode,
    themeAccent: state.themeAccent,
    penEffectMode: state.penEffectMode,
    dynamicDprEnabled: state.dynamicDprEnabled,
    frameRateMode: state.frameRateMode,
    blackboardEnabled: state.blackboardEnabled,
    restoreLastDoc: state.restoreLastDoc,
    macosTitleBar: state.macosTitleBar,
    showToolbarText: state.showToolbarText,
    renderPerfTier: ['low', 'balanced', 'high'].includes(state.renderPerfTier)
      ? state.renderPerfTier : 'balanced',
    penColors: PEN_COLORS,
    oobeCompleted: true,
  };
}

// ==================== Init ====================
/** input[switch] 在老 WebView 里没有原生语义，补 role="switch" 让读屏软件认出开关。 */
function applySwitchRoles() {
  if (typeof HTMLInputElement === 'undefined' || 'switch' in HTMLInputElement.prototype) return;
  $$('input.toggle-input[type="checkbox"]').forEach((input) => {
    if (!input.hasAttribute('role')) input.setAttribute('role', 'switch');
  });
}

async function init() {
  if (window.i18n) {
    await window.i18n.init_start();
    // state.language 的初值是 zh-CN，但 i18n 已从设置/localStorage 载入别的
    // 语言：界面是英文，下拉框却显示「简体中文」，完成时还会把 zh-CN 写回去。
    if (window.i18n.current_locale) state.language = window.i18n.current_locale;
  }
  if (window.ThemeManager) {
    // 旧 init() 读的是已删除的 theme 键；现在外观直接来自全量 settings。
    window.ThemeManager.theme_apply_settings(state);
  }

  render();

  document.getElementById('closeBtn')?.addEventListener('click', async () => {
    if (invoke) await invoke('app_submit_exit');
  });
}

init();
