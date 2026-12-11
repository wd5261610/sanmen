/**
 * 营业报表聚合层：跨「商城订单（orders）」与「线下门店订单（offlineOrders）」两张表，
 * 按当天 / 当月 / 当季输出六个板块的经营数据。
 *
 * ## 为什么金额要分两层（这是本模块最重要的设计约束）
 * 六个板块的计价币种并不统一：
 *   - 自营专区 / 好物优选 / 特惠套餐 / 线下门店：现金 + 券混合；
 *   - 易货专区：100% 抵扣券，现金恒为 0；
 *   - 渔家乐抽奖：40% 抵扣券 + 60% 现金（2026-11-26 起）；历史团仍是 40% 抵扣券 + 60% 消费券。
 * 把「券金额」和「现金」相加会得到一个虚高、且无法与渠道账单核对的数字。
 * 所以本模块始终输出两组独立数字：
 *   - 现金层 cashCents / netCashCents：唯一可用于对账的口径；
 *   - 券层 electronicUnits / consumptionUnits：权益流转，单位是万分之一元。
 * 合计行只累加现金层，券层单列，绝不跨层相加。
 *
 * ## 口径来源
 *   - 现金：仅认 `wechatPayment.source === 'wechat-pay' && tradeState === 'SUCCESS'`，
 *     本地调试记账（local-cash-record）因此天然被排除，不需要额外黑名单。
 *   - 券：`paymentPolicy.electronicUnits`（商城）或 `promotionPayment`（拼团），
 *     `scale = 10000`，即 1 元 = 10000 units，`units / 100 = 分`。
 *   - 时间归属：按下单后实际支付时间 `paymentAt`，不按下单时间。
 *   - 退款：`refunds` 表中 `status = 'approved'`，按 `approvedAt` 冲减发生日。
 *   - 门店板块直接调用 `offlineReport()`，不重写，保证两边数字永远一致。
 */
import { fail } from './domain.mjs';
import { shanghaiDay, dayStart, dayCutoff } from './group-vouchers.mjs';
import { groupReportRange } from './group-reports.mjs';
import { offlineReport } from './offline-reports.mjs';
import { isOfflineWechatRefundReceipt } from './offline-refund-sources.mjs';
import { retentionSummary } from './discover-referral.mjs';

/** 已支付状态。注意 `shipping` 的中文是「待发货」，它已经是已付款，不能漏计。 */
const paidStates = ['shipping', 'receiving', 'commenting', 'completed'];
/** 拼团订单的「已付款」状态：开奖前的 group_pending 与未中奖退回的 group_lost 都已实际付款。 */
const groupPaidStates = ['group_pending', 'group_lost'];

export const reportAreas = [
  { key: 'savings', name: '自营专区', flow: 'cash-units', note: '券 = 让利比例 ÷ 2，余款在线支付（2026-12-10 起与好物优选同口径）' },
  { key: 'gifts', name: '特惠套餐', flow: 'cash', note: '100% 现金，无券参与' },
  { key: 'benefits', name: '好物优选', flow: 'cash-units', note: '券 = 让利比例 ÷ 2，余款在线支付' },
  { key: 'barter', name: '易货专区', flow: 'units', note: '100% 抵扣券，不产生现金' },
  { key: 'group', name: '渔家乐抽奖', flow: 'cash-units', note: '40% 抵扣券 + 60% 现金；历史团为消费券，现金按实收计' },
  { key: 'offline', name: '线下门店', flow: 'cash-units', note: '现金 + 消费券，按核销履约' },
];
const areaNames = Object.fromEntries(reportAreas.map(a => [a.key, a.name]));

/** 订单归属哪个板块。拼团优先，因为拼团订单同样带 purchaseArea。 */
export function orderArea(order) {
  if (order?.promotionPayment?.groupId) return 'group';
  const direct = order?.purchaseArea || order?.paymentPolicy?.area;
  if (direct && Object.hasOwn(areaNames, direct)) return direct;
  // 存量订单可能没有 purchaseArea，按支付模型兜底推断，避免老单在报表里"消失"。
  const model = order?.paymentPolicy?.model || '';
  if (model === 'special-package-cash-v1') return 'gifts';
  if (model === 'discover-voucher-wechat-v1' || model === 'discover-voucher-v1') return 'benefits';
  if (model === 'savings-voucher-wechat-v1') return 'savings';
  if (model === 'consumption-voucher-wechat-v1' || model === 'consumption-voucher-v1') return 'savings';
  return '';
}

