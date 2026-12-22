// 在真实浏览器里操作网页。外部网站全部由测试应答，账单均为虚构。
import test, { before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { startServer } from '../server.mjs';
import { transactionsCsv, positionsCsv } from '../helpers.js';

const LEDGER = 'longview_private_ledger_v1';
let site, browser, context, page, problems, dialogs, acceptDialogs;

before(async () => {
  site = await startServer();
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  site?.server.close();
});
beforeEach(async () => {
  problems = [];
  dialogs = [];
  acceptDialogs = true;
  context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'Asia/Shanghai', locale: 'zh-CN' });
  page = await context.newPage();
  await page.clock.setFixedTime(new Date('2026-03-20T04:00:00Z'));
  page.on('pageerror', e => problems.push(e.message));
  page.on('console', m => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('dialog', d => { dialogs.push(d.message()); return acceptDialogs ? d.accept() : d.dismiss(); });
  await page.route(url => url.origin !== new URL(site.url).origin, answerOutside);
  await page.goto(site.url);
  await page.getByText('从第一笔记录开始').waitFor();
});
afterEach(async () => {
  await context.close();
  assert.deepEqual(problems, [], '网页出现错误');
});

function answerOutside(route) {
  const url = route.request().url();
  const headers = { 'access-control-allow-origin': '*' };
  if (url.includes('frankfurter')) {
    const rates = url.includes('..')
      ? { '2026-03-02': { CNY: 7 }, '2026-03-16': { CNY: 7.1 } }
      : { CNY: 7.2 };
    return route.fulfill({ json: { date: '2026-03-19', rates }, headers });
  }
  if (url.includes('tradingview')) return route.fulfill({ json: { data: [] }, headers });
  return route.abort();
}

const stored = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), LEDGER);
const open = tab => page.click(`.nav-tab[data-tab="${tab}"]`);
const upload = (selector, name, text) => page.setInputFiles(selector, { name, mimeType: 'text/plain', buffer: Buffer.from(text) });
const statement = transactionsCsv(
  ['03/16/2026', 'Buy', 'DEMO', 'EXAMPLE FUND', '10', '$100.00', '', '-$1,000.00'],
  ['03/02/2026', 'MoneyLink Transfer', '', 'Example deposit', '', '', '', '$5,000.00']
);

async function importCsv(text) {
  await open('import');
  await upload('#csvFileInput', 'demo.csv', text);
  await page.locator('#btnCommitCsv:enabled').click();
  await page.locator('#btnCommitCsv').waitFor({ state: 'detached' });
}

test('空账本下每个页面都能打开', async () => {
  for (const tab of ['overview', 'detail', 'import', 'review', 'more']) {
    await open(tab);
    assert.ok((await page.innerText('#mainView')).trim(), tab);
  }
  for (const tool of ['info', 'wealth', 'settings', 'income', 'growth', 'trial', 'sandbox']) {
    await open('more');
    await page.click(`#mainView [data-go="${tool}"]`);
    assert.ok((await page.innerText('body')).length > 100, tool);
    await page.keyboard.press('Escape');
  }
});

test('导入账单：先预览，确认后写入，刷新仍在，重复导入不重复记账', async () => {
  await open('import');
  await upload('#csvFileInput', 'demo.csv', statement);
  await page.locator('#btnCommitCsv:enabled').waitFor();
  assert.equal(((await stored())?.transactions || []).length, 0);
  await page.click('#btnCommitCsv');
  await page.locator('.metric-hero').waitFor();

  await page.reload();
  await page.locator('.metric-hero').waitFor();
  const saved = await stored();
  assert.deepEqual([saved.transactions.length, saved.capitalFlows.length], [1, 1]);
  assert.equal(saved.transactions[0].fxCnyAtTx, 7.1);
  assert.equal(saved.capitalFlows[0].fxCnyAtTx, 7);
  await open('detail');
  assert.match(await page.innerText('#mainView'), /DEMO/);

  await importCsv(statement);
  const again = await stored();
  assert.deepEqual([again.transactions.length, again.capitalFlows.length], [1, 1]);
});

