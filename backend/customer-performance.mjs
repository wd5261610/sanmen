import { accountScale } from './account-amount.mjs';
import { consumptionModel, consumptionCashModel, discoverModel, discoverCashModel, savingsCashModel, frozenAccountPolicy } from './consumption-rules.mjs';
import { validPromotionPayment } from './group-promotion.mjs';
import { hasFullCashRecord, isSpecialPackageItem, hasSpecialPackagePayment } from './special-package.mjs';

export const performanceAreas = Object.freeze({ savings: '自营专区', gifts: '特惠套餐', benefits: '好物优选', group: '拼团', stores: '线下门店' });
const paidStates = new Set(['shipping', 'receiving', 'commenting', 'completed', 'group_pending', 'group_lost', 'refunded', 'cancelled']);
// 易货 100% 抵扣券、没有现金；充值（frozen）与内部调账（trade）不是消费。这三类一律不进业绩。
const excludedAreas = new Set(['frozen', 'barter', 'trade']);
const validUnits = value => Number.isSafeInteger(value) && value >= 0;
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const money = units => {
  const whole = units / 10000n, fraction = String(units % 10000n).padStart(4, '0').replace(/0+$/, '').padEnd(2, '0');
  return whole + '.' + fraction;
};

function areaOf(order) {
  if (excludedAreas.has(order.purchaseArea)) return '';
  if (order.promotionPayment || order.promotionGroupId || order.orderType === 'group-promotion') return 'group';
  return Object.hasOwn(performanceAreas, order.purchaseArea) && order.purchaseArea !== 'group' ? order.purchaseArea : '';
}

/**
 * 订单上真实收到过的现金（分）。
 *
 * 业绩只认这一项：抵扣券 / 消费券抵扣是平台发放的权益、已退役的会员余额不能提现，
 * 把它们当现金统计会把「券发了多少」错记成「卖了多少货」，团长资格也就失了准。
 * 没有渠道实收凭据（本地调试记账）的订单一律返回 0。
 */
function wechatCashCentsOf(order) {
  const receipt = order.consumptionPayment, record = order.cashPayment, pay = order.wechatPayment;
  let cents = 0;
  if (receipt?.source === 'wechat-pay') cents = Number(receipt.cashCents || 0);
  else if (record?.source === 'wechat-pay') cents = Number(record.cashCents || 0);
  else if (pay?.source === 'wechat-pay') cents = Number(pay.amountCents || 0);
  if (!Number.isSafeInteger(cents) || cents <= 0) return 0;
  // 凭证之间必须自洽：回调没成功、金额对不上，都不能算作已收款
  if (pay?.source === 'wechat-pay' && (pay.tradeState !== 'SUCCESS' || Number(pay.amountCents) !== cents)) return 0;
  return cents;
}

/**
 * 线下转账到账（对公 / 银行转账，后台人工入账）。
 *
 * 与 `local-bookkeeping`（本地调试记账，没有真实资金流）不是一回事：这条路必须
 * 填转账凭证号、记录入账时间、留下操作人审计。钱是真到的，业绩就该认——否则会
 * 出现「钱收到了、积分券发了、业绩表是 0」的断层（2026-12-07 的 13800 套餐单）。
 *
 * 三重闸门，缺一不算：来源必须是 offline-transfer、状态 recorded 且有入账时间、
 * 凭证号非空。金额同样要求正整数分。
 */
function offlineTransferCentsOf(order) {
  const record = order.cashPayment || order.consumptionPayment;
  if (!record || record.source !== 'offline-transfer') return 0;
  if (record.status !== 'recorded' || !validDate(record.recordedAt)) return 0;
  if (!String(record.transferProof || '').trim()) return 0;
  const cents = Number(record.cashCents || 0);
  return Number.isSafeInteger(cents) && cents > 0 ? cents : 0;
}

/** 订单的渠道实收：微信支付优先，其次线下转账到账凭证 */
function channelCashCentsOf(order) {
  return wechatCashCentsOf(order) || offlineTransferCentsOf(order);
}

