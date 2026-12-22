import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatMoney, formatPct, formatQty, computeXirr, deriveHoldings, computePortfolioSummary,
  signalBasis, signalRules, evaluateTrafficLight, indexSignal, planFunds, previewStrategy,
  reconcilePositions, previewContributions, defenseTiers, confirmedRound, validAccumulation, snapshotDrawdown, projectGoal
} from '../../finance.js';
import { ledger, buy, sell, near } from '../helpers.js';

test('金额、百分比和股数的显示', () => {
  assert.equal(formatMoney(-1234.5), '−$1,234.50');
  assert.equal(formatMoney(1234.5, 'CNY', true), '+¥1,234.50');
  assert.equal(formatMoney(0, 'USD', true), '$0.00');
  assert.equal(formatMoney(null), '—');
  assert.equal(formatPct(3.14159, 2), '+3.14%');
  assert.equal(formatPct(-3.14159, 2), '−3.14%');
  assert.equal(formatPct(NaN), '—');
  assert.equal(formatQty(10), '10');
  assert.equal(formatQty(2.5), '2.5');
  assert.equal(formatQty(0.12345), '0.1235');
});

test('年化回报：一年涨 10% 就是 10%', () => {
  const up = computeXirr([{ date: '2025-01-01', amount: -1000 }, { date: '2026-01-01', amount: 1100 }]);
  near(assert, up.ratePct, 10, 1e-4);
  assert.equal(up.spanDays, 365);
  const down = computeXirr([{ date: '2025-01-01', amount: -1000 }, { date: '2026-01-01', amount: 500 }]);
  near(assert, down.ratePct, -50, 1e-4);
});

test('年化回报：多次入金时，按求出的利率折现后总和为零', () => {
  const flows = [['2025-01-01', -1000], ['2025-04-01', -500], ['2025-10-01', 200], ['2026-06-01', 1500]]
    .map(([date, amount]) => ({ date, amount }));
  const rate = computeXirr(flows).ratePct / 100;
  const total = flows.reduce((sum, f) =>
    sum + f.amount / (1 + rate) ** ((Date.parse(f.date) - Date.parse('2025-01-01')) / 86400000 / 365), 0);
  near(assert, total, 0, 1e-3);
});

test('年化回报：资料不足时返回空值', () => {
  assert.equal(computeXirr([]), null);
  assert.equal(computeXirr([{ date: '2025-01-01', amount: -1 }, { date: '2025-02-01', amount: -1 }]), null);
  assert.equal(computeXirr([{ date: '2025-01-01', amount: -1 }, { date: '2025-01-01', amount: 2 }]), null);
});

test('持仓：移动加权均价计入手续费，卖出不改变剩余均价', () => {
  const [h] = deriveHoldings(ledger({
    transactions: [
      sell('2026-03-01', 'DEMO', 5, 130, { fees: 1 }),
      buy('2026-01-01', 'DEMO', 10, 100, { fees: 1 }),
      buy('2026-02-01', 'demo', 10, 120)
    ],
    market: { quotes: { DEMO: { price: 140 } } }
  }));
  assert.equal(h.quantity, 15);
  near(assert, h.avgCostUsd, 110.05);
  near(assert, h.totalCostUsd, 1650.75);
  near(assert, h.realizedGainUsd, 98.75);
  near(assert, h.unrealizedUsd, 15 * 140 - 1650.75);
});

test('持仓：没有报价时按成本估值，并标明未报价', () => {
  const [h] = deriveHoldings(ledger({ transactions: [buy('2026-01-01', 'DEMO', 2, 50)] }));
  assert.equal(h.quoted, false);
  assert.equal(h.marketValueUsd, 100);
  assert.equal(h.unrealizedUsd, 0);
});

test('持仓：股息再投资的股数计入持仓', () => {
  const [h] = deriveHoldings(ledger({ transactions: [
    buy('2026-01-01', 'DEMO', 10, 10),
    { ...buy('2026-02-01', 'DEMO', 0.5, 12), action: 'Reinvest Shares' }
  ] }));
  assert.equal(h.quantity, 10.5);
  near(assert, h.totalCostUsd, 106);
});

