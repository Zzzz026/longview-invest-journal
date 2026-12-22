/* ==========================================================================
   Aster · 主应用控制器 (scripts/app.js)
   融合《自用投资平台 · 设计规范 v1》与五色红绿灯 / 卫星个股护栏 / 双池美债策略
   ========================================================================== */

import {
  formatMoney,
  formatPct,
  formatQty,
  computePortfolioSummary,
  reconcilePositions,
  indexSignal,
  setReport,
  validReport,
  planFunds,
  previewStrategy,
  previewContributions,
  projectGoal,
  confirmedRound,
  validAccumulation,
  snapshotDrawdown,
  defenseTiers
} from './finance.js?v=20261222-5';
import { parseSchwabCsvPreview, readPlan } from './csv-parser.js?v=20261222-5';
import {
  getLocalDateStr,
  collectLedgerSymbols,
  fetchDailyUsdCny,
  fetchHistoricalUsdCny,
  fetchUsdCnyForDates,
  fetchLiveUsMarketData,
  fetchMacroQuotes,
  fetchPublicIndex,
  applyLiveMarketToState
} from './market-fx.js?v=20261222-5';
import {
  TRUST_MARKER, trustId, rememberDevice, recallDevice, forgetDevice,
  loadGistSyncConfig,
  saveGistSyncConfig,
  clearGistSyncConfig,
  pushLedgerToGist,
  pullLedgerFromGist
} from './cloud-sync.js?v=20261222-5';
import {
  renderInvestedVsValueSvg,
  renderHoldingPriceSvg,
  renderMonthlyIncomeBarsSvg
} from './charts.js?v=20261222-5';

const STORAGE_STATE_KEY = 'longview_private_ledger_v1';
const STORAGE_PREFS_KEY = 'longview_ui_prefs_v1';

const ui = {
  tab: 'overview', selectedSymbol: '', period: '',
  currency: 'USD',          // 'USD' | 'CNY'
  mode: 'light',            // 'light' | 'dark'
  accent: 'pine',           // 'pine' | 'celadon' | 'slate'
  liveHoldingsQuotes: false,
  showHomeChart: false,     // 默认隐藏首页趋势图（遵从用户偏好）
  fxInfo: { rate: 7.20, asOf: '01-15', source: '示例基准' },
  liveSync: { status: 'idle', time: '', source: '', includesHoldings: false },
  csvPreview: null,
  csvError: null,
  backupStatus: '',
  gistSync: { busy: false, status: '', tone: 'muted' },
  sandbox: { years: 5, monthlyUsd: null, annualBonusUsd: 0, coreCagr: 5, extra: 0, shock: -20, fxShock: 0 }
};

let baseServerState = null;
let appState = null;

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (Array.isArray(p.sections)) ui.sections = [...new Set(p.sections)];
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
      ...JSON.parse(localStorage.getItem(STORAGE_PREFS_KEY) || '{}'), sections: ui.sections,
      currency: ui.currency,
      mode: ui.mode,
      accent: ui.accent,
      nearPct: watch.near, desktopLights: watch.desktop, closeOnly:watch.closeOnly,
      allowHoldingSymbolRequests: ui.liveHoldingsQuotes
    }));
  } catch (_) { notice('偏好未保存，请检查浏览器存储权限。'); }
}

function applyThemeAttributes() {
  document.documentElement.setAttribute('data-mode', ui.mode);
  document.documentElement.setAttribute('data-accent', ui.accent);
}

function notice(message = '') {
  const bar = document.getElementById('saveNotice');
  bar.textContent = message;
  bar.classList.toggle('hidden', !message);
}

let blocked = false;
let storedVersion = null;
function storeLedger(next) {
  if (localStorage.getItem(STORAGE_STATE_KEY) !== storedVersion) {
    blocked = true;
    notice('其他页面已更新账本，已暂停写入。请先导出当前页面的修改，再刷新核对。');
    throw new Error('本机账本已变化，请刷新后核对。');
  }
  const serialized = JSON.stringify(next);
  localStorage.setItem(STORAGE_STATE_KEY, serialized);
  storedVersion = serialized;
}

function saveState() {
  try {
    if (blocked) throw new Error();
    storeLedger(appState);
    notice();
    return true;
  } catch (_) {
    if (session) lockSession('保存失败，自动同步已锁定');
    if (!blocked) notice('保存失败。更改仅在本页有效，请先导出备份，再检查本机存储。');
    return false;
  }
}

// 公开汇率取不到时，用账本最近一笔真实汇率，不退回写死的示例值。
function ledgerFx() {
  const rows=[...(appState?.capitalFlows || []),...(appState?.transactions || [])]
    .filter(t=>Number(t.fxCnyAtTx)>1 && /^\d{4}-\d{2}-\d{2}$/.test(t.date || '')).sort((a,b)=>a.date.localeCompare(b.date));
  const last=rows.at(-1);
  return last ? {rate:Number(last.fxCnyAtTx),asOf:last.date,source:'账本最近汇率'} : null;
}

async function loadInitialState() {
  try {
    const res = await fetch('./portfolio.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error();
    baseServerState = await res.json();
  } catch (_) {
    notice('空白模板暂时不可用，请检查连接后刷新。已保留本机账本。');
    throw new Error('无法读取模板');
  }
  appState = structuredClone(baseServerState);
  try {
    const raw = localStorage.getItem(STORAGE_STATE_KEY);
    storedVersion = raw;
    if (raw !== null) appState = prepareBackup(raw);
    if (ledgerFx()) ui.fxInfo = ledgerFx();
  } catch (_) {
    blocked = true;
    notice('无法读取原账本，已停止自动保存。请检查浏览器存储，勿覆盖原始数据。');
  }
}

function prepareBackup(json) {
  const backup = JSON.parse(json);
  const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const listKeys = ['capitalFlows', 'cashBalances', 'transactions', 'tbills', 'dividends', 'historySnapshots'];
  if (!isRecord(backup) || typeof backup.schemaVersion !== 'string' || !isRecord(backup.settings)
      || !isRecord(backup.market) || !isRecord(backup.market.quotes)
      || !listKeys.every(key => Array.isArray(backup[key]) && backup[key].every(isRecord))) {
    throw new Error('文件格式不符，请选择Aster导出的账本 JSON。');
  }
  const next = {
    ...structuredClone(baseServerState), ...backup,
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
  if (!validPlan(next.settings) || !validAccumulation(next.settings)) throw new Error('请核对定投策略设置');
  if ((next.transfers != null && (!Array.isArray(next.transfers) || !next.transfers.every(isRecord))) ||
      (next.journal != null && (!Array.isArray(next.journal) || !next.journal.every(isRecord))) ||
      (next.planLog != null && !isRecord(next.planLog)) ||
      (next.settings.categories != null && !isRecord(next.settings.categories)) ||
      (next.settings.rules != null && !isRecord(next.settings.rules))) throw new Error('请核对手记和配置格式');
  if (next.transactions.some(t=>t.reserveAllocation!=null && !validReserve(t,t.reserveAllocation))) throw new Error('请核对加仓标记');
  if (next.tbills.some(b=>{
    const r=b.redemption;
    return r!=null && (!isRecord(r) || typeof r.confirmedOn!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.confirmedOn)
      || r.confirmedOn<b.maturityDate || typeof r.cashIncluded!=='boolean' || !Number.isFinite(r.creditedUsd)
      || (r.cashIncluded ? r.creditedUsd!==0 : !(r.creditedUsd>0 && r.creditedUsd<=b.faceValueUsd)));
  })) throw new Error('请核对短债兑付记录');
  const pc=next.positionsCheck;
  if (pc!=null && (!isRecord(pc) || !/^\d{4}-\d{2}-\d{2}$/.test(pc.date) || !isRecord(pc.quantities)
      || !Object.values(pc.quantities).every(Number.isFinite)
      || !Array.isArray(pc.skipped) || !pc.skipped.every(s=>typeof s==='string'))) throw new Error('请核对持仓核对记录');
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
function renderApp(reason) {
  if (!appState) return;
  updatePending();
  const todayStr = getTodayStr();
  const summary = computePortfolioSummary(appState, ui.fxInfo.rate, todayStr);


  // 顶部栏状态同步
  document.querySelectorAll('.nav-tab').forEach(btn => {
    const chosen = btn.dataset.tab === (['settings','sandbox','income','trial','growth','info','wealth'].includes(ui.tab) ? 'more' : ui.tab);
    btn.classList.toggle('active',chosen);
    btn.setAttribute('aria-current',chosen ? 'page' : 'false');
  });
  document.querySelectorAll('[data-curr]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.curr === ui.currency);
    btn.setAttribute('aria-pressed',String(btn.dataset.curr === ui.currency));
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
      : '仅查公共指数和汇率，持仓使用导入快照（可在「导入与账本」开启个股自动拉取）';
  }
  const footerQuote = document.getElementById('footerQuoteInfo');
  if (footerQuote) {
    footerQuote.textContent = holdingsLiveActive
      ? '持仓与指数联网更新（仅发本地代码） · 本机账本'
      : '持仓使用本机报价 · 指数和汇率联网更新';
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

  // 版本号取自当前实际运行的脚本地址，缓存了旧版时会显示旧版本。
  const footerVersion = document.getElementById('footerVersion');
  if (footerVersion) footerVersion.textContent = '版本 ' + (new URL(import.meta.url).searchParams.get('v') || '未知');

  // 页脚汇率与更新时间（规范第 4 节）
  const footerFx = document.getElementById('footerFxInfo');
  if (footerFx) {
    const fxDate = ui.fxInfo.asOf || '日期未知';
    footerFx.textContent = `汇率 ${ui.fxInfo.rate.toFixed(4)} (${ui.fxInfo.source}) · ${fxDate}`;
  }

  if (reason === 'refresh' && (['import','settings','review','sandbox','trial','growth','wealth'].includes(ui.tab) || document.activeElement?.matches('textarea,input,select'))) return;
  const main = document.getElementById('mainView');
  if (get('btnJumpImport')) get('btnJumpImport').onclick = () => navigate('import');
  if (['review','more','settings'].includes(ui.tab)) {
    main.innerHTML = ui.tab === 'review' ? renderReview(summary) : ui.tab === 'more' ? renderMore() : renderSettings(summary);
    bindTools(summary);
    return;
  }
  if (ui.tab==='info') {
    main.innerHTML=renderInfo(summary,todayStr);
    refreshMacro();
    return;
  }
  if (ui.tab==='wealth') {
    if (!get('goalForm')) openWealth(summary);
    return;
  }
  if (ui.tab === 'growth') {
    if (!get('growthForm')) openGrowth(summary);
    return;
  }
  if (ui.tab === 'trial') {
    if (!get('trialForm')) openTrial(summary);
    return;
  }
  if (ui.tab === 'overview') {
    main.innerHTML = renderOverviewTab(summary, todayStr);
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

  document.querySelectorAll('.data-table').forEach(table=>{
    const headings=[...table.querySelectorAll('th')].map(th=>th.textContent);
    table.querySelectorAll('tbody tr').forEach(row=>[...row.cells].forEach((td,i)=>{
      if (td.colSpan===1) td.dataset.label=headings[i];
    }));
  });
}

/* ==========================================================================
   1. 首页（总览）— 严格遵循《设计规范 v1》5.1 + 默认隐藏趋势图
   ========================================================================== */
const groups = { core: '核心资产', satellite: '卫星资产', cash: '防守资产' };
const money = (value, sign = false) => formatMoney(convertDisplay(Number(value)), ui.currency, sign);
const tone = value => value > 0 ? 'gain' : value < 0 ? 'loss' : 'muted';
const esc = escapeHtml;
const nav = (tab, label, cls = 'btn-link') => `<button type="button" class="${cls}" data-go="${tab}">${label}</button>`;
const heading = (title, right = '') => `<div class="card-header"><h2 class="card-title">${title}</h2>${right}</div>`;
const metric = (title, value, cls = '') => `<div><div class="metric-label">${title}</div><strong class="metric-mid num ${cls}">${value}</strong></div>`;
const field = (id, title, value = '', type = 'number', attrs = '') => `<label><span class="field-label">${title}</span><input class="input-field" id="${id}" type="${type}" value="${esc(value)}" ${type === 'number' ? 'step="any"' : ''} ${attrs}></label>`;
const get = id => document.getElementById(id);
const value = id => get(id).value.trim();
const num = id => Number(value(id));
const active = summary => summary.holdings.filter(h => h.quantity > 1e-8);
const monthKey = () => getTodayStr().slice(0, 7);
const cycleForMonth = () => {
  const old = appState.monthlyCycle || {};
  const key = monthKey();
  const prev = old.cycleKey || old.dueDate?.slice(0, 7);
  const current = !prev || prev === key;
  const day = Math.min(new Date(+key.slice(0, 4), +key.slice(5), 0).getDate(), appState.settings.monthlyDcaDay || 15);
  return {
    ...old, cycleKey: key, dueDate: current && old.dueDate || key + '-' + String(day).padStart(2, '0'),
    plannedUsd: (current && old.plannedUsd) || appState.settings.monthlyDcaAmountUsd || 0,
    completed: current && !!old.completed, completedAt: current ? old.completedAt : null,
    actualFillPrice: current ? old.actualFillPrice : null,
    todos: (old.todos || []).map(t => ({ ...t, done: current && !!t.done }))
  };
};

function overviewHoldings(summary, details = false) {
  const list = active(summary);
  if (!list.length) return `<p class="muted">尚无持仓记录。${nav('import','导入交易或手动记账 →')}</p>`;
  return list.map(h => {
    const q = appState.market.quotes[h.symbol] || {};
    const weight = summary.totalValueUsd > 0 ? h.marketValueUsd / summary.totalValueUsd * 100 : 0;
    const origin = h.quoted ? [q.origin || '账本报价', q.quoteDate].filter(Boolean).join(' · ') : '按成本暂估';
    const daily = details && h.dayChangePct != null && h.quoted;
    return `<button class="position" data-open-sym="${esc(h.symbol)}">
      <span><strong>${esc(h.symbol)}</strong><small>${groups[h.category] || '未分类'} · ${weight.toFixed(1)}%</small></span>
      <span>${money(h.marketValueUsd)}<small>市值 · ${formatQty(h.quantity)} 股</small></span>
      <span>${money(h.currentPrice)}<small>${esc(origin)}</small></span>
      <span class="${tone(h.quoted && h.returnPct)}">${h.quoted ? formatPct(h.returnPct) : '—'}<small>持仓回报</small></span>
      ${details ? `<span class="${tone(daily && h.dayChangePct)}">${daily ? formatPct(h.dayChangePct,2) : '—'}<small>当日涨跌</small></span>` : ''}
    </button>`;
  }).join('');
}

// 月度金额只覆盖所选月份。切换模式保留原设置和已核对轮次。
function budgetFor(cycle=cycleForMonth()) {
  const s=appState.settings;
  return s.accumulate && s.monthBudget?.cycleKey===cycle.cycleKey ?
    s.monthBudget.amountUsd : Number(cycle.plannedUsd)||0;
}

function savePlanEdit(patch) {
  if (blocked || ui.gistSync.busy) return alert('当前无法写入，请先核对账本和同步状态。');
  const next=structuredClone(appState);
  Object.assign(next.settings,patch);
  if (!validAccumulation(next.settings)) return alert('请检查计划数值和日期。');
  try {storeLedger(next);} catch (_) {return alert('计划未保存。请核对其他页面的修改后刷新。');}
  appState=next;
  lastEntry=null;
  get('indexNotice').hidden=true;
  closeModal();
  navigate('overview');
}

const defTarget = () => {
  const n = Number(appState?.settings?.targets?.cash);
  return Number.isFinite(n) && n > 0 && n <= 50 ? n : 10;
};

function phaseSetup() {
  const s=appState.settings, dt=defTarget();
  showModal(`<div class="trial" id="phaseSetup">
    ${heading('起步与积累','<small>可随时切回原策略</small>')}
    <p>先留生活资金。每月用已到账的结余规划；超出基础额的实际结余与年度奖金优先补满防守目标，余下全部投入核心。</p>
    <div class="split line">防守目标<strong>${dt}% · 全部可用于加仓</strong></div>
    <div class="split line">卫星上限<strong>10% · 不自动补仓</strong></div>
    <div class="split line">绿灯 / 黄灯 / 红灯<strong>基础额的 100% / 50% / 0%</strong></div>
    <p>防守优先留现金或过渡短债 ETF，达到短债门槛后再考虑一批或两批。每季度复核配置，不自动切换比例。</p>
    ${field('phaseMin','单笔短债最低面值（美元，可留空）',s.billMinimumUsd || '','number','min="0" inputmode="decimal"')}
    <details><summary>回撤与加仓规则</summary>
      <p>首次收盘回撤达到 10% 时，核对并锁定高点和已有储备。仅定投日按前收盘回撤 10% / 15% 加到 1.5 / 2 倍，额外部分累计最多占储备 30%。</p>
      <p>20% 起保持 1 倍定投，剩余储备按 20%、25%、30%、40% 四档分配 25%、20%、20%、35%。每档只触发一次。退出紫灯取消旧欠额，收复锁定高点才重置。</p>
      <p>回撤优先。其他情况按远期 PE 判断，达到 24 倍为黄灯（基础额 50%），超过 26 倍为红灯（基础额暂停投核心、全部转入防守）。</p>
    </details>
    <small>原有目标和五色阈值保留。切换只改变计划和提醒，不下单、不改持仓。设置会随下一次手动加密同步传递。</small>
    <div class="actions"><button class="btn-primary" id="enablePhase">${s.accumulate?'保存起步设置':'启用起步模式'}</button>
      ${s.accumulate?'<button class="btn-outline" id="disablePhase">切回原策略</button>':''}<button class="btn-link" id="cancelPhase">取消</button></div>
  </div>`,()=>{
    get('cancelPhase').onclick=closeModal;
    get('enablePhase').onclick=()=>{
      if (!get('phaseMin').reportValidity()) return;
      savePlanEdit({accumulate:true,billMinimumUsd:num('phaseMin')||null});
    };
    get('disablePhase')?.addEventListener('click',()=>savePlanEdit({accumulate:false}));
  });
}

function roundInfo(summary) {
  const cycle=cycleForMonth(),s=appState.settings;
  const round=s.accumulate?s.dipRound:null;
  const group=round && trialRounds(appState.transactions).get(round.roundStart);
  const budget=budgetFor(cycle);
  const draw=round?100*(1-round.closeLevel/round.peak):null;
  const option={budget,target:defTarget(),completed:cycle.completed,draw,pe:null,
    start:round?.budgetUsd,blue:(group?.blue||0)/100,paid:[20,25,30,40].map(n=>(group?.['p'+n]||0)/100),
    past:Math.max(round?.priorLevel||0,round?.expiredThrough||0),
    expiredThrough:round?.expiredThrough||0,catchup:group?.merged?'closed':'wait',
    blueDone:!!round && appState.transactions.some(t=>t.reserveAllocation?.roundStart===round.roundStart &&
      t.reserveAllocation.blue && t.date?.startsWith(cycle.cycleKey))};
  const calc=previewStrategy(appState,summary,option);
  return {cycle,round,group,budget,option,calc};
}

function marketDate() {
  const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
  return stamp=>{
    const p=Object.fromEntries(fmt.formatToParts(stamp).map(v=>[v.type,v.value]));
    return p.year+'-'+p.month+'-'+p.day;
  };
}

function openRound() {
  if (!appState.settings.accumulate) return;
  const summary=computePortfolioSummary(appState,ui.fxInfo.rate,getTodayStr());
  const {round,calc}=roundInfo(summary),m=watchData();
  const on=marketDate(),today=on(Date.now());
  const ready=m.valid && watch.live && !m.sp.cached && closingObservation(m.sp);
  const stamp=ready?on(m.sp.quotedAt):'';
  const canUse=ready && (!round || stamp>=round.closeOn);
  const maxBudget=Math.min(calc.start,calc.funded);
  showModal(`<form class="trial" id="roundForm" autocomplete="off">
    ${heading(round?'更新本轮收盘':'锁定回撤起点')}
    <small>仅使用已核对的美股常规交易收盘值。盘中报价不推进档位。${canUse?'已带入最近盘后报价，请对照行情确认交易日和点位。':'缺少可用盘后报价，请核对后手填。'}</small>
    ${round?`<p>始于 ${esc(round.roundStart)} · 高点 ${points(round.peak)} · 初始储备 ${formatMoney(round.budgetUsd)}。上次核对 ${esc(round.closeOn)}。</p>`:''}
    <div class="form-grid">
      ${field('roundDay','收盘交易日（美东）',canUse?stamp:'','date',`required max="${today}"`)}
      ${field('roundClose','收盘点位',canUse?m.current:'','number','required min="0.0001"')}
      ${round?'':field('roundHigh','当时的 52 周高点',canUse?m.high:'','number','required min="0.0001"')+
        field('roundCash','触发时已有储备（美元）',maxBudget,'number',`required min="0" max="${maxBudget}"`)}
    </div>
    ${round?'':`<small>当前核对上限 ${formatMoney(maxBudget)}，已剔除应急金与本月预留。含未到期短债估值，实际加仓另受已结算现金限制。若此前已成交，请先核对起始额度和标记。</small>`}
    <p id="roundPreview" role="status"></p>
    <label><input required type="checkbox" id="roundVerified"> 已核对交易日、收盘数据和本轮记录</label>
    <div class="actions"><button type="submit" class="btn-primary" id="roundSave">确认收盘</button><button type="button" class="btn-outline" id="roundCancel">取消</button></div>
  </form>`,()=>{
    const next=()=>{
      const date=value('roundDay');
      const hour=Number(new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'2-digit',hourCycle:'h23'}).format(Date.now()));
      if (date===today && hour<16 && !(canUse && stamp===date)) throw new Error('请等常规交易收盘后再确认。');
      return confirmedRound(round,{date,close:num('roundClose'),high:round?.peak??num('roundHigh'),
        budget:round?.budgetUsd??num('roundCash')},today);
    };
    const preview=()=>{
      const msg=get('roundPreview');
      try {
        const r=next();
        msg.textContent=!r?'收盘已收复锁定高点，确认后结束本轮。原成交标记继续保留。':
          '回撤 '+(100*(1-r.closeLevel/r.peak)).toFixed(2)+'% · '+(r.deepest?'本轮最深 '+r.deepest+'% 档':'未进紫灯')+
          (r.expiredThrough?' · '+r.expiredThrough+'% 及更浅档不再补买':'');
        get('roundSave').textContent=r?'确认收盘':'结束本轮';
      } catch(e) {msg.textContent=e.message;}
    };
    get('roundCancel').onclick=closeModal;
    get('roundForm').oninput=e=>{
      if (e.target.id!=='roundVerified') get('roundVerified').checked=false;
      preview();
    };
    get('roundForm').onsubmit=e=>{
      e.preventDefault();
      try {
        const r=next();
        if (r && !round && trialRounds(appState.transactions).has(r.roundStart))
          return alert('该日已有加仓记录。为避免重复扣减，请先核对成交标记。');
        savePlanEdit({dipRound:r});
      } catch(err) {get('roundPreview').textContent=err.message;}
    };
    preview();
  });
}

function todayPlan(summary) {
  const s=appState.settings,m=watchData(),today=getTodayStr();
  const phase=!!s.accumulate;
  const {round,budget,cycle,calc:r,option}=roundInfo(summary);
  const planned=s.monthBudget?.cycleKey===cycle.cycleKey && phase;
  const broker=planFunds(appState,summary,0,'green');
  const activeCore=appState.transactions.some(t=>s.coreSymbol && t.symbol===s.coreSymbol &&
    /buy/i.test(t.action) && t.date?.startsWith(cycle.cycleKey) &&
    tradeCents(t)>(t.reserveAllocation?reserveTotal(t.reserveAllocation):0));
  const bills=summary.tbills.filter(t=>!t.daysLeft).length;
  const check=previewContributions(summary,s,{savings:0,minimum:s.billMinimumUsd});
  const target=check.primaryPlan;
  const stage=!phase?'原策略':!check.net?'起步':target.gap>0?'积累储备':target.orders===2?'分批管理':target.orders===1?'单批管理':'现金起步';
  const risk=snapshotDrawdown(appState.historySnapshots);
  const due=today>=cycle.dueDate;
  const pause=planned && !budget;
  const sourceDay=round && m.sp.quotedAt && closingObservation(m.sp)?marketDate()(m.sp.quotedAt):'';
  const outdated=round && (sourceDay>round.closeOn ||
    (Date.parse(marketDate()(Date.now()))-Date.parse(round.closeOn))/86400000>4);
  const lockButton=`<button type="button" class="btn-link" data-round>${round?'更新收盘':'核对回撤起点'} →</button>`;
  const planButton=nav('growth','规划本月 →');
  const book=nav('import','核对账本 →');
  const [title,desc,link]=
    blocked ? ['本机保存已暂停','请先备份当前账本，核对其他页面的更改。',book]:
    bills ? ['核对短债兑付',bills+' 笔已到期。现金快照已包含兑付时，只移除短债估值。',book]:
    check.missingCash ? ['先核对应急资金','已结算现金低于账内应急预留，暂缓额外加仓。',book]:
    phase && r.invalid ? ['核对本轮加仓标记','已用金额超出分档或当前上限，请对照原成交。',book]:
    pause ? ['本月暂停新增投入','已保存本月零预算。下月恢复常规计划。',planButton]:
    !s.coreSymbol ? ['设置常规定投标的','已有买入按原分类保留，不自动当作定投或加仓。',nav('settings','设置计划 →')]:
    !budget ? ['先规划本月结余','收入到账后再分配，生活资金和在途款不算加仓现金。',planButton]:
    phase && !round && m.valid && m.drawdown<=-10+1e-9 ?
      ['核对首次回撤收盘','先锁定本轮高点与实际可用储备，盘中变化不触发档位。',lockButton]:
    round && m.valid && m.current>=round.peak ?
      ['核对是否收复高点','只有确认收盘达到锁定高点后才结束本轮。',lockButton]:
    outdated ? ['核对最近一次收盘','上次确认数据已不是最新，更新前暂不展示额外加仓金额。',lockButton]:
    round && r.light?.code==='purple' ?
      ['复核紫灯分档','核对最后一次已确认收盘、现金和账户风险。下一交易日复核，避免重复动用额度。',nav('trial','查看本轮 →')]:
    cycle.completed ? ['本月计划已完成','下次核对时先看短债到期和新增结余。',nav('review','查看复盘 →')]:
    activeCore ? ['本月已有核心买入','先核对成交，再标记本月计划完成，避免重复投入。',nav('review','核对成交 →')]:
    r.short ? ['准备本月定投资金','扣除应急金后，距离基础额还差 '+money(r.short)+'。在途资金需确认到账。',planButton]:
    due ? ['核对本月定投','计划日 '+cycle.dueDate+'。先核对最近收盘和实际成交，节假日按交易日调整。',nav('trial','核对计划 →')]:
    ['等待本月计划日',cycle.dueDate+' · 已预留基础额 '+money(budget)+'。',planButton];
  const alertRisk=risk && risk.draw>=30-1e-9;
  const guard=blocked || !!bills || !!check.missingCash || pause || r.invalid || !budget || !s.coreSymbol;
  const available=phase && !guard && !outdated?r.usable:0;
  const ratio=r.light?.code;
  const lockedInfo=round?`<div class="round-info">
    <div class="split"><strong>${ratio==='purple'?'紫灯':ratio==='blue'?'蓝灯':'已离开加仓区'} · ${esc(round.closeOn)} 已核对</strong>${link===lockButton?'':lockButton}</div>
    <small>锁定高点 ${points(round.peak)} · 收盘回撤 ${option.draw.toFixed(2)}% · 已用 ${money(r.used)} · 剩余 ${r.invalid?'请核对':money(r.left)}</small>
    <small>${outdated?'上次已确认收盘仅供复盘，请更新后再查看分档。':guard?'先核对计划和资金，暂停额外测算。':ratio==='purple'?
      '按该收盘可复核 '+money(r.extra)+' · 待补 '+money(r.owed)+'。已买部分请及时标记。':
      ratio==='blue'?(r.deepest?'进过紫灯后仅保留 1 倍。':option.blueDone?'本月已标记蓝灯加仓。':
        today===cycle.dueDate && round.closeOn<cycle.dueDate?'定投日前收盘参考 · 额外上限 '+money(r.extra)+'。':'只在定投日核对最近一次前收盘。'):'旧档位仍保留，收复高点后才重置。'}
      ${nav('trial','对照分档 →')}</small>
  </div>`:'';
  return `<div class="split"><span class="phase-name">今日安排 · ${stage}</span>
    <button type="button" class="btn-link" data-phase>${phase?'起步设置':'了解起步模式'} →</button></div>
    <div class="split today-task"><h2 class="card-title">${esc(title)}</h2>${link}</div>
    <small>${esc(desc)}</small>
    ${phase?`<div class="phase-numbers">
      ${metric(round?'本轮现金上限':'可锁定现金',outdated?'—':money(available))}
      ${metric('30 天到期面值',money(r.due))}
      ${metric('防守缺口',money(target.gap))}</div>
      <small>目标防守 ${check.primaryTarget}%，全部可用于蓝紫灯加仓 · 卫星上限 10%。
        ${target.orders==null?'未填短债门槛，先留现金。':target.orders===0?'未到单批门槛。':target.orders===1?'短债预算达到一批门槛。':'短债预算达到两批门槛。'}
        ${!round && !m.valid?'指数待更新。':''}${planned?'本月使用单独预算。':''}</small>
      ${!round && link!==lockButton?lockButton:''}${lockedInfo}
      ${!round && link!==planButton?planButton:''}
      ${risk?`<small class="${alertRisk?'warn-text':''}">账户快照回撤约 ${risk.draw.toFixed(1)}% · 截至 ${esc(risk.date)}。${alertRisk?'已达 30%，先复核生活资金与集中度。':'按历史快照扣除净入金估算。'}</small>`:'<small>至少两次有效资产快照后估算账户回撤。</small>'}
      ${check.weight>10.00001?`<small class="warn-text">卫星直接占比 ${check.weight.toFixed(1)}%，新增资金不自动补卫星。${nav('growth','查看稀释进度 →')}</small>`:''}
      ${[3,6,9,12].includes(Number(today.slice(5,7)))?`<small>本月为季末，请核对配置偏差。${nav('review','季度复核 →')}</small>`:''}`:''}`;
}

function renderOverviewTab(s, today) {
  const cny = ui.currency === 'CNY';
  const invested = cny ? s.investedCnyHistorical : s.investedUsd;
  const profit = cny ? s.totalReturnCny : s.totalReturnUsd;
  const ret = cny ? s.totalReturnPctCny : s.totalReturnPctUsd;
  const xirr = cny ? s.xirrCny : s.xirrUsd;
  const hasCost = invested > 0;
  const cycle = cycleForMonth();
  const days = Math.round((Date.parse(cycle.dueDate) - Date.parse(today)) / 86400000);
  const colors = ['var(--accent)', 'var(--accent-mid)', 'var(--accent-soft)'];
  const goal = Number(appState.settings.goalUsd);
  const total = s.totalValueUsd;
  const mismatched = reconcilePositions(appState,appState.positionsCheck).length;
  const period = cycle.completed ? '已完成' : days < 0 ? `已过计划日 ${-days} 天` : days ? `还有 ${days} 天` : '今天';
  const welcome = !total && !appState.transactions.length && !appState.capitalFlows.length;
  const hero = `${lastEntry ? '<div class="split">已记入本页账本<button class="btn-link" data-undo>撤销刚才的记录</button></div>' : ''}<section class="card hero">
    <div class="hero-grid">
      <div class="hero-primary"><div class="metric-label">组合总资产 · ${ui.currency}</div>
        <div class="metric-hero">${money(total)}</div>
        <div class="metric-sub">${hasCost ? `累计回报 <b class="${tone(profit)}">${formatMoney(profit,ui.currency,true)}（${formatPct(ret)}）</b>` : '补齐出入金记录后显示回报'}</div>
      </div>
      ${metric('累计净投入', formatMoney(invested,ui.currency))}
      ${metric('年化回报 · XIRR', hasCost && xirr?.spanDays >= 45 ? formatPct(xirr.ratePct) : '—')}
    </div>
    ${welcome ? `<div class="welcome"><span><strong>从第一笔记录开始</strong><small>本机保存，可导入已有账本</small></span>${nav('import','开始记账','btn-primary')}</div>` : ''}
    ${mismatched ? `<p class="warn-text" id="positionAlert">${mismatched} 只股票的账本股数与嘉信账单不一致。${nav('import','去核对 →')}</p>` : ''}
    ${active(s).some(h => !h.quoted) ? '<p class="muted">部分持仓缺少报价，市值暂按成本估算。</p>' : ''}
    ${cny && hasCost ? `<p class="muted">资产回报 ${formatPct(s.assetContribPct)} · 汇率影响 ${formatPct(s.fxContribPct)} 个百分点（按账本汇率估算）</p>` : ''}
    ${goal > 0 ? `<div class="split">资产目标 ${money(goal)}<strong>${(100 * total / goal).toFixed(1)}%</strong></div>` : ''}
    <div class="overview-bar-wrap">
      <div class="stacked-bar">${s.allocations.map((a,i)=>`<i style="width:${Math.max(0,a.actualPct)}%;background:${colors[i]}"></i>`).join('')}</div>
      <div class="stacked-legend">${s.allocations.map((a,i)=>`<span class="legend-item"><i class="legend-swatch" style="background:${colors[i]}"></i>${a.label} ${a.actualPct.toFixed(1)}%</span>`).join('')}</div>
    </div>
    <div class="split footnote-box"><button class="btn-link" id="btnQuickQuote">手动更新价格</button><button class="btn-link" id="btnToggleChart" aria-expanded="${ui.showHomeChart}">${ui.showHomeChart ? '收起走势 ▴' : '查看长期走势 ▾'}</button></div>
    ${ui.showHomeChart ? `<div class="chart-collapse"><small>市值实线 · 净投入虚线${cny ? ' · 历史点按当前汇率折算' : ''}</small>${renderInvestedVsValueSvg(appState.historySnapshots,ui.currency,ui.fxInfo.rate)}</div>` : ''}
  </section>`;
  const mode=appState.settings.accumulate;
  const budget=budgetFor(cycle);
  const planned=mode?previewContributions(s,appState.settings,{savings:0}):null;
  const allocation = `<section class="card">${heading('配置与目标',nav('settings','调整目标'))}
    ${mode?`<div class="alloc-list">
      <div class="split line">防守目标 ${planned.primaryTarget}%<strong>${money(planned.primaryPlan.goal)}</strong></div>
      <div class="split line">卫星上限 10%<strong>当前 ${planned.weight.toFixed(1)}%</strong></div>
      <small>扣除在途与账内应急预留。只用新增资金补防守缺口，余下归核心。</small>
    </div>`:`<div class="alloc-list">${s.allocations.map((a,i)=>`<div>
      <div class="alloc-row-head"><span>${a.label}</span><span class="${total && a.isWarn ? 'warn-text' : ''}">${a.actualPct.toFixed(1)}% <span class="muted">/ 目标 ${Number(a.targetPct)}%</span></span></div>
      <div class="alloc-track"><div class="alloc-fill" style="width:${Math.max(0,Math.min(100,a.actualPct))}%;background:${colors[i]}"></div><span class="alloc-target-tick" style="left:${Math.min(99,Number(a.targetPct))}%"></span></div>
    </div>`).join('')}</div>`}
    <div class="footnote-box">${s.focus && appState.settings.coreSatWeightPct > 0 ? `${esc(s.focus)} 穿透估计 ${s.lookThroughSatPct.toFixed(1)}% · ` : ''}${nav('growth','规划新增资金 →')}</div>
  </section>`;
  const plan = `<section class="card-accent">${heading(appState.settings.coreSymbol?'本月定投 · '+esc(appState.settings.coreSymbol):'本月定投',nav('settings','设置计划'))}
    ${budget ? `<div class="split"><strong class="metric-mid">${money(budget)}</strong><span>${esc(cycle.dueDate)} · ${period}</span></div>` : mode && appState.settings.monthBudget?.cycleKey===cycle.cycleKey?'<p>本月预算为零</p>':'<p>尚未设置月度金额</p>'}
    ${nav('trial','对照新旧策略 →')}${mode?nav('growth','规划本月结余 →'):''}
    ${planOverview(s)}
    ${cycle.todos.map((t,i)=>`<label class="todo-item"><input type="checkbox" data-todo-idx="${i}" ${t.done?'checked':''}>${esc(t.text)}</label>`).join('')}
    <div class="actions">${budget || cycle.completed ? `<button class="btn-outline" id="${cycle.completed?'btnUndoCycle':'btnCompleteCycle'}">${cycle.completed?'撤销完成':'标记已完成'}</button>` : ''}
    ${appState.cashBalances.some(c=>c.status==='in_transit' && c.amountUsd>0 && c.account!=='Bank') ? '<button class="btn-outline" id="btnConvertAch">在途转成交</button>' : ''}</div>
  </section>`;
  const blocks = {
    plan: `<div class="two-col-grid">${allocation}${plan}</div>`,
    stocks: `<section class="card">${heading('持仓明细',nav('detail','查看持仓 →'))}${overviewHoldings(s)}</section>`,
    cash: `<details class="card"><summary>现金与短债　${money(s.defenseUsd)}</summary>
      ${s.tbills.some(b=>!b.daysLeft)?nav('import','短债到期，核对兑付 →'):''}
      <p>可用 ${money(s.totalCashUsd - s.inTransitUsd)} · 在途 ${money(s.inTransitUsd)} · 防守基金 ${money(s.cashEtfUsd)}</p>
      ${(appState.cashBalances || []).map(c=>`<div class="split line"><span>${esc(c.account)} · ${esc(c.label || c.status)}</span>${money(c.amountUsd)}</div>`).join('')}
      ${s.tbills.map(b=>`<div class="split line"><span>${esc(b.cusip)} · ${esc(b.maturityDate)} 到期<small>面值 ${money(b.faceValueUsd)} · 年收益率 ${Number(b.yieldPct).toFixed(2)}%</small></span><span class="${b.daysLeft<=30?'warn-text':''}">${b.daysLeft ? '剩余 '+b.daysLeft+' 天' : '请核对兑付'}<small>估值 ${money(b.presentValUsd)}</small></span></div>`).join('')}
    </details>`,
    recent: `<section class="card">${heading('最近记录',nav('review','月度复盘 →'))}${timeline().slice(0,3).map(eventRow).join('') || '<span class="muted">记账后自动生成记录</span>'}</section>`
  };
  return hero + `<div class="quick-row" id="shortcuts">
    ${nav('info','信息中心','btn-outline')}<button class="btn-outline" data-quick>＋ 记一笔</button>${nav('wealth','长期规划','btn-outline')}
  </div><section class="card" id="todayPlan">${todayPlan(s)}</section>` + '<section class="card" id="indexCard">' + renderSignalCard() + '</section>' + primaryCard(s) + (ui.sections || Object.keys(blocks)).filter(k=>Object.hasOwn(blocks,k)).map(k=>blocks[k]).join('') + nav('settings','自定义总览');
}

// 五色卡只保存公开指数的变灯记录。提醒和通知偏好仅作用于本浏览器。
const WATCH_KEY = 'longview_index_watch_v1';
const watch = { live: false, near: 0.5, desktop: false, open: false, loading: false, hint: '' };
const timeLabel = ms => Number.isFinite(ms) && ms > 0 && ms < 8640000000000000
  ? new Date(ms).toLocaleString('zh-CN',{hour12:false,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}) : '时间未知';
const points = x => Number.isFinite(x) ? x.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}) : '—';
const enabledDesktop = () => 'Notification' in window && Notification.permission === 'granted' && watch.desktop;

