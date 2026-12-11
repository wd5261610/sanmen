import { hasSpecialPackagePayment, isSpecialPackageItem } from './special-package.mjs';
import { fulfillmentConfirmedAt } from './order-lifecycle.mjs';

const paidStates = new Set(['shipping', 'receiving', 'commenting', 'completed']);
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const decimalCents = value => value / 100n + '.' + String(value % 100n).padStart(2, '0');
/** 认购凭证倍数：商品金额 × 1（2026-12-08 用户定，2088 套餐 → 2088 凭证） */
const certificateMultiplier = 1;

/**
 * 认购凭证：**只统计特惠套餐**（2026-12-07 用户定）。
 *
 * 口径（2026-12-08 用户定稿）：
 *   - **按商品金额 × 1 计入**（2088 套餐 → 2088 凭证）。此前是 ×2，已取消；
 *   - 只统计已付款的套餐单，且**必须在履约确认（核销 / 签收）之后**才计入——
 *     付款只代表钱到账，货没交付不算完成认购；
 *   - 自营专区购买不产生认购凭证（付款时已按商品金额 ×1 送算力积分，再计一次＝重复）；
 *   - 不含运费；退款成功后不再计入。
 *
 * 这是一个**只读统计**，不是余额、不能抵扣、不参与任何资产恒等式；
 * 读取只做累计，绝不写账。历史订单按同一口径重算，不做增量补记。
 */
export function subscriptionCertificateDetails(store, memberId) {
  const member = store.get('members', memberId);
  if (!member || member.source === 'synthetic') return { value: '0.00', rows: [] };
  const refunded = new Set(store.all('refunds').filter(row => row.memberId === memberId && row.status === 'approved' && row.type !== 'exchange').map(row => row.orderId));
  let total = 0n;
  const rows = [];
  for (const order of store.orders(memberId)) {
    if (order.memberId !== memberId || order.source === 'synthetic' || !paidStates.has(order.state) || !validDate(order.paymentAt) || refunded.has(order.id) || order.promotionGroupId || order.promotionPayment || order.orderType !== 'goods') continue;
    if (order.tenantId && order.tenantId !== member.tenantId) continue;
    if (!Number.isSafeInteger(order.totalCents) || order.totalCents <= 0 || !nonnegativeInteger(order.freightCents ?? 0) || !order.items?.length) continue;
    // 履约确认前的单不计入：付款成功 ≠ 已交付
    const confirmedAt = fulfillmentConfirmedAt(order);
    if (!confirmedAt) continue;
    const items = order.items;
    if (items.some(item => !Number.isSafeInteger(item.quantity) || item.quantity < 1 || !nonnegativeInteger(item.unitCents) || item.unitCents <= 0 || !nonnegativeInteger(item.subtotalCents) || item.subtotalCents !== item.unitCents * item.quantity)) continue;
    const subtotal = items.reduce((sum, item) => sum + BigInt(item.subtotalCents), 0n);
    if (subtotal + BigInt(order.freightCents ?? 0) !== BigInt(order.totalCents)) continue;
    // 只认「商品行全部是套餐商品 + 付款凭证有效」，防止把混单/拼团算进来。
    // 2026-12-08 起不再要求「整单全额现金」：套餐改为消费券优先支付后，那条判定几乎永不成立。
    if (!((!order.purchaseArea || order.purchaseArea === 'gifts') && items.every(item => isSpecialPackageItem(item)) && hasSpecialPackagePayment(order))) continue;
    const amount = subtotal * BigInt(certificateMultiplier);
    const productName = items.map(item => (typeof item.name === 'string' && item.name || item.productId) + ' × ' + item.quantity).join('、');
    total += amount;
    rows.push({ id: order.id, orderId: order.id, productName, source: '特惠套餐', multiplier: certificateMultiplier, productAmount: decimalCents(subtotal), money: decimalCents(amount), createdAt: confirmedAt, memo: `特惠套餐：${productName}（商品金额${decimalCents(subtotal)} × ${certificateMultiplier}）` });
  }
  rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id));
  return { value: decimalCents(total), rows };
}

export function subscriptionCertificate(store, memberId) {
  return subscriptionCertificateDetails(store, memberId).value;
}