test('总览：人民币回报拆成资产和汇率两部分', () => {
  const s = computePortfolioSummary(ledger({
    capitalFlows: [{ date: '2026-01-01', type: 'deposit', amountUsd: 1000, fxCnyAtTx: 7 }],
    transactions: [buy('2026-01-02', 'CORE', 10, 80)],
    cashBalances: [{ account: 'Schwab', status: 'settled', amountUsd: 200 }],
    settings: { coreSymbol: 'CORE' },
    market: { quotes: { CORE: { price: 90 } } }
  }), 7.2, '2026-07-01');
  near(assert, s.totalValueUsd, 1100);
  near(assert, s.totalReturnPctUsd, 10);
  near(assert, s.totalReturnCny, 920);
  near(assert, s.totalReturnPctCny, 920 / 70);
  near(assert, s.assetContribPct + s.fxContribPct, s.totalReturnPctCny);
  assert.equal(s.monthNumber, 7);
  near(assert, s.allocations.reduce((n, a) => n + a.actualPct, 0), 100);
  assert.deepEqual(s.allocations.map(a => a.isWarn), [false, true, true]);
});

test('总览：出金减少净投入，在途现金仍算资产', () => {
  const s = computePortfolioSummary(ledger({
    capitalFlows: [
      { date: '2026-01-01', type: 'deposit', amountUsd: 1000, fxCnyAtTx: 7 },
      { date: '2026-02-01', type: 'withdrawal', amountUsd: 300, fxCnyAtTx: 7.1 }
    ],
    cashBalances: [
      { account: 'Schwab', status: 'settled', amountUsd: 500 },
      { account: 'Schwab', status: 'in_transit', amountUsd: 200 }
    ]
  }), 7, '2026-03-01');
  assert.equal(s.investedUsd, 700);
  near(assert, s.investedCnyHistorical, 7000 - 2130);
  assert.equal(s.totalValueUsd, 700);
  assert.equal(s.inTransitUsd, 200);
});

test('总览：短债按剩余天数折现，已兑付的不再计入', () => {
  const bill = { cusip: '912DEMO01', faceValueUsd: 1000, yieldPct: 3.65, maturityDate: '2026-04-11' };
  const s = computePortfolioSummary(ledger({
    tbills: [bill, { ...bill, redemption: { confirmedOn: '2026-04-11' } }]
  }), 7, '2026-01-01');
  assert.equal(s.tbills.length, 1);
  assert.equal(s.tbills[0].daysLeft, 100);
  near(assert, s.tbillValueUsd, 1000 / 1.01);
});

test('空账本不会算出 NaN', () => {
  const s = computePortfolioSummary(ledger(), 7.2, '2026-01-01');
  assert.equal(s.totalValueUsd, 0);
  assert.equal(s.totalReturnPctUsd, 0);
  assert.equal(s.xirrUsd, null);
  assert.ok(s.allocations.every(a => Number.isFinite(a.actualPct)));
});

test('五色灯：各条界线两侧的颜色', () => {
  const code = (current, forwardPe) => evaluateTrafficLight({ current, high52w: 100, forwardPe })?.code;
  assert.equal(code(95, 23.99), 'green');
  assert.equal(code(95, 24), 'yellow');
  assert.equal(code(95, 26), 'yellow');
  assert.equal(code(95, 26.01), 'red');
  assert.equal(code(90.01, 30), 'red');
  assert.equal(code(90, 30), 'blue');
  assert.equal(code(80.01, 30), 'blue');
  assert.equal(code(80, 30), 'purple');
});

test('五色灯：没有估值时只判断回撤，数据矛盾时不亮灯', () => {
  assert.equal(evaluateTrafficLight({ current: 75, high52w: 100 }).code, 'purple');
  assert.equal(evaluateTrafficLight({ current: 95, high52w: 100 }), null);
  assert.equal(evaluateTrafficLight({ current: 110, high52w: 100, forwardPe: 20 }), null);
  assert.equal(evaluateTrafficLight({}), null);
});

