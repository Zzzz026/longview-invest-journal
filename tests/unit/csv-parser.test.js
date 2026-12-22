import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCurrencyNumber, normalizeSchwabDate, classifySchwabAction, parseSchwabCsvPreview, readPlan
} from '../../csv-parser.js';
import { emptyLedger, ledger, read, transactionsCsv, positionsCsv, near } from '../helpers.js';

const parse = (csv, state = emptyLedger()) => parseSchwabCsvPreview(csv, state, 7);
// 模拟点击「确认写入账本」。
const commit = (state, pv) => ({
  ...state,
  transactions: [...state.transactions, ...pv.newTrades],
  capitalFlows: [...state.capitalFlows, ...pv.newDeposits],
  dividends: [...state.dividends, ...pv.newDividends],
  tbills: [...state.tbills, ...pv.newTbills]
});
const counts = pv => [pv.newTrades, pv.newDeposits, pv.newDividends, pv.newTbills, pv.unhandled].map(x => x.length);

test('金额的各种写法', () => {
  for (const [raw, value] of [['$1,234.56', 1234.56], ['-$12.30', -12.3], ['($12.30)', -12.3], ['--', 0], ['N/A', 0], ['', 0], [null, 0]]) {
    assert.equal(parseCurrencyNumber(raw), value, String(raw));
  }
});

test('日期的各种写法', () => {
  assert.equal(normalizeSchwabDate('1/5/2026'), '2026-01-05');
  assert.equal(normalizeSchwabDate('01/15/2026 as of 01/14/2026'), '2026-01-15');
  assert.equal(normalizeSchwabDate('2026-01-05'), '2026-01-05');
  assert.equal(normalizeSchwabDate('Total'), null);
});

test('交易类型识别', () => {
  for (const [action, symbol, desc, kind] of [
    ['Buy', 'DEMO', '', 'trade'], ['Sell', 'DEMO', '', 'trade'], ['Reinvest Shares', 'DEMO', '', 'trade'],
    ['MoneyLink Transfer', '', '', 'deposit'], ['NRA Tax Adj', 'DEMO', '', 'tax'],
    ['Qualified Dividend', 'DEMO', '', 'dividend'], ['Qual Div Reinvest', 'DEMO', '', 'dividend'],
    ['Bank Interest', '', '', 'interest'], ['Buy', '912DEMO01', 'US TREASURY BILL', 'tbill'],
    ['Stock Split', 'DEMO', '', 'other']
  ]) assert.equal(classifySchwabAction(action, symbol, desc), kind, action);
});

test('仓库自带的两个示例文件可以读取', () => {
  const tx = parse(read('schwab_transactions_sample.csv'));
  assert.deepEqual(counts(tx), [1, 1, 0, 0, 0]);
  const pos = parse(read('schwab_positions_sample.csv'));
  assert.equal(pos.csvType, 'positions');
  assert.equal(pos.updatedPositions.length, 1);
  assert.equal(pos.schwabCashUsd, 2);
});

const statement = transactionsCsv(
  ['03/16/2026', 'Buy', 'DEMO', 'EXAMPLE, FUND', '3', '$100.00', '', '-$300.00'],
  ['03/16/2026', 'Buy', 'DEMO', 'EXAMPLE, FUND', '3', '$100.00', '', '-$300.00'],
  ['03/10/2026', 'NRA Tax Adj', 'DEMO', 'EXAMPLE FUND', '', '', '', '-$1.50'],
  ['03/10/2026', 'Qualified Dividend', 'DEMO', 'EXAMPLE FUND', '', '', '', '$5.00'],
  ['03/04/2026', 'Buy', '912DEMO01', 'US TREASURY BILL DUE 06/04/26', '1,000', '$99.00', '', '-$990.00'],
  ['03/02/2026', 'MoneyLink Transfer', '', 'Example deposit', '', '', '', '$5,000.00']
);

test('一份账单里的成交、入金、股息和短债分别归类', () => {
  const pv = parse(statement);
  assert.deepEqual(counts(pv), [2, 1, 1, 1, 0]);
  assert.equal(pv.newTrades[0].description, 'EXAMPLE, FUND');
  assert.equal(pv.newDeposits[0].amountUsd, 5000);
  const [div] = pv.newDividends;
  assert.deepEqual([div.grossUsd, div.withholdingUsd, div.netUsd], [5, 1.5, 3.5]);
  const [bill] = pv.newTbills;
  assert.deepEqual([bill.maturityDate, bill.faceValueUsd, bill.costUsd], ['2026-06-04', 1000, 990]);
  near(assert, bill.yieldPct, 10 / 990 * 365 / 92 * 100, 0.005);
});

test('重复导入同一份账单不会重复记账', () => {
  const again = parse(statement, commit(emptyLedger(), parse(statement)));
  assert.deepEqual(counts(again), [0, 0, 0, 0, 0]);
  assert.equal(again.skippedDuplicates, 6);
});

