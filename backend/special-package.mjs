// User-confirmed package and payment rule. No external payment provider is wired.
export const specialPackageIds = Object.freeze(['gift-partner']);
export function isSpecialPackageProduct(product) {
  const id = typeof product === 'string' ? product : product?.id;
  return specialPackageIds.includes(id) || Boolean(product && typeof product === 'object' && product.placement === 'gifts');
}
// Use frozen order identity so later product edits cannot change paid contracts.
export const isSpecialPackageItem = item => specialPackageIds.includes(item.productId) || item.purchaseArea === 'gifts';
// 2026-11-26 起特惠套餐开放「每款商品单独设置抵扣券比例」，上限与自营专区一致取 50%。
// 2026-11-30 改为「抵扣券 + 消费券 + 现金」三部分，券合计可到 100%（0 现金），逐款商品配置。
// 比例 = 0 时仍是历史的全额现金模型：存量商品、存量订单与现有收款行为一字不变。
export const maxSpecialPackagePercent = 100;
/** 直推奖两段（转消费券 + 转抵扣券）合计上限：30% */
export const maxSpecialPackageBoostPercent = 30;
export const specialPackageMixedModel = 'consumption-voucher-wechat-v1';
/** 历史全额现金模型：仅存量商品与存量订单还会出现，新单不再产出（见 specialPackagePolicy） */
export const specialPackageCashModel = 'special-package-cash-v1';

/**
 * 线下大额转账收款通道（2026-12-07 用户确认）。
 *
 * 背景：平台大额支付受限，客户以对公/银行转账付套餐款，而 2026-11-26 的硬闸把
 * 「后台确认本地收款」对特惠套餐一律封死，导致这类单无法入账。
 *
 * 约束（三者缺一不可，默认全关）：
 *   1) `settings.specialPackageOfflineTransfer.enabled === true`；
 *   2) 后台提交了转账流水号 transferProof（去空白 ≥6 位，纯描述文字不算）；
 *   3) 若配置了 maxYuan，则订单总额不得超过该上限。
 * 满足后写 `cashPayment.source='local-bookkeeping'`，钱没经过任何第三方渠道，
 * 账上必须留凭证——退款与对账全靠它。开关关闭时行为与改动前完全一致。
 */
export const offlineTransferSettingKey = 'specialPackageOfflineTransfer';
export function offlineTransferRule(store) {
  const saved = (store && typeof store.setting === 'function' ? store.setting(offlineTransferSettingKey) : null) || {};
  const maxYuan = Number(saved.maxYuan);
  return {
    enabled: saved.enabled === true,
    maxYuan: Number.isFinite(maxYuan) && maxYuan > 0 ? maxYuan : 0,
    updatedAt: saved.updatedAt || '',
    updatedBy: saved.updatedBy || ''
  };
}
/** 转账凭证：去空白后至少 6 位 */
export const offlineTransferProofOk = proof => typeof proof === 'string' && proof.replace(/\s/g, '').length >= 6;
/** 这笔单能否走线下转账通道 */
export function offlineTransferAllowed(store, order, proof) {
  if (!order || order.paymentPolicy?.model !== specialPackageCashModel) return false;
  if (!offlineTransferProofOk(proof)) return false;
  const rule = offlineTransferRule(store);
  if (!rule.enabled) return false;
  if (rule.maxYuan && order.totalCents > rule.maxYuan * 100) return false;
  return true;
}

/** 0–100 的整数比例；空值按 0，越界直接报错不静默夹取 */
function percentField(raw, label, max = maxSpecialPackagePercent) {
  const value = raw === '' || raw == null ? 0 : Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw Object.assign(new Error(label + '须为0至' + max + '的整数'), { status: 400 });
  }
  return value;
}

/**
 * 读比例：同时接受三种入参 —— 商品对象（*Percent 字段）、比例对象（electronic/consumption）、
 * 以及旧调用里的纯数字（视为抵扣券比例）。返回 undefined 表示没配。
 */
