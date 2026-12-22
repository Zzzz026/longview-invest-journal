import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as u from '../../scripts/update-market-data.mjs';
import { setReport, signalBasis } from '../../finance.js';

const old = { date: '2026-12-11', multiple: 16.6, close: 7046.57 };

test('周报：取出市盈率和收盘点数，数字不一致时拒绝', () => {
  const body = 'Valuation: The forward 12-month P/E ratio for the S&P 500 is 16.9.\nThe forward 12-month P/E\nratio is 16.9, which is below the 5-year average (19.7)... above the closing price of 7,196.60.';
  assert.deepEqual(u.parseFactset(body), { multiple: 16.9, close: 7196.6 });
  assert.equal(u.parseFactset('Analysts predict a closing price of 9,045.40 in 12 months. ' + body.replace('7,196.60', '7196.60')).close, 7196.6);
  assert.throws(() => u.parseFactset(body.replace('is 16.9, which', 'is 17.9, which')), /不一致/);
  assert.throws(() => u.parseFactset('no numbers'), /找不到/);
});

test('周报：每股收益跳动过大时拒绝', () => {
  assert.ok(u.checkEstimate({ date: '2026-12-18', multiple: 16.9, close: 7196.6 }, old));
  assert.throws(() => u.checkEstimate({ date: '2026-12-18', multiple: 19.7, close: 7196.6 }, old), /人工核对/);
});

test('H.15：取最近两个有效交易日，跳过休市日', () => {
  const row = (name, cells) => `<tr><th>${name}</th>${cells.map(c => `<td>${c}&nbsp;</td>`).join('')}</tr>`;
  const html = `<div>Release date: December 28, 2026</div><table><tr><th>Instruments</th>${['22', '23', '24', '25'].map(d => `<th>2026<br>Dec<br>${d}</th>`).join('')}</tr>
    ${row('2-year', ['9.99', '9.99', '9.99', '9.99'])}${row('Nominal', [])}${row('2-year', ['4.70', '4.71', '4.72', 'n.a.'])}${row('10-year', ['4.90', '4.91', '4.92', 'n.a.'])}</table>`;
  assert.deepEqual(u.parseH15(html), { period: '2026-12-24', released: '2026-12-28', next: '2026-12-29', latest: [4.72, 4.92], previous: [4.71, 4.91] });
  assert.throws(() => u.parseH15('<html></html>'), /版式/);
});

test('下一发布日跳过周末和联邦假日', () => {
  assert.equal(u.nextBusinessDay('2026-12-24'), '2026-12-28');
  assert.equal(u.nextBusinessDay('2026-12-31'), '2027-01-04');
  assert.equal(u.nextBusinessDay('2027-07-02'), '2027-07-06'); // 7 月 4 日是周日，顺延到周一
});

test('月度数据：缺月不推算，发布日取自日历', () => {
  const map = u.parseFred('observation_date,X\n2025-10-01,\n2025-11-01,100\n2025-12-01,100\n2026-10-01,103\n2026-11-01,104\n2026-12-01,105\n');
  const months = new Map([...map].map(([d, v]) => [d.slice(0, 7), v]));
  assert.equal(u.pctChange(months, '2026-10', 12), null);
  const next = u.monthly({ period: '2026-11', released: '2026-12-10' }, [months], m => [u.pctChange(months, m, 12)], ['2027-01-13', '2027-02-11'], '2027-01-14');
  assert.deepEqual(next, { period: '2026-12', released: '2027-01-13', latest: [5], previous: [4] });
});

test('利率：议息次日才更新，维持不变也记为新一次会议', () => {
  const prev = { period: '2026-12-09', released: '2026-12-09', latest: [4, 4.25], previous: [3.75, 4] };
  const series = v => new Map([['2027-01-26', v], ['2027-01-27', v]]);
  assert.equal(u.fedDecision(prev, series(4), series(4.25), ['2027-01-27']), prev);
  const lower = series(4).set('2027-01-28', 4), upper = series(4.25).set('2027-01-28', 4.25);
  assert.deepEqual(u.fedDecision(prev, lower, upper, ['2027-01-27']), { period: '2027-01-27', released: '2027-01-27', latest: [4, 4.25], previous: [4, 4.25] });
});

test('写回 index.html 后内容和换行格式不变', async () => {
  const html = await readFile(new URL('../../index.html', import.meta.url), 'utf8');
  const data = u.readBlock(html);
  const next = u.writeBlock(html, { ...data, version: data.version + 1 });
  assert.equal(next.replace(`"version": ${data.version + 1},`, `"version": ${data.version},`), html);
});

test('页面换用较新的估值，拒绝较旧或残缺的估值', () => {
  assert.equal(setReport({ date: '2099-01-02', multiple: 20, close: 8000 }), true);
  assert.equal(signalBasis({}, '2099-01-03').eps, 400);
  assert.equal(setReport(old), false);
  assert.equal(setReport({ date: '2099-02-02', multiple: 'x', close: 1 }), false);
});

test('劳工统计局：忽略年均值和缺报月份，超限时报错', () => {
  const data = [{ year: '2026', period: 'M11', value: '101.5' }, { year: '2025', period: 'M10', value: '-' }, { year: '2025', period: 'M13', value: '99' }];
  const [map] = u.parseBls({ status: 'REQUEST_SUCCEEDED', Results: { series: [{ seriesID: 'X', data }] } }, ['X']);
  assert.deepEqual([...map], [['2026-11', 101.5]]);
  assert.throws(() => u.parseBls({ status: 'REQUEST_NOT_PROCESSED', message: ['limit'] }, ['X']), /limit/);
});
