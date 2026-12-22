/* ==========================================================================
   长线手记 · 金融核心算法 (严格落实《设计规范 v1》第 3、4、7 节)
   - XIRR：牛顿法求解 + 二分法兜底
   - 移动加权平均成本 (Moving Weighted Average Cost)
   - USD / CNY 双口径折算：市值用最新汇率，成本用入金当日锁定历史汇率，拆分资产贡献与汇率贡献
   - 不对称五色红绿灯判定引擎 & 穿透敞口计算
   ========================================================================== */

const MINUS = '\u2212'; // 规范第 3 节：负号统一用 U+2212 (−)

export function formatMoney(amount, currency = 'USD', showSign = false) {
  if (amount === null || amount === undefined || Number.isNaN(amount)) return '—';
  const sign = amount < -0.0001 ? MINUS : (showSign && amount > 0.0001 ? '+' : '');
  const absVal = Math.abs(amount);
  const symbol = currency === 'CNY' ? '¥' : '$';
  const formatted = absVal.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  return `${sign}${symbol}${formatted}`;
}

export function formatPct(pctValue, digits = 1, showPlus = true) {
  if (pctValue === null || pctValue === undefined || Number.isNaN(pctValue)) return '—';
  const sign = pctValue < -0.0001 ? MINUS : (showPlus && pctValue > 0.0001 ? '+' : '');
  return `${sign}${Math.abs(pctValue).toFixed(digits)}%`;
}