function rateValue(input, key, productKey) {
  if (typeof input === 'number') return key === 'electronic' ? input : 0;
  const direct = input?.[key];
  if (direct !== undefined && direct !== null && direct !== '') return direct;
  return input?.[productKey];
}

/**
 * 套餐支付比例（商品级）：抵扣券 + 消费券 + 现金，三项恒等于 100%。
 * 现金不落库，由前两项自动补足，避免三个字段互相打架。
 */
export function specialPackageRates(input) {
  const electronic = percentField(rateValue(input, 'electronic', 'electronicPercent'), '抵扣券比例');
  const consumption = percentField(rateValue(input, 'consumption', 'consumptionPercent'), '消费券比例');
  if (electronic + consumption > 100) {
    throw Object.assign(new Error('抵扣券与消费券比例合计不能超过100%'), { status: 400 });
  }
  return { electronic, consumption, cash: 100 - electronic - consumption };
}
/** 抵扣券比例；未配置按 0 计（即 100% 现金） */
export const specialPackageElectronicPercent = product => specialPackageRates(product).electronic;
/** 消费券比例；未配置按 0 计 */
export const specialPackageConsumptionPercent = product => specialPackageRates(product).consumption;

/**
 * 直推奖比例（商品级、两段）：把下级这单的一部分，提前从推荐人自己的积分兑成两种券。
 *   boostPercentXfq 转消费券（currency_xfq）
 *   boostPercentCny 转抵扣券（currency_cny，按会员身份分桶）
 * 合计上限 30%；都为 0 表示这款商品不发直推奖（不再回落全局 15%）。
 */
export function specialPackageBoostRates(product) {
  const xfq = percentField(product?.boostPercentXfq, '直推转消费券比例', maxSpecialPackageBoostPercent);
  const cny = percentField(product?.boostPercentCny, '直推转抵扣券比例', maxSpecialPackageBoostPercent);
  const total = xfq + cny;
  if (total > maxSpecialPackageBoostPercent) {
    throw Object.assign(new Error('直推转消费券与转抵扣券比例合计不能超过' + maxSpecialPackageBoostPercent + '%'), { status: 400 });
  }
  return { xfq, cny, total };
}
// 全额现金规则：现金一律由在线支付渠道（微信 / 随行付）收取，
// 后台不再提供「确认本地收款」——2026-11-26 起所有现金支付统一走线上。
export const specialPackageCashRule = Object.freeze({ method: 'cash', cashPercent: 100,
  electronicPercent: 0, consumptionPercent: 0, walletPercent: 0, pointsPercent: 0, provider: 'wechat', available: true });
/**
 * 商品详情/收银台展示用的支付规则：按商品三项比例生成，不再是一个固定常量。
 * method 沿用既有两个值：有现金 → electronic-cash；零现金 → electronic（纯券，无需在线支付）。
 */
export function specialPackagePaymentRule(product) {
  const rates = specialPackageRates(product);
  if (!rates.electronic && !rates.consumption) return specialPackageCashRule;
  return {
    method: rates.cash > 0 ? 'electronic-cash' : 'electronic',
    cashPercent: rates.cash,
    electronicPercent: rates.electronic,
    consumptionPercent: rates.consumption,
    walletPercent: 0,
    pointsPercent: 0,
    provider: rates.cash > 0 ? 'wechat' : 'voucher',
    available: true
  };
}

export function specialPackageCashPolicy(totalCents) {
  if (!Number.isSafeInteger(totalCents) || totalCents < 1) throw Object.assign(new Error('现金订单金额无效'), { status: 400 });
  return { model: 'special-package-cash-v1', method: 'cash', cashCents: totalCents, electronicCents: 0, walletCents: 0, pointsCents: 0 };
}
/**
 * 按商品比例冻结支付策略。
 *
 * 比例 > 0 时字段口径必须与 consumption-rules 的 cashPolicy 完全一致
 * （totalUnits / electronicUnits / cashCents），否则 frozenAccountPolicy 重算出的值
 * 对不上订单快照，收银台会报「订单支付金额不一致」。
 * 券一律取整分、现金取余数，两项恒等于订单总额，不留四舍五入短差。
 */