function loadWatch() {
  try {
    const config = JSON.parse(localStorage.getItem(STORAGE_PREFS_KEY) || '{}');
    if ([0,0.25,0.5,1,2].includes(config.nearPct)) watch.near = config.nearPct;
    watch.desktop = config.desktopLights === true;
    watch.closeOnly = config.closeOnly === true;
  } catch (_) {}
}

function readChanges() {
  try {
    if (watch.unsaved && watch.memory) return watch.memory;
    const saved = JSON.parse(localStorage.getItem(WATCH_KEY));
    if (Array.isArray(saved?.rows)) return saved;
  } catch (_) {}
  return watch.memory || {rows:[]};
}

// 只有同一交易日的盘后报价才作收盘观察，不用设备所在时区推断。
function closingObservation(sp) {
  if (sp.session!=='out_of_session' || !sp.sessionStart || !sp.quotedAt ||
      sp.quotedAt < sp.sessionStart || sp.indexSource!=='TradingView') return false;
  const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
  const fields=t=>Object.fromEntries(fmt.formatToParts(t).map(x=>[x.type,x.value]));
  const start=fields(sp.sessionStart), quote=fields(sp.quotedAt);
  return ['year','month','day'].every(k=>start[k]===quote[k]) && Number(quote.hour)>=13;
}

function planSignal(sp) {
  const s=appState.settings,round=s.accumulate && s.dipRound;
  const quote=round ? {...sp,high52w:Math.max(Number(sp.current),round.peak)} : sp;
  return indexSignal(quote,s.accumulate?undefined:s.rules,getTodayStr());
}

function watchData() {
  const sp = appState.market.sp500;
  const model=planSignal(sp);
  if (appState.settings.accumulate && model.signal) {
    const rules={red:'月度基础额暂停投核心，全部转防守',yellow:'月度基础额一半投核心，一半转防守',
      green:'按基础额执行，结余先补防守缺口',blue:'仅定投日核对前收盘与本轮蓝灯额度',purple:'保留 1 倍基础定投，分档按已确认收盘核对'};
    model.signal.actionRule=rules[model.signal.code];
  }
  const delay = Number(/^delayed_streaming_(\d+)$/.exec(sp.updateMode)?.[1]) || 0;
  const age = Date.now() - Number(sp.quotedAt);
  const fresh = watch.live && sp.indexSource === 'TradingView' && !sp.cached && !!sp.quotedAt &&
    age >= -60000 && age <= (delay + 1800)*1000;
  const near = watch.near > 0 && model.edges[0]?.pct <= watch.near;
  return { ...model, delay, fresh, near, sp };
}

function notifyLight(message) {
  const notice = get('indexNotice');
  notice.hidden = false;
  get('indexMessage').textContent = message;
  if (enabledDesktop() && !get('workspace').hidden) {
    try {
      new Notification('Aster · 标普 500', { body:message, tag:'longview-index' });
    } catch (_) {
      watch.desktop = false;
      watch.hint = '此浏览器不支持桌面通知，已保留站内提醒。';
      savePrefs();
    }
  }
}

function clearWatch() {
  watch.live = false;
  watch.memory = null;
  get('indexNotice').hidden = true;
  try { localStorage.removeItem(WATCH_KEY); } catch (_) {}
}

function trackLight() {
  const { sp, signal, current, drawdown, pe, edges, near, fresh, limits, basis } = watchData();
  const banner = get('indexNotice');
  if (!fresh || !signal || (!near && banner.dataset.kind === 'near')) banner.hidden = true;
  if (!signal || !fresh || document.visibilityState !== 'visible' || blocked) return;
  const closing = closingObservation(sp);
  if (watch.closeOnly && !closing) { banner.hidden=true;return; }
  const state = readChanges();
  // 改规则、手填基准后重新建立对照，避免把参数修改当成行情异动。
  const ruleKey = JSON.stringify([limits,basis.manual,basis.date,basis.eps,!!watch.closeOnly]);
  const prior = state.ruleKey === ruleKey ? state.last : null;
  if (prior && prior.time > sp.quotedAt) return;
  const changed = prior && prior.code !== signal.code;
  const nearCode = near ? edges[0].to.code : '';
  const last = {code:signal.code,badge:signal.badge,time:sp.quotedAt,nearCode};
  if (prior && prior.time === last.time && !changed && prior.nearCode === nearCode) return;
  let message = '';
  if (changed) {
    const reason = ['blue','purple'].includes(signal.code) || ['blue','purple'].includes(prior.code)
      ? '回撤 '+formatPct(drawdown,2,false) : '远期 PE '+points(pe)+'×';
    message = `${prior.badge} → ${signal.badge} · ${points(current)} 点 · ${reason}`;
    state.rows.unshift({ closing, time:sp.quotedAt, from:prior.badge, to:signal.badge, current, reason });
    state.rows = state.rows.slice(0,60);
  } else if (near && prior?.nearCode !== nearCode && (prior || !state.last)) {
    message = `${signal.badge} · 距${edges[0].to.badge}线 ${points(edges[0].gap)} 点（${formatPct(edges[0].pct,2,false)}）`;
  }
  const next = {last,ruleKey,rows:state.rows};
  watch.memory = next;
  try { localStorage.setItem(WATCH_KEY,JSON.stringify(next)); watch.unsaved = false; }
  catch (_) { watch.unsaved = true; watch.hint = '提醒记录仅保留在当前页面。'; }
  if (message) {
    banner.dataset.kind = changed ? 'change' : 'near';
    notifyLight((closing?'收盘观察 · ':'') + timeLabel(sp.quotedAt) + ' · ' + message);
  } else if (!prior) banner.hidden = true;
}

function renderSignalCard() {
  const {sp, current, high, valid, signal, drawdown, pe, basis, limits, edges, delay, near, fresh} = watchData();
  const source = sp.indexSource === 'manual' ? '手动录入' :
    !valid ? '等待有效报价' : !watch.live || sp.cached ? '本机快照' :
    !fresh ? '最近报价 · 暂停提醒' : 'TradingView';
  const mode = delay ? '标注延迟 '+Math.ceil(delay/60)+' 分钟' :
    sp.updateMode === 'streaming' ? '数据源标注实时' : '延迟未知';
  const result = signal ? `<strong class="light-result"><i class="signal-dot" style="background:${signal.dotColor}"></i>${signal.badge}</strong>` :
    !limits ? '请核对规则' : !valid ? '待更新指数' : '待补远期 EPS';
  const reason = !valid ? '没有有效点位或高点，暂不判灯。' :
    !basis.valid ? '估值基准已过期，暂只判断蓝灯和紫灯。请更新指标。' :
    basis.manual ? '本机手填 EPS · '+esc(basis.date || '日期未记录') :
    basis.aged ? 'FactSet 周报估算 · '+basis.date+' · 已超过两周，盈利上下浮动 15% 灯色不变，暂可沿用' : 'FactSet 周报估算 · '+basis.date;
  const closeText = closingObservation(sp) ? '收盘后报价' : sp.session==='market'?'盘中报价':'未确认收盘';
  const edge = edges[0];
  const records = readChanges().rows;
  const boundary = edge ? `<div class="light-edge ${near?'approaching':''}">
    <span>${near?'临近':''}${edge.to.badge}线 · ${edge.up ? '上行' : '下行'}至 ${points(edge.level)}</span>
    <strong>相距 ${points(edge.gap)} 点 · ${formatPct(edge.pct,2,false)}</strong>
  </div>` : '';
  return `<div class="split">
    <h2 class="card-title">标普 500 · 五色信号</h2>${result}
  </div>
  <div class="index-grid">
    ${metric('指数点位',valid ? points(current) : '—')}
    ${metric('52 周高点',valid ? points(sp.high52w) : '—')}
    ${metric('距高点回撤',formatPct(drawdown,2,false))}
    ${metric('估算远期 PE',pe ? points(pe)+'×' : '—')}
  </div>
  ${appState.settings.accumulate && appState.settings.dipRound?`<small>本轮依据锁定高点 ${points(appState.settings.dipRound.peak)} 判灯，滚动高点仅作对照。实时信号不更新已确认档位。</small>`:''}
  ${boundary}
  <small>${closeText} · ${watch.closeOnly?'仅收盘确认时提醒':'盘中与收盘均提醒'}</small>
  ${signal ? `<p class="discipline">${fresh?'当前纪律':'规则参考'} · ${signal.actionRule}</p>` : ''}
  <small>${source} · ${esc(sp.quotedAt ? timeLabel(sp.quotedAt) : sp.indexDate || '时间未知')}${sp.indexSource==='TradingView'?' · '+mode:''}</small>
  <small class="${!basis.valid?'warn-text':''}">${reason}</small>
  ${planEstimate({signal,fresh})}
  <div class="split light-tools">
    <button class="btn-link" id="lightExpand" aria-expanded="${watch.open}">计算依据与提醒 ${watch.open?'▴':'▾'}</button>
    <button class="btn-link" id="btnEditSpEps">更新指标</button>
  </div>
  ${watch.open ? `<div class="light-info">
    <p>回撤 =（指数 ÷ ${appState.settings.accumulate && appState.settings.dipRound?'本轮锁定高点':'52 周高点'} − 1）× 100%。按未舍入的原值判灯，优先判断回撤。</p>
    ${limits ? `<p>紫灯 ≥ ${limits.deep}% 回撤 · 蓝灯 ≥ ${limits.dip}% 回撤。其余按远期 PE 判断，超过 ${limits.hot}× 为红灯，达到 ${limits.warm}× 为黄灯，否则为绿灯。${nav('settings','调整规则')}</p>` : ''}
    <p>远期 PE = 指数 ÷ 未来 12 个月 EPS。${basis.manual ? '本机手填优先。确认后有效 90 天，清空后恢复周报估算。' : '用周报同期指数和公布的 PE 反推 EPS，存在舍入误差。报告超过 14 天后，只有盈利上下浮动 15% 灯色都不变才沿用，最长 120 天。'}${basis.eps ? ' 本次 EPS ≈ '+points(basis.eps)+'。' : ''}</p>
    ${edges.map(e=>`<div class="split line"><span>${e.to.badge} · ${e.up?'上行':'下行'}${e.inclusive?'达到':'越过'}</span><strong>${points(e.level)} 点</strong></div>`).join('')}
    <label class="split line">仅收盘确认时提醒<input type="checkbox" id="closeOnly" ${watch.closeOnly?"checked":""}></label>
    <small>依行情源的时段与美东报价时间判断。开启后盘中只展示，比较本机两次有效收盘观察，未打开时不补发。</small>
    <label class="split line">临界提醒<select class="select-field period" id="nearPct">${[0,0.25,0.5,1,2].map(n=>`<option value="${n}" ${watch.near===n?'selected':''}>${n?'距离 ≤ '+n+'%':'关闭临界提醒'}</option>`).join('')}</select></label>
    <div class="split line">变灯站内提醒已开启<button id="desktopLights" class="btn-outline">${enabledDesktop()?'关闭':'开启'}桌面通知</button></div>
    <small>页面可见时每分钟检查指数。离线、手动录入或报价超出标注延迟 30 分钟以上时暂停提醒。关闭页面后不推送。</small>
    <small role="status">${esc(watch.hint)}</small>
    <h3 class="card-title">本机变灯记录 · ${records.length}</h3>
    ${records.map(t=>`<div class="split line"><span>${esc(t?.from)} → ${esc(t?.to)}<small>${timeLabel(t?.time)} · ${t?.closing?'收盘观察 · ':''}${esc(t?.reason)}</small></span><strong>${points(t?.current)}</strong></div>`).join('') || '<small>从首次有效报价开始对比，仅记录本机观察到的变化，最多 60 条。</small>'}
  </div>` : ''}`;
}

function paintSignal() {
  if (get('infoMarket')) get('infoMarket').innerHTML=infoMarket();
  const card = get('indexCard');
  if (!card) return;
  const focus = document.activeElement;
  if (focus?.id === 'nearPct' && card.contains(focus)) return;
  const focusId = card.contains(focus) ? focus.id : '';
  card.innerHTML = renderSignalCard();
  const plan=get('todayPlan');
  if (plan && !plan.contains(focus)) plan.innerHTML=todayPlan(computePortfolioSummary(appState,ui.fxInfo.rate,getTodayStr()));
  if (focusId) get(focusId)?.focus({preventScroll:true});
}

async function toggleDesktopLights() {
  if (enabledDesktop()) {
    watch.desktop = false;
    watch.hint = '';
  } else {
    try {
      watch.desktop = 'Notification' in window && await Notification.requestPermission() === 'granted';
      watch.hint = watch.desktop ? '通知只显示指数信息。' : '系统通知未获授权，仍显示站内提醒。';
    } catch (_) { watch.hint = '此浏览器仅支持站内提醒。'; }
  }
  savePrefs();
  paintSignal();
}

async function pollIndex() {
  if (document.visibilityState !== 'visible' || liveSyncInFlight || watch.loading || !appState || blocked || ui.gistSync.busy || session?.running) return;
  const ledger = appState;
  const sp = ledger.market.sp500;
  const source = sp.indexSource;
  watch.loading = true;
  try {
    const next = await fetchPublicIndex();
    if (ledger !== appState || source !== sp.indexSource || liveSyncInFlight) return;
    watch.live = !!next && !(sp.quotedAt && next.quotedAt < sp.quotedAt);
    if (watch.live) applyLiveMarketToState(ledger,{quotes:{},sp500:next,syncedDate:getTodayStr()});
    trackLight();
    paintSignal();
  } finally { watch.loading = false; }
}