/** 真实现金（分）。本地调试记账、未成功、预下单一律计 0。 */
export function orderCashCents(order) {
  const payment = order?.wechatPayment;
  if (payment && payment.source === 'wechat-pay' && payment.tradeState === 'SUCCESS') {
    const cents = Number(payment.amountCents);
    if (Number.isSafeInteger(cents) && cents > 0) return cents;
  }
  // 套餐全额现金在微信到账后会补一条 cashPayment 凭据，此时 wechatPayment 可能尚未写入。
  const receipt = order?.cashPayment;
  if (receipt && receipt.source === 'wechat-pay') {
    const cents = Number(receipt.cashCents);
    if (Number.isSafeInteger(cents) && cents > 0) return cents;
  }
  // 线下大额转账（2026-12-07）：钱真到公司账户，按实收计现金；与「本地联调记账」不同，后者仍计 0。
  if (receipt && receipt.source === 'offline-transfer') {
    const cents = Number(receipt.cashCents);
    if (Number.isSafeInteger(cents) && cents > 0) return cents;
  }
  return 0;
}

/**
 * 本地调试记账单：后台「确认收款」在没有微信到账时写入 cashPayment.source = 'local-bookkeeping'。
 * 这类订单不是真实交易（没有第三方资金流动），必须整单排除，
 * 否则它不仅会虚增订单数，还会把券抵扣额一起带进报表。
 */
export function isLocalBookkeeping(order) {
  const source = order?.cashPayment?.source;
  if (source === 'local-bookkeeping' || source === 'local-cash-record') return true;
  if (order?.consumptionPayment?.source === 'local-cash-record') return true;
  return false;
}

/**
 * 券拆分（units，万分之一元）。拼团走 promotionPayment，其余走 paymentPolicy。
 *
 * 付款成交后会写一份 `appliedPolicy`（实际分摊），**优先用它**：
 * 特惠套餐的消费券现在按「能抵多少抵多少」扣，实扣额可以小于或大于商品配比的 40%，
 * 只看冻结策略会让报表的券额与现金实收对不上账。
 */
export function orderUnits(order) {
  const policy = order?.appliedPolicy || order?.promotionPayment || order?.paymentPolicy || {};
  const pick = value => { const units = Number(value); return Number.isSafeInteger(units) && units > 0 ? units : 0; };
  return { electronicUnits: pick(policy.electronicUnits), consumptionUnits: pick(policy.consumptionUnits), walletUnits: pick(policy.walletUnits) };
}

const timeOf = value => { const time = Date.parse(value || ''); return Number.isFinite(time) ? time : 0; };
const yuanText = cents => (Number(cents || 0) / 100).toFixed(2);

/** 退款单里的真实现金部分：优先取原路退款回执，其次按退款模式判断。 */
function refundCashCents(record) {
  const cash = Number(record?.wechat?.cashCents);
  if (Number.isSafeInteger(cash) && cash >= 0) return cash;
  // 微信直连与随行付都是真实现金原路退回，两种退款模式都要计入现金流出。
  if (['wechat', 'suixingpay'].includes(record?.refundMode)) return Number(record?.refundCents) || 0;
  return 0;
}

function emptyArea(meta) {
  return {
    key: meta.key, name: meta.name, note: meta.note, flow: meta.flow,
    orders: 0, paidOrders: 0, refundOrders: 0, quantity: 0,
    cashCents: 0, refundCashCents: 0, netCashCents: 0,
    electronicUnits: 0, consumptionUnits: 0, refundUnits: 0,
    members: 0, newMembers: 0,
    costCents: 0, costOrders: 0,
    pendingShip: 0, pendingReceive: 0, pendingRedeem: 0, aftersales: 0,
    detail: [],
  };
}

