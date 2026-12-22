// 更新 index.html 内的公开数据（macroData）：FactSet 远期估值、国债收益率、利率区间、CPI、PCE、就业。
// 由 .github/workflows/update-market-data.yml 定时运行。本机试跑：node scripts/update-market-data.mjs --dry-run
// 各来源互不影响：取不到或核对不通过的，保留原值并写入日志，不会猜测或填零。
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const DAY = 86400000;
const BLOCK = /(<script type="application\/json" id="macroData">\r?\n)([^<]+)(<\/script>)/;
const FACTSET = 'https://advantage.factset.com/hubfs/Website/Resources%20Section/Research%20Desk/Earnings%20Insight/EarningsInsight_';
const H15 = 'https://www.federalreserve.gov/releases/h15/';
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const addDays = (date, n) => iso(Date.parse(date) + n * DAY);
const daysBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / DAY;
const round = (n, dp) => Number(n.toFixed(dp));
const fail = message => { throw new Error(message); };
export const easternDay = (now = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);

async function request(url, options = {}) {
  let last;
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise(done => setTimeout(done, 2000 * i));
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000), ...options,
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; market-data-updater)', ...options.headers } });
      if (res.ok || res.status === 404) return res;
      last = new Error(`${new URL(url).hostname} 返回 ${res.status}`);
    } catch (error) { last = new Error(`${new URL(url).hostname} 连接失败：${error.cause?.code || error.message}`); }
  }
  throw last;
}
async function text(url, options) {
  const res = await request(url, options);
  return res.ok ? res.text() : fail(`${new URL(url).hostname} 返回 ${res.status}`);
}

/* ---------- FactSet 周报 ---------- */
export function parseFactset(raw) {
  const body = raw.replace(/\s+/g, ' ');
  const multiples = [...body.matchAll(/forward 12-month P\/E ratio (?:for the S&P 500 )?is (\d+\.\d)\b/gi)].map(m => Number(m[1]));
  // 只认“高于/低于收盘价”的句子。年末几期还会写明年的预测收盘价，不能混入。
  const closes = [...body.matchAll(/(?:above|below) (?:the|yesterday.s) closing price of (\d{1,2},?\d{3}\.\d{2})/gi)].map(m => Number(m[1].replace(',', '')));
  if (!multiples.length || !closes.length) fail('周报里找不到远期市盈率或收盘点数，版式可能变了');
  if (new Set(multiples).size > 1 || new Set(closes).size > 1) fail('周报内前后数字不一致');
  const [multiple] = multiples, [close] = closes;
  if (multiple < 8 || multiple > 45) fail(`远期市盈率 ${multiple} 超出合理范围`);
  return { multiple, close };
}

// 与上一期反推的每股收益相比，跳动过大多半是读错了，交给人看。
export function checkEstimate(next, old) {
  if (!old) return next;
  const change = Math.abs(next.close / next.multiple / (old.close / old.multiple) - 1);
  const limit = 0.05 + 0.01 * Math.max(0, daysBetween(old.date, next.date) / 7);
  if (change > limit) fail(`反推每股收益较上期变动 ${(change * 100).toFixed(1)}%，需人工核对`);
  return next;
}

async function updateEstimate(data, today) {
  const old = data.estimate;
  // 周报一般周五发布，遇假日会提前。文件名末尾带 A 的是同日修订版，优先使用。
  for (let date = today; date >= old.date && daysBetween(date, today) <= 21; date = addDays(date, -1)) {
    const [y, m, d] = date.split('-');
    for (const suffix of ['A', '']) {
      if (date === old.date && (!suffix || old.revised)) continue;
      const res = await request(`${FACTSET}${m}${d}${y.slice(2)}${suffix}.pdf`);
      if (!res.ok) continue;
      const dir = await mkdtemp(join(tmpdir(), 'factset-'));
      try {
        const file = join(dir, 'report.pdf');
        await writeFile(file, Buffer.from(await res.arrayBuffer()));
        const parsed = parseFactset(execFileSync('pdftotext', [file, '-'], { encoding: 'utf8', maxBuffer: 1 << 26 }));
        return checkEstimate({ date, ...parsed, ...(suffix ? { revised: true } : {}) }, old);
      } finally { await rm(dir, { recursive: true, force: true }); }
    }
  }
  return old;
}

