/* 行情、交易所延迟标签及日汇率缓存。 */
import { deriveHoldings } from './finance.js?v=20261222-7';

const FX_CACHE_KEY = 'longview_fx_cache_v1';
const QUOTE_CACHE_KEY = 'longview_live_quotes_v1';
const TV_SCAN_URL = 'https://scanner.tradingview.com/america/scan';
const pad = value => String(value).padStart(2, '0');

export function getLocalDateStr(date = new Date()) {
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
}

function cachedValue(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch (_) {
    return null;
  }
}

function cacheValue(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {
    // A blocked or full local store should not stop the current page.
  }
}

export async function fetchDailyUsdCny(fallbackRate = 7.20, forceRefresh = false, fallbackDate) {
  const today = getLocalDateStr();
  const stored = cachedValue(FX_CACHE_KEY);
  const cached = stored && Number(stored.rate) > 0 && stored.fullDate ? stored : null;
  if (!forceRefresh && cached?.fetchedOn === today) {
    return { ...cached, asOf: cached.fullDate };
  }

  const endpoints = [
    'https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY',
    'https://api.frankfurter.app/latest?from=USD&to=CNY'
  ];

  for (const url of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) continue;
      const data = await response.json();
      const rate = Number(data?.rates?.CNY);
      if (!Number.isFinite(rate) || rate <= 1 || !/^\d{4}-\d{2}-\d{2}$/.test(data.date || '')) continue;
      const result = {
        rate, asOf: data.date, fullDate: data.date,
        fetchedOn: today, source: 'Frankfurter ECB'
      };
      cacheValue(FX_CACHE_KEY, result);
      return result;
    } catch (_) {
      // Try the other endpoint before falling back to a cached rate.
    } finally {
      clearTimeout(timer);
    }
  }

  return cached
    ? { ...cached, asOf: cached.fullDate, source: '缓存汇率' }
    : { rate: fallbackRate, asOf: fallbackDate || '', source: '本地基准快照' };
}

export async function fetchHistoricalUsdCny(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) {
    throw new Error('请先选择有效日期');
  }
  const endpoints = [
    `https://api.frankfurter.dev/v1/${dateStr}?base=USD&symbols=CNY`,
    `https://api.frankfurter.app/${dateStr}?from=USD&to=CNY`
  ];
  for (const url of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) continue;
      const data = await response.json();
      const rate = Number(data?.rates?.CNY);
      if (!Number.isFinite(rate) || rate <= 1 || !/^\d{4}-\d{2}-\d{2}$/.test(data.date || '')) continue;
      return { rate, asOf: data.date, source: 'Frankfurter ECB' };
    } catch (_) {
      // Try fallback endpoint.
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('未能获取该日公开参考汇率，可手动填写');
}

// 为一批日期查当日或最近前一工作日的汇率。查不到的日期不返回，由调用方提示。
export async function fetchUsdCnyForDates(dates) {
  const DAY = 86400000;
  const iso = ms => new Date(ms).toISOString().slice(0, 10);
  const wanted = [...new Set(dates)].sort();
  const result = new Map();
  // 每段不超过一年，避免接口对长区间抽样。
  const groups = [];
  for (const d of wanted) {
    const group = groups.at(-1);
    if (group && Date.parse(d) - Date.parse(group[0]) <= 350 * DAY) group.push(d);
    else groups.push([d]);
  }
  await Promise.all(groups.map(async group => {
    const range = iso(Date.parse(group[0]) - 10 * DAY) + '..' + group.at(-1);
    for (const url of [
      `https://api.frankfurter.dev/v1/${range}?base=USD&symbols=CNY`,
      `https://api.frankfurter.app/${range}?from=USD&to=CNY`
    ]) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) continue;
        const rates = (await response.json())?.rates || {};
        const days = Object.keys(rates).filter(d => Number(rates[d]?.CNY) > 1).sort();
        for (const d of group) {
          const day = days.filter(x => x <= d).at(-1);
          if (day && Date.parse(d) - Date.parse(day) <= 10 * DAY) result.set(d, Number(rates[day].CNY));
        }
        if (group.every(d => result.has(d))) return;
      } catch (_) {
        // Try fallback endpoint.
      } finally {
        clearTimeout(timer);
      }
    }
  }));
  return result;
}

function describeDelay(items) {
  const modes = items.map(item => item.updateMode || '');
  const delays = modes.map(mode => Number(/^delayed_streaming_(\d+)$/.exec(mode)?.[1] || 0));
  const longest = Math.max(0, ...delays);
  const known = modes.every((mode, index) => mode === 'streaming' || delays[index] > 0);
  if (longest) {
    const label = '本轮最长标注延迟 ' + Math.ceil(longest / 60) + ' 分钟';
    return known ? label : label + '（部分标的延迟未知）';
  }
  return known && modes.length ? '数据源标注实时' : '报价延迟未知';
}