function bindOverviewEvents(summary) {
  const toggleChartBtn = document.getElementById('btnToggleChart');
  if (toggleChartBtn) {
    toggleChartBtn.addEventListener('click', () => {
      ui.showHomeChart = !ui.showHomeChart;
      renderApp();
    });
  }

  document.querySelectorAll('[data-todo-idx]').forEach(chk => {
    chk.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.todoIdx);
      if (appState.monthlyCycle?.todos?.[idx]) {
        appState.monthlyCycle = cycleForMonth();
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
      appState.monthlyCycle = cycleForMonth();
      appState.monthlyCycle.completed = false;
      appState.monthlyCycle.actualFillPrice = null;
      appState.monthlyCycle.todos.forEach(t=>{t.done=false;});
      appState.monthlyCycle.completedAt = null;
      if (appState.planLog) delete appState.planLog[monthKey()];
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

}

/* ==========================================================================
   2. 持仓详情页（单只股票或 ETF）— 严格遵循《设计规范 v1》5.2
   ========================================================================== */
function renderDetailTab(summary) {
  const symbols = summary.holdings.map(h=>h.symbol);
  const list = `<section class="card">${heading('我的持仓',nav('import','记一笔'))}
    <small>点击查看成交和手记 · 当日涨跌按最近可用报价显示</small>
    ${overviewHoldings(summary,true)}</section>`;
  if (!symbols.includes(ui.selectedSymbol)) {
    const sold = summary.holdings.filter(h=>h.quantity <= 1e-8);
    return list + (sold.length ? `<section class="card">${heading('已清仓')}${sold.map(h=>`<button class="btn-outline" data-open-sym="${esc(h.symbol)}">${esc(h.symbol)}</button>`).join(' ')}</section>` : '');
  }
  const holding = summary.holdings.find(h=>h.symbol === ui.selectedSymbol);
  holding.quoteDate = appState.market.quotes[holding.symbol]?.quoteDate;
  const dayPct = holding.quoted ? holding.dayChangePct : null;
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
  const satHealthCard = holding.symbol === summary.focus ? `<details class="card"><summary>季度复核 · ${esc(hc.lastCheckedQuarter || '待复核')}</summary>
    <label class="todo-item"><input type="checkbox" id="chkSatFraud" ${hc.noFraudRestatement?'checked':''}>已核对财报与重大重述</label>
    <label class="todo-item"><input type="checkbox" id="chkSatDc" ${hc.dcGrowthAndMarginHealthy?'checked':''}>已复核增长与利润率</label>
    <div class="form-grid">${field('hcQuarter','已复核季度',hc.lastCheckedQuarter || '','text','maxlength="24" placeholder="例如 FY2027 Q3"')}
      ${field('hcNext','下次关注事项',hc.nextWatchEvent || '','text','maxlength="80" placeholder="例如 下季财报日期"')}</div>
  </details>` : '';

  return `
    <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap;">
      <div class="seg-control">
        ${symbols.map(sym => `
          <button type="button" class="seg-btn ${sym === holding.symbol ? 'active' : ''}" data-pick-sym="${esc(sym)}">${esc(sym)}</button>
        `).join('')}
      </div>
      <button type="button" class="btn-outline" id="btnBackOverview">← 全部持仓</button>
    </div>

    <section class="card">
      <div class="hero-grid">
        <div class="hero-primary">
          <div class="metric-label">${escapeHtml(holding.symbol)} · ${escapeHtml(holding.name)}</div>
          <div class="metric-hero num">${holding.quoted ? money(holding.currentPrice) : '暂无报价'}</div>
          <div class="metric-sub num ${dayCls}">当日涨跌 ${dayPct !== null ? formatPct(dayPct, 2) : '—'}（仅详情页展示）</div>
          <small>${esc(appState.market.quotes[holding.symbol]?.origin || (holding.quoted ? "本机报价" : "待补报价"))} ${esc(holding.quoteDate || "")} · ${esc(holding.account)}</small>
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
            ${holding.quoted && holding.quantity > 0 ? formatMoney(convertDisplay(holding.unrealizedUsd), ui.currency, true) : '—'}
          </div>
          <div class="metric-sub num ${holding.quantity > 0 ? retCls : 'muted'}">
            ${holding.quoted && holding.returnPct !== null ? formatPct(holding.returnPct, 1) : '—'}
          </div>
        </div>
      </div>

      <div class="chart-collapse">
        <div class="card-subtitle" style="margin-bottom:6px;">买入点位与最近报价 · 美元，按成交顺序排列</div>
        ${renderHoldingPriceSvg(holding)}
      </div>
    </section>

    ${satHealthCard}

    <div class="two-col-grid">
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">买入记录与加权均价演进</h2>
          <button type="button" class="btn-link" data-jump-trades>核对与更正 →</button>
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
      ui.selectedSymbol = '';
      renderApp();
    });
  }

  const noteInput = document.getElementById('holdingNoteInput');
  if (noteInput) {
    noteInput.addEventListener('input', () => {
      if (!appState.notes) appState.notes = {};
      appState.notes[ui.selectedSymbol] = noteInput.value;
      const stored = saveState();
      updatePending();
      const hint = document.getElementById('noteSaveHint');
      if (hint) hint.textContent = stored ? '已保存 ✓' : '未保存，请导出';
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
    for (const [id, key] of [['hcQuarter','lastCheckedQuarter'],['hcNext','nextWatchEvent']]) {
      get(id)?.addEventListener('change', () => {
        (appState.satelliteHealthCheck ||= {})[key] = value(id);
        saveState();
      });
    }
  }
}

/* ==========================================================================
   3. 收入页（股息与利息）— 严格遵循《设计规范 v1》5.3
   ========================================================================== */
function renderIncomeTab() {
  const divs = (appState.dividends || []).map(d=>d.sourceType === 'tbill' ? d : {...d,sourceType:appState.settings.categories?.[d.symbol] || appState.market.quotes[d.symbol]?.category || d.sourceType}).sort((a, b) => b.date.localeCompare(a.date));
  const totalGrossUsd = divs.reduce((s, d) => s + (Number(d.grossUsd) || 0), 0);
  const totalTaxUsd = divs.reduce((s, d) => s + (Number(d.withholdingUsd) || 0), 0);
  const totalNetUsd = divs.reduce((s, d) => s + (Number(d.netUsd) || 0), 0);

  const rowsHtml = divs.length > 0
    ? divs.map(d => {
        const typeTag = d.sourceType === 'tbill' ? 'T-bill 利息' : (d.sourceType === 'core' ? '核心 ETF 股息' : '个股/ETF股息');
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
    : `<tr><td colspan="5" class="muted" style="text-align:center; padding:16px;">暂无收入记录</td></tr>`;

  return `
    ${lastEntry ? '<button class="btn-link" data-undo>撤销刚才的记录</button>' : ''}
    <section class="card">
      <div class="hero-grid">
        <div class="hero-primary">
          <div class="metric-label">累计税后实收股息与利息 (${ui.currency})</div>
          <div class="metric-hero num gain">${formatMoney(convertDisplay(totalNetUsd), ui.currency)}</div>
          <div class="metric-sub">按流水中的税后实收净额汇总</div>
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
          <span class="card-subtitle">月度收入 · 仅展示正向实收</span>
          <div class="stacked-legend num" style="margin-top:0;">
            <span class="legend-item"><i class="legend-swatch" style="background:var(--accent)"></i>核心 ETF 股息</span>
            <span class="legend-item"><i class="legend-swatch" style="background:var(--accent-mid)"></i>个股/短债 ETF 股息</span>
            <span class="legend-item"><i class="legend-swatch" style="background:var(--accent-soft)"></i>短债利息</span>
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
        按账本记录的实际预扣金额汇总。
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
// 撤销只保留在本次页面中，后续写入后失效。
let lastEntry = null;
function rememberEntry() {
  lastEntry = {
    transactions: appState.transactions.length,
    capitalFlows: appState.capitalFlows.length,
    tbills: appState.tbills.length,
    dividends: appState.dividends.length,
    transfers:(appState.transfers || []).length,
    transactionsSnapshot: structuredClone(appState.transactions),
    capitalFlowsSnapshot: structuredClone(appState.capitalFlows),
    quotesSnapshot: structuredClone(appState.market.quotes),
    cashBalances: structuredClone(appState.cashBalances),
    historySnapshots: structuredClone(appState.historySnapshots)
  };
}

function undoEntry() {
  if (!lastEntry || !confirm('撤销刚才的手动记录或更正，并恢复对应的账本快照？')) return;
  appState.transactions = lastEntry.transactionsSnapshot ? structuredClone(lastEntry.transactionsSnapshot) : appState.transactions.slice(0, lastEntry.transactions);
  appState.capitalFlows = lastEntry.capitalFlowsSnapshot ? structuredClone(lastEntry.capitalFlowsSnapshot) : appState.capitalFlows.slice(0, lastEntry.capitalFlows);
  for (const key of ['tbills','dividends']) appState[key].length = lastEntry[key];
  if (appState.transfers) appState.transfers.length=lastEntry.transfers;
  if (lastEntry.redeemed!=null) delete appState.tbills[lastEntry.redeemed].redemption;
  if (lastEntry.quotesSnapshot) appState.market.quotes = structuredClone(lastEntry.quotesSnapshot);
  appState.cashBalances = lastEntry.cashBalances;
  appState.historySnapshots = lastEntry.historySnapshots;
  lastEntry = null;
  saveState();
  navigate('overview');
}

function health(summary) {
  const warnings = [];
  const unpriced = active(summary).filter(h=>!h.quoted).length;
  const expiring = summary.tbills.filter(b=>b.daysLeft <= 30).length;
  if (unpriced) warnings.push(`${unpriced} 项持仓暂按成本估算`);
  if (expiring) warnings.push(`${expiring} 笔短债到期或将在 30 天内到期，请核对兑付`);
  if (summary.totalValueUsd > 0 && !appState.capitalFlows.length) warnings.push('缺少出入金流水，无法核算累计回报');
  if (summary.totalCashUsd < 0) warnings.push('现金余额为负，请核对资金流水');
  if (appState.transactions.length && !appState.cashBalances.length) warnings.push('尚无现金余额，建议核对持仓快照');
  const seen = new Set();
  const repeated = appState.transactions.filter(t=>{
    const key=[t.date,t.action,t.symbol,t.quantity,t.amount,t.account].join('|');
    if (seen.has(key)) return true;
    seen.add(key);
    return false;
  });
  if (repeated.length) warnings.push(`${repeated.length} 笔成交与其他记录相同，请核对是否为分笔成交`);
  return warnings.length ? `<details class="card"><summary>账本检查 · ${warnings.length} 项待核对</summary>${warnings.map(w=>`<p>${w}</p>`).join('')}</details>` : '';
}

// 只提醒，不改账本。补记或更正成交后会自动重新比对。
function positionMismatches(rows) {
  return rows.map(r=>{
    const reason=r.splitRatio ? `账单正好是账本的 ${r.splitRatio} 倍，可能是拆股` :
      r.diff>0 ? '可能漏记了买入、股息再投资或转入' : '可能漏记了卖出或转出，或重复记了买入';
    return `<div class="split line"><span>${esc(r.symbol)}
      <small>账本 ${formatQty(r.ledgerQty)} 股 · 账单 ${formatQty(r.statementQty)} 股。${reason}${r.otherQty>0 ? `。另有 ${formatQty(r.otherQty)} 股记在其他账户，请看账户是否选错` : ''}</small></span>
      <strong class="warn-text num">${r.diff>0?'少记':'多记'} ${formatQty(Math.abs(r.diff))} 股</strong></div>`;
  }).join('');
}

function positionCheckCard() {
  const check=appState.positionsCheck;
  const rows=reconcilePositions(appState,check);
  if (!rows.length) return '';
  return `<section class="card" id="positionCheck">${heading('持仓核对')}
    <p class="warn-text">${rows.length} 只股票的账本股数与 ${esc(check.date)} 的嘉信账单不一致。</p>
    ${positionMismatches(rows)}
    <small>请导入这段时间的 Transactions CSV，或手动补记、更正成交。股数对上后提醒会自动消失。</small>
    <div class="actions"><button type="button" class="btn-outline" id="btnDismissCheck">已核对，不再提醒这次差异</button></div>
  </section>`;
}

function agenda(key) {
  const cycle = cycleForMonth();
  const rows = [
    ...appState.tbills.map(b=>({date:b.maturityDate,title:(b.redemption?'短债已兑付 · ':'短债到期 · ')+b.cusip,amount:b.faceValueUsd})),
    ...appState.dividends.map(d=>({date:d.date,title:d.symbol+' 实收',amount:d.netUsd}))
  ];
  if (budgetFor(cycle)) rows.push({date:cycle.dueDate,title:cycle.completed?'本月定投 · 已完成':'计划定投',amount:budgetFor(cycle)});
  const list = rows.filter(r=>String(r.date).startsWith(key)).sort((a,b)=>a.date.localeCompare(b.date));
  return list.length ? `<details class="card"><summary>投资日历 · ${list.length} 项</summary>${list.map(eventRow).join('')}</details>` : '';
}
// 已到期只代表需要核对。只有在导入页主动确认，才移除短债估值。
function billSchedule(summary,edit=false) {
  const bills=[...summary.tbills].sort((a,b)=>a.daysLeft-b.daysLeft);
  if (!bills.length) return '';
  const sum=filter=>formatMoney(bills.filter(filter).reduce((n,b)=>n+Number(b.faceValueUsd),0));
  const due=bills.filter(b=>!b.daysLeft);
  const options=appState.tbills.map((b,i)=>!b.redemption && b.maturityDate && b.maturityDate<=getTodayStr()
    ? `<option value="${i}">${esc(b.maturityDate)} · ${esc(b.cusip)} · ${formatMoney(b.faceValueUsd)} · 购于 ${esc(b.purchaseDate)}</option>` : '').join('');
  return `<details class="card trial" id="billCalendar" ${due.length?'open':''}>
    <summary>短债到期表 · ${due.length?'待核对 '+due.length+' 笔':'按面值估算'}</summary>
    <div class="stats">${metric('已到期未核对',sum(b=>b.daysLeft===0))}${metric('未来 1 至 7 天',sum(b=>b.daysLeft>0 && b.daysLeft<=7))}${metric('未来 8 至 30 天',sum(b=>b.daysLeft>7 && b.daysLeft<=30))}</div>
    <small>到期面值未自动加入现金。若券商现金快照已包含兑付，请及时核对，避免重复计入资产。</small>
    ${bills.map(b=>`<div class="split line"><span>${esc(b.maturityDate)} · ${esc(b.cusip)}<small>${b.daysLeft?'还有 '+b.daysLeft+' 天':'请核对兑付'}</small></span><strong>${formatMoney(b.faceValueUsd)}</strong></div>`).join('')}
    ${!due.length?'':!edit?nav('import','去导入页核对到账 →'):`<form id="redeemForm" autocomplete="off">
      <div class="form-grid">
        <label><span class="field-label">已实际兑付的短债</span>
          <select class="select-field" id="redeemBill" required><option value="">选择一笔</option>${options}</select></label>
        <label><span class="field-label">账本是否已含这笔现金</span>
          <select class="select-field" id="redeemMode" required><option value="">请比对券商余额后选择</option>
          <option value="included">已含，只移除短债估值</option><option value="credit">未含，补记实际净到账</option></select></label>
        <div id="redeemExtra" hidden>${field('redeemNet','实际净到账（美元）','','number','min="0.01"')}</div>
      </div>
      <small>不新增入金或收入记录。账本已含部分到账金额时，请先导入完整现金快照，再选「已含」。</small>
      <button class="btn-outline" type="submit">核对兑付</button>
    </form>`}
  </details>`;
}

function bindRedemption() {
  const form=get('redeemForm');
  if (!form) return;
  get('redeemMode').onchange=()=>{
    const credit=value('redeemMode')==='credit';
    get('redeemExtra').hidden=!credit;
    get('redeemNet').required=credit;
    get('redeemNet').disabled=!credit;
  };
  form.onsubmit=e=>{
    e.preventDefault();
    if (blocked || !form.checkValidity()) return;
    const i=num('redeemBill'),bill=appState.tbills[i],today=getTodayStr();
    if (!bill || bill.redemption || !bill.maturityDate || bill.maturityDate>today) return;
    const included=value('redeemMode')==='included';
    const add=included ? 0 : num('redeemNet');
    if (!included && (!(add>0 && add<=Number(bill.faceValueUsd)) || Math.abs(add-Math.round(add*100)/100)>1e-8))
      return alert('净到账须大于零、至多两位小数且不超过面值，请按券商记录核对。');
    const action=included?'现金已含兑付，不再增记现金':'券商已结算现金增加 '+formatMoney(add);
    if (!confirm(`确认 ${bill.cusip} 已实际兑付？账本将移除 ${formatMoney(bill.faceValueUsd)} 的短债估值，${action}。不会计入净投入。`)) return;
    const next=structuredClone(appState);
    next.tbills[i].redemption={confirmedOn:today,cashIncluded:included,creditedUsd:add};
    if (add) next.cashBalances.push({id:'cash-'+crypto.randomUUID(),account:'Schwab',status:'settled',amountUsd:add,label:'短债兑付'});
    recordHistoryPoint(next);
    try {storeLedger(next);} catch (_) {return alert('未能保存核对结果，账本未更改。请刷新后核对。');}
    rememberEntry();
    lastEntry.redeemed=i;
    appState=next;
    ui.csvPreview=null;
    navigate('overview');
  };
}

// 只有用户显式标记的成交才参与草案。原成交金额、原始导入签名和现金均不改写。
const reserveParts={blue:'蓝灯',p20:'紫灯 20%',p25:'紫灯 25%',p30:'紫灯 30%',p40:'紫灯 40%'};
const reserveKeys=Object.keys(reserveParts);
const tradeCents=t=>Math.round(Math.abs(Number(t.quantity)*Number(t.price))*100);
const reserveTotal=r=>reserveKeys.reduce((n,k)=>n+Math.round(r[k]*100),0);
function validReserve(t,r) {
  if (!r || !/buy/i.test(t.action) || !Number.isSafeInteger(tradeCents(t))
      || typeof r.roundStart!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.roundStart)
      || r.roundStart>t.date || typeof r.merged!=='boolean'
      || !reserveKeys.every(k=>Number.isFinite(r[k]) && r[k]>=0 && Math.abs(Math.round(r[k]*100)/100-r[k])<1e-8)) return false;
  const total=reserveTotal(r);
  return total>0 && total<=tradeCents(t) && (!r.blue || (!r.merged && total===Math.round(r.blue*100)));
}

function reservePanel() {
  const options=appState.transactions.map((t,i)=>({t,i})).filter(({t})=>t.reserveAllocation ||
    (appState.settings.coreSymbol && t.symbol===appState.settings.coreSymbol && /buy/i.test(t.action) && tradeCents(t)>0))
    .sort((a,b)=>b.t.date.localeCompare(a.t.date));
  if (!options.length) return '';
  return `<details class="card trial" id="reservePanel"><summary>标记已成交的核心加仓</summary>
    <p>仅标记动用储备的部分，普通定投无需操作。同一轮使用同一起始日期，跨档买入可以分开填。</p>
    <form id="reserveForm" autocomplete="off">
      <label><span class="field-label">买入成交 · 不含手续费</span>
        <select class="select-field" id="reserveTrade" required><option value="">请选择</option>
          ${options.map(({t,i})=>`<option value="${i}">${esc(t.date)} · ${esc(t.symbol)} · ${formatMoney(tradeCents(t)/100)} · 第 ${i+1} 笔${t.reserveAllocation?'（已标记）':''}</option>`).join('')}
        </select></label>
      <div id="reserveEdit" hidden>
        <div class="form-grid">
          ${field('reserveDate','本轮首次蓝灯或紫灯日期','','date','required')}
          ${reserveKeys.map(k=>field('reserve_'+k,reserveParts[k]+'（美元）','','number','min="0" inputmode="decimal"')).join('')}
        </div>
        <label><input type="checkbox" id="reserveCatch"> 本笔包含短债到账后的合并补仓</label>
        <p role="status" id="reserveHint"></p>
        <div class="actions"><button class="btn-outline" type="submit">保存标记</button>
          <button class="btn-link" type="button" id="reserveRemove">移除标记</button></div>
      </div>
    </form>
    <small>标记随成交加密同步。不会再次扣款，也不会改变原策略。</small>
    ${nav('trial','去试算页读取标记 →')}
  </details>`;
}

function bindReserve() {
  const form=get('reserveForm');
  if (!form) return;
  const selected=()=>value('reserveTrade')===''?null:appState.transactions[num('reserveTrade')];
  const read=()=>({roundStart:value('reserveDate'),merged:get('reserveCatch').checked,
    ...Object.fromEntries(reserveKeys.map(k=>[k,num('reserve_'+k)]))});
  const refresh=()=>{
    const t=selected();
    if (!t) return;
    const used=reserveTotal(read()),limit=tradeCents(t);
    get('reserveHint').textContent=used>limit?'已超过本笔成交额':
      '标记加仓 '+formatMoney(used/100)+' · 未标记部分 '+formatMoney((limit-used)/100);
  };
  get('reserveTrade').onchange=()=>{
    const t=selected();
    get('reserveEdit').hidden=!t;
    if (!t) return;
    const r=t.reserveAllocation;
    get('reserveDate').max=t.date;
    const current=appState.settings.accumulate && appState.settings.dipRound;
    get('reserveDate').value=r?.roundStart || (current && current.roundStart<=t.date?current.roundStart:'');
    get('reserveRemove').hidden=!r;
    get('reserveCatch').checked=!!r?.merged;
    for (const k of reserveKeys) get('reserve_'+k).value=r?.[k] || '';
    refresh();
  };
  const save=r=>{
    const t=selected();
    if (!t || blocked) return;
    if (r && !validReserve(t,r)) return alert('只填实际加仓，保留至多两位小数，不能超过成交额。蓝紫灯请分笔标记，合并补仓限紫灯使用。');
    const locked=appState.settings.accumulate && appState.settings.dipRound;
    if (r && locked && locked.roundStart===r.roundStart) {
      const deepest=Math.max(0,...[20,25,30,40].filter(n=>r['p'+n]));
      if (deepest>locked.deepest) return alert('这笔标记超过已确认档位，请先在首页核对收盘。');
      if (r.merged && locked.expiredThrough>=deepest) return alert('该档补仓机会已关闭，请核对本轮标记。');
    }
    if (r?.merged && appState.transactions.some(x=>x!==t && x.reserveAllocation?.roundStart===r.roundStart && x.reserveAllocation.merged))
      return alert('本轮已有一笔合并补仓，请先核对原标记。');
    if (!confirm(r?`将这笔成交中的 ${formatMoney(reserveTotal(r)/100)} 标记为额外加仓？不扣减现金。`:'只移除加仓标记，保留成交记录？')) return;
    const next=structuredClone(appState),trade=next.transactions[num('reserveTrade')];
    if (r) trade.reserveAllocation=r;
    else delete trade.reserveAllocation;
    try {storeLedger(next);} catch (_) {return alert('标记未保存，请刷新后核对。');}
    lastEntry=null;
    appState=next;
    renderApp();
    get('reservePanel')?.setAttribute('open','');
  };
  form.oninput=refresh;
  form.onsubmit=e=>{e.preventDefault();save(read());};
  get('reserveRemove').onclick=()=>save(null);
}

function trialRounds(records) {
  const rounds=new Map();
  for (const t of records) {
    const r=t.reserveAllocation;
    if (!validReserve(t,r)) continue;
    const group=rounds.get(r.roundStart) || {count:0,merged:false};
    group.count++;
    group.merged ||= r.merged;
    for (const k of reserveKeys) group[k]=(group[k]||0)+Math.round(r[k]*100);
    rounds.set(r.roundStart,group);
  }
  return rounds;
}

function fundingPanel(summary) {
  const bank=appState.cashBalances.filter(c=>c.status==='settled' && c.account==='Bank').reduce((n,c)=>n+Number(c.amountUsd),0);
  const broker=appState.cashBalances.filter(c=>c.status==='settled' && ['Schwab','Demo Broker'].includes(c.account)).reduce((n,c)=>n+Number(c.amountUsd),0);
  const list=appState.cashBalances.map((c,i)=>({c,i})).filter(({c})=>c.amountUsd>0 && ['settled','in_transit'].includes(c.status));
  const account=c=>c.account==='Bank'?'银行':['Schwab','Demo Broker'].includes(c.account)?'券商':esc(c.account || '其他');
  return `<details class="card" id="funds"><summary>资金管理 · 内部转账</summary>
    <div class="stats">${metric('银行',money(bank))}${metric('券商可用',money(broker))}${metric('在途',money(summary.inTransitUsd))}</div>
    <small>入金只记一次。转出后资金计入在途，到达后再确认到账，内部转账不改变净投入。其他账户按原标签保留。</small>
    ${list.length ? `<div class="form-grid">
      <label><span class="field-label">从哪笔余额转出</span><select id="cashFrom" class="select-field">${list.map(({c,i})=>`<option value="${i}">${account(c)} · ${c.status==='in_transit'?'在途':'可用'} · ${formatMoney(c.amountUsd)}</option>`).join('')}</select></label>
      <label><span class="field-label">去向</span><select id="cashTo" class="select-field"><option value="Schwab">券商</option><option value="Bank">银行</option></select></label>
      ${field('cashAmount','转账金额 (USD)')}
    </div><button class="btn-outline" id="cashMove">转入在途</button>` : '<p>在上方选择入金并指定账户后即可转账。</p>'}
    ${(appState.transfers || []).slice(-5).reverse().map(t=>eventRow(t)).join('')}
  </details>`;
}

function bindFunding() {
  if (!get('cashFrom')) return;
  const from=()=>appState.cashBalances[num('cashFrom')];
  function reflect() {
    const c=from();
    get('cashAmount').value=Number(c.amountUsd).toFixed(2);
    get('cashTo').value=c.status==='in_transit' ? (c.account==='Bank'?'Bank':'Schwab') : c.account==='Bank'?'Schwab':'Bank';
    get('cashMove').textContent=c.status==='in_transit'?'确认到账':'转入在途';
  }
  reflect();
  get('cashFrom').onchange=reflect;
  get('cashMove').onclick=()=>{
    const c=from(), target=value('cashTo'), amount=num('cashAmount');
    const arrive=c.status==='in_transit';
    if (!(amount>0 && amount<=Number(c.amountUsd)) || Math.abs(amount*100-Math.round(amount*100))>1e-6) return alert('请核对可用余额，金额最多两位小数');
    if (!arrive && (target===c.account || (target==='Schwab' && c.account==='Demo Broker'))) return alert('请选择其他收款账户');
    const label=(arrive?'到账':'转入在途')+' · '+(target==='Bank'?'银行':'券商');
    if (!confirm(label+' '+formatMoney(amount)+'？只记录已经发生的资金移动。')) return;
    rememberEntry();
    const id=crypto.randomUUID();
    c.amountUsd=Number((Number(c.amountUsd)-amount).toFixed(2));
    appState.cashBalances=appState.cashBalances.filter(b=>b!==c || b.amountUsd>0);
    appState.cashBalances.push({id,account:target,status:arrive?'settled':'in_transit',amountUsd:amount,label});
    (appState.transfers ||= []).push({id,date:getTodayStr(),title:label,amount,from:c.account,to:target});
    ui.csvPreview=null;
    recordHistoryPoint();
    saveState();
    navigate('overview');
  };
}

function reportCard(key,first,last,trades) {
  const rows=trades.filter(t=>/buy|reinvest/i.test(t.action));
  const buys=rows.reduce((n,t)=>n+Math.abs(t.amount ?? t.quantity*t.price),0);
  const sales=trades.filter(t=>/sell/i.test(t.action)).reduce((n,t)=>n+Math.abs(t.amount ?? t.quantity*t.price),0);
  const completed=new Set(Object.keys(appState.planLog || {}).filter(m=>m.startsWith(key)));
  const cycle=cycleForMonth();
  if (cycle.completed && cycle.cycleKey.startsWith(key)) completed.add(cycle.cycleKey);
  const marks=appState.historySnapshots.filter(p=>p.date.startsWith(key));
  const changes=readChanges().rows.filter(t=>Number.isFinite(t?.time) && getLocalDateStr(new Date(t.time)).startsWith(key));
  return `<section class="card" id="autoReport">
    ${heading(esc(key)+(key.length===4?' 年报':' 月报'),'<small>按已有记录自动汇总</small>')}
    <div class="stats">${metric('买入金额',money(buys))}${metric('卖出金额',money(sales))}${metric('已标记定投',completed.size+' 个月')}</div>
    <div class="split line"><span>期内最后快照${last?' · '+esc(last.date):''}</span><strong>${last?money(last.valueUsd):'—'}</strong></div>
    <div class="split line"><span>快照区间净变动（扣除净投入）</span><strong>${first && last ? money(last.valueUsd-first.valueUsd-(last.investedUsd-first.investedUsd),true) : '—'}</strong></div>
    <small>${first && last ? esc(first.date)+' 至 '+esc(last.date)+' · ' : '缺少跨期快照，未估算损益。'}期内 ${marks.length} 个估值日 · 本机记录 ${changes.length} 次变灯。税后收入不重复计入净变动。</small>
  </section>`;
}

function planEstimate(model) {
  const cycle=cycleForMonth();
  if (!model.signal || !(budgetFor(cycle)>0)) return '';
  if (appState.settings.accumulate) {
    const b=budgetFor(cycle),code=model.signal.code;
    const amount=Math.round(b*(code==='red' ? 0 : code==='yellow' ? .5 : 1)*100)/100;
    return `<details id="planEstimate" ${watch.estimateOpen?'open':''}><summary>起步模式 · 月度计划参考</summary>
      <div class="split line">基础额投核心<strong>${money(amount)}</strong></div>
      <div class="split line">基础额转防守<strong>${money(b-amount)}</strong></div>
      <small>${cycle.completed?'本月已完成。':''}按${model.fresh?'当前报价':'最近快照'}的灯色举例。额外部分只在上方核对收盘后测算，不自动记账。${nav('growth','规划其余结余 →')}</small>
    </details>`;
  }
  const summary=computePortfolioSummary(appState,ui.fxInfo.rate,getTodayStr());
  if (appState.settings.coreSymbol) return strategyEstimate(model,summary);
  const budget=Number(cycle.plannedUsd);
  const {base:core,high:extra,spendable:available,defense}=planFunds(appState,summary,budget,model.signal.code);
  return `<details id="planEstimate" ${watch.estimateOpen?'open':''}><summary>本月计划测算 · ${model.signal.badge}</summary>
    <div class="stats">${metric('核心模拟',money(core+extra))}${metric('防守模拟',money(defense))}${metric('其中动用备用金',money(extra))}</div>
    <small>按月度全额测算，未扣本月已成交金额。绿灯全额计入核心，黄灯均分，红灯转入防守。蓝灯最多额外模拟半个月，紫灯以自设备用金额度为限。备用金仅来自超过月度计划的券商可用现金。</small>
    <p>${cycle.completed?'本月已标记完成。':''}${model.fresh?'':'按最近快照演示。'}${available<budget?'券商可用现金低于计划，请先核对余额。':''}仅供核对计划，不下单、不记账。</p>
    ${nav('settings','设置月度额度与备用金上限 →')}
  </details>`;
}
function primaryCard(summary) {
  const settings=appState.settings;
  const sym=settings.coreSymbol;
  if (!sym) return `<div class="split setup-plan"><small>还没有指定常规定投标的</small>${nav('settings','导入策略或手填 →')}</div>`;
  const q=appState.market.quotes[sym] || {};
  const held=active(summary).some(h=>h.symbol===sym);
  const lastQuote=q.quotedAt && q.origin==='联网' && Date.now()-q.quotedAt>30*60000;
  const status=!held?'尚无该标的持仓，不发起行情查询':!ui.liveHoldingsQuotes?'自动报价已关闭':ui.liveSync.status==='loading'?'查询中':
    ui.liveSync.status==='error' || ui.liveSync.status==='cache' || ui.liveSync.missing?.includes(sym)?'本轮无有效报价，沿用快照':lastQuote?'最近报价已超过 30 分钟':'自动报价已开启';
  const time = q.quotedAt && q.origin==='联网' ? '源时间 '+timeLabel(q.quotedAt) :
    q.quoteDate ? '记录于 '+esc(q.quoteDate) : '无日期';
  const fx=ui.fxInfo;
  const dateLabel=stamp=>Number.isFinite(stamp) && stamp>0 && stamp<4102444800000 ? new Date(stamp).toISOString().slice(0,10) : '待公布';
  const events=Array.isArray(q.distributions)? q.distributions.filter(d=>d && (d.ex || d.pay)) : [];
  const divs=events.filter((d,i)=>events.findIndex(t=>t.ex===d.ex && t.pay===d.pay)===i)
    .map(d=>`<div class="split line"><span>除息 ${dateLabel(d.ex)}<small>支付 ${dateLabel(d.pay)}</small></span><strong>${d.amount>0 ? '每份 $'+Number(d.amount).toFixed(5) : '金额待公布'}</strong></div>`).join('');
  return `<section class="card" id="primaryCard">
    ${heading('常规定投 · '+esc(sym),nav('settings','策略设置'))}
    <div class="primary-info">
      <div>${metric('最近报价 · USD',q.price>0?formatMoney(q.price):'—')}<small>${esc(q.origin || '账本')} · ${time}</small></div>
      <div>${metric('美元兑人民币',Number(fx.rate).toFixed(4))}<small>${esc(fx.source)} · ${esc(fx.asOf || '无日期')}</small></div>
    </div>
    <small>${status}${!lastQuote && q.origin==='联网' && q.delayLabel?' · '+esc(q.delayLabel):''} · ${nav('import','行情权限')}</small>
    <details id="distributionInfo" ${ui.divOpen?'open':''}><summary>分红日历${events.length?' · '+events.length+' 项':' · 暂无公告数据'}</summary>
      ${divs || '<p>行情源尚未提供有效分红日期，可在简报中核对发行人公告。</p>'}
      <small>${events.length?'行情快照 '+esc(q.distributionDate || '日期未知')+' · ':''}仅供核对，税后收入按实际到账记录。${nav('income','查看实收')}</small>
    </details>
  </section>`;
}

function planSettings(s) {
  return `<section class="card">
    ${heading('常规定投策略','<button type="button" class="btn-outline" id="choosePlan">导入本机说明</button>')}
    <input hidden type="file" accept=".md,.txt,text/plain,text/markdown" id="planFile">
    <small>可选择 Markdown 或纯文本。只预览核心代码、配置目标、日期和比例规则，不保留原文，不录入交易或开启行情。</small>
    <div id="planPreview" role="status"></div>
    <div class="form-grid">
      ${field('coreSymbol','唯一常规定投代码',s.coreSymbol || '','text','maxlength="12" autocomplete="off"')}
      ${field('bonusPct','奖金投向核心 %',s.bonusCorePct ?? '')}
      ${field('protectedUsd','账内应急金 (USD)',s.protectedUsd || '')}
      ${field('blueMin','蓝灯起始倍数',s.blueMin ?? 1.5)}
      ${field('blueMax','蓝灯最高倍数',s.blueMax ?? 2)}
    </div>
    <small>常规定投代码自动归入核心。账内应急金先从银行现金预留，再从券商现金预留，仍计入资产，不参与计划测算。账外应急金无需填写。</small>
  </section>`;
}

function bindPlanFile() {
  const input=get('planFile');
  if (!input) return;
  get('choosePlan').onclick=()=>input.click();
  input.onchange=async()=>{
    const file=input.files[0];
    input.value='';
    if (!file) return;
    const preview=get('planPreview');
    const request=Symbol();
    input.pendingPreview=request;
    preview.replaceChildren();
    if (file.size>512*1024) {preview.textContent='说明文件过大，请选择精简的策略说明。';return;}
    try {
      const plan=readPlan(await file.text());
      if (!preview.isConnected || input.pendingPreview!==request) return;
      const values={coreSymbol:plan.coreSymbol,...plan.targets,...plan.rules,day:plan.monthlyDcaDay,
        bonusPct:plan.bonusCorePct,blueMin:plan.blueMin,blueMax:plan.blueMax};
      const items=[
        '常规定投 '+plan.coreSymbol,
        plan.targets && '核心 / 卫星 / 防守 '+Object.values(plan.targets).join('% / ')+'%',
        plan.monthlyDcaDay && '每月 '+plan.monthlyDcaDay+' 日',
        plan.bonusCorePct!=null && '奖金核心占比 '+plan.bonusCorePct+'%',
        plan.rules && '回撤阈值 '+plan.rules.dip+'% / '+plan.rules.deep+'% · 远期 PE '+plan.rules.warm+' / '+plan.rules.hot,
        plan.blueMin && '蓝灯 '+plan.blueMin+'–'+plan.blueMax+' 倍'
      ].filter(Boolean);
      preview.innerHTML=`<div class="card-accent"><strong>策略预览 · 尚未写入</strong>
        ${items.map(item=>`<div>${esc(item)}</div>`).join('')}
        <small>未识别的设置维持原值。核对后点击下方按钮，再到页尾保存。</small>
        <div class="actions"><button id="applyPlan" class="btn-outline">填入设置</button><button id="cancelPlan" class="btn-link">取消</button></div></div>`;
      get('cancelPlan').onclick=()=>preview.replaceChildren();
      get('applyPlan').onclick=()=>{
        for (const [key,v] of Object.entries(values)) if (v!==undefined) get(key).value=v;
        preview.textContent='已填入表单，点击页尾「保存偏好与计划」后生效。';
      };
    } catch (_) { if (input.pendingPreview===request) preview.textContent='无法确认唯一的核心仓标题。请使用“核心仓：代码”标题或手动填写。'; }
  };
}

function planOverview(summary) {
  const s=appState.settings;
  if (!s.coreSymbol) return '';
  const split=s.bonusCorePct;
  const funds=planFunds(appState,summary,0,'green');
  return `<details class="plan-sources" id="planSources" ${ui.sourcesOpen?'open':''}>
    <summary>奖金、在途与防守资金</summary>
    <p>${split!=null ? `年度奖金单独分配 · ${Number(split)}% 核心 / ${100-Number(split)}% 直接短债` : '超额结余与年度奖金优先补满防守目标，余下全部投入核心'} · ${nav('sandbox','测算奖金')}</p>
    <div class="split line">在途 · 待到账核对<strong>${money(summary.inTransitUsd)}</strong></div>
    <div class="split line">A 池 · 过渡基金<strong>${money(summary.cashEtfUsd)}</strong></div>
    <div class="split line">B 池 · 未到期短债估值<strong>${money(funds.tbillPool)}</strong></div>
    <div class="split line">账内应急预留<strong>${money(funds.protectedUsd)}</strong></div>
    <small>在途资金与奖金单列，应急预留不重复计入资产。${funds.protectedUsd>funds.bank+funds.broker?'已结算现金不足以覆盖应急预留。':''}${nav('import','核对资金')}</small>
  </details>`;
}

function strategyEstimate(model,summary) {
  const s=appState.settings,cycle=cycleForMonth(),budget=Number(cycle.plannedUsd);
  if (!(budget>0)) return '';
  const code=model.signal.code;
  const f=planFunds(appState,summary,budget,code);
  const range=(lo,hi)=>money(lo)+(Math.abs(hi-lo)>0.005?' – '+money(hi):'');
  const q=appState.market.quotes[s.coreSymbol];
  const extra=code==='blue' || code==='purple';
  const price=Number(q?.price);
  const priceTime=q?.quotedAt && q.origin==='联网'? timeLabel(q.quotedAt) : q?.quoteDate;
  const units=x=>formatQty(Math.floor(x/price*10000)/10000);
  return `<details id="planEstimate" ${watch.estimateOpen?'open':''}><summary>月度计划 · ${esc(s.coreSymbol)} · ${model.signal.badge}</summary>
    <div class="split line">月度资金投向核心<strong>${money(f.base)}</strong></div>
    <div class="split line">月度资金转入防守<strong>${money(f.defense)}</strong></div>
    ${extra?`<div class="split line">B 池${code==='purple'?'可分批动用上限':'分批模拟'}<strong>${range(f.low,f.high)}</strong></div>
      <small>${f.high>0?'以未到期短债估值为上限，需先核实兑付与结算。':'当前可模拟额度为零，维持月度金额。'}</small>`:''}
    <div class="split line">${code==='purple'?'含后续分批的总上限':'核心模拟合计'}<strong>${range(f.base+f.low,f.base+f.high)}</strong></div>
    ${f.base>0 && price>0 ? `<small>按 ${esc(priceTime || '日期未知')} 的 ${formatMoney(price)} 估算约 ${units(f.base+f.low)}${f.high>f.low?' – '+units(f.base+f.high):''} 份，未计费用。</small>`:''}
    <p>${!model.fresh?'按最近快照演示。':''}${cycle.completed?'本月已标记完成。':''}${f.spendable<budget?'扣除应急预留后，券商现金低于月度预算。':''}以整月计划测算，不扣已成交金额，不自动下单或记账。</p>
  </details>`;
}

function accountLabel(acc) {
  return acc==='Bank'?'银行':['Schwab','Demo Broker'].includes(acc)?'券商':esc(acc || '原账户');
}

function validAccountName(name) {
  return typeof name==='string' && /^[A-Za-z0-9\u4e00-\u9fa5 ._-]{1,24}$/.test(name);
}

function recomputeSnapshotsInvested(state) {
  if (!Array.isArray(state.historySnapshots)) state.historySnapshots=[];
  for (const point of state.historySnapshots) {
    const invested=state.capitalFlows.reduce((sum,f)=>f.date<=point.date?
      sum+(f.type==='withdrawal'?-1:1)*Number(f.amountUsd):sum,0);
    if (!Number.isFinite(invested)) return false;
    point.investedUsd=Number(invested.toFixed(2));
  }
  recordHistoryPoint(state);
  return true;
}

function validTradeSequence(transactions) {
  const qtyBySym=new Map();
  const sorted=[...transactions].sort((a,b)=>String(a.date).localeCompare(String(b.date)));
  for (const tx of sorted) {
    if (!tx?.symbol) continue;
    const sym=String(tx.symbol).toUpperCase();
    const qty=Math.abs(Number(tx.quantity) || 0);
    const cur=qtyBySym.get(sym) || 0;
    const act=String(tx.action || '').toLowerCase();
    if (act.includes('buy') || act.includes('reinvest')) qtyBySym.set(sym,cur+qty);
    else if (act.includes('sell')) {
      if (cur+1e-8<qty) return false;
      qtyBySym.set(sym,Math.max(0,cur-qty));
    }
  }
  return true;
}

function flowReview(summary) {
  const sorted=appState.capitalFlows.map((f,idx)=>({f,idx})).sort((a,b)=>String(b.f.date).localeCompare(String(a.f.date)));
  const lines=sorted.map(({f,idx})=>{
    const out=f.type==='withdrawal';
    const account=accountLabel(f.account);
    const rate=Number(f.fxCnyAtTx);
    return `<div class="split line"><span>${esc(f.date)} · ${out?'出金':f.historical?'补录历史入金':'入金'}
      <small>${account} · ${rate>0?'汇率 '+rate.toFixed(4):'未记录汇率'}</small></span>
      <span class="record-actions"><strong>${formatMoney((out?-1:1)*Number(f.amountUsd),'USD',true)}</strong>
      <button type="button" class="btn-link" data-edit-flow="${idx}">更正</button></span></div>`;
  });
  return `<details id="flowReview"><summary>核对出入金 · ${sorted.length} 笔</summary>
    <p>以美元核对。外部入金减出金等于累计净投入。买卖、内部转账不计入。点击「更正」可原位修正日期、账户、金额或汇率（不重复增减当前现金）。</p>
    <div class="split line">总资产<strong>${formatMoney(summary.totalValueUsd,'USD')}</strong></div>
    <div class="split line">净投入<strong>${formatMoney(summary.investedUsd,'USD')}</strong></div>
    <div class="split line">差额<strong>${formatMoney(summary.totalReturnUsd,'USD',true)}</strong></div>
    ${lines.join('') || '<small>暂无出入金流水，请对照原始账单。</small>'}</details>`;
}

function tradeReview() {
  const sorted=appState.transactions.map((t,idx)=>({t,idx})).sort((a,b)=>String(b.t.date).localeCompare(String(a.t.date)));
  const lines=sorted.map(({t,idx})=>{
    const sell=/sell/i.test(t.action);
    const amt=Math.abs(Number(t.amount ?? Number(t.quantity)*Number(t.price)));
    const fees=Number(t.fees) || 0;
    return `<div class="split line"><span>${esc(t.date)} · ${sell?'卖出':'买入'} ${esc(t.symbol)}
      <small>${accountLabel(t.account)} · ${formatQty(Number(t.quantity))} 股 × ${formatMoney(Number(t.price),'USD')}${fees>0?' · 费用 '+formatMoney(fees,'USD'):''}</small></span>
      <span class="record-actions"><strong>${formatMoney(amt,'USD')}</strong>
      <button type="button" class="btn-link" data-edit-tx="${idx}">更正</button></span></div>`;
  });
  return `<details id="tradeReview"><summary>核对成交记录 · ${sorted.length} 笔</summary>
    <p>原位更正成交日期、代码、账户、股数或成交价。仅修正成交与持仓加权成本，不会重复扣减或退回当前现金；现金余额请在下方单独核对。</p>
    ${lines.join('') || '<small>暂无成交记录。</small>'}</details>`;
}

function cashReview(summary) {
  const settled=appState.cashBalances.filter(c=>c.status==='settled' && Number(c.amountUsd)>0);
  const sumAcc=pred=>settled.filter(pred).reduce((n,c)=>n+Number(c.amountUsd),0);
  const brokerUsd=sumAcc(c=>['Schwab','Demo Broker'].includes(c.account));
  const bankUsd=sumAcc(c=>c.account==='Bank');
  const customAccounts=[...new Set(settled.filter(c=>!['Bank','Schwab','Demo Broker'].includes(c.account)).map(c=>c.account))];
  const totalSettled=settled.reduce((n,c)=>n+Number(c.amountUsd),0);
  const customRows=customAccounts.map(acc=>{
    const val=sumAcc(c=>c.account===acc);
    return `<div class="split line"><span>${esc(acc)} · 已结算现金</span>
      <span class="record-actions"><strong>${formatMoney(val,'USD')}</strong>
      <button type="button" class="btn-link" data-calibrate-cash="${esc(acc)}">校准</button></span></div>`;
  }).join('');
  return `<details id="cashReview"><summary>核对已结算现金 · ${formatMoney(totalSettled,'USD')}</summary>
    <p>对照账户实际已结算可用美元校准现金快照。仅修正现金余额，不新增出入金流水，不改变累计净投入与在途资金。</p>
    <div class="split line"><span>券商 · 已结算现金</span>
      <span class="record-actions"><strong>${formatMoney(brokerUsd,'USD')}</strong>
      <button type="button" class="btn-link" data-calibrate-cash="Schwab">校准</button></span></div>
    <div class="split line"><span>银行 · 已结算现金</span>
      <span class="record-actions"><strong>${formatMoney(bankUsd,'USD')}</strong>
      <button type="button" class="btn-link" data-calibrate-cash="Bank">校准</button></span></div>
    ${customRows}
    ${summary.inTransitUsd>0?`<small>另有在途资金 ${formatMoney(summary.inTransitUsd,'USD')}，到账请在下方「资金管理 · 内部转账」确认。</small>`:''}</details>`;
}

function sameDeposit(date,amount,excludeIdx=-1) {
  return appState.capitalFlows.some((f,i)=>i!==excludeIdx && f.type!=='withdrawal' && f.date===date &&
    Math.round(Number(f.amountUsd)*100)===Math.round(amount*100));
}

function backfillDeposit(common,amount) {
  const {date,fxCnyAtTx:fx}=common;
  if (!Number.isSafeInteger(Math.round(amount*100)) || Math.abs(amount*100-Math.round(amount*100))>1e-6 ||
      !Number.isFinite(amount*fx) || amount<0.01)
    return alert('请填写有效入金金额，最多两位小数。');
  if (sameDeposit(date,amount)) return alert('已有同日同金额入金，请先核对出入金，不重复补录。');
  const before=computePortfolioSummary(appState,ui.fxInfo.rate,getTodayStr()).investedUsd;
  if (!confirm(`确认补录 ${date} 的外部入金 ${formatMoney(amount,'USD')}，汇率 ${fx}？\n净投入从 ${formatMoney(before,'USD')} 变为 ${formatMoney(before+amount,'USD')}。现金、股数和总资产不变。请确认该款未计入其他入金。`)) return;
  const next=structuredClone(appState);
  next.capitalFlows.push({...common,type:'deposit',amountUsd:amount,historical:true});
  if (!recomputeSnapshotsInvested(next)) return alert('原出入金流水异常，请核对后再补录。');
  if (blocked) return alert('当前页面已暂停保存，请先核对本机账本。');
  try {storeLedger(next);} catch (_) {return alert('补录未保存，请核对本机存储或其他页面的修改。');}
  rememberEntry();
  appState=next;
  ui.csvPreview=null;
  navigate('overview');
}

// 多笔校对先预览，整批写入一次，避免中间状态触发跨端同步。
function bindBatchReview() {
  const input=get('editBatch'),output=get('editResult'),commit=get('editCommit');
  let pending=null;
  function reset() {pending=null;commit.hidden=true;output.textContent='';}
  input.oninput=reset;
  get('editPreview').onclick=()=>{
    reset();
    const next=structuredClone(appState),lines=[],seen=new Set();
    const usd=n=>formatMoney(n,'USD');
    const cents=n=>Math.round(Number(n)*100);
    const check=(ok,msg='请按格式核对日期、金额和汇率')=>{if(!ok)throw new Error(msg);};
    function date(d) {
      check(/^\d{4}-\d{2}-\d{2}$/.test(d) && d<=getTodayStr() && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10)===d);
      return d;
    }
    function number(v,decimal=false) {
      check(/^\d+(\.\d+)?$/.test(v) && +v>0 && Number.isSafeInteger(cents(v)) &&
        (!decimal || !v.includes('.') || v.split('.')[1].length<=2));
      return +v;
    }
    function one(rows) {
      check(rows.length===1 && !seen.has(rows[0]),'原始记录不存在、重复或已更正，请核对流水');
      seen.add(rows[0]);
      return rows[0];
    }
    try {
      const records=input.value.trim().split(/[;；\n]+/).filter(x=>x.trim());
      check(records.length && records.length<=12);
      for(const rec of records) {
        const [op,a,b,c,d,e,...rest]=rec.trim().split(/\s+/);
        check(!rest.length);
        if(op==='补入') {
          check(!e && validAccountName(d));
          const f={id:'manual-'+crypto.randomUUID(),date:date(a),type:'deposit',amountUsd:number(b,true),fxCnyAtTx:number(c),account:d,historical:true};
          check(!next.capitalFlows.some(x=>x.type==='deposit' && x.date===a && cents(x.amountUsd)===cents(b)),'已有同日同金额入金');
          seen.add(f);
          next.capitalFlows.push(f);
          lines.push(a+' 补录 '+d+' 入金 '+usd(+b)+'，汇率 '+c+'，不加现金');
        } else if(op==='入金') {
          check(!d && number(b,true)!==number(c,true));
          date(a);
          const f=one(next.capitalFlows.filter(x=>x.type==='deposit' && x.date===a && cents(x.amountUsd)===cents(b)));
          check(!next.capitalFlows.some(x=>x.type==='deposit' && x.date===a && cents(x.amountUsd)===cents(c)),'更正后与其他入金重复');
          f.amountUsd=+c;
          delete f.rawSig;
          lines.push(a+' '+accountLabel(f.account)+'入金 '+usd(+b)+' → '+usd(+c));
        } else if(op==='买入') {
          check(validSymbol(a) && date(d)!==date(e));
          const qty=number(b),price=number(c);
          const t=one(next.transactions.filter(x=>x.symbol===a && /^buy$/i.test(x.action) && Number(x.quantity)===qty && Number(x.price)===price && x.date===d));
          check(!t.reserveAllocation && !next.transactions.some(x=>x.symbol===a && x.date===e),'目标日已有成交或关联了加仓档位');
          t.date=e;
          delete t.rawSig;
          lines.push(a+' 买入 '+b+' × '+c+'，'+d+' → '+e);
        } else if(op==='余款') {
          check(!b && !seen.has('cash'));
          seen.add('cash');
          const rows=next.cashBalances.filter(x=>x.account==='Schwab' && x.status==='settled');
          const from=rows.reduce((n,x)=>n+Number(x.amountUsd),0);
          const to=a==='0'?0:number(a,true);
          check(rows.length<=1 && from>=0,'请在现金明细中分别核对多笔余额');
          if(rows.length)rows[0].amountUsd=to;
          else if(to)next.cashBalances.push({id:'cash-'+crypto.randomUUID(),status:'settled',account:'Schwab',amountUsd:to,label:'现金校准'});
          lines.push('券商已结算现金 '+usd(from)+' → '+usd(to));
        } else check(false,'无法识别该行类型');
      }
      check(validTradeSequence(next.transactions) && recomputeSnapshotsInvested(next),'请核对持仓时间顺序与资金流水');
      const s=computePortfolioSummary(next,ui.fxInfo.rate,getTodayStr());
      lines.push('更正后净投入 '+usd(s.investedUsd)+'，现金合计 '+usd(s.totalCashUsd)+'，总资产 '+usd(s.totalValueUsd));
      pending={next,raw:input.value,version:storedVersion,before:JSON.stringify(appState)};
      output.textContent=lines.join('\n');
      commit.hidden=false;
    } catch(err) {output.textContent='校对失败。'+(err instanceof TypeError?'请检查输入格式':err.message);}
  };
  commit.onclick=()=>{
    const draft=pending;
    reset();
    if (!draft || blocked || ui.gistSync.busy || session?.running || draft.raw!==input.value ||
        draft.version!==storedVersion || JSON.stringify(appState)!==draft.before)
      return output.textContent='账本已变化或同步中，请重新预览。';
    try {storeLedger(draft.next);} catch (_) {output.textContent='保存失败，请核对本机存储。';return;}
    rememberEntry();
    appState=draft.next;
    ui.csvPreview=null;
    navigate('overview');
  };
}

function entryForm(summary) {
  return `<section class="card">
    ${heading('记一笔',nav('income','股息与利息 →'))}
    <form id="manualEntryForm">
      <div class="form-grid">
        <label><span class="field-label">类型</span><select class="select-field" id="meKind">
          <option value="buy">买入</option><option value="sell">卖出</option><option value="deposit">入金</option><option value="pastDeposit">补录历史入金（不加现金）</option><option value="withdrawal">出金</option><option value="tbill">短债认购</option>
        </select></label>
        ${field('meDate','日期',getTodayStr(),'date','required')}
        <label><span class="field-label">理由（可选）</span>${tags()}</label>
      </div>
      <div class="form-grid" id="accountPicker">
        <label><span class="field-label">资金账户</span><select class="select-field" id="meAccount"><option value="Schwab">券商</option><option value="Bank" hidden>银行</option><option value="Other">其他账户</option></select></label>
        <label class="hidden" id="meCustomAccountWrap"><span class="field-label">其他账户名称</span><input class="input-field" id="meCustomAccount" type="text" maxlength="24" placeholder="外部券商或账户简称"></label>
      </div>
      <div class="form-grid" id="meTradeFields">${field('meSymbol','代码',appState.settings.coreSymbol || '','text')}${field('meQty','股数')}${field('mePrice','成交价 (USD)')}</div>
      <div class="form-grid hidden" id="bondFields">${field('bondCode','短债编号','','text')}${field('face','面值 (USD)')}${field('maturity','到期日','','date')}</div>
      <div class="form-grid">
        ${field('meAmount','金额 (USD)，交易可按股数推算')}
        <div>
          ${field('meFx','交易日汇率，默认当前汇率',ui.fxInfo.rate.toFixed(4))}
          <div class="fx-assist"><button type="button" class="btn-link" id="btnFetchEntryFx">按日期查公开汇率</button><small id="entryFxHint" role="status"></small></div>
        </div>
      </div>
      <div class="actions"><button class="btn-primary" id="btnSubmitManual" type="submit">保存记录</button><small id="manualHint">买入从可用现金扣除，余额不足时先提示</small></div>
    </form>
    ${flowReview(summary)}
    ${tradeReview()}
    ${cashReview(summary)}
    <details id="flowEditor"><summary>批量核对与更正</summary>
      <small>每行一项，空格分隔，日期填 YYYY-MM-DD，金额用美元。请先备份，预览无误后整批保存。</small>
      <ul><li>补入 日期 金额 汇率 账户简称</li><li>入金 日期 原金额 新金额</li><li>买入 代码 股数 单价 原日期 新日期</li><li>余款 券商已结算现金余额</li></ul>
      <small>补入及更正入金仅影响本金。买入只改日期，保留原交易汇率。余款只校准券商现金。不执行交易。</small>
      <label><span class="field-label">更正内容</span><textarea rows="5" class="input-field" id="editBatch" autocomplete="off" spellcheck="false"></textarea></label>
      <button type="button" id="editPreview" class="btn-outline">预览更正</button>
      <p id="editResult" role="status"></p>
      <button type="button" id="editCommit" class="btn-primary" hidden>确认保存更正</button>
    </details>
  </section>`;
}

function manualEntry(e) {
  e.preventDefault();
  const kind=value('meKind'), date=value('meDate'), tag=value('reason');
  const sym=value('meSymbol').toUpperCase(), qty=num('meQty'), price=num('mePrice');
  const fx=num('meFx'), trade=['buy','sell'].includes(kind);
  const amount=num('meAmount') || (trade ? qty*price : 0);
  const credit=kind==='deposit' || kind==='sell';
  const rawAcc=['buy','sell','deposit','pastDeposit','withdrawal'].includes(kind)?value('meAccount'):'Schwab';
  const customAcc=get('meCustomAccount')?.value.trim() || '';
  if (rawAcc==='Other' && !validAccountName(customAcc)) return alert('请填写有效的账户名称（1–24 个字符）');
  if (trade && rawAcc==='Bank') return alert('证券买卖请选择券商或其他交易账户');
  const account=rawAcc==='Other'?customAcc:rawAcc;
  const settled=appState.cashBalances.filter(c=>c.status==='settled' && c.amountUsd>0 && (account==='Bank'?c.account==='Bank':account==='Schwab'?['Schwab','Demo Broker'].includes(c.account):c.account===account));
  const cash=settled.reduce((n,c)=>n+Number(c.amountUsd),0);
  const id='manual-'+crypto.randomUUID();
  const common={id,date,tag,account,fxCnyAtTx:fx};
  if (!date || date>getTodayStr() || !(fx>0 && amount>0 && Number.isFinite(amount))) return alert('请核对日期、金额和汇率');
  if (kind==='pastDeposit') return backfillDeposit(common,amount);
  if (kind==='deposit' && sameDeposit(date,amount) &&
      !confirm('已有同日同金额入金。确认这是另一笔独立到账，并且需要增加现金吗？')) return;
  if (trade && (!validSymbol(sym) || price<=0 || qty<0 || (qty && Math.abs(amount-price*qty)>0.01))) return alert('请填写代码、成交价，并核对股数和金额');
  if (kind==='sell') {
    const owned=computePortfolioSummary({...appState,transactions:appState.transactions.filter(t=>t.date<=date)},fx,date).holdings.find(h=>h.symbol===sym);
    if (!owned || owned.quantity+1e-8 < (qty || amount/price)) return alert('卖出数量超过持仓');
  }
  if (kind==='tbill' && (!validSymbol(value('bondCode').toUpperCase()) || num('face')<amount || value('maturity')<=date)) return alert('请核对编号、面值和到期日');
  if (kind==='withdrawal' && amount>cash+0.005) return alert('当前账户余额不足，无法记录出金');
  if (!credit && cash+0.005<amount && !confirm('本机可用现金不足。仍记录这笔历史交易并扣完可用余额？请随后核对现金快照。')) return;
  rememberEntry();
  if (trade) {
    appState.transactions.push({...common,action:credit?'Sell':'Buy',symbol:sym,description:sym,
      quantity:qty || amount/price,price,fees:0,amount:credit?amount:-amount});
  } else if (kind==='tbill') {
    const face=num('face'), maturity=value('maturity');
    const days=(Date.parse(maturity)-Date.parse(date))/86400000;
    appState.tbills.push({id,cusip:value('bondCode').toUpperCase(),purchaseDate:date,maturityDate:maturity,
      faceValueUsd:face,costUsd:amount,yieldPct:(face/amount-1)*36500/days});
  } else appState.capitalFlows.push({...common,type:kind,amountUsd:amount});
  if (credit) appState.cashBalances.push({id:'cash-'+id,account,status:'settled',amountUsd:amount,label:trade?'卖出所得':'手动入金'});
  else deductCashFromBalances(amount,settled);
  ui.csvPreview=null;
  recordHistoryPoint();
  saveState();
  navigate('overview');
  if (trade && ui.liveHoldingsQuotes) runLiveSync(false);
}

// 本机仅保留各条业务记录的摘要，导出、加密上传时排除。行情、缓存、自动快照不计作编辑。
function portableLedger(ledger) {
  const { _localRevision, ...data } = ledger;
  return structuredClone(data);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));
  return value;
}