test('五色灯：自定义阈值，顺序不对时停用', () => {
  const sp = { current: 94, high52w: 100, forwardPe: 20 };
  assert.equal(evaluateTrafficLight(sp, { dip: 5, deep: 15 }).code, 'blue');
  assert.equal(signalRules({ dip: 20, deep: 10 }), null);
  assert.equal(evaluateTrafficLight(sp, { dip: 20, deep: 10 }), null);
});

test('五色灯：手填 EPS 有效 90 天，并给出到相邻灯色的距离', () => {
  const sp = { current: 2300, high52w: 2350, forwardEpsConsensus: 100, epsDate: '2026-01-01' };
  const r = indexSignal(sp, undefined, '2026-04-01');
  assert.equal(r.signal.code, 'green');
  near(assert, r.pe, 23);
  assert.deepEqual(r.edges.map(e => [e.to.code, e.up, Math.round(e.level)]),
    [['yellow', true, 2400], ['blue', false, 2115]]);
  const expired = indexSignal(sp, undefined, '2026-04-02');
  assert.equal(expired.basis.valid, false);
  assert.equal(expired.signal, null);
});

test('五色灯：内置估值报告 14 天内有效，120 天后停用', () => {
  const after = days => {
    const { date } = signalBasis({}, '2026-12-22');
    return signalBasis({}, new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10));
  };
  assert.equal(after(14).valid, true);
  assert.ok(after(14).eps > 0);
  assert.deepEqual([after(15).valid, after(15).aged], [false, true]);
  assert.equal(after(121).eps, null);
});

test('资金：银行存款先抵应急金，黄灯减半，红灯暂停', () => {
  const state = ledger({
    cashBalances: [
      { account: 'Schwab', status: 'settled', amountUsd: 1000 },
      { account: 'Bank', status: 'settled', amountUsd: 300 },
      { account: 'Schwab', status: 'in_transit', amountUsd: 999 }
    ],
    settings: { protectedUsd: 500 }
  });
  const summary = computePortfolioSummary(state, 7, '2026-01-01');
  const at = code => planFunds(state, summary, 400, code);
  assert.equal(at('green').spendable, 800);
  assert.deepEqual(['green', 'yellow', 'red'].map(c => [at(c).base, at(c).defense]), [[400, 0], [200, 200], [0, 400]]);
});

const strategyState = ledger({
  transactions: [buy('2026-01-01', 'CORE', 800, 100)],
  cashBalances: [{ account: 'Schwab', status: 'settled', amountUsd: 20000 }],
  settings: { coreSymbol: 'CORE' }
});
const strategy = opt => previewStrategy(strategyState, computePortfolioSummary(strategyState, 7, '2026-01-02'), {
  budget: 1000, completed: false, paid: [0, 0, 0, 0], blue: 0, past: 0, pe: 22, catchup: 'wait', ...opt
});

test('加仓试算：蓝灯按 10% 和 15% 两级加码', () => {
  assert.equal(strategy({ draw: 5 }).extra, 0);
  assert.equal(strategy({ draw: 10 }).extra, 500);
  assert.equal(strategy({ draw: 15 }).extra, 1000);
  assert.equal(strategy({ draw: 15, blueDone: true }).extra, 0);
});

test('加仓试算：紫灯四档合计等于储备，只动用已触发的档', () => {
  const r = strategy({ draw: 30 });
  assert.equal(r.start, 10000);
  assert.deepEqual(r.steps.map(s => s.amount), [2500, 2000, 2000, 3500]);
  assert.deepEqual(r.steps.map(s => s.fill), [2500, 2000, 2000, 0]);
  assert.equal(r.extra, 6500);
  assert.equal(strategy({ draw: 25, paid: [2500, 0, 0, 0] }).extra, 2000);
  assert.equal(strategy({ draw: 20, paid: [2501, 0, 0, 0] }).invalid, true);
});

test('新增资金：核心与防守相加等于可投金额', () => {
  const summary = { totalValueUsd: 10000, coreUsd: 9000, satelliteUsd: 500, defenseUsd: 500, totalCashUsd: 500, inTransitUsd: 0 };
  const settings = { protectedUsd: 0, targets: { core: 80, satellite: 10, cash: 10 } };
  const at = color => previewContributions(summary, settings, { savings: 1000, base: 500, color }).primaryPlan;
  assert.deepEqual([at('green').core, at('green').defense, at('green').gap], [500, 500, 100]);
  assert.deepEqual([at('yellow').core, at('yellow').defense], [250, 750]);
  assert.deepEqual([at('red').core, at('red').defense], [0, 1000]);
  assert.deepEqual(defenseTiers(12), [5, 10, 12, 15, 20]);
});