export function collectLedgerSymbols(appState) {
  if (!appState || typeof appState !== 'object') return [];
  const owned = deriveHoldings(appState).filter(holding => holding.quantity > 1e-8);
  return [...new Set(owned.map(holding => holding.symbol)
    .map(value => String(value || '').trim().toUpperCase())
    .filter(value => /^[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(value)
      && !/^[0-9A-Z]{9}$/.test(value) && value !== 'CASH' && value !== 'USD'))]
    .sort();
}

// 用 UTF-8 字节发送，避免浏览器为字符串载荷自动补上媒体类型。
const scanBody=data=>new TextEncoder().encode(JSON.stringify(data));

const indexRequest = {
  symbols: { tickers: ['SP:SPX'] },
  columns: ['name', 'close', 'change', 'price_52_week_high', 'price_52_week_low', 'update_mode', 'update_time', 'current_session', 'time']
};

function parseIndex(rows) {
  const row = rows?.find(item=>item?.s === 'SP:SPX')?.d;
  const current = Number(row?.[1]);
  const high52w = Number(row?.[3]);
  if (!Number.isFinite(current) || current <= 0 || !Number.isFinite(high52w) || high52w < current) return null;
  return {
    current, high52w, low52w: Number(row[4]) || null, updateMode: row[5] || '',
    dayChangePct: row[2] == null ? null : Number(row[2]),
    session: row[7] || '', sessionStart: Number(row[8])*1000 || null,
    quotedAt: Number(row[6]) * 1000 || null
  };
}

// 分钟轮询仅请求公共指数，不触碰持仓和汇率缓存。
export async function fetchPublicIndex() {
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(), 6000);
  try {
    const res = await fetch(TV_SCAN_URL, {
      method: 'POST', body: scanBody(indexRequest), signal: controller.signal
    });
    return res.ok ? parseIndex((await res.json()).data) : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 只在信息中心请求两项公共指标。独立于持仓请求、五色判定和账本。
export async function fetchMacroQuotes() {
  const names=new Map([['CBOE:VIX','vix'],['TVC:DXY','dxy']]);
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),6500);
  const quotes={};
  try {
    const response=await fetch(TV_SCAN_URL,{
      method:'POST',signal:controller.signal,credentials:'omit',referrerPolicy:'no-referrer',
      body: scanBody({symbols:{tickers:[...names.keys()]},columns:['close','change','update_mode','update_time']})
    });
    if (!response.ok) return quotes;
    const rows=(await response.json())?.data;
    for (const row of Array.isArray(rows)?rows:[]) {
      const key=names.get(row?.s);
      if (!key || !Array.isArray(row.d)) continue;
      const [value,change,mode,seconds]=row.d;
      const time=validStamp(seconds);
      if (!Number.isFinite(value) || value<=0 || !time || time>Date.now()+300000) continue;
      const delta=Number.isFinite(change) && change>-100 ? change : null;
      quotes[key]={value,delta,time,delay:describeDelay([{updateMode:typeof mode==='string'?mode:''}])};
    }
  } catch (_) { /* 失败时由信息中心保留本页上次有效值 */ }
  finally {clearTimeout(timer);}
  return quotes;
}

function validStamp(value) {
  const n=Number(value);
  return n>=946684800 && n<4102444800 ? n*1000 : null;
}

