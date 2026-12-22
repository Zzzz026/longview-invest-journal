/* ==========================================================================
   长线手记 · 极简原生 SVG 图表 (严格落实《设计规范 v1》第 5、8 节)
   - 不要网格竖线，只保留 3 条浅色横线
   - 累计投入：--line-invested 虚线阶梯线；市值：--accent 2px 实线
   - 持仓详情图：标出买入圆点（面积映射金额）与哨兵参考横线
   - 收入页：同一主色系三档深浅月度柱状图
   ========================================================================== */

import { formatMoney } from './finance.js?v=20261222-4';
const safeDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '—';

/**
 * 首页折叠图：累计投入 (阶梯虚线) vs 组合市值 (2px 实线)
 */
export function renderInvestedVsValueSvg(snapshots, currency, fx) {
  if (!Array.isArray(snapshots) || snapshots.length < 2) {
    return `<div class="muted" style="padding:18px 0; text-align:center; font-size:12px;">记录满 2 个估值日期后自动生成对比曲线</div>`;
  }

  const mult = currency === 'CNY' ? fx : 1;
  const pts = snapshots.map(s => ({
    date: safeDate(s.date),
    inv: (Number(s.investedUsd) || 0) * mult,
    val: (Number(s.valueUsd) || 0) * mult
  }));

  const W = 760;
  const H = 132;
  const padL = 8;
  const padR = 64;
  const padT = 14;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const allVals = pts.flatMap(p => [p.inv, p.val]);
  const minV = Math.min(...allVals) * 0.92;
  const maxV = Math.max(...allVals) * 1.06 || 100;

  const xAt = (idx) => padL + (pts.length === 1 ? plotW / 2 : (idx / (pts.length - 1)) * plotW);
  const yAt = (v) => padT + plotH - ((v - minV) / (maxV - minV || 1)) * plotH;

  // 3 条浅色横线（无任何竖线）
  const gridYs = [0.15, 0.5, 0.85].map(r => padT + plotH * r);
  const gridLines = gridYs
    .map(y => `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="1" />`)
    .join('');

  // 累计投入阶梯虚线
  let stepD = `M ${xAt(0).toFixed(1)} ${yAt(pts[0].inv).toFixed(1)}`;
  for (let i = 1; i < pts.length; i++) {
    const xPrevEnd = xAt(i).toFixed(1);
    const yPrev = yAt(pts[i - 1].inv).toFixed(1);
    const yCurr = yAt(pts[i].inv).toFixed(1);
    stepD += ` L ${xPrevEnd} ${yPrev} L ${xPrevEnd} ${yCurr}`;
  }

  // 市值 2px 实线
  const valD = pts
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(p.val).toFixed(1)}`)
    .join(' ');

  const circles = pts
    .map((p, i) => {
      const cx = xAt(i).toFixed(1);
      const cy = yAt(p.val).toFixed(1);
      const tip = `${p.date} · 市值 ${formatMoney(p.val, currency)} / 累计投入 ${formatMoney(p.inv, currency)}`;
      return `<g>
        <circle cx="${cx}" cy="${cy}" r="3.5" fill="var(--accent)" />
        <title>${tip}</title>
      </g>`;
    })
    .join('');

  const last = pts[pts.length - 1];
  let yLastVal = yAt(last.val);
  let yLastInv = yAt(last.inv);
  if (Math.abs(yLastInv - yLastVal) < 16) {
    if (yLastInv <= yLastVal) {
      yLastInv = Math.max(12, yLastVal - 9);
      yLastVal = yLastInv + 16;
    } else {
      yLastVal = Math.max(12, yLastVal - 6);
      yLastInv = yLastVal + 16;
    }
  }

  return `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:126px; display:block; overflow:visible;">
      ${gridLines}
      <path d="${stepD}" fill="none" stroke="var(--line-invested)" stroke-width="1.5" stroke-dasharray="4 3" />
      <path d="${valD}" fill="none" stroke="var(--accent)" stroke-width="2" />
      ${circles}
      <text x="${W - padR + 6}" y="${(yLastVal + 3).toFixed(1)}" fill="var(--accent)" font-size="11.5">市值</text>
      <text x="${W - padR + 6}" y="${(yLastInv + 3).toFixed(1)}" fill="var(--text-2)" font-size="11.5">累计投入</text>
      <text x="${padL}" y="${H - 4}" fill="var(--text-2)" font-size="11" class="num">${pts[0].date}</text>
      <text x="${W - padR}" y="${H - 4}" fill="var(--text-2)" font-size="11" text-anchor="end" class="num">${last.date}</text>
    </svg>
  `;
}

/**
 * 持仓详情页：价格与买入点位标注图（小圆点大小代表买入金额 + 哨兵线）
 */
export function renderHoldingPriceSvg(holding) {
  const W = 720;
  const H = 156;
  const padL = 10;
  const padR = 88;
  const padT = 16;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const points = [];
  for (const b of holding.buys || []) {
    points.push({ date: safeDate(b.date), price: b.price, buyUsd: b.amountUsd });
  }
  if (holding.quoted) points.push({ date: safeDate(holding.quoteDate), price: holding.currentPrice, buyUsd: 0 });
  if (points.length < 2) return '<p class="muted">记录更多成交或报价后显示点位。</p>';

  const refPrices = points.map(p => p.price);
  if (holding.avgCostUsd > 0) refPrices.push(holding.avgCostUsd);
  if (holding.sentinelAddBelow) refPrices.push(holding.sentinelAddBelow);

  const minP = Math.min(...refPrices) * 0.94;
  const maxP = Math.max(...refPrices) * 1.06 || 100;

  const xAt = (i) => padL + (i / (points.length - 1)) * plotW;
  const yAt = (p) => padT + plotH - ((p - minP) / (maxP - minP || 1)) * plotH;

  const gridLines = [0.2, 0.55, 0.9]
    .map(r => {
      const y = padT + plotH * r;
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="1" />`;
    })
    .join('');

  const lineD = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(p.price).toFixed(1)}`)
    .join(' ');

  let refLines = '';
  if (holding.avgCostUsd > 0) {
    const yAvg = yAt(holding.avgCostUsd).toFixed(1);
    refLines += `
      <line x1="${padL}" y1="${yAvg}" x2="${W - padR}" y2="${yAvg}" stroke="var(--line-invested)" stroke-width="1" stroke-dasharray="3 3" />
      <text x="${W - padR + 6}" y="${Number(yAvg) + 3}" fill="var(--text-2)" font-size="11" class="num">均价 $${holding.avgCostUsd.toFixed(2)}</text>
    `;
  }
  if (holding.sentinelAddBelow) {
    const yAdd = yAt(holding.sentinelAddBelow).toFixed(1);
    refLines += `
      <line x1="${padL}" y1="${yAdd}" x2="${W - padR}" y2="${yAdd}" stroke="var(--warn)" stroke-width="1" stroke-dasharray="4 3" />
      <text x="${W - padR + 6}" y="${Number(yAdd) + 3}" fill="var(--warn)" font-size="11" class="num">补仓线 $${Number(holding.sentinelAddBelow).toFixed(0)}</text>
    `;
  }

  const maxBuy = Math.max(500, ...points.map(p => p.buyUsd || 0));
  const dots = points
    .map((p, i) => {
      const cx = xAt(i).toFixed(1);
      const cy = yAt(p.price).toFixed(1);
      if (p.buyUsd > 0) {
        const r = (4.5 + (p.buyUsd / maxBuy) * 4.5).toFixed(1);
        return `<g>
          <circle cx="${cx}" cy="${cy}" r="${r}" fill="var(--accent)" stroke="var(--surface)" stroke-width="1.5" />
          <title>${p.date} 买入 $${p.buyUsd.toFixed(2)} @ $${p.price.toFixed(2)}</title>
        </g>`;
      }
      return `<circle cx="${cx}" cy="${cy}" r="3" fill="var(--text)" />`;
    })
    .join('');

  return `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:152px; display:block;">
      ${gridLines}
      ${refLines}
      <path d="${lineD}" fill="none" stroke="var(--accent)" stroke-width="2" />
      ${dots}
      <text x="${padL}" y="${H - 4}" fill="var(--text-2)" font-size="11" class="num">${points[0].date}</text>
      <text x="${W - padR}" y="${H - 4}" fill="var(--text-2)" font-size="11" text-anchor="end" class="num">${points[points.length - 1].date}</text>
    </svg>
  `;
}

/**
 * 收入页：同一色系三档深浅按月堆叠柱状图（核心 ETF 股息 / 个股股息 / T-bill 利息）
 */
export function renderMonthlyIncomeBarsSvg(dividends, currency, fx) {
  if (!Array.isArray(dividends) || dividends.length === 0) {
    return `<div class="muted" style="padding:26px 0; text-align:center; font-size:12.5px;">暂无已入账股息或国库券利息（导入含股息/利息的嘉信 CSV 后自动绘制月度柱状图）</div>`;
  }

  const mult = currency === 'CNY' ? fx : 1;
  const byMonth = new Map();
  for (const d of dividends) {
    const ym = safeDate(d.date).slice(0, 7);
    if (ym === '—') continue;
    if (!byMonth.has(ym)) byMonth.set(ym, { ym, core: 0, stock: 0, tbill: 0 });
    const bucket = byMonth.get(ym);
    const net = Math.max(0, Number(d.netUsd) || 0) * mult;
    if (d.sourceType === 'tbill') bucket.tbill += net;
    else if (d.sourceType === 'core') bucket.core += net;
    else bucket.stock += net;
  }

  const list = Array.from(byMonth.values()).sort((a, b) => a.ym.localeCompare(b.ym)).slice(-12);
  const maxTotal = Math.max(1, ...list.map(m => m.core + m.stock + m.tbill));

  const W = 720;
  const H = 160;
  const padT = 16;
  const padB = 26;
  const plotH = H - padT - padB;
  const colW = Math.min(44, Math.floor((W - 40) / Math.max(1, list.length) * 0.55));

  const gridLines = [0.2, 0.6, 1.0]
    .map(r => `<line x1="12" y1="${(padT + plotH * r).toFixed(1)}" x2="${W - 12}" y2="${(padT + plotH * r).toFixed(1)}" stroke="var(--border)" stroke-width="1" />`)
    .join('');

  const bars = list
    .map((m, idx) => {
      const step = (W - 40) / list.length;
      const cx = 20 + step * idx + step / 2;
      const x = cx - colW / 2;

      const hCore = (m.core / maxTotal) * plotH;
      const hStock = (m.stock / maxTotal) * plotH;
      const hTbill = (m.tbill / maxTotal) * plotH;

      const yCore = padT + plotH - hCore;
      const yStock = yCore - hStock;
      const yTbill = yStock - hTbill;

      const total = m.core + m.stock + m.tbill;
      return `<g>
        <rect x="${x.toFixed(1)}" y="${yCore.toFixed(1)}" width="${colW}" height="${hCore.toFixed(1)}" fill="var(--accent)" />
        <rect x="${x.toFixed(1)}" y="${yStock.toFixed(1)}" width="${colW}" height="${hStock.toFixed(1)}" fill="var(--accent-mid)" />
        <rect x="${x.toFixed(1)}" y="${yTbill.toFixed(1)}" width="${colW}" height="${hTbill.toFixed(1)}" fill="var(--accent-soft)" />
        <text x="${cx.toFixed(1)}" y="${H - 7}" fill="var(--text-2)" font-size="11" text-anchor="middle" class="num">${m.ym.slice(2)}</text>
        <title>${m.ym} 税后实收 ${formatMoney(total, currency)}</title>
      </g>`;
    })
    .join('');

  return `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:156px; display:block;">
      ${gridLines}
      ${bars}
    </svg>
  `;
}