/** 时间分桶：日看 3 小时段，月看天，季看月。 */
function buildBuckets(period, from, to, now) {
  const bins = [];
  const fromTime = dayStart(from), toTime = dayCutoff(to);
  if (period === 'day') {
    for (let hour = 0; hour < 24; hour += 3) {
      const start = fromTime + hour * 3600000;
      bins.push({ label: String(hour).padStart(2, '0') + ':00', start, end: start + 3 * 3600000 - 1 });
    }
  } else if (period === 'month') {
    for (let time = fromTime; time <= toTime; time += 86400000) {
      bins.push({ label: shanghaiDay(time).slice(5), start: time, end: time + 86400000 - 1 });
    }
  } else {
    let cursor = from.slice(0, 7);
    while (cursor <= to.slice(0, 7)) {
      const [year, month] = cursor.split('-').map(Number);
      const start = Date.parse(cursor + '-01T00:00:00+08:00');
      const next = new Date(Date.UTC(year, month, 1) - 8 * 3600000);
      const end = Math.min(next.getTime() - 1, toTime);
      if (start <= toTime) bins.push({ label: cursor, start, end });
      cursor = shanghaiDay(next.getTime() + 86400000).slice(0, 7);
    }
  }
  return bins.filter(bin => bin.start <= now).map(bin => ({ ...bin, orders: 0, cashCents: 0, units: 0 }));
}

/** 前一期同长度区间的起止（用于环比）。 */
function previousRange(period, from, to) {
  if (period === 'day') return { from: shanghaiDay(dayStart(from) - 86400000), to: shanghaiDay(dayStart(to) - 86400000) };
  if (period === 'month') {
    const [year, month] = from.split('-').map(Number);
    const prevStart = new Date(Date.UTC(year, month - 2, 1));
    const prevFrom = shanghaiDay(prevStart.getTime() + 8 * 3600000);
    const prevTo = shanghaiDay(Date.parse(from + 'T00:00:00+08:00') - 86400000);
    return { from: prevFrom, to: prevTo };
  }
  const [year, month] = from.split('-').map(Number);
  const quarterStartMonth = Math.floor((month - 1) / 3) * 3;
  const prevStart = new Date(Date.UTC(year, quarterStartMonth - 3, 1));
  const prevTo = shanghaiDay(Date.parse(from + 'T00:00:00+08:00') - 86400000);
  return { from: shanghaiDay(prevStart.getTime() + 8 * 3600000), to: prevTo };
}

/**
 * 收集区间内的有效商城订单。
 * @param {boolean} includeGroup 是否纳入拼团订单（拼团只在一个板块里出现，不会重复计数）
 */
function paidOrdersIn(store, from, to, now) {
  const start = dayStart(from), end = Math.min(dayCutoff(to), now);
  return store.orders().filter(order => {
    if (order.source === 'synthetic') return false;
    if (isLocalBookkeeping(order)) return false;
    const area = orderArea(order);
    if (!area) return false;
    const stateOk = area === 'group' ? groupPaidStates.includes(order.state) : paidStates.includes(order.state);
    if (!stateOk) return false;
    const paidAt = timeOf(order.paymentAt);
    return paidAt >= start && paidAt <= end;
  });
}

function approvedRefundsIn(store, from, to, now) {
  const start = dayStart(from), end = Math.min(dayCutoff(to), now);
  return store.all('refunds').filter(record => {
    if (record.status !== 'approved') return false;
    // 换货不是退款，不冲减金额。
    if (record.type === 'exchange') return false;
    const at = timeOf(record.approvedAt || record.updatedAt);
    return at >= start && at <= end;
  });
}

function detailRow(order, area) {
  const units = orderUnits(order);
  return {
    id: order.id,
    area,
    areaName: areaNames[area] || area,
    memberId: order.memberId || '',
    memberName: order.memberName || '',
    state: order.state,
    paidAt: order.paymentAt || '',
    totalCents: Number(order.totalCents) || 0,
    cashCents: orderCashCents(order),
    electronicUnits: units.electronicUnits,
    consumptionUnits: units.consumptionUnits,
    freightCents: Number(order.freightCents) || 0,
    items: (order.items || []).map(item => ({
      productId: item.productId, name: item.name, skuName: item.skuName || '',
      quantity: item.quantity, unitCents: item.unitCents,
      purchaseCents: Number(item.purchaseCents) || 0,
      subtotalCents: item.subtotalCents,
    })),
  };
}