export async function fetchLiveUsMarketData(symbols = []) {
  const requested = [...new Set(symbols
    .map(value => String(value || '').trim().toUpperCase())
    .filter(value => value && !/^[0-9A-Z]{9}$/.test(value) && value !== 'CASH' && value !== 'USD'))];
  const cached = cachedValue(QUOTE_CACHE_KEY);
  const previous = Object.fromEntries(requested.flatMap(symbol =>
    Number(cached?.quotes?.[symbol]?.price) > 0 ? [[symbol, cached.quotes[symbol]]] : []
  ));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  async function scan(payload) {
    const response = await fetch(TV_SCAN_URL, {
      method: 'POST', body: scanBody(payload), signal: controller.signal
    });
    if (response.status===400 && payload.filter && payload.columns.length>stockColumns.length) {
      return scan({...payload,columns:stockColumns});
    }
    if (!response.ok) throw new Error('报价请求失败');
    const result = await response.json();
    return Array.isArray(result?.data) ? result.data : [];
  }

  const stockColumns = ['name', 'exchange', 'close', 'change', 'price_52_week_high', 'price_52_week_low',
    'price_earnings_ttm', 'premarket_close', 'postmarket_close', 'update_mode'];
  const optionalColumns = ['update_time', 'dividends_ex_date_recent', 'dividends_payment_date_recent',
    'dividends_amount_recent', 'dividends_ex_date_upcoming', 'dividends_payment_date_upcoming', 'dividends_amount_upcoming'];
  const [tickers, index] = await Promise.allSettled([
    requested.length ? scan({
      filter: [{ left: 'name', operation: 'in_range', right: requested }],
      options: { lang: 'en' },
      markets: ['america'],
      columns: [...stockColumns,...optionalColumns],
      sort: { sortBy: 'market_cap_basic', sortOrder: 'desc' }
    }) : Promise.resolve([]),
    scan(indexRequest)
  ]);
  clearTimeout(timer);

  const quotes = Object.create(null);
  for (const item of tickers.value || []) {
    const [name, exchange, price, change, high, low, pe, pre, post, mode, stamp, ...events] = item?.d || [];
    const symbol = String(name || '').toUpperCase();
    const close = Number(price);
    if (!requested.includes(symbol) || Object.hasOwn(quotes, symbol) || !Number.isFinite(close) || close <= 0) continue;
    quotes[symbol] = {
      symbol, exchange: exchange || '', price: close,
      quotedAt: validStamp(stamp),
      distributions: [0,3].map(i=>({
        ex: validStamp(events[i]), pay: validStamp(events[i+1]),
        amount: Number(events[i+2])>0 && Number.isFinite(Number(events[i+2])) ? Number(events[i+2]) : null
      })).filter(d=>d.ex || d.pay),
      dayChangePct: change == null ? null : Number(Number(change).toFixed(2)),
      high52w: Number(high) || null, low52w: Number(low) || null, peTtm: Number(pe) || null,
      premarketPrice: Number(pre) || null, postmarketPrice: Number(post) || null, updateMode: mode || ''
    };
  }

  const sp500 = parseIndex(index.value);

  if (!Object.keys(quotes).length && !sp500) {
    const previousIndex = Number(cached?.sp500?.current) > 0 ? cached.sp500 : null;
    if (!Object.keys(previous).length && !previousIndex) {
      return { ok: false, error: '行情接口未返回有效报价' };
    }
    const previouslyMissing = Array.isArray(cached.missing) ? cached.missing : [];
    const missing = new Set(requested.filter(symbol => !Object.hasOwn(previous, symbol)));
    for (const symbol of previouslyMissing) {
      if (requested.includes(symbol) || symbol === '标普 500') missing.add(symbol);
    }
    if (!previousIndex) missing.add('标普 500');
    return {
      ...cached, quotes: previous, sp500: previousIndex, ok: false, fromCache: true,
      missing: [...missing], syncedDate: cached.pulledAt ? cached.syncedDate : ''
    };
  }

  const missing = requested.filter(symbol => !Object.hasOwn(quotes, symbol));
  if (!sp500) missing.push('标普 500');
  const now = new Date();
  const result = {
    ok: missing.length === 0, partial: missing.length > 0, missing,
    quotes: { ...previous, ...quotes }, sp500: sp500 || cached?.sp500 || null,
    syncedAtTime: [pad(now.getHours()), pad(now.getMinutes())].join(':'),
    syncedDate: getLocalDateStr(now),
    pulledAt: now.toISOString(),
    delayLabel: describeDelay([...Object.values(quotes), ...(sp500 ? [sp500] : [])]),
    source: 'TradingView'
  };
  cacheValue(QUOTE_CACHE_KEY, result);
  return result;
}