test('同日同价的分笔成交全部保留，账本已有一笔时只补缺的', () => {
  const first = parse(statement);
  const state = ledger({ transactions: [first.newTrades[0]] });
  assert.equal(parse(statement, state).newTrades.length, 1);
});

test('同一天先买后卖，按发生顺序写入', () => {
  const pv = parse(transactionsCsv(
    ['03/16/2026', 'Sell', 'DEMO', '', '1', '$11.00', '', '$11.00'],
    ['03/16/2026', 'Buy', 'DEMO', '', '1', '$10.00', '', '-$10.00']
  ));
  assert.deepEqual(pv.newTrades.map(t => t.action), ['Buy', 'Sell']);
});

test('股息再投资：现金行记收入，股数行记买入', () => {
  const pv = parse(transactionsCsv(
    ['03/16/2026', 'Reinvest Shares', 'DEMO', '', '0.05', '$100.00', '', '-$5.00'],
    ['03/16/2026', 'Qual Div Reinvest', 'DEMO', '', '', '', '', '$5.00']
  ));
  assert.deepEqual(counts(pv), [1, 0, 1, 0, 0]);
  assert.equal(pv.newDividends[0].grossUsd, 5);
});

test('转出记为出金', () => {
  const [flow] = parse(transactionsCsv(['03/16/2026', 'MoneyLink Transfer', '', '', '', '', '', '-$200.00'])).newDeposits;
  assert.deepEqual([flow.type, flow.amountUsd], ['withdrawal', 200]);
});

test('不会写入的记录逐条列出，不影响其他记录', () => {
  const pv = parse(transactionsCsv(
    ['03/20/2026', 'Stock Split', 'DEMO', '', '10', '', '', ''],
    ['03/19/2026', 'Buy to Open', 'DEMO 06/19/2026 100.00 C', '', '1', '$2.00', '', '-$200.00'],
    ['03/18/2026', 'Margin Interest', '', '', '', '', '', '-$3.00'],
    ['02/30/2026', 'Buy', 'DEMO', '', '1', '$10.00', '', '-$10.00'],
    ['03/16/2026', 'Buy', 'DEMO', '', '1', '$10.00', '', '-$10.00']
  ));
  assert.deepEqual(counts(pv), [1, 0, 0, 0, 4]);
  assert.match(pv.unhandled[0].reason, /拆股/);
  assert.match(pv.unhandled[3].reason, /日期/);
});

test('持仓文件读出股数、价格和现金', () => {
  const pv = parse(positionsCsv(
    ['DEMO', 'EXAMPLE FUND', '12.5', '$100.00', '$1,250.00', '$1,000.00'],
    ['Cash & Cash Investments', '--', '--', '--', '$42.10', '--']
  ));
  assert.equal(pv.updatedPositions.length, 1);
  const [p] = pv.updatedPositions;
  assert.deepEqual([p.symbol, p.quantity, p.price, p.marketValueUsd, p.costBasisUsd], ['DEMO', 12.5, 100, 1250, 1000]);
  assert.equal(pv.schwabCashUsd, 42.1);
});

test('持仓文件没有现金数字时，不把现金当成零', () => {
  const pv = parse(positionsCsv(['DEMO', '', '1', '$1.00', '$1.00', '$1.00'], ['Cash & Cash Investments', '--', '--', '--', '--', '--']));
  assert.equal(pv.schwabCashUsd, null);
});

test('不是嘉信账单时给出说明', () => {
  assert.throws(() => parse(''), /内容为空/);
  assert.throws(() => parse('a,b\n1,2'), /未找到嘉信标准列名/);
});

const plan = `
## 1. 核心仓：DEMO（示例基金）
目标结构：核心仓 DEMO 75% / 卫星仓 10% / 防守仓 15%
执行节奏：每月 8 日
年度奖金分配：核心 60%，防守 40%
| 灯色 | 条件 | 操作 |
| 蓝灯 | 回撤 12%–22% | 1.5x–2x |
| 紫灯 | 回撤 22% 以上 | 分批 |
| 黄灯 | 23x–25x | 减半 |
`;

test('从计划说明读取策略设置', () => {
  assert.deepEqual(readPlan(plan), {
    coreSymbol: 'DEMO', targets: { core: 75, satellite: 10, cash: 15 }, monthlyDcaDay: 8, bonusCorePct: 60,
    rules: { dip: 12, deep: 22, warm: 23, hot: 25 }, blueMin: 1.5, blueMax: 2
  });
  assert.throws(() => readPlan('没有标题'), /核心仓标题/);
  assert.throws(() => readPlan(plan.replace('核心仓 DEMO 75%', '核心仓 OTHER 75%')), /一致/);
});