/** 一次聚合，返回六板块 + 合计。 */
function collect(store, from, to, now) {
  const areas = Object.fromEntries(reportAreas.map(meta => [meta.key, emptyArea(meta)]));
  const orders = paidOrdersIn(store, from, to, now);
  const memberIds = {};

  for (const order of orders) {
    const area = orderArea(order);
    const bucket = areas[area];
    if (!bucket) continue;
    const units = orderUnits(order);
    const cash = orderCashCents(order);
    bucket.paidOrders += 1;
    bucket.quantity += (order.items || []).reduce((n, item) => n + (Number(item.quantity) || 0), 0);
    bucket.cashCents += cash;
    bucket.electronicUnits += units.electronicUnits;
    bucket.consumptionUnits += units.consumptionUnits;
    // 成本只用下单当时快照的进货价。没填进货价的订单算 0 并单独统计覆盖率，
    // 不能把「没数据」当成「零成本」，否则毛利会虚高。
    const cost = (order.items || []).reduce((n, item) => n + (Number(item.purchaseCents) || 0) * (Number(item.quantity) || 0), 0);
    bucket.costCents += cost;
    if (cost > 0) bucket.costOrders += 1;
    (memberIds[area] ||= new Set()).add(order.memberId);
    if (order.state === 'shipping') bucket.pendingShip += 1;
    if (order.state === 'receiving') bucket.pendingReceive += 1;
    bucket.detail.push(detailRow(order, area));
  }

  // 退款冲减到发生日所属板块
  const refunds = approvedRefundsIn(store, from, to, now);
  for (const record of refunds) {
    const order = store.order(record.orderId);
    const area = order ? orderArea(order) : '';
    const bucket = areas[area];
    if (!bucket) continue;
    const cash = refundCashCents(record);
    const total = Number(record.refundCents) || 0;
    bucket.refundOrders += 1;
    bucket.refundCashCents += cash;
    // 券回补 = 退款总额 - 现金退回部分。易货/拼团纯券退款时现金为 0，全部落在券口径。
    bucket.refundUnits += Math.max(0, total - cash) * 100;
  }

  // 线下门店直接复用门店报表，保证与门店独立报表逐项一致。
  // 但退款金额要单独算：门店报表的 funds.refunded 把本地调试记账也算进去了，
  // 这里只认「现金真的退回去」的两种来源（wechat-pay-refund / wechat-pay-refund-manual，
  // 见 offline-refund-sources.mjs）；本地记账冲回与纯券退款一律不计现金。
  const offline = areas.offline;
  const offlineRows = store.all('offlineOrders').filter(row => row.source !== 'synthetic');
  try {
    // 门店报表不接受「结束日晚于今天」；季报/月报的区间会延伸到期末，
    // 这里把查询截止日夹到今天，否则未来日期会让整个门店板块读不到。
    const today = shanghaiDay(now);
    const offlineEnd = to > today ? today : to;
    const report = offlineReport(store, new URLSearchParams({ start: from, end: offlineEnd }), now);
    const fundsOf = field => report.funds.find(item => item.field === field) || { paid: 0, refunded: 0 };
    offline.paidOrders = report.metrics.paid.orders;
    offline.quantity = report.metrics.paid.quantity;
    // wechatCashCents 已是只算 wechat-pay 的真实收款；本地调试记账（localCashRecordedCents）不计。
    offline.cashCents = report.wechatCashCents;
    offline.consumptionUnits = fundsOf('consumptionUnits').paid;
    offline.pendingRedeem = report.metrics.pending.orders;
    offline.aftersales = report.statuses.refund_pending?.orders || 0;

    const start = dayStart(from), end = Math.min(dayCutoff(to), now);
    const refundedAt = row => timeOf((row.events || []).find(event => event.type === 'refunded')?.at);
    const refundRows = offlineRows.filter(row => { const at = refundedAt(row); return at >= start && at <= end; });
    offline.refundOrders = refundRows.length;
    offline.refundCashCents = refundRows
      .filter(row => isOfflineWechatRefundReceipt(row.refundReceipt))
      .reduce((n, row) => n + (Number(row.refundReceipt?.cashCents ?? row.cashCents) || 0), 0);
    offline.refundUnits = refundRows
      .reduce((n, row) => n + (Number(row.refundReceipt?.consumptionUnits ?? row.consumptionUnits) || 0), 0);

    const localCash = report.localCashRecordedCents;
    if (localCash > 0) offline.note = offline.note + '；本地调试记账 ¥' + yuanText(localCash) + ' 未计入现金';
  } catch (error) {
    offline.note = offline.note + '；门店报表读取失败：' + (error?.message || '未知错误');
  }
  for (const row of offlineRows) {
    const paidAt = timeOf((row.events || []).find(event => event.type === 'paid')?.at);
    if (paidAt >= dayStart(from) && paidAt <= Math.min(dayCutoff(to), now) && row.memberId) {
      (memberIds.offline ||= new Set()).add(row.memberId);
    }
  }

  for (const meta of reportAreas) {
    const bucket = areas[meta.key];
    bucket.netCashCents = bucket.cashCents - bucket.refundCashCents;
    bucket.members = memberIds[meta.key] ? memberIds[meta.key].size : 0;
    bucket.detail.sort((a, b) => timeOf(b.paidAt) - timeOf(a.paidAt));
  }
  return { areas, orders, refunds, memberIds };
}

