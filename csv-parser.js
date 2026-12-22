/* ==========================================================================
   长线手记 · 嘉信 (Charles Schwab) CSV 容错解析与去重器 (《设计规范 v1》第 6 节)
   - 按列名匹配，忽略未知列
   - 自动跳过首尾账户说明行、"Account Total"、"Total Transactions"、"Cash & Cash Investments"
   - 兼容 "$1,234.56", "-$12.30", "($12.30)" 等负数与金额格式
   - 识别 9 位 CUSIP + "TREASURY BILL" 到期日、股息、NRA Tax Adj 预扣税、MoneyLink 入金
   ========================================================================== */

import { symbolKey } from './finance.js?v=20261222-7';

export function parseCurrencyNumber(raw) {
  if (raw === null || raw === undefined) return 0;
  let str = String(raw).trim();
  if (!str || str === '--' || str === 'N/A') return 0;
  let negative = false;
  if (str.startsWith('(') && str.endsWith(')')) {
    negative = true;
    str = str.slice(1, -1);
  }
  if (str.includes('-')) {
    negative = true;
  }
  const cleaned = str.replace(/[^0-9.]/g, '');
  const val = parseFloat(cleaned);
  if (Number.isNaN(val)) return 0;
  return negative ? -val : val;
}

export function normalizeSchwabDate(raw) {
  if (!raw) return null;
  // 嘉信日期有时写成 "01/15/2026 as of 01/14/2026"
  const firstPart = String(raw).split(/as of/i)[0].trim();
  const mdy = firstPart.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mdy) {
    const mm = mdy[1].padStart(2, '0');
    const dd = mdy[2].padStart(2, '0');
    return `${mdy[3]}-${mm}-${dd}`;
  }
  const iso = firstPart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return firstPart;
  return null;
}

// 嘉信新版持仓表把列名写成 "Qty (Quantity)"、"Mkt Val (Market Value)"，统一取括号里的全称。
function columnName(raw) {
  const name = String(raw).trim().toLowerCase();
  return name.match(/^(?:qty|mkt val) \((quantity|market value)\)$/)?.[1] || name;
}

// 表头前的说明行形如 "Positions for account ... as of 04:10 PM ET, 2026/12/21"
function readAsOfDate(rows) {
  for (const cell of rows.flat()) {
    const ymd = cell.match(/as of\b.*?(\d{4})\/(\d{1,2})\/(\d{1,2})/i);
    if (ymd) return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
    const mdy = cell.match(/as of\b.*?(\d{1,2}\/\d{1,2}\/\d{4})/i);
    if (mdy) return normalizeSchwabDate(mdy[1]);
  }
  return null;
}

function splitCsvLines(text) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cur.trim());
        cur = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && next === '\n') i++;
        row.push(cur.trim());
        if (row.some(cell => cell !== '')) rows.push(row);
        row = [];
        cur = '';
      } else {
        cur += ch;
      }
    }
  }
  if (cur !== '' || row.length > 0) {
    row.push(cur.trim());
    if (row.some(cell => cell !== '')) rows.push(row);
  }
  return rows;
}