test('回撤轮次：首次须达到 10%，档位只进不退，收复高点后结束', () => {
  const start = confirmedRound(null, { date: '2026-03-02', high: 1000, close: 880, budget: 5000 }, '2026-03-10');
  assert.deepEqual([start.peak, start.deepest, start.budgetUsd], [1000, 0, 5000]);
  const deep = confirmedRound(start, { date: '2026-03-03', close: 740 }, '2026-03-10');
  assert.equal(deep.deepest, 25);
  const back = confirmedRound(deep, { date: '2026-03-04', close: 850 }, '2026-03-10');
  assert.deepEqual([back.deepest, back.expiredThrough], [25, 25]);
  assert.equal(confirmedRound(back, { date: '2026-03-05', close: 1000 }, '2026-03-10'), null);
  assert.ok(validAccumulation({ dipRound: back }));
});

test('回撤轮次：拒绝周末、未来日期和不足 10% 的回撤', () => {
  const go = (date, close) => () => confirmedRound(null, { date, high: 1000, close, budget: 1 }, '2026-03-10');
  assert.throws(go('2026-03-07', 800), /交易日/);
  assert.throws(go('2026-03-11', 800), /交易日/);
  assert.throws(go('2026-03-02', 901), /10%/);
});

test('账户回撤：新入金不算上涨', () => {
  const at = (date, valueUsd, investedUsd) => ({ date, valueUsd, investedUsd });
  assert.equal(snapshotDrawdown([at('2026-01-01', 100, 100)]), null);
  near(assert, snapshotDrawdown([at('2026-01-01', 100, 100), at('2026-02-01', 200, 200)]).draw, 0);
  near(assert, snapshotDrawdown([
    at('2026-03-01', 150, 200), at('2026-01-01', 100, 100), at('2026-02-01', 200, 200)
  ]).draw, 25);
});

test('长期规划：零收益时等于本金，通胀降低购买力', () => {
  const base = { capital: 1000, monthly: 100, annual: 0, years: 1, rate: 0, inflation: 0, pause: 0, target: 0 };
  assert.equal(projectGoal(base).nominal, 2200);
  assert.equal(projectGoal({ ...base, pause: 6 }).nominal, 1600);
  near(assert, projectGoal({ ...base, inflation: 10 }).real, 2000);
  assert.equal(projectGoal({ ...base, target: 3400 }).required, 200);
  assert.equal(projectGoal({ ...base, years: 0 }), null);
});

test('持仓核对：只列出股数不一致的股票，并指出疑似拆股', () => {
  const state = ledger({ transactions: [
    buy('2026-01-01', 'SAME', 10, 1), buy('2026-01-01', 'SPLIT', 5, 1), buy('2026-01-01', 'SOLD', 3, 1),
    buy('2026-01-01', 'BRK.B', 2, 1), buy('2026-01-01', 'BANKED', 4, 1, { account: 'Other Demo' })
  ] });
  const rows = reconcilePositions(state, { date: '2026-02-01', quantities: { SAME: 10, SPLIT: 20, 'BRK/B': 2, MISSED: 1 }, skipped: [] });
  assert.deepEqual(rows.map(r => [r.symbol, r.ledgerQty, r.statementQty, r.splitRatio]),
    [['MISSED', 0, 1, null], ['SOLD', 3, 0, null], ['SPLIT', 5, 20, 4]]);
  assert.deepEqual(reconcilePositions(state, null), []);
});

test('持仓核对：账单日期之后的成交不算差异', () => {
  const state = ledger({ transactions: [buy('2026-01-01', 'DEMO', 10, 1), buy('2026-02-05', 'DEMO', 5, 1)] });
  const at = qty => reconcilePositions(state, { date: '2026-02-01', quantities: { DEMO: qty }, skipped: [] }).length;
  assert.deepEqual([at(10), at(15), at(12)], [0, 0, 1]);
});