/** 新客：会员档案建立时间落在区间内，且本期有支付订单。 */
function countNewMembers(store, memberIds, from, to) {
  const start = dayStart(from), end = dayCutoff(to);
  const all = new Set(Object.values(memberIds).flatMap(set => [...set]));
  let count = 0;
  for (const id of all) {
    const member = store.get('members', id);
    const created = timeOf(member?.createdAt);
    if (created >= start && created <= end) count += 1;
  }
  return count;
}

function totalsOf(areas) {
  const list = Object.values(areas);
  const sum = key => list.reduce((n, area) => n + (area[key] || 0), 0);
  return {
    paidOrders: sum('paidOrders'), refundOrders: sum('refundOrders'), quantity: sum('quantity'),
    cashCents: sum('cashCents'), refundCashCents: sum('refundCashCents'), netCashCents: sum('netCashCents'),
    electronicUnits: sum('electronicUnits'), consumptionUnits: sum('consumptionUnits'), refundUnits: sum('refundUnits'),
    members: sum('members'),
    costCents: sum('costCents'), costOrders: sum('costOrders'),
  };
}

const percent = (current, previous) => {
  if (!Number.isFinite(previous) || previous === 0) return null;
  return Number(((current - previous) / previous * 100).toFixed(1));
};

/**
 * 总报表。
 * @param {object} params `period=day|month|quarter`、`date=YYYY-MM-DD`、`area`（可选，指定后返回该板块明细）
 */