export function formatQty(qty) {
  if (qty === null || qty === undefined || Number.isNaN(qty)) return '—';
  const isInt = Math.abs(qty - Math.round(qty)) < 1e-6;
  return isInt ? String(Math.round(qty)) : qty.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * XIRR 求解器：cashflows = [{ date: 'YYYY-MM-DD', amount: Number }]
 * 入金为负 (-)，出金与今日期末总市值为正 (+)
 */
export function computeXirr(cashflows) {
  if (!Array.isArray(cashflows) || cashflows.length < 2) return null;
  const parsed = cashflows
    .map(cf => ({ t: new Date(cf.date + 'T00:00:00Z').getTime(), v: Number(cf.amount) }))
    .filter(cf => !Number.isNaN(cf.t) && !Number.isNaN(cf.v) && Math.abs(cf.v) > 1e-8)
    .sort((a, b) => a.t - b.t);

  if (parsed.length < 2) return null;
  const hasPos = parsed.some(c => c.v > 0);
  const hasNeg = parsed.some(c => c.v < 0);
  if (!hasPos || !hasNeg) return null;

  const t0 = parsed[0].t;
  const spanDays = (parsed[parsed.length - 1].t - t0) / 86400000;
  if (spanDays < 1) return null;

  const years = parsed.map(c => (c.t - t0) / (365.0 * 86400000));

  const npv = (rate) => {
    if (rate <= -0.9999) return Infinity;
    let sum = 0;
    for (let i = 0; i < parsed.length; i++) {
      sum += parsed[i].v / Math.pow(1 + rate, years[i]);
    }
    return sum;
  };

  const dNpv = (rate) => {
    let sum = 0;
    for (let i = 0; i < parsed.length; i++) {
      if (years[i] === 0) continue;
      sum -= (years[i] * parsed[i].v) / Math.pow(1 + rate, years[i] + 1);
    }
    return sum;
  };

  // 1. 牛顿法迭代
  let guess = 0.08;
  for (let iter = 0; iter < 50; iter++) {
    const f = npv(guess);
    if (Math.abs(f) < 1e-7) return { ratePct: guess * 100, spanDays };
    const df = dNpv(guess);
    if (Math.abs(df) < 1e-10) break;
    const next = guess - f / df;
    if (next <= -0.99 || next > 50 || Number.isNaN(next)) break;
    if (Math.abs(next - guess) < 1e-7) return { ratePct: next * 100, spanDays };
    guess = next;
  }

  // 2. 二分法兜底 [-0.95, 10.0]
  let lo = -0.95;
  let hi = 10.0;
  let fLo = npv(lo);
  let fHi = npv(hi);
  if (fLo * fHi > 0) return null;

  for (let iter = 0; iter < 80; iter++) {
    const mid = (lo + hi) / 2;
    const fMid = npv(mid);
    if (Math.abs(fMid) < 1e-7 || (hi - lo) < 1e-7) {
      return { ratePct: mid * 100, spanDays };
    }
    if (fLo * fMid <= 0) {
      hi = mid;
      fHi = fMid;
    } else {
      lo = mid;
      fLo = fMid;
    }
  }
  return null;
}

/**
 * 按移动加权平均法聚合交易记录，计算当前持仓股数与加权均价
 */
export function deriveHoldings(state) {
  const quotes = state.market?.quotes || {};
  const map = new Map();

  const sortedTxs = [...(state.transactions || [])].sort((a, b) => a.date.localeCompare(b.date));

  for (const tx of sortedTxs) {
    if (!tx.symbol) continue;
    const sym = tx.symbol.toUpperCase();
    if (!map.has(sym)) {
      map.set(sym, {
        symbol: sym,
        account: tx.account || 'Schwab',
        quantity: 0,
        totalCostUsd: 0,
        avgCostUsd: 0,
        realizedGainUsd: 0,
        buys: []
      });
    }
    const item = map.get(sym);
    if (tx.account) item.account = tx.account;

    const act = (tx.action || '').toLowerCase();
    const qty = Math.abs(Number(tx.quantity) || 0);
    const price = Math.abs(Number(tx.price) || 0);
    const fees = Math.abs(Number(tx.fees) || 0);

    if (act.includes('buy') || act.includes('reinvest')) {
      const costAdded = qty * price + fees;
      item.quantity += qty;
      item.totalCostUsd += costAdded;
      item.avgCostUsd = item.quantity > 0 ? item.totalCostUsd / item.quantity : 0;
      item.buys.push({
        date: tx.date,
        quantity: qty,
        price,
        amountUsd: costAdded,
        avgAfter: item.avgCostUsd
      });
    } else if (act.includes('sell')) {
      if (item.quantity > 0 && qty > 0) {
        const sellQty = Math.min(qty, item.quantity);
        const costRemoved = sellQty * item.avgCostUsd;
        const proceeds = sellQty * price - fees;
        item.realizedGainUsd += proceeds - costRemoved;
        item.quantity -= sellQty;
        item.totalCostUsd = Math.max(0, item.totalCostUsd - costRemoved);
        item.avgCostUsd = item.quantity > 1e-8 ? item.totalCostUsd / item.quantity : 0;
      }
    }
  }

  const holdings = [];
  for (const [sym, h] of map.entries()) {
    const q = quotes[sym] || { name: sym, category: 'satellite', price: h.avgCostUsd };
    const quoted = Number(quotes[sym]?.price) > 0;
    const currentPrice = quoted ? Number(q.price) : h.avgCostUsd;
    const marketValueUsd = h.quantity * currentPrice;
    const unrealizedUsd = h.quantity > 0 ? marketValueUsd - h.totalCostUsd : 0;
    const returnPct = h.totalCostUsd > 0 ? (unrealizedUsd / h.totalCostUsd) * 100 : null;

    holdings.push({
      ...h,
      name: q.name || sym,
      category: sym === state.settings?.coreSymbol ? 'core' : state.settings?.categories?.[sym] || q.category || 'satellite',
      quoted,
      currentPrice,
      dayChangePct: q.dayChangePct ?? null,
      premarketPrice: q.premarketPrice ?? null,
      postmarketPrice: q.postmarketPrice ?? null,
      marketValueUsd,
      unrealizedUsd,
      returnPct,
      sentinelAddBelow: q.sentinelAddBelow ?? null,
      sentinelTrimAbove: q.sentinelTrimAbove ?? null
    });
  }

  return holdings.sort((a, b) => b.marketValueUsd - a.marketValueUsd);
}

// BRK/B、BRK.B、BRK-B 是同一只股票的不同写法
export const symbolKey = sym => String(sym || '').trim().toUpperCase().replace(/[/-]/g, '.');

/**
 * 用嘉信 Positions 快照核对账本股数，只返回不一致的标的。
 * check: { date, quantities: { 代码: 股数 }, skipped: [未核对的代码] }
 */
export function reconcilePositions(state, check) {
  if (!check) return [];
  const isBroker = tx => ['Schwab', 'Demo Broker'].includes(tx.account || 'Schwab');
  const sumQty = txs => {
    const map = new Map();
    for (const h of deriveHoldings({ transactions: txs })) {
      const key = symbolKey(h.symbol);
      map.set(key, (map.get(key) || 0) + h.quantity);
    }
    return map;
  };
  const txs = state.transactions || [];
  const broker = txs.filter(isBroker);
  const now = sumQty(broker);
  const asOf = sumQty(broker.filter(tx => tx.date <= check.date));
  const elsewhere = sumQty(txs.filter(tx => !isBroker(tx)));
  const names = new Map(broker.map(tx => [symbolKey(tx.symbol), String(tx.symbol || '').toUpperCase()]));
  const statement = new Map();
  for (const [sym, qty] of Object.entries(check.quantities)) {
    statement.set(symbolKey(sym), qty);
    names.set(symbolKey(sym), sym);
  }
  const skipped = new Set((check.skipped || []).map(symbolKey));
  const same = (a, b) => Math.abs(a - b) < 0.001;

  const rows = [];
  for (const key of new Set([...statement.keys(), ...asOf.keys()])) {
    if (!key || skipped.has(key)) continue;
    const statementQty = statement.get(key) || 0;
    const ledgerQty = asOf.get(key) || 0;
    // 手动记账用的是本地日期，可能比美东日期晚一天，所以当前股数对得上也算一致。
    if (same(statementQty, ledgerQty) || same(statementQty, now.get(key) || 0)) continue;
    const ratio = ledgerQty > 0 ? statementQty / ledgerQty : 0;
    rows.push({
      symbol: names.get(key),
      statementQty,
      ledgerQty,
      diff: statementQty - ledgerQty,
      otherQty: elsewhere.get(key) || 0,
      splitRatio: ratio >= 2 && Math.abs(ratio - Math.round(ratio)) < 1e-4 ? Math.round(ratio) : null
    });
  }
  return rows.sort((a, b) => a.symbol.localeCompare(b.symbol));
}

/**
 * 汇总组合总市值、累计净投入、USD/CNY 双口径回报与三格配置占比
 */
export function computePortfolioSummary(state, latestFxCny, todayStr) {
  const fx = Number(latestFxCny) || state.market?.fxUsdCnyFallback || 7.20;
  const holdings = deriveHoldings(state);

  // 现金与 T-bill 价值
  const cashList = state.cashBalances || [];
  const totalCashUsd = cashList.reduce((acc, c) => acc + (Number(c.amountUsd) || 0), 0);
  const inTransitUsd = cashList
    .filter(c => c.status === 'in_transit')
    .reduce((acc, c) => acc + (Number(c.amountUsd) || 0), 0);

  const tbills = (state.tbills || []).filter(tb=>!tb.redemption).map(tb => {
    const expMs = new Date(tb.maturityDate + 'T00:00:00Z').getTime();
    const nowMs = new Date(todayStr + 'T00:00:00Z').getTime();
    const daysLeft = Math.max(0, Math.round((expMs - nowMs) / 86400000));
    const yld = (Number(tb.yieldPct) || 0) / 100;
    const face = Number(tb.faceValueUsd) || 0;
    const presentVal = face / (1 + yld * (daysLeft / 365));
    return { ...tb, daysLeft, presentValUsd: presentVal };
  });

  const tbillValueUsd = tbills.reduce((acc, t) => acc + t.presentValUsd, 0);

  let coreUsd = 0;
  let satelliteUsd = 0;
  let cashEtfUsd = 0;

  for (const h of holdings) {
    if (h.category === 'core') coreUsd += h.marketValueUsd;
    else if (h.category === 'cash') cashEtfUsd += h.marketValueUsd;
    else satelliteUsd += h.marketValueUsd;
  }

  const defenseUsd = totalCashUsd + tbillValueUsd + cashEtfUsd;
  const totalValueUsd = coreUsd + satelliteUsd + defenseUsd;

  // 累计净投入（按入金流水计算，T-bill 转买核心指数 ETF 不算新投入）
  const flows = state.capitalFlows || [];
  let investedUsd = 0;
  let investedCnyHistorical = 0;

  for (const f of flows) {
    const sign = f.type === 'withdrawal' ? -1 : 1;
    const usd = (Number(f.amountUsd) || 0) * sign;
    const rate = Number(f.fxCnyAtTx) || fx;
    investedUsd += usd;
    investedCnyHistorical += usd * rate;
  }

  const totalReturnUsd = totalValueUsd - investedUsd;
  const totalReturnPctUsd = investedUsd > 0 ? (totalReturnUsd / investedUsd) * 100 : 0;

  // CNY 口径：市值用最新汇率，投入成本用交易当天汇率
  const totalValueCny = totalValueUsd * fx;
  const totalReturnCny = totalValueCny - investedCnyHistorical;
  const totalReturnPctCny = investedCnyHistorical > 0 ? (totalReturnCny / investedCnyHistorical) * 100 : 0;

  // 拆分：资产贡献 + 汇率贡献 = CNY 总回报%
  const assetContribPct = totalReturnPctUsd;
  const fxContribPct = totalReturnPctCny - assetContribPct;

  // XIRR 计算（分别按 USD 现金流与 CNY 现金流求解）
  const xirrFlowsUsd = flows.map(f => ({
    date: f.date,
    amount: (f.type === 'withdrawal' ? 1 : -1) * (Number(f.amountUsd) || 0)
  }));
  xirrFlowsUsd.push({ date: todayStr, amount: totalValueUsd });

  const xirrFlowsCny = flows.map(f => ({
    date: f.date,
    amount: (f.type === 'withdrawal' ? 1 : -1) * (Number(f.amountUsd) || 0) * (Number(f.fxCnyAtTx) || fx)
  }));
  xirrFlowsCny.push({ date: todayStr, amount: totalValueCny });

  const xirrUsd = computeXirr(xirrFlowsUsd);
  const xirrCny = computeXirr(xirrFlowsCny);

  // 定投第 N 个月
  const firstDate = flows.length > 0
    ? [...flows].sort((a, b) => a.date.localeCompare(b.date))[0].date
    : todayStr;
  const d0 = new Date(firstDate + 'T00:00:00Z');
  const dNow = new Date(todayStr + 'T00:00:00Z');
  const monthNumber = Math.max(1, (dNow.getUTCFullYear() - d0.getUTCFullYear()) * 12 + (dNow.getUTCMonth() - d0.getUTCMonth()) + 1);

  // 配置占比与偏离
  const targets = state.settings?.targets || { core: 80, satellite: 10, cash: 10 };
  const warnThresh = Number(state.settings?.deviationWarnPct) || 5;

  const pct = (v) => (totalValueUsd > 0 ? (v / totalValueUsd) * 100 : 0);
  const allocations = [
    {
      key: 'core',
      label: '核心资产',
      valueUsd: coreUsd,
      projectedUsdAfterAch: coreUsd + inTransitUsd,
      actualPct: pct(coreUsd),
      projectedPctAfterAch: pct(coreUsd + inTransitUsd),
      targetPct: targets.core,
      diffPct: pct(coreUsd) - targets.core
    },
    {
      key: 'satellite',
      label: '卫星资产',
      valueUsd: satelliteUsd,
      actualPct: pct(satelliteUsd),
      targetPct: targets.satellite,
      diffPct: pct(satelliteUsd) - targets.satellite
    },
    {
      key: 'cash',
      label: '防守与现金',
      valueUsd: defenseUsd,
      settledDefenseUsd: defenseUsd - inTransitUsd,
      actualPct: pct(defenseUsd),
      settledPctAfterAch: pct(defenseUsd - inTransitUsd),
      targetPct: targets.cash,
      diffPct: pct(defenseUsd) - targets.cash
    }
  ].map(a => ({
    ...a,
    isWarn: Math.abs(a.diffPct) > warnThresh
  }));

  // 穿透核心指数后的卫星个股总敞口
  const coreSatWeight = (Number(state.settings?.coreSatWeightPct) || 0) / 100;
  const focus = state.settings?.focusSymbol || holdings.find(h => h.category === 'satellite' && h.quantity > 0)?.symbol;
  const satDirectUsd = holdings.find(h => h.symbol === focus)?.marketValueUsd || 0;
  const satViaCoreUsd = coreUsd * coreSatWeight;
  const satViaCoreAfterAchUsd = (coreUsd + inTransitUsd) * coreSatWeight;
  const lookThroughSatPct = totalValueUsd > 0 ? ((satDirectUsd + satViaCoreUsd) / totalValueUsd) * 100 : 0;
  const lookThroughAfterAchPct = totalValueUsd > 0 ? ((satDirectUsd + satViaCoreAfterAchUsd) / totalValueUsd) * 100 : 0;

  return {
    fx,
    holdings,
    tbills,
    cashEtfUsd,
    tbillValueUsd,
    totalCashUsd,
    inTransitUsd,
    coreUsd,
    satelliteUsd,
    defenseUsd,
    totalValueUsd,
    investedUsd,
    totalReturnUsd,
    totalReturnPctUsd,
    totalValueCny,
    investedCnyHistorical,
    totalReturnCny,
    totalReturnPctCny,
    assetContribPct,
    fxContribPct,
    xirrUsd,
    xirrCny,
    monthNumber,
    allocations,
    focus, satDirectUsd,
    lookThroughSatPct,
    lookThroughAfterAchPct
  };
}

/**
 * 标普 500 不对称五色红绿灯判定引擎
 * 往下看距 52 周高点跌幅 (-10% / -20%)；往上看远期 P/E (24x / 26x)
 */
// 标普估值只使用公开指数点数和报告倍数。报告未公布精确 EPS，反推值仅用于估算。
// https://advantage.factset.com/hubfs/Website/Resources%20Section/Research%20Desk/Earnings%20Insight/EarningsInsight_121826A.pdf (p.16)
// 此处仅为兜底。定时任务把最新一期写进 index.html，页面读取后由 setReport 换上。
let REPORT = { date: '2026-12-18', close: 7196.6, multiple: 16.9 };
const DAY = 86400000;

export function validReport(r) {
  return !!r && /^\d{4}-\d\d-\d\d$/.test(r.date) && Number.isFinite(Date.parse(r.date)) &&
    Number.isFinite(r.close) && r.close > 0 && Number.isFinite(r.multiple) && r.multiple >= 8 && r.multiple <= 45;
}
export function setReport(r) {
  if (!validReport(r) || r.date < REPORT.date) return false;
  REPORT = { date: r.date, close: r.close, multiple: r.multiple };
  return true;
}

export function signalBasis(sp, today) {
  const manual = Number(sp.forwardEpsConsensus);
  const hasManual = Number.isFinite(manual) && manual > 0;
  const date = hasManual ? sp.epsDate : REPORT.date;
  const age = (Date.parse(today) - Date.parse(date)) / DAY;
  const valid = hasManual ? (!date || (age >= 0 && age <= 90)) : age >= 0 && age <= 14;
  const aged = !hasManual && age > 14 && age <= 120;
  return {
    manual: hasManual, date, valid, aged,
    eps: valid || aged ? (hasManual ? manual : REPORT.close / REPORT.multiple) : null
  };
}

// 周报过期后不直接熄灯。EPS 上下各浮动 15% 仍是同一灯色才沿用，否则按缺少估值处理。
const EPS_BAND = 0.15;
function settleBasis(basis, current, high, rules) {
  if (!basis.aged || basis.valid) return basis;
  const code = eps => evaluateTrafficLight({ current, high52w: high, forwardEpsConsensus: eps }, rules)?.code;
  const mid = code(basis.eps);
  const steady = !!mid && [1 - EPS_BAND, 1 + EPS_BAND].every(k => code(basis.eps * k) === mid);
  return steady ? { ...basis, valid: true } : { ...basis, eps: null };
}

export function signalRules(r = {}) {
  const { dip = 10, deep = 20, warm = 24, hot = 26 } = r;
  if (![dip,deep,warm,hot].every(Number.isFinite) || !(dip > 0 && dip < deep && deep <= 100 && warm > 0 && warm < hot)) return null;
  return { dip, deep, warm, hot };
}

export function evaluateTrafficLight(sp500, rules) {
  const cur = Number(sp500?.current);
  const high = Number(sp500?.high52w);
  const eps = Number(sp500?.forwardEpsConsensus);
  const pe = eps > 0 ? cur / eps : Number(sp500?.forwardPe);
  const limits = signalRules(rules);
  if (!limits || !Number.isFinite(high) || !(cur > 0 && high >= cur)) return null;
  const { dip, deep, warm, hot } = limits;
  const drawdownPct = (cur / high - 1) * 100;
  const priced = pe > 0 && Number.isFinite(pe);
  // 深度回撤优先，不依赖盈利预测。跨线用原始数值，避免显示四舍五入提前变灯。
  const [code, badge, dotColor, actionRule] =
    drawdownPct <= -deep + 1e-9 ? ['purple', '紫灯', '#7C3AED', '深度回撤，复核分批投入计划'] :
    drawdownPct <= -dip + 1e-9 ? ['blue', '蓝灯', '#2563EB', '回撤达到阈值，查看备用资金计划'] :
    !priced ? [] :
    pe > hot ? ['red', '红灯', '#DC2626', '暂停新增核心投入，复核防守配置'] :
    pe >= warm ? ['yellow', '黄灯', '#D97706', '新增资金按计划分流至核心与防守'] :
    ['green', '绿灯', '#15803D', '按本月计划执行'];
  return code ? { code, badge, dotColor, actionRule, drawdownPct, forwardPe: priced ? pe : null } : null;
}

export function indexSignal(sp, rules, today) {
  const limits = signalRules(rules);
  const current = Number(sp.current);
  const high = Number(sp.high52w);
  const valid = Number.isFinite(high) && high >= current && current > 0;
  const basis = settleBasis(signalBasis(sp, today), current, high, rules);
  const pe = valid && basis.valid ? current / basis.eps : null;
  const drawdown = valid ? (current / high - 1) * 100 : null;
  // 不复用旧报价下计算出来的 PE。
  const at = level => evaluateTrafficLight({
    current: level, high52w: Math.max(high, level), forwardEpsConsensus: basis.eps
  }, rules);
  const signal = valid ? at(current) : null;
  const edges = [];
  if (signal) {
    const { dip, deep, warm, hot } = limits;
    const lines = [high * (1 - deep / 100), high * (1 - dip / 100)];
    if (basis.valid) lines.push(warm * basis.eps, hot * basis.eps);
    for (const level of new Set(lines)) {
      if (!(level > 0)) continue;
      const below = at(level * (1 - 1e-8));
      const above = at(level * (1 + 1e-8));
      if (!below || !above || below.code === above.code) continue;
      const up = current < level || (Math.abs(current-level) < 1e-8 && signal.code === below.code);
      const from = up ? below : above;
      const to = up ? above : below;
      if (from.code !== signal.code) continue;
      const gap = Math.abs(current - level);
      edges.push({ up, level, gap, pct: gap/current*100, to, inclusive: at(level)?.code === to.code });
    }
    edges.sort((a,b)=>a.gap-b.gap);
  }
  return { current, high, valid, signal, basis, pe, drawdown, edges, limits };
}

// 本月现金、过渡持仓和未兑付短债分账展示。已锁定的应急现金不用于测算。
export function planFunds(state, summary, budget, code) {
  const s=state.settings;
  const settled = state.cashBalances.filter(c=>c.status==='settled');
  const balance = list=>Math.max(0,list.reduce((sum,c)=>sum+Number(c.amountUsd),0));
  const bank = balance(settled.filter(c=>c.account==='Bank'));
  const broker = balance(settled.filter(c=>['Schwab','Demo Broker'].includes(c.account)));
  const protectedUsd = Math.max(0,Number(s.protectedUsd)||0);
  const spendable = Math.max(0,broker-Math.max(0,protectedUsd-bank));
  const tbillPool = summary.tbills.reduce((sum,b)=>sum+(b.daysLeft>0 ? b.presentValUsd : 0),0);
  const pool = tbillPool + Number(summary.cashEtfUsd || 0);
  const primary = s.coreSymbol;
  const cap = Math.max(0, Number(s.reserveUsd)||0);
  const room = primary ? Math.min(pool,s.reserveUsd==null ? pool : cap) : Math.min(cap,Math.max(0,spendable-budget));
  const ratio = code==='red' ? 0 : code==='yellow' ? 0.5 : 1;
  const base = Math.round(budget*ratio*100)/100;
  const min = primary ? Number(s.blueMin ?? 1.5) : 1.5;
  const max = primary ? Number(s.blueMax ?? 2) : 1.5;
  const tranche = factor=>code==='purple' ? room : code==='blue' ? Math.min(room,Math.max(0,budget*(factor-1))) : 0;
  return {bank,broker,spendable,protectedUsd,pool,tbillPool,base,defense:budget-base,low:tranche(min),high:tranche(max)};
}

// 本机试算只读入已结算余额。按分计算各档，末档承接舍入差额。
export function previewStrategy(state, summary, opt) {
  const cents=x=>Math.max(0,Math.round((Number(x)||0)*100));
  const usd=n=>n/100;
  const f=planFunds(state,summary,0,'green');
  const monthly=cents(opt.budget);
  const net=cents(summary.totalValueUsd-summary.inTransitUsd-f.protectedUsd);
  const broker=cents(f.spendable);
  const held=opt.completed?0:monthly;
  const cashLeft=Math.max(0,broker-held);
  const etf=cents(summary.cashEtfUsd);
  const tbills=cents(f.tbillPool);
  const cash=cashLeft+etf;
  const eligible=cash+tbills;
  const due=summary.tbills.filter(b=>b.daysLeft>0 && b.daysLeft<=30)
    .reduce((v,b)=>v+cents(b.faceValueUsd),0);
  const targetPct=opt.target ?? Number(state.settings?.targets?.cash ?? 10);
  const target=Math.round(net*targetPct/100);
  const paid=opt.paid.map(cents);
  const blue=cents(opt.blue);
  const used=blue+paid.reduce((a,b)=>a+b,0);
  const maxPlan=state.settings.reserveUsd==null ? Infinity : cents(state.settings.reserveUsd);
  const auto=Math.min(maxPlan,target,eligible+used);
  const start=opt.start==null?auto:cents(opt.start);
  const draw=opt.draw;
  const idx={current:100-draw,high52w:100,forwardPe:opt.pe};
  const legacy=draw==null?null:evaluateTrafficLight(idx,state.settings.rules);
  const light=draw==null?null:evaluateTrafficLight(idx);
  const old=legacy?planFunds(state,summary,usd(monthly),legacy.code):null;
  const code=light?.code;
  const base=code?Math.round(monthly*(code==='red' ? 0 : code==='yellow' ? .5 : 1)):null;
  const limit=Math.floor(start*3/10);
  const pool=Math.max(0,start-blue);
  const cuts=[0,25,45,65,100].map(x=>Math.round(pool*x/100));
  const deepest=Math.max(opt.past,...paid.map((v,i)=>v?[20,25,30,40][i]:0));
  // 已退出紫灯或已使用补仓机会的旧档差额不会重新分给深档。
  const closed=opt.catchup==='closed' || (code && code!=='purple');
  const through=closed ? deepest : opt.expiredThrough || 0;
  const expired=paid.reduce((v,n,i)=>v+(dipLevels[i]<=through?Math.max(0,cuts[i+1]-cuts[i]-n):0),0);
  const left=Math.max(0,start-used-expired);
  const usable=Math.min(cash,left,Math.max(0,maxPlan-used));
  const blueRoom=(deepest || code==='purple')?0:Math.max(0,limit-blue);
  const blueExtra=!opt.blueDone && code==='blue' && !opt.completed ? Math.min(blueRoom,usable,Math.round(monthly*(draw>=15-1e-9?1:.5))) : 0;
  let balance=usable, owed=0, extra=blueExtra;
  const steps=[20,25,30,40].map((level,i)=>{
    const amount=cuts[i+1]-cuts[i];
    const gap=Math.max(0,amount-paid[i]);
    const prior=level<=deepest;
    const canceled=level<=through;
    const catchup=prior && !canceled && code==='purple' && opt.catchup==='allow';
    const active=code==='purple' && ((!prior && draw>=level-1e-9) || catchup);
    const fill=active ? Math.min(balance,gap) : 0;
    balance-=fill;
    extra+=fill;
    if (active && opt.catchup==='wait') owed+=gap-fill;
    if (prior && !canceled && code==='purple' && opt.catchup==='wait') owed+=gap;
    const status=paid[i]>amount?'超出预算':prior
      ? !gap?'已用完':canceled || code!=='purple'?'旧档已关闭':catchup?'合并补一次':opt.catchup==='wait'?'待到账':'不再追补'
      : active?'本次触发':'尚未触发';
    return {level,amount:usd(amount),paid:usd(paid[i]),fill:usd(fill),status};
  });
  const invalid=used>start || start>maxPlan || blue>limit || steps.some(s=>s.status==='超出预算');
  return {old,legacy,light,steps,invalid,base:base==null?null:usd(base),extra:usd(extra),
    broker:f.broker,protectedUsd:f.protectedUsd,reserved:usd(held),due:usd(due),bills:f.tbillPool,
    target:usd(target),funded:usd(eligible),cash:usd(cash),usable:usd(usable),start:usd(start),used:usd(used),
    expired:usd(expired),limit:usd(limit),blueRoom:usd(blueRoom),left:usd(left),owed:usd(owed),deepest,short:usd(Math.max(0,held-broker))};
}

// 可选的防守档位，始终包含当前目标。规划页取相邻三档。
export const defenseTiers=target=>[...new Set([5,10,15,20,target])].sort((a,b)=>a-b);
function nearTargets(target) {
  const tiers=defenseTiers(target),at=tiers.indexOf(target);
  return tiers.slice(Math.max(0,Math.min(at-1,tiers.length-3))).slice(0,3);
}

// 起步期只模拟新增资金，不推定存量买入的用途。所有分配先换成美分。
export function previewContributions(summary, settings, opt) {
  const cents=x=>Math.max(0,Math.round((Number(x)||0)*100));
  const usd=x=>x/100;
  const requested=cents(settings.protectedUsd);
  const emergency=Math.min(requested,cents((summary.totalCashUsd ?? summary.defenseUsd)-summary.inTransitUsd));
  const assets=Math.max(0,cents(summary.totalValueUsd-summary.inTransitUsd)-emergency);
  const defense=Math.max(0,cents(summary.defenseUsd-summary.inTransitUsd)-emergency);
  const satellite=cents(summary.satelliteUsd);
  const cap=settings.accumulate ? 10 : Number(settings.targets?.satellite ?? 10);
  const need=cap>0 ? Math.max(0,Math.ceil(satellite*100/cap)-assets) : satellite ? null : 0;
  const savings=cents(opt.savings);
  const gap=cents(opt.setup)+3*cents(opt.necessary)-cents(opt.saved);
  const living=Math.min(savings,Math.max(0,gap));
  const free=savings-living;
  const base=Math.min(cents(opt.base),free);
  const after=assets+free;
  const split=target=>{
    const goal=Math.round(after*target/100);
    const short=Math.max(0,goal-defense);
    const normal=opt.color==='red' ? 0 : opt.color==='yellow' ? Math.round(base*.5) : null;
    const add=normal==null ? Math.min(free-base,short) : free-normal;
    const flexible=Math.min(goal,defense+add);
    const minimum=cents(opt.minimum);
    const leg=Math.floor(flexible/2);
    // 仅对新增后的实际敞口施压，不假设防守目标已经达到。
    const risk=after ? ((cents(summary.coreUsd)+free-add)*40+satellite*60)/after : 0;
    return {target,risk,goal:usd(goal),core:usd(free-add),defense:usd(add),gap:usd(Math.max(0,short-add)),
      bills:usd(leg),orders:minimum ? Math.min(2,Math.floor(leg/minimum)) : null,
      threshold:minimum ? usd(Math.ceil(minimum*200/target)) : null,
      twoLots:minimum ? usd(Math.ceil(minimum*400/target)) : null};
  };
  const cfgTarget=Number(settings?.targets?.cash);
  const primaryTarget=Number.isFinite(cfgTarget) && cfgTarget>0 && cfgTarget<=50 ? cfgTarget : 10;
  return {net:usd(assets),after:usd(after),living:usd(living),unfunded:usd(Math.max(0,gap-living)),
    missingCash:usd(requested-emergency),
    base:usd(base),free:usd(free),cap,need:need==null?null:usd(need),
    months:!need ? need : savings ? Math.ceil((Math.max(0,gap)+need)/savings) : null,
    weight:assets ? satellite*100/assets : 0,next:after ? satellite*100/after : 0,
    primaryTarget,primaryPlan:split(primaryTarget),
    plans:nearTargets(primaryTarget).map(split)};
}

// 起步模式沿用原账本。仅在用户核对收盘并保存时推进本轮，盘中报价不写入状态。
const dipLevels=[20,25,30,40];
export function confirmedRound(previous, {date,high,close,budget}, today) {
  const at=Date.parse(date+'T00:00:00Z');
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0,10)!==date ||
      [0,6].includes(new Date(at).getUTCDay()) || date>today || (previous && date<previous.closeOn))
    throw new Error('请核对美股交易日，不能早于上次确认日期。');
  const peak=previous?.peak ?? high;
  if (![peak,close].every(n=>Number.isFinite(n) && n>0 && n<=1e12)) throw new Error('请填写有效的高点和收盘点位。');
  if (previous && close>=peak) return null;
  const draw=(1-close/peak)*100;
  if (!previous && draw<10-1e-9) throw new Error('回撤尚未达到 10%，无需启动本轮。');
  if (!previous && !(Number.isFinite(budget) && budget>=0 && budget<=1e12)) throw new Error('请核对起始额度。');
  const level=Math.max(0,...dipLevels.filter(n=>draw>=n-1e-9));
  const deepest=Math.max(previous?.deepest||0,level);
  const expiredThrough=level ? previous?.expiredThrough||0 : deepest;
  return {roundStart:previous?.roundStart||date,peak,budgetUsd:previous?.budgetUsd ?? Math.floor(budget*100+.000001)/100,
    closeOn:date,closeLevel:close,deepest,expiredThrough,
    priorLevel:previous?.closeOn===date?previous.priorLevel:previous?.deepest||0};
}

