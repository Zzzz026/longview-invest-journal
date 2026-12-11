/* ==========================================================================
   长线手记 · 主应用控制器 (scripts/app.js)
   融合《自用投资平台 · 设计规范 v1》与五色红绿灯 / 卫星个股护栏 / 双池美债策略
   ========================================================================== */

import {
  formatMoney,
  formatPct,
  formatQty,
  computePortfolioSummary,
  evaluateTrafficLight
} from './finance.js';
import { parseSchwabCsvPreview } from './csv-parser.js';
import {
  getLocalDateStr,
  collectLedgerSymbols,
  fetchDailyUsdCny,
  fetchLiveUsMarketData,
  applyLiveMarketToState
} from './market-fx.js';
import {
  loadGistSyncConfig,
  saveGistSyncConfig,
  clearGistSyncConfig,
  pushLedgerToGist,
  pullLedgerFromGist
} from './cloud-sync.js';
import {
  renderInvestedVsValueSvg,
  renderHoldingPriceSvg,
  renderMonthlyIncomeBarsSvg
} from './charts.js';

const STORAGE_STATE_KEY = 'longview_private_ledger_v1';
const STORAGE_PREFS_KEY = 'longview_ui_prefs_v1';

const ui = {
  tab: 'overview',          // 'overview' | 'detail' | 'income' | 'import' | 'sandbox'
  selectedSymbol: 'MSFT',
  currency: 'USD',          // 'USD' | 'CNY'
  mode: 'light',            // 'light' | 'dark'
  accent: 'pine',           // 'pine' | 'celadon' | 'slate'
  liveHoldingsQuotes: false,
  showHomeChart: false,     // 默认隐藏首页趋势图（遵从用户偏好）
  showRuleTable: false,
  chartRange: 'ALL',
  fxInfo: { rate: 7.20, asOf: '01-15', source: '示例基准' },
  liveSync: { status: 'idle', time: '', source: '', includesHoldings: false },
  csvPreview: null,
  csvError: null,
  backupStatus: '',
  gistSync: { busy: false, status: '', tone: 'muted' },
  sandbox: {
    years: 5,
    monthlyUsd: 450,
    annualBonusUsd: 1500,
    coreCagr: 10,
    satCagr: 14,
    tbillYield: 4.1
  }
};

let baseServerState = null;
let appState = null;

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (p.currency === 'USD' || p.currency === 'CNY') ui.currency = p.currency;
      if (p.mode === 'light' || p.mode === 'dark') ui.mode = p.mode;
      if (['pine', 'celadon', 'slate'].includes(p.accent)) ui.accent = p.accent;
      ui.liveHoldingsQuotes = p.allowHoldingSymbolRequests === true;
    }
  } catch (_) {}
  applyThemeAttributes();
}

function savePrefs() {
  try {
    localStorage.setItem(STORAGE_PREFS_KEY, JSON.stringify({
      currency: ui.currency,
      mode: ui.mode,
      accent: ui.accent,
      allowHoldingSymbolRequests: ui.liveHoldingsQuotes
    }));
  } catch (_) {}
}

function applyThemeAttributes() {
  document.documentElement.setAttribute('data-mode', ui.mode);
  document.documentElement.setAttribute('data-accent', ui.accent);
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_STATE_KEY, JSON.stringify(appState));
  } catch (_) {}
}

async function loadInitialState() {
  let serverJson = window.__INLINE_PORTFOLIO_DATA__ || null;
  if (!serverJson) {
    const res = await fetch('./portfolio.json', { cache: 'no-cache' });
    serverJson = await res.json();
  }
  baseServerState = JSON.parse(JSON.stringify(serverJson));

  let local = null;
  try {
    const raw = localStorage.getItem(STORAGE_STATE_KEY);
    if (raw) local = JSON.parse(raw);
  } catch (_) {}

  // A new bundled template must not replace a ledger that was imported here.
  if (local) {
    appState = local;
  } else {
    appState = JSON.parse(JSON.stringify(serverJson));
    saveState();
  }
}

function prepareBackup(json) {
  const backup = JSON.parse(json);
  const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const listKeys = ['capitalFlows', 'cashBalances', 'transactions', 'tbills', 'dividends', 'historySnapshots'];
  if (!isRecord(backup) || typeof backup.schemaVersion !== 'string' || !isRecord(backup.settings)
      || !isRecord(backup.market) || !isRecord(backup.market.quotes)
      || !listKeys.every(key => Array.isArray(backup[key]) && backup[key].every(isRecord))) {
    throw new Error('文件格式不符，请选择长线手记导出的账本 JSON。');
  }
  const next = {
    ...baseServerState, ...backup,
    settings: {
      ...baseServerState.settings, ...backup.settings,
      coreSatWeightPct: backup.settings.coreSatWeightPct ?? backup.settings.spymNvdaWeightPct ?? 0
    },
    market: { ...baseServerState.market, ...backup.market },
    satelliteHealthCheck: backup.satelliteHealthCheck || backup.nvdaHealthCheck || baseServerState.satelliteHealthCheck
  };
  if (!isRecord(next.settings.targets) || !isRecord(next.monthlyCycle)
      || !Array.isArray(next.monthlyCycle.todos) || !isRecord(next.notes)
      || !isRecord(next.market.sp500) || !Object.values(next.market.quotes).every(isRecord)
      || !next.monthlyCycle.todos.every(isRecord)
      || !['lastUpdated', 'lastCsvImportDate', 'planStartMonth'].every(key => typeof next[key] === 'string')
      || !['asOf', 'fxAsOf'].every(key => typeof next.market[key] === 'string')) {
    throw new Error('账本结尾或设置不完整，请保留原文件并重新导出。');
  }
  computePortfolioSummary(next, ui.fxInfo.rate, getTodayStr());
  return next;
}

function getTodayStr() {
  return getLocalDateStr();
}

function convertDisplay(amountUsd) {
  return ui.currency === 'CNY' ? amountUsd * ui.fxInfo.rate : amountUsd;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ==========================================================================
   视图渲染总入口
   ========================================================================== */
function renderApp() {
  if (!appState) return;
  const todayStr = getTodayStr();
  const summary = computePortfolioSummary(appState, ui.fxInfo.rate, todayStr);
  const signal = evaluateTrafficLight(appState.market?.sp500);

  // 顶部栏状态同步
  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === ui.tab);
  });
  document.querySelectorAll('[data-curr]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.curr === ui.currency);
  });
  document.querySelectorAll('[data-swatch]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.swatch === ui.accent);
  });
  const modeBtn = document.getElementById('btnToggleMode');
  if (modeBtn) modeBtn.textContent = ui.mode === 'light' ? '深色' : '浅色';

  const ledgerSymbols = collectLedgerSymbols(appState);
  const holdingsLiveActive = ui.liveHoldingsQuotes && ledgerSymbols.length > 0;

  const stampEl = document.getElementById('syncStamp');
  if (stampEl) {
    const ls = ui.liveSync;
    const prefix = ls.includesHoldings ? '行情' : '指数';
    if (ls.status === 'ok') {
      stampEl.textContent = `${prefix} ${ls.time} 已更新`;
      stampEl.title = `网页拉取时间：${ls.date} ${ls.time}。数据源：${ls.source}。${ls.delay}`;
    } else if (ls.status === 'partial') {
      stampEl.textContent = `部分拉取 ${ls.time}`;
      stampEl.title = `网页拉取时间：${ls.date} ${ls.time}。缺少：${ls.missing.join('、')}，保留已有报价。${ls.delay}`;
    } else if (ls.status === 'loading') {
      stampEl.textContent = '行情同步中…';
      stampEl.removeAttribute('title');
    } else if (ls.status === 'cache') {
      stampEl.textContent = `离线缓存 ${ls.time}${ls.missing.length ? ' · 部分' : ''}`;
      stampEl.title = `正在使用缓存。缓存拉取时间：${ls.date || '日期未知'} ${ls.time}。${ls.delay}`;
    } else if (ls.status === 'error') {
      stampEl.textContent = `${prefix}离线`;
      stampEl.title = '行情暂不可用，持仓继续使用已有报价或导入快照';
    } else {
      stampEl.textContent = '本机账本';
    }
  }
  const liveBtn = document.getElementById('btnLiveSync');
  if (liveBtn) {
    liveBtn.disabled = ui.liveSync.status === 'loading';
    liveBtn.textContent = ui.liveSync.status === 'loading'
      ? '同步中…'
      : (holdingsLiveActive ? '刷新行情和汇率 ⟳' : '刷新指数和汇率 ⟳');
    liveBtn.title = holdingsLiveActive
      ? `联网拉取本地账本 ${ledgerSymbols.length} 个标的现价、标普 500 与汇率（仅发送代码，不含股数或金额）`
      : '只查标普 500 和汇率；持仓使用导入快照（可在「导入与账本」开启个股自动拉取）';
  }
  const footerQuote = document.getElementById('footerQuoteInfo');
  if (footerQuote) {
    footerQuote.textContent = holdingsLiveActive
      ? '持仓与指数联网更新（仅发本地代码） · 本机账本'
      : '持仓使用导入快照 · 指数和汇率联网更新';
  }

  // 检查是否超过 35 天未导入/更新（规范 5.4）
  const noticeEl = document.getElementById('staleNotice');
  if (noticeEl) {
    const lastDt = new Date((appState.lastCsvImportDate || todayStr) + 'T00:00:00Z');
    const nowDt = new Date(todayStr + 'T00:00:00Z');
    const diffDays = Math.round((nowDt - lastDt) / 86400000);
    if (diffDays > 35) {
      noticeEl.classList.remove('hidden');
      noticeEl.innerHTML = `
        <span>距离上次导入嘉信 CSV 已超过 <strong class="num">${diffDays}</strong> 天，建议完成月度定投后导入最新账单核对。</span>
        <button type="button" class="btn-outline" id="btnJumpImport">前往导入</button>
      `;
    } else {
      noticeEl.classList.add('hidden');
    }
  }

  // 页脚汇率与更新时间（规范第 4 节）
  const footerFx = document.getElementById('footerFxInfo');
  if (footerFx) {
    const fxDate = ui.fxInfo.asOf || '日期未知';
    footerFx.textContent = `汇率 ${ui.fxInfo.rate.toFixed(4)} (${ui.fxInfo.source}) · ${fxDate}`;
  }

  const main = document.getElementById('mainView');
  if (ui.tab === 'overview') {
    main.innerHTML = renderOverviewTab(summary, signal, todayStr);
    bindOverviewEvents(summary);
  } else if (ui.tab === 'detail') {
    main.innerHTML = renderDetailTab(summary);
    bindDetailEvents();
  } else if (ui.tab === 'income') {
    main.innerHTML = renderIncomeTab(summary);
    bindIncomeEvents();
  } else if (ui.tab === 'import') {
    main.innerHTML = renderImportTab(summary);
    bindImportEvents();
  } else if (ui.tab === 'sandbox') {
    main.innerHTML = renderSandboxTab(summary);
    bindSandboxEvents(summary);
  }

  const jumpBtn = document.getElementById('btnJumpImport');
  if (jumpBtn) {
    jumpBtn.addEventListener('click', () => {
      ui.tab = 'import';
      renderApp();
    });
  }
}

/* ==========================================================================
   1. 首页（总览）— 严格遵循《设计规范 v1》5.1 + 默认隐藏趋势图
   ========================================================================== */
