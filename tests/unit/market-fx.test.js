import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchDailyUsdCny, fetchUsdCnyForDates, fetchLiveUsMarketData, collectLedgerSymbols, applyLiveMarketToState
} from '../../market-fx.js';
import { ledger, buy, sell } from '../helpers.js';

// 所有网络请求都由这里应答，测试不会真正联网。
const realFetch = globalThis.fetch;
let calls, answer;
beforeEach(() => {
  calls = [];
  const store = new Map();
  globalThis.localStorage = {
    getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k)
  };
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(new TextDecoder().decode(init.body)) : null;
    calls.push({ url: String(url), body });
    const data = answer(String(url), body);
    if (data === undefined) throw new TypeError('断网');
    return new Response(JSON.stringify(data));
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete globalThis.localStorage;
});

const SPX = { s: 'SP:SPX', d: ['SPX', 7000, 0.5, 7100, 5000, 'streaming', 1767000000, 'market', 1766990000] };
const stock = (name, price) => ({ s: 'X:' + name, d: [name, 'X', price, 1.234, 200, 50, 20, null, null, 'delayed_streaming_900', 1767000000] });

test('当日汇率：主接口失败换备用接口，当天再次打开用缓存', async () => {
  answer = url => url.includes('frankfurter.app') ? { date: '2026-01-02', rates: { CNY: 7.01 } } : undefined;
  assert.equal((await fetchDailyUsdCny()).rate, 7.01);
  assert.equal(calls.length, 2);
  assert.equal((await fetchDailyUsdCny()).rate, 7.01);
  assert.equal(calls.length, 2);
});

test('当日汇率：全部失败且无缓存时用备用值，并注明来源', async () => {
  answer = () => undefined;
  const fx = await fetchDailyUsdCny(7.3, false, '2026-01-01');
  assert.deepEqual([fx.rate, fx.asOf, fx.source], [7.3, '2026-01-01', '本地基准快照']);
});

test('历史汇率：周末用前一工作日，查不到的日期不返回', async () => {
  answer = () => ({ rates: { '2026-03-05': { CNY: 7.05 }, '2026-03-06': { CNY: 7.06 } } });
  const rates = await fetchUsdCnyForDates(['2026-03-08', '2026-03-05', '2026-03-30']);
  assert.deepEqual([...rates].sort(), [['2026-03-05', 7.05], ['2026-03-08', 7.06]]);
});

test('发给行情网站的只有仍持有的代码，不含股数和金额', async () => {
  const state = ledger({ transactions: [
    buy('2026-01-01', 'DEMO', 12345, 67.89), buy('2026-01-01', 'GONE', 1, 1), sell('2026-01-02', 'GONE', 1, 1),
    buy('2026-01-01', '912DEMO01', 1000, 1)
  ] });
  assert.deepEqual(collectLedgerSymbols(state), ['DEMO']);
  answer = (_, body) => ({ data: body.filter ? [stock('DEMO', 100)] : [SPX] });
  const live = await fetchLiveUsMarketData(collectLedgerSymbols(state));
  assert.equal(live.ok, true);
  assert.equal(live.quotes.DEMO.price, 100);
  assert.deepEqual(calls.find(c => c.body.filter).body.filter[0].right, ['DEMO']);
  assert.doesNotMatch(JSON.stringify(calls), /12345|67\.89|GONE|912DEMO01/);
});

test('行情：个别代码缺报价时标明缺哪个，断网后用缓存', async () => {
  answer = (_, body) => ({ data: body.filter ? [stock('DEMO', 100)] : [SPX] });
  const partial = await fetchLiveUsMarketData(['DEMO', 'MISS']);
  assert.deepEqual([partial.ok, partial.partial, partial.missing], [false, true, ['MISS']]);
  answer = () => undefined;
  const cached = await fetchLiveUsMarketData(['DEMO']);
  assert.deepEqual([cached.ok, cached.fromCache, cached.quotes.DEMO.price], [false, true, 100]);
});

test('写入报价：较旧的报价和无效价格不会覆盖已有价格', () => {
  const state = ledger({ market: { quotes: { DEMO: { price: 100, quotedAt: 2000 } } } });
  const apply = q => applyLiveMarketToState(state, { ok: true, syncedDate: '2026-01-02', quotes: { DEMO: q } });
  assert.equal(apply({ price: 90, quotedAt: 1000 }), false);
  assert.equal(apply({ price: 0, quotedAt: 3000 }), false);
  assert.equal(state.market.quotes.DEMO.price, 100);
  assert.equal(apply({ price: 110, quotedAt: 3000 }), true);
  assert.equal(state.market.quotes.DEMO.price, 110);
});
