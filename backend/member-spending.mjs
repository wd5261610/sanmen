/**
 * 会员消费额明细：本人各板块「现金 / 抵扣券 / 消费券」实际花掉多少。
 *
 * 与 `customer-performance.mjs` 的区别（两者不是一回事，别混用）：
 *   - 业绩（客户中心「总业绩」）：只认现金、扣已退本金、**含全部下级会员**；
 *   - 消费额（本模块）：三种支付方式全算、**只有本人**、已退款订单整单剔除。
 *
 * 口径：
 *   - 只统计本人订单，不含直推与间推；
 *   - 板块：自营专区、特惠套餐、好物优选、易货专区、拼团、线下门店，六个板块全列；
 *     易货金额只落在抵扣券列（100% 券结算），现金列必为 0；
 *   - 只统计已付款且未退款的订单：未付款、已取消、已退款、拼团未中奖已返本一律剔除；
 *   - 现金只认渠道实收（`orderCashCents`），本地调试记账天然为 0；
 *     含运费——消费额统计的是「本人实际付出去多少」，不是商品售价；
 *   - 券取**实扣凭证**（`consumptionPayment` / `promotionPayment` / 门店订单字段），
 *     不取 `paymentPolicy` 计划值——券不足时计划扣得比实际多，用计划值会虚增消费额；
 *   - 内部一律用「万分之一元」的 units 累加，输出时统一转两位小数的元，避免多次四舍五入。
 */
import { orderArea, orderCashCents } from './business-reports.mjs';

export const spendingAreas = Object.freeze([
  { id: 'savings', label: '自营专区' },
  { id: 'gifts', label: '特惠套餐' },
  { id: 'benefits', label: '好物优选' },
  { id: 'barter', label: '易货专区' },
  { id: 'group', label: '拼团' },
  { id: 'stores', label: '线下门店' },
]);
/**
 * 易货专区 100% 用抵扣券结算（`checkoutPolicy` 把它的 electronicPercent 钉死成 100，
 * 现金应付恒为 0），所以这一行的现金/消费券两列正常情况下永远是 0.00，
 * 金额全落在抵扣券列。它不是「没有消费」，只是没有现金流出，不能像总业绩那样整块跳过。
 */

const areaIds = new Set(spendingAreas.map(area => area.id));
// 门店订单视作已消费的状态：退款中还没退成，钱仍算花出去了。
const storePaidStates = new Set(['paid', 'redeemed', 'refund_pending', 'refunding']);
// 商城订单视作已消费的状态：拼团开奖前的 group_pending 已实付，未中奖退回的 group_lost 不算。
const orderPaidStates = new Set(['shipping', 'receiving', 'commenting', 'completed', 'group_pending']);

const units = value => { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : 0; };
const cents2units = value => units(value) * 100;
const yuan = value => (Number(value || 0) / 10000).toFixed(2);
const empty = () => ({ cashUnits: 0, electronicUnits: 0, consumptionUnits: 0, orders: 0 });

/** 拼团订单：券全部走 promotionPayment，现金通常为 0。 */
function groupSplit(order) {
  const payment = order.promotionPayment;
  if (!payment || payment.principalReturned === true) return null;
  const bucket = { cashUnits: cents2units(payment.cashCents), electronicUnits: units(payment.electronicUnits), consumptionUnits: units(payment.consumptionUnits) };
  if (!bucket.cashUnits && !bucket.electronicUnits && !bucket.consumptionUnits) return null;
  return bucket;
}

/** 商城订单（自营专区 / 好物优选 / 特惠套餐 / 易货专区）：券取实扣凭证，现金取渠道实收。 */
function orderSplit(order) {
  const receipt = order.consumptionPayment;
  const cashUnits = cents2units(orderCashCents(order));
  if (receipt && !receipt.returnedAt) {
    const bucket = { cashUnits, electronicUnits: units(receipt.electronicUnits), consumptionUnits: units(receipt.voucherUnits) };
    return bucket.cashUnits || bucket.electronicUnits || bucket.consumptionUnits ? bucket : null;
  }
  // 全现金单（自营专区「全部现金」）没有 consumptionPayment，只有渠道实收。
  return cashUnits ? { cashUnits, electronicUnits: 0, consumptionUnits: 0 } : null;
}

/** 门店订单在 offlineOrders 实体表，金额字段是下单时固化的快照。 */
function storeSplit(order) {
  if (!storePaidStates.has(order.status)) return null;
  const bucket = { cashUnits: cents2units(order.cashCents), electronicUnits: units(order.electronicUnits), consumptionUnits: units(order.consumptionUnits) };
  return bucket.cashUnits || bucket.electronicUnits || bucket.consumptionUnits ? bucket : null;
}

export function memberSpending(store, memberId) {
  const buckets = Object.fromEntries(spendingAreas.map(area => [area.id, { id: area.id, label: area.label, ...empty() }]));
  const totals = empty();
  const add = (row, split) => {
    row.cashUnits += split.cashUnits; row.electronicUnits += split.electronicUnits;
    row.consumptionUnits += split.consumptionUnits; row.orders += 1;
  };
  const seen = new Set();
  for (const order of store.orders(memberId)) {
    if (seen.has(order.id) || order.memberId !== memberId || order.source === 'synthetic') continue;
    if (!orderPaidStates.has(order.state)) continue;
    const area = orderArea(order);
    if (!areaIds.has(area)) continue;
    seen.add(order.id);
    const split = area === 'group' ? groupSplit(order) : orderSplit(order);
    if (!split) continue;
    add(buckets[area], split);
    add(totals, split);
  }
  for (const order of store.all('offlineOrders')) {
    if (order.memberId !== memberId || order.source === 'synthetic') continue;
    const split = storeSplit(order);
    if (!split) continue;
    add(buckets.stores, split);
    add(totals, split);
  }
  const view = row => ({
    id: row.id, label: row.label,
    cash: yuan(row.cashUnits), electronic: yuan(row.electronicUnits), consumption: yuan(row.consumptionUnits),
    total: yuan(row.cashUnits + row.electronicUnits + row.consumptionUnits),
    cashCents: Math.round(row.cashUnits / 100), orders: row.orders,
    hasAmount: row.cashUnits + row.electronicUnits + row.consumptionUnits > 0,
  });
  return {
    model: 'member-spending-v1', scope: 'self-only', refundRule: 'exclude-refunded-orders',
    areas: spendingAreas.map(area => view(buckets[area.id])),
    totals: { ...view({ id: 'total', label: '总计', ...totals }), total: yuan(totals.cashUnits + totals.electronicUnits + totals.consumptionUnits) },
    hasAmount: totals.cashUnits + totals.electronicUnits + totals.consumptionUnits > 0,
  };
}