export function businessReport(store, params = new URLSearchParams(), now = Date.now()) {
  const today = shanghaiDay(now);
  const period = params.get('period') || 'day';
  const date = params.get('date') || today;
  const area = params.get('area') || '';
  if (area && !Object.hasOwn(areaNames, area)) fail('报表板块不正确');
  if (period !== 'day' && period !== 'month' && period !== 'quarter' && period !== 'week') fail('报表周期不正确');
  const range = groupReportRange(period, date);
  if (range.from > today) fail('不能查询未来的报表');

  const current = collect(store, range.from, range.to, now);
  const totals = totalsOf(current.areas);
  const newMembers = countNewMembers(store, current.memberIds, range.from, range.to);

  const prev = previousRange(range.period, range.from, range.to);
  const previous = prev.from > today ? null : totalsOf(collect(store, prev.from, prev.to, now).areas);

  const buckets = buildBuckets(range.period, range.from, range.to, now);
  for (const order of current.orders) {
    const at = timeOf(order.paymentAt);
    const bin = buckets.find(item => at >= item.start && at <= item.end);
    if (bin) { bin.orders += 1; bin.cashCents += orderCashCents(order); const units = orderUnits(order); bin.units += units.electronicUnits + units.consumptionUnits; }
  }

  const rows = reportAreas.map(meta => {
    const bucket = current.areas[meta.key];
    const row = {
      key: meta.key, name: meta.name, note: bucket.note || meta.note, flow: meta.flow,
      paidOrders: bucket.paidOrders, refundOrders: bucket.refundOrders, quantity: bucket.quantity,
      cashCents: bucket.cashCents, refundCashCents: bucket.refundCashCents, netCashCents: bucket.netCashCents,
      electronicUnits: bucket.electronicUnits, consumptionUnits: bucket.consumptionUnits, refundUnits: bucket.refundUnits,
      members: bucket.members,
      pendingShip: bucket.pendingShip, pendingReceive: bucket.pendingReceive,
      pendingRedeem: bucket.pendingRedeem, aftersales: bucket.aftersales,
      // 现金客单价：没有现金的板块（易货、拼团）留空，避免显示 ¥0.00 被误读成"卖了 0 元"
      avgCashCents: bucket.cashCents > 0 && bucket.paidOrders > 0 ? Math.round(bucket.cashCents / bucket.paidOrders) : null,
      // 毛利口径：现金实收 − 成本。只在这一板块确有成本快照时才给数字，
      // 否则返回 null，前端显示「无成本数据」，绝不把缺数据算成 100% 毛利。
      costCents: bucket.costCents,
      costOrders: bucket.costOrders,
      costCoverage: bucket.paidOrders ? Math.round(bucket.costOrders / bucket.paidOrders * 100) : null,
      grossCashCents: bucket.costOrders > 0 && bucket.cashCents > 0 ? bucket.cashCents - bucket.costCents : null,
      detail: area === meta.key ? bucket.detail : undefined,
    };
    return row;
  });

  const notes = [
    '现金层与券层分开统计，合计行只累加现金；券是权益流转，不是收入，两者不可相加。',
    '营业额按实际支付时间归属；退款按退款完成日冲减当期，跨期退款会让当期净现金为负。',
    '易货专区按规则不产生现金，现金列恒为 0；渔家乐抽奖自 2026-11-26 起 60% 走在线支付，按渠道实收计入现金。',
    '线下门店数据取自门店报表同一口径，可与门店报表逐项核对。',
    '本地调试记账（非在线收款）不计入现金。',
  ];

  const result = {
    period: range.period, from: range.from, to: range.to, date, today,
    generatedAt: new Date(now).toISOString(),
    ended: now > dayCutoff(range.to),
    areas: rows,
    total: {
      ...totals, newMembers,
      avgCashCents: totals.paidOrders > 0 && totals.cashCents > 0 ? Math.round(totals.cashCents / totals.paidOrders) : null,
      grossCashCents: totals.costOrders > 0 && totals.cashCents > 0 ? totals.cashCents - totals.costCents : null,
      costCoverage: totals.paidOrders ? Math.round(totals.costOrders / totals.paidOrders * 100) : null,
    },
    compare: previous ? {
      previous: { from: prev.from, to: prev.to, ...previous },
      cashCents: percent(totals.cashCents, previous.cashCents),
      netCashCents: percent(totals.netCashCents, previous.netCashCents),
      paidOrders: percent(totals.paidOrders, previous.paidOrders),
    } : null,
    buckets,
    notes,
  };

  // 好物优选的分账口径单独附上：让利、平台留存、商家结算在订单金额之外，不重复计入营业额。
  if (!area || area === 'benefits') {
    try {
      result.retention = retentionSummary(store, {
        from: new Date(dayStart(range.from)).toISOString(),
        to: new Date(dayCutoff(range.to)).toISOString(),
      });
    } catch { result.retention = null; }
  }

  // 板块下钻：商品排行 + 该板块自己的时段分布。让"点进某个板块"看到的是完整报表，而不是只有流水。
  if (area) {
    const bucket = current.areas[area];
    const orders = bucket.detail;
    const products = new Map();
    for (const order of orders) {
      for (const item of order.items) {
        const key = item.productId || item.name;
        const row = products.get(key) || { productId: item.productId, name: item.name, quantity: 0, subtotalCents: 0 };
        row.quantity += item.quantity;
        row.subtotalCents += item.subtotalCents;
        products.set(key, row);
      }
    }
    const areaBuckets = buildBuckets(range.period, range.from, range.to, now);
    for (const order of orders) {
      const at = timeOf(order.paidAt);
      const bin = areaBuckets.find(item => at >= item.start && at <= item.end);
      if (bin) { bin.orders += 1; bin.cashCents += order.cashCents; bin.units += order.electronicUnits + order.consumptionUnits; }
    }
    result.drill = {
      area,
      name: areaNames[area],
      bucket: orders.length,
      quantity: orders.reduce((n, order) => n + (order.items || []).reduce((m, item) => m + item.quantity, 0), 0),
      products: [...products.values()].sort((a, b) => b.subtotalCents - a.subtotalCents).slice(0, 20),
      buckets: areaBuckets,
    };
  }
  return result;
}