/**
 * 按商品比例冻结支付策略（三币种：抵扣券 + 消费券 + 现金）。
 *
 * 比例之和恒为 100%，现金由前两项自动补足；券一律取整分、现金取余数，
 * 三项恒等于订单总额，不留四舍五入短差。
 * 余数归属：先给消费券（q>0 时），保证「抵扣券按比例精确、消费券吃尾差」。
 */
export function specialPackagePolicy(totalCents, rates, { mixed = false } = {}) {
  // 与 specialPackageRates 共用同一套解析：数字 / 比例对象 / 商品对象都认。
  const { electronic: p, consumption: q } = specialPackageRates(rates);
  for (const [value, label] of [[p, '抵扣券比例'], [q, '消费券比例']]) {
    if (!Number.isInteger(value) || value < 0 || value > maxSpecialPackagePercent) throw Object.assign(new Error(label + '须为0至' + maxSpecialPackagePercent + '的整数'), { status: 400 });
  }
  if (p + q > maxSpecialPackagePercent) throw Object.assign(new Error('抵扣券与消费券比例合计不能超过100%'), { status: 400 });
  // 未配置券比例且不要求混合口径时，仍产出历史全额现金模型（存量商品零变化）。
  if (!p && !q && !mixed) return specialPackageCashPolicy(totalCents);
  if (!Number.isSafeInteger(totalCents) || totalCents < 1) throw Object.assign(new Error('订单金额无效'), { status: 400 });
  const totalUnits = totalCents * 100, cashCents = Math.round(totalCents * (100 - p - q) / 100);
  const remainingUnits = totalUnits - cashCents * 100;
  let electronicUnits, consumptionUnits;
  if (!q) { electronicUnits = remainingUnits; consumptionUnits = 0; }
  else if (!p) { electronicUnits = 0; consumptionUnits = remainingUnits; }
  else { electronicUnits = Math.round(totalUnits * p / 100); consumptionUnits = remainingUnits - electronicUnits; }
  return { model: specialPackageMixedModel, scale: 10000, totalUnits,
    electronicUnits, consumptionUnits, cashCents,
    walletUnits: 0,
    electronicPercent: p, consumptionPercent: q, cashPercent: 100 - p - q, walletPercent: 0 };
}
/** 是否为「按比例」的特惠套餐单（历史全额现金单返回 false） */
export const isSpecialPackageMixed = order => order?.paymentPolicy?.model === specialPackageMixedModel && order?.purchaseArea === 'gifts';

export function hasFullCashRecord(order) {
  const policy = order.paymentPolicy, paid = order.cashPayment;
  return policy?.model === 'special-package-cash-v1' && policy.method === 'cash'
    && policy.cashCents === order.totalCents && policy.electronicCents === 0 && policy.walletCents === 0 && policy.pointsCents === 0
    && (paid?.source === 'local-bookkeeping' || paid?.source === 'offline-transfer' || paid?.source === 'wechat-pay') && paid.status === 'recorded' && paid.method === 'cash'
    && paid.cashCents === order.totalCents && paid.electronicCents === 0 && paid.walletCents === 0 && paid.pointsCents === 0
    && !order.promotionPayment && !order.promotionGroupId;
}
/**
 * 「这单特惠套餐是否已经收款」的唯一判定。
 *
 * 两套模型并存：历史单凭证在 cashPayment（全额现金），按比例新单的凭证在
 * consumptionPayment（与自营同构）。核销、业绩、拼团资格都改调这里，
 * 否则新单会被判成「未付款」而提不了货。
 */
export function hasSpecialPackagePayment(order) {
  if (hasFullCashRecord(order)) return true;
  const receipt = order.consumptionPayment;
  return Boolean(receipt && !receipt.returnedAt && receipt.model === order.paymentPolicy?.model);
}
