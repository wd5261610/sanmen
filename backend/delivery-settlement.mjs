/**
 * 配送订单的结算快照（商家应得 = 公司应结给商家的钱）
 *
 * ## 口径（用户 2026-11-18 拍板）
 *   结算价优先：商品维护了「结算价」就按 结算价 × 数量 算商家应得，公司赚差价；
 *   没维护结算价的行，才回退到 行实收 ×（1 − 门店服务费率）。
 * 两套资料任何一套缺失都不会让整张单结算不出来，缺失的那一段各自回退。
 *
 * ## 为什么要落快照
 * 结算单要能重打、能追溯。若渲染时现查商品价，商家明天改了结算价，
 * 今天这张单重打出来的数字就变了，两边必然对不上账。
 * 所以发货那一刻把整份结算算好写进订单（order.deliverySettlement），
 * 之后渲染只读快照，绝不重算。
 *
 * ## 金额分层（与 business-reports / company-account 一致）
 *   现金、消费券、抵扣券三者分开记，绝不混加成「营业额」；
 *   运费归公司，不参与商家结算，单列出来但不进商家应结。
 */
export const deliverySettlementModel = 'settlement-price-first-v1';

// 本模块会被 domain.mjs 引用，不能再反向 import domain 的 fail（会成环）。
// 错误形状与 domain.fail 一致：带 status，路由层按同一套逻辑回 4xx。
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };

const cents = value => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
};

/** 渠道实收优先，其次本地记账，再次下单时的付款政策；都没有就返回 null（交由调用方兜底） */
export function deliveryCashCents(order) {
  const candidates = [order?.wechatPayment?.amountCents, order?.cashPayment?.cashCents, order?.paymentPolicy?.cashCents];
  for (const value of candidates) {
    const n = Number(value);
    if (Number.isSafeInteger(n) && n >= 0 && n !== 0) return n;
  }
  // 全额券订单：三处都是 0，确实是 0 元现金，不是缺数据
  if (candidates.some(value => Number(value) === 0)) return 0;
  return null;
}

/** 券按「万分之一元」存储：1 元 = 10000 units，换成「分」要除以 100 */
export function deliveryVoucherCents(order) {
  // 优先用实际分摊（appliedPolicy）：特惠套餐的消费券按「能抵多少抵多少」扣，
  // 实扣额可能与下单时冻结的配比不同，结算单要跟真实收款对得上。
  const policy = order?.appliedPolicy || order?.paymentPolicy || {};
  const electronic = Number(policy.electronicUnits) || 0;
  const consumption = Number(policy.consumptionUnits) || 0;
  return Math.round((electronic + consumption) / 100);
}

/** 订单归属的商家：商品所属店铺的店主 → 其名下门店 */
export function resolveDeliveryMerchant(store, order) {
  const shopId = order?.shopId || (order?.items || [])[0]?.shopId || '';
  const shop = shopId ? store.all('platformShops').find(row => row.id === shopId) || null : null;
  const ownerMemberId = shop?.ownerId || '';
  const owner = ownerMemberId ? store.get('members', ownerMemberId) : null;
  const storeRow = ownerMemberId ? store.all('stores').find(row => row.ownerMemberId === ownerMemberId && row.status !== 'hidden') || null : null;
  return {
    memberId: ownerMemberId,
    name: storeRow?.name || shop?.shopname || owner?.name || '平台直营',
    storeId: storeRow?.id || '',
    storeName: storeRow?.name || '',
    feeBps: Number.isFinite(Number(storeRow?.feeBps)) ? Number(storeRow.feeBps) : 0,
    source: storeRow ? 'store' : owner ? 'shop-owner' : 'platform',
  };
}

/**
 * 算一份结算快照。纯计算，不写库 —— 由调用方（发货动作）决定何时落进订单。
 */