/* ---------- 国债收益率 H.15 ---------- */
// 联邦假日。周六的假日美联储不调休，周日的顺延到周一。
export function isFederalHoliday(date) {
  const [y, m, d] = date.split('-').map(Number);
  const week = new Date(date).getUTCDay();
  const fixed = [[1, 1], [6, 19], [7, 4], [11, 11], [12, 25]];
  if (fixed.some(([fm, fd]) => (m === fm && d === fd) || (week === 1 && addDays(date, -1) === iso(Date.UTC(y, fm - 1, fd))))) return true;
  const nth = Math.ceil(d / 7);
  return (week === 1 && ((m === 1 && nth === 3) || (m === 2 && nth === 3) || (m === 5 && d > 24) || (m === 9 && nth === 1) || (m === 10 && nth === 2)))
    || (week === 4 && m === 11 && nth === 4);
}
export function nextBusinessDay(date) {
  let next = addDays(date, 1);
  while ([0, 6].includes(new Date(next).getUTCDay()) || isFederalHoliday(next)) next = addDays(next, 1);
  return next;
}

const plain = html => html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ').trim();
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function longDate(value) {
  const m = /(?:([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}),? (\d{4}))|(?:(\d{4}) ([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}))/.exec(value);
  if (!m) return null;
  const month = MONTHS.indexOf((m[1] || m[5]).toLowerCase());
  return month < 0 ? null : iso(Date.UTC(Number(m[3] || m[4]), month, Number(m[2] || m[6])));
}
export function parseH15(html) {
  const released = longDate(plain(html).match(/Release [Dd]ate:? ?(.{0,40})/)?.[1] || '');
  const rows = [...html.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map(row =>
    [...row[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(cell => plain(cell[1])));
  const dates = rows.map(r => r.map(longDate).filter(Boolean)).find(r => r.length >= 3);
  const start = rows.findIndex(r => /^Nominal/i.test(r[0] || ''));
  if (!released || !dates || start < 0) fail('H.15 页面版式可能变了');
  const read = name => (rows.slice(start).find(r => r[0]?.toLowerCase() === name) || fail('H.15 缺少 ' + name)).slice(1);
  const two = read('2-year'), ten = read('10-year');
  if (two.length !== dates.length || ten.length !== dates.length) fail('H.15 日期与数值对不上');
  const number = v => /^-?\d+\.\d+$/.test(v) ? Number(v) : null; // 休市日是 n.a. 或 ND
  const days = dates.map((date, i) => ({ date, pair: [number(two[i]), number(ten[i])] }))
    .filter(x => x.pair.every(n => n !== null)).sort((a, b) => a.date < b.date ? -1 : 1);
  if (days.length < 2) fail('H.15 有效日期不足两天');
  const [previous, latest] = days.slice(-2);
  return { period: latest.date, released, next: nextBusinessDay(released), latest: latest.pair, previous: previous.pair };
}

/* ---------- 月度序列：FRED 与劳工统计局 ---------- */
export function parseFred(csv) {
  const lines = csv.trim().split(/\r?\n/);
  if (!/^(observation_date|DATE),/.test(lines[0])) fail('FRED 返回的不是数据表');
  return new Map(lines.slice(1).map(l => l.split(',')).filter(([d, v]) => /^\d{4}-\d\d-\d\d$/.test(d) && v !== '' && Number.isFinite(Number(v)))
    .map(([d, v]) => [d, Number(v)]));
}
const fred = async (id, from) => parseFred(await text(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${from}`));
const byMonth = map => new Map([...map].map(([d, v]) => [d.slice(0, 7), v]));

export function parseBls(json, ids) {
  if (json?.status !== 'REQUEST_SUCCEEDED') fail('劳工统计局接口未成功：' + (json?.message?.[0] || '未知原因'));
  return ids.map(id => {
    const rows = json.Results?.series?.find(s => s.seriesID === id)?.data || [];
    const map = new Map(rows.filter(r => /^M(0[1-9]|1[0-2])$/.test(r.period) && r.value !== '' && Number.isFinite(Number(r.value)))
      .map(r => [`${r.year}-${r.period.slice(1)}`, Number(r.value)]));
    return map.size ? map : fail('劳工统计局缺少序列 ' + id);
  });
}
// 先用劳工统计局原始数据；公用网络常触发其每日次数上限，此时改用 FRED 转载的同一序列。
async function labor(pairs, today) {
  const year = Number(today.slice(0, 4));
  try {
    const raw = await text('https://api.bls.gov/publicAPI/v1/timeseries/data/', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seriesid: pairs.map(p => p[0]), startyear: String(year - 2), endyear: String(year) })
    });
    return parseBls(JSON.parse(raw), pairs.map(p => p[0]));
  } catch (error) {
    console.log('  改用 FRED：' + error.message);
    return Promise.all(pairs.map(async p => byMonth(await fred(p[1], `${year - 2}-01-01`))));
  }
}

const shift = (month, n) => { const [y, m] = month.split('-').map(Number); return iso(Date.UTC(y, m - 1 + n, 1)).slice(0, 7); };
// 缺少可比月份时返回 null，不推算。
export function pctChange(map, month, lag) {
  const now = map.get(month), then = map.get(shift(month, -lag));
  return now > 0 && then > 0 ? round((now / then - 1) * 100, 1) : null;
}
const difference = (map, month) => map.has(month) && map.has(shift(month, -1)) ? round(map.get(month) - map.get(shift(month, -1)), 0) : null;

export function monthly(old, maps, calc, calendar, today) {
  // 各序列都有数据的最新月份。
  const period = [...maps[0].keys()].filter(m => maps.every(x => x.has(m))).sort().at(-1);
  if (!period || period < old.period) fail('来源的最新月份早于现有数据');
  const latest = calc(period);
  if (latest.some(n => n === null)) fail(`${period} 缺少可比月份，无法计算`);
  const previous = calc(shift(period, -1));
  // 同一期只在修订了数值时改动，发布日期不变。日历里没有的发布日，记为首次取到的日期。
  const released = period === old.period ? old.released
    : calendar.filter(d => d <= today && d > old.released).at(-1) || today;
  return { period, released, latest, previous };
}

async function updateCpi(data, today) {
  const maps = await labor([['CUUR0000SA0', 'CPIAUCNS'], ['CUUR0000SA0L1E', 'CPILFENS'], ['CUSR0000SA0', 'CPIAUCSL'], ['CUSR0000SA0L1E', 'CPILFESL']], today);
  return monthly(data.series.cpi, maps, m => [pctChange(maps[0], m, 12), pctChange(maps[1], m, 12), pctChange(maps[2], m, 1), pctChange(maps[3], m, 1)], data.calendar.cpi, today);
}
async function updateJobs(data, today) {
  const maps = await labor([['CES0000000001', 'PAYEMS'], ['LNS14000000', 'UNRATE']], today);
  return monthly(data.series.jobs, maps, m => [difference(maps[0], m), maps[1].get(m) ?? null], data.calendar.jobs, today);
}
async function updatePce(data, today) {
  const from = `${Number(today.slice(0, 4)) - 2}-01-01`;
  const maps = await Promise.all(['PCEPI', 'PCEPILFE'].map(async id => byMonth(await fred(id, from))));
  return monthly(data.series.pce, maps, m => maps.map(x => pctChange(x, m, 12)), data.calendar.pce, today);
}

/* ---------- 联邦基金目标区间 ---------- */
// 新区间在议息结束次日生效，所以要等到有次日的数据才算这次会议的结果。
export function fedDecision(old, lower, upper, meetings) {
  const days = [...lower.keys()].filter(d => upper.has(d)).sort();
  const meeting = meetings.filter(d => d > old.released && days.some(x => x > d)).at(-1);
  if (!meeting) {
    const now = days.at(-1);
    if (now > old.period && (lower.get(now) !== old.latest[0] || upper.get(now) !== old.latest[1])) fail('利率区间在日历以外的日期变了，需人工核对');
    return old;
  }
  const before = days.filter(d => d <= meeting).at(-1), after = days.find(d => d > meeting);
  if (!before) fail('缺少议息前的利率区间');
  return { period: meeting, released: meeting, latest: [lower.get(after), upper.get(after)], previous: [lower.get(before), upper.get(before)] };
}
async function updateFed(data) {
  const from = addDays(data.series.fed.released, -10);
  const [lower, upper] = await Promise.all([fred('DFEDTARL', from), fred('DFEDTARU', from)]);
  return fedDecision(data.series.fed, lower, upper, data.calendar.fed);
}
async function updateRates(data) {
  const next = parseH15(await text(H15));
  return next.period < data.series.rates.period ? fail('来源日期早于现有数据') : next;
}

/* ---------- 汇总 ---------- */
// 单次取数失败不报警。数据真正过期才让任务失败，由 GitHub 发邮件提醒。
export function overdue(data, today) {
  const late = [];
  if (daysBetween(data.estimate.date, today) > 21) late.push('FactSet 估值');
  if (daysBetween(data.series.rates.next, today) > 5) late.push('国债收益率');
  for (const [key, name] of [['cpi', 'CPI'], ['jobs', '就业'], ['pce', 'PCE'], ['fed', '利率区间']]) {
    const { released } = data.series[key];
    const due = data.calendar[key].find(d => d > released);
    // 议息日历按年列出。月度日历用完后，按发布间隔判断。
    if (due ? daysBetween(due, today) > 5 : daysBetween(released, today) > (key === 'fed' ? 70 : 45)) late.push(name);
  }
  return late;
}

export function render(data) {
  const line = object => Object.entries(object).map(([k, v]) => `    "${k}": ${JSON.stringify(v)}`).join(',\n');
  return `{\n  "version": ${data.version},\n  "calendarChecked": ${JSON.stringify(data.calendarChecked)},\n` +
    `  "estimate": ${JSON.stringify(data.estimate)},\n  "calendar": {\n${line(data.calendar)}\n  },\n  "series": {\n${line(data.series)}\n  }\n}\n`;
}
export const readBlock = html => JSON.parse(html.match(BLOCK)?.[2] || fail('index.html 里找不到 macroData'));
export const writeBlock = (html, data) => html.replace(BLOCK, (_, open, __, close) =>
  open + (open.endsWith('\r\n') ? render(data).replaceAll('\n', '\r\n') : render(data)) + close); // 保持原有换行格式

async function main() {
  const file = new URL('../index.html', import.meta.url);
  const html = await readFile(file, 'utf8');
  const data = readBlock(html), before = JSON.stringify(data), today = easternDay();
  const jobs = [
    ['FactSet 估值', updateEstimate, v => { data.estimate = v; }],
    ['国债收益率', updateRates, v => { data.series.rates = v; }],
    ['利率区间', updateFed, v => { data.series.fed = v; }],
    ['CPI', updateCpi, v => { data.series.cpi = v; }],
    ['PCE', updatePce, v => { data.series.pce = v; }],
    ['就业', updateJobs, v => { data.series.jobs = v; }]
  ];
  for (const [name, run, save] of jobs) {
    try {
      const value = await run(data, today);
      save(value);
      console.log(`${name}：${JSON.stringify(value)}`);
    } catch (error) { console.log(`::warning::${name}未更新，保留原值。${error.message}`); }
  }
  if (JSON.stringify(data) === before) console.log('没有新数据。');
  else {
    data.version++;
    if (!process.argv.includes('--dry-run')) await writeFile(file, writeBlock(html, data));
    console.log('已更新到第 ' + data.version + ' 版。');
  }
  const late = overdue(data, today);
  if (late.length) {
    console.log(`::error::${late.join('、')}已过期，请查看上面的原因。`);
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
