/**
 * 特惠套餐权益的正式结算单。
 *
 * 口径（2026-11-26 定）：合作方按**核销次数**结算 —— 应结金额 = 核销次数 × 核销点单价，
 * 与套餐售价、订单金额无关。所以结算单里没有「分成比例」这种东西，
 * 只有「这一期在你家核了多少次、每次多少钱、合计多少」。
 *
 * 三个必须守住的点：
 *   ① 同一笔核销不能被两张有效结算单重复计费 —— 生成时排除已被有效单据覆盖的流水；
 *   ② 单价用**生成时的快照** —— 事后调价不影响已出的单；
 *   ③ 已付款的单不能作废 —— 钱已经出去，只能走红冲（另行开负数单据），不在这里硬删。
 *
 * 单据状态：draft 草稿 → confirmed 已确认 → paid 已付款；draft/confirmed 可 void 作废。
 */
import { fail } from './domain.mjs';
import { entitlementKinds, venueTypeLabels } from './package-entitlements.mjs';

const now = () => new Date().toISOString();
const int = (value, fallback = 0) => { const n = Number(value); return Number.isFinite(n) ? Math.round(n) : fallback; };
const day = value => value ? new Date(value).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '';
const dateOnly = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : '';

/** 已被有效结算单覆盖的核销流水：作废的单放回池子，可以重新结算 */
function settledIds(store, exceptId = '') {
  const ids = new Set();
  for (const row of store.all('packageSettlements')) {
    if (row.id === exceptId || row.status === 'void') continue;
    for (const line of row.lines || []) if (line.redemptionId) ids.add(line.redemptionId);
  }
  return ids;
}

