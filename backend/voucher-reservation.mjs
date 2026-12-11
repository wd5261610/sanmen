/**
 * 券额度预留（冻结）。
 *
 * 为什么需要它：微信预下单只记录「券额快照」，不占用券余额。
 * 于是同一份消费券余额可以同时被两张待支付订单拿去算现金优惠——
 * 微信按「抵券后」的金额收款，回调时第二张单的券已经不够扣，
 * 结果就是「现金少收了、券又没扣到、订单照样发货」的平台资损。
 *
 * 规则：
 *   - 预下单（prepay）即冻结：券额必须真的还在，才允许按它算现金优惠；
 *   - 支付回调落账后释放（券已实扣，预留转成真实扣款）；
 *   - 取消订单 / 重新预下单 / 支付失败 都释放，绝不长期占用会员余额；
 *   - 冻结只影响「可动用余额」的计算，不改动账户本身，也不产生流水。
 */
import { accountUnits } from './account-amount.mjs';

export const reservationKind = 'voucherReservations';
const HELD = 'held';
const RELEASED = 'released';
const CONSUMED = 'consumed';
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };

/**
 * 冻结的最长寿命：微信 JSAPI 预支付单有效期 2 小时 + 5 分钟余量。
 * 超过这个时间还没到账的单，微信也不允许再支付了，继续占着会员券余额只会误事。
 */
export const reservationTtlMs = 2 * 3600 * 1000 + 5 * 60 * 1000;

/**
 * 券种 → 会员账户字段。
 *
 * 只有抵扣券、消费券有冻结机制（准备抵微信付款用的）；
 * 消费积分、算力积分不参与预留，它们的「可动用额度」就是账户余额本身。
 * 早期版本这里只区分两种券，其余币种一律落到 consumption，
 * 导致追回消费积分时拿会员的**消费券余额**去算额度（通常是 0）→ 一分钱都追不回来。
 */
export const accountFields = Object.freeze({
  currency_cny: 'electronic', currency_xfq: 'consumption', currency_lmt: 'quota', currency_bdjf: 'reportingPoints'
});

/** 券种 → 会员账户字段；未登记的币种返回 ''，调用方须显式处理（不可当成 0 静默放过） */
export const currencyField = currency => accountFields[currency] || '';

/** 该会员某券种被**其它**待支付订单占用的额度（排除本订单，避免自己卡自己） */
export function heldUnits(store, memberId, currency, excludeOrderId = '') {
  return store.all(reservationKind)
    .filter(row => row.memberId === memberId && row.currency === currency && row.status === HELD && row.orderId !== excludeOrderId)
    .reduce((sum, row) => sum + Number(row.units || 0), 0);
}

/** 会员实际可动用的券额度 = 账户余额 − 其它订单已冻结部分 */
export function spendableUnits(store, memberId, currency, excludeOrderId = '') {
  const member = store.get('members', memberId) || {};
  const field = currencyField(currency);
  if (!field) fail('未登记的账户币种，无法计算可动用额度：' + currency, 409);
  const usable = accountUnits(member[field] || 0) - heldUnits(store, memberId, currency, excludeOrderId);
  return Math.max(0, usable);
}

/**
 * 冻结：额度不足直接拒绝，宁可让会员少用券，也不能出现扣不到的空头承诺。
 *
 * @param persistent 长期冻结（邀请赠券额度用）。邀请码是长期有效的凭证，
 *   它的冻结不能被下面的僵尸清理按「2 小时 TTL」或「订单不存在」释放掉，
 *   否则老会员的券会被别的订单花掉 —— 注册时承诺的赠券就变成了扣不到的空头。
 */
export function holdVouchers(store, { orderId, memberId, electronicUnits = 0, voucherUnits = 0, persistent = false }) {
  // 重新预下单（换支付方式）时先把上一轮的冻结清掉，避免同一单叠加占用
  releaseVouchers(store, orderId);
  const wanted = [['currency_cny', Number(electronicUnits) || 0], ['currency_xfq', Number(voucherUnits) || 0]].filter(([, units]) => units > 0);
  const at = new Date().toISOString();
  for (const [currency, units] of wanted) {
    // 同一订单自身的旧冻结已在上面释放，这里比对的是「别人占用后还剩多少」
    if (units > spendableUnits(store, memberId, currency, orderId)) fail('券余额不足，请返回收银台重新下单', 409);
    store.put(reservationKind, store.id('vh-'), { orderId, memberId, currency, units, status: HELD, createdAt: at, ...(persistent ? { persistent: true } : {}) });
  }
  return wanted.length;
}

/** 释放：取消订单、重新预下单、支付失败都走这里 */
export function releaseVouchers(store, orderId) {
  let released = 0;
  for (const row of store.all(reservationKind).filter(item => item.orderId === orderId && item.status === HELD)) {
    store.put(reservationKind, row.id, { ...row, status: RELEASED, releasedAt: new Date().toISOString() }, row.version);
    released++;
  }
  return released;
}

/** 落账：券已实扣，冻结转为已消费（不重复扣款） */
export function consumeVouchers(store, orderId) {
  let consumed = 0;
  for (const row of store.all(reservationKind).filter(item => item.orderId === orderId && item.status === HELD)) {
    store.put(reservationKind, row.id, { ...row, status: CONSUMED, consumedAt: new Date().toISOString() }, row.version);
    consumed++;
  }
  return consumed;
}

/**
 * 清理僵尸冻结（定时任务调用）。
 *
 * 取消订单能释放冻结，但「会员在微信收银台点了返回商户」「关掉小程序」「付款超时」
 * 这些都不会回到我们的取消接口 —— 不清理的话，这笔券会被一张永远不付款的单长期占用，
 * 会员在别的订单里看到余额莫名变少，却能用的券一分也没有。
 *
 * 三条放掉的判定：
 *   - 预支付单早已过期（> 2 小时）：微信也不会再让这笔钱进来；
 *   - 订单已不存在：冻结失去了依据；
 *   - 订单不再是待支付（已发货/已取消/已退款/走了别的渠道付款）：券应当已经实扣或释放。
 *
 * 只改冻结状态，绝不碰账户余额、不产生流水；会员重新预下单时会按最新余额重新冻结。
 */
export function releaseStaleVoucherHolds(store, { now = Date.now(), ttlMs = reservationTtlMs } = {}) {
  const at = new Date(now).toISOString();
  const orderIds = [];
  let released = 0;
  for (const row of store.all(reservationKind).filter(item => item.status === HELD)) {
    // 长期冻结（邀请赠券额度）不参与自动清理：它绑的是邀请码，不是订单，也没有支付时限
    if (row.persistent) continue;
    const createdAt = Date.parse(row.createdAt || '');
    const expired = !Number.isFinite(createdAt) || now - createdAt > ttlMs;
    const order = row.orderId ? store.order(row.orderId) : null;
    const reason = !order ? 'order-missing' : order.state !== 'unpaid' ? 'order-settled' : expired ? 'prepay-expired' : '';
    if (!reason) continue;
    store.put(reservationKind, row.id, { ...row, status: RELEASED, releasedAt: at, releaseReason: reason }, row.version);
    released++;
    if (row.orderId) orderIds.push(row.orderId);
  }
  return { released, orderIds };
}