function renderOverviewTab(summary, signal, todayStr) {
  const isCny = ui.currency === 'CNY';
  const mvDisp = isCny ? summary.totalValueCny : summary.totalValueUsd;
  const invDisp = isCny ? summary.investedCnyHistorical : summary.investedUsd;
  const retDisp = isCny ? summary.totalReturnCny : summary.totalReturnUsd;
  const retPct = isCny ? summary.totalReturnPctCny : summary.totalReturnPctUsd;
  const retClass = retDisp > 0.005 ? 'gain' : (retDisp < -0.005 ? 'loss' : 'muted');

  const xirrObj = isCny ? summary.xirrCny : summary.xirrUsd;
  let xirrHtml = '—';
  let xirrNote = `定投第 ${summary.monthNumber} 个月`;
  if (xirrObj) {
    if (xirrObj.spanDays < 45) {
      xirrHtml = `<span class="num muted" title="建仓未满45天，短期波动年化放大仅供参考">${formatPct(retPct, 1)}</span>`;
      xirrNote = `定投第 ${summary.monthNumber} 个月 (累计期回报)`;
    } else {
      const cls = xirrObj.ratePct >= 0 ? 'gain' : 'loss';
      xirrHtml = `<span class="num ${cls}">${formatPct(xirrObj.ratePct, 1)}</span>`;
    }
  }

  const cnySplitHtml = isCny
    ? `<div class="metric-sub num">资产贡献 ${formatPct(summary.assetContribPct, 1)} · 汇率贡献 ${formatPct(summary.fxContribPct, 1)}</div>`
    : `<div class="metric-sub num">持仓市值 ${formatMoney(summary.coreUsd + summary.satelliteUsd + summary.cashEtfUsd + summary.tbillValueUsd, 'USD')} · 现金/在途 ${formatMoney(summary.totalCashUsd, 'USD')}</div>`;

  // 单色系深浅分段总览条
  const pCore = summary.allocations[0].actualPct;
  const pSat = summary.allocations[1].actualPct;
  const pCash = summary.allocations[2].actualPct;

  // 定投逾期检测（规范 5.1 #4）
  const cycle = appState.monthlyCycle || {};
  const dueDate = cycle.dueDate || '2026-12-15';
  const overdueDays = !cycle.completed
    ? Math.floor((new Date(todayStr + 'T00:00:00Z') - new Date(dueDate + 'T00:00:00Z')) / 86400000)
    : 0;
  const isOverdue = overdueDays > 0;

  // 组装配置 vs 目标行
  const allocRowsHtml = summary.allocations.map((a, idx) => {
    const barColors = ['var(--accent)', 'var(--accent-mid)', 'var(--accent-soft)'];
    const diffStr = formatPct(a.diffPct, 1);
    const diffCls = a.isWarn ? 'warn-text' : 'muted';
    let extraTag = '';
    if (a.key === 'core' && summary.inTransitUsd > 0) {
      extraTag = `<span class="muted" style="font-size:11.5px;">（在途建仓后 → ${a.projectedPctAfterAch.toFixed(1)}%）</span>`;
    }
    return `
      <div>
        <div class="alloc-row-head">
          <span>${escapeHtml(a.label)} ${extraTag}</span>
          <span class="num">
            <strong>${a.actualPct.toFixed(1)}%</strong>
            <span class="muted"> / 目标 ${a.targetPct}%</span>
            <span class="${diffCls}" style="margin-left:6px;">${diffStr}</span>
          </span>
        </div>
        <div class="alloc-track">
          <div class="alloc-fill" style="width:${Math.min(100, a.actualPct).toFixed(1)}%; background-color:${barColors[idx]};"></div>
          <div class="alloc-target-tick" style="left:${Math.min(99.5, a.targetPct)}%;" title="目标占比 ${a.targetPct}%"></div>
        </div>
      </div>
    `;
  }).join('');

  // 持仓列表（首页严格不显示当日涨跌）
  const holdingRowsHtml = summary.holdings.map(h => {
    const weightPct = summary.totalValueUsd > 0 ? (h.marketValueUsd / summary.totalValueUsd) * 100 : 0;
    const retText = h.returnPct !== null ? formatPct(h.returnPct, 1) : '—';
    const rCls = h.returnPct === null ? 'muted' : (h.returnPct >= 0 ? 'gain' : 'loss');
    const avgPriceStr = h.quantity > 0
      ? `${formatMoney(convertDisplay(h.avgCostUsd), ui.currency)} → ${formatMoney(convertDisplay(h.currentPrice), ui.currency)}`
      : `待建仓 → ${formatMoney(convertDisplay(h.currentPrice), ui.currency)}`;

    let sentinelHtml = '';
    if (h.symbol === 'MSFT' && h.sentinelAddBelow && h.sentinelTrimAbove) {
      const lo = h.sentinelAddBelow;
      const hi = h.sentinelTrimAbove;
      const pos = Math.max(2, Math.min(98, ((h.currentPrice - lo) / (hi - lo)) * 100));
      sentinelHtml = `
        <div class="sentinel-meter num">
          <span>补仓 $${lo}</span>
          <span class="sentinel-rail"><span class="sentinel-dot" style="left:${pos.toFixed(1)}%;"></span></span>
          <span>抽本 $${hi}</span>
        </div>
      `;
    } else if (h.symbol === 'SPY' && summary.inTransitUsd > 0 && h.quantity === 0) {
      sentinelHtml = `<div class="muted" style="font-size:11px; margin-top:2px;">券商在途资金 ${formatMoney(convertDisplay(summary.inTransitUsd), ui.currency)} 到账即买</div>`;
    }

    return `
      <tr class="clickable-row" data-open-sym="${h.symbol}">
        <td>
          <div><strong class="num">${escapeHtml(h.symbol)}</strong> <span class="tag-pill" style="margin-left:5px;">${escapeHtml(h.account)}</span></div>
          ${sentinelHtml}
        </td>
        <td class="align-right num">${formatQty(h.quantity)}</td>
        <td class="align-right num">${avgPriceStr}</td>
        <td class="align-right num">${formatMoney(convertDisplay(h.marketValueUsd), ui.currency)}</td>
        <td class="align-right num ${rCls}">${retText}</td>
        <td class="align-right num">${weightPct.toFixed(1)}%</td>
      </tr>
    `;
  }).join('');

  // 现金/在途附加行
  const cashRowsHtml = (appState.cashBalances || [])
    .filter(c => Number(c.amountUsd) > 0)
    .map(c => {
      const w = summary.totalValueUsd > 0 ? (c.amountUsd / summary.totalValueUsd) * 100 : 0;
      const badgeCls = c.status === 'in_transit' ? 'tag-accent' : '';
      return `
        <tr>
          <td>
            <span class="num">USD 现金</span>
            <span class="tag-pill ${badgeCls}" style="margin-left:5px;">${escapeHtml(c.account)}</span>
            <div class="muted" style="font-size:11px; margin-top:2px;">${escapeHtml(c.label)}</div>
          </td>
          <td class="align-right num">—</td>
          <td class="align-right num muted">1.00 → 1.00</td>
          <td class="align-right num">${formatMoney(convertDisplay(c.amountUsd), ui.currency)}</td>
          <td class="align-right num muted">0.0%</td>
          <td class="align-right num">${w.toFixed(1)}%</td>
        </tr>
      `;
    }).join('');

  // T-bill 模块（双池分离 + 30 天内到期高亮）
  const bPoolProgressPct = Math.min(100, ((summary.tbillValueUsd) / 1000) * 100);
  const tbillRowsHtml = summary.tbills.length > 0
    ? summary.tbills.map(tb => {
        const soon = tb.daysLeft <= 30;
        return `
          <tr class="${soon ? 'expiring-soon' : ''}">
            <td class="num">${escapeHtml(tb.cusip)}</td>
            <td class="num">${escapeHtml(tb.maturityDate)}</td>
            <td class="align-right num">${formatMoney(convertDisplay(tb.faceValueUsd), ui.currency)}</td>
            <td class="align-right num">${Number(tb.yieldPct).toFixed(2)}%</td>
            <td class="align-right num ${soon ? 'warn-text' : ''}">${tb.daysLeft} 天</td>
            <td class="align-right">${soon ? '<span class="tag-pill tag-warn">到期后续滚或蓝/紫灯转 SPY</span>' : '<span class="tag-pill">Auto Roll 持有中</span>'}</td>
          </tr>
        `;
      }).join('')
    : `
      <tr>
        <td colspan="6" class="muted" style="text-align:center; padding:14px 8px; font-size:12px;">
          当前 B 池 Direct T-Bills 持仓 $0.00 · 待年中/年度奖金金（30% 分流）或黄/红灯止盈凑满 <span class="num">$1,000</span> 整数倍后，于券商国债通道 Auctions 认购（原生 0% 预扣税）
        </td>
      </tr>
    `;

  return `
    <!-- 核心数字区（三列 + 单色分段条 + 可选折叠曲线） -->
    <section class="card">
      <div class="hero-grid">
        <div class="hero-primary">
          <div class="metric-label">
            <span>组合总资产 (${ui.currency})</span>
            <button type="button" class="btn-link" id="btnQuickQuote" style="margin-left:6px;">更新价格</button>
          </div>
          <div class="metric-hero num">${formatMoney(mvDisp, ui.currency)}</div>
          ${cnySplitHtml}
        </div>

        <div>
          <div class="metric-label">累计净投入 & 总回报</div>
          <div class="metric-mid num">${formatMoney(invDisp, ui.currency)}</div>
          <div class="metric-sub num ${retClass}">
            ${formatMoney(retDisp, ui.currency, true)} (${formatPct(retPct, 1)})
          </div>
        </div>

        <div>
          <div class="metric-label" style="justify-content:space-between;">
            <span>年化回报 (XIRR)</span>
            <button type="button" class="btn-link" id="btnToggleChart">${ui.showHomeChart ? '收起走势 ▴' : '走势曲线 ▾'}</button>
          </div>
          <div class="metric-mid">${xirrHtml}</div>
          <div class="metric-sub num">${xirrNote}</div>
        </div>
      </div>

      <!-- 单色阶梯总览条 -->
      <div class="overview-bar-wrap">
        <div class="stacked-bar">
          <div class="stacked-seg" style="width:${pCore.toFixed(1)}%; background-color:var(--accent);" title="核心 SPY ${pCore.toFixed(1)}%"></div>
          <div class="stacked-seg" style="width:${pSat.toFixed(1)}%; background-color:var(--accent-mid);" title="卫星 MSFT ${pSat.toFixed(1)}%"></div>
          <div class="stacked-seg" style="width:${pCash.toFixed(1)}%; background-color:var(--accent-soft);" title="短债与在途现金 ${pCash.toFixed(1)}%"></div>
        </div>
        <div class="stacked-legend num">
          <span class="legend-item"><i class="legend-swatch" style="background:var(--accent)"></i>核心 SPY ${pCore.toFixed(1)}%</span>
          <span class="legend-item"><i class="legend-swatch" style="background:var(--accent-mid)"></i>卫星 MSFT ${pSat.toFixed(1)}%</span>
          <span class="legend-item"><i class="legend-swatch" style="background:var(--accent-soft)"></i>防守短债/在途 ${pCash.toFixed(1)}%</span>
        </div>
      </div>

      <!-- 默认收起的累计投入 vs 市值曲线（点击才展开） -->
      <div class="chart-collapse ${ui.showHomeChart ? '' : 'hidden'}">
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
          <span class="card-subtitle">累计投入（虚线阶梯） vs 组合市值（实线）</span>
          <span class="card-subtitle num">仅保留横向参考线 · 零日内噪音</span>
        </div>
        <div class="svg-chart-wrap">
          ${renderInvestedVsValueSvg(appState.historySnapshots, ui.currency, ui.fxInfo.rate)}
        </div>
      </div>
    </section>

    <!-- 左右两栏：配置 vs 目标 | 本月定投 & 红绿灯指令卡 -->
    <div class="two-col-grid">
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">配置 vs 目标</h2>
          <span class="card-subtitle">竖线为长期目标 · 偏离超 ±${appState.settings?.deviationWarnPct || 5}% 提醒</span>
        </div>
        <div class="alloc-list">
          ${allocRowsHtml}
        </div>
        <div class="footnote-box">
          穿透敞口：当前卫星个股直持占比 <span class="num">${summary.lookThroughSatPct.toFixed(1)}%</span>（含核心指数内约 <span class="num">${appState.settings.coreSatWeightPct || 6.5}%</span> 穿透权重），随后续月度定投自然稀释。
        </div>
      </section>

      <section class="card-accent ${isOverdue ? 'card-warn' : ''}">
        <div class="card-header" style="margin-bottom:10px;">
          <div>
            <h2 class="card-title">本月定投 · <span class="num">${escapeHtml(dueDate)}</span></h2>
            <div class="card-subtitle">固定每月 15 日 22:45 手动执行 ${isOverdue ? `<strong class="warn-text num">· 已逾期 ${overdueDays} 天</strong>` : ''}</div>
          </div>
          <div class="num" style="font-size:15px; font-weight:500;">
            ${formatMoney(convertDisplay(cycle.plannedUsd || 450), ui.currency)}
          </div>
        </div>

        <!-- 不对称五色红绿灯状态条 -->
        <div class="signal-banner">
          <div>
            <span class="signal-dot" style="background-color:${signal.dotColor};"></span>
            <strong>${escapeHtml(signal.badge)}</strong>
          </div>
          <div class="num muted">
            回撤 ${formatPct(signal.drawdownPct, 1, false)} · 远期PE ${signal.forwardPe.toFixed(1)}x
            <button type="button" class="btn-link" id="btnToggleRules" style="margin-left:5px;">规则</button>
          </div>
        </div>
        <div class="eps-meta-row">
          <span class="num">远期 P/E 基于标普一致预期 EPS $${Number(signal.forwardEpsConsensus || 280).toFixed(1).replace(/\.0$/, '')} 推算</span>
          <button type="button" class="btn-link" id="btnEditSpEps">季报后调整 EPS 基准</button>
        </div>
        <div class="muted" style="font-size:12px; margin-bottom:8px;">
          指令：${escapeHtml(signal.actionRule)}
        </div>

        ${ui.showRuleTable ? `
          <div style="background:var(--surface); border:1px solid var(--border); border-radius:8px; padding:8px 10px; margin-bottom:10px; font-size:11.5px; line-height:1.6;">
            <div><strong>🔴 红灯 (远期PE &gt; 26x)</strong>：新钱停买 SPY 全进短债；存量削 5%–10% 锁盈</div>
            <div><strong>🟡 黄灯 (远期PE 24–26x)</strong>：存量不卖；当月新钱 50% SPY + 50% 短债</div>
            <div><strong>🟢 绿灯 (回撤 0~−10% 且 PE&lt;24x)</strong>：每月 15 日月度资金 100% 机械买 SPY</div>
            <div><strong>🔵 蓝灯 (距高点跌 −10%~−20%)</strong>：月度资金全买 + 分批动用美债池提至 1.5x–2x</div>
            <div><strong>🟣 紫灯 (距高点跌 −20%+)</strong>：月度资金全买 + 美债池分批全部打光重仓抄底</div>
          </div>
        ` : ''}

        <!-- 手动待办清单 -->
        <div class="todo-list">
          ${(cycle.todos || []).map((td, idx) => `
            <label class="todo-item ${td.done ? 'done' : ''}">
              <input type="checkbox" data-todo-idx="${idx}" ${td.done ? 'checked' : ''} />
              <span>${escapeHtml(td.text)}</span>
            </label>
          `).join('')}
        </div>

        <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
          ${cycle.completed
            ? `<span class="num gain" style="font-size:12px;">✓ 本月已完成 (${escapeHtml(cycle.completedAt || '')}${cycle.actualFillPrice ? ` · SPY 成交 $${Number(cycle.actualFillPrice).toFixed(2)}` : ''})</span>
               <button type="button" class="btn-outline" id="btnUndoCycle">撤销状态</button>`
            : `<div style="display:flex; gap:8px; flex-wrap:wrap;">
                 <button type="button" class="btn-primary" id="btnCompleteCycle">标记已完成</button>
                 ${summary.inTransitUsd > 0 ? `<button type="button" class="btn-outline" id="btnConvertAch">从在途资金记入成交</button>` : ''}
               </div>`
          }
        </div>
      </section>
    </div>

    <!-- 持仓列表（当日涨跌放入详情页，首页不显示） -->
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">持仓与跨账户资产明细</h2>
          <span class="card-subtitle">点击任意标的查看买入点位图、当日涨跌与季度体检笔记</span>
        </div>
        <span class="card-subtitle">移动加权成本核算</span>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>代码 / 账户与哨兵</th>
              <th class="align-right">股数</th>
              <th class="align-right">均价 → 现价</th>
              <th class="align-right">市值 (${ui.currency})</th>
              <th class="align-right">总回报</th>
              <th class="align-right">占比</th>
            </tr>
          </thead>
          <tbody>
            ${holdingRowsHtml}
            ${cashRowsHtml}
          </tbody>
        </table>
      </div>
    </section>

    <!-- T-bill 双池模块 -->
    <section class="card">
      <div class="card-header" style="flex-wrap:wrap;">
        <div>
          <h2 class="card-title">短期美债 · 双池防守弹药库</h2>
          <span class="card-subtitle">A 池 (&lt;$1,000 零钱停放短债 ETF (BIL)) · B 池 ($1,000 整数拍 Direct T-Bills，原生0%税)</span>
        </div>
        <div class="num" style="font-size:12px; color:var(--text-2);">
          A 池 BIL: <strong>${formatMoney(convertDisplay(summary.cashEtfUsd), ui.currency)}</strong> ·
          B 池 T-Bills: <strong>${formatMoney(convertDisplay(summary.tbillValueUsd), ui.currency)}</strong>
          <span class="muted">(首手 $1,000 凑单 ${bPoolProgressPct.toFixed(0)}%)</span>
        </div>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>CUSIP / 标的</th>
              <th>到期日</th>
              <th class="align-right">面值</th>
              <th class="align-right">买入收益率</th>
              <th class="align-right">剩余天数</th>
              <th class="align-right">状态与指令</th>
            </tr>
          </thead>
          <tbody>
            ${tbillRowsHtml}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function bindOverviewEvents(summary) {
  const toggleChartBtn = document.getElementById('btnToggleChart');
  if (toggleChartBtn) {
    toggleChartBtn.addEventListener('click', () => {
      ui.showHomeChart = !ui.showHomeChart;
      renderApp();
    });
  }

  const toggleRulesBtn = document.getElementById('btnToggleRules');
  if (toggleRulesBtn) {
    toggleRulesBtn.addEventListener('click', () => {
      ui.showRuleTable = !ui.showRuleTable;
      renderApp();
    });
  }

  const editEpsBtn = document.getElementById('btnEditSpEps');
  if (editEpsBtn) {
    editEpsBtn.addEventListener('click', () => openEditSpEpsModal());
  }

  document.querySelectorAll('[data-todo-idx]').forEach(chk => {
    chk.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.todoIdx);
      if (appState.monthlyCycle?.todos?.[idx]) {
        appState.monthlyCycle.todos[idx].done = e.target.checked;
        saveState();
        renderApp();
      }
    });
  });

  const completeBtn = document.getElementById('btnCompleteCycle');
  if (completeBtn) {
    completeBtn.addEventListener('click', () => openCompleteCycleModal());
  }

  const undoBtn = document.getElementById('btnUndoCycle');
  if (undoBtn) {
    undoBtn.addEventListener('click', () => {
      appState.monthlyCycle.completed = false;
      appState.monthlyCycle.completedAt = null;
      saveState();
      renderApp();
    });
  }

  const convertAchBtn = document.getElementById('btnConvertAch');
  if (convertAchBtn) {
    convertAchBtn.addEventListener('click', () => openConvertAchModal(summary));
  }

  const quickQuoteBtn = document.getElementById('btnQuickQuote');
  if (quickQuoteBtn) {
    quickQuoteBtn.addEventListener('click', () => openQuickQuoteModal());
  }

  document.querySelectorAll('[data-open-sym]').forEach(tr => {
    tr.addEventListener('click', () => {
      ui.selectedSymbol = tr.dataset.openSym;
      ui.tab = 'detail';
      renderApp();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });
}

/* ==========================================================================
   2. 持仓详情页（单只股票或 ETF）— 严格遵循《设计规范 v1》5.2
   ========================================================================== */
function renderDetailTab(summary) {
  const symbols = ['MSFT', 'SPY', 'BIL'];
  for (const h of summary.holdings) {
    if (!symbols.includes(h.symbol)) symbols.push(h.symbol);
  }
  if (!symbols.includes(ui.selectedSymbol)) ui.selectedSymbol = symbols[0];

  const holding = summary.holdings.find(h => h.symbol === ui.selectedSymbol) || {
    symbol: ui.selectedSymbol,
    name: appState.market?.quotes?.[ui.selectedSymbol]?.name || ui.selectedSymbol,
    account: 'Demo Broker',
    quantity: 0,
    avgCostUsd: 0,
    currentPrice: appState.market?.quotes?.[ui.selectedSymbol]?.price || 100,
    dayChangePct: appState.market?.quotes?.[ui.selectedSymbol]?.dayChangePct ?? 0,
    marketValueUsd: 0,
    unrealizedUsd: 0,
    returnPct: null,
    buys: []
  };

  const dayPct = holding.dayChangePct;
  const dayCls = dayPct > 0 ? 'gain' : (dayPct < 0 ? 'loss' : 'muted');
  const retCls = (holding.returnPct ?? 0) >= 0 ? 'gain' : 'loss';

  const extChips = [];
  if (Number(holding.premarketPrice) > 0) {
    const preDiffPct = holding.currentPrice > 0
      ? ((holding.premarketPrice - holding.currentPrice) / holding.currentPrice) * 100
      : null;
    const preCls = preDiffPct === null ? 'muted' : (preDiffPct > 0 ? 'gain' : (preDiffPct < 0 ? 'loss' : 'muted'));
    extChips.push(
      `<span class="ext-hours-chip num">盘前 ${formatMoney(convertDisplay(holding.premarketPrice), ui.currency)}${preDiffPct !== null ? ` <span class="${preCls}">(${formatPct(preDiffPct, 2)})</span>` : ''}</span>`
    );
  }
  if (Number(holding.postmarketPrice) > 0) {
    const postDiffPct = holding.currentPrice > 0
      ? ((holding.postmarketPrice - holding.currentPrice) / holding.currentPrice) * 100
      : null;
    const postCls = postDiffPct === null ? 'muted' : (postDiffPct > 0 ? 'gain' : (postDiffPct < 0 ? 'loss' : 'muted'));
    extChips.push(
      `<span class="ext-hours-chip num">盘后 ${formatMoney(convertDisplay(holding.postmarketPrice), ui.currency)}${postDiffPct !== null ? ` <span class="${postCls}">(${formatPct(postDiffPct, 2)})</span>` : ''}</span>`
    );
  }
  const extHoursHtml = extChips.length > 0 ? `<div class="ext-hours-row">${extChips.join('')}</div>` : '';

  const buyRows = (holding.buys || []).length > 0
    ? holding.buys.map(b => `
        <tr>
          <td class="num">${escapeHtml(b.date)}</td>
          <td class="align-right num">${formatQty(b.quantity)}</td>
          <td class="align-right num">${formatMoney(convertDisplay(b.price), ui.currency)}</td>
          <td class="align-right num">${formatMoney(convertDisplay(b.amountUsd), ui.currency)}</td>
          <td class="align-right num">${formatMoney(convertDisplay(b.avgAfter), ui.currency)}</td>
        </tr>
      `).join('')
    : `<tr><td colspan="5" class="muted" style="text-align:center; padding:14px;">暂无该标的成交记录</td></tr>`;

  const symDivs = (appState.dividends || []).filter(d => d.symbol === holding.symbol);
  const divRows = symDivs.length > 0
    ? symDivs.map(d => `
        <tr>
          <td class="num">${escapeHtml(d.date)}</td>
          <td class="align-right num">${formatMoney(convertDisplay(d.grossUsd), ui.currency)}</td>
          <td class="align-right num loss">${formatMoney(-convertDisplay(d.withholdingUsd), ui.currency)}</td>
          <td class="align-right num gain">${formatMoney(convertDisplay(d.netUsd), ui.currency)}</td>
        </tr>
      `).join('')
    : `<tr><td colspan="4" class="muted" style="text-align:center; padding:14px;">暂无该标的股息分红记录</td></tr>`;

  const hc = appState.satelliteHealthCheck || {};
  const satHealthCard = holding.symbol === 'MSFT' ? `
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">卫星个股季度基本面复核清单</h2>
          <span class="card-subtitle">最近核验财报：${escapeHtml(hc.lastCheckedQuarter || 'FY26 Q1 (示例)')} · 任一红线失守则清仓换入 SPY</span>
        </div>
        <span class="tag-pill ${hc.noFraudRestatement && hc.dcGrowthAndMarginHealthy ? 'tag-accent' : 'tag-warn'}">
          ${hc.noFraudRestatement && hc.dcGrowthAndMarginHealthy ? '基本面健康 · 维持 5 股锁仓' : '触发警报 · 请复核清仓线'}
        </span>
      </div>
      <div class="todo-list" style="margin:6px 0 10px;">
        <label class="todo-item">
          <input type="checkbox" id="chkSatFraud" ${hc.noFraudRestatement ? 'checked' : ''} />
          <span>红线 1 核验通过：历史财务报表<strong>零造假实质性重述</strong>（2026-12-09 正式 10-Q 已确认 74 行财务数据零修改）</span>
        </label>
        <label class="todo-item">
          <input type="checkbox" id="chkSatDc" ${hc.dcGrowthAndMarginHealthy ? 'checked' : ''} />
          <span>红线 2 核验通过：数据中心营收<strong>未连续两季同比转负</strong>且整体毛利率 <strong>≥ 60%</strong>（最新毛利率 74.9%，Q4 指引 71%–72%）</span>
        </label>
      </div>
      <div class="footnote-box" style="margin-top:8px;">
        近期观察节点：${escapeHtml(hc.nextWatchEvent || '关注每季度 10-Q / 10-K 披露')}
      </div>
    </section>
  ` : '';

  return `
    <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap;">
      <div class="seg-control">
        ${symbols.map(sym => `
          <button type="button" class="seg-btn ${sym === holding.symbol ? 'active' : ''}" data-pick-sym="${sym}">${sym}</button>
        `).join('')}
      </div>
      <button type="button" class="btn-outline" id="btnBackOverview">← 返回总览</button>
    </div>

    <section class="card">
      <div class="hero-grid">
        <div class="hero-primary">
          <div class="metric-label">${escapeHtml(holding.symbol)} · ${escapeHtml(holding.name)}</div>
          <div class="metric-hero num">${formatMoney(convertDisplay(holding.currentPrice), ui.currency)}</div>
          <div class="metric-sub num ${dayCls}">当日涨跌 ${dayPct !== null ? formatPct(dayPct, 2) : '—'}（仅详情页展示）</div>
          ${extHoursHtml}
        </div>
        <div>
          <div class="metric-label">持仓市值 & 股数</div>
          <div class="metric-mid num">${formatMoney(convertDisplay(holding.marketValueUsd), ui.currency)}</div>
          <div class="metric-sub num">${formatQty(holding.quantity)} 股 · 均价 ${holding.quantity > 0 ? formatMoney(convertDisplay(holding.avgCostUsd), ui.currency) : '—'}</div>
        </div>
        <div>
          <div class="metric-label">未实现盈亏 & 总回报</div>
          <div class="metric-mid num ${holding.quantity > 0 ? retCls : 'muted'}">
            ${holding.quantity > 0 ? formatMoney(convertDisplay(holding.unrealizedUsd), ui.currency, true) : '—'}
          </div>
          <div class="metric-sub num ${holding.quantity > 0 ? retCls : 'muted'}">
            ${holding.returnPct !== null ? formatPct(holding.returnPct, 1) : '待建仓'}
          </div>
        </div>
      </div>

      <div class="chart-collapse">
        <div class="card-subtitle" style="margin-bottom:6px;">价格轨迹与买入点位（圆点面积代表单笔买入金额，虚线为成本均价与补仓哨兵）</div>
        ${renderHoldingPriceSvg(holding)}
      </div>
    </section>

    ${satHealthCard}

    <div class="two-col-grid">
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">买入记录与加权均价演进</h2>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>日期</th>
                <th class="align-right">买入股数</th>
                <th class="align-right">成交价</th>
                <th class="align-right">金额</th>
                <th class="align-right">变动后均价</th>
              </tr>
            </thead>
            <tbody>${buyRows}</tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <div class="card-header">
          <h2 class="card-title">买入理由与纪律手记</h2>
          <span class="card-subtitle" id="noteSaveHint">自动保存于本地</span>
        </div>
        <textarea class="textarea-field" id="holdingNoteInput" rows="6" placeholder="记录买入逻辑、锁仓边界与退出条件...">${escapeHtml(appState.notes?.[holding.symbol] || '')}</textarea>
      </section>
    </div>

    <section class="card">
      <div class="card-header">
        <h2 class="card-title">${escapeHtml(holding.symbol)} 股息记录（税前 / 预扣税 / 税后实收）</h2>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>派息日</th>
              <th class="align-right">税前股息</th>
              <th class="align-right">预扣税</th>
              <th class="align-right">税后实收</th>
            </tr>
          </thead>
          <tbody>${divRows}</tbody>
        </table>
      </div>
    </section>
  `;
}

function bindDetailEvents() {
  document.querySelectorAll('[data-pick-sym]').forEach(btn => {
    btn.addEventListener('click', () => {
      ui.selectedSymbol = btn.dataset.pickSym;
      renderApp();
    });
  });

  const backBtn = document.getElementById('btnBackOverview');
  if (backBtn) {
    backBtn.addEventListener('click', () => {
      ui.tab = 'overview';
      renderApp();
    });
  }

  const noteInput = document.getElementById('holdingNoteInput');
  if (noteInput) {
    noteInput.addEventListener('input', () => {
      if (!appState.notes) appState.notes = {};
      appState.notes[ui.selectedSymbol] = noteInput.value;
      saveState();
      const hint = document.getElementById('noteSaveHint');
      if (hint) hint.textContent = '已保存 ✓';
    });
  }

  const chkFraud = document.getElementById('chkSatFraud');
  const chkDc = document.getElementById('chkSatDc');
  if (chkFraud && chkDc) {
    const onCheck = () => {
      if (!appState.satelliteHealthCheck) appState.satelliteHealthCheck = {};
      appState.satelliteHealthCheck.noFraudRestatement = chkFraud.checked;
      appState.satelliteHealthCheck.dcGrowthAndMarginHealthy = chkDc.checked;
      saveState();
      renderApp();
    };
    chkFraud.addEventListener('change', onCheck);
    chkDc.addEventListener('change', onCheck);
  }
}

/* ==========================================================================
   3. 收入页（股息与利息）— 严格遵循《设计规范 v1》5.3
   ========================================================================== */
function renderIncomeTab() {
  const divs = [...(appState.dividends || [])].sort((a, b) => b.date.localeCompare(a.date));
  const totalGrossUsd = divs.reduce((s, d) => s + (Number(d.grossUsd) || 0), 0);
  const totalTaxUsd = divs.reduce((s, d) => s + (Number(d.withholdingUsd) || 0), 0);
  const totalNetUsd = divs.reduce((s, d) => s + (Number(d.netUsd) || 0), 0);

  const rowsHtml = divs.length > 0
    ? divs.map(d => {
        const typeTag = d.sourceType === 'tbill' ? 'T-bill 利息' : (d.symbol === 'SPY' ? '核心 ETF 股息' : '个股/ETF股息');
        return `
          <tr>
            <td class="num">${escapeHtml(d.date)}</td>
            <td><strong class="num">${escapeHtml(d.symbol)}</strong> <span class="tag-pill" style="margin-left:4px;">${typeTag}</span></td>
            <td class="align-right num">${formatMoney(convertDisplay(d.grossUsd), ui.currency)}</td>
            <td class="align-right num loss">${formatMoney(-convertDisplay(d.withholdingUsd), ui.currency)}</td>
            <td class="align-right num gain">${formatMoney(convertDisplay(d.netUsd), ui.currency)}</td>
          </tr>
        `;
      }).join('')
    : `<tr><td colspan="5" class="muted" style="text-align:center; padding:16px;">建仓首月尚无派息记录（SPY 按季派息、Direct T-Bills 到期兑付折价利息）</td></tr>`;

  return `
    <section class="card">
      <div class="hero-grid">
        <div class="hero-primary">
          <div class="metric-label">累计税后实收股息与利息 (${ui.currency})</div>
          <div class="metric-hero num gain">${formatMoney(convertDisplay(totalNetUsd), ui.currency)}</div>
          <div class="metric-sub">所有回报统计一律按税后实收净额计入</div>
        </div>
        <div>
          <div class="metric-label">累计税前总额</div>
          <div class="metric-mid num">${formatMoney(convertDisplay(totalGrossUsd), ui.currency)}</div>
        </div>
        <div>
          <div class="metric-label">累计预扣税 (NRA Tax)</div>
          <div class="metric-mid num loss">${formatMoney(-convertDisplay(totalTaxUsd), ui.currency)}</div>
        </div>
      </div>

      <div class="chart-collapse">
        <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
          <span class="card-subtitle">按月税后被动收入构成（同色系三档深浅）</span>
          <div class="stacked-legend num" style="margin-top:0;">
            <span class="legend-item"><i class="legend-swatch" style="background:var(--accent)"></i>核心 ETF 股息</span>
            <span class="legend-item"><i class="legend-swatch" style="background:var(--accent-mid)"></i>个股/短债 ETF 股息</span>
            <span class="legend-item"><i class="legend-swatch" style="background:var(--accent-soft)"></i>T-bill 免税利息</span>
          </div>
        </div>
        ${renderMonthlyIncomeBarsSvg(divs, ui.currency, ui.fxInfo.rate)}
      </div>
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">股息与国库券利息流水</h2>
          <span class="card-subtitle">导入嘉信 Transactions CSV 自动配对股息与 NRA Tax Adj 预扣记录，不写死税率</span>
        </div>
        <button type="button" class="btn-outline" id="btnAddDividendModal">+ 手动补录一笔</button>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th>标的 / 类型</th>
              <th class="align-right">税前金额</th>
              <th class="align-right">预扣税</th>
              <th class="align-right">税后实收</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      <div class="footnote-box">
        税务备忘：非美国税务居民默认法定预扣 30%，非美税务居民按所在地区税收协定以券商实际预扣税率核算 <span class="num">10%</span>（BIL 嘉信不自动退 QII 税）；而在嘉信拍卖直购的 <span class="num">Direct T-Bills</span> 享原生 <span class="num">0%</span> 预扣税与免美国遗产税。本页一律按 CSV 实际出现的税单数字核算。
      </div>
    </section>
  `;
}

function bindIncomeEvents() {
  const btn = document.getElementById('btnAddDividendModal');
  if (btn) {
    btn.addEventListener('click', () => openAddDividendModal());
  }
}

/* ==========================================================================
   4. 导入与账本管理页 — 严格遵循《设计规范 v1》5.4 & 6 + 对话双擎同步
   ========================================================================== */
function renderImportTab() {
  const pv = ui.csvPreview;
  let previewHtml = '';

  if (ui.csvError) {
    previewHtml = `
      <div class="notice-strip" style="margin-top:14px;">
        <span>解析失败：${escapeHtml(ui.csvError)}</span>
      </div>
    `;
  } else if (pv) {
    if (pv.csvType === 'transactions') {
      previewHtml = `
        <div class="card-accent" style="margin-top:14px;">
          <div class="card-header" style="margin-bottom:8px;">
            <h3 class="card-title">Transactions CSV 解析预览（尚未写入）</h3>
            <span class="num tag-pill tag-accent">已自动跳过重复记录 ${pv.skippedDuplicates} 笔</span>
          </div>
          <div class="num" style="font-size:12.5px; margin-bottom:10px;">
            识别到：新增买卖 <strong>${pv.newTrades.length}</strong> 笔 · 新增入金/出金 <strong>${pv.newDeposits.length}</strong> 笔 · 新增股息/利息 <strong>${pv.newDividends.length}</strong> 笔 · 新增 T-bill <strong>${pv.newTbills.length}</strong> 笔
          </div>
          <div style="display:flex; gap:8px;">
            <button type="button" class="btn-primary" id="btnCommitCsv">确认写入账本</button>
            <button type="button" class="btn-outline" id="btnCancelCsv">取消</button>
          </div>
        </div>
      `;
    } else {
      previewHtml = `
        <div class="card-accent" style="margin-top:14px;">
          <div class="card-header" style="margin-bottom:8px;">
            <h3 class="card-title">Positions CSV 解析预览（尚未写入）</h3>
          </div>
          <div class="num" style="font-size:12.5px; margin-bottom:10px;">
            将同步更新 <strong>${pv.updatedPositions.length}</strong> 个持仓的最新收盘价${pv.schwabCashUsd !== null ? `，并校准示例券商账户已结算现金为 $${pv.schwabCashUsd.toFixed(2)}` : ''}。
          </div>
          <div style="display:flex; gap:8px;">
            <button type="button" class="btn-primary" id="btnCommitCsv">确认更新行情与现金</button>
            <button type="button" class="btn-outline" id="btnCancelCsv">取消</button>
          </div>
        </div>
      `;
    }
  }

  const targets = appState.settings?.targets || { core: 80, satellite: 10, cash: 10 };
  const ledgerSymbols = collectLedgerSymbols(appState);
  const gistCfg = loadGistSyncConfig();
  const gistStatusCls = ui.gistSync.tone === 'gain' ? 'gain' : (ui.gistSync.tone === 'loss' ? 'loss' : 'muted');

  return `
    <section class="card">
      <div class="card-header" style="flex-wrap:wrap;">
        <div>
          <h2 class="card-title">导入嘉信 (Charles Schwab) CSV 账单</h2>
          <span class="card-subtitle">上次导入时间：<span class="num">${escapeHtml(appState.lastCsvImportDate || '尚未导入')}</span> · 按列名容错匹配并按“日期+代码+数量+金额”自动去重</span>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" class="btn-outline" id="btnDemoTxCsv">体验示例 Transactions CSV</button>
          <button type="button" class="btn-outline" id="btnDemoPosCsv">体验示例 Positions CSV</button>
        </div>
      </div>

      <div class="dropzone" id="csvDropzone">
        <input type="file" id="csvFileInput" accept=".csv,text/csv" class="hidden" />
        <div style="font-size:14px; font-weight:500; margin-bottom:4px;">拖放嘉信 Positions.csv 或 Transactions.csv 到此处，或点击选择文件</div>
        <div class="muted" style="font-size:12px;">自动跳过文件头尾说明行与 Account Total 汇总行 · 先预览核对无误后再写入</div>
      </div>

      ${previewHtml}
    </section>

    <div class="two-col-grid">
      <!-- 手动快捷记账 -->
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">手动补录交易或入金</h2>
          <span class="card-subtitle">未导 CSV 时可随手记录</span>
        </div>
        <form id="manualEntryForm" class="page-stack" style="margin-top:0; gap:10px;">
          <div class="form-grid">
            <div>
              <label class="field-label">记录类型</label>
              <select class="select-field" id="meKind">
                <option value="buy">买入股票/ETF (Buy)</option>
                <option value="deposit">新资金入金 (计入累计投入)</option>
                <option value="tbill">认购一手 Direct T-Bill ($1,000)</option>
              </select>
            </div>
            <div>
              <label class="field-label">日期</label>
              <input type="date" class="input-field num" id="meDate" value="${getTodayStr()}" required />
            </div>
          </div>
          <div class="form-grid" id="meTradeFields">
            <div>
              <label class="field-label">代码 (Symbol)</label>
              <input type="text" class="input-field num" id="meSymbol" value="SPY" />
            </div>
            <div>
              <label class="field-label">股数 / 面值</label>
              <input type="number" step="0.0001" class="input-field num" id="meQty" placeholder="如 10.0000" />
            </div>
            <div>
              <label class="field-label">成交单价 / 收益率%</label>
              <input type="number" step="0.0001" class="input-field num" id="mePrice" value="600.00" />
            </div>
          </div>
          <div class="form-grid">
            <div>
              <label class="field-label">总金额 (USD)</label>
              <input type="number" step="0.01" class="input-field num" id="meAmount" placeholder="如 450.00" />
            </div>
            <div>
              <label class="field-label">交易当日汇率 (USD/CNY)</label>
              <input type="number" step="0.0001" class="input-field num" id="meFx" value="${ui.fxInfo.rate.toFixed(4)}" />
            </div>
          </div>
          <div>
            <button type="button" class="btn-outline" id="btnSubmitManual">写入本地账本</button>
          </div>
        </form>
      </section>

      <!-- 目标比例设置 & 对话双擎同步 -->
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">配置目标与对话联动同步</h2>
          <span class="card-subtitle">双擎备份</span>
        </div>
        <div class="form-grid" style="margin-bottom:12px;">
          <div>
            <label class="field-label">核心 SPY 目标 %</label>
            <input type="number" class="input-field num" id="setTargetCore" value="${targets.core}" />
          </div>
          <div>
            <label class="field-label">卫星 MSFT 目标 %</label>
            <input type="number" class="input-field num" id="setTargetSat" value="${targets.satellite}" />
          </div>
          <div>
            <label class="field-label">防守短债目标 %</label>
            <input type="number" class="input-field num" id="setTargetCash" value="${targets.cash}" />
          </div>
        </div>
        <button type="button" class="btn-outline" id="btnSaveTargets">保存目标比例</button>

        <div class="footnote-box" style="margin-top:16px;">
          <label class="toggle-row" for="chkLiveHoldingsQuotes">
            <input type="checkbox" id="chkLiveHoldingsQuotes" ${ui.liveHoldingsQuotes ? 'checked' : ''} />
            <div>
              <div><strong>自动拉取本地持仓个股/ETF 现价（TradingView）</strong></div>
              <div class="muted" style="font-size:11.5px; margin-top:2px;">
                开启后，浏览器仅把本机账本里的持仓代码${ledgerSymbols.length ? `（当前 ${ledgerSymbols.length} 个）` : '（导入账本后自动识别）'}发给 TradingView 查现价，绝不上传股数、成本或金额；关闭则仅更新标普 500 与汇率。
              </div>
            </div>
          </label>
        </div>

        <div class="footnote-box" style="margin-top:14px;">
          <div style="margin-bottom:8px;">账本保存在当前浏览器。换设备前可以导出备份，或手动使用下方的加密同步。</div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" class="btn-outline" id="btnImportBackup">导入账本 JSON</button>
            <input type="file" id="backupFile" accept=".json,application/json" hidden />
            <button type="button" class="btn-outline" id="btnExportJson">导出账本 JSON</button>
            <button type="button" class="btn-outline" id="btnResetServer">清空本机账本</button>
          </div>
          <div id="backupStatus" role="status" style="margin-top:8px;">${escapeHtml(ui.backupStatus)}</div>
        </div>
      </section>
    </div>

    <!-- 跨设备端到端加密云同步（GitHub 私有 Gist） -->
    <section class="card">
      <div class="card-header" style="flex-wrap:wrap;">
        <div>
          <h2 class="card-title">跨设备加密云同步（GitHub Secret Gist）</h2>
          <span class="card-subtitle">手动上传加密备份。拿到 Gist 链接的人可以看到密文。浏览器只记住 Gist ID 和同步时间。</span>
        </div>
        <span class="num card-subtitle">${gistCfg.lastSyncedAt ? `上次同步 ${escapeHtml(gistCfg.lastSyncedAt.slice(0, 16).replace('T', ' '))}` : '尚未云端同步'}</span>
      </div>

      <div class="form-grid" style="margin-bottom:12px;">
        <div>
          <label class="field-label" for="gistTokenInput">GitHub Token（仅需 gist 权限）</label>
          <input type="password" autocomplete="off" class="input-field num" id="gistTokenInput" placeholder="每次同步时输入具有 Gist 权限的 Token" />
        </div>
        <div>
          <label class="field-label" for="gistPassphraseInput">加密口令（上传至少 12 个字符）</label>
          <input type="password" autocomplete="off" class="input-field num" id="gistPassphraseInput" placeholder="每次同步时输入同一口令" />
        </div>
        <div>
          <label class="field-label" for="gistIdInput">Secret Gist ID（首次上传可留空自动创建）</label>
          <input type="text" autocomplete="off" class="input-field num" id="gistIdInput" value="${escapeHtml(gistCfg.gistId)}" placeholder="自动生成，换设备后填入此处" />
        </div>
      </div>

      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn-outline" id="btnSaveGistCfg" ${ui.gistSync.busy ? 'disabled' : ''}>保存 Gist ID</button>
        <button type="button" class="btn-primary" id="btnPushGist" ${ui.gistSync.busy ? 'disabled' : ''}>${ui.gistSync.busy ? '同步中…' : '加密上传到 Gist'}</button>
        <button type="button" class="btn-outline" id="btnPullGist" ${ui.gistSync.busy ? 'disabled' : ''}>从 Gist 拉取并解密</button>
        <button type="button" class="btn-outline" id="btnClearGistCfg" ${ui.gistSync.busy ? 'disabled' : ''}>清除本机同步配置</button>
      </div>
      <div class="sync-status-line ${gistStatusCls}" id="gistSyncStatus" role="status">${escapeHtml(ui.gistSync.status)}</div>
    </section>
  `;
}

function bindImportEvents() {
  const dropzone = document.getElementById('csvDropzone');
  const fileInput = document.getElementById('csvFileInput');

  const handleCsvText = (text) => {
    try {
      ui.csvError = null;
      ui.csvPreview = parseSchwabCsvPreview(text, appState, ui.fxInfo.rate);
    } catch (err) {
      ui.csvPreview = null;
      ui.csvError = err.message || 'CSV 解析异常';
    }
    renderApp();
  };

  if (dropzone && fileInput) {
    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) file.text().then(handleCsvText);
    });
    fileInput.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) file.text().then(handleCsvText);
    });
  }

  const btnDemoTx = document.getElementById('btnDemoTxCsv');
  if (btnDemoTx) {
    btnDemoTx.addEventListener('click', () => {
      const sample = `"Transactions  for account Demo ...000 as of 01/16/2026 09:00:00"\n"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"\n"01/15/2026","Buy","SPY","SPDR PORTFOLIO S&P 500 ETF","2.0000","$600.00","$0.00","-$1,200.00"\n"12/28/2026","Qualified Dividend","SPY","SPDR PORTFOLIO S&P 500 ETF","","","","$3.40"\n"12/28/2026","NRA Tax Adj","SPY","SPDR PORTFOLIO S&P 500 ETF","","","","($0.34)"\n"Total Transactions","","","","","","","$0.00"`;
      handleCsvText(sample);
    });
  }

  const btnDemoPos = document.getElementById('btnDemoPosCsv');
  if (btnDemoPos) {
    btnDemoPos.addEventListener('click', () => {
      const sample = `"Positions for account Demo ...000 as of 01/16/2026 04:00 PM ET"\n"Symbol","Description","Quantity","Price","Market Value","Cost Basis","Gain $","Gain %","% of Account","Security Type"\n"SPY","SPDR PORTFOLIO S&P 500 ETF","2.0000","$83.50","$933.71","$1,200.00","$7.71","0.83%","100.00%","ETFs & Closed End Funds"\n"Cash & Cash Investments","--","--","--","$0.00","--","--","--","0.00%","Cash and Money Market"\n"Account Total","--","--","--","$933.71","$1,200.00","$7.71","0.83%","100.00%","--"`;
      handleCsvText(sample);
    });
  }

  const commitBtn = document.getElementById('btnCommitCsv');
  if (commitBtn) {
    commitBtn.addEventListener('click', () => {
      const pv = ui.csvPreview;
      if (!pv) return;
      if (pv.csvType === 'transactions') {
        appState.transactions.push(...pv.newTrades);
        appState.capitalFlows.push(...pv.newDeposits);
        appState.dividends.push(...pv.newDividends);
        appState.tbills.push(...pv.newTbills);
        // 若导入了嘉信 SPY 买入且金额消耗了在途现金，自动扣减券商在途现金
        const coreBoughtUsd = pv.newTrades
          .filter(t => t.symbol === 'SPY' && t.action.toLowerCase().includes('buy'))
          .reduce((s, t) => s + Math.abs(t.amount || t.quantity * t.price), 0);
        if (coreBoughtUsd > 0 && appState.cashBalances) {
          for (const cb of appState.cashBalances) {
            if (cb.status === 'in_transit' && cb.amountUsd > 0) {
              cb.amountUsd = Math.max(0, Number((cb.amountUsd - coreBoughtUsd).toFixed(2)));
            }
          }
        }
      } else if (pv.csvType === 'positions') {
        for (const p of pv.updatedPositions) {
          if (!appState.market.quotes[p.symbol]) {
            appState.market.quotes[p.symbol] = {
              name: p.description,
              category: p.symbol === 'SPY' ? 'core' : (p.symbol === 'BIL' ? 'cash' : 'satellite'),
              price: p.price,
              dayChangePct: 0
            };
          } else if (p.price > 0) {
            appState.market.quotes[p.symbol].price = p.price;
          }
        }
        if (pv.schwabCashUsd !== null) {
          appState.cashBalances = (appState.cashBalances || []).filter(c => !c.account.includes('Demo'));
          if (pv.schwabCashUsd > 0) {
            appState.cashBalances.unshift({
              id: 'cash-schwab-settled',
              account: 'Demo Broker',
              status: 'settled',
              label: '示例已结算现金',
              amountUsd: pv.schwabCashUsd
            });
          }
        }
      }
      appState.lastCsvImportDate = getTodayStr();
      recordHistoryPoint();
      ui.csvPreview = null;
      saveState();
      ui.tab = 'overview';
      renderApp();
      if (ui.liveHoldingsQuotes) runLiveSync(false);
    });
  }

  const cancelBtn = document.getElementById('btnCancelCsv');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      ui.csvPreview = null;
      renderApp();
    });
  }

  const btnSubmitManual = document.getElementById('btnSubmitManual');
  if (btnSubmitManual) {
    btnSubmitManual.addEventListener('click', () => {
      const kind = document.getElementById('meKind').value;
      const date = document.getElementById('meDate').value || getTodayStr();
      const sym = (document.getElementById('meSymbol').value || 'SPY').trim().toUpperCase();
      const qty = Number(document.getElementById('meQty').value) || 0;
      const price = Number(document.getElementById('mePrice').value) || 0;
      const amtInput = Number(document.getElementById('meAmount').value) || (qty * price);
      const fx = Number(document.getElementById('meFx').value) || ui.fxInfo.rate;

      if (kind === 'deposit' && amtInput > 0) {
        appState.capitalFlows.push({
          id: `manual-flow-${Date.now()}`,
          date,
          account: 'Demo Broker',
          type: 'deposit',
          amountUsd: amtInput,
          fxCnyAtTx: fx,
          note: '手动记录新入金'
        });
        appState.cashBalances.push({
          id: `manual-cash-${Date.now()}`,
          account: 'Demo Broker',
          status: 'settled',
          label: '新增可用现金',
          amountUsd: amtInput
        });
      } else if (kind === 'buy' && (qty > 0 || amtInput > 0)) {
        const finalPrice = price || (appState.market?.quotes?.[sym]?.price) || 600;
        const finalQty = qty > 0 ? qty : (amtInput / finalPrice);
        const cost = finalQty * finalPrice;
        appState.transactions.push({
          id: `manual-tx-${Date.now()}`,
          date,
          account: 'Demo Broker',
          action: 'Buy',
          symbol: sym,
          description: sym,
          quantity: Number(finalQty.toFixed(4)),
          price: finalPrice,
          fees: 0,
          amount: -cost,
          fxCnyAtTx: fx
        });
        deductCashFromBalances(cost);
      } else if (kind === 'tbill') {
        const face = qty >= 1000 ? Math.round(qty / 1000) * 1000 : 1000;
        const yld = price > 0 && price < 15 ? price : 4.15;
        const matDate = new Date(new Date(date).getTime() + 91 * 86400000).toISOString().slice(0, 10);
        appState.tbills.push({
          id: `manual-tb-${Date.now()}`,
          cusip: '912797TB0',
          purchaseDate: date,
          maturityDate: matDate,
          faceValueUsd: face,
          costUsd: face * (1 - (yld / 100) * (91 / 365)),
          yieldPct: yld
        });
        deductCashFromBalances(face * 0.99);
      }

      appState.lastCsvImportDate = getTodayStr();
      recordHistoryPoint();
      saveState();
      ui.tab = 'overview';
      renderApp();
      if (ui.liveHoldingsQuotes && kind === 'buy') runLiveSync(false);
    });
  }

  const btnSaveTargets = document.getElementById('btnSaveTargets');
  if (btnSaveTargets) {
    btnSaveTargets.addEventListener('click', () => {
      const c = Number(document.getElementById('setTargetCore').value) || 80;
      const s = Number(document.getElementById('setTargetSat').value) || 10;
      const d = Number(document.getElementById('setTargetCash').value) || 10;
      appState.settings.targets = { core: c, satellite: s, cash: d };
      saveState();
      ui.tab = 'overview';
      renderApp();
    });
  }

  const chkLiveQuotes = document.getElementById('chkLiveHoldingsQuotes');
  if (chkLiveQuotes) {
    chkLiveQuotes.addEventListener('change', () => {
      ui.liveHoldingsQuotes = chkLiveQuotes.checked;
      savePrefs();
      renderApp();
      runLiveSync(false);
    });
  }

  const readGistForm = () => {
    const saved = loadGistSyncConfig();
    const gistId = (document.getElementById('gistIdInput')?.value || '').trim();
    return {
      token: (document.getElementById('gistTokenInput')?.value || '').trim(),
      passphrase: document.getElementById('gistPassphraseInput')?.value || '',
      gistId,
      lastSyncedAt: gistId === saved.gistId ? saved.lastSyncedAt : ''
    };
  };

  document.getElementById('btnSaveGistCfg')?.addEventListener('click', () => {
    const cfg = readGistForm();
    saveGistSyncConfig(cfg);
    ui.gistSync = { busy: false, status: '已在当前浏览器保存 Gist ID。', tone: 'gain' };
    renderApp();
  });

  document.getElementById('btnClearGistCfg')?.addEventListener('click', () => {
    if (!window.confirm('确定清除本机保存的 Gist ID 和同步时间？云端备份会保留。')) return;
    clearGistSyncConfig();
    ui.gistSync = { busy: false, status: '已清除本机同步配置。', tone: 'muted' };
    renderApp();
  });

  document.getElementById('btnPushGist')?.addEventListener('click', async () => {
    const cfg = readGistForm();
    if (!window.confirm('将当前账本加密后上传到 GitHub Secret Gist？持有链接的人可以取得密文。')) return;
    ui.gistSync = { busy: true, status: '正在本地加密并上传至 Secret Gist…', tone: 'muted' };
    renderApp();
    try {
      const res = await pushLedgerToGist(appState, cfg);
      const saved = { ...cfg, gistId: res.gistId, lastSyncedAt: res.updatedAt };
      saveGistSyncConfig(saved);
      ui.gistSync = {
        busy: false,
        status: res.created
          ? '已创建 Secret Gist 并上传密文。换设备时输入此 ID、GitHub Token 和相同口令。'
          : '账本已加密上传至 Secret Gist。',
        tone: 'gain'
      };
    } catch (err) {
      ui.gistSync = { busy: false, status: err.message || '上传失败，请检查网络与 Token 权限。', tone: 'loss' };
    } finally {
      renderApp();
    }
  });

  document.getElementById('btnPullGist')?.addEventListener('click', async () => {
    const cfg = readGistForm();
    ui.gistSync = { busy: true, status: '正在从 Secret Gist 拉取并本地解密…', tone: 'muted' };
    renderApp();
    try {
      const res = await pullLedgerFromGist(cfg);
      const next = prepareBackup(res.plainJson);
      if ((appState.transactions.length || appState.cashBalances.length || appState.capitalFlows.length
          || appState.tbills.length || appState.dividends.length || Object.keys(appState.notes).length)
          && !window.confirm('云端账本解密成功！导入会替换当前浏览器里的本地账本，确定继续？')) {
        ui.gistSync = { busy: false, status: '已取消覆盖本地账本。', tone: 'muted' };
        renderApp();
        return;
      }
      localStorage.setItem(STORAGE_STATE_KEY, JSON.stringify(next));
      appState = next;
      ui.selectedSymbol = collectLedgerSymbols(next)[0] || 'MSFT';
      ui.csvError = null;
      ui.csvPreview = null;
      saveGistSyncConfig({ ...cfg, lastSyncedAt: res.updatedAt });
      ui.gistSync = { busy: false, status: '云端账本已解密并恢复到当前浏览器。', tone: 'gain' };
      renderApp();
      if (ui.liveHoldingsQuotes) runLiveSync(false);
    } catch (err) {
      ui.gistSync = { busy: false, status: err.message || '拉取或解密失败。', tone: 'loss' };
      renderApp();
    }
  });

  const btnExport = document.getElementById('btnExportJson');
  const backupInput = document.getElementById('backupFile');
  document.getElementById('btnImportBackup')?.addEventListener('click', () => backupInput.click());
  backupInput?.addEventListener('change', async () => {
    const file = backupInput.files?.[0];
    if (!file) return;
    let imported = false;
    try {
      const next = prepareBackup(await file.text());
      if ((appState.transactions.length || appState.cashBalances.length || appState.capitalFlows.length
          || appState.tbills.length || appState.dividends.length || Object.keys(appState.notes).length)
          && !window.confirm('这会替换当前浏览器中的账本。需要保留现有账本，请取消并先导出。确定导入？')) {
        return;
      }
      localStorage.setItem(STORAGE_STATE_KEY, JSON.stringify(next));
      appState = next;
      ui.selectedSymbol = collectLedgerSymbols(next)[0] || 'MSFT';
      ui.csvError = null;
      ui.csvPreview = null;
      ui.backupStatus = '个人账本已导入并保存在当前浏览器。';
      imported = true;
    } catch (error) {
      ui.backupStatus = error instanceof SyntaxError ? '文件不是有效的账本 JSON。' :
        (error instanceof DOMException ? '浏览器未能保存文件，请检查本地存储后重试。' : error.message);
    } finally {
      renderApp();
      if (imported && ui.liveHoldingsQuotes) runLiveSync(false);
    }
  });
  if (btnExport) {
    btnExport.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(appState, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `longview-ledger-${getTodayStr()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  const btnReset = document.getElementById('btnResetServer');
  if (btnReset) {
    btnReset.addEventListener('click', () => {
      if (!window.confirm('清空会移除当前浏览器里的账本。请先保留备份。确定清空？')) return;
      appState = JSON.parse(JSON.stringify(baseServerState));
      saveState();
      ui.tab = 'overview';
      renderApp();
    });
  }
}

function deductCashFromBalances(amountUsd) {
  let rem = amountUsd;
  for (const cb of appState.cashBalances || []) {
    if (rem <= 0) break;
    const take = Math.min(cb.amountUsd, rem);
    cb.amountUsd = Number((cb.amountUsd - take).toFixed(2));
    rem -= take;
  }
  appState.cashBalances = (appState.cashBalances || []).filter(c => c.amountUsd > 0.005);
}

function recordHistoryPoint() {
  const today = getTodayStr();
  const sum = computePortfolioSummary(appState, ui.fxInfo.rate, today);
  if (!Array.isArray(appState.historySnapshots)) appState.historySnapshots = [];
  const existing = appState.historySnapshots.find(s => s.date === today);
  if (existing) {
    existing.investedUsd = Number(sum.investedUsd.toFixed(2));
    existing.valueUsd = Number(sum.totalValueUsd.toFixed(2));
  } else {
    appState.historySnapshots.push({
      date: today,
      investedUsd: Number(sum.investedUsd.toFixed(2)),
      valueUsd: Number(sum.totalValueUsd.toFixed(2))
    });
  }
}

/* ==========================================================================
   5. 沙盘工具页（5–10年定投+奖金70/30推演 & 卫星个股估值矩阵，收纳于二级页不扰首页）
   ========================================================================== */
function renderSandboxTab(summary) {
  const sb = ui.sandbox;
  const startCore = summary.coreUsd + summary.inTransitUsd;
  const startSat = summary.satDirectUsd || 2000;
  const startTbill = summary.tbillValueUsd + summary.cashEtfUsd;

  let coreVal = startCore;
  let satVal = startSat;
  let tbillVal = startTbill;
  let cumInvested = summary.investedUsd;

  const yearlyRows = [];
  for (let y = 1; y <= sb.years; y++) {
    const rCoreM = Math.pow(1 + sb.coreCagr / 100, 1 / 12) - 1;
    for (let m = 0; m < 12; m++) {
      coreVal = (coreVal + sb.monthlyUsd) * (1 + rCoreM);
      cumInvested += sb.monthlyUsd;
    }
    // 年度奖金 70% SPY / 30% Direct T-Bills
    coreVal += sb.annualBonusUsd * 0.7;
    tbillVal = tbillVal * (1 + sb.tbillYield / 100) + sb.annualBonusUsd * 0.3;
    cumInvested += sb.annualBonusUsd;
    satVal = satVal * (1 + sb.satCagr / 100);

    const endTotal = coreVal + satVal + tbillVal;
    const directSatShare = endTotal > 0 ? (satVal / endTotal) * 100 : 0;
    const lookThroughSat = endTotal > 0 ? ((satVal + coreVal * 0.065) / endTotal) * 100 : 0;

    yearlyRows.push({
      year: y,
      cumInvested,
      endTotal,
      profit: endTotal - cumInvested,
      directSatShare,
      lookThroughSat,
      tbillVal
    });
  }

  const finalRow = yearlyRows[yearlyRows.length - 1];

  // MSFT 远期 EPS × P/E 简明矩阵
  const epsList = [14, 16, 18, 20, 22];
  const peList = [20, 24, 28, 32, 36];

  return `
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">长线定投 & 奖金 70/30 分流复利沙盘</h2>
          <span class="card-subtitle">直观推演每月月度资金买 SPY + 奖金配免税 T-Bills 如何自然稀释单一个股集中度</span>
        </div>
        <span class="num" style="font-size:15px; font-weight:500; color:var(--accent);">
          第 ${sb.years} 年末预计：${formatMoney(convertDisplay(finalRow.endTotal), ui.currency)}
        </span>
      </div>

      <div class="form-grid" style="margin-bottom:14px;">
        <div>
          <label class="field-label">推演年限 (${sb.years} 年)</label>
          <input type="range" min="3" max="10" value="${sb.years}" id="sbYears" style="width:100%; accent-color:var(--accent);" />
        </div>
        <div>
          <label class="field-label">月定投 SPY (USD)</label>
          <input type="number" class="input-field num" id="sbMonthly" value="${sb.monthlyUsd}" />
        </div>
        <div>
          <label class="field-label">年度奖金总额 (70/30分流)</label>
          <input type="number" class="input-field num" id="sbBonus" value="${sb.annualBonusUsd}" />
        </div>
        <div>
          <label class="field-label">假设标普年化 %</label>
          <input type="number" step="0.5" class="input-field num" id="sbCoreCagr" value="${sb.coreCagr}" />
        </div>
      </div>

      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>年度</th>
              <th class="align-right">累计本金</th>
              <th class="align-right">期末总资产</th>
              <th class="align-right">累计净收益</th>
              <th class="align-right">B池美债储备</th>
              <th class="align-right">直持 MSFT 占比 (含穿透)</th>
            </tr>
          </thead>
          <tbody>
            ${yearlyRows.map(r => `
              <tr>
                <td class="num">第 ${r.year} 年</td>
                <td class="align-right num">${formatMoney(convertDisplay(r.cumInvested), ui.currency)}</td>
                <td class="align-right num"><strong>${formatMoney(convertDisplay(r.endTotal), ui.currency)}</strong></td>
                <td class="align-right num gain">${formatMoney(convertDisplay(r.profit), ui.currency, true)}</td>
                <td class="align-right num">${formatMoney(convertDisplay(r.tbillVal), ui.currency)}</td>
                <td class="align-right num">${r.directSatShare.toFixed(1)}% <span class="muted">(${r.lookThroughSat.toFixed(1)}%)</span></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">卫星个股远期盈利 (EPS) × 市盈率 (P/E) 估值定位矩阵（示例）</h2>
          <span class="card-subtitle">演示如何用远期 EPS 与 P/E 区间设定买入/减仓参考边界</span>
        </div>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>NTM EPS \\ 远期 P/E</th>
              ${peList.map(pe => `<th class="align-right num">${pe}x PE</th>`).join('')}
            </tr>
          </thead>
          <tbody>
            ${epsList.map(eps => `
              <tr>
                <td class="num"><strong>$${eps.toFixed(1)}</strong> ${eps === 13.0 ? '<span class="tag-pill">当前市场一致预期</span>' : ''}</td>
                ${peList.map(pe => {
                  const p = eps * pe;
                  let tag = '';
                  if (p <= 340) tag = 'warn-text';
                  else if (p >= 600) tag = 'gain';
                  return `<td class="align-right num ${tag}">$${p.toFixed(0)}</td>`;
                }).join('')}
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
      <div class="footnote-box">
        金色数字为 <span class="num">≤ $340</span> 极端错杀补仓触发区；绿色数字为 <span class="num">≥ $600</span> 高位分批减仓参考区；中间区间维持 5 股静默持有。
      </div>
    </section>
  `;
}

function bindSandboxEvents() {
  const bind = (id, field) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', () => {
      ui.sandbox[field] = Number(el.value) || 0;
      renderApp();
    });
  };
  bind('sbYears', 'years');
  bind('sbMonthly', 'monthlyUsd');
  bind('sbBonus', 'annualBonusUsd');
  bind('sbCoreCagr', 'coreCagr');
}