function extractMaturityFromDesc(desc) {
  if (!desc) return null;
  const m = desc.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const yr = m[3].length === 2 ? '20' + m[3] : m[3];
    return `${yr}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  return null;
}

export function classifySchwabAction(action, symbol, description) {
  const act = (action || '').toLowerCase();
  const sym = (symbol || '').trim().toUpperCase();
  const desc = (description || '').toUpperCase();

  const isTbill = (/^[A-Z0-9]{9}$/.test(sym) && sym.startsWith('912')) || desc.includes('TREASURY BILL') || desc.includes('US TREASURY');

  if (act.includes('moneylink') || act.includes('wire') || act.includes('funds received') || act.includes('ach') || act.includes('journal')) {
    return 'deposit';
  }
  if (act.includes('nra tax') || act.includes('foreign tax') || act.includes('withholding') || act.includes('tax adj')) {
    return 'tax';
  }
  // 再投资分两行：现金收入（Qual Div Reinvest 等）记为收入，Reinvest Shares 才是买入。
  if (act.includes('dividend') || act.includes('cap gain') || (/\bdiv\b/.test(act) && !act.includes('adj'))) {
    return 'dividend';
  }
  if (act.includes('interest')) {
    return 'interest';
  }
  if (isTbill && (act.includes('buy') || act.includes('sell') || act.includes('redemption') || act.includes('matured'))) {
    return 'tbill';
  }
  if (act.includes('buy') || act.includes('sell') || act.includes('reinvest')) {
    return 'trade';
  }
  return 'other';
}

export function makeTxSignature(date, action, symbol, quantity, amount) {
  const q = Number(quantity || 0).toFixed(4);
  const a = Number(amount || 0).toFixed(2);
  return `${date}|${(action || '').trim().toUpperCase()}|${(symbol || '').trim().toUpperCase()}|${q}|${a}`;
}

function unhandledReason(kind, action) {
  if (/split/i.test(action)) return '拆股或并股，账本股数不会自动调整';
  if (kind === 'tbill') return '短债兑付或卖出，请在「短债到期表」核对到账';
  if (kind === 'trade') return '代码、数量或价格不完整，或为暂不支持的品种（如期权）';
  if (kind === 'deposit') return '没有金额，可能是证券转入或转出';
  return '暂不支持的记录类型';
}

/**
 * 解析嘉信 CSV（自动识别 Transactions 或 Positions 表）并与当前 state 比对生成预览
 */
export function parseSchwabCsvPreview(csvText, currentState, fallbackFx) {
  const rows = splitCsvLines(csvText);
  if (rows.length < 2) {
    throw new Error('CSV 内容为空或格式无法识别');
  }

  // 查找真实表头行（跳过开头说明行）
  let headerIdx = -1;
  let csvType = null;

  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const lowerCols = rows[i].map(columnName);
    if (lowerCols.includes('date') && lowerCols.includes('action') && lowerCols.includes('amount')) {
      headerIdx = i;
      csvType = 'transactions';
      break;
    }
    if (lowerCols.includes('symbol') && lowerCols.includes('quantity') && lowerCols.includes('market value')) {
      headerIdx = i;
      csvType = 'positions';
      break;
    }
  }

  if (headerIdx === -1) {
    throw new Error('未找到嘉信标准列名（需包含 Date/Action/Amount 或 Symbol/Quantity/Market Value）');
  }

  const headers = rows[headerIdx].map(h => h.trim());
  const colIndex = (name) => headers.findIndex(h => columnName(h) === name.toLowerCase());

  if (csvType === 'transactions') {
    const iDate = colIndex('Date');
    const iAction = colIndex('Action');
    const iSym = colIndex('Symbol');
    const iDesc = colIndex('Description');
    const iQty = colIndex('Quantity');
    const iPrice = colIndex('Price');
    const iFees = colIndex('Fees & Comm');
    const iAmt = colIndex('Amount');

    // 按出现次数去重：账本已有几笔就跳过几笔，同日同价的分笔成交不会被合并。
    const existingSigs = new Map();
    const countSig = sig => existingSigs.set(sig, (existingSigs.get(sig) || 0) + 1);
    for (const tx of currentState.transactions || []) {
      countSig(makeTxSignature(tx.date, tx.action, tx.symbol, tx.quantity, tx.amount));
    }
    for (const fl of currentState.capitalFlows || []) {
      countSig(makeTxSignature(fl.date, fl.type === 'withdrawal' ? 'WITHDRAWAL' : 'DEPOSIT', '', 0, fl.amountUsd));
    }
    const oldIncome = new Map();
    for (const dv of currentState.dividends || []) {
      for (const sig of dv.rawSigs || (dv.rawSig ? [dv.rawSig] : [])) countSig(sig);
      if (dv.rawSig && !dv.rawSigs) oldIncome.set(dv.date + '|' + dv.symbol, dv);
    }
    for (const bill of currentState.tbills || []) {
      if (bill.rawSig) countSig(bill.rawSig);
    }

    const newTrades = [];
    const newDeposits = [];
    const newIncomeRaw = [];
    const newTbills = [];
    const unhandled = [];
    const matchedBills = new Set();
    let firstDate = '';
    let lastDate = '';
    let skippedDuplicates = 0;

    for (let r = headerIdx + 1; r < rows.length; r++) {
      const line = rows[r];
      const firstCell = (line[0] || '').toLowerCase();
      if (firstCell.includes('total') || firstCell.includes('transactions for')) continue;

      const action = line[iAction] || '';
      const symbol = (line[iSym] || '').trim().toUpperCase();
      const description = line[iDesc] || '';
      const quantity = Math.abs(parseCurrencyNumber(line[iQty]));
      const price = Math.abs(parseCurrencyNumber(line[iPrice]));
      const fees = Math.abs(parseCurrencyNumber(line[iFees]));
      const amount = parseCurrencyNumber(line[iAmt]);
      const date = normalizeSchwabDate(line[iDate]);
      const skip = reason => unhandled.push({ date: date || line[iDate] || '', action, symbol, description, quantity, amount, reason });
      if (!date || !(Date.parse(date + 'T00:00:00Z') > 0) || new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) {
        if (action) skip('日期无法识别');
        continue;
      }
      firstDate ||= date;
      lastDate = date;

      const kind = classifySchwabAction(action, symbol, description);
      const sig = kind === 'deposit'
        ? makeTxSignature(date, amount < 0 ? 'WITHDRAWAL' : 'DEPOSIT', '', 0, Math.abs(amount))
        : makeTxSignature(date, action, symbol, quantity, amount);

      const old = oldIncome.get(date + '|' + (symbol || 'T-BILL'));
      const legacyMatch = old && (kind === 'tax' ? old.withholdingUsd === Math.abs(amount)
        : ['interest', 'dividend'].includes(kind) && old.grossUsd === amount);
      const sameBill = kind === 'tbill' && (currentState.tbills || []).find(b =>
        !b.rawSig && !matchedBills.has(b) && b.cusip === symbol && b.purchaseDate === date && b.costUsd === Math.abs(amount));
      const known = existingSigs.get(sig) || 0;
      if (known || legacyMatch || sameBill) {
        if (known) existingSigs.set(sig, known - 1);
        else if (sameBill) matchedBills.add(sameBill);
        skippedDuplicates++;
        continue;
      }

      if (kind === 'interest' && amount < 0) {
        skip('利息支出（如融资利息），不计入收入或预扣税');
      } else if (kind === 'trade') {
        if (!/^[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(symbol) || !quantity || !(price || amount)) {
          skip(unhandledReason(kind, action));
          continue;
        }
        newTrades.push({
          id: `csv-tx-${Date.now()}-${r}`,
          date,
          account: 'Schwab',
          action,
          symbol,
          description,
          quantity,
          price: price || (quantity > 0 ? Math.abs(amount) / quantity : 0),
          fees,
          amount,
          fxCnyAtTx: fallbackFx
        });
      } else if (kind === 'deposit' && Math.abs(amount) > 0) {
        newDeposits.push({
          id: `csv-flow-${Date.now()}-${r}`,
          date,
          account: 'Schwab',
          type: amount >= 0 ? 'deposit' : 'withdrawal',
          amountUsd: Math.abs(amount),
          fxCnyAtTx: fallbackFx,
          note: description || action
        });
      } else if (kind === 'dividend' || kind === 'tax' || kind === 'interest') {
        newIncomeRaw.push({ date, action, symbol: symbol || 'T-BILL', description, amount, kind, sig });
      } else if (kind === 'tbill' && action.toLowerCase().includes('buy')) {
        const mat = extractMaturityFromDesc(description) || date;
        const face = quantity >= 100 ? quantity : (quantity > 0 ? quantity * 1000 : Math.round(Math.abs(amount) / 100) * 100);
        const cost = Math.abs(amount);
        const days = Math.max(1, (new Date(mat) - new Date(date)) / 86400000);
        const estYield = cost > 0 ? (((face - cost) / cost) * (365 / days) * 100) : 4.15;
        newTbills.push({
          id: `tb-${symbol}-${mat}`,
          rawSig: sig,
          cusip: symbol || 'TREASURY',
          purchaseDate: date,
          maturityDate: mat,
          faceValueUsd: face || 1000,
          costUsd: cost,
          yieldPct: Number(estYield.toFixed(2))
        });
      } else {
        skip(unhandledReason(kind, action));
      }
    }
    // 嘉信导出从新到旧。同一天先买后卖须按发生顺序写入，否则卖出会找不到持仓。
    if (firstDate >= lastDate) newTrades.reverse();

    // 合并同日期同标的的股息与 NRA Tax Adj 预扣税
    const incomeMap = new Map();
    for (const item of newIncomeRaw) {
      const key = `${item.date}|${item.symbol}`;
      if (!incomeMap.has(key)) {
        incomeMap.set(key, {
          id: `div-${item.date}-${item.symbol}`,
          date: item.date,
          symbol: item.symbol,
          sourceType: item.kind === 'interest' ? 'tbill' : (currentState.settings?.categories?.[item.symbol] === 'core' ? 'core' : 'stock'),
          grossUsd: 0,
          withholdingUsd: 0,
          netUsd: 0,
          rawSigs: [], rawSig: item.sig
        });
      }
      const rec = incomeMap.get(key);
      rec.rawSigs.push(item.sig);
      if (item.kind === 'tax' || item.amount < 0) {
        rec.withholdingUsd += Math.abs(item.amount);
      } else {
        rec.grossUsd += item.amount;
      }
      rec.netUsd = rec.grossUsd - rec.withholdingUsd;
    }

    return {
      csvType: 'transactions',
      headersFound: headers,
      newTrades,
      newDeposits,
      newDividends: Array.from(incomeMap.values()),
      newTbills,
      unhandled,
      skippedDuplicates
    };
  }

  // Positions CSV 解析预览（更新最新行情报价与嘉信现金余额）
  const iSym = colIndex('Symbol');
  const iDesc = colIndex('Description');
  const iQty = colIndex('Quantity');
  const iPrice = colIndex('Price');
  const iMv = colIndex('Market Value');
  const iCost = colIndex('Cost Basis');

  const updatedPositions = [];
  const uncheckedPositions = [];
  const quantities = {};
  const ledgerNames = new Map((currentState.transactions || []).map(tx => [symbolKey(tx.symbol), String(tx.symbol || '').toUpperCase()]));
  let schwabCashUsd = null;

  for (let r = headerIdx + 1; r < rows.length; r++) {
    const line = rows[r];
    const symRaw = (line[iSym] || '').trim();
    if (!symRaw) continue;
    const lowerSym = symRaw.toLowerCase();
    if (/\b(account|positions) total\b/.test(lowerSym)) continue;
    if (lowerSym.includes('cash & cash investments') || lowerSym === 'cash') {
      if (/[0-9]/.test(line[iMv] || '')) schwabCashUsd = parseCurrencyNumber(line[iMv]);
      continue;
    }
    // 期权等品种账本不支持，列出来提示，不影响其他持仓。
    if (!/^[A-Z0-9][A-Z0-9.\-/]{0,11}$/i.test(symRaw)) {
      uncheckedPositions.push({ symbol: symRaw, reason: '期权等暂不支持的品种' });
      continue;
    }
    const symbol = ledgerNames.get(symbolKey(symRaw)) || symRaw.toUpperCase().replace('/', '.');
    const qty = parseCurrencyNumber(line[iQty]);
    const price = parseCurrencyNumber(line[iPrice]);
    const mv = parseCurrencyNumber(line[iMv]);
    const cost = parseCurrencyNumber(line[iCost]);

    updatedPositions.push({
      symbol,
      description: line[iDesc] || symRaw,
      quantity: qty,
      price,
      marketValueUsd: mv,
      costBasisUsd: cost
    });

    if (/^(?=.*\d)[A-Z0-9]{9}$/i.test(symRaw)) {
      uncheckedPositions.push({ symbol, reason: '短债或债券，请在「短债到期表」核对' });
    } else if (!/\d/.test(line[iQty] || '')) {
      uncheckedPositions.push({ symbol, reason: '账单没有写股数' });
    } else {
      quantities[symbol] = (quantities[symbol] || 0) + qty; // 多个账户持有同一只股票时合计
    }
  }

  return {
    csvType: 'positions',
    headersFound: headers,
    updatedPositions,
    uncheckedPositions,
    quantities,
    asOfDate: readAsOfDate(rows.slice(0, headerIdx)),
    schwabCashUsd
  };
}

// 只读取固定的策略字段，不保留说明原文、资金金额、持仓表、备注或文件名。
export function readPlan(text) {
  const lines = text.split(/\r?\n/).map(x=>x.replace(/[*\x60]/g,'').trim());
  const first = re => lines.find(x=>re.test(x)) || '';
  const headers = lines.filter(x=>/^(?:[#]{1,6})?\s*(?:\d+(?:\.\d+)*[.、]?\s*)?核心仓\s*[：:]/.test(x));
  if (headers.length!==1) throw new Error('请保留一个核心仓标题。');
  const core=headers[0];
  const coreSymbol = core.match(/核心仓\s*[：:]\s*([a-zA-Z][a-zA-Z0-9.-]{0,11})(?:[（( \t]|$)/)?.[1]?.toUpperCase();
  const targets = lines.filter(x=>/^目标结构\s*[：:]/.test(x));
  if (targets.length>1) throw new Error('请保留一组配置目标。');
  const target = targets[0] || '';
  const second = target.match(/核心仓\s+([A-Za-z][A-Za-z0-9.-]{0,11})(?:[（( \t]|$)/)?.[1]?.toUpperCase();
  if (!coreSymbol || (second && second!==coreSymbol)) throw new Error('未找到明确且一致的核心仓标题，请手动填写核心代码。');
  const result = {coreSymbol};
  const pct = s=>[...s.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].map(m=>Number(m[1]));
  const parts=pct(target);
  if (/核心仓.*卫星仓.*(?:防守|防御)/.test(target) && parts.length===3 && parts.reduce((a,b)=>a+b,0)===100) {
    result.targets={core:parts[0],satellite:parts[1],cash:parts[2]};
  }
  const day = Number(first(/执行节奏/).match(/每月\s*(\d{1,2})\s*日/)?.[1]);
  if (day>=1 && day<=31) result.monthlyDcaDay=day;
  const bonus = pct(first(/年度奖金分配/));
  if (bonus.length===2 && bonus[0]+bonus[1]===100) result.bonusCorePct=bonus[0];
  const cells = label=>lines.find(x=>x.startsWith('|') && x.split('|')[1]?.includes(label))?.split('|') || [];
  const blue = cells('蓝灯');
  const [dip, end] = pct(blue[2] || '');
  const [deep] = pct(cells('紫灯')[2] || '');
  const [warm,hot]=[...(cells('黄灯')[2] || '').matchAll(/(\d+(?:\.\d+)?)\s*[x×]/gi)].map(m=>Number(m[1]));
  if (dip>0 && dip<deep && deep===end && deep<=100 && warm>0 && hot>warm) result.rules={dip,deep,warm,hot};
  const blueText = blue[3] || '';
  const range = blueText.match(/(\d+(?:\.\d+)?)\s*[x×倍]\s*[-~–—至]\s*(\d+(?:\.\d+)?)\s*[x×倍]/i);
  if (range && +range[1]>=1 && +range[1]<=+range[2] && +range[2]<=5) {
    result.blueMin=+range[1]; result.blueMax=+range[2];
  } else {
    const mults = [...blueText.matchAll(/(\d+(?:\.\d+)?)\s*[x×倍]/gi)].map(m=>Number(m[1])).filter(n=>n>=1 && n<=5);
    if (mults.length>=2) {
      result.blueMin=Math.min(...mults); result.blueMax=Math.max(...mults);
    }
  }
  return result;
}