test('导入持仓：更新价格和现金，不改成交记录', async () => {
  await importCsv(statement);
  const before = await stored();
  await importCsv(positionsCsv(
    ['DEMO', 'EXAMPLE FUND', '10', '$120.00', '$1,200.00', '$1,000.00'],
    ['Cash & Cash Investments', '--', '--', '--', '$4,000.00', '--']
  ));
  const saved = await stored();
  assert.deepEqual(saved.transactions, before.transactions);
  assert.equal(saved.market.quotes.DEMO.price, 120);
  assert.deepEqual(saved.cashBalances.map(c => c.amountUsd), [4000]);
  await open('overview');
  assert.equal(await page.innerText('.metric-hero'), '$5,200.00');
});

test('持仓核对：股数不一致时提醒，补记后自动消失', async () => {
  await importCsv(statement);
  await importCsv(positionsCsv(['DEMO', 'EXAMPLE FUND', '12', '$100.00', '$1,200.00', '$1,200.00']));
  await page.locator('#positionAlert').waitFor();
  assert.equal((await stored()).transactions.length, 1);
  await importCsv(transactionsCsv(['03/17/2026', 'Buy', 'DEMO', 'EXAMPLE FUND', '2', '$100.00', '', '-$200.00']));
  await open('overview');
  assert.equal(await page.locator('#positionAlert').count(), 0);
});

test('体验示例文件不会写入账本', async () => {
  await open('import');
  await page.click('#btnDemoTxCsv');
  await page.getByText('虚构示例').waitFor();
  assert.equal(await page.locator('#btnCommitCsv').count(), 0);
});

test('手动记账：入金、买入、卖出，超过持仓的卖出被拒绝', async () => {
  const entry = async fields => {
    await open('import');
    await page.selectOption('#meKind', fields.kind);
    for (const [id, value] of Object.entries(fields)) if (id !== 'kind') await page.fill('#' + id, String(value));
    await page.click('#btnSubmitManual');
  };
  await entry({ kind: 'deposit', meAmount: 1000 });
  await entry({ kind: 'buy', meSymbol: 'DEMO', meQty: 5, mePrice: 100 });
  let saved = await stored();
  assert.equal(saved.transactions.length, 1);
  assert.equal(saved.cashBalances.reduce((n, c) => n + c.amountUsd, 0), 500);
  assert.deepEqual(dialogs, []);

  await entry({ kind: 'sell', meSymbol: 'DEMO', meQty: 6, mePrice: 100 });
  assert.deepEqual(dialogs, ['卖出数量超过持仓']);
  assert.equal((await stored()).transactions.length, 1);

  await entry({ kind: 'sell', meSymbol: 'DEMO', meQty: 2, mePrice: 110 });
  saved = await stored();
  assert.equal(saved.transactions.length, 2);
  assert.equal(saved.cashBalances.reduce((n, c) => n + c.amountUsd, 0), 720);
});

test('备份：导出、清空、再导入后账本相同', async () => {
  await importCsv(statement);
  const before = await stored();
  await open('import');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btnExportJson')]);
  assert.match(download.suggestedFilename(), /^longview-ledger-2026-03-20\.json$/);
  const backup = await readFile(await download.path(), 'utf8');

  acceptDialogs = false;
  await page.click('#btnResetServer');
  assert.equal((await stored()).transactions.length, 1);
  acceptDialogs = true;
  await page.click('#btnResetServer');
  assert.equal((await stored()).transactions.length, 0);

  await open('import');
  await upload('#backupFile', 'backup.json', backup);
  await page.getByText('个人账本已导入').waitFor();
  const restored = await stored();
  for (const key of ['transactions', 'capitalFlows', 'cashBalances', 'settings']) assert.deepEqual(restored[key], before[key], key);
});

test('不完整的备份文件被拒绝，原账本不变', async () => {
  await importCsv(statement);
  await open('import');
  await upload('#backupFile', 'bad.json', '{"schemaVersion":"x"}');
  await page.getByText('文件格式不符').waitFor();
  assert.equal((await stored()).transactions.length, 1);
});

test('本机账本损坏时停止保存，不覆盖原始内容', async () => {
  await page.evaluate(key => localStorage.setItem(key, '{损坏'), LEDGER);
  await page.reload();
  await page.getByText('无法读取原账本').waitFor();
  await open('review');
  await page.fill('#thought', '虚构手记');
  await page.click('#addThought');
  assert.equal(await page.evaluate(key => localStorage.getItem(key), LEDGER), '{损坏');
});