/** 某场所在某期间内、还没被结算过的核销流水 */
export function settleableRedemptions(store, venueId, start, end, exceptId = '') {
  const taken = settledIds(store, exceptId);
  return store.all('entitlementRedemptions')
    .filter(row => row.venueId === venueId && !taken.has(row.id))
    .filter(row => { const d = day(row.at); return d >= start && d <= end; })
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

function nextNo(store, start) {
  const prefix = 'JS-' + start.slice(0, 4) + start.slice(5, 7) + '-';
  const used = store.all('packageSettlements').filter(row => String(row.no || '').startsWith(prefix)).length;
  return prefix + String(used + 1).padStart(3, '0');
}

/**
 * 生成结算单。
 *
 * 生成后是**草稿**，金额还可以核对；确认（confirmed）之后才允许标记付款。
 * 生成时把每条核销流水的单价与金额一并落到明细里，日后对账不用再回算。
 */
export function createPackageSettlement(store, input, actor) {
  if (actor?.role !== 'admin') fail('需要平台管理员权限', 403);
  const venueId = String(input?.venueId || '');
  const venue = store.get('packageVenues', venueId);
  if (!venue || venue.source === 'synthetic') fail('核销点不存在', 404);
  const start = dateOnly(input?.start), end = dateOnly(input?.end);
  if (!start || !end) fail('请选择结算周期（起止日期）');
  if (start > end) fail('结算开始日期不能晚于结束日期');
  const duplicated = store.all('packageSettlements').find(row => row.venueId === venueId && row.status !== 'void' && row.start === start && row.end === end);
  if (duplicated) fail('该核销点在 ' + start + ' 至 ' + end + ' 已有结算单（' + duplicated.no + '），请勿重复生成', 409);
  const venuePrice = int(venue.settlePriceCents, 0);
  const redemptions = settleableRedemptions(store, venueId, start, end);
  if (!redemptions.length) fail('该期间没有可结算的核销记录', 409);
  // 一张单只装一个核销点的记录。settleableRedemptions 已按 venueId 过滤，这里再断言一次：
  // 将来若有人改了过滤条件，宁可这张单出不来，也不能把别家的钱算进来——结算单是要签章付款的。
  const foreign = redemptions.filter(row => row.venueId !== venueId);
  if (foreign.length) fail('结算数据异常：混入了其他核销点（' + foreign[0].venueName + '）的记录，已阻止出单', 409);
  // 每条流水带着核销当时的单价（权益项上配的价），只有早期没有价格的流水才回落场所缺省价
  const lines = redemptions.map(row => {
    const qty = int(row.qty, 1);
    const price = Number.isInteger(row.priceCents) && row.priceCents >= 0 ? row.priceCents : venuePrice;
    return {
      redemptionId: row.id, at: row.at, kind: row.kind, kindName: entitlementKinds[row.kind] || row.kind,
      qty, orderId: row.orderId, code: row.code || '', operator: row.operator || '',
      priceCents: price, amountCents: qty * price
    };
  });
  const count = lines.reduce((n, line) => n + line.qty, 0);
  const amountCents = lines.reduce((n, line) => n + line.amountCents, 0);
  // 单据头只有一个「单价」格子：全单同价就填这个价，多种价留空由界面显示「按项计价」
  const uniformPrice = lines.every(line => line.priceCents === lines[0].priceCents) ? lines[0].priceCents : null;
  // 按权益分类小计，打印出来合作方一眼能核对自己核了几次床位、几份餐
  // priceCents 只在「这一类全是同一个价」时给值，同类出现两种价就留空，避免凭条上写个平均价误导人
  const kinds = Object.keys(entitlementKinds).map(kind => {
    const sub = lines.filter(line => line.kind === kind);
    const same = sub.length > 0 && sub.every(line => line.priceCents === sub[0].priceCents);
    return { kind, kindName: entitlementKinds[kind], count: sub.reduce((n, line) => n + line.qty, 0), priceCents: same ? sub[0].priceCents : null, amountCents: sub.reduce((n, line) => n + line.amountCents, 0) };
  }).filter(kind => kind.count > 0);
  return store.transaction(() => {
    const id = store.id('settle-');
    const record = store.put('packageSettlements', id, {
      no: nextNo(store, start), venueId, venueName: venue.name,
      venueType: venue.type, venueTypeName: venueTypeLabels[venue.type] || venue.type,
      start, end, count, priceCents: uniformPrice, amountCents, amountWords: amountInWords(amountCents),
      lines, kinds, status: 'draft', note: String(input?.note || '').slice(0, 200),
      createdAt: now(), createdBy: actor.subject
    });
    store.audit(actor.subject, '生成套餐权益结算单 ' + record.no + '：' + count + ' 次，' + (amountCents / 100).toFixed(2) + ' 元', venueId);
    return record;
  });
}

/**
 * 一键给所有核销点出单。
 *
 * 合作方是多家，月底要一家一张单；逐个点手选容易漏，漏掉的只能等下一期再补，
 * 对账时会显得那家整月没结算。这里按周期扫一遍，符合条件的各出一张草稿。
 *
 * 跳过而不是报错的情形：
 *   - 本期已出过有效单据（作废的除外，那笔钱还得重新结算）；
 *   - 本期没有可结算的核销记录。
 * 单个点失败不中断整批，原因带回前端，运营可以单独补。
 */
export function createSettlementsForAll(store, input, actor) {
  if (actor?.role !== 'admin') fail('需要平台管理员权限', 403);
  const start = dateOnly(input?.start), end = dateOnly(input?.end);
  if (!start || !end) fail('请选择结算周期（起止日期）');
  if (start > end) fail('结算开始日期不能晚于结束日期');
  const venues = store.all('packageVenues').filter(venue => venue.source !== 'synthetic' && venue.status !== 'hidden');
  const created = [], skipped = [];
  for (const venue of venues) {
    const existing = store.all('packageSettlements').find(row => row.venueId === venue.id && row.status !== 'void' && row.start === start && row.end === end);
    if (existing) { skipped.push({ venueId: venue.id, venueName: venue.name, reason: '本期已出过单（' + existing.no + '）' }); continue; }
    try {
      const record = createPackageSettlement(store, { venueId: venue.id, start, end, note: input?.note }, actor);
      created.push({ id: record.id, no: record.no, venueId: venue.id, venueName: venue.name, count: record.count, amountCents: record.amountCents });
    } catch (error) {
      skipped.push({ venueId: venue.id, venueName: venue.name, reason: error.message });
    }
  }
  return { start, end, created, skipped, totalAmountCents: created.reduce((n, row) => n + row.amountCents, 0) };
}

/** 结算单列表：带周期、次数、金额与状态，列表页够用 */
export function packageSettlements(store, params = new URLSearchParams()) {
  const venueId = params.get('venueId') || '';
  const status = params.get('status') || '';
  return store.all('packageSettlements')
    .filter(row => row.source !== 'synthetic')
    .filter(row => (!venueId || row.venueId === venueId) && (!status || row.status === status))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(row => ({
      id: row.id, no: row.no, venueId: row.venueId, venueName: row.venueName,
      start: row.start, end: row.end, count: row.count, priceCents: row.priceCents, amountCents: row.amountCents,
      status: row.status, statusName: settleStatusLabels[row.status] || row.status,
      createdAt: row.createdAt, confirmedAt: row.confirmedAt || '', paidAt: row.paidAt || ''
    }));
}

const settleStatusLabels = { draft: '草稿', confirmed: '已确认', paid: '已付款', void: '已作废' };

/**
 * 金额大写：正式结算单要盖章给财务，小写金额容易被改动，
 * 大写那一行才是法律意义上的凭据。
 */
const CN_NUM = '零壹贰叁肆伍陆柒捌玖';
const CN_UNIT = ['', '拾', '佰', '仟'];
const CN_BIG = ['', '万', '亿'];
function sectionWords(section) {
  let out = '', zero = false;
  const text = String(section).padStart(4, '0');
  for (let i = 0; i < 4; i += 1) {
    const digit = Number(text[i]);
    if (!digit) { zero = true; continue; }
    if (zero && out) out += '零';
    zero = false;
    out += CN_NUM[digit] + CN_UNIT[3 - i];
  }
  return out;
}
export function amountInWords(cents) {
  const total = Math.round(Number(cents) || 0);
  if (!total) return '零元整';
  const yuan = Math.floor(total / 100), jiao = Math.floor((total % 100) / 10), fen = total % 10;
  let out = '';
  if (yuan) {
    const sections = [];
    for (let rest = yuan; rest > 0; rest = Math.floor(rest / 10000)) sections.push(rest % 10000);
    for (let i = sections.length - 1; i >= 0; i -= 1) {
      const section = sections[i];
      if (!section) { if (out && !out.endsWith('零')) out += '零'; continue; }
      if (out && section < 1000 && !out.endsWith('零')) out += '零';
      out += sectionWords(section) + CN_BIG[i];
    }
    out = out.replace(/零+$/, '') + '元';
  }
  if (!jiao && !fen) return out + '整';
  if (jiao) out += CN_NUM[jiao] + '角'; else out += '零';
  if (fen) out += CN_NUM[fen] + '分';
  return out;
}

export { settleStatusLabels };

export function packageSettlement(store, id) {
  const row = store.get('packageSettlements', String(id || ''));
  if (!row || row.source === 'synthetic') fail('结算单不存在', 404);
  return row;
}

/**
 * 结算单状态流转。
 *
 * 已付款的单不给作废：钱真的出去了，作废会让账目凭空少一笔。
 * 需要冲回时另开一张负数单据（后续如遇红冲需求再补）。
 */
export function packageSettlementAction(store, id, action, input, actor) {
  if (actor?.role !== 'admin') fail('需要平台管理员权限', 403);
  const row = packageSettlement(store, id);
  const at = now();
  const next = { confirm: 'confirmed', paid: 'paid', void: 'void' }[action];
  if (!next) fail('结算单操作不支持');
  if (row.status === 'void') fail('结算单已作废，不能再操作', 409);
  if (action === 'confirm' && row.status !== 'draft') fail('只有草稿可以确认', 409);
  if (action === 'paid' && row.status !== 'confirmed') fail('请先确认结算单再标记付款', 409);
  if (action === 'void' && row.status === 'paid') fail('已付款的结算单不能作废；如需冲回应另开红冲单', 409);
  const patch = { ...row, status: next };
  if (action === 'confirm') { patch.confirmedAt = at; patch.confirmedBy = actor.subject; }
  if (action === 'paid') { patch.paidAt = at; patch.paidBy = actor.subject; patch.payNote = String(input?.note || '').slice(0, 200); }
  if (action === 'void') { patch.voidedAt = at; patch.voidReason = String(input?.reason || '').slice(0, 200); }
  store.put('packageSettlements', row.id, patch);
  store.audit(actor.subject, '套餐权益结算单 ' + row.no + ' → ' + settleStatusLabels[next], row.id);
  return store.get('packageSettlements', row.id);
}

/** 结算单汇总：给后台首页用，已确认未付款的金额要盯住 */
export function settlementSummary(store) {
  const rows = store.all('packageSettlements').filter(row => row.source !== 'synthetic');
  const sum = status => rows.filter(row => row.status === status).reduce((n, row) => n + int(row.amountCents, 0), 0);
  return {
    draft: rows.filter(row => row.status === 'draft').length,
    confirmed: rows.filter(row => row.status === 'confirmed').length,
    unpaidCents: sum('draft') + sum('confirmed'),
    paidCents: sum('paid'),
    total: rows.length
  };
}