export function validAccumulation(s) {
  const b=s.monthBudget,r=s.dipRound;
  const amount=v=>Number.isFinite(v) && v>=0 && v<=1e12;
  if ((s.accumulate!=null && typeof s.accumulate!=='boolean') || (s.billMinimumUsd!=null && !amount(s.billMinimumUsd))) return false;
  if (b!=null && (!/^\d{4}-(0[1-9]|1[012])$/.test(b.cycleKey) || !amount(b.amountUsd))) return false;
  if (r==null) return true;
  return [r.closeOn,r.roundStart].every(d=>typeof d==='string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d))) &&
    r.roundStart<=r.closeOn && amount(r.budgetUsd) && amount(r.peak) && amount(r.closeLevel) &&
    r.closeLevel>0 && r.peak>r.closeLevel && [r.deepest,r.expiredThrough,r.priorLevel].every(n=>[0,...dipLevels].includes(n)) &&
    r.expiredThrough<=r.deepest && r.priorLevel<=r.deepest;
}

// 期末净流入近似法。只用实际快照；资料不足时不推测历史回撤。
export function snapshotDrawdown(snapshots) {
  let last=null,nav=1,peak=1,count=0;
  const byDay=new Map((snapshots||[]).map(p=>[p.date,p]));
  for (const day of [...byDay.keys()].sort()) {
    const p=byDay.get(day);
    if (!(p.valueUsd>0 && Number.isFinite(p.valueUsd) && Number.isFinite(p.investedUsd))) {
      last=null;count=0;nav=peak=1;continue;
    }
    if (last) {
      const adjusted=p.valueUsd-(p.investedUsd-last.investedUsd);
      if (adjusted<=0) {count=0;nav=peak=1;}
      else {nav*=adjusted/last.valueUsd;peak=Math.max(nav,peak);}
    }
    last=p;count++;
  }
  return count>=2 ? {draw:100*(1-nav/peak),count,date:last.date} : null;
}

// 以今天的购买力比较目标。金额采用同一币种，月末投入，年末追加，停投期不借款。
export function projectGoal({capital,monthly,annual,years,rate,inflation,pause,target}) {
  if (![capital,monthly,annual,years,rate,inflation,pause,target].every(Number.isFinite) ||
      !Number.isInteger(years) || years<1 || years>60 || !Number.isInteger(pause) ||
      pause<0 || pause>years*12 || Math.min(capital,monthly,annual,target)<0 ||
      rate< -50 || rate>50 || inflation<0 || inflation>20) return null;
  const growth=Math.pow(1+rate/100,1/12);
  const points=[{year:0,real:capital,nominal:capital,principal:capital}];
  let fixed=capital,factor=0,principal=capital,hit=target && capital>=target?0:null;
  for (let m=1;m<=years*12;m++) {
    const active=m>pause;
    const bonus=active && m%12===0 ? annual : 0;
    fixed=fixed*growth+bonus;
    factor=factor*growth+(active?1:0);
    principal+=bonus+(active?monthly:0);
    if (m%12) continue;
    const year=m/12,nominal=fixed+monthly*factor;
    const real=nominal/Math.pow(1+inflation/100,year);
    points.push({year,real,nominal,principal});
    if (target && hit==null && real>=target-1e-8) hit=year;
  }
  const need=target*Math.pow(1+inflation/100,years)-fixed;
  const required=!target?null:need<=1e-8?0:factor?Math.ceil(100*need/factor-1e-8)/100:null;
  return {...points.at(-1),points,required,hit,rate};
}