async function digest(text) {
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

const moneyGroups = ['transactions','capitalFlows','cashBalances','tbills','dividends','transfers'];
const groupLabels = {transactions:'成交',capitalFlows:'出入金',cashBalances:'现金',tbills:'短债',dividends:'收入',
  transfers:'转账',journal:'手记',notes:'持仓笔记',settings:'设置',plan:'定投计划',checks:'季度复核',estimate:'估值基准',prices:'手动报价'};

function businessRecords(ledger) {
  const entries = [];
  for (const key of [...moneyGroups,'journal']) {
    const ids = new Map();
    for (const [i,item] of (ledger[key] || []).entries()) {
      const id = String(item.id ?? ('legacy-'+i));
      const seq = ids.get(id) || 0;
      ids.set(id,seq+1);
      entries.push([key,id+'#'+seq,item]);
    }
  }
  for (const [key,note] of Object.entries(ledger.notes)) entries.push(['notes',key,note]);
  const sp=ledger.market.sp500;
  entries.push(['settings','all',ledger.settings],
    ['plan','all',[ledger.monthlyCycle,ledger.planLog || {},ledger.planStartMonth]],
    ['checks','all',ledger.satelliteHealthCheck],
    ['estimate','all',[sp.forwardEpsConsensus,sp.epsDate]],
    ['prices','all',ledger.priceEdits || {}]);
  return entries;
}

async function fingerprints(ledger) {
  const rows=businessRecords(ledger);
  const result={};
  for (let i=0;i<rows.length;i+=100) {
    await Promise.all(rows.slice(i,i+100).map(async ([key,id,value])=>{
      const [name,hash]=await Promise.all([digest(key+'|'+id),digest(JSON.stringify(canonical(value)))]);
      result[key+':'+name]=hash;
    }));
  }
  return result;
}

function diffCounts(base, target) {
  const counts={added:0,changed:0,removed:0,total:0,groups:{}};
  for (const key of new Set([...Object.keys(base),...Object.keys(target)])) {
    if (base[key]===target[key]) continue;
    const group=key.split(':')[0];
    counts.groups[group]=(counts.groups[group] || 0)+1;
    counts.total++;
    counts[!Object.hasOwn(base,key)?'added':!Object.hasOwn(target,key)?'removed':'changed']++;
  }
  return counts;
}

const describeCounts = c => `新增 ${c.added} · 修改 ${c.changed} · 删除 ${c.removed}`;
const describeGroups = c => Object.entries(c.groups).map(([key,n])=>(groupLabels[key] || '其他')+' '+n).join(' · ');
function revisionFor(cfg) {
  const saved=loadGistSyncConfig();
  const base=appState._localRevision;
  return cfg.gistId && cfg.gistId===saved.gistId && cfg.lastSyncedAt && base?.stamp===cfg.lastSyncedAt &&
    base?.rows && typeof base.rows==='object' ? base.rows : null;
}

// 默认仅本页有效。可信设备凭证单独加密，不进入账本、偏好、备份或云端。
let session=null, autoTimer=0, draftField=null;
function sessionStatus(text) {
  const label=get('sessionLabel');
  if (session?.device && text) text=text.replace('本页自动同步','可信设备同步');
  label.hidden=!session && !text;
  label.textContent=text || '';
  if (session) session.message=text;
  if (get('autoStatus')) {
    get('autoStatus').textContent=text || '未解锁';
    const trusted=!!trustId();
    get('autoStart').hidden=!!session;
    get('autoStart').disabled=trustBusy || ui.gistSync.busy || blocked;
    get('trustEnable').hidden=trusted || !session?.verified || !!session.conflict || !window.isSecureContext || window.top!==window.self;
    get('trustEnable').disabled=trustBusy || !!session?.running;
    get('trustForget').hidden=!trusted;
    get('trustResume').hidden=!trusted || !!session;
    get('trustResume').disabled=trustBusy || blocked || ui.gistSync.busy;
    get('trustHint').textContent=trusted?'已启用。暂停或遮挡仅停止本页，下次打开会恢复。要永久停止，请解除信任。':'默认只在本页使用凭证。开启本页自动同步并成功核对后，可选择信任此设备。仅在私人设备上启用。';
    get('autoLock').textContent=trusted?'暂停本页同步':'锁定并停止';
    get('autoLock').hidden=!session;
    get('autoNow').hidden=!session;
    get('autoNow').disabled=!!session?.running;
    get('autoNow').textContent=session?.conflict?'核对差异':'立即核对';
    for (const id of ['btnPullGist','btnPushGist','btnSaveGistCfg','btnClearGistCfg','gistIdInput','gistPassphraseInput','gistTokenInput'])
      get(id).disabled=!!session || ui.gistSync.busy || trustBusy;
  }
}

function lockSession(message='') {
  trustEpoch++;
  clearTimeout(autoTimer);
  const old=session;
  session=null;
  if (old) {
    old.abort.abort();
    old.cfg.token=old.cfg.passphrase='';
    if (pendingChoice) pendingChoice();
  }
  for (const id of ['gistTokenInput','gistPassphraseInput']) if (get(id)) get(id).value='';
  sessionStatus(message);
}

function queueSession(delay=1800) {
  if (!session || session.conflict || document.hidden || blocked) return;
  if (!navigator.onLine) return sessionStatus('离线 · 联网后再核对');
  clearTimeout(autoTimer);
  autoTimer=setTimeout(()=>syncSession(),delay);
}

function hasDraft() {
  return draftField?.isConnected || !get('modalHost').classList.contains('hidden') ||
    ui.csvPreview || document.activeElement?.matches('textarea,input,select') ||
    ['trial','growth','wealth'].includes(ui.tab);
}

function allowOneWay(base,left,right) {
  if (!diffCounts(left,right).total) return 'same';
  if (!base) return 'review';
  const local=diffCounts(base,left),cloud=diffCounts(base,right);
  if (local.total && cloud.total) return 'review';
  const changed=local.total?left:right;
  // 成交会消耗现金余额行。删除独立业务记录则先让用户复核。
  const lost=Object.keys(base).filter(k=>!Object.hasOwn(changed,k));
  if (lost.some(k=>!k.startsWith('cashBalances:'))) return 'review';
  if (lost.length && !['transactions','capitalFlows','cashBalances','tbills','transfers'].some(group=>
    Object.keys(changed).some(k=>k.startsWith(group+':') && changed[k]!==base[k]))) return 'review';
  return local.total?'push':'pull';
}

function keepRecentQuotes(next,prior) {
  const sp=prior.market.sp500;
  if (sp.quotedAt && sp.quotedAt>Number(next.market.sp500.quotedAt||0) && sp.indexSource==='TradingView') {
    const {forwardEpsConsensus,epsDate}=next.market.sp500;
    next.market.sp500={...sp,forwardEpsConsensus,epsDate};
    delete next.market.sp500.forwardPe;
  }
  for (const sym of collectLedgerSymbols(next)) {
    const q=prior.market.quotes[sym],incoming=next.market.quotes[sym];
    if (q?.price>0 && q.quotedAt && q.quotedAt>Number(incoming?.quotedAt||0) &&
        !next.priceEdits?.[sym] && !prior.priceEdits?.[sym])
      next.market.quotes[sym]=structuredClone(q);
  }
}

// 每次均先读取并解密 Secret Gist。仅单端变化且基准可信时自动更新。
async function syncSession(review=false) {
  const job=session;
  if (job?.device && job.device!==trustId()) return lockSession('本机信任已解除');
  if (!job || job.running || blocked || document.hidden || ui.gistSync.busy || (job.conflict && !review)) return;
  if (!navigator.onLine) return sessionStatus('离线 · 联网后再核对');
  if (liveSyncInFlight || watch.loading) {
    if (review) return sessionStatus('行情更新中，稍后再核对');
    return queueSession(2500);
  }
  const cfg={...job.cfg,signal:job.abort.signal};
  if (!review && AbortSignal.any && AbortSignal.timeout)
    cfg.signal=AbortSignal.any([cfg.signal,AbortSignal.timeout(45000)]);
  const current=appState,before=storedVersion,initial=JSON.stringify(current);
  const saved=JSON.stringify(loadGistSyncConfig());
  const valid=()=>job===session && (!job.device || job.device===trustId()) && !blocked && !document.hidden && !ui.gistSync.busy &&
    current===appState && JSON.stringify(current)===initial && before===storedVersion && localStorage.getItem(STORAGE_STATE_KEY)===before &&
    saved===JSON.stringify(loadGistSyncConfig());
  const guard=()=>{
    if (!valid()) throw new Error('本机已变化');
    cfg.signal.throwIfAborted?.();
  };
  clearTimeout(autoTimer);
  job.running=true;
  sessionStatus('本页自动同步 · 正在核对');
  try {
    guard();
    const bound=loadGistSyncConfig();
    if (bound.gistId!==cfg.gistId) return lockSession('同步配置已变化，请重新解锁');
    cfg.lastSyncedAt=bound.lastSyncedAt;
    if (review) {
      const result=await reconcile(cfg);
      if (session!==job) return;
      job.conflict=result.includes('取消');
      if (!job.conflict) {job.verified=true;renderApp();}
      return sessionStatus(job.conflict?'已暂停 · 等待核对差异':'已核对 · 本页自动同步中');
    }
    const remote=await pullLedgerFromGist(cfg);
    guard();
    const cloud=prepareBackup(remote.plainJson),local=portableLedger(current);
    const [left,right]=await Promise.all([fingerprints(local),fingerprints(cloud)]);
    guard();
    const base=revisionFor(cfg);
    const choice=allowOneWay(base,left,right);
    if (choice==='review') {
      job.conflict=true;
      return sessionStatus('自动同步暂停 · 请核对差异');
    }
    if (choice==='pull' && hasDraft()) {
      job.deferred=true;
      return sessionStatus('云端有更新 · 离开编辑页后接收');
    }
    job.deferred=false;
    let stamp=remote.updatedAt;
    if (choice==='push') {
      const sent=await pushLedgerToGist(local,{...cfg,lastSyncedAt:stamp,expectedContent:remote.content,guard});
      guard();
      const check=await pullLedgerFromGist(cfg);
      guard();
      if (check.content!==sent.content) {
        job.conflict=true;
        return sessionStatus('上传后检测到其他写入 · 请核对差异');
      }
      stamp=check.updatedAt;
    }
    guard();
    if (choice!=='same' || !base || stamp!==bound.lastSyncedAt || diffCounts(base,left).total) {
      const next=choice==='pull'?cloud:local;
      if (choice==='pull') keepRecentQuotes(next,current);
      next._localRevision={stamp,rows:choice==='pull'?right:left};
      storeLedger(next);
      saveGistSyncConfig({gistId:cfg.gistId,lastSyncedAt:stamp});
      if (choice==='pull') {
        appState=next;
        lastEntry=null;
        ui.selectedSymbol='';
        watch.live=false;
        get('indexNotice').hidden=true;
        renderApp();
      } else {
        current._localRevision=next._localRevision;
        updatePending();
      }
    }
    job.verified=true;
    job.failures=0;
    sessionStatus('本页自动同步 · '+({push:'已上传',pull:'已接收',same:'已核对'})[choice]+' '+new Date().toLocaleTimeString('zh-CN',{hour12:false}));
  } catch (error) {
    if (session!==job) return;
    if (blocked) return lockSession('本机已变化，自动同步已锁定');
    if (!valid()) {
      sessionStatus('等待核对最新修改');
      queueSession();
    } else if (!navigator.onLine || error instanceof TypeError || error.name==='TimeoutError') {
      sessionStatus('网络不可用 · 稍后重试');
      queueSession(Math.min(120000,5000*2**Math.min(job.failures++,5)));
    } else if (/其他版本|其他写入/.test(error.message)) {
      job.conflict=true;
      sessionStatus('自动同步暂停 · 云端版本已变，请核对差异');
    } else {
      if (job.device && job.device===trustId() && /Token 无效|解密失败|公开列表项/.test(error.message))
        revokeTrust('自动同步已锁定 · 已解除信任，请核对凭证和云端备份');
      else lockSession('自动同步已锁定 · 请核对凭证、云端文件和本机存储');
    }
  } finally {
    job.running=false;
    if (job===session) sessionStatus(job.message);
  }
}

let trustBusy=false, trustEpoch=0;
function canResume() {
  return !blocked && !session && !ui.gistSync.busy && !get('workspace').hidden &&
    !!storedVersion && window.isSecureContext && window.top===window.self;
}

function startSession(cfg,device='') {
  session={cfg,device,abort:new AbortController(),failures:0};
  for (const id of ['gistTokenInput','gistPassphraseInput']) if (get(id)) get(id).value='';
  sessionStatus('本页自动同步 · 待核对');
  queueSession(0);
}

async function restoreTrust() {
  const id=trustId(),epoch=trustEpoch;
  if (!id || !canResume() || trustBusy) return;
  const {gistId}=loadGistSyncConfig();
  if (!gistId) return;
  trustBusy=true;
  sessionStatus('正在读取本机加密凭证');
  try {
    const cfg=await recallDevice(id,gistId);
    if (epoch===trustEpoch && trustId()===id && canResume() && loadGistSyncConfig().gistId===gistId)
      startSession(cfg,id);
  } catch (_) {
    if (epoch===trustEpoch) sessionStatus('无法恢复同步 · 请解除信任后重新设置');
  } finally {
    trustBusy=false;
    sessionStatus(session?.message || get('sessionLabel').textContent);
  }
}

function revokeTrust(message) {
  const id=trustId();
  lockSession(message);
  if (!id) return;
  forgetDevice(id).catch(()=>sessionStatus('清理凭证失败，请先导出账本备份，再清除本站数据'));
  sessionStatus(message);
}

async function enableTrust() {
  const job=session;
  if (!job?.verified || job.conflict || job.running || trustBusy || trustId() || blocked) return;
  if (!confirm('仅限私人设备。此浏览器会保存加密凭证及可自动解密的密钥。以后打开网站无需验证即可同步。能使用此浏览器的人或恶意同源脚本可能访问账本和凭证。确认信任此设备？')) return;
  trustBusy=true;
  sessionStatus('正在验证本机加密存储');
  try {
    const valid=()=>session===job && !blocked && !job.conflict && !job.running &&
      !get('workspace').hidden && loadGistSyncConfig().gistId===job.cfg.gistId;
    const id=await rememberDevice(job.cfg,valid);
    if (session!==job) {await forgetDevice(id);return;}
    job.device=id;
    sessionStatus('已信任此设备 · 重新打开自动同步');
  } catch (_) {
    if (session===job) sessionStatus('无法保存设备凭证 · 本页仍可同步');
  } finally {
    trustBusy=false;
    sessionStatus(session?.message || get('sessionLabel').textContent);
  }
}

function bindSession(readForm) {
  sessionStatus(session?.message || get('sessionLabel').textContent);
  get('autoStart').onclick=()=>{
    const cfg=readForm();
    if (blocked || ui.gistSync.busy || session) return;
    if (!cfg.gistId || cfg.gistId!==loadGistSyncConfig().gistId)
      return alert('请先核对并绑定已有的加密备份，首次使用可先新建备份。');
    if (!cfg.token || cfg.passphrase.length<12) return alert('请填写 Token 和至少 12 个字符的加密口令。');
    startSession(cfg);
  };
  get('trustEnable').onclick=enableTrust;
  get('trustResume').onclick=restoreTrust;
  get('trustForget').onclick=()=>{
    if (confirm('解除此浏览器的信任并删除加密凭证？本机账本与云端备份会保留。'))
      revokeTrust('已解除本机信任 · 自动同步已停止');
  };
  get('autoLock').onclick=()=>lockSession(trustId()?'本页已暂停 · 重新打开会恢复同步':'自动同步已锁定');
  get('autoNow').onclick=()=>syncSession(!!session?.conflict);
}

let diffSequence=0;
async function updatePending() {
  const btn=get('syncSummary');
  if (!btn || !appState) return;
  const seq=++diffSequence;
  const cfg=loadGistSyncConfig();
  const base=revisionFor(cfg);
  btn.textContent=cfg.gistId ? '同步状态待核对' : '本机账本 · 加密同步';
  btn.title='仅统计本机业务记录变化。点击后可手动核对云端。';
  const guide=get('syncGuide');
  if (guide) {
    guide.hidden=!cfg.gistId;
    guide.textContent=blocked?'本机写入已暂停':base?'正在核对本机记录':'尚未建立共同基准，先核对两端差异。';
  }
  if (!base || blocked) return;
  try {
    const counts=diffCounts(base,await fingerprints(appState));
    if (seq!==diffSequence) return;
    if (counts.total && session && !session.running && !session.conflict) {
      sessionStatus('本机有修改 · 等待上传');
      queueSession();
    }
    btn.textContent=counts.total ? `${counts.total} 项修改待上传` : '本机无待上传修改';
    btn.title=describeCounts(counts)+' · 不含行情和自动快照';
    const stamp=get('syncGuide');
    if (stamp) {
      stamp.hidden=false;
      stamp.textContent=counts.total ? describeGroups(counts)+' · 请先在本机核对后上传，另一端再拉取。':
        '本机已对照上次同步，尚未检查云端是否更新。';
    }
    if (get('pendingDetail')) get('pendingDetail').textContent=describeCounts(counts)+'　'+describeGroups(counts);
  } catch (_) {
    if (seq===diffSequence) btn.textContent='待核对同步状态';
  }
}

// 资金变化具有联动性。两端同时改动时，禁止把交易和余额分开拼接。
function mergeLedgers(local,cloud,base,left,right) {
  if (!base) return null;
  const result=portableLedger(cloud);
  const keys=new Set([...Object.keys(base),...Object.keys(left),...Object.keys(right)]);
  const conflict=[];
  const pick = groups => {
    const ids=[...keys].filter(id=>groups.includes(id.split(':')[0]));
    const l=ids.some(id=>base[id]!==left[id]);
    const r=ids.some(id=>base[id]!==right[id]);
    if (l && r && ids.some(id=>left[id]!==right[id])) conflict.push(groups.map(k=>groupLabels[k]).join('、'));
    return l && !r;
  };
  if (pick(moneyGroups)) {
    for (const k of [...moneyGroups,'historySnapshots','lastCsvImportDate']) result[k]=structuredClone(local[k]);
    result.market.quotes={...cloud.market.quotes,...structuredClone(local.market.quotes)};
    if (local.positionsCheck) result.positionsCheck=structuredClone(local.positionsCheck);
    else delete result.positionsCheck;
  }
  const settingsLocal=pick(['settings']);
  const changed=(rows,groups)=>[...keys].some(id=>groups.includes(id.split(':')[0]) && base[id]!==rows[id]);
  // 同一轮储备与实际成交有关，不能跨端静默拼接两个不同版本。
  const roundDiff=JSON.stringify(canonical(local.settings.dipRound))!==JSON.stringify(canonical(cloud.settings.dipRound));
  const monthDiff=JSON.stringify(canonical(local.settings.monthBudget))!==JSON.stringify(canonical(cloud.settings.monthBudget));
  const related=groups=>(settingsLocal && changed(right,groups)) ||
    (changed(right,['settings']) && changed(left,groups));
  if (roundDiff && related(moneyGroups)) conflict.push('回撤轮次与资金记录');
  if (monthDiff && related(['plan'])) conflict.push('本月预算与完成状态');
  if (settingsLocal) result.settings=structuredClone(local.settings);
  if (pick(['plan'])) for (const key of ['monthlyCycle','planLog','planStartMonth']) result[key]=structuredClone(local[key]);
  if (pick(['checks'])) result.satelliteHealthCheck=structuredClone(local.satelliteHealthCheck);
  if (pick(['estimate'])) for (const k of ['forwardEpsConsensus','epsDate','forwardPe']) result.market.sp500[k]=local.market.sp500[k];
  if (pick(['prices'])) {
    result.priceEdits=structuredClone(local.priceEdits);
    for (const sym of Object.keys(local.priceEdits || {})) if (local.market.quotes[sym]) result.market.quotes[sym]=structuredClone(local.market.quotes[sym]);
  }
  return {result,conflict};
}

async function mergeNotes(merge,local,cloud,base,left,right) {
  const {result,conflict}=merge;
  for (const group of ['journal','notes']) {
    const indexed=async ledger=>{
      const map=new Map();
      for (const [key,id,item] of businessRecords(ledger)) {
        if (key===group) map.set(key+':'+await digest(key+'|'+id),[id,item]);
      }
      return map;
    };
    const l=await indexed(local),r=await indexed(cloud);
    for (const key of new Set([...l.keys(),...r.keys()])) {
      if (left[key]===right[key] || left[key]===base[key]) continue;
      if (right[key]!==base[key]) {conflict.push(groupLabels[group]);continue;}
      if (l.has(key)) r.set(key,l.get(key)); else r.delete(key);
    }
    if (group==='journal') result.journal=[...r.values()].map(([,item])=>item);
    else result.notes=Object.fromEntries(r.values());
  }
  return merge;
}

// 用与业务指纹相同的分组与编号做对照。只显示已知业务字段，不导出对照表。
const syncFields={
  settings:'设置',targets:'目标比例',rules:'五色阈值',categories:'分类',core:'核心 %',satellite:'卫星 %',cash:'防守 %',
  coreSymbol:'常规定投代码',monthlyDcaDay:'定投日',monthlyDcaAmountUsd:'每月金额',bonusCorePct:'奖金核心 %',
  protectedUsd:'账内应急金',reserveUsd:'备用金上限',blueMin:'蓝灯起始倍数',blueMax:'蓝灯最高倍数',
  deviationWarnPct:'偏离提醒 %',goalUsd:'资产目标',coreSatWeightPct:'穿透权重 %',focusSymbol:'穿透关注代码',
  defaultAccent:'默认强调色',dip:'蓝灯回撤 %',deep:'紫灯回撤 %',warm:'黄灯 PE',hot:'红灯 PE',
  monthlyCycle:'本月',planLog:'完成记录',planStartMonth:'起始月',cycleKey:'月份',dueDate:'计划日期',plannedUsd:'计划金额',
  completed:'完成状态',completedAt:'完成日期',actualFillPrice:'实际均价',todos:'待办',done:'已勾选',text:'内容',
  date:'日期',symbol:'代码',quantity:'数量',action:'买卖',price:'价格',amount:'金额',fees:'费用',account:'账户类型',
  type:'类型',status:'状态',amountUsd:'金额',label:'说明',purchaseDate:'认购日',maturityDate:'到期日',cusip:'短债编号',
  accumulate:'起步模式',billMinimumUsd:'短债最低面值',monthBudget:'单月基础额',dipRound:'回撤轮次',
  peak:'锁定高点',budgetUsd:'锁定额度',closeOn:'确认收盘日',closeLevel:'收盘点位',deepest:'最深档位',
  expiredThrough:'已失效至',priorLevel:'上次最深档位',
  reserveAllocation:'加仓标记',roundStart:'本轮起始日',merged:'合并补仓',blue:'蓝灯',p20:'紫灯 20%',p25:'紫灯 25%',p30:'紫灯 30%',p40:'紫灯 40%',
  redemption:'短债兑付',confirmedOn:'核对日期',cashIncluded:'已含在余额',creditedUsd:'补记现金',
  faceValueUsd:'面值',costUsd:'成本',yieldPct:'年收益率 %',tag:'标签',title:'内容',description:'说明',
  historical:'历史入金补录',sourceType:'来源',grossUsd:'税前',withholdingUsd:'预扣',netUsd:'税后',from:'转出',to:'转入',fxCnyAtTx:'汇率',
  forwardEpsConsensus:'远期 EPS',epsDate:'估值日期',origin:'来源',lastCheckedQuarter:'上次复核季度',
  noFraudRestatement:'财报复核',dcGrowthAndMarginHealthy:'增长与利润率',nextWatchEvent:'下次关注事项'
};

function syncDiffRows(left,right) {
  const records=ledger=>new Map(businessRecords(ledger).map(([group,id,item])=>[
    group+':'+id,{group,id,item,signature:JSON.stringify(canonical(item))}
  ]));
  const a=records(left),b=records(right),rows=[];
  for (const key of new Set([...a.keys(),...b.keys()])) {
    const l=a.get(key),r=b.get(key);
    if (l?.signature===r?.signature) continue;
    const {group,id}=l||r;
    const item=l?.item || r?.item;
    const title=[groupLabels[group],group==='notes'?id:item?.symbol || item?.cusip,item?.date || item?.maturityDate]
      .filter(Boolean).join(' · ');
    const shape=v=>group==='plan'?{monthlyCycle:v[0],planLog:v[1],planStartMonth:v[2]}:
      group==='estimate'?{forwardEpsConsensus:v[0]??null,epsDate:v[1]??null}:v;
    rows.push({title,group,kind:!l?'仅云端':!r?'仅本机':'两端不同',a:l && shape(l.item),b:r && shape(r.item)});
  }
  return rows;
}

function syncRowDetails(row) {
  const fields=[];
  const show=(v,key)=>{
    if (v===undefined) return '无此项';
    if (v===null || v==='') return '未设置';
    if (typeof v==='boolean') return v?'是':'否';
    if (typeof v==='object') return Array.isArray(v)?'列表':'记录';
    if (['account','from','to'].includes(key)) return v==='Bank'?'银行':v==='Schwab'?'券商':v==='Demo Broker'?'示例账户':'其他账户';
    const names={Buy:'买入',Sell:'卖出',deposit:'入金',withdrawal:'出金',settled:'已结算',in_transit:'在途',core:'核心',cash:'防守',satellite:'卫星'};
    return ['action','status','type','sourceType'].includes(key) && Object.hasOwn(names,v)?names[v]:String(v);
  };
  const visit=(l,r,path,key,depth)=>{
    if (l===r) return;
    const dynamic=key==='categories' || key==='planLog' || (!depth && row.group==='prices');
    const object=v=>v!==null && typeof v==='object';
    if (depth<6 && (object(l) || object(r)) && [l,r].every(v=>v==null || object(v))) {
      const keys=new Set([...Object.keys(l||{}),...Object.keys(r||{})]);
      if (keys.size) {
        let other=false;
        for (const k of keys) {
          const x=l && Object.hasOwn(l,k)?l[k]:undefined,y=r && Object.hasOwn(r,k)?r[k]:undefined;
          if (JSON.stringify(canonical(x))===JSON.stringify(canonical(y))) continue;
          const label=dynamic && (validSymbol(k) || /^\d{4}-\d{2}$/.test(k)) ? k :
            Array.isArray(l||r) ? '第 '+(Number(k)+1)+' 项' : Object.hasOwn(syncFields,k)?syncFields[k]:'';
          if (!label) {other=true;continue;}
          visit(x,y,[...path,label],k,depth+1);
        }
        if (other) fields.push([[...path,'其他字段'].join(' · '),'未展开','未展开']);
        return;
      }
    }
    fields.push([path.join(' · ') || '内容',show(l,key),show(r,key)]);
  };
  visit(row.a,row.b,[],'',0);
  const fieldHtml=fields.map(([label,l,r])=>`<div class="diff-field"><small>${esc(label)}</small>
    <div class="diff-values"><span><small>本机</small>${esc(l)}</span><span><small>云端</small>${esc(r)}</span></div></div>`).join('');
  return `<article class="diff-row"><div class="split"><strong>${esc(row.title)}</strong><small>${row.kind}</small></div>${fieldHtml}</article>`;
}

function bindSyncDetails(left,right) {
  const root=get('syncDetails');
  if (!root) return;
  let rows,at=0;
  const draw=()=>{
    rows ||= syncDiffRows(left,right);
    const subset=rows.slice(at,at+6);
    get('syncRows').innerHTML=subset.map(syncRowDetails).join('');
    get('diffPage').textContent=(at+1)+'–'+(at+subset.length)+' / '+rows.length;
    get('diffPrev').disabled=!at;
    get('diffNext').disabled=at+6>=rows.length;
    get('diffPages').hidden=rows.length<=6;
  };
  root.ontoggle=()=>{if (root.open && !rows) draw();};
  for (const [id,step] of [['diffPrev',-6],['diffNext',6]]) {
    get(id).onclick=()=>{at+=step;draw();root.scrollIntoView({block:'nearest'});};
  }
}

function syncHint(local,cloud,compare,conflicts,canMerge) {
  if (!compare.total) return '业务记录一致。确认后建立本机对照。';
  if (!local) return '首次对照，无法判断哪份更新。请展开差异，备份后再选要保留的版本。';
  if (conflicts) return '两端都有改动，建议先取消并核对备份。';
  if (canMerge) return '两端改动可以合并。合并会更新本机和云端。';
  if (!cloud.total) return '只有本机有新改动。要保留这些修改，请选「本机更新云端」。';
  if (!local.total) return '只有云端有新改动。要接收这些修改，请选「云端替换本机」。';
  return '请先核对差异，再决定是否覆盖。';
}

function chooseSync({local,cloud,compare,merge,knownVersion,left,right}) {
  const status = counts => counts ? esc(describeCounts(counts))+'<small>'+esc(describeGroups(counts))+'</small>' : '尚无共同基准';
  const conflicts=merge?.conflict.length;
  const canMerge=merge && !conflicts && local.total && cloud.total && compare.total;
  return new Promise(resolve=>{
    const done = choice=>{ pendingChoice=null; closeModal(); resolve(choice); };
    pendingChoice=()=>done('cancel');
    showModal(`<div id="syncReview">${heading('核对两端账本')}
      <p>${syncHint(local,cloud,compare,conflicts,canMerge)}</p>
      ${local?`<div class="sync-bases"><div><p>本机相对上次同步</p>${status(local)}</div><div><p>云端相对上次同步</p>${status(cloud)}</div></div>`:'<small>尚无共同基准，以下仅比较当前两份账本。</small>'}
      <p>用云端替换本机将产生</p>${status(compare)}
      ${compare.total?`<details id="syncDetails"><summary>查看 ${compare.total} 项差异 · 本机与云端</summary>
        <small>只在此设备展示，金额单位为美元。仅本机的记录在拉取时会被移除，仅云端的记录在上传覆盖时会被移除。</small>
        <div id="syncRows"></div>
        <div class="split" id="diffPages" hidden><button class="btn-outline" id="diffPrev">上一页</button><small id="diffPage"></small><button class="btn-outline" id="diffNext">下一页</button></div>
      </details>`:''}
      ${conflicts ? `<p class="warn-text">双方同时更改了${esc([...new Set(merge.conflict)].join('、'))}。合并已暂停。取消后先导出本机备份，核对两端差异。</p>` : ''}
      <small>只统计业务记录。行情和自动快照不计入。完成前请勿在另一台设备同时写入。</small>
      <button type="button" class="btn-link" id="syncExport">先导出本机备份</button>
      <div class="actions">
        ${canMerge ? '<button class="btn-primary" data-choice="merge">合并并同步两端</button>' : ''}
        ${!compare.total ? '<button class="btn-primary" data-choice="same">确认一致</button>' : ''}
        ${compare.total ? '<button class="btn-outline" data-choice="pull">云端替换本机</button>' : ''}
        ${compare.total && ((local && !cloud.total) || (!local && knownVersion)) ? '<button class="btn-outline" data-choice="push">本机更新云端</button>' : ''}
        <button class="btn-outline" data-choice="cancel">取消</button>
      </div></div>`,()=>{
      bindSyncDetails(left,right);
      get('syncExport').onclick=exportLocal;
      get('modalHost').querySelectorAll('[data-choice]').forEach(b=>b.onclick=()=>done(b.dataset.choice));
    });
  });
}
let pendingChoice=null;

async function reconcile(cfg) {
  const initial=appState;
  const snapshot=portableLedger(initial);
  const before=storedVersion;
  const originalConfig=JSON.stringify(loadGistSyncConfig());
  const guard=()=>{
    if (cfg.signal?.aborted || JSON.stringify(loadGistSyncConfig())!==originalConfig || blocked || initial!==appState || before!==storedVersion || localStorage.getItem(STORAGE_STATE_KEY)!==before ||
        JSON.stringify(snapshot)!==JSON.stringify(portableLedger(appState))) throw new Error('本机有新修改，请重新核对。');
  };
  guard();
  const res=await pullLedgerFromGist(cfg);
  const cloud=prepareBackup(res.plainJson);
  const [left,right]=await Promise.all([fingerprints(snapshot),fingerprints(cloud)]);
  guard();
  const base=revisionFor(cfg);
  const merge=base ? await mergeNotes(mergeLedgers(snapshot,cloud,base,left,right),snapshot,cloud,base,left,right) : null;
  guard();
  const choice=await chooseSync({left:snapshot,right:cloud,knownVersion:cfg.lastSyncedAt===res.updatedAt,local:base && diffCounts(base,left),cloud:base && diffCounts(base,right),compare:diffCounts(left,right),merge});
  if (choice==='cancel') return '已取消，账本未更改。';
  guard();
  let next=snapshot, stamp=res.updatedAt;
  if (choice==='push' && !base && !confirm('首次建立对照，确认用本机账本替换上次同步的云端版本？')) return '已取消。';
  if (choice==='pull') {
    const pending=base && diffCounts(base,left);
    if (!backupPrompt(cloud,pending)) return '已取消覆盖本机。';
    next=cloud;
  } else if (choice==='merge' || choice==='push') {
    next=choice==='merge' ? prepareBackup(JSON.stringify(merge.result)) : snapshot;
    const sent=await pushLedgerToGist(portableLedger(next),{...cfg,lastSyncedAt:res.updatedAt,expectedContent:res.content,guard});
    stamp=sent.updatedAt;
  }
  const rows=await fingerprints(next);
  guard();
  next._localRevision={stamp,rows};
  storeLedger(next);
  if (trustId() && cfg.gistId!==loadGistSyncConfig().gistId) revokeTrust('更换备份后需重新信任');
  saveGistSyncConfig({gistId:cfg.gistId,lastSyncedAt:stamp});
  appState=next;
  lastEntry=null;
  ui.csvPreview=null;
  ui.csvError=null;
  ui.selectedSymbol='';
  watch.live=false;
  get('indexNotice').hidden=true;
  notice();
  return choice==='merge' ? '已合并并加密上传，另一设备请核对后拉取。' : '两端业务记录已核对。';
}

function exportLocal() {
  const blob = new Blob([JSON.stringify(portableLedger(appState), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `longview-ledger-${getTodayStr()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function backupPrompt(next,pending=null) {
  const stats = b=>`成交 ${b.transactions.length} 笔，资金流水 ${b.capitalFlows.length} 笔，收入 ${b.dividends.length} 笔，手记 ${(b.journal||[]).length + Object.keys(b.notes).length} 条，最近导入 ${b.lastCsvImportDate || '无'}`;
  return window.confirm(`即将替换本机账本。${pending?.total?'本机有 '+pending.total+' 项待上传改动，选择云端可能丢失这些改动。'+describeGroups(pending)+'。':''}请先保留需要的备份。\n本机　${stats(appState)}\n备份　${stats(next)}\n确认替换？`);
}

function positionsCheckOf(pv) {
  return {date:pv.asOfDate || getTodayStr(),quantities:pv.quantities,skipped:pv.uncheckedPositions.map(p=>p.symbol)};
}

function renderImportTab(summary) {
  const pv = ui.csvPreview;
  let previewHtml = '';
  const mismatches = pv?.csvType === 'positions' ? reconcilePositions(pv.demo ? baseServerState : appState, positionsCheckOf(pv)) : [];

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
          ${pv.fxStatus ? `<p class="${pv.fxMissing ? 'warn-text' : 'muted'}" id="csvFxStatus" role="status">${escapeHtml(pv.fxStatus)}</p>` : ''}
          ${pv.unhandled.length ? `<details id="csvUnhandled" open><summary>${pv.unhandled.length} 条记录不会写入账本，请自行核对</summary>${pv.unhandled.map(u=>`
            <div class="split line"><span>${escapeHtml([u.date,u.action,u.symbol].filter(Boolean).join(' · '))}
              <small>${escapeHtml(u.reason)}${u.quantity ? ' · 数量 '+formatQty(u.quantity) : ''}</small></span>
              <strong>${u.amount ? formatMoney(u.amount,'USD',true) : '—'}</strong></div>`).join('')}</details>` : ''}
          <div style="display:flex; gap:8px;">
            <button type="button" class="btn-primary" id="btnCommitCsv" ${pv.fxPending ? 'disabled' : ''}>确认写入账本</button>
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
            仅更新价格与现金，不会新增交易或改变股数。识别 <strong>${pv.updatedPositions.length}</strong> 个持仓报价${pv.schwabCashUsd !== null ? `，并校准该券商已结算现金为 $${pv.schwabCashUsd.toFixed(2)}` : ''}。
          </div>
          <div id="csvPositionCheck" role="status" style="margin-bottom:10px;">
            ${mismatches.length ? `<p class="warn-text"><strong>${mismatches.length} 只股票的股数与账本不一致</strong>，请核对。确认更新不会改动账本股数。</p>${positionMismatches(mismatches)}`
              : Object.keys(pv.quantities).length ? '<p class="gain">股数与账本一致。</p>' : '<p class="muted">账单里没有可核对的股票。</p>'}
            ${pv.uncheckedPositions.length ? `<details><summary>${pv.uncheckedPositions.length} 项没有核对股数</summary>${pv.uncheckedPositions.map(p=>`<p>${escapeHtml(p.symbol)} · ${escapeHtml(p.reason)}</p>`).join('')}</details>` : ''}
          </div>
          <div style="display:flex; gap:8px;">
            <button type="button" class="btn-primary" id="btnCommitCsv">确认更新行情与现金</button>
            <button type="button" class="btn-outline" id="btnCancelCsv">取消</button>
          </div>
        </div>
      `;
    }
  }

  const ledgerSymbols = collectLedgerSymbols(appState);
  const gistCfg = loadGistSyncConfig();
  const gistStatusCls = ui.gistSync.tone === 'gain' ? 'gain' : (ui.gistSync.tone === 'loss' ? 'loss' : 'muted');

  return `
    ${entryForm(summary)}
    ${reservePanel()}
    ${fundingPanel(summary)}
    ${billSchedule(summary,true)}
    ${positionCheckCard()}
    ${health(summary)}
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

      ${pv?.demo ? '<p class="warn-text">虚构示例 · 仅预览，不写入账本</p>' : ''}
      ${pv?.demo ? previewHtml.replace(/<button[^>]*id="btnCommitCsv"[^>]*>.*?<\/button>/g,'') : previewHtml}
    </section>

    <div>
      <section class="card">
        ${heading('本机账本与行情',nav('settings','偏好与计划'))}
        <div>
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
          <div style="margin-bottom:8px;">账本保存在当前浏览器。换设备前可以导出备份，或在下方开启本页自动同步。</div>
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
    <section class="card" id="syncPanel">
      <div class="card-header" style="flex-wrap:wrap;">
        <div>
          <h2 class="card-title">跨设备加密云同步（GitHub Secret Gist）</h2>
          <span class="card-subtitle">支持临时同步和可信设备免验证同步。请保管好原始口令，设备凭证不会随备份迁移。</span>
        </div>
        <span class="num card-subtitle">${Number.isFinite(Date.parse(gistCfg.lastSyncedAt))?'云端版本时间 · 本地时区 '+esc(new Date(gistCfg.lastSyncedAt).toLocaleString('zh-CN',{hour12:false})):'尚未云端同步'}</span>
      </div>

      <details class="sync-help"><summary>电脑和手机怎样同步？</summary>
        <p>未开启自动同步时，先在改动端点「核对并同步」，核对差异再更新云端。另一端再核对并接收。两边都有修改时先备份，能安全合并才会出现合并选项。</p>
        <small>网站版本联网加载。策略模式、单月基础额、已确认收盘与成交标记随账本同步。行情开关、主题和通知按设备分别设置。收入、生活开支试算不会上传。</small>
      </details>
      <p id="pendingDetail" class="muted">核对成功后显示本机编辑数，行情刷新不计入。首次核对请先导出备份。</p>
      <div class="form-grid" style="margin-bottom:12px;">
        <div>
          <label class="field-label" for="gistTokenInput">GitHub Token（仅需 gist 权限）</label>
          <input type="password" autocomplete="off" class="input-field num" id="gistTokenInput" placeholder="解锁或手动同步时输入 Token" />
        </div>
        <div>
          <label class="field-label" for="gistPassphraseInput">加密口令（上传至少 12 个字符）</label>
          <input type="password" autocomplete="off" class="input-field num" id="gistPassphraseInput" placeholder="两端使用同一加密口令" />
        </div>
        <div>
          <label class="field-label" for="gistIdInput">Secret Gist ID（首次上传可留空自动创建）</label>
          <input type="text" autocomplete="off" class="input-field num" id="gistIdInput" value="${escapeHtml(gistCfg.gistId)}" placeholder="自动生成，换设备后填入此处" />
        </div>
      </div>

      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn-outline" id="btnSaveGistCfg" ${ui.gistSync.busy ? 'disabled' : ''}>保存 Gist ID</button>
        <button type="button" class="btn-outline" id="btnPushGist" ${ui.gistSync.busy ? 'disabled' : ''}>${ui.gistSync.busy ? '同步中…' : '新建或更新备份'}</button>
        <button type="button" class="btn-primary" id="btnPullGist" ${ui.gistSync.busy ? 'disabled' : ''}>核对并同步</button>
        <button type="button" class="btn-outline" id="btnClearGistCfg" ${ui.gistSync.busy ? 'disabled' : ''}>清除本机同步配置</button>
      </div>
      <section class="session-panel">
        <div class="split"><strong>本页自动同步</strong><small id="autoStatus" role="status">未解锁</small></div>
        <small>电脑与手机分别设置。仅一端有改动时自动上传或接收。两端改动不一致、删除独立记录或没有共同基准且内容不同时，先暂停核对。请避免同时写入。</small>
        <div class="actions"><button type="button" class="btn-primary" id="autoStart">开启本页自动同步</button>
          <button type="button" class="btn-outline" id="autoNow" hidden>立即核对</button>
          <button type="button" class="btn-link" id="autoLock" hidden>锁定并停止</button></div>
        <div class="trust-device">
          <strong>可信设备 · 打开即同步</strong>
          <small id="trustHint"></small>
          <div class="actions">
            <button type="button" class="btn-primary" id="trustEnable" hidden>信任此设备</button>
            <button type="button" class="btn-outline" id="trustResume" hidden>恢复自动同步</button>
            <button type="button" class="btn-link" id="trustForget" hidden>解除信任并删除凭证</button>
          </div>
          <small>信任后，浏览器会保存加密凭证及不可导出的密钥。设备使用者和同源脚本可能访问凭证。清除网站数据前请先备份账本。</small>
        </div>
        <small>离线可记账。回到前台或恢复联网后核对，页面可见时每两分钟复查。请等显示「已上传」再关页。</small>
      </section>
      <div class="sync-status-line ${gistStatusCls}" id="gistSyncStatus" role="status">${escapeHtml(ui.gistSync.status)}</div>
    </section>
  `;
}

function bindImportEvents() {
  bindBatchReview();
  const dropzone = document.getElementById('csvDropzone');
  const fileInput = document.getElementById('csvFileInput');

  // 按每笔日期补历史汇率。查不到就留空，不拿今天的汇率充数。
  const fillCsvFx = async pv => {
    const rows = [...pv.newDeposits, ...pv.newTrades];
    if (!rows.length) return;
    pv.fxPending = true;
    pv.fxStatus = '正在按日期查询历史汇率…';
    renderApp();
    const rates = await fetchUsdCnyForDates(rows.map(r => r.date));
    for (const r of rows) {
      if (rates.has(r.date)) r.fxCnyAtTx = rates.get(r.date);
      else delete r.fxCnyAtTx;
    }
    pv.fxPending = false;
    pv.fxMissing = pv.newDeposits.filter(r => !r.fxCnyAtTx).length;
    pv.fxStatus = pv.fxMissing
      ? `${pv.fxMissing} 笔出入金没查到当日汇率，写入后显示「未记录汇率」，人民币回报暂按最新汇率计算。可稍后在「核对出入金」里更正。`
      : rows.every(r => r.fxCnyAtTx) ? '已按每笔日期填入历史汇率。' : '出入金已按日期填入历史汇率，部分成交未查到汇率。';
    if (ui.csvPreview === pv) renderApp();
  };

  const handleCsvText = (text) => {
    try {
      ui.csvError = null;
      ui.csvPreview = parseSchwabCsvPreview(text, appState, ui.fxInfo.rate);
      if (ui.csvPreview.csvType === 'transactions') fillCsvFx(ui.csvPreview);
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

  for (const [id,type] of [['btnDemoTxCsv','transactions'],['btnDemoPosCsv','positions']]) {
    get(id).onclick = async () => {
      try {
        const res = await fetch('./schwab_'+type+'_sample.csv');
        if (!res.ok) throw new Error();
        ui.csvPreview = {...parseSchwabCsvPreview(await res.text(),baseServerState,1),demo:true};
        ui.csvError = null;
      } catch (_) {
        ui.csvError = '无法载入示例';
      }
      renderApp();
    };
  }

  const commitBtn = document.getElementById('btnCommitCsv');
  if (commitBtn) {
    commitBtn.addEventListener('click', () => {
      const pv = ui.csvPreview;
      if (!pv || pv.demo || pv.fxPending) return;
      lastEntry = null;
      if (pv.csvType === 'transactions') {
        appState.transactions.push(...pv.newTrades);
        appState.capitalFlows.push(...pv.newDeposits);
        appState.dividends.push(...pv.newDividends);
        appState.tbills.push(...pv.newTbills);
        const buys = pv.newTrades.filter(t=>/buy/i.test(t.action)).reduce((n,t)=>n+Math.abs(t.amount || t.quantity*t.price),0);
        const pending = appState.cashBalances.filter(c=>c.status==='in_transit' && c.amountUsd>0 && c.account==='Schwab');
        if (buys && pending.length && confirm('是否从该券商在途现金中扣减本次买入总额？取消则保留原余额。')) {
          deductCashFromBalances(buys,pending);
        }
      } else if (pv.csvType === 'positions') {
        appState.positionsCheck = positionsCheckOf(pv);
        for (const p of pv.updatedPositions) {
          setPrice(p.symbol, p.price, 'CSV 导入');
        }
        if (pv.schwabCashUsd !== null) {
          appState.cashBalances = appState.cashBalances.filter(c => !(c.status==='settled' && ['Schwab','Demo Broker'].includes(c.account)));
          if (pv.schwabCashUsd !== 0) appState.cashBalances.unshift({
            id:'cash-schwab-settled',account:'Schwab',status:'settled',label:'已结算现金',amountUsd:pv.schwabCashUsd
          });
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

  if (get('btnDismissCheck')) get('btnDismissCheck').onclick = () => {
    delete appState.positionsCheck;
    saveState();
    renderApp();
  };

  bindFunding();
  bindRedemption();
  bindReserve();
  get('manualEntryForm').onsubmit = manualEntry;
  for (const id of ['meAmount','meQty','mePrice','meFx','face','cashAmount']) if (get(id)) get(id).inputMode='decimal';
  get('meSymbol').autocapitalize='characters';
  get('meSymbol').spellcheck=false;
  let wasHistorical=false;
  get('meAccount').onchange = () => {
    get('meCustomAccountWrap').classList.toggle('hidden', value('meAccount')!=='Other');
  };
  get('btnFetchEntryFx').onclick = async () => {
    const d=value('meDate'), hint=get('entryFxHint'), btn=get('btnFetchEntryFx');
    if (!d) return alert('请先选择日期');
    btn.disabled=true;
    hint.textContent='查询中…';
    try {
      const fx=await fetchHistoricalUsdCny(d);
      get('meFx').value=fx.rate.toFixed(4);
      hint.textContent=`已填入 ${fx.asOf} 公开汇率`;
    } catch (err) {
      hint.textContent=err.message || '未能获取该日汇率';
    } finally {
      btn.disabled=false;
    }
  };
  get('meKind').onchange = () => {
    const kind=value('meKind'),historical=kind==='pastDeposit',trade=['buy','sell'].includes(kind);
    if (historical!==wasHistorical) {
      get('meFx').value=historical?'':ui.fxInfo.rate.toFixed(4);
      get('meFx').previousElementSibling.textContent=historical?'入金日汇率（人民币 / 美元，必填）':'交易日汇率，默认当前汇率';
      get('meAmount').previousElementSibling.textContent=historical?'原始外部入金金额 (USD)':'金额 (USD)，交易可按股数推算';
      get('meAmount').value='';
      get('meDate').value=historical?'':getTodayStr();
      get('meDate').max=getTodayStr();
      get('btnSubmitManual').textContent=historical?'核对并补录':'保存记录';
      get('flowReview').open=historical;
      wasHistorical=historical;
    }
    if (kind==='sell' && value('meSymbol')===appState.settings.coreSymbol) get('meSymbol').value='';
    if (kind==='buy' && !value('meSymbol')) get('meSymbol').value=appState.settings.coreSymbol || '';
    const bankOpt=get('meAccount').querySelector('option[value="Bank"]');
    if (bankOpt) bankOpt.hidden=trade;
    if (trade && value('meAccount')==='Bank') get('meAccount').value='Schwab';
    get('accountPicker').classList.toggle('hidden',!['buy','sell','deposit','pastDeposit','withdrawal'].includes(kind));
    get('meCustomAccountWrap').classList.toggle('hidden',value('meAccount')!=='Other');
    get('meTradeFields').classList.toggle('hidden',!trade);
    get('bondFields').classList.toggle('hidden',kind!=='tbill');
    get('manualHint').textContent = historical?'仅补漏记的外部入金，现金和持仓不变。请先核对下方流水，勿用买入成本或浮亏倒推。':['deposit','withdrawal'].includes(kind) ? '计入净投入与现金余额' : '交易不计入净投入';
  };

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

  bindSession(readGistForm);
  document.getElementById('btnSaveGistCfg')?.addEventListener('click', () => {
    const cfg = readGistForm();
    if (!/^[a-f0-9]{20,64}$/i.test(cfg.gistId)) return alert('请输入有效的 Gist ID');
    if (cfg.gistId !== loadGistSyncConfig().gistId) {
      if (trustId()) revokeTrust('更换备份后需重新信任');
      delete appState._localRevision;
      if (!saveState()) return;
    }
    saveGistSyncConfig(cfg);
    ui.gistSync = { busy: false, status: '已在当前浏览器保存 Gist ID。', tone: 'gain' };
    renderApp();
  });

  document.getElementById('btnClearGistCfg')?.addEventListener('click', () => {
    if (!window.confirm('确定清除本机保存的 Gist ID 和同步时间？云端备份会保留。')) return;
    revokeTrust('');
    clearGistSyncConfig();
    delete appState._localRevision;
    saveState();
    ui.gistSync = { busy: false, status: '已清除本机同步配置。', tone: 'muted' };
    renderApp();
  });

  document.getElementById('btnPushGist')?.addEventListener('click', async () => {
    const cfg = readGistForm();
    if (cfg.gistId) { get('btnPullGist').click(); return; }
    if (!window.confirm('创建新的 GitHub Secret Gist 并上传加密账本？持有链接的人可以取得密文。')) return;
    if (trustId()) revokeTrust('新建备份后需重新信任');
    ui.gistSync = { busy: true, status: '正在本地加密并上传至 Secret Gist…', tone: 'muted' };
    renderApp();
    try {
      if (blocked || localStorage.getItem(STORAGE_STATE_KEY) !== storedVersion) throw new Error('本机账本读取异常或版本已变化，已暂停上传。');
      const upload=portableLedger(appState);
      const rows=await fingerprints(upload);
      const res = await pushLedgerToGist(upload, cfg);
      const saved = { ...cfg, gistId: res.gistId, lastSyncedAt: res.updatedAt };
      saveGistSyncConfig(saved);
      if (loadGistSyncConfig().gistId !== res.gistId) throw new Error('已创建加密备份，但本机未能保存配置。请在 GitHub 核对。');
      appState._localRevision={stamp:res.updatedAt,rows};
      saveState();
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
    ui.gistSync = { busy: true, status: '正在核对云端与本机账本…', tone: 'muted' };
    renderApp();
    try {
      const status=await reconcile(cfg);
      ui.gistSync={busy:false,status,tone:'muted'};
      renderApp();
      if (!status.startsWith('已取消')) runLiveSync(false);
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
      const next = portableLedger(prepareBackup(await file.text()));
      if (!backupPrompt(next)) {
        return;
      }
      revokeTrust('导入备份后请重新核对');
      storeLedger(next);
      lastEntry = null;
      watch.live = false;
      get('indexNotice').hidden = true;
      appState = next;
      blocked = false;
      notice();
      ui.selectedSymbol = '';
      ui.csvError = null;
      ui.csvPreview = null;
      ui.backupStatus = '个人账本已导入并保存在当前浏览器。';
      imported = true;
    } catch (error) {
      ui.backupStatus = error instanceof SyntaxError ? '文件不是有效的账本 JSON。' :
        (error instanceof DOMException ? '浏览器未能保存文件，请检查本地存储后重试。' : error.message);
    } finally {
      renderApp();
      if (imported) runLiveSync(false);
    }
  });
  if (btnExport) btnExport.onclick=exportLocal;

  const btnReset = document.getElementById('btnResetServer');
  if (btnReset) {
    btnReset.addEventListener('click', () => {
      if (!window.confirm('清空会移除当前浏览器里的账本。请先保留备份。确定清空？')) return;
      if (blocked) return;
      lastEntry = null;
      ui.csvPreview = null;
      ui.csvError = null;
      revokeTrust('本页自动同步已停止');
      clearWatch();
      localStorage.removeItem('longview_live_quotes_v1');
      appState = structuredClone(baseServerState);
      saveState();
      ui.tab = 'overview';
      renderApp();
    });
  }
}

function deductCashFromBalances(amountUsd, balances) {
  let rem = amountUsd;
  for (const cb of balances) {
    if (rem <= 0) break;
    const take = Math.min(cb.amountUsd, rem);
    cb.amountUsd = Number((cb.amountUsd - take).toFixed(2));
    rem -= take;
  }
  appState.cashBalances = (appState.cashBalances || []).filter(c => !balances.includes(c) || c.amountUsd > 0.005);
}

function recordHistoryPoint(state=appState) {
  const today = getTodayStr();
  const sum = computePortfolioSummary(state, ui.fxInfo.rate, today);
  if (!Array.isArray(state.historySnapshots)) state.historySnapshots = [];
  const existing = state.historySnapshots.find(s => s.date === today);
  if (existing) {
    existing.investedUsd = Number(sum.investedUsd.toFixed(2));
    existing.valueUsd = Number(sum.totalValueUsd.toFixed(2));
  } else {
    state.historySnapshots.push({
      date: today,
      investedUsd: Number(sum.investedUsd.toFixed(2)),
      valueUsd: Number(sum.totalValueUsd.toFixed(2))
    });
  }
}

/* ==========================================================================
   5. 复盘、计划与模拟工具
   ========================================================================== */
function timeline() {
  return [
    ...appState.transactions.map(t=>({date:t.date, title:t.symbol + (/sell/i.test(t.action)?' 卖出':' 买入'),amount:Math.abs(t.amount ?? t.quantity*t.price),tag:t.tag})),
    ...appState.capitalFlows.map(t=>({date:t.date,title:t.type==='withdrawal'?'出金':t.historical?'补录历史入金':'入金',amount:t.amountUsd,tag:t.tag})),
    ...appState.dividends.map(t=>({date:t.date,title:t.symbol+' 税后收入',amount:t.netUsd})),
    ...appState.tbills.filter(t=>t.redemption).map(t=>({date:t.redemption.confirmedOn,title:'已核对兑付 · '+t.cusip,amount:t.redemption.creditedUsd || t.faceValueUsd})),
    ...appState.tbills.map(t=>({date:t.purchaseDate,title:'短债认购',amount:t.costUsd})),
    ...(appState.journal || []),
    ...(appState.transfers || []),
    ...Object.values(appState.planLog || {}).map(date=>({date,title:'已完成定投计划'}))
  ].sort((a,b)=>String(b.date).localeCompare(String(a.date)));
}

function eventRow(t) {
  return `<div class="split line"><span>${esc(t.title)}${t.tag ? ` <span class="tag-pill">${esc(t.tag)}</span>` : ''}<small>${esc(t.date)}</small></span><strong>${t.amount == null ? '' : money(t.amount)}</strong></div>`;
}

function tags() {
  return `<select class="select-field" id="reason"><option value="">不加标签</option>${['按计划','再平衡','临时调整','继续观察'].map(x=>`<option>${x}</option>`).join('')}</select>`;
}

function allocationReview(summary) {
  const s=appState.settings;
  if (!s.accumulate) return '';
  const now=previewContributions(summary,s,{savings:0,minimum:s.billMinimumUsd});
  const plan=now.primaryPlan,quarter=Math.ceil(Number(monthKey().slice(5))/3);
  const start=monthKey().slice(0,5)+String(3*quarter-2).padStart(2,'0');
  const buys=appState.transactions.filter(t=>t.date>=start && t.date<=getTodayStr() && /buy/i.test(t.action));
  const extra=buys.reduce((v,t)=>v+(t.reserveAllocation?reserveTotal(t.reserveAllocation):0),0)/100;
  const goal=Number(s.goalUsd);
  const phase=!now.net?'起步准备':goal>0 && now.net>=goal?'目标已达，复核保全需求':
    plan.gap>0?'积累储备':'长期增长';
  const row=(k,v)=>`<div class="split line"><span>${k}</span><strong>${v}</strong></div>`;
  return `<section id="allocationReview" class="card trial">
    ${heading('本季配置复核','<small>第 '+quarter+' 季度 · '+phase+'</small>')}
    <small>按本机当前配置核对，独立于上方复盘周期。不会自动切换策略或卖出持仓。</small>
    ${row('扣除应急金和在途后的资产',money(now.net))}
    ${goal>0?row('资产目标进度',(now.net*100/goal).toFixed(1)+'%'):''}
    ${row('防守缺口 · 目标 '+now.primaryTarget+'%',money(plan.gap))}
    ${row('卫星直接占比 · 上限 10%',now.weight.toFixed(1)+'%')}
    ${now.need?row('仅靠新增资金降至上限还需',money(now.need)):''}
    ${row('本季已标记额外加仓',money(extra))}
    ${now.net?row('核心跌 40%、卫星跌 60% 时组合预计跌幅',plan.risk.toFixed(1)+'%'):''}
    <small>${now.net && plan.risk>=30?'压力情景下可能跌超三成。':''}如近期要用钱，先单列必要支出，核对可以承担的损失。短债到期面值与结算现金分开看。</small>
    <div class="actions">${nav('growth','规划下笔结余 →')}${nav('sandbox','测算长期支出 →')}</div>
  </section>`;
}

function renderReview(summary) {
  const rows = timeline();
  const periods = [...new Set([monthKey(),...[...rows,...appState.historySnapshots].map(t=>String(t.date).slice(0,7))])].sort().reverse();
  const key = periods.some(p=>p.startsWith(ui.period || '!')) ? ui.period : monthKey();
  const matches = t=>String(t.date).startsWith(key);
  const sum = (list, fn)=>list.filter(matches).reduce((n,t)=>n+fn(t),0);
  const net = sum(appState.capitalFlows,t=>t.amountUsd*(t.type==='withdrawal'?-1:1));
  const income = sum(appState.dividends,t=>Number(t.netUsd));
  const trades = appState.transactions.filter(matches);
  const points = [...appState.historySnapshots].sort((a,b)=>a.date.localeCompare(b.date));
  const first = points.filter(p=>p.date.slice(0,key.length)<key).at(-1);
  const last = points.filter(matches).at(-1);
  const entries = rows.filter(matches);
  return `<section class="card">${heading('投资复盘',nav('income','股息与利息 →'))}
    <select class="select-field period" aria-label="复盘周期" id="period">${[...new Set([...periods,...periods.map(m=>m.slice(0,4))])].map(p=>`<option value="${esc(p)}" ${p===key?'selected':''}>${esc(p)}${p.length===4?' 全年':''}</option>`).join('')}</select>
    <div class="stats">${metric('净投入',money(net,true))}${metric('税后收入',money(income))}${metric('成交笔数',trades.length)}</div>
    <small>${first && last ? `${esc(first.date)} 至 ${esc(last.date)} · 资产变化 ${money(last.valueUsd-first.valueUsd,true)} · 扣除期间净投入后 ${money(last.valueUsd-first.valueUsd-(last.investedUsd-first.investedUsd),true)}` : '积累跨期快照后可比较资产变化'}${ui.currency==='CNY'?' · 本页按当前汇率折算':''}</small>
  </section>
  <section class="card">${heading('随手记','<small>可只选标签</small>')}
    <div class="note-row">${tags()}<input class="input-field" id="thought" aria-label="一句话手记" maxlength="100" placeholder="一句话，可留空"><button class="btn-primary" id="addThought">记下</button></div>
  </section>
  ${allocationReview(summary)}
  ${reportCard(key,first,last,trades)}
  ${agenda(key)}
  <section class="card">${heading('记录时间线','<small>交易自动收录</small>')}${entries.map(eventRow).join('')||'<p class="muted">这段时间还没有记录</p>'}</section>`;
}

// 仅解析本站静态页面内的公开数据。更新批次单调递增，拒绝残缺或倒退的快照。
const macroLabels={jobs:'美国就业报告',cpi:'美国消费者价格 CPI',ppi:'美国生产者价格 PPI',pce:'个人消费支出价格 PCE',fed:'美联储议息会议末日'};
const releaseTimes={jobs:'08:30',cpi:'08:30',ppi:'08:30',pce:'08:30',fed:'14:00',rates:'16:15'};
function parseMacro(text,prior=null) {
  const day=s=>typeof s==='string' && /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10)===s;
  try {
    const m=JSON.parse(text);
    if (!Number.isSafeInteger(m.version) || m.version<1 || !day(m.calendarChecked) ||
        (m.estimate!==undefined && !validReport(m.estimate)) ||
        (prior && (prior.estimate && !(m.estimate?.date>=prior.estimate.date) || m.version<=prior.version || m.calendarChecked<prior.calendarChecked))) return null;
    for (const key of Object.keys(macroLabels)) {
      const dates=m.calendar[key];
      if (!Array.isArray(dates) || dates.length>60 || !dates.every((d,i)=>day(d) && (!i || d>dates[i-1]))) return null;
    }
    for (const key of ['fed','rates','cpi','pce','jobs']) {
      const r=m.series[key],old=prior?.series[key];
      const monthly=!['rates','fed'].includes(key);
      if (typeof r.period!=='string' || !day(r.released) || !day(monthly?r.period+'-01':r.period) || r.period>r.released ||
          (old && (r.period<old.period || r.released<old.released))) return null;
      if (key==='rates' && (!day(r.next) || r.next<=r.released)) return null;
      for (const arr of [r.latest,r.previous]) {
        if (!Array.isArray(arr) || arr.length!==(key==='cpi'?4:2) ||
          !arr.every((n,i)=>arr===r.previous && n===null || Number.isFinite(n) &&
            Math.abs(n)<=(key==='jobs' && !i?100000:100))) return null;
        if (key==='fed' && arr[0]>arr[1]) return null;
        if (key==='jobs' && arr[1]<0) return null;
      }
    }
    return m;
  } catch (_) {return null;}
}
const macroState={data:parseMacro(get('macroData')?.textContent),quotes:{},attempt:0,checked:Date.now(),busy:false,missing:[],failed:false};
setReport(macroState.data?.estimate);
function releaseCalendar() {
  const data=macroState.data;
  if (!data) return [];
  return Object.entries(macroLabels).flatMap(([key,title])=>data.calendar[key].map(date=>({
    date,title,kind:'宏观',detail:'美东 '+releaseTimes[key]+(key==='fed'?' · 暂定':'')
  })));
}

function easternTime(stamp=Date.now()) {
  return new Intl.DateTimeFormat('en-GB',{timeZone:'America/New_York',hourCycle:'h23',hour:'2-digit',minute:'2-digit'}).format(stamp);
}
async function refreshMacro(force=false) {
  const state=macroState;
  const info=ui.tab==='info';
  if (document.hidden || state.busy) return;
  // 估值基准影响灯色，长时间不关的页面在其他页签也每 6 小时核对一次。
  if (info ? !force && Date.now()-state.attempt<290000 : Date.now()-state.checked<21600000) return;
  state.busy=true;
  state.checked=Date.now();
  if (info) state.attempt=state.checked;
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
  const readSnapshot=async()=>{
    const response=await fetch('./index.html',{cache:'no-store',credentials:'omit',redirect:'error',signal:controller.signal});
    if (!response.ok) throw new Error();
    const raw=(await response.text()).match(/<script type="application\/json" id="macroData">([^<]+)<\/script>/)?.[1];
    if (!raw) throw new Error();
    const data=parseMacro(raw);
    if (!data || data.version<(state.data?.version||0)) throw new Error();
    if (state.data?.version===data.version) {
      if (JSON.stringify(data)!==JSON.stringify(state.data)) throw new Error();
      return null;
    }
    if (!parseMacro(raw,state.data)) throw new Error();
    return data;
  };
  const button=get('refreshMacro');
  if (button) {button.disabled=true;button.textContent='正在更新…';}
  const [snapshot,live]=await Promise.allSettled([readSnapshot(),info?fetchMacroQuotes():null]);
  clearTimeout(timer);
  state.busy=false;
  state.failed=snapshot.status==='rejected' || !navigator.onLine;
  if (info) state.missing=[];
  if (info) for (const k of ['vix','dxy']) {
    const q=live.value?.[k];
    if (!q || q.time<(state.quotes[k]?.time||0)) state.missing.push(k);
    else state.quotes[k]=q;
  }
  if (snapshot.value) {
    state.data=snapshot.value;
    setReport(state.data.estimate);
    return renderApp('refresh');
  }
  if (ui.tab!=='info') return;
  const box=get('macroPanel');
  if (box) {
    const focus=document.activeElement?.id==='refreshMacro';
    box.innerHTML=marketPulse();
    if (focus) get('refreshMacro')?.focus({preventScroll:true});
  }
  const readings=get('macroReadings');
  if (readings) readings.innerHTML=macroReadings();
}

function marketPulse() {
  const {quotes,missing,busy,attempt,failed}=macroState;
  const tile=(k,title,dp,hint)=>{
    const q=quotes[k],old=missing.includes(k);
    if (!q) return `<div><span>${title}</span><strong>—</strong><small>${busy?'正在获取':'暂无有效报价'}</small><small>${hint}</small></div>`;
    const prev=q.delta==null?null:q.value/(1+q.delta/100);
    const status=old?'本次缺报 · 保留上次值':Date.now()-q.time>86400000?'距报价已超一天':q.delay;
    return `<div><span>${title}</span>
      <div class="pulse-value"><strong>${q.value.toFixed(dp)}</strong>
        <span class="${q.delta>0?'gain':q.delta<0?'loss':''}">${q.delta==null?'':(q.delta>0?'+':'')+q.delta.toFixed(2)+'%'}</span></div>
      <small>${prev==null?'昨收未知':'昨收约 '+prev.toFixed(dp)} · ${marketDate()(q.time)} ${easternTime(q.time)}</small>
      <small class="${old?'macro-warn':''}">${esc(status)}</small><small>${hint}</small></div>`;
  };
  return `${heading('市场温度',`<button type="button" class="btn-link" id="refreshMacro" ${busy?'disabled':''}>${busy?'正在更新…':'刷新宏观数据 ↻'}</button>`)}
    <div class="pulse-grid">
      ${tile('vix','VIX 波动率指数',2,'反映市场预期波动，不能判断涨跌方向。')}
      ${tile('dxy','DXY 美元指数',3,'衡量美元相对一篮子货币的走势。换汇请看美元兑人民币。')}
    </div>
    <small>TradingView · 美东时间 · 本页可见时约每 5 分钟更新。${attempt?'最近请求 '+easternTime(attempt):''}</small>
    ${failed?'<small class="macro-warn">未能联网核对官方快照，以下按页面已有数据展示。</small>':''}`;
}

function macroReadings() {
  const data=macroState.data;
  if (!data) return '<p>公开数据暂不可用，请稍后刷新。</p>';
  const today=marketDate()(Date.now()),clock=easternTime();
  const official=(url,title)=>`<a href="${url}" target="_blank" rel="noopener noreferrer">${title} ↗</a>`;
  const bls='https://www.bls.gov/',fed='https://www.federalreserve.gov/',bea='https://www.bea.gov/';
  const row=(name,x,y,dp=1,unit='%')=>{
    const show=v=>v.toFixed(dp)+unit;
    const trend=y==null?'上期缺报':x===y?'持平':(x>y?'↑ ':'↓ ')+Math.abs(x-y).toFixed(dp)+(unit==='%'?' 个百分点':unit);
    return `<div class="macro-row"><span>${name}</span>
      <strong>${show(x)}</strong><span>${y==null?'—':show(y)}</span><span>${trend}</span></div>`;
  };
  const group=(key,title,url,makeRows,note)=>{
    const r=data.series[key],time=releaseTimes[key];
    const next=key==='rates'?r.next:data.calendar[key].find(d=>d>r.released);
    const stale=next?(today>next || today===next && clock>=time):Date.parse(today)-Date.parse(r.released)>35*86400000;
    const status=stale?'新一期待核对 · 仍为旧值':next?'下次预计 '+next+' '+time:'下次日期待公布';
    return `<div class="macro-group">
      <div class="split"><strong>${official(url,title)}</strong><small class="${stale?'macro-warn':''}">${status}</small></div>
      <small>${r.period} 数据 · ${r.released} ${time} 发布</small>
      <div class="macro-row macro-cols"><span>指标</span><span>本期</span><span>上期</span><span>变化</span></div>
      ${makeRows(r.latest,r.previous)}
      <small>${note}</small></div>`;
  };
  const spread=arr=>Math.round((arr[1]-arr[0])*100);
  const fedDate=data.series.fed.released.replaceAll('-','');
  const inflation=(label,x,y)=>row(label+' 同比',x[0],y[0])+row('核心同比',x[1],y[1]);
  const oldCalendar=Date.parse(today)-Date.parse(data.calendarChecked)>8*86400000;
  return `${heading('美国宏观数据','<small>美东时间</small>')}
    <small>按官方发布批次更新。变化与上期比较，可能包含修订。仅供复核，不影响五色信号和定投额度。</small>
    ${group('rates','美国国债收益率',fed+'releases/h15/',(x,y)=>
      row('2 年期',x[0],y[0],2)+row('10 年期',x[1],y[1],2)+row('10 年减 2 年',spread(x),spread(y),0,' 基点'),
      '美联储 H.15 日值。1 基点等于 0.01 个百分点。比较短债续投时，请看实际到期日和券商报价。')}
    ${group('fed','联邦基金目标区间',fed+'newsevents/pressreleases/monetary'+fedDate+'a.htm',(x,y)=>
      row('下限',x[0],y[0],2)+row('上限',x[1],y[1],2),
      '政策利率会影响现金和短债的再投资收益。议息日程可能调整。')}
    ${group('cpi','消费价格 CPI',bls+'news.release/cpi.htm',(x,y)=>
      inflation('CPI',x,y)+row('CPI 环比',x[2],y[2])+row('核心环比',x[3],y[3]),
      '同比看全年价格变化，环比看近期变化。核心指标剔除食品和能源。'+
      (data.series.cpi.previous.slice(0,2).includes(null)?'上期缺少可比基数，未推算同比。':''))}
    ${group('pce','个人消费支出价格 PCE',bea+'data/personal-consumption-expenditures-price-index',(x,y)=>inflation('PCE',x,y),
      '规划长期购买力时可对照不同通胀情景。个人开支涨幅可能与美国整体不同。')}
    ${group('jobs','就业报告',bls+'news.release/empsit.htm',(x,y)=>
      row('非农月增减',x[0],y[0],0,' 千人')+row('失业率',x[1],y[1]),
      '就业数据会修订。定投预算仍以实际到账收入和生活备用金为准。')}
    <div class="macro-links"><small class="${oldCalendar?'macro-warn':''}">日历核对至 ${data.calendarChecked}${oldCalendar?' · 待复核':''}</small>
      ${official(fed+'monetarypolicy/fomccalendars.htm','议息')}${official(bls+'schedule/news_release/empsit.htm','就业')}
      ${official(bls+'schedule/news_release/cpi.htm','CPI')}${official(bls+'schedule/news_release/ppi.htm','PPI')}${official(bea+'news/schedule','PCE')}
    </div>`;
}

function infoDates(summary,today) {
  const events=releaseCalendar();
  const cycle=cycleForMonth();
  if (budgetFor(cycle)>0 && !cycle.completed)
    events.push({date:cycle.dueDate,title:'本月基础定投',kind:'计划',detail:money(budgetFor(cycle)),keep:true});
  for (const b of summary.tbills) events.push({date:b.maturityDate,title:'短债兑付 · '+b.cusip,kind:'短债',
    detail:'面值 '+money(b.faceValueUsd)+(b.daysLeft?'':' · 待核对'),keep:true});
  for (const h of active(summary)) {
    const q=appState.market.quotes[h.symbol],seen=new Set();
    if (!Array.isArray(q?.distributions)) continue;
    for (const d of q.distributions) for (const [k,name] of [['ex','除息'],['pay','派息']]) {
      if (!(d?.[k]>0 && d[k]<4102444800000)) continue;
      const date=new Date(d[k]).toISOString().slice(0,10);
      if (seen.has(k+date)) continue;
      seen.add(k+date);
      events.push({date,title:h.symbol+' · '+name,kind:'分红',
        detail:d.amount>0?'每份 '+formatMoney(d.amount):'金额待核对'});
    }
  }
  const eastern=marketDate()(Date.now());
  return events.filter(e=>e.keep || e.date>=(e.kind==='宏观'?eastern:today))
    .sort((a,b)=>String(a.date).localeCompare(String(b.date)));
}

function infoMarket() {
  const m=watchData(),fx=ui.fxInfo,basis=m.basis;
  const stamp=m.sp.quotedAt?timeLabel(m.sp.quotedAt):m.sp.indexDate || '时间未知';
  return `${heading('信息中心',nav('overview','返回总览'))}
    <div class="info-grid">${metric('标普 500',m.valid?points(m.current):'—')}
      ${metric('距判灯高点',m.valid?formatPct(m.drawdown,2,false):'—')}
      ${metric('远期估值',m.pe?points(m.pe)+'×':'待更新')}
      ${metric('美元兑人民币',Number(fx.rate).toFixed(4))}
    </div>
    <div class="split line"><strong>${m.signal?.badge || '等待数据'}</strong><small>${!m.valid?'指数暂缺':!m.fresh?'最近快照':closingObservation(m.sp)?'收盘后报价':'盘中参考'} · ${esc(stamp)}</small></div>
    <small>估值基准 · ${basis.manual?'手动 EPS':'FactSet 周报'} ${esc(basis.date || '无日期')}${!basis.valid?' · 已失效':basis.aged?' · 较旧，灯色不受影响':''}。汇率 · ${esc(fx.source)} ${esc(fx.asOf || '日期未知')}。</small>
    <div class="actions"><button class="btn-link" data-refresh-info>刷新行情与汇率</button>${nav('trial','对照策略 →')}</div>`;
}

function renderInfo(summary,today) {
  const events=infoDates(summary,today);
  const calendar=list=>list.map(e=>`<div class="split line"><span>${esc(e.title)}<small>${esc(e.detail)}</small></span>
    <strong>${esc(e.date)}</strong></div>`).join('')||'<p class="muted">没有已知日程。</p>';
  const privateEvents=events.filter(e=>e.kind!=='宏观');
  return `<section id="infoMarket" class="card trial">${infoMarket()}</section>
    <section id="macroPanel" class="card trial">${marketPulse()}</section>
    <section class="card trial">
      ${heading('接下来的安排','<small>按日期排列</small>')}
      <div class="quick-row" id="eventFilter">${[['all','全部'],['account','账本'],['market','宏观']].map(([k,n])=>`<button class="btn-outline" data-events="${k}" aria-pressed="${(ui.events||'all')===k}">${n}</button>`).join('')}</div>
      ${['all','account','market'].map(k=>{
        const list=k==='all'?events:k==='account'?privateEvents:events.filter(e=>e.kind==='宏观');
        return `<div data-event-list="${k}" ${(ui.events||'all')===k?'':'hidden'}>${calendar(list.slice(0,6))}
          ${list.length>6?`<details><summary>其余 ${list.length-6} 项</summary>${calendar(list.slice(6))}</details>`:''}</div>`;
      }).join('')}
      <small>宏观按美东日历，计划按账本日期。分红只列已有报价提供的事件，日期按数据源时间戳的 UTC 日显示。以发行人公告和实际到账为准。</small>
      ${!privateEvents.some(e=>e.kind==='分红')?'<small>当前没有可用的未来分红日期，不代表没有分红。</small>':''}
      <div class="actions">${nav('income','查看税后实收 →')}${nav('import','核对现金和短债 →')}</div>
    </section>
    <section id="macroReadings" class="card trial">${macroReadings()}</section>
    ${primaryCard(summary)}`;
}

function quickEntry() {
  showModal(`<div id="entrySheet">${heading('快速记录','<button class="btn-link" id="closeSheet">取消</button>')}
    <div class="quick-grid">${[['buy','买入'],['deposit','入金'],['sell','卖出'],['withdrawal','出金'],['tbill','短债认购'],['income','股息与利息'],['review','随手记'],['import','完整账本']].map(([key,n])=>`<button type="button" class="btn-outline" data-entry="${key}">${n}</button>`).join('')}</div>
    <small>先选择类型，核对后再保存。定投完成标记不会新增交易。</small>
  </div>`,()=>{
    get('closeSheet').onclick=closeModal;
    get('entrySheet').onclick=e=>{
      const k=e.target.closest('[data-entry]')?.dataset.entry;
      if (!k) return;
      closeModal();
      if (k==='income') {navigate('income');openAddDividendModal();return;}
      if (k==='review') {navigate('review');get('thought').focus();return;}
      navigate('import');
      if (k==='import') return;
      get('meKind').value=k;
      get('meKind').dispatchEvent(new Event('change'));
      get('manualEntryForm').scrollIntoView({block:'start'});
      const id=['deposit','withdrawal'].includes(k)?'meAmount':k==='tbill'?'bondCode':value('meSymbol')?'meQty':'meSymbol';
      get(id).focus();
    };
  });
}

function renderMore() {
  return `<section class="card">${heading('更多工具')}
    ${[['info','信息中心','指数、估值、汇率、分红与宏观日历'],['wealth','长期财富规划','购买力、目标月投与停投压力测试'],['settings','偏好与计划','外观、首页、配置目标和五色规则'],['income','股息与利息','税后收入、按月汇总和补录'],['growth','新增资金规划','生活费、核心定投、短债门槛与卫星占比'],['trial','策略试算','对照新旧规则、储备和已用额度'],['sandbox','模拟与测算','复利、压力测试与再平衡'],['import','导入与账本','CSV、备份、行情权限和加密同步']].map(([id,title,desc])=>`<button class="menu" data-go="${id}"><span>${title}<small>${desc}</small></span>→</button>`).join('')}
  </section>`;
}

const optionalBlocks = { plan:'配置与定投', stocks:'持仓明细', cash:'现金与短债', recent:'最近记录' };
function renderSettings(summary) {
  const s=appState.settings, r=s.rules||{}, keys=Object.keys(groups);
  const order=ui.sections || Object.keys(optionalBlocks);
  const list=active(summary);
  return `<section class="card">${heading('偏好与计划',nav('more','返回更多'))}
    <div class="actions">${[['pine','松石墨绿'],['celadon','青瓷灰青'],['slate','深海灰蓝']].map(([id,name])=>`<button data-accent-choice="${id}" class="${ui.accent===id?'btn-primary':'btn-outline'}">${name}</button>`).join('')}</div>
    <details><summary>自定义总览</summary><div id="modules">
      ${[...new Set([...order,...Object.keys(optionalBlocks)])].filter(k=>Object.hasOwn(optionalBlocks,k)).map(k=>`<div class="split line"><label><input type="checkbox" value="${k}" ${order.includes(k)?'checked':''}> ${optionalBlocks[k]}</label><button class="btn-outline" data-up>上移</button></div>`).join('')}
    </div></details>
  </section>
  <section class="card">${heading(s.accumulate?'正在使用起步模式':'正在使用原策略','<button type="button" data-phase class="btn-link">切换策略 →</button>')}
    <small>${s.accumulate?'当前防守目标 '+defTarget()+'%，卫星上限 10%。下方自定义五色阈值和蓝灯倍数只在原策略生效，防守目标与其余设置两种模式共用。':'可切换到起步模式，原配置始终保留。'}</small>
  </section>
  ${planSettings(s)}
  <section class="card">${heading('月度计划与资产目标')}
    <div class="form-grid">${field('day','每月定投日',s.monthlyDcaDay)}${field('planned','每月金额 (USD)',s.monthlyDcaAmountUsd || '')}${field('goal','目标资产 (USD)',s.goalUsd || '')}${field('reserveUsd','可模拟动用的备用金上限 (USD)',s.reserveUsd ?? '')}</div>
    <small>月末不足天数时按最后一天计算。起步模式下，备用金上限约束本轮储备。原策略设置常规定投代码后，上限用于短债模拟。留空按可核对资金估算，填 0 停用。</small>
  </section>
  <section class="card">${heading('资产分类与目标','<small>合计 100%</small>')}
    <div class="form-grid">${keys.map(k=>field(k,groups[k]+' %',s.targets[k])).join('')}</div>
    ${list.map((h,i)=>`<label class="split line">${esc(h.symbol)}<select class="select-field period" id="group${i}">${keys.map(k=>`<option value="${k}" ${h.category===k?'selected':''}>${groups[k]}</option>`).join('')}</select></label>`).join('')}
    <small>没有分类信息的新标的默认归入卫星资产。请按实际用途调整。</small>
    <div class="form-grid">${field('focusSymbol','穿透关注标的（可选）',s.focusSymbol || summary.focus || '','text')}${field('weight','该标的在核心资产中的权重 %',s.coreSatWeightPct ?? 0)}</div>
  </section>
  <details class="card"><summary>五色规则阈值</summary><div class="form-grid">${field('dip','蓝灯回撤 %',r.dip ?? 10)}${field('deep','紫灯回撤 %',r.deep ?? 20)}${field('warm','黄灯 PE',r.warm ?? 24)}${field('hot','红灯 PE',r.hot ?? 26)}</div></details>
  <button class="btn-primary" id="saveSettings">保存偏好与计划</button>`;
}

function bindTools(summary) {
  bindPlanFile();
  get('period')?.addEventListener('change',()=>{ui.period=value('period');renderApp();});
  get('addThought')?.addEventListener('click',()=>{
    const tag=value('reason'), title=value('thought');
    if (!tag && !title) return get('thought').focus();
    (appState.journal ||= []).push({id:crypto.randomUUID(),date:getTodayStr(),tag,title:title || '随手记'});
    ui.period=monthKey();
    saveState();
    renderApp();
  });
  document.querySelectorAll('[data-up]').forEach(b=>b.onclick=()=>{
    const row=b.parentElement;
    if (row.previousElementSibling) row.parentElement.insertBefore(row,row.previousElementSibling);
  });
  document.querySelectorAll('[data-accent-choice]').forEach(b=>b.onclick=()=>{
    ui.accent=b.dataset.accentChoice;
    applyThemeAttributes();
    savePrefs();
    document.querySelectorAll('[data-accent-choice]').forEach(x=>x.className=x===b?'btn-primary':'btn-outline');
  });
  get('saveSettings')?.addEventListener('click',()=>{
    const s=appState.settings;
    const targets=Object.fromEntries(Object.keys(groups).map(k=>[k,num(k)]));
    const pct=Object.values(targets);
    const day=num('day'), planned=num('planned'), goal=num('goal'), weight=num('weight'), focus=value('focusSymbol').toUpperCase();
    const dip=num('dip'), deep=num('deep'), warm=num('warm'), hot=num('hot');
    if (pct.some(p=>p<0 || p>100) || Math.abs(pct.reduce((a,b)=>a+b,0)-100)>1e-6) return alert('各类目标应在 0 至 100 之间，合计为 100%');
    if (!Number.isInteger(day) || day<1 || day>31 || num('reserveUsd')<0 || planned<0 || goal<0 || weight<0 || weight>100 || (focus && !validSymbol(focus))) return alert('请检查日期、金额、标的与权重');
    if (!(dip>0 && deep>dip && deep<=100 && warm>0 && hot>warm)) return alert('请检查回撤与市盈率阈值的顺序');
    const coreSymbol=value('coreSymbol').toUpperCase(), bonusCorePct=value('bonusPct')===''?null:num('bonusPct');
    const protectedUsd=num('protectedUsd'), blueMin=num('blueMin'), blueMax=num('blueMax');
    if (!validPlan({coreSymbol,bonusCorePct,protectedUsd,blueMin,blueMax})) return alert('请检查代码、奖金比例、应急金及蓝灯倍数（1 至 5 倍，起始不高于上限）');
    if (s.monthlyDcaDay!==day || s.monthlyDcaAmountUsd!==planned) {
      appState.monthlyCycle = {...cycleForMonth(),dueDate:'',plannedUsd:planned};
    }
    get('indexNotice').hidden = true;
    Object.assign(s,{coreSymbol,bonusCorePct,protectedUsd,blueMin,blueMax,targets,reserveUsd:value('reserveUsd')===''?null:num('reserveUsd'),monthlyDcaDay:day,monthlyDcaAmountUsd:planned,goalUsd:goal,coreSatWeightPct:weight,focusSymbol:focus,rules:{dip,deep,warm,hot}});
    s.categories ||= {};
    active(summary).forEach((h,i)=>{s.categories[h.symbol]=value('group'+i);});
    if (coreSymbol) s.categories[coreSymbol]='core';
    ui.sections=[...document.querySelectorAll('#modules input:checked')].map(x=>x.value);
    savePrefs();
    saveState();
    navigate('overview');
  });
}

function goalChart(series,goal) {
  const top=Math.max(1,goal,...series.flatMap(r=>r.points.map(p=>p.real)));
  const span=series[0].year;
  const x=n=>12+n*336/span,y=v=>146-v*130/top;
  return `<svg class="goal-plot" viewBox="0 0 360 174" role="img" aria-label="三种收益假设下的逐年购买力。虚线为目标。">
    ${[0,.25,.5,.75,1].map(k=>`<path d="M12 ${y(k*top)}H348" stroke="var(--border)"/>`).join('')}
    ${goal?`<path d="M12 ${y(goal)}H348" stroke="var(--text-2)" stroke-dasharray="4 4"/>`:''}
    ${series.map((r,i)=>`<polyline points="${r.points.map(p=>x(p.year)+','+y(p.real)).join(' ')}"
      fill="none" stroke="${['var(--line-invested)','var(--accent)','var(--accent-mid)'][i]}" stroke-width="${i===1?2.5:1.5}"/>`).join('')}
    ${[0,...(span>1?[Math.round(span/2)]:[]),span].map(n=>`<text x="${x(n)}" y="167" font-size="12" fill="var(--text-2)" text-anchor="${!n?'start':n===span?'end':'middle'}">${!n?'现在':'第 '+n+' 年'}</text>`).join('')}
  </svg>`;
}

function openWealth(summary) {
  const s=appState.settings,fx=summary.fx;
  const start=previewContributions(summary,s,{savings:0}).net;
  let unit=ui.currency;
  const factor=()=>unit==='USD'?1:fx;
  const fieldN=(k,label,v,attrs='min="0" max="1000000000000"')=>field('goal'+k,label,v,'number',attrs);
  const amt=(k,label,usd)=>fieldN(k,label,usd?Number((usd*factor()).toFixed(2)):'');
  const root=get('mainView');
  root.innerHTML=`<section class="card trial">
    ${heading('长期财富规划',nav('overview','返回总览'))}
    <small>按今天的购买力计算。输入只在本页使用，离开即清空。汇率 ${fx.toFixed(4)} · ${esc(ui.fxInfo.source)}。</small>
    <form id="goalForm" autocomplete="off">
    <div class="form-grid">
      <label><span class="field-label">全部金额单位</span><select id="goalUnit" class="select-field"><option value="USD">美元</option><option value="CNY">人民币</option></select></label>
      ${amt('Capital','起始资产 · 已剔除在途和应急金',start)}
      ${amt('Monthly','每月可投入 · 默认常规计划',s.monthlyDcaAmountUsd)}
      ${fieldN('Years','规划年数',15,'min="1" max="60" required')}
      ${amt('Target','目标资产 · 今天的购买力',s.goalUsd)}
      ${amt('Spend','每年希望覆盖的生活支出',0)}
    </div>
    <small>填写年度支出后，按支出和提取率反推目标。两项都填时采用较高值。请先留足生活资金。</small>
    <details><summary>调整收益、通胀、奖金与停投期</summary>
      <div class="form-grid">
        ${fieldN('Rate','假设年化收益 %',5,'min="-48" max="48" required')}
        ${fieldN('Inflation','假设年通胀 %',2,'min="0" max="20" required')}
        ${fieldN('Draw','假设年提取率 %',3,'min="0.1" max="20" required')}
        ${amt('Annual','年末追加金额',0)}${fieldN('Pause','起步时停投月数',0,'min="0" max="720" required')}
        ${amt('Reserve','另留近期用款 · 不再投资',0)}
      </div>
    </details>
    <div class="actions"><button type="button" class="btn-link" id="goalReset">重读账本</button>${nav('growth','规划本月结余 →')}</div>
    </form>
  </section><div id="goalResults" aria-live="polite"></div>`;
  const form=get('goalForm');
  get('goalUnit').value=unit;
  form.onsubmit=e=>e.preventDefault();
  get('goalReset').onclick=()=>openWealth(computePortfolioSummary(appState,ui.fxInfo.rate,getTodayStr()));
  const update=()=>{
    if (value('goalUnit')!==unit) {
      const old=factor();
      unit=value('goalUnit');
      for (const k of ['Capital','Monthly','Target','Spend','Annual','Reserve']) {
        const el=get('goal'+k);
        if (el.value) el.value=Number((+el.value*factor()/old).toFixed(2));
      }
    }
    const out=get('goalResults'),cash=n=>formatMoney(n,unit);
    const v=k=>num('goal'+k);
    const target=Math.max(v('Target'),v('Spend')*100/v('Draw'));
    const o={capital:v('Capital')-v('Reserve'),monthly:v('Monthly'),annual:v('Annual'),years:v('Years'),inflation:v('Inflation'),pause:v('Pause'),target};
    const list=[-2,0,2].map(delta=>projectGoal({...o,rate:v('Rate')+delta}));
    if (!form.checkValidity() || list.some(r=>!r)) {
      out.innerHTML='<p class="warn-text">请核对金额和假设。规划年数、停投月数用整数，停投不能超过全期，另留款不能超过起始资产。</p>';return;
    }
    const mid=list[1],gap=target-mid.real;
    const scenario=(r,i)=>`<div class="split line"><span><i class="series-dot s${i}"></i>${Number(r.rate.toFixed(2))}% 年化<small>${!target?'未设目标':r.hit==null?'期内未达目标':r.hit?'第 '+r.hit+' 年末首次达标':'当前已达标'}</small></span><strong>${cash(r.real)}</strong></div>`;
    const row=(k,t)=>`<div class="split line"><span>${k}</span><strong>${t}</strong></div>`;
    const stage=!o.capital?'起步准备':!target?'设定目标':o.capital>=target?'复核保全需求':gap>0?'积累本金':'长期增长';
    out.innerHTML=`<section class="card trial">
      ${heading('第 '+o.years+' 年末 · '+unit,'<small>中间情景</small>')}
      <div class="stats">${metric('折合今天购买力',cash(mid.real))}${metric('目标资产',target?cash(target):'待输入')}${metric('达标所需月投',target?mid.required==null?'无投入月份':cash(mid.required):'待输入')}</div>
      <p class="plan-insight"><strong>${stage}</strong>　${!target?'设定目标或年支出后，可以反推每月需要投入多少。':gap>0?
        '预计还差 '+cash(gap)+'。'+(mid.required!=null?'每个可投入月份约需增加 '+cash(Math.max(0,mid.required-o.monthly))+'，也可延长年限。':'请缩短停投期或延长年限。'):
        '中间情景达到期末目标。先核对低收益情景和近期支出，再决定是否调整风险。'}</p>
      ${row('期末名义资产',cash(mid.nominal))}${row('起始资产与后续投入合计',cash(mid.principal))}
      ${row('按假设提取率折合每月购买力',cash(mid.real*v('Draw')/1200))}
      <small>提取率只用于换算预算，不代表能持续提取。年限、收益和通胀均为假设。</small>
    </section>
    <section class="card trial">
      ${heading('购买力路径','<small>中间情景上下各 2 个百分点</small>')}
      ${goalChart(list,target)}${list.map(scenario).join('')}
      <small>按固定收益率逐月复利，月末投入、年末追加。停投期内两者均暂停，已有资产继续计息。未计税费、汇率变动、实际市场波动或提款。虚线为目标。</small>
      <details><summary>查看中间情景逐年结果</summary>
        ${mid.points.map(p=>row(p.year?'第 '+p.year+' 年':'现在',cash(p.real))).join('')}
      </details>
    </section>`;
  };
  form.oninput=update;
  update();
}

function openGrowth(summary) {
  const fx=summary.fx,settings=structuredClone(appState.settings);
  const entry=(id,label,v='')=>field('grow'+id,label,v,'number','min="0" max="1000000000000" inputmode="decimal"');
  const cycle=cycleForMonth();
  const planned=cycle.completed ? 0 : budgetFor(cycle);
  let currency=ui.currency;
  const factor=()=>currency==='CNY'?fx:1;
  get('mainView').innerHTML=`<section class="card trial">
    ${heading('新增资金规划',nav('more','返回更多'))}
    <small>只需填本月结余。输入离开后清空，不保存收入或开支。${settings.accumulate?'可单独确认本月基础额。':''}</small>
    <form id="growthForm" autocomplete="off">
      <div class="form-grid">
        ${entry('Savings','本月可分配结余')}
        <label><span class="field-label">收支单位</span><select class="select-field" id="growUnit">
          <option value="USD">美元</option><option value="CNY">人民币</option></select></label>
        ${entry('Income','到手收入（选填，按 40% 试算）')}
        ${entry('Base','自定剩余基础定投（优先）')}
      </div>
      <small>只填尚未记入账本的结余。未填收入或自定金额时，${cycle.completed?'本月已完成，基础额按零计':'按未完成计划 '+formatMoney(planned)}。汇率 ${fx.toFixed(4)} · ${esc(ui.fxInfo.source)} · ${esc(ui.fxInfo.asOf || '日期未知')}。</small>
      <details><summary>先留生活费与启动费用</summary>
        <div class="form-grid">${entry('Setup','一次性启动费用')}${entry('Needs','每月自付必要开支')}${entry('Saved','已备妥生活资金')}</div>
        <small>按启动费用加 3 个月必要开支计算。已备妥部分只抵扣缺口，不转入投资。留空视为已备足。</small>
      </details>
      <details><summary>短债门槛与估值情景</summary>
        <div class="form-grid">${entry('Min','券商单笔最低面值（始终为美元）',settings.accumulate && settings.billMinimumUsd || '')}
        <label><span class="field-label">草案情景</span><select class="select-field" id="growColor">
          <option value="green">常规 · 先补防守缺口</option><option value="yellow">黄灯 · 基础额的 50%</option>
          <option value="red">红灯 · 基础额暂停（0%）</option></select></label></div>
        <small>蓝紫灯按常规分配新增结余，已锁定的加仓储备在策略试算中另算。黄红灯剩余全部留作防守。</small>
      </details>
    </form>
    <div class="actions"><button type="button" class="btn-link" id="growReset">清空并重读账本</button>${nav('trial','查看分档试算 →')}</div>
  </section>
  <div id="growthResults" aria-live="polite"></div>${billSchedule(summary)}`;
  const form=get('growthForm'),unit=get('growUnit');
  unit.value=currency;
  form.onsubmit=e=>e.preventDefault();
  get('growReset').onclick=()=>openGrowth(computePortfolioSummary(appState,ui.fxInfo.rate,getTodayStr()));
  function update() {
    const out=get('growthResults');
    if (currency!==unit.value) {
      const prev=factor();
      currency=unit.value;
      for (const el of form.querySelectorAll('input:not(#growMin)')) {
        if (el.value) el.value=Number((Number(el.value)*factor()/prev).toFixed(2));
      }
    }
    if (!form.checkValidity()) {
      out.innerHTML='<p class="warn-text">请核对金额，所有输入均需为非负数。</p>';return;
    }
    const amount=k=>num('grow'+k)/factor();
    const base=value('growBase')!=='' ? amount('Base') : value('growIncome')!=='' ? amount('Income')*.4 : planned;
    const r=previewContributions(summary,settings,{savings:amount('Savings'),base,
      necessary:amount('Needs'),saved:amount('Saved'),setup:amount('Setup'),color:value('growColor'),minimum:num('growMin')});
    const cash=x=>formatMoney(x*factor(),currency);
    const pct=x=>x.toFixed(1)+'%';
    const loss=x=>r.next*x<.05?'0.0%':'−'+pct(r.next*x);
    const row=(label,n)=>`<div class="split line"><span>${label}</span><strong>${n}</strong></div>`;
    const pending=summary.tbills.some(b=>b.daysLeft===0);
    const dilution=r.need==null?'上限为零，新增资金无法完全稀释已有持仓':!r.need?'已在上限内':
      '还需新增 '+cash(r.need)+(r.months?'，按本月结余约 '+r.months+' 个月（含本月）':'');
    out.innerHTML=`<section class="card trial">
      ${heading('本月如何分配','<small>按 '+currency+' 显示</small>')}
      ${r.missingCash?`<p class="warn-text">账内已结算现金比应急金设置少 ${cash(r.missingCash)}，本页只剔除已有现金。请核对生活资金缺口后再使用分配结果。</p>`:''}
      ${pending?'<p class="warn-text">有短债到期待核对。若现金已含兑付金额，资产可能重复计算，请先到导入页核对。</p>':''}
      ${value('growSavings')===''?'<p>尚未填结余，下方仅展示当前配置。</p>':''}
      <div class="stats">${metric('先补生活资金',cash(r.living))}${metric('可用于投资',cash(r.free))}${metric('基础额 · 调整前',cash(r.base))}</div>
      ${r.unfunded?`<p class="warn-text">生活资金仍差 ${cash(r.unfunded)}，本月不分配投资。</p>`:r.free<base?'<small>结余不足，基础额已下调，不动用储备。</small>':''}
      <small>生活资金与可投资金额合计等于本月结余。基础额已含在可投资金额里。</small>
      ${settings.accumulate && !cycle.completed && value('growSavings')!==''?`<div class="actions"><button type="button" id="applyBudget" class="btn-outline">${r.base?'仅本月采用 '+formatMoney(r.base)+' 基础额':'本月暂停定投'}</button></div><small>只保存本月基础额，灯色调整另算，下月恢复原计划。</small>`:''}
      ${settings.accumulate && settings.monthBudget?.cycleKey===cycle.cycleKey && !cycle.completed?'<button type="button" class="btn-link" id="resetBudget">恢复常规月度金额</button>':''}
    </section>
    <div class="growth-options">${r.plans.map(p=>`<section class="card trial ${p.target===r.primaryTarget?'current':''}">
      ${heading('防守 '+p.target+'%',p.target===r.primaryTarget?'<small>当前目标</small>':'')}
      ${row('新增核心',cash(p.core))}${row('新增防守',cash(p.defense))}${row('尚缺防守',cash(p.gap))}
      <small>含新增资金后，按目标可规划的短债约 ${formatMoney(p.bills)}。</small>
      ${p.orders==null?'':`<p>${['先留现金','够一批','可分两批'][p.orders]}<small>按目标比例，一批约需总资产 ${formatMoney(p.threshold)}，两批约需 ${formatMoney(p.twoLots)}。</small></p>`}
    </section>`).join('')}</div>
    <section class="card trial">
      ${heading('组合压力测试','<small>按新增后的实际仓位</small>')}
      <small>假设核心跌 40%、卫星跌 60%、防守不变。各方案仅用本月结余调整，不假设已经达到目标。</small>
      ${r.after?r.plans.map(p=>row('防守目标 '+p.target+'% · 组合跌幅',pct(p.risk))).join(''):'<p>有资产或结余后显示。</p>'}
      ${r.primaryPlan.risk>=30?`<p class="warn-text">在 ${r.primaryTarget}% 目标下，此情景会触及 30% 回撤。请先核对生活资金和持仓集中度，再决定是否额外加仓。</p>`:''}
      <small>这是单次假设冲击，不包含交易、汇率和后续加仓。实际损失可能更大。</small>
    </section>
    <section class="card trial">
      ${heading('存量卫星仓','<small>只靠新增资金稀释</small>')}
      ${row('占比变化',pct(r.weight)+' → '+pct(r.next))}
      ${row('回到 '+r.cap+'% 上限',dilution)}
      ${row('若卫星仓单独跌 30% · 组合影响',loss(.3))}
      ${row('若卫星仓单独跌 50% · 组合影响',loss(.5))}
      <small>按直接持有的全部卫星资产估算，不含指数内的间接持仓。假设其他资产、价格和汇率保持不变，新增资金不买卫星。${active(summary).some(h=>!h.quoted)?'缺价持仓暂按成本估算。':''}</small>
      <details><summary>计算口径与短债门槛</summary>
        <p>当前资产 ${cash(r.net)}，已剔除在途与账内应急金。防守目标按新增后 ${cash(r.after)} 计算。常规情景先保基础额，再补防守缺口，多余部分投入核心。</p>
        <p>目标内实际防守资金的一半作为短债预算。按面值近似，包含已有短债，未扣除不可立即动用的资产。这里只判断规模，实际可买数量取决于券商报价、最低数量和已结算余额。</p>
      </details>
    </section>`;
    get('applyBudget')?.addEventListener('click',()=>{
      if (monthKey()!==cycle.cycleKey) return alert('月份已变化，请重读账本。');
      if (confirm(`确认 ${cycle.cycleKey} 的基础定投额为 ${formatMoney(r.base)}？不保存收入或支出，不新增成交。`))
        savePlanEdit({monthBudget:{cycleKey:cycle.cycleKey,amountUsd:r.base}});
    });
    get('resetBudget')?.addEventListener('click',()=>savePlanEdit({monthBudget:null}));
  }
  form.oninput=update;
  update();
}

// 试算使用打开时的账本快照，页面切换即丢弃，不参与同步。
function openTrial(summary) {
  const rounds=trialRounds(appState.transactions);
  const {round,option,group}=roundInfo(summary);
  let useRound=!!round;
  const model=watchData(),cycle=cycleForMonth();
  const snapshot=structuredClone({settings:appState.settings,cashBalances:appState.cashBalances});
  const stamp=model.sp.quotedAt ? timeLabel(model.sp.quotedAt) : model.sp.indexDate;
  const input=(key,label,v='',attrs='')=>field('trial'+key,label,v,'number','min="0" '+attrs);
  const initial=round?option.draw:model.valid ? Math.max(0,-model.drawdown) : '';
  const percent=initial===''?'':Number(initial.toFixed(6));
  const prior=model.pe>0 ? Number(model.pe.toFixed(5)) : '';
  const main=get('mainView');
  main.innerHTML=`<section class="card trial">
    ${heading('策略试算',nav('more','返回更多'))}
    <small>仅在此页预览 · 离开后清空 · 不改原策略、提醒或账本</small>
    ${round?`<p>已带入 ${esc(round.closeOn)} 确认收盘、起始预算和 ${group?.count||0} 笔加仓。${option.blueDone?'本月蓝灯加仓已标记。':''}估值另用当前快照。</p>`:''}
    <form id="trialForm" autocomplete="off">
      <div class="form-grid">
        ${input('Budget','基础定投（美元）',budgetFor(cycle) || '')}
        ${input('Draw','距高点回撤 %',percent,'max="99.999999" placeholder="输入假设回撤"')}
        ${input('Pe','远期 PE',prior,'placeholder="可留空"')}
        <label><span class="field-label">对照防守目标</span><select class="select-field" id="trialTarget">${defenseTiers(defTarget()).map(n=>`<option value="${n}" ${n===defTarget()?'selected':''}>${n}%${n===defTarget()?' · 当前目标':''}</option>`).join('')}</select></label>
      </div>
      <small>${model.valid?'指数快照 '+esc(stamp || '日期未知')+' · '+(closingObservation(model.sp)?'盘后报价':'未确认收盘'):'暂缺有效指数，可输入假设值'}。回撤填正数，两栏使用相同的回撤与估值。${prior===''?'缺少估值时只判断蓝紫灯。':''}</small>
      <div class="actions"><button type="button" class="btn-link" id="trialReload">重新读取账本与快照</button>
        <label><input type="checkbox" id="trialDone" ${cycle.completed?'checked':''}> 本月基础定投已完成</label></div>
      <details id="trialHistory">
        <summary>本轮已用额度与补仓记录</summary>
        <small>${round?'本轮使用已保存的收盘记录与加仓标记。':'无已锁定轮次，按尚未加仓试算。'}已有成交时请填本轮起始额度和实际额外投入，勿计入基础定投。</small>
        ${rounds.size?`<div class="form-grid">
          <label><span class="field-label">从已标记成交带入本轮</span>
            <select id="trialRound" class="select-field">${[...rounds].sort(([a],[b])=>b.localeCompare(a)).map(([date,r])=>`<option value="${esc(date)}">${esc(date)} 起 · ${r.count} 笔</option>`).join('')}</select>
          </label>
          <button class="btn-outline" type="button" id="trialRecall">用标记替换下方已用额</button>
        </div><small id="trialReadStatus" role="status"></small>`:'<small>暂时没有加仓标记。设置常规定投代码后，可在记账页标记核心买入。</small>'}
        ${nav('import','去记账页管理标记 →')}
        <details><summary>按本轮锁定高点计算回撤</summary>
          <div class="form-grid">${input('Peak','本轮首次触发时的 52 周高点')}${input('Close','已确认的指数收盘点位')}</div>
          <button type="button" class="btn-link" id="trialUsePeak">计算并带入回撤</button>
          <small id="trialPeakHint" role="status">请自行核对收盘值。启用起步模式后，在首页核对收盘，收复锁定高点时可结束本轮。</small>
        </details>
        <div class="form-grid">
          ${input('Start','本轮起始额度（美元）','','placeholder="空白按现有资金估计"')}
          ${input('Blue','蓝灯已用（美元）')}
          <label><span class="field-label">本轮此前最深紫灯档</span><select class="select-field" id="trialPast"><option value="0">未触发</option>${[20,25,30,40].map(n=>`<option value="${n}">${n}%</option>`).join('')}</select></label>
          <label><span class="field-label">此前缺口</span><select class="select-field" id="trialCatch">
            <option value="wait">尚在等短债到账</option><option value="allow">已确认到账，模拟补一次</option>
            <option value="closed">已补过或退出过紫灯</option></select></label>
          ${[20,25,30,40].map(n=>input('Paid'+n,n+'% 档已用（美元）')).join('')}
        </div>
        <small>已用金额会标记相应及更浅档位已触发。同一轮回撤使用首次进入蓝紫灯时的高点，收盘收复后清空旧档。已退出过紫灯请选「已补过或退出过紫灯」。</small>
      </details>
    </form>
  </section><div id="trialResults" aria-live="polite"></div>${billSchedule(summary)}`;
  const update=()=>{
    const out=get('trialResults'),form=get('trialForm');
    if (!form.checkValidity() || [...form.querySelectorAll('input[type=number]')].some(e=>Number(e.value)>1e12)) {
      out.innerHTML='<p class="warn-text">请核对输入。金额和倍数不能为负，回撤需小于 100%。</p>';return;
    }
    const raw=value('trialDraw'),pe=value('trialPe');
    const draw=raw===''?null:Number(raw)===percent?initial:Number(raw);
    const opt={draw,pe:pe===''?null:Number(pe)===prior?model.pe:Number(pe),budget:num('trialBudget'),
      target:num('trialTarget'),completed:get('trialDone').checked,blue:num('trialBlue'),
      paid:[20,25,30,40].map(n=>num('trialPaid'+n)),past:num('trialPast'),catchup:value('trialCatch'),
      expiredThrough:useRound?option.expiredThrough:0,blueDone:useRound && option.blueDone,
      start:value('trialStart')===''?null:num('trialStart')};
    if (useRound) {
      opt.past=Math.max(opt.past,option.expiredThrough);
      if (option.catchup==='closed') opt.catchup='closed';
    }
    out.innerHTML=trialResults(previewStrategy(snapshot,summary,opt),opt,summary);
  };
  get('trialRecall')?.addEventListener('click',()=>{
    const group=rounds.get(value('trialRound'));
    if (!group) return;
    useRound=round?.roundStart===value('trialRound');
    for (const k of reserveKeys) get(k==='blue'?'trialBlue':'trialPaid'+k.slice(1)).value=group[k]/100 || '';
    get('trialPast').value=String(Math.max(useRound?option.past:0,...[20,25,30,40].filter(n=>group['p'+n])));
    get('trialCatch').value=group.merged?'closed':'wait';
    get('trialReadStatus').textContent='已覆盖已用额和历史档位。请核对本轮起始额度、未成交的最深档位及是否退出过紫灯。';
    update();
  });
  get('trialUsePeak').onclick=()=>{
    const peak=num('trialPeak'),close=num('trialClose'),hint=get('trialPeakHint');
    if (!(peak>0 && close>0 && peak<=1e12 && close<=1e12)) {hint.textContent='请填写两个有效的正数。';return;}
    if (close>=peak) {
      hint.textContent='已达到锁定高点。请重置试算后开始新一轮，本次未改动。';return;
    }
    get('trialDraw').value=Number((100*(1-close/peak)).toFixed(6));
    hint.textContent='已按输入收盘值带入回撤。修改点位后需重新计算。';
    update();
  };
  get('trialReload').onclick=()=>openTrial(computePortfolioSummary(appState,ui.fxInfo.rate,getTodayStr()));
  get('trialForm').onsubmit=e=>e.preventDefault();
  if (round) {
    get('trialPeak').value=round.peak;
    get('trialClose').value=round.closeLevel;
    get('trialStart').value=round.budgetUsd;
    get('trialBlue').value=option.blue || '';
    get('trialPast').value=String(option.past);
    get('trialCatch').value=option.catchup;
    if (group) get('trialRound').value=round.roundStart;
    [20,25,30,40].forEach((n,i)=>get('trialPaid'+n).value=option.paid[i] || '');
  }
  get('trialForm').oninput=update;
  update();
}

function trialResults(r,o,s) {
  const usd=x=>formatMoney(x);
  const row=(k,v)=>`<div class="split line"><span>${k}</span><strong>${v}</strong></div>`;
  const unknown=o.draw==null?'待填回撤':'待补估值或规则';
  const card=(title,light,base,extra,desc)=>`<section class="card">
    ${heading(title,`<strong>${light?.badge || unknown}</strong>`)}
    ${row('月度核心',base==null?'—':usd(base))}
    ${row('月度转防守',base==null?'—':usd(o.budget-base))}
    ${row('额外加仓',extra)}
    <small>${desc}</small></section>`;
  const old=r.old;
  const oldExtra=!old?'—':usd(old.low)+(old.high-old.low>.005?' 至 '+usd(old.high):'');
  const memo=r.invalid?'已用额度或分档超出预算，请展开上方记录核对。':
    !r.light?'请补充回撤或远期估值。':o.completed?'本月基础已完成，仅预览未执行的紫灯档。':
    o.blueDone && r.light.code==='blue'?'已标记本月蓝灯额外投入。':r.deepest && r.light.code==='blue'?'本轮进过紫灯，回蓝仅保留 1 倍。':'按已结算现金和本轮剩余额度共同封顶。';
  return `<div class="two-col-grid trial-pair">
    ${card(appState.settings.accumulate?'原策略':'当前规则',r.legacy,old?.base,oldExtra,'沿用原测算口径，含未兑付短债的额度仅供参考，不代表可用现金。')}
    ${card((appState.settings.accumulate && o.target===defTarget()?'起步模式 · ':'对照方案 · ')+o.target+'%',r.light,r.base,r.invalid || !r.light?'—':usd(r.extra),memo)}
  </div>
  <section class="card trial">
    ${heading('本轮资金','<small>全部按美元</small>')}
    ${o.start==null && (r.used || r.deepest)?'<p class="warn-text">本轮已经开始。当前额度来自最新余额估算，可能包含后来新增的结余。请填写触发时的实际起始额度再核对分档。</p>':''}
    <div class="stats">${metric('可立即加仓',r.invalid?'—':usd(r.usable))}${metric('30 天内到期面值',usd(r.due))}${metric('本轮已用',usd(r.used))}</div>
    ${!r.invalid && r.left>r.funded+.005?'<small class="warn-text">手填剩余额度超过可核对资金，差额不计入当前可用现金。</small>':''}
    ${r.short?`<p class="warn-text">基础预算还差 ${usd(r.short)}。</p>`:''}
    ${row('起始额度'+(o.start==null?' · 估算':' · 手填'),usd(r.start))}
    ${r.expired && !r.invalid?row('已关闭档位 · 不再追补',usd(r.expired)):''}
    ${row('剩余总额度 · 含未到账部分',r.invalid?'—':usd(r.left))}
    ${row('蓝灯还能用',r.invalid?'—':usd(r.blueRoom))}
    ${r.invalid?'':row('本次情景后未触发的紫灯档',r.steps.filter(x=>x.status==='尚未触发').length+' / 4')}
    <small>已用额只扣预算，账本余额已反映成交，不重复扣现金。默认取防守目标、符合条件的资金加本轮已用、已设上限三者中的最低值。</small>
    <details><summary>查看现金和预留明细</summary>
      ${row('券商已结算',usd(r.broker))}${row('账内应急金 · 银行优先',usd(r.protectedUsd))}
      ${row('本月基础预算预留',usd(r.reserved))}${row('草案防守目标',usd(r.target))}
      ${row('未到期短债估值',usd(r.bills))}
      ${row('预留后券商现金',usd(r.cash))}${row('在途 · 不计入可用',usd(s.inTransitUsd))}
      <small>目标按扣除在途与账内应急金后的资产计算。先留足本月基础预算，其余券商现金、防守基金和短债可用于加仓，银行现金需先转到券商。到期面值需到账核对后才计入现金。</small>
    </details>
  </section>
  <section class="card trial">
    ${heading('紫灯分档',`<small>${r.deepest?'此前最深 '+r.deepest+'%':'未标记历史档位'}</small>`)}
    ${r.invalid?'<p class="warn-text">请核对起始金额、备用金上限、蓝灯 30% 上限与各档已用额。</p>':
      r.steps.map(x=>`<div class="split line"><div><strong>${x.level}% · ${x.status}</strong><small>预算 ${usd(x.amount)}　已用 ${usd(x.paid)}</small></div><span>本次 ${usd(x.fill)}</span></div>`).join('')}
    ${!r.invalid && r.owed>0?`<p>待到账后核对 ${usd(r.owed)}，退出紫灯则取消。</p>`:''}
    <small>草案按 10% / 15% 回撤加至 1.5 / 2 倍，紫灯按剩余储备的 25%、20%、20%、35% 分批。同轮补仓一次。远期 PE 达 24 或超过 26 分别保留 50% 或 0% 基础投入。仅作情景比较，不推断历史收盘或成交。</small>
  </section>`;
}

function renderSandboxTab(s) {
  const sb=ui.sandbox;
  const monthly=sb.monthlyUsd ?? appState.settings.monthlyDcaAmountUsd ?? 0;
  const projection = rate => {
    let end=s.totalValueUsd;
    for(let i=0;i<sb.years*12;i++){
      end=end*Math.pow(1+rate/100,1/12)+monthly;
      if (i%12===11) end+=sb.annualBonusUsd;
    }
    return money(end);
  };
  const target = sb.annualSpend && sb.drawRate ? sb.annualSpend / (sb.drawRate / 100) : 0;
  const after = s.defenseUsd + (s.coreUsd+s.satelliteUsd)*(1+sb.shock/100);
  const gap = s.allocations.map(a=>Math.max(0,(s.totalValueUsd+sb.extra)*a.targetPct/100-a.valueUsd));
  const totalGap = gap.reduce((a,b)=>a+b,0);
  const phase = appState.settings.accumulate && previewContributions(s,appState.settings,{savings:sb.extra}).primaryPlan;
  return `<section class="card">${heading('长期复利模拟',nav('more','返回更多'))}
    <small>从当前总资产出发，按月末投入和年末追加估算。仅为假设，未计税费。</small>
    <div class="form-grid">${field('years','年数',sb.years)}${field('monthlyUsd','每月投入 (USD)',monthly)}${field('annualBonusUsd','每年追加 (USD)',sb.annualBonusUsd)}${field('coreCagr','假设年化 %',sb.coreCagr)}</div>
    ${appState.settings.bonusCorePct!=null ? `<p>每年追加分配 · 核心 ${money(sb.annualBonusUsd*appState.settings.bonusCorePct/100)} / 直接短债 ${money(sb.annualBonusUsd*(1-appState.settings.bonusCorePct/100))}</p><small>下方情景对所有资产使用同一假设收益率。</small>`:''}
    <div class="stats">${[-3,0,3].map((offset,i)=>metric(['保守','中性','乐观'][i]+' · '+(sb.coreCagr+offset)+'%',projection(sb.coreCagr+offset))).join('')}</div>
    <small>${sb.years} 年后 · 本期新增投入 ${money((monthly*12+sb.annualBonusUsd)*sb.years)}</small>
  </section>
  <section class="card">${heading('压力测试')}
    <div class="form-grid">${field('shock','核心与卫星变动 %',sb.shock)}${field('fxShock','美元兑人民币变动 %',sb.fxShock)}</div>
    <p>防守资产美元价值不变，变动后资产为 <strong>${formatMoney(after)} / ${formatMoney(after*s.fx*(1+sb.fxShock/100),'CNY')}</strong></p>
  </section>
  <section class="card">${heading('新增资金分配',nav('settings','设置目标'))}
    ${field('extra','待分配 (USD)',sb.extra)}
    <div class="stats">${s.allocations.map((a,i)=>metric(a.label,money(phase?[phase.core,0,phase.defense][i]:totalGap?gap[i]/totalGap*sb.extra:0))).join('')}</div>
    <small>${phase?'基础额以外的新增资金先补防守缺口，剩余归核心。':'按各类资产距目标金额的缺口比例分配。'}仅做测算，不写入账本。</small>
  </section>
  <details class="card"><summary>支出与资产目标测算</summary>
    <div class="form-grid">${field('annualSpend','假设年支出 (USD)',sb.annualSpend || '')}${field('drawRate','假设年提取率 %',sb.drawRate || '')}</div>
    ${target ? `<p>年支出 ÷ 提取率 = ${money(target)} · 当前进度 ${(s.totalValueUsd / target * 100).toFixed(1)}%</p>` : ''}
    <small>简单比例推算，未考虑通胀和收益变化。</small>
  </details>
  <details class="card"><summary>估值矩阵 · EPS × PE</summary><div class="form-grid">${field('eps','假设每股收益 (USD)',sb.eps || '')}${field('pe','假设市盈率',sb.pe || '')}</div>
    ${sb.eps && sb.pe ? [0.8,1,1.2].map(x=>`<div class="split line">EPS ${(sb.eps*x).toFixed(2)}${[0.8,1,1.2].map(y=>`<span>${(sb.pe*y).toFixed(1)}×<small>${formatMoney(sb.eps*x*sb.pe*y)}</small></span>`).join('')}</div>`).join(''):''}
  </details>`;
}

function bindSandboxEvents() {
  document.querySelectorAll('#mainView input').forEach(input=>input.onchange=()=>{
    const k=input.id, n=Number(input.value);
    if (k==='years' ? !(Number.isInteger(n) && n>0 && n<=60) : n<(['shock','fxShock'].includes(k)?-100:k==='coreCagr'?-97:0) || n>1e10) {
      alert('请检查参数，年数为 1 至 60 的整数，投入不能为负。');
    } else ui.sandbox[k]=n;
    const expanded=[...get('mainView').querySelectorAll('details')].map(d=>d.open);
    renderApp();
    get('mainView').querySelectorAll('details').forEach((d,i)=>d.open=expanded[i]);
  });
}

function navigate(tab, symbol='') {
  ui.tab=tab;
  if (session?.deferred) queueSession(350);
  ui.selectedSymbol=symbol;
  ui.showHomeChart=false;
  renderApp();
  window.scrollTo(0,0);
}

function validPlan(s) {
  const {coreSymbol='',bonusCorePct,protectedUsd=0,blueMin=1.5,blueMax=2}=s;
  return typeof coreSymbol==='string' && (!coreSymbol || validSymbol(coreSymbol)) &&
    (bonusCorePct==null || (Number.isFinite(bonusCorePct) && bonusCorePct>=0 && bonusCorePct<=100)) &&
    Number.isFinite(protectedUsd) && protectedUsd>=0 && Number.isFinite(blueMin) &&
    Number.isFinite(blueMax) && blueMin>=1 && blueMin<=blueMax && blueMax<=5;
}
function validSymbol(sym) { return /^[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(sym); }

function setPrice(sym, price, origin) {
  if (!(price>0 && Number.isFinite(price))) return;
  const quotes=appState.market.quotes;
  (appState.priceEdits ||= {})[sym]={price,date:getTodayStr(),origin};
  quotes[sym]={...quotes[sym],name:quotes[sym]?.name || sym,price,quoteDate:getTodayStr(),origin,quotedAt:null,delayLabel:'',
    dayChangePct:null,premarketPrice:null,postmarketPrice:null};
}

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
  if (pendingChoice) return pendingChoice();
  const host = document.getElementById('modalHost');
  host.classList.add('hidden');
  host.oninput = null;
  host.innerHTML = '';
}

function openCompleteCycleModal() {
  showModal(`${heading('完成本月计划')}<p>只记录执行状态，不会新增交易或扣款。</p>
    ${field('modalFillPrice','成交均价（美元，可不填）','','number','min="0"')}
    <div class="actions"><button class="btn-outline" id="modalCancel">取消</button><button class="btn-primary" id="modalConfirm">确认完成</button></div>`, () => {
    get('modalCancel').onclick = closeModal;
    get('modalConfirm').onclick = () => {
      const cycle = cycleForMonth();
      cycle.completed = true;
      cycle.completedAt = getTodayStr();
      cycle.actualFillPrice = num('modalFillPrice') > 0 ? num('modalFillPrice') : null;
      cycle.todos.forEach(t => { t.done = true; });
      appState.monthlyCycle = cycle;
      appState.planLog = { ...appState.planLog, [cycle.cycleKey]: cycle.completedAt };
      saveState();
      closeModal();
      renderApp();
    };
  });
}

function openConvertAchModal(summary) {
  const balances = (appState.cashBalances || []).filter(c => c.status === 'in_transit' && c.amountUsd > 0 && c.account!=='Bank');
  if (!balances.length) return;
  const options = balances.map((balance, i) => `<option value="${i}">${escapeHtml(balance.account || '未命名账户')} · ${formatMoney(balance.amountUsd, 'USD')}</option>`).join('');
  const core = summary.holdings.filter(holding => holding.category === 'core' && holding.quantity > 0);
  const initialSymbol = appState.settings.coreSymbol || (core.length === 1 ? core[0].symbol : '');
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

      lastEntry = null;
      ui.csvPreview = null;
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
        appState.market.quotes[symbol] = { name: symbol, category: appState.settings.coreSymbol && symbol!==appState.settings.coreSymbol ? 'satellite' : 'core', price, origin: '成交价', quoteDate: getTodayStr() };
      }
      balance.amountUsd = Number((balance.amountUsd - amt).toFixed(2));
      appState.cashBalances = appState.cashBalances.filter(item => item !== balance || item.amountUsd > 0.005);
      if (!appState.settings.coreSymbol && appState.monthlyCycle?.todos?.[0]) appState.monthlyCycle.todos[0].done = true;
      recordHistoryPoint();
      saveState();
      closeModal();
      renderApp();
    });
  });
}

function openEditSpEpsModal() { openQuickQuoteModal(true); }

function openQuickQuoteModal(indexOnly = false) {
  const sp = appState.market.sp500;
  const opened = {current:sp.current, high:sp.high52w};
  const quotes = appState.market.quotes;
  const syms = indexOnly ? [] : collectLedgerSymbols(appState);
  showModal(`${heading('价格与估值指标')}
    <div class="form-grid">${syms.map((sym,i)=>field('price'+i,sym+' 现价 (USD)',quotes[sym]?.price || '')).join('')}
    ${field('qqSpCur','标普 500 现值',sp.current || '')}
    ${field('qqSpHigh','52 周最高点',sp.high52w || '')}
    ${field('qqSpEps','未来 12 个月 EPS（留空用周报估算）',sp.forwardEpsConsensus || '')}</div>
    <p class="muted" id="previewPe"></p>
    <div class="actions"><button class="btn-outline" id="modalCancel">取消</button><button class="btn-primary" id="modalSaveQuote">保存</button></div>`,()=>{
    const preview = () => {
      const current = num('qqSpCur'), high = num('qqSpHigh'), eps = num('qqSpEps');
      const model = planSignal({current,high52w:high,forwardEpsConsensus:eps,epsDate:getTodayStr()});
      get('previewPe').textContent = high && current > high ? '最高点不能低于现值' :
        [model.pe ? '估算远期 PE '+points(model.pe)+'×' : '暂无远期估值', model.signal?.badge || '待补数据'].join(' · ');
    };
    get('modalHost').oninput = preview;
    preview();
    get('modalCancel').onclick = closeModal;
    get('modalSaveQuote').onclick = () => {
      const current = num('qqSpCur'), high = num('qqSpHigh'), eps = num('qqSpEps');
      if (high && current > high || [...get('modalHost').querySelectorAll('input')].some(input=>input.value && Number(input.value)<=0)) return alert('请核对报价和最高点');
      const editIndex = current !== Number(opened.current || 0) || high !== Number(opened.high || 0);
      if (editIndex && !(current > 0 && high >= current)) return alert('请同时填写指数和有效的 52 周高点');
      if (editIndex || eps !== Number(sp.forwardEpsConsensus || 0)) get('indexNotice').hidden = true;
      let changed = false;
      syms.forEach((sym,i)=>{
        const price = num('price'+i);
        if (price > 0 && price !== quotes[sym]?.price) {
          setPrice(sym,price,'手动');
          changed = true;
        }
      });
      if (editIndex) {
        Object.assign(sp,{current,high52w:high,indexDate:getTodayStr(),cached:false,indexSource:'manual',quotedAt:null,updateMode:''});
        watch.live = false;
      }
      if (eps > 0) {
        if (eps !== sp.forwardEpsConsensus || indexOnly) sp.epsDate = getTodayStr();
        sp.forwardEpsConsensus = eps;
      } else {
        delete sp.forwardEpsConsensus;
        delete sp.epsDate;
      }
      if (eps && sp.current) sp.forwardPe = sp.current / eps;
      else delete sp.forwardPe;
      if (changed) {lastEntry=null;recordHistoryPoint();}
      saveState();
      closeModal();
      renderApp();
    };
  });
}

function openEditFlowModal(idx) {
  if (blocked || ui.gistSync.busy || session?.running) return alert('当前正在同步或暂停写入，请稍后再试。');
  const item = appState.capitalFlows?.[idx];
  if (!item) return;
  const curKind = item.type === 'withdrawal' ? 'withdrawal' : item.historical ? 'pastDeposit' : 'deposit';
  const stdAcc = item.account === 'Bank' ? 'Bank' : item.account === 'Schwab' ? 'Schwab' : 'Other';
  const customVal = stdAcc === 'Other' ? (item.account || '') : '';
  const beforeInv = computePortfolioSummary(appState, ui.fxInfo.rate, getTodayStr()).investedUsd;

  showModal(`<form id="editFlowForm" autocomplete="off">
    ${heading('原位更正出入金记录')}
    <small>仅校准该笔出入金流水与累计净投入，不会重复增减当前现金余额。现金如有偏差请在「核对已结算现金」中一并校准。</small>
    <div class="form-grid">
      <label><span class="field-label">记录类型</span><select class="select-field" id="efKind">
        <option value="deposit" ${curKind==='deposit'?'selected':''}>外部入金</option>
        <option value="pastDeposit" ${curKind==='pastDeposit'?'selected':''}>补录历史入金</option>
        <option value="withdrawal" ${curKind==='withdrawal'?'selected':''}>外部出金</option>
      </select></label>
      ${field('efDate','日期',item.date,'date',`required max="${getTodayStr()}"`)}
      <label><span class="field-label">资金账户</span><select class="select-field" id="efAccountSel">
        <option value="Schwab" ${stdAcc==='Schwab'?'selected':''}>券商</option>
        <option value="Bank" ${stdAcc==='Bank'?'selected':''}>银行</option>
        <option value="Other" ${stdAcc==='Other'?'selected':''}>其他账户</option>
      </select></label>
      <label id="efCustomWrap" ${stdAcc==='Other'?'':'hidden'}><span class="field-label">其他账户名称</span>
        <input class="input-field" id="efAccountCustom" type="text" maxlength="24" value="${esc(customVal)}" placeholder="外部券商或账户简称"></label>
      ${field('efAmount','金额 (USD)',Number(item.amountUsd).toFixed(2),'number','required min="0.01" inputmode="decimal"')}
      <div>
        ${field('efFx','当日汇率（人民币 / 美元）',Number(item.fxCnyAtTx || ui.fxInfo.rate).toFixed(4),'number','required min="0.0001" inputmode="decimal"')}
        <div class="fx-assist"><button type="button" class="btn-link" id="btnFetchFlowFx">按日期查公开汇率</button><small id="efFxHint" role="status"></small></div>
      </div>
    </div>
    <p class="muted" id="efPreview" role="status"></p>
    <div class="actions"><button type="button" class="btn-outline" id="modalCancel">取消</button><button type="submit" class="btn-primary">保存更正</button></div>
  </form>`, () => {
    const updatePreview = () => {
      const k = value('efKind'), amt = num('efAmount');
      const oldSigned = (item.type === 'withdrawal' ? -1 : 1) * Number(item.amountUsd);
      const nextSigned = (k === 'withdrawal' ? -1 : 1) * (Number.isFinite(amt) && amt > 0 ? amt : 0);
      const afterInv = beforeInv - oldSigned + nextSigned;
      get('efPreview').textContent = `累计净投入：${formatMoney(beforeInv, 'USD')} → ${formatMoney(afterInv, 'USD')}（当前现金与股数不变）`;
    };
    get('efAccountSel').onchange = () => { get('efCustomWrap').hidden = value('efAccountSel') !== 'Other'; };
    get('btnFetchFlowFx').onclick = async () => {
      const d = value('efDate'), hint = get('efFxHint'), btn = get('btnFetchFlowFx');
      if (!d) return alert('请先选择日期');
      btn.disabled = true; hint.textContent = '查询中…';
      try {
        const res = await fetchHistoricalUsdCny(d);
        get('efFx').value = res.rate.toFixed(4);
        hint.textContent = `已填入 ${res.asOf} 公开汇率`;
      } catch (err) { hint.textContent = err.message || '未能获取汇率'; }
      finally { btn.disabled = false; }
    };
    get('editFlowForm').oninput = updatePreview;
    updatePreview();
    get('modalCancel').onclick = closeModal;
    get('editFlowForm').onsubmit = e => {
      e.preventDefault();
      if (blocked || ui.gistSync.busy || session?.running) return alert('当前无法写入，请稍后重试。');
      const kind = value('efKind'), date = value('efDate'), amt = num('efAmount'), fx = num('efFx');
      const selAcc = value('efAccountSel'), customAcc = get('efAccountCustom').value.trim();
      if (!date || date > getTodayStr() || !Number.isFinite(amt) || amt < 0.01
          || !Number.isSafeInteger(Math.round(amt * 100)) || Math.abs(amt * 100 - Math.round(amt * 100)) > 1e-6
          || !(fx > 0 && Number.isFinite(amt * fx))) {
        return alert('请核对日期、金额（至多两位小数）和有效汇率。');
      }
      if (selAcc === 'Other' && !validAccountName(customAcc)) return alert('请填写有效的自定义账户名称（1–24 个字符）。');
      if (kind !== 'withdrawal' && sameDeposit(date, amt, idx) && !confirm('已有另一笔同日同金额入金，确认仍保存更正？')) return;
      const account = selAcc === 'Other' ? customAcc : selAcc;
      const next = structuredClone(appState);
      const target = next.capitalFlows[idx];
      target.date = date;
      target.account = account;
      target.type = kind === 'withdrawal' ? 'withdrawal' : 'deposit';
      target.amountUsd = Number(amt.toFixed(2));
      target.fxCnyAtTx = fx;
      if (kind === 'pastDeposit') target.historical = true;
      else delete target.historical;
      if (!recomputeSnapshotsInvested(next)) return alert('出入金流水异常，请核对后重试。');
      try { prepareBackup(JSON.stringify(portableLedger(next))); } catch (err) { return alert(err.message); }
      try { storeLedger(next); } catch (_) { return alert('更正未保存，请核对本机存储或其他页面的修改。'); }
      rememberEntry();
      appState = next;
      ui.csvPreview = null;
      closeModal();
      renderApp();
      get('flowReview')?.setAttribute('open', '');
    };
  });
}

function openEditTradeModal(idx) {
  if (blocked || ui.gistSync.busy || session?.running) return alert('当前正在同步或暂停写入，请稍后再试。');
  const item = appState.transactions?.[idx];
  if (!item) return;
  const isSellInit = /sell/i.test(item.action);
  const stdAcc = item.account === 'Schwab' ? 'Schwab' : 'Other';
  const customVal = stdAcc === 'Other' ? (item.account || '') : '';

  showModal(`<form id="editTradeForm" autocomplete="off">
    ${heading('原位更正成交记录')}
    <small>修正该笔成交的日期、账户、代码、股数或单价。不会重复扣减或退回当前现金，请在下方「核对已结算现金」中一并确认余额。</small>
    <div class="form-grid">
      <label><span class="field-label">买卖方向</span><select class="select-field" id="etAction">
        <option value="Buy" ${!isSellInit?'selected':''}>买入</option>
        <option value="Sell" ${isSellInit?'selected':''}>卖出</option>
      </select></label>
      ${field('etDate','成交日期',item.date,'date',`required max="${getTodayStr()}"`)}
      ${field('etSymbol','代码',item.symbol,'text','required maxlength="12"')}
      <label><span class="field-label">交易账户</span><select class="select-field" id="etAccountSel">
        <option value="Schwab" ${stdAcc==='Schwab'?'selected':''}>券商</option>
        <option value="Other" ${stdAcc==='Other'?'selected':''}>其他账户</option>
      </select></label>
      <label id="etCustomWrap" ${stdAcc==='Other'?'':'hidden'}><span class="field-label">其他账户名称</span>
        <input class="input-field" id="etAccountCustom" type="text" maxlength="24" value="${esc(customVal)}" placeholder="外部券商或账户简称"></label>
      ${field('etQty','股数',item.quantity,'number','required min="0.000001" inputmode="decimal"')}
      ${field('etPrice','成交单价 (USD)',item.price,'number','required min="0.0001" inputmode="decimal"')}
      ${field('etFees','费用 (USD)',Number(item.fees) || 0,'number','min="0" inputmode="decimal"')}
      <div>
        ${field('etFx','交易日汇率（人民币 / 美元）',Number(item.fxCnyAtTx || ui.fxInfo.rate).toFixed(4),'number','required min="0.0001" inputmode="decimal"')}
        <div class="fx-assist"><button type="button" class="btn-link" id="btnFetchTradeFx">按日期查公开汇率</button><small id="etFxHint" role="status"></small></div>
      </div>
    </div>
    <p class="muted" id="etPreview" role="status"></p>
    <div class="actions"><button type="button" class="btn-outline" id="modalCancel">取消</button><button type="submit" class="btn-primary">保存更正</button></div>
  </form>`, () => {
    get('etSymbol').autocapitalize = 'characters';
    get('etSymbol').spellcheck = false;
    const updatePreview = () => {
      const sell = value('etAction') === 'Sell';
      const q = num('etQty'), p = num('etPrice'), f = num('etFees') || 0;
      const total = q > 0 && p > 0 ? (sell ? q * p - f : q * p + f) : 0;
      get('etPreview').textContent = `核算成交额：${formatMoney(total, 'USD')}（当前现金余额不变）`;
    };
    get('etAccountSel').onchange = () => { get('etCustomWrap').hidden = value('etAccountSel') !== 'Other'; };
    get('btnFetchTradeFx').onclick = async () => {
      const d = value('etDate'), hint = get('etFxHint'), btn = get('btnFetchTradeFx');
      if (!d) return alert('请先选择成交日期');
      btn.disabled = true; hint.textContent = '查询中…';
      try {
        const res = await fetchHistoricalUsdCny(d);
        get('etFx').value = res.rate.toFixed(4);
        hint.textContent = `已填入 ${res.asOf} 公开汇率`;
      } catch (err) { hint.textContent = err.message || '未能获取汇率'; }
      finally { btn.disabled = false; }
    };
    get('editTradeForm').oninput = updatePreview;
    updatePreview();
    get('modalCancel').onclick = closeModal;
    get('editTradeForm').onsubmit = e => {
      e.preventDefault();
      if (blocked || ui.gistSync.busy || session?.running) return alert('当前无法写入，请稍后重试。');
      const sell = value('etAction') === 'Sell', date = value('etDate');
      const sym = value('etSymbol').toUpperCase(), qty = num('etQty'), price = num('etPrice');
      const fees = Number(value('etFees') || 0), fx = num('etFx');
      const selAcc = value('etAccountSel'), customAcc = get('etAccountCustom').value.trim();
      if (!date || date > getTodayStr() || !validSymbol(sym) || !(qty > 0 && Number.isFinite(qty))
          || !(price > 0 && Number.isFinite(price)) || !(fees >= 0 && Number.isFinite(fees))
          || !(fx > 0 && Number.isFinite(fx)) || (sell && qty * price <= fees)) {
        return alert('请核对日期、代码、股数、单价、费用及汇率。');
      }
      if (selAcc === 'Other' && !validAccountName(customAcc)) return alert('请填写有效的自定义账户名称（1–24 个字符）。');
      const account = selAcc === 'Other' ? customAcc : 'Schwab';
      const next = structuredClone(appState);
      const target = next.transactions[idx];
      const oldSym = target.symbol;
      const gross = sell ? qty * price - fees : qty * price + fees;
      target.date = date;
      target.action = sell ? 'Sell' : 'Buy';
      target.symbol = sym;
      if (sym !== oldSym || !target.description || target.description === oldSym) target.description = sym;
      target.account = account;
      target.quantity = Number(qty.toFixed(6));
      target.price = price;
      target.fees = Number(fees.toFixed(2));
      target.amount = Number((sell ? gross : -gross).toFixed(2));
      target.fxCnyAtTx = fx;
      if (!validTradeSequence(next.transactions)) {
        return alert('更正后该标的在卖出日的持仓数量不足，请核对成交日期与股数。');
      }
      if (target.reserveAllocation != null && !validReserve(target, target.reserveAllocation)) {
        return alert('该笔成交带有额外加仓标记，新日期或金额与原标记冲突，请先在「标记已成交的核心加仓」中调整标记。');
      }
      if (sym === oldSym && next.market.quotes[sym]?.origin === '成交价' && !next.priceEdits?.[sym]) {
        next.market.quotes[sym].price = price;
        next.market.quotes[sym].quoteDate = date;
      }
      recordHistoryPoint(next);
      try { prepareBackup(JSON.stringify(portableLedger(next))); } catch (err) { return alert(err.message); }
      try { storeLedger(next); } catch (_) { return alert('更正未保存，请核对本机存储或其他页面的修改。'); }
      rememberEntry();
      appState = next;
      ui.csvPreview = null;
      closeModal();
      renderApp();
      get('tradeReview')?.setAttribute('open', '');
      if (ui.liveHoldingsQuotes && sym !== oldSym) runLiveSync(false);
    };
  });
}

function openCalibrateCashModal(accountKey) {
  if (blocked || ui.gistSync.busy || session?.running) return alert('当前正在同步或暂停写入，请稍后再试。');
  const key = accountKey || 'Schwab';
  const matchRow = c => c.status === 'settled' && (key === 'Schwab' ? ['Schwab', 'Demo Broker'].includes(c.account) : c.account === key);
  const currentUsd = appState.cashBalances.filter(matchRow).reduce((n, c) => n + Number(c.amountUsd), 0);
  const labelText = accountLabel(key);

  showModal(`<form id="calibrateCashForm" autocomplete="off">
    ${heading('校准已结算现金 · ' + labelText)}
    <small>按账户账单上的实际已结算可用美元校准快照。仅更新现金余额，不新增出入金流水，不改变累计净投入与在途资金。</small>
    <div class="form-grid">
      ${field('ccAmount','实际已结算可用现金 (USD)',currentUsd.toFixed(2),'number','required min="0" inputmode="decimal"')}
    </div>
    <p class="muted" id="ccPreview" role="status"></p>
    <div class="actions"><button type="button" class="btn-outline" id="modalCancel">取消</button><button type="submit" class="btn-primary">确认校准</button></div>
  </form>`, () => {
    const updatePreview = () => {
      const nextVal = Math.max(0, num('ccAmount') || 0);
      get('ccPreview').textContent = `${key === 'Schwab' ? '券商' : key === 'Bank' ? '银行' : key}已结算现金：${formatMoney(currentUsd, 'USD')} → ${formatMoney(nextVal, 'USD')}（净投入不变）`;
    };
    get('calibrateCashForm').oninput = updatePreview;
    updatePreview();
    get('modalCancel').onclick = closeModal;
    get('calibrateCashForm').onsubmit = e => {
      e.preventDefault();
      if (blocked || ui.gistSync.busy || session?.running) return alert('当前无法写入，请稍后重试。');
      const amt = Number(value('ccAmount'));
      if (!Number.isFinite(amt) || amt < 0 || !Number.isSafeInteger(Math.round(amt * 100)) || Math.abs(amt * 100 - Math.round(amt * 100)) > 1e-6) {
        return alert('请填写有效的非负美元金额，最多两位小数。');
      }
      const next = structuredClone(appState);
      const existing = next.cashBalances.find(matchRow);
      const keepId = existing?.id || (key === 'Schwab' ? 'cash-schwab-settled' : key === 'Bank' ? 'cash-bank-settled' : 'cash-' + crypto.randomUUID());
      next.cashBalances = next.cashBalances.filter(c => !matchRow(c));
      if (amt > 0.004) {
        next.cashBalances.unshift({
          id: keepId,
          account: key === 'Schwab' ? 'Schwab' : key,
          status: 'settled',
          label: '已结算现金',
          amountUsd: Number(amt.toFixed(2))
        });
      }
      recordHistoryPoint(next);
      try { prepareBackup(JSON.stringify(portableLedger(next))); } catch (err) { return alert(err.message); }
      try { storeLedger(next); } catch (_) { return alert('校准未保存，请核对本机存储或其他页面的修改。'); }
      rememberEntry();
      appState = next;
      ui.csvPreview = null;
      closeModal();
      renderApp();
      get('cashReview')?.setAttribute('open', '');
    };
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
        <label class="field-label">标的（短债可填 T-BILL）</label>
        <input type="text" class="input-field num" id="mdSym" value="" />
      </div>
      <div>
        <label class="field-label">税前金额 (USD)</label>
        <input type="number" step="0.01" class="input-field num" id="mdGross" value="" />
      </div>
      <div>
        <label class="field-label">预扣税 (USD, T-bill填0)</label>
        <input type="number" step="0.01" class="input-field num" id="mdTax" value="" />
      </div>
    </div>
    <label class="split line"><span>同时增加券商现金<small>现金快照已包含这笔钱时取消勾选</small></span><input type="checkbox" id="mdCash" checked></label>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn-outline" id="modalCancel">取消</button>
      <button type="button" class="btn-primary" id="modalSaveDiv">保存记录</button>
    </div>
  `, () => {
    document.getElementById('modalCancel').addEventListener('click', closeModal);
    document.getElementById('modalSaveDiv').addEventListener('click', () => {
      const date = document.getElementById('mdDate').value || getTodayStr();
      const sym = document.getElementById('mdSym').value.trim().toUpperCase();
      const gross = Math.max(0, Number(document.getElementById('mdGross').value) || 0);
      const tax = Math.max(0, Number(document.getElementById('mdTax').value) || 0);
      if (!validSymbol(sym) || !gross || tax > gross) return alert('请检查标的和金额');
      rememberEntry();
      ui.csvPreview = null;
      appState.dividends.push({
        id: `manual-div-${Date.now()}`,
        date,
        symbol: sym,
        sourceType: sym.includes('BILL') ? 'tbill' : (appState.settings.categories?.[sym] === 'core' ? 'core' : 'stock'),
        grossUsd: gross,
        withholdingUsd: tax,
        netUsd: Math.max(0, gross - tax)
      });
      if (get('mdCash').checked && gross > tax) {
        appState.cashBalances.push({ id: `cash-div-${Date.now()}`, account: 'Schwab', status: 'settled', amountUsd: Number((gross - tax).toFixed(2)), label: '股息到账' });
        recordHistoryPoint();
      }
      saveState();
      closeModal();
      renderApp();
    });
  });
}

/* ==========================================================================
   启动初始化
   ========================================================================== */
async function prepareOffline() {
  const status = get('offlineStatus');
  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    status.textContent='此浏览器需联网启动';
    return;
  }
  const refreshStatus=()=>{
    status.textContent = navigator.onLine ? '已备好离线页面' : '离线 · 使用本机账本';
  };
  try {
    await navigator.serviceWorker.register('./market-fx.js?offline=20261222-5',{type:'module',scope:'./',updateViaCache:'none'});
    await navigator.serviceWorker.ready;
    refreshStatus();
    window.addEventListener('offline',refreshStatus);
    window.addEventListener('online',refreshStatus);
  } catch (_) {
    status.textContent=navigator.serviceWorker.controller ? '使用已缓存页面' : '离线页面未就绪';
  }
}

async function bootstrap() {
  loadPrefs();
  loadWatch();
  await loadInitialState();
  window.addEventListener('pagehide',()=>lockSession());
  window.addEventListener('pageshow',event=>{
    if (!event.persisted || !trustId()) return;
    if (localStorage.getItem(STORAGE_STATE_KEY)!==storedVersion) {
      blocked=true;
      return lockSession('其他页面已更新账本，请刷新后核对');
    }
    restoreTrust();
  });
  window.addEventListener('online',()=>{queueSession(700);refreshMacro(true);});
  window.addEventListener('focus',()=>queueSession(900));
  document.addEventListener('input',e=>{
    if (e.target.closest('#mainView') && !e.target.closest('#syncPanel')) draftField=e.target;
  });
  document.addEventListener('visibilitychange',()=>{
    if (!document.hidden) queueSession(900);
    else clearTimeout(autoTimer);
  });
  setInterval(()=>queueSession(400),120000);
  window.addEventListener('storage',e=>{
    if ((e.key===TRUST_MARKER || e.key===null) && (session || trustBusy)) lockSession('设备信任已变化，请重新核对');
    if (session && e.key==='longview_gist_sync_v1') lockSession('其他页面修改了同步配置，请重新解锁');
    if ((e.key!==STORAGE_STATE_KEY && e.key!==null) || e.storageArea!==localStorage) return;
    if (localStorage.getItem(STORAGE_STATE_KEY)===storedVersion) return;
    blocked=true;
    if (session) lockSession();
    notice('其他页面已更新本机账本，当前页已暂停写入。请先保留未保存的内容，再刷新核对。');
    if (pendingChoice) pendingChoice();
    updatePending();
  });
  prepareOffline();

  document.addEventListener('toggle',e=>{
    if (!e.target.isConnected) return;
    if (e.target.id==='distributionInfo') ui.divOpen=e.target.open;
    if (e.target.id==='planSources') ui.sourcesOpen=e.target.open;
    if (e.target.id==='planEstimate') watch.estimateOpen=e.target.open;
  },true);
  get('syncSummary').onclick=()=>{
    if (ui.tab!=='import') navigate('import');
    get('syncPanel')?.scrollIntoView({block:'start'});
  };
  document.addEventListener('click', e=>{
    if (e.target.closest('[data-quick]')) return quickEntry();
    if (e.target.closest('#refreshMacro')) return refreshMacro(true);
    if (e.target.closest('[data-refresh-info]')) return runLiveSync(true);
    const filter=e.target.closest('[data-events]');
    if (filter) {
      ui.events=filter.dataset.events;
      document.querySelectorAll('[data-events]').forEach(b=>b.setAttribute('aria-pressed',String(b===filter)));
      document.querySelectorAll('[data-event-list]').forEach(el=>el.hidden=el.dataset.eventList!==ui.events);
      return;
    }
    if (e.target.closest('[data-phase]')) return phaseSetup();
    if (e.target.closest('[data-round]')) return openRound();
    if (e.target.closest('#lightExpand')) {
      watch.open = !watch.open;
      return paintSignal();
    }
    if (e.target.closest('#desktopLights')) return toggleDesktopLights();
    if (e.target.closest('#btnEditSpEps')) return openEditSpEpsModal();
    if (e.target.closest('#dismissIndex')) { get('indexNotice').hidden = true; return; }
    if (e.target.closest('[data-undo]')) return undoEntry();
    const editFlow = e.target.closest('[data-edit-flow]');
    if (editFlow) return openEditFlowModal(Number(editFlow.dataset.editFlow));
    const editTx = e.target.closest('[data-edit-tx]');
    if (editTx) return openEditTradeModal(Number(editTx.dataset.editTx));
    const calCash = e.target.closest('[data-calibrate-cash]');
    if (calCash) return openCalibrateCashModal(calCash.dataset.calibrateCash);
    if (e.target.closest('[data-jump-trades]')) {
      navigate('import');
      get('tradeReview')?.setAttribute('open', '');
      get('tradeReview')?.scrollIntoView({ block: 'start' });
      return;
    }
    const target = e.target.closest('[data-go],[data-open-sym]');
    if (target) navigate(target.dataset.go || 'detail',target.dataset.openSym);
  });
  document.addEventListener('change',e=>{
    if (e.target.id === 'closeOnly') {
      watch.closeOnly=e.target.checked;
      get('indexNotice').hidden=true;
      savePrefs();
      paintSignal();
    }
    if (e.target.id === 'nearPct') {
      watch.near = Number(e.target.value);
      if (get('indexNotice').dataset.kind === 'near') get('indexNotice').hidden = true;
      savePrefs();
      e.target.blur();
      paintSignal();
    }
  });
  document.addEventListener('keydown',e=>{ if(e.key==='Escape') closeModal(); });
  get('btnMask').onclick=()=>{
    const masked = !get('workspace').hidden;
    if (masked) lockSession();
    get('workspace').hidden = masked;
    get('privacyCover').hidden = !masked;
    get('btnMask').textContent = masked?'显示':'遮挡';
    get('btnMask').setAttribute('aria-pressed',String(masked));
    closeModal();
  };
  // 顶栏全局事件绑定
  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      navigate(btn.dataset.tab);
    });
  });

  document.querySelectorAll('[data-curr]').forEach(btn => {
    btn.addEventListener('click', () => {
      ui.currency = btn.dataset.curr;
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

  restoreTrust();
  // 首次打开：并行拉取实时美股行情 + 当日汇率
  await runLiveSync(false);

  // 保持持仓和汇率原有频率。其余分钟只刷新公共指数。
  let minute = 0;
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    refreshMacro();
    if (++minute % 5 || document.activeElement?.matches('#gistTokenInput, #gistPassphraseInput, #gistIdInput')) pollIndex();
    else runLiveSync(false);
  }, 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {refreshMacro();runLiveSync(false);}
  });
}

let liveSyncInFlight = false;
async function runLiveSync(forceFx) {
  if (liveSyncInFlight || !appState || ui.gistSync.busy || session?.running) return;
  if (!forceFx && document.activeElement?.matches('#gistTokenInput, #gistPassphraseInput, #gistIdInput')) return;
  liveSyncInFlight = true;
  const ledgerAtStart = appState;
  const includeHoldings = ui.liveHoldingsQuotes;
  let retryWithCurrentState = false;
  let targetSymbols = [];
  if (ui.liveHoldingsQuotes && !blocked) {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_STATE_KEY));
      const local = new Set(collectLedgerSymbols(saved));
      targetSymbols = collectLedgerSymbols(appState).filter(sym => local.has(sym));
    } catch (_) { /* 仅发送已存入本机账本的持仓代码 */ }
  }
  ui.liveSync = { ...ui.liveSync, status: 'loading', includesHoldings: targetSymbols.length > 0 };
  renderApp('refresh');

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
    ui.fxInfo = fxData.source==='本地基准快照' && ledgerFx() || fxData;
    watch.live = false;
    if (live.sp500 || Object.keys(live.quotes || {}).length) {
      const changed = applyLiveMarketToState(appState, { ...live, ok: live.ok && targetSymbols.length > 0 });
      watch.live = !!live.sp500 && !live.fromCache && !live.missing?.includes('标普 500') &&
        live.sp500.quotedAt === appState.market.sp500.quotedAt;
      trackLight();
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
    watch.live = false;
    ui.liveSync = { status: 'error', includesHoldings: targetSymbols.length > 0 };
  } finally {
    liveSyncInFlight = false;
    if (!watch.live) get('indexNotice').hidden = true;
    renderApp('refresh');
    if (retryWithCurrentState) runLiveSync(false);
  }
}

bootstrap();
