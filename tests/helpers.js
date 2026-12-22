// 测试共用的虚构账本。代码、金额和日期都是编的，不要放入真实账单。
import { readFileSync } from 'node:fs';

export const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

export function emptyLedger() {
  return JSON.parse(read('portfolio.json'));
}

export function ledger(parts = {}) {
  const base = emptyLedger();
  return {
    ...base, ...parts,
    settings: { ...base.settings, ...parts.settings },
    market: { ...base.market, ...parts.market }
  };
}

export const buy = (date, symbol, quantity, price, extra = {}) =>
  ({ date, action: 'Buy', symbol, quantity, price, fees: 0, amount: -quantity * price, account: 'Schwab', ...extra });
export const sell = (date, symbol, quantity, price, extra = {}) =>
  ({ date, action: 'Sell', symbol, quantity, price, fees: 0, amount: quantity * price, account: 'Schwab', ...extra });

export function near(assert, actual, expected, tolerance = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `得到 ${actual}，应为 ${expected}`);
}

const HEADER = '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"';
export const transactionsCsv = (...rows) =>
  ['"Transactions for account Demo"', HEADER,
    ...rows.map(r => r.map(c => `"${c}"`).join(',')),
    '"Total Transactions","","","","","","","$0.00"'].join('\r\n');

export const positionsCsv = (...rows) =>
  ['"Positions for account Demo"', '"Symbol","Description","Quantity","Price","Market Value","Cost Basis"',
    ...rows.map(r => r.map(c => `"${c}"`).join(',')),
    '"Account Total","--","--","--","$0.00","--"'].join('\r\n');
