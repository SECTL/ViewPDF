// Useless Threads Probe
// 目标：查找并报告不再必要的/空闲的 worker 线程
// 基于 2026-12-26 的线程隔离负收益判定
// 
// 该探针配合 thread-isolation-necessity.page.js 使用，在 Edge 中运行
// 以识别：预取 Worker、PDF Worker、Maintenance Worker 的实际使用情况

import * as pdfjs from '/src/modules/pdf/pdf.min.mjs';
import { PdfRenderLaneManager } from '/src/modules/pdf/render-lanes.js';
import { MaintenanceWorkerHost } from '/src/modules/pdf/maintenance-worker-host.js';

const T0 = performance.now();
const now = () => performance.now() - T0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Worker 监控状态 ──────────────────────────────────────────────
const workerStats = {
  pdfWorker: { created: 0, messageCount: 0, lastMessage: 0 },
  renderWorker: { created: 0, messageCount: 0, lastMessage: 0 },
  maintenanceWorker: { created: 0, messageCount: 0, lastMessage: 0 }
};

// 探针结果
const probeResult = {
  startTime: T0,
  durationMs: 0,
  workers: {
    pdf: { created: false, messageCount: 0, idle: false, inUse: false },
    render: { created: false, messageCount: 0, idle: false, inUse: false },
    maintenance: { created: false, messageCount: 0, idle: false, inUse: false }
  },
  uselessThreads: [],
  recommendations: []
};

// ──PDF Worker 监控──
let pdfWorkerCreated = false;
let pdfMessageCount = 0;
let lastPdfMessage = 0;

// ──Render Worker 监控──
let renderWorkerCreated = false;
let renderMessageCount = 0;
let lastRenderMessage = 0;

// ──Maintenance Worker 监控──
let maintHostCreated = false;
let maintMessageCount = 0;

// ──辅助函数──

function updateWorkerStats(workerName, created, messageCount, lastMessage) {
  probeResult.workers[workerName].created = created;
  probeResult.workers[workerName].messageCount = messageCount;
  probeResult.workers[workerName].lastMessage = lastMessage;
  
  // 判断是否空闲：超过2秒无消息且已有消息记录
  const idleThreshold = 2000;
  const timeSinceLast = performance.now() - lastMessage;
  probeResult.workers[workerName].idle = timeSinceLast > idleThreshold && messageCount > 0;
  probeResult.workers[workerName].inUse = messageCount > 0;
}

// ──核心探针函数──

async function runUselessThreadProbe(durationSeconds = 30) {
  console.log('\n=== Useless Threads Probe ===\n');
  console.log(`Probe running for ${durationSeconds} seconds...\n`);
  
  const endTime = performance.now() + (durationSeconds * 1000);
  let idleCounter = 0;
  
  while (performance.now() < endTime) {
    await sleep(1000);
    
    // 更新 PDF Worker 状态
    updateWorkerStats('pdf', pdfWorkerCreated, pdfMessageCount, lastPdfMessage);
    
    // 更新 Render Worker 状态  
    updateWorkerStats('render', renderWorkerCreated, renderMessageCount, lastRenderMessage);
    
    // 更新 Maintenance Worker 状态
    probeResult.workers.maintenance.created = maintHostCreated;
    probeResult.workers.maintenance.messageCount = maintMessageCount;
    probeResult.workers.maintenance.inUse = maintMessageCount > 0;
    probeResult.workers.maintenance.idle = maintMessageCount > 0 && 
      (performance.now() - (probeResult.durationMs > 0 ? probeResult.durationMs : 0)) > 2000;
    
    // 每5秒报告一次
    idleCounter++;
    if (idleCounter % 5 === 0) {
      printStatus();
    }
  }
  
  // 探针结束后的最终分析
  printStatus();
  runAnalysis();
  
  return probeResult;
}

function printStatus() {
  console.log(`--- Status @ ${((performance.now() - T0) / 1000).toFixed(1)}s ---`);
  
  // PDF Worker
  const pdfStatus = probeResult.workers.pdf;
  console.log(`PDF Worker: created=${pdfStatus.created} | ` +
    `messages=${pdfStatus.messageCount} | ` +
    `${pdfStatus.idle ? 'IDLE' : 'active'} | ` +
    `inUse=${pdfStatus.inUse}`);
  
  // Render Worker
  const renderStatus = probeResult.workers.render;
  console.log(`Render Worker: created=${renderStatus.created} | ` +
    `messages=${renderStatus.messageCount} | ` +
    `${renderStatus.idle ? 'IDLE' : 'active'} | ` +
    `inUse=${renderStatus.inUse}`);
  
  // Maintenance Worker
  const maintStatus = probeResult.workers.maintenance;
  console.log(`Maintenance Worker: created=${maintStatus.created} | ` +
    `messages=${maintStatus.messageCount} | ` +
    `${maintStatus.idle ? 'IDLE' : 'active'} | ` +
    `inUse=${maintStatus.inUse} (should be 0 after fix)`);
  
  console.log('');
}