/* ==========================================================================
   轻量弹窗交互（完成本月定投 / 一键记入在途资金建仓 / 快速更新价格 / 补录股息）
   ========================================================================== */
function showModal(innerHtml, onMount) {
  const host = document.getElementById('modalHost');
  host.innerHTML = `
    <div class="modal-backdrop" id="modalBackdrop">
      <div class="modal-card">
        ${innerHtml}
      </div>
    </div>
  `;
  host.classList.remove('hidden');
  document.getElementById('modalBackdrop').addEventListener('click', (e) => {
    if (e.target.id === 'modalBackdrop') closeModal();
  });
  if (onMount) onMount();
}

function closeModal() {
  const host = document.getElementById('modalHost');
  host.classList.add('hidden');
  host.innerHTML = '';
}

function openCompleteCycleModal() {
  const curCore = appState.market?.quotes?.SPY?.price || 600;
  showModal(`
    <h3 class="card-title" style="margin-bottom:10px;">标记本月定投已完成</h3>
    <div style="margin-bottom:12px;">
      <label class="field-label">记录本月 SPY 实际成交均价 (USD)</label>
      <input type="number" step="0.01" class="input-field num" id="modalFillPrice" value="${curCore}" />
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn-outline" id="modalCancel">取消</button>
      <button type="button" class="btn-primary" id="modalConfirm">确认完成</button>
    </div>
  `, () => {
    document.getElementById('modalCancel').addEventListener('click', closeModal);
    document.getElementById('modalConfirm').addEventListener('click', () => {
      const fp = Number(document.getElementById('modalFillPrice').value) || curCore;
      appState.monthlyCycle.completed = true;
      appState.monthlyCycle.completedAt = getTodayStr().slice(5);
      appState.monthlyCycle.actualFillPrice = fp;
      (appState.monthlyCycle.todos || []).forEach(t => { t.done = true; });
      saveState();
      closeModal();
      renderApp();
    });
  });
}

