// 检查网页文件之间的约定：版本号一致、离线文件齐全、允许联网的网站都已登记。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { read } from '../helpers.js';

const root = new URL('../../', import.meta.url);
const scripts = readdirSync(root).filter(f => f.endsWith('.js'));
const html = read('index.html');
const worker = read('market-fx.js');

test('所有文件用同一个版本号', () => {
  const found = [];
  for (const file of ['index.html', ...scripts]) {
    for (const m of read(file).matchAll(/\?(?:v|offline)=([\w-]+)|prefix \+ '([\w-]+)'/g)) found.push([file, m[1] || m[2]]);
  }
  assert.ok(found.some(([file]) => file === 'market-fx.js') && found.length > 5);
  assert.equal(new Set(found.map(f => f[1])).size, 1, '版本号不一致：' + found.map(f => f.join(' ')).join('，'));
});

test('引用网页脚本和主样式时都带版本号', () => {
  for (const file of scripts) assert.doesNotMatch(read(file), /from '\.\/[\w-]+\.js'/, file);
  assert.match(html, /main\.css\?v=/);
  assert.match(html, /app\.js\?v=/);
});

test('离线清单包含每个网页文件，且文件都存在', () => {
  const list = worker.match(/const files = \[([\s\S]*?)\]/)[1].match(/[\w.-]+\.\w+/g);
  for (const f of list) assert.ok(existsSync(new URL(f, root)), f + ' 不存在');
  const styles = readdirSync(root).filter(f => f.endsWith('.css'));
  for (const f of [...scripts, ...styles, 'index.html', 'portfolio.json']) assert.ok(list.includes(f), f + ' 不在离线清单里');
});

test('代码里请求的网站都在页面的联网许可里', () => {
  const allowed = html.match(/connect-src ([^;"]+)/)[1];
  const hosts = new Set(scripts.flatMap(f =>
    [...read(f).matchAll(/https:\/\/(?:api|scanner)\.[\w.-]+/g)].map(m => m[0])));
  assert.ok(hosts.size >= 4);
  for (const host of hosts) assert.ok(allowed.includes(host), host);
});

test('页面内置的宏观数据是有效 JSON，日期按先后排列', () => {
  const data = JSON.parse(html.match(/id="macroData">([^<]+)</)[1]);
  for (const [key, dates] of Object.entries(data.calendar)) assert.deepEqual(dates, [...new Set(dates)].sort(), key);
});

test('仓库里的空白账本没有个人记录', () => {
  const blank = JSON.parse(read('portfolio.json'));
  for (const key of ['transactions', 'capitalFlows', 'cashBalances', 'tbills', 'dividends', 'historySnapshots']) {
    assert.deepEqual(blank[key], [], key);
  }
});