function paymentOf(order, area) {
  if (!paidStates.has(order.state) || !validDate(order.paymentAt) || !Number.isSafeInteger(order.totalCents) || order.totalCents <= 0) return null;
  if (area === 'savings' || area === 'benefits') {
    const receipt = order.consumptionPayment;
    // 自营专区与好物优选的凭证结构同构，只是支付模型不同，别用一套模型白名单去卡两个板块。
    const models = area === 'benefits' ? [discoverModel, discoverCashModel] : [consumptionModel, consumptionCashModel, savingsCashModel];
    // 老订单可能只有订单级 paymentAt 而没有凭证自带的 paidAt，不能因此把业绩丢掉。
    if (!models.includes(order.paymentPolicy?.model) || !receipt || !validDate(receipt.paidAt || order.paymentAt)) return null;
    const cashCents = channelCashCentsOf(order);
    if (!cashCents) return null;
    return { paid: cashCents * 100, returned: Boolean(receipt.returnedAt), local: false };
  }
  if (area === 'group') {
    const receipt = order.promotionPayment;
    validPromotionPayment(receipt);
    if (!receipt.groupId || receipt.totalUnits !== order.totalCents * 100 || order.promotionGroupId && order.promotionGroupId !== receipt.groupId) return null;
    // Group entries are paid with vouchers only; real cash performance needs WeChat settlement.
    return { paid: (receipt.cashCents || 0) * 100, returned: receipt.principalReturned === true, local: false };
  }
  if (area === 'gifts') {
    if (!order.items?.length || !order.items.every(item => isSpecialPackageItem(item)) || !hasSpecialPackagePayment(order)) return null;
    // 套餐同样只认渠道实收：本地调试记账没有真实资金流，不能拿来充业绩
    const cashCents = channelCashCentsOf(order);
    if (!cashCents) return null;
    return { paid: cashCents * 100, returned: false, local: false };
  }
  // Reserved for server-recorded offline receipts. No public request can create
  // this receipt today; store prices, follows and recharge records are unrelated.
  const receipt = order.cashPayment, policy = order.paymentPolicy;
  if (order.orderType !== 'offline-store' || !order.storeId || policy?.model !== 'offline-store-payment-v1' || receipt?.model !== policy.model || receipt.source !== 'local-bookkeeping' || receipt.status !== 'recorded' || !validDate(receipt.recordedAt)) return null;
  const keys = ['cashCents', 'walletCents', 'electronicCents', 'pointsCents'];
  if (keys.some(key => !validUnits(policy[key]) || receipt[key] !== policy[key]) || keys.reduce((sum, key) => sum + policy[key], 0) !== order.totalCents) return null;
  const refunded = receipt.refundedCashCents ?? 0;
  if (!validUnits(refunded) || refunded > receipt.cashCents + receipt.walletCents) return null;
  return { paid: (receipt.cashCents + receipt.walletCents) * 100, returned: false, refunded: refunded * 100, local: true };
}

// Read current, same-platform referral scope. Never infer cash from an order
// total, current product settings, account balance or a reward posting.
export function customerPerformance(store, memberId, relations) {
  const member = store.get('members', memberId);
  const members = new Set([memberId, ...relations.customers.map(row => row.id)]);
  const empty = () => ({ paid: 0n, refunded: 0n, orders: 0, localOrders: 0 });
  const buckets = Object.fromEntries(Object.entries(performanceAreas).map(([id, label]) => [id, { label, ...empty(), self: empty(), customers: empty() }]));
  const totals = { ...empty(), self: empty(), customers: empty() };
  const approvedRefunds = new Set(store.all('refunds').filter(row => row.status === 'approved' && row.type !== 'exchange').map(row => row.orderId));
  let self = 0n, customers = 0n, missingPaymentOrders = 0, unclassifiedOrders = 0;
  const visited = new Set();
  for (const order of store.orders()) {
    if (visited.has(order.id) || !members.has(order.memberId) || order.source === 'synthetic') continue;
    visited.add(order.id);
    if (order.tenantId && order.tenantId !== member.tenantId) continue;
    const shop = order.shopId && store.get('platformShops', order.shopId, true);
    if (shop?.tenantId && shop.tenantId !== member.tenantId) continue;
    const area = areaOf(order);
    if (!area) { if (!excludedAreas.has(order.purchaseArea) && validDate(order.paymentAt)) unclassifiedOrders++; continue; }
    let receipt;
    try { receipt = paymentOf(order, area); } catch { receipt = null; }
    if (!receipt || !validUnits(receipt.paid)) { if (validDate(order.paymentAt)) missingPaymentOrders++; continue; }
    // Current refund/exchange workflow is full-refund only. The explicit offline
    // cash refund field additionally supports partial cash principal returns.
    const refunded = receipt.returned || ['refunded', 'group_lost', 'cancelled'].includes(order.state) || approvedRefunds.has(order.id) ? receipt.paid : receipt.refunded || 0;
    const net = BigInt(Math.max(0, receipt.paid - refunded)), bucket = buckets[area];
    const scope = order.memberId === memberId ? 'self' : 'customers';
    for (const row of [bucket, bucket[scope], totals, totals[scope]]) {
      row.paid += BigInt(receipt.paid); row.refunded += BigInt(refunded); row.orders++;
      if (receipt.local) row.localOrders++;
    }
    if (order.memberId === memberId) self += net; else customers += net;
  }
  const amounts = row => ({ cashPaid: money(row.paid), cashRefunded: money(row.refunded), net: money(row.paid - row.refunded), paidOrders: row.orders, localBookkeepingOrders: row.localOrders });
  const breakdown = row => ({ ...amounts(row), self: amounts(row.self), customers: amounts(row.customers) });
  return {
    model: 'cash-net-performance-v1', scope: 'self-and-all-referrals', period: 'cumulative', refundRule: 'deduct-cash-principal', scale: accountScale,
    total: money(self + customers), self: money(self), customers: money(customers),
    byArea: Object.fromEntries(Object.entries(buckets).map(([id, row]) => [id, { label: row.label, ...breakdown(row) }])),
    totals: breakdown(totals),
    excludedAreas: ['barter', 'frozen', 'trade'], missingPaymentOrders, unclassifiedOrders,
    offlineRecordingAvailable: false, externalWechatPaymentAvailable: false
  };
}