function openConvertAchModal(summary) {
  const balances = (appState.cashBalances || []).filter(c => c.status === 'in_transit' && c.amountUsd > 0);
  if (!balances.length) return;
  const options = balances.map((balance, i) => `<option value="${i}">${escapeHtml(balance.account || '未命名账户')} · ${formatMoney(balance.amountUsd, 'USD')}</option>`).join('');
  const core = summary.holdings.filter(holding => holding.category === 'core' && holding.quantity > 0);
  const initialSymbol = core.length === 1 ? core[0].symbol : '';
  showModal(`
    <h3 class="card-title" style="margin-bottom:8px;">从在途资金记入已成交买入</h3>
    <div class="muted" style="font-size:12px; margin-bottom:12px;">选择真实账户，填写实际标的和成交价。只扣减该笔在途余额。</div>
    <div class="form-grid" style="margin-bottom:14px;">
      <div>
        <label class="field-label" for="achAccount">资金账户</label>
        <select class="input-field" id="achAccount">${options}</select>
      </div>
      <div>
        <label class="field-label" for="achSymbol">实际成交标的</label>
        <input type="text" class="input-field num" id="achSymbol" value="${escapeHtml(initialSymbol)}" />
      </div>
      <div>
        <label class="field-label">买入总金额 (USD)</label>
        <input type="number" step="0.01" class="input-field num" id="achBuyAmt" value="${Number(balances[0].amountUsd).toFixed(2)}" />
      </div>
      <div>
        <label class="field-label">实际成交单价 (USD)</label>
        <input type="number" step="0.01" class="input-field num" id="achBuyPrice" />
      </div>
    </div>
    <div id="achStatus" role="status" class="loss"></div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn-outline" id="modalCancel">取消</button>
      <button type="button" class="btn-primary" id="modalConfirmAch">确认写入持仓</button>
    </div>
  `, () => {
    document.getElementById('modalCancel').addEventListener('click', closeModal);
    const accountInput = document.getElementById('achAccount');
    const amountInput = document.getElementById('achBuyAmt');
    accountInput.addEventListener('change', () => {
      amountInput.value = Number(balances[Number(accountInput.value)].amountUsd).toFixed(2);
    });
    document.getElementById('modalConfirmAch').addEventListener('click', () => {
      const balance = balances[Number(accountInput.value)];
      const symbol = document.getElementById('achSymbol').value.trim().toUpperCase();
      const amt = Number(amountInput.value);
      const price = Number(document.getElementById('achBuyPrice').value);
      if (!appState.cashBalances.includes(balance) || !balance.account || !/^[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(symbol)
          || !Number.isFinite(amt) || amt <= 0 || amt > balance.amountUsd
          || !Number.isFinite(price) || price <= 0) {
        document.getElementById('achStatus').textContent = '请选择有效资金账户，核对标的、成交价及金额，并确保金额未超过该笔余额。';
        return;
      }
      const qty = amt / price;

      appState.transactions.push({
        id: `tx-ach-core-${Date.now()}`,
        date: getTodayStr(),
        account: balance.account,
        action: 'Buy',
        symbol,
        description: symbol,
        quantity: qty,
        price,
        fees: 0,
        amount: -amt,
        fxCnyAtTx: ui.fxInfo.rate
      });
      if (!Object.hasOwn(appState.market.quotes, symbol)) {
        appState.market.quotes[symbol] = { name: symbol, category: 'core', price };
      }
      balance.amountUsd = Number((balance.amountUsd - amt).toFixed(2));
      appState.cashBalances = appState.cashBalances.filter(item => item.amountUsd > 0.005);
      if (appState.monthlyCycle?.todos?.[0]) appState.monthlyCycle.todos[0].done = true;
      recordHistoryPoint();
      saveState();
      closeModal();
      renderApp();
    });
  });
}

function openEditSpEpsModal() {
  if (!appState.market) appState.market = { quotes: {}, sp500: {} };
  if (!appState.market.sp500) appState.market.sp500 = {};
  const sp = appState.market.sp500;
  const curSp = Number(sp.current) || 7047;
  const high52w = Number(sp.high52w) || 7816;
  const epsBase = Number(sp.forwardEpsConsensus) || 280;
  const previewPe = (curSp / epsBase).toFixed(1);

  showModal(`
    <h3 class="card-title" style="margin-bottom:6px;">调整标普 500 一致预期远期 EPS 基准</h3>
    <div class="muted" style="font-size:12px; margin-bottom:12px;">
      红绿灯远期 P/E 由「标普 500 现值 ÷ 一致预期远期 EPS」自动推算。每季度财报季结束后，可在此更新市场一致预期 EPS（如 FactSet / Yardeni 口径）。
    </div>
    <div class="form-grid" style="margin-bottom:12px;">
      <div>
        <label class="field-label">当前标普 500 现值</label>
        <input type="number" step="1" class="input-field num" id="epsSpCur" value="${curSp}" />
      </div>
      <div>
        <label class="field-label">一致预期远期 EPS ($)</label>
        <input type="number" step="0.5" class="input-field num" id="epsBaseInput" value="${epsBase}" />
      </div>
      <div>
        <label class="field-label">标普 52 周最高点</label>
        <input type="number" step="1" class="input-field num" id="epsSpHigh" value="${high52w}" />
      </div>
    </div>
    <div class="footnote-box" id="epsPreviewBox" style="margin-top:0; margin-bottom:14px;">
      推算远期 P/E：<strong class="num">${previewPe}x</strong>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn-outline" id="modalCancel">取消</button>
      <button type="button" class="btn-primary" id="modalSaveEps">保存基准并重算红绿灯</button>
    </div>
  `, () => {
    const curInput = document.getElementById('epsSpCur');
    const epsInput = document.getElementById('epsBaseInput');
    const highInput = document.getElementById('epsSpHigh');
    const previewBox = document.getElementById('epsPreviewBox');

    const refreshPreview = () => {
      const c = Number(curInput.value) || curSp;
      const e = Number(epsInput.value) || epsBase;
      const h = Number(highInput.value) || high52w;
      const pe = e > 0 ? Number((c / e).toFixed(1)) : 0;
      const sig = evaluateTrafficLight({ current: c, high52w: h, forwardEpsConsensus: e, forwardPe: pe });
      previewBox.innerHTML = `推算远期 P/E：<strong class="num">${pe.toFixed(1)}x</strong> · 对应灯色：<strong>${escapeHtml(sig.badge)}</strong>`;
    };
    curInput.addEventListener('input', refreshPreview);
    epsInput.addEventListener('input', refreshPreview);
    highInput.addEventListener('input', refreshPreview);
    refreshPreview();

    document.getElementById('modalCancel').addEventListener('click', closeModal);
    document.getElementById('modalSaveEps').addEventListener('click', () => {
      const c = Number(curInput.value) || curSp;
      const e = Number(epsInput.value) || epsBase;
      const h = Number(highInput.value) || high52w;
      if (e <= 0) return;
      sp.current = c;
      sp.high52w = h;
      sp.forwardEpsConsensus = e;
      sp.forwardPe = Number((c / e).toFixed(1));
      saveState();
      closeModal();
      renderApp();
    });
  });
}

function openQuickQuoteModal() {
  if (!appState.market) appState.market = { quotes: {}, sp500: {} };
  if (!appState.market.quotes) appState.market.quotes = {};
  if (!appState.market.sp500) appState.market.sp500 = {};
  const q = appState.market.quotes;
  const sp = appState.market.sp500;
  const syms = collectLedgerSymbols(appState);
  const epsBase = Number(sp.forwardEpsConsensus) || 280;
  const curSp = Number(sp.current) || 7047;
  const curHigh = Number(sp.high52w) || 7816;
  const curPe = Number(sp.forwardPe) || Number((curSp / epsBase).toFixed(1));

  const symFieldsHtml = syms.map(sym => `
      <div>
        <label class="field-label">${escapeHtml(sym)} 现价 ($)</label>
        <input type="number" step="0.01" class="input-field num" data-qq-sym="${escapeHtml(sym)}" value="${Number(q[sym]?.price) || ''}" />
      </div>
  `).join('');

  showModal(`
    <h3 class="card-title" style="margin-bottom:8px;">更新最新收盘价与标普红绿灯指标</h3>
    <div class="form-grid" style="margin-bottom:12px;">
      ${symFieldsHtml}
      <div>
        <label class="field-label">标普500 指数现值</label>
        <input type="number" step="1" class="input-field num" id="qqSpCur" value="${curSp}" />
      </div>
      <div>
        <label class="field-label">标普 52 周最高点</label>
        <input type="number" step="1" class="input-field num" id="qqSpHigh" value="${curHigh}" />
      </div>
      <div>
        <label class="field-label">一致预期远期 EPS ($)</label>
        <input type="number" step="0.5" class="input-field num" id="qqSpEps" value="${epsBase}" />
      </div>
      <div>
        <label class="field-label">标普远期 P/E (倍)</label>
        <input type="number" step="0.1" class="input-field num" id="qqSpPe" value="${curPe}" />
      </div>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn-outline" id="modalCancel">取消</button>
      <button type="button" class="btn-primary" id="modalSaveQuote">更新并重算灯色</button>
    </div>
  `, () => {
    const spCurEl = document.getElementById('qqSpCur');
    const spEpsEl = document.getElementById('qqSpEps');
    const spPeEl = document.getElementById('qqSpPe');
    const syncPe = () => {
      const c = Number(spCurEl.value);
      const e = Number(spEpsEl.value);
      if (c > 0 && e > 0) spPeEl.value = (c / e).toFixed(1);
    };
    spCurEl.addEventListener('input', syncPe);
    spEpsEl.addEventListener('input', syncPe);

    document.getElementById('modalCancel').addEventListener('click', closeModal);
    document.getElementById('modalSaveQuote').addEventListener('click', () => {
      document.querySelectorAll('[data-qq-sym]').forEach(input => {
        const sym = input.dataset.qqSym;
        const val = Number(input.value);
        if (val > 0) {
          if (!q[sym]) {
            q[sym] = { name: sym, category: sym === 'SPY' ? 'core' : (sym === 'BIL' ? 'cash' : 'satellite') };
          }
          q[sym].price = val;
        }
      });
      sp.current = Number(spCurEl.value) || sp.current;
      sp.high52w = Number(document.getElementById('qqSpHigh').value) || sp.high52w;
      const newEps = Number(spEpsEl.value);
      if (newEps > 0) sp.forwardEpsConsensus = newEps;
      sp.forwardPe = Number(spPeEl.value) || (sp.current && sp.forwardEpsConsensus ? Number((sp.current / sp.forwardEpsConsensus).toFixed(1)) : sp.forwardPe);
      appState.market.asOf = getTodayStr();
      recordHistoryPoint();
      saveState();
      closeModal();
      renderApp();
    });
  });
}

function openAddDividendModal() {
  showModal(`
    <h3 class="card-title" style="margin-bottom:10px;">手动补录股息或国库券利息</h3>
    <div class="form-grid" style="margin-bottom:12px;">
      <div>
        <label class="field-label">日期</label>
        <input type="date" class="input-field num" id="mdDate" value="${getTodayStr()}" />
      </div>
      <div>
        <label class="field-label">标的 (SPY / MSFT / T-BILL)</label>
        <input type="text" class="input-field num" id="mdSym" value="SPY" />
      </div>
      <div>
        <label class="field-label">税前金额 (USD)</label>
        <input type="number" step="0.01" class="input-field num" id="mdGross" value="3.50" />
      </div>
      <div>
        <label class="field-label">预扣税 (USD, T-bill填0)</label>
        <input type="number" step="0.01" class="input-field num" id="mdTax" value="0.35" />
      </div>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn-outline" id="modalCancel">取消</button>
      <button type="button" class="btn-primary" id="modalSaveDiv">保存记录</button>
    </div>
  `, () => {
    document.getElementById('modalCancel').addEventListener('click', closeModal);
    document.getElementById('modalSaveDiv').addEventListener('click', () => {
      const date = document.getElementById('mdDate').value || getTodayStr();
      const sym = (document.getElementById('mdSym').value || 'SPY').trim().toUpperCase();
      const gross = Math.max(0, Number(document.getElementById('mdGross').value) || 0);
      const tax = Math.max(0, Number(document.getElementById('mdTax').value) || 0);
      appState.dividends.push({
        id: `manual-div-${Date.now()}`,
        date,
        symbol: sym,
        sourceType: sym.includes('BILL') ? 'tbill' : (sym === 'SPY' ? 'core' : 'stock'),
        grossUsd: gross,
        withholdingUsd: tax,
        netUsd: Math.max(0, gross - tax)
      });
      saveState();
      closeModal();
      renderApp();
    });
  });
}

/* ==========================================================================
   启动初始化
   ========================================================================== */
async function bootstrap() {
  loadPrefs();
  await loadInitialState();

  // 顶栏全局事件绑定
  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      ui.tab = btn.dataset.tab;
      renderApp();
    });
  });

  document.querySelectorAll('[data-curr]').forEach(btn => {
    btn.addEventListener('click', () => {
      ui.currency = btn.dataset.curr;
      savePrefs();
      renderApp();
    });
  });

  document.querySelectorAll('[data-swatch]').forEach(btn => {
    btn.addEventListener('click', () => {
      ui.accent = btn.dataset.swatch;
      applyThemeAttributes();
      savePrefs();
      renderApp();
    });
  });

  const modeBtn = document.getElementById('btnToggleMode');
  if (modeBtn) {
    modeBtn.addEventListener('click', () => {
      ui.mode = ui.mode === 'light' ? 'dark' : 'light';
      applyThemeAttributes();
      savePrefs();
      renderApp();
    });
  }

  renderApp();

  const liveBtn = document.getElementById('btnLiveSync');
  if (liveBtn) {
    liveBtn.addEventListener('click', () => runLiveSync(true));
  }

  // 首次打开：并行拉取实时美股行情 + 当日汇率
  await runLiveSync(false);

  // 页面可见时每 5 分钟自动刷新；切回标签页时立即补刷
  setInterval(() => {
    if (document.visibilityState === 'visible') runLiveSync(false);
  }, 5 * 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') runLiveSync(false);
  });
}