export function applyLiveMarketToState(appState, liveData) {
  if (!appState || !liveData || !liveData.quotes) return false;
  if (!appState.market) appState.market = { quotes: {}, sp500: {} };
  if (!appState.market.quotes) appState.market.quotes = {};

  let changed = false;
  for (const [sym, q] of Object.entries(liveData.quotes)) {
    const existing = appState.market.quotes[sym] || {
      name: sym,
      category: appState.settings?.categories?.[sym] || 'satellite'
    };
    if (!(Number.isFinite(q?.price) && q.price > 0)) continue;
    if (existing.price>0 && existing.quotedAt && q.quotedAt && q.quotedAt<existing.quotedAt) continue;
    if (liveData.fromCache || liveData.missing?.includes(sym)) {
      if (existing.price > 0) continue;
      existing.origin = '缓存';
      existing.quoteDate = liveData.fromCache ? liveData.syncedDate : '';
    } else {
      existing.origin = '联网';
      existing.quoteDate = liveData.syncedDate;
    }
    existing.price = q.price;
    existing.quotedAt = q.quotedAt || null;
    existing.delayLabel = describeDelay([q]);
    if (q.distributions?.length) {
      existing.distributions = q.distributions;
      existing.distributionDate = existing.quoteDate;
    }
    existing.dayChangePct = Number.isFinite(q.dayChangePct) ? q.dayChangePct : null;
    if (q.high52w) existing.high52w = q.high52w;
    if (q.low52w) existing.low52w = q.low52w;
    if (q.peTtm) existing.peTtm = q.peTtm;
    if (Object.hasOwn(q, 'premarketPrice')) existing.premarketPrice = q.premarketPrice;
    if (Object.hasOwn(q, 'postmarketPrice')) existing.postmarketPrice = q.postmarketPrice;
    appState.market.quotes[sym] = existing;
    changed = true;
  }

  if (liveData.sp500 && !((liveData.fromCache || liveData.missing?.includes('标普 500')) && appState.market.sp500?.current > 0)) {
    const sp = appState.market.sp500 || {};
    const incoming = liveData.sp500;
    if (incoming.quotedAt && sp.quotedAt && incoming.quotedAt < sp.quotedAt) return changed;
    sp.quotedAt = incoming.quotedAt || null;
    sp.session = incoming.session || '';
    sp.sessionStart = incoming.sessionStart || null;
    sp.updateMode = incoming.updateMode || '';
    sp.indexSource = 'TradingView';
    sp.current = incoming.current;
    if (liveData.sp500.high52w) sp.high52w = liveData.sp500.high52w;
    sp.dayChangePct = liveData.sp500.dayChangePct;
    // 基于一致预期远期 EPS 基准动态推算实时远期 P/E
    const epsBase = Number(sp.forwardEpsConsensus);
    if (epsBase > 0) {
      sp.forwardPe = Number((sp.current / epsBase).toFixed(1));
    }
    else delete sp.forwardPe;
    sp.indexDate = liveData.syncedDate || '';
    sp.cached = Boolean(liveData.fromCache || liveData.missing?.includes('标普 500'));
    appState.market.sp500 = sp;
    changed = true;
  }

  if (changed && liveData.ok && !liveData.fromCache && liveData.syncedDate) {
    appState.market.asOf = liveData.syncedDate;
  }
  return changed;
}

// 同一模块也用作当前站点目录下的离线工作线程。仅处理固定公开文件的 GET 请求。
if (typeof ServiceWorkerGlobalScope !== 'undefined' && self instanceof ServiceWorkerGlobalScope) {
  const scope = self.registration.scope;
  const prefix = 'longview-shell-' + new URL(scope).pathname + '@';
  const bucket = prefix + '20261222-7';
  const files = ['index.html','tokens.css','main.css','app.js','portfolio.json','market-fx.js',
    'finance.js','charts.js','csv-parser.js','cloud-sync.js','schwab_positions_sample.csv','schwab_transactions_sample.csv'];
  const allow = new Set(files.map(name=>new URL(name,scope).href));
  self.addEventListener('install',event=>{
    event.waitUntil((async()=>{
      const cache=await caches.open(bucket);
      await cache.addAll([...allow].map(url=>new Request(url,{cache:'reload',credentials:'omit'})));
      await self.skipWaiting();
    })());
  });
  self.addEventListener('activate',event=>{
    event.waitUntil((async()=>{
      for (const key of await caches.keys()) if (key.startsWith(prefix) && key!==bucket) await caches.delete(key);
      await self.clients.claim();
    })());
  });
  self.addEventListener('fetch',event=>{
    const req=event.request;
    if (req.method!=='GET') return;
    const url=new URL(req.url);
    if (url.origin!==self.location.origin) return;
    const bare=url.origin+url.pathname;
    const key=bare===scope ? scope+'index.html' : bare;
    if (!allow.has(key)) return;
    const response=(async()=>{
      const cache=await caches.open(bucket);
      const cached=await cache.match(key);
      const controller=new AbortController();
      const timer=cached ? setTimeout(()=>controller.abort(),3500) : 0;
      try {
        const remote=await fetch(req,cached ? {signal:controller.signal} : undefined);
        if (remote.ok && !remote.redirected) return {remote,copy:remote.clone()};
        if (remote.status<500) return {remote};
      } catch (_) {}
      finally { if (timer) clearTimeout(timer); }
      return {remote:cached || Response.error()};
    })();
    event.respondWith(response.then(data=>data.remote));
    event.waitUntil(response.then(async({copy})=>{
      if (copy && (!url.search || /^\?v=[a-z0-9-]+$/i.test(url.search))) {
        const cache=await caches.open(bucket);
        await cache.put(key,copy);
      }
    }).catch(()=>{}));
  });
}
