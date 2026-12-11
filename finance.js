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

  // 确保核心跟踪标的 SPY / MSFT 即使 0 股也可在详情页查看
  for (const baseSym of ['MSFT', 'SPY']) {
    if (!map.has(baseSym)) {
      map.set(baseSym, {
        symbol: baseSym,
        account: 'Demo Broker',
        quantity: 0,
        totalCostUsd: 0,
        avgCostUsd: 0,
        realizedGainUsd: 0,
        buys: []
      });
    }
  }

  const holdings = [];
  for (const [sym, h] of map.entries()) {
    const q = quotes[sym] || { name: sym, category: sym === 'SPY' ? 'core' : (sym === 'BIL' ? 'cash' : 'satellite'), price: h.avgCostUsd };
    const currentPrice = Number(q.price) || 0;
    const marketValueUsd = h.quantity * currentPrice;
    const unrealizedUsd = h.quantity > 0 ? marketValueUsd - h.totalCostUsd : 0;
    const returnPct = h.totalCostUsd > 0 ? (unrealizedUsd / h.totalCostUsd) * 100 : null;

    holdings.push({
      ...h,
      name: q.name || sym,
      category: q.category || 'satellite',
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

  const tbills = (state.tbills || []).map(tb => {
    const expMs = new Date(tb.maturityDate + 'T00:00:00Z').getTime();
    const nowMs = new Date(todayStr + 'T00:00:00Z').getTime();
    const daysLeft = Math.max(0, Math.round((expMs - nowMs) / 86400000));
    const yld = (Number(tb.yieldPct) || 4.1) / 100;
    const face = Number(tb.faceValueUsd) || 1000;
    const presentVal = face / (1 + yld * (daysLeft / 365));
    return { ...tb, daysLeft, presentValUsd: presentVal };
  });

  const tbillValueUsd = tbills.reduce((acc, t) => acc + t.presentValUsd, 0);

  let coreUsd = 0;
  let satelliteUsd = 0;
  let cashEtfUsd = 0;

  for (const h of holdings) {
    if (h.category === 'core' || h.symbol === 'SPY') coreUsd += h.marketValueUsd;
    else if (h.category === 'cash' || h.symbol === 'BIL') cashEtfUsd += h.marketValueUsd;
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
      label: '核心 SPY',
      valueUsd: coreUsd,
      projectedUsdAfterAch: coreUsd + inTransitUsd,
      actualPct: pct(coreUsd),
      projectedPctAfterAch: pct(coreUsd + inTransitUsd),
      targetPct: targets.core,
      diffPct: pct(coreUsd) - targets.core
    },
    {
      key: 'satellite',
      label: '卫星 MSFT',
      valueUsd: satelliteUsd,
      actualPct: pct(satelliteUsd),
      targetPct: targets.satellite,
      diffPct: pct(satelliteUsd) - targets.satellite
    },
    {
      key: 'cash',
      label: inTransitUsd > 0 ? '防守短债 & 在途现金' : '防守短债 (T-bill/BIL)',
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
  const coreSatWeight = (Number(state.settings?.coreSatWeightPct) || 6.5) / 100;
  const satDirectUsd = holdings.find(h => h.symbol === 'MSFT')?.marketValueUsd || 0;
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
    satDirectUsd,
    lookThroughSatPct,
    lookThroughAfterAchPct
  };
}

/**
 * 标普 500 不对称五色红绿灯判定引擎
 * 往下看距 52 周高点跌幅 (-10% / -20%)；往上看远期 P/E (24x / 26x)
 */
export function evaluateTrafficLight(sp500) {
  const cur = Number(sp500?.current) || 7047;
  const high = Number(sp500?.high52w) || 7816;
  const epsConsensus = Number(sp500?.forwardEpsConsensus) || 280;
  const fpe = Number(sp500?.forwardPe) || Number((cur / epsConsensus).toFixed(1));
  const drawdownPct = high > 0 ? ((cur - high) / high) * 100 : 0;

  if (drawdownPct <= -20) {
    return {
      code: 'purple',
      badge: '紫灯 · 深熊重仓区',
      dotColor: '#7C3AED',
      drawdownPct,
      forwardPe: fpe,
      forwardEpsConsensus: epsConsensus,
      actionRule: '当月工资 100% 买核心指数 ETF ＋ 美债池 Direct T-Bills 分批全部打光重仓抄底'
    };
  }
  if (drawdownPct <= -10) {
    return {
      code: 'blue',
      badge: '蓝灯 · 回调折价区',
      dotColor: '#2563EB',
      drawdownPct,
      forwardPe: fpe,
      forwardEpsConsensus: epsConsensus,
      actionRule: '当月工资 100% 买核心指数 ETF ＋ 分批动用美债池提至 1.5x–2x（起步美债池 $0 时正常买工资）'
    };
  }
  if (fpe > 26) {
    return {
      code: 'red',
      badge: '红灯 · 极端泡沫区',
      dotColor: '#DC2626',
      drawdownPct,
      forwardPe: fpe,
      forwardEpsConsensus: epsConsensus,
      actionRule: '新钱暂停买核心指数 ETF（100% 进短债池）；存量 SPY 适度止盈 5%–10%锁入 Direct T-Bills'
    };
  }
  if (fpe >= 24) {
    return {
      code: 'yellow',
      badge: '黄灯 · 估值偏热区',
      dotColor: '#D97706',
      drawdownPct,
      forwardPe: fpe,
      forwardEpsConsensus: epsConsensus,
      actionRule: '存量一股不卖；当月新增定投金 50% 买核心指数 ETF ＋ 50% 转入短债池攒弹药'
    };
  }

  const nearBlue = drawdownPct <= -9.0;
  return {
    code: 'green',
    badge: nearBlue ? '绿/蓝临界 · 准折价区' : '绿灯 · 常态定投区',
    dotColor: nearBlue ? '#0D9488' : '#15803D',
    drawdownPct,
    forwardPe: fpe,
    forwardEpsConsensus: epsConsensus,
    actionRule: nearBlue
      ? '回撤紧贴 −10% 门槛：按月度计划正常定投核心指数 ETF，留意蓝灯加仓窗口'
      : '按月度定投日机械买入核心指数 ETF，保持纪律不择时'
  };
}