let liveSyncInFlight = false;
async function runLiveSync(forceFx) {
  if (liveSyncInFlight || !appState) return;
  if (!forceFx && document.activeElement?.matches('#gistTokenInput, #gistPassphraseInput, #gistIdInput')) return;
  liveSyncInFlight = true;
  const ledgerAtStart = appState;
  const includeHoldings = ui.liveHoldingsQuotes;
  let retryWithCurrentState = false;
  const targetSymbols = ui.liveHoldingsQuotes ? collectLedgerSymbols(appState) : [];
  ui.liveSync = { ...ui.liveSync, status: 'loading', includesHoldings: targetSymbols.length > 0 };
  renderApp();

  try {
    const initialMarket = baseServerState?.market;
    const [fxData, live] = await Promise.all([
      fetchDailyUsdCny(appState.market?.fxUsdCnyFallback || 7.20, forceFx,
        appState.market?.fxAsOf || appState.market?.asOf || initialMarket?.fxAsOf || initialMarket?.asOf),
      fetchLiveUsMarketData(targetSymbols)
    ]);
    if (ledgerAtStart !== appState || includeHoldings !== ui.liveHoldingsQuotes) {
      retryWithCurrentState = true;
      return;
    }
    ui.fxInfo = fxData;
    if (live.sp500 || Object.keys(live.quotes || {}).length) {
      const changed = applyLiveMarketToState(appState, { ...live, ok: live.ok && targetSymbols.length > 0 });
      if (live.ok && targetSymbols.length > 0) recordHistoryPoint();
      if (changed) saveState();
      let status = 'ok';
      if (live.fromCache) status = 'cache';
      else if (live.partial) status = 'partial';
      ui.liveSync = {
        status,
        time: live.syncedAtTime || '',
        date: live.syncedDate || '',
        source: live.source || 'TradingView',
        missing: live.missing || [],
        delay: live.delayLabel || '报价延迟未知',
        includesHoldings: targetSymbols.length > 0
      };
    } else {
      ui.liveSync = { status: 'error', includesHoldings: targetSymbols.length > 0 };
    }
  } catch (_) {
    ui.liveSync = { status: 'error', includesHoldings: targetSymbols.length > 0 };
  } finally {
    liveSyncInFlight = false;
    renderApp();
    if (retryWithCurrentState) runLiveSync(false);
  }
}

bootstrap();