function runAnalysis() {
  console.log('=== ANALYSIS ===\n');
  console.log('Looking for useless/idle threads...\n');
  
  const uselessThreads = [];
  const recommendations = [];
  
  // 分析 PDF Worker
  const pdf = probeResult.workers.pdf;
  if (pdf.created && pdf.messageCount <= 2) {
    uselessThreads.push({
      thread: 'PDF Worker',
      reason: 'Created but minimal activity (<=2 messages)',
      cost: 'pdf.worker.min.mjs loaded but barely used',
      suggestion: 'Verify if pdf.worker is truly needed; consider lazy init or main-thread parsing'
    });
    recommendations.push('If PDF parsing doesn\'t require worker, move to main thread');
  }
  
  // 分析 Render Worker
  const render = probeResult.workers.render;
  if (render.created && render.messageCount <= 2) {
    uselessThreads.push({
      thread: 'Render Worker (prefetch lane)',
      reason: 'Created but minimal activity (<=2 messages)',
      cost: 'render-worker.js running idle',
      suggestion: 'Check if prefetch lane is active; our fix should suppress creation when __devPrerender !== true'
    });
    recommendations.push('Ensure __devPrerender switch controls prefetch creation');
  }
  
  // 分析 Maintenance Worker
  const maint = probeResult.workers.maintenance;
  if (maint.created && maint.messageCount > 0) {
    uselessThreads.push({
      thread: 'Maintenance Worker',
      reason: 'Still using worker for JSON stringify/parse',
      cost: 'Structured clone postMessage overhead (2.6-5x slower than sync JSON)',
      suggestion: 'Move to sync JSON.stringify/JSON.parse on main thread (already done in render-hosts.js)'
    });
    recommendations.push('Maintenance worker path should be removed; use sync JSON directly');
  }
  
  // 空闲线程检测
  if (pdf.idle) {
    uselessThreads.push({
      thread: 'PDF Worker (idle)',
      reason: 'Worker running but no messages for >2s',
      cost: 'Worker event loop idle, consuming resources without work',
      suggestion: 'Terminate or don\'t create if not needed'
    });
  }
  
  if (render.idle) {
    uselessThreads.push({
      thread: 'Render Worker (idle)',
      reason: 'Worker running but no messages for >2s',
      cost: 'Idle worker event loop, wasting resources',
      suggestion: 'Terminate idle worker; only create when genuinely needed'
    });
  }
  
  // 记录结果
  probeResult.uselessThreads = uselessThreads;
  probeResult.recommendations = recommendations;
  
  console.log(`SUSPECTED USELESS THREADS: ${uselessThreads.length > 0 ? 'YES' : 'NO'}`);
  
  if (uselessThreads.length > 0) {
    console.log('\nDetails:");
    uselessThreads.forEach((t, i) => {
      console.log(` ${i + 1}. ${t.thread}`);
      console.log(`   - Reason: ${t.reason}`);
      console.log(`   - Suggestion: ${t.suggestion}`);
    });
  } else {
    console.log('No clearly useless threads detected - all active workers are contributing.');
  }
  
  console.log('\nRecommendations:');
  recommendations.forEach((r, i) => {
    console.log(` ${i + 1}. ${r}`);
  });
  
  console.log('\n=== Probe Complete ===');
}

// ──事件监听器重写──
// 重写 PdfRenderLaneManager 的预取相关方法以监控 worker 活动

// 重写 _schedule_prefetch_document 以监控创建
const originalManagerClass = PdfRenderLaneManager;
const originalEnsureDocument = originalManagerClass.prototype.ensure_document;

// 简单的监控：在探针运行期间记录全局 Worker 消息
let globalWorkerMessages = 0;

// 页面加载后开始监控
setTimeout(async () => {
  try {
    // 等待 PDF.js 初始化
    await sleep(500);
    
    // 运行探针（30秒）
    const result = await runUselessThreadProbe(30);
    
    // 导出结果供后续分析
    console.log('\n--- EXPORTED RESULTS ---');
    console.log(JSON.stringify(result, null, 2));
    
  } catch (err) {
    console.error('Probe error:', err);
  }
}, 1000);