export function buildDeliverySettlement(store, order, { at = new Date().toISOString() } = {}) {
  const merchant = resolveDeliveryMerchant(store, order);
  const items = Array.isArray(order?.items) ? order.items : [];
  if (!items.length) fail('订单没有商品明细，无法生成结算单', 409);

  const freightCents = cents(order.freightCents);
  const goodsTotal = items.reduce((sum, item) => {
    const lineCents = Number.isFinite(Number(item.subtotalCents)) ? cents(item.subtotalCents) : cents(item.unitCents) * (Number(item.quantity) || 0);
    return sum + lineCents;
  }, 0);

  const cashCents = deliveryCashCents(order);
  const voucherCents = deliveryVoucherCents(order);
  const warnings = [];
  let receivedCents;
  if (cashCents === null && voucherCents === 0) {
    receivedCents = cents(order.totalCents);
    warnings.push('订单缺少收款凭据，按订单金额计');
  } else {
    receivedCents = (cashCents || 0) + voucherCents;
  }
  // 运费是公司收的物流费，不构成商家货款
  const goodsReceived = Math.max(0, receivedCents - freightCents);
  if (goodsReceived !== receivedCents - freightCents) warnings.push('实收不足以覆盖运费，已按 0 计商品实收');

  const feeRate = Math.min(10000, Math.max(0, merchant.feeBps)) / 10000;
  let allocated = 0;
  const lines = items.map((item, index) => {
    const quantity = Number(item.quantity) || 0;
    const lineCents = Number.isFinite(Number(item.subtotalCents)) ? cents(item.subtotalCents) : cents(item.unitCents) * quantity;
    // 最后一行吃掉舍入差额，保证各行实收合计精确等于商品实收
    const lineReceived = index === items.length - 1
      ? Math.max(0, goodsReceived - allocated)
      : (goodsTotal > 0 ? Math.round(goodsReceived * (lineCents / goodsTotal)) : 0);
    allocated += lineReceived;

    const product = item.productId ? store.get('products', item.productId) : null;
    const unitSettlementCents = Math.round(Number(product?.settlementPrice || 0) * 100);
    const byPrice = unitSettlementCents > 0;
    const settlementCents = byPrice ? unitSettlementCents * quantity : Math.round(lineReceived * (1 - feeRate));
    return {
      productId: item.productId || '',
      name: item.name || item.productName || '',
      quantity,
      unitCents: cents(item.unitCents),
      lineCents,
      receivedCents: lineReceived,
      settlementUnitCents: byPrice ? unitSettlementCents : 0,
      settlementCents,
      basis: byPrice ? 'settlement-price' : 'fee-rate',
    };
  });

  const payableCents = lines.reduce((sum, line) => sum + line.settlementCents, 0);
  const feeCents = goodsReceived - payableCents;
  if (feeCents < 0) warnings.push('结算价合计高于商品实收，平台倒挂');

  return {
    model: deliverySettlementModel,
    at,
    orderId: order.id,
    merchant,
    freightCents,
    goodsTotalCents: goodsTotal,
    receivedCents,
    goodsReceivedCents: goodsReceived,
    cashCents: cashCents === null ? receivedCents - voucherCents : cashCents,
    // 现金里属于商品的那部分：运费只收现金，必须先扣掉，否则「商品实收 354 / 现金 362」
    // 两个数字并排印在同一张单上，商家会以为账错了。
    goodsCashCents: Math.max(0, (cashCents === null ? receivedCents - voucherCents : cashCents) - freightCents),
    electronicCents: Math.round((Number((order?.appliedPolicy || order?.paymentPolicy || {}).electronicUnits) || 0) / 100),
    consumptionCents: Math.round((Number((order?.appliedPolicy || order?.paymentPolicy || {}).consumptionUnits) || 0) / 100),
    voucherCents,
    payableCents,
    feeCents,
    feeBps: merchant.feeBps,
    pricing: lines.some(line => line.basis === 'settlement-price') ? (lines.every(line => line.basis === 'settlement-price') ? 'settlement-price' : 'mixed') : 'fee-rate',
    lines,
    warnings,
  };
}
