import { fail } from './domain.mjs';
import { isConsumptionProduct, isConsumptionItem } from './consumption-rules.mjs';
import { isSpecialPackageProduct, isSpecialPackageItem, hasFullCashRecord } from './special-package.mjs';
import { accountScale, formatAccount } from './account-amount.mjs';
import { postAccountExact } from './platform-accounts.mjs';
import { clawbackTake } from './voucher-clawback.mjs';
import { reverseByGrantPlan } from './voucher-buckets.mjs';
import { createReportingPlan, cancelReportingPlan } from './reporting-exchange.mjs';
import { settleReportingBoostSafely, reverseReportingBoost } from './reporting-referral-boost.mjs';

/** 算力积分币种：按板块倍率进算力积分账户（自营专区 ×1、特惠套餐 ×2） */
export const reportingCurrency = 'currency_bdjf';
/** 赠送抵扣券币种：特惠套餐 ×1 直接进抵扣券账户（自营专区 2026-12-04 起不送） */
export const rewardVoucherCurrency = 'currency_cny';
/** 特惠套餐口径模型名：×1 抵扣券 + ×2 算力积分 */
export const reportingModel = 'reporting-reward-v2';
/** 自营专区口径模型名（2026-12-04 起）：商品金额 ×1 算力积分，不再送抵扣券 */
export const reportingModelSavings = 'reporting-reward-v3';
/** 历史口径模型名：×3 全部进算力积分。已下单的老订单按老合同结清，不追溯重算。 */
export const legacyReportingModel = 'reporting-points-3x-v1';
/**
 * 分板块倍率（2026-12-04 用户确认）：
 *   自营专区 savings —— 金额 ×1 算力积分，抵扣券 ×0（原来 ×2 + ×1）；
 *   特惠套餐 gifts   —— 维持 2026-11-24 口径：×2 算力积分 + ×1 抵扣券。
 * 历史订单仍按快照里的 model 重算，不因这次改动被改写。
 */
export const reportingRates = Object.freeze({
  savings: Object.freeze({ points: 1, voucher: 0 }),
  gifts: Object.freeze({ points: 2, voucher: 1 })
});
/** 特惠套餐基准倍率（兼容旧引用，勿用于自营专区） */
export const reportingMultipliers = reportingRates.gifts;
export const reportingRatesFor = purchaseArea => purchaseArea === 'savings' ? reportingRates.savings : reportingRates.gifts;
export const reportingModelFor = purchaseArea => purchaseArea === 'savings' ? reportingModelSavings : reportingModel;

export const formatReportingPoints = value => formatAccount(value).replace(/\.0+$/, '');
export const reportingProduct = product => isConsumptionProduct(product) || isSpecialPackageProduct(product);

/** 计入赠送的商品行：特惠套餐整单计入，自营专区按消费专区的商品判定 */
const eligibleItems = (items, purchaseArea) => items.filter(i => isSpecialPackageItem(i) || purchaseArea === 'savings' && isConsumptionItem(i));

/**
 * 当前赠送策略：冻结「商品金额」这一个基数，再按两个倍率派生两种权益。
 *
 * 基数只算商品小计，**不含运费**；倍率与付款方式无关——券抵扣、现金、第三方通道
 * 收到的钱都是会员付出的对价，不因付款方式增减权益。
 * 拼团单不发（促销合同另算），历史订单没有快照也不补发。
 *
 * 倍率按板块取（2026-12-04）：自营专区 ×1 算力积分 + ×0 抵扣券；
 * 特惠套餐维持 ×2 + ×1。`options.model` 用于按旧快照重算（发放校验），
 * 保证已下单未履约的老订单不会被新规则改写成「快照不一致」而永远发不出去。
 */
export function reportingPolicy(items, purchaseArea, promotionGroupId, options = {}) {
  if (promotionGroupId) return undefined;
  const eligible = eligibleItems(items, purchaseArea);
  if (!eligible.length) return undefined;
  const baseCents = eligible.reduce((sum, i) => sum + i.subtotalCents, 0);
  if (!Number.isSafeInteger(baseCents) || baseCents < 1) fail('赠送权益数量超限', 409);
  const model = options.model || reportingModelFor(purchaseArea);
  const rates = model === reportingModelSavings ? reportingRates.savings : reportingRates.gifts;
  // 1 元 = 100 分 = 10000 units：baseCents × 倍率 × 100 即为该账户的 units
  const pointsUnits = baseCents * rates.points * 100;
  const voucherUnits = baseCents * rates.voucher * 100;
  if (!Number.isSafeInteger(pointsUnits) || !Number.isSafeInteger(voucherUnits) || pointsUnits > 1000000000000 || voucherUnits > 1000000000000) fail('赠送权益数量超限', 409);
  return {
    model,
    currency: reportingCurrency,
    voucherCurrency: rewardVoucherCurrency,
    baseCents,
    pointsMultiplier: rates.points,
    voucherMultiplier: rates.voucher,
    pointsUnits,
    voucherUnits,
    scale: accountScale,
    points: formatReportingPoints(pointsUnits / accountScale),
    voucher: formatAccount(voucherUnits / accountScale)
  };
}

/** 历史口径（×3 全积分）：只用于核对与结清改动前已下单、尚未发放的老订单 */
export function legacyReportingPolicy(items, purchaseArea, promotionGroupId) {
  if (promotionGroupId) return undefined;
  const eligible = eligibleItems(items, purchaseArea);
  if (!eligible.length) return undefined;
  const baseCents = eligible.reduce((sum, i) => sum + i.subtotalCents, 0), units = baseCents * 3 * 100;
  if (!Number.isSafeInteger(baseCents) || baseCents < 1 || !Number.isSafeInteger(units) || units > 1000000000000) fail('算力积分数量超限', 409);
  return { model: legacyReportingModel, currency: reportingCurrency, multiplier: 3, baseCents, units, scale: accountScale, points: formatReportingPoints(units / accountScale) };
}

/**
 * 履约确认：货真正交到会员手上。
 *
 * 自提单看核销回执（pickupReceipt，店员扫码或后台整单核销），
 * 配送单看签收（receive 之后订单进 commenting，完成是 completed）。
 * 付款成功但没交付不算——付了钱又退款，权益不该提前发出去。
 */
export function reportingFulfilled(order) {
  if (!order) return false;
  if (order.pickupReceipt) return true;
  return ['commenting', 'completed'].includes(order.state);
}

/**
 * 发放赠送权益，**必须在履约确认之后**调用。
 *
 * 一次写两笔账：算力积分进 currency_bdjf、抵扣券进 currency_cny，
 * 两笔共用同一个订单号，退款时各自按账龄追回。
 * 没有策略快照 = 历史订单，不发也不补发。
 */
export function grantReportingPoints(store, order, actor, options = {}) {
  const policy = order.reportingPointsPolicy;
  if (!policy || order.reportingPointsReward) return;
  const legacy = policy.model === legacyReportingModel;
  // 按快照里的 model 重算，而不是按「当前规则」重算：
  // 2026-12-04 自营专区改成 ×1 后，改动前已下单未核销的订单仍是 ×2 + ×1 的老合同，
  // 必须按老倍率校验，否则会以「规则快照不一致」永久发不出去。
  const expected = legacy
    ? legacyReportingPolicy(order.items, order.purchaseArea, order.promotionGroupId)
    : reportingPolicy(order.items, order.purchaseArea, order.promotionGroupId, { model: policy.model });
  if (!expected || Object.entries(expected).some(([key, value]) => policy[key] !== value)) fail('赠送权益规则快照不一致', 409);
  const receipt = order.consumptionPayment;
  // 用户口径（2026-11-01）：权益基数恒为商品金额，与付款方式无关。
  // 券抵扣和现金都是会员付出的对价——券本就是平台先前发给会员的权益，
  // 以前「含现金就不发」的判定会让会员用了券反而没积分，与规则原文冲突。
  const accountPaid = Boolean(receipt) && !receipt.returnedAt && receipt.source !== 'wechat-pay';
  // 在线通道实收：全额现金由状态机写 cashPayment；混合支付只写 consumptionPayment(source=wechat-pay)。
  const channelPaid = options.wechatSettled === true
    || receipt?.source === 'wechat-pay'
    || (order.cashPayment?.source === 'wechat-pay' && order.cashPayment?.status === 'recorded');
  if (order.source === 'synthetic' || !(accountPaid || channelPaid || hasFullCashRecord(order))) fail('赠送权益须在有效付款后发放', 409);
  if (!reportingFulfilled(order)) fail('赠送权益须在付款并核销后发放', 409);
  const paymentSource = receipt?.source || order.cashPayment?.source || (options.wechatSettled ? 'wechat-pay' : '');
  const fulfillSource = order.pickupReceipt ? 'pickup' : 'delivery';
  const baseYuan = (policy.baseCents / 100).toFixed(2), grantedAt = new Date().toISOString();
  if (legacy) {
    const log = postAccountExact(store, order.memberId, reportingCurrency, policy.units, 'reporting_grant', order.id, '商品金额' + baseYuan + '元 × 3 赠送算力积分', actor);
    order.reportingPointsReward = { ...policy, logId: log.id, grantedAt, paymentSource, fulfillSource };
    return;
  }
  const pointsLog = postAccountExact(store, order.memberId, reportingCurrency, policy.pointsUnits, 'reporting_grant', order.id, '商品金额' + baseYuan + '元 × ' + policy.pointsMultiplier + ' 赠送算力积分', actor);
  // 自营专区（2026-12-04 起） voucherMultiplier = 0：不写抵扣券流水，也不留 voucherLogId，
  // 退款冲回时自然只走积分账户，不会因为「找不到券流水」卡住。
  const voucherLog = policy.voucherUnits > 0
    ? postAccountExact(store, order.memberId, rewardVoucherCurrency, policy.voucherUnits, 'reporting_voucher_grant', order.id, '商品金额' + baseYuan + '元 × ' + policy.voucherMultiplier + ' 赠送抵扣券', actor)
    : null;
  order.reportingPointsReward = { ...policy, logId: pointsLog.id, ...(voucherLog ? { voucherLogId: voucherLog.id } : {}), grantedAt, paymentSource, fulfillSource };
  // 建「按日释放」计划：从次日开始，每天释放该单金额 × 0.85%~0.89%，发满为止。
  // 建计划与发放同一事务，账上有积分但没计划的单不会出现（那意味着这笔积分永远不会变券）。
  createReportingPlan(store, order, { now: Date.now() });
  // 直推加速：A 是 B 的推荐人时，把这单的 15% 从 A 的算力积分即时兑成消费券。
  // A 那边的任何异常都不阻断 B 的核销签收（Safely 内部只留痕）。
  settleReportingBoostSafely(store, order, actor);
}

/** 缺口登记字段：尚有这么多 units 算力积分没追回来（>0 时整单不算冲回完成） */
export const reportingOutstandingField = 'outstandingUnits';
/**
 * 履约确认时发放，**失败只留痕、绝不阻断核销与签收**。
 *
 * 货已经交到会员手里，账面上的一次规则快照异常不能让会员提不走货。
 * 失败原因写在订单上，由自动巡检补发（见 platform-automation 的 reportingGrant 巡检）。
 */
export function grantReportingPointsSafely(store, order, actor) {
  if (order.reportingPointsReward) return;
  try {
    grantReportingPoints(store, order, actor);
    if (order.reportingPointsReward) delete order.reportingPointsGrantError;
  } catch (error) {
    order.reportingPointsGrantError = String(error.message).slice(0, 200);
    order.reportingPointsGrantFailedAt = new Date().toISOString();
    store.audit(actor?.subject || 'automatic', '赠送权益发放失败，已留痕待巡检重试：' + order.reportingPointsGrantError, order.id);
  }
}/** 追回比例：1 算力积分自动兑换 1 单位抵扣券，追回时同额 */
export const exchangeRecoveryNote = '订单退款追回已自动兑换的算力积分（1∶1）';

const guarded = (store, logId, memberId, orderId, units) => {
  const original = store.get('platformCurrencyLogs', logId);
  return original?.currency === reportingCurrency && original.user_id === memberId && original.service_ids === orderId && original.type === 'reporting_grant' && original.units === units;
};
const guardedVoucher = (store, logId, memberId, orderId, units) => {
  const original = store.get('platformCurrencyLogs', logId);
  return original?.currency === rewardVoucherCurrency && original.user_id === memberId && original.service_ids === orderId && original.type === 'reporting_voucher_grant' && original.units === units;
};

const clampRatio = value => {
  const ratio = Number(value);
  return Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 1;
};

/**
 * 自动巡检：已履约确认却还没发放的订单补发。
 *
 * 正常路径不会留到这里（核销、签收当场就发），只有在发放那一刻事务异常
 * 或规则快照被改动导致当场失败时兜底。跑在每日自动兑换之前：
 * 先把该发的发出去，再参与当天的兑换。
 */
export function grantFulfilledReportingRewards(store, { limit = 200, actor = { role: 'admin', subject: 'automatic' } } = {}) {
  const result = { granted: 0, failed: 0, skipped: 0 };
  for (const order of store.orders()) {
    if (result.granted >= limit) break;
    if (order.reportingPointsReward) continue;
    if (!order.reportingPointsPolicy || !reportingFulfilled(order)) continue;
    if (order.source === 'synthetic' || ['unpaid', 'cancelled', 'refunded'].includes(order.state)) { result.skipped++; continue; }
    try {
      store.transaction(() => {
        const fresh = store.order(order.id);
        grantReportingPoints(store, fresh, actor);
        if (fresh.reportingPointsReward) { delete fresh.reportingPointsGrantError; delete fresh.reportingPointsGrantFailedAt; store.saveOrder(fresh); result.granted++; }
      });
    } catch (error) {
      result.failed++;
      store.audit(actor.subject, '赠送权益补发失败：' + String(error.message).slice(0, 200), order.id);
    }
  }
  return result;
}

/**
 * 冲回赠送权益。整单退款一次冲完；部分退款按累计退款比例分次冲回。
 *
 * options.ratio 是「到目前为止累计应冲回的比例」（已退金额 / 订单金额），
 * 内部按比例分别算出积分与抵扣券的目标值，只冲「目标 − 已冲」的差额，
 * 多次部分退款不会因为每次四舍五入而多冲或少冲，最后一次自然补齐余量。
 *
 * **这里绝不允许因为余额不足而抛错。** 原因就是本轮要修的那个坑：
 * 在线通道退款的顺序是「渠道先把钱退给会员 → 再回来落本地账」，
 * 一旦落账因为权益追不回来而整笔回滚，就会同时出现三件事——
 * 钱已经出去了、订单还挂在发货中、售后单永远停在退款处理中，
 * 而会员当初拿到的抵扣券也没人追回。钱和账一起错，且没有任何自动修复路径。
 *
 * 追回顺序（每个账户各自独立）：
 *   ① 账户里还剩下的余额，有多少追多少；
 *   ② 不够的部分登记缺口，由 voucher-clawback 巡检按「有余多少追多少」自动补追；
 *   ③ 算力积分被自动兑换成抵扣券的，按 1∶1 从抵扣券账户继续追。
 */
/**
 * 读「赠送券入账时的分桶凭证」，供退款原路回冲。
 * 老数据（2026-11 之前）没有 bucketUnits，返回 null，调用方退回先扣易货桶的旧口径。
 */
function voucherGrantBuckets(store, reward) {
  if (!reward?.voucherLogId) return null;
  const log = store.get('platformCurrencyLogs', reward.voucherLogId);
  const buckets = log?.bucketUnits;
  if (!buckets) return null;
  const barter = Number(buckets.barter || 0), general = Number(buckets.general || 0);
  return barter + general > 0 ? { barter, general } : null;
}

export function reverseReportingPoints(store, order, actor, options = {}) {
  const reward = order.reportingPointsReward;
  if (!reward || reward.reversedAt) return;
  const legacy = reward.model === legacyReportingModel;
  if (legacy ? (reward.currency !== reportingCurrency || !Number.isSafeInteger(reward.units) || reward.units < 1) : (reward.currency !== reportingCurrency || reward.voucherCurrency !== rewardVoucherCurrency || !Number.isSafeInteger(reward.pointsUnits) || reward.pointsUnits < 0 || !Number.isSafeInteger(reward.voucherUnits) || reward.voucherUnits < 0)) fail('赠送权益原入账记录不一致', 409);
  if (!guarded(store, reward.logId, order.memberId, order.id, legacy ? reward.units : reward.pointsUnits)) fail('赠送权益原入账记录不一致', 409);
  if (!legacy && reward.voucherUnits > 0 && !guardedVoucher(store, reward.voucherLogId, order.memberId, order.id, reward.voucherUnits)) fail('赠送权益原入账记录不一致', 409);
  // 比例来源：新调用方直接给 ratio；历史调用方给 targetUnits（目标积分），这里反推比例
  const grantedPoints = legacy ? reward.units : reward.pointsUnits;
  const ratio = options.ratio != null
    ? clampRatio(options.ratio)
    : options.targetUnits != null && grantedPoints > 0 ? clampRatio(Number(options.targetUnits) / grantedPoints) : 1;
  const reversedPoints = Number(reward.reversedUnits || 0);
  const reversedVoucher = Number(legacy ? reward.recoveredElectronicUnits || 0 : reward.reversedVoucherUnits || 0);
  if (!Number.isSafeInteger(reversedPoints) || !Number.isSafeInteger(reversedVoucher) || reversedPoints < 0 || reversedVoucher < 0 || reversedPoints > grantedPoints || reversedVoucher > (legacy ? grantedPoints : reward.voucherUnits)) fail('赠送权益已冲回数量异常', 409);
  const targetPoints = legacy ? Math.round(grantedPoints * ratio) : Math.min(grantedPoints, Math.round(grantedPoints * ratio));
  const targetVoucher = legacy ? 0 : Math.min(reward.voucherUnits, Math.round(reward.voucherUnits * ratio));
  const complete = ratio >= 1;
  const memberId = order.memberId, serviceId = order.id, at = new Date().toISOString();
  const baseNote = complete ? '订单退款撤回赠送算力积分' : '订单部分退款按比例撤回赠送算力积分';

  // ① 算力积分账户：先扣余额，缺口再按 1∶1 从抵扣券里追
  const owedPoints = targetPoints - reversedPoints;
  let fromPoints = { taken: 0, outstanding: Math.max(0, owedPoints), logs: [] };
  let fromVoucherForPoints = { taken: 0, outstanding: 0, logs: [] };
  if (owedPoints > 0) {
    fromPoints = clawbackTake(store, {
      memberId, currency: reportingCurrency, units: owedPoints, minUnits: 1,
      serviceId, type: 'reporting_refund', note: baseNote, actor
    });
    if (fromPoints.outstanding > 0) fromVoucherForPoints = clawbackTake(store, {
      memberId, currency: rewardVoucherCurrency, units: fromPoints.outstanding, minUnits: 1,
      serviceId, type: 'reporting_refund', note: exchangeRecoveryNote, actor
    });
  }

  // ② 抵扣券账户：×1 那部分本来就是直接发的券，按比例原路追回。
  //    与上面「积分缺口 1∶1 转券追」是两笔独立目标：两边都要追满，不能互相抵。
  //    分桶按赠送流水的 bucketUnits 原比例回冲（2026-12-04）：否则套餐单退款时
  //    会先扣易货桶，把易货专用券洗成通用券。
  const grantBuckets = voucherGrantBuckets(store, reward);
  const owedVoucher = targetVoucher - reversedVoucher;
  const fromOwnVoucher = owedVoucher > 0
    ? clawbackTake(store, {
      memberId, currency: rewardVoucherCurrency, units: owedVoucher, minUnits: 1,
      serviceId, type: 'reporting_voucher_refund', note: complete ? '订单退款撤回赠送抵扣券' : '订单部分退款按比例撤回赠送抵扣券', actor,
      buckets: (member, units) => reverseByGrantPlan(member, units, grantBuckets)
    })
    : { taken: 0, outstanding: 0, logs: [] };

  const outstandingUnits = fromVoucherForPoints.outstanding;
  const outstandingVoucherUnits = fromOwnVoucher.outstanding;
  const logId = [...fromPoints.logs, ...fromVoucherForPoints.logs, ...fromOwnVoucher.logs].at(-1) || '';

  reward.reversedUnits = reversedPoints + fromPoints.taken;
  if (legacy) reward.recoveredElectronicUnits = reversedVoucher + fromVoucherForPoints.taken + fromOwnVoucher.taken;
  else reward.reversedVoucherUnits = reversedVoucher + fromVoucherForPoints.taken + fromOwnVoucher.taken;
  reward.outstandingUnits = outstandingUnits;
  reward.outstandingVoucherUnits = outstandingVoucherUnits;
  reward.lastReversedAt = at;
  if (logId) reward.lastReversalLogId = logId;
  if (outstandingUnits > 0 || outstandingVoucherUnits > 0) {
    reward.reversalStatus = 'reversing';
    reward.outstandingNote = [
      outstandingUnits > 0 ? '尚有 ' + formatReportingPoints(outstandingUnits / accountScale) + ' 算力积分' : '',
      outstandingVoucherUnits > 0 ? '尚有 ' + formatAccount(outstandingVoucherUnits / accountScale) + ' 抵扣券' : ''
    ].filter(Boolean).join('、') + ' 未追回，账户有余额时自动补追';
    store.audit(actor.subject, '订单退款撤回赠送权益，会员账户余额不足，缺口已登记待自动补追', order.id);
  } else {
    reward.outstandingNote = '';
  }
  if (complete && outstandingUnits <= 0 && outstandingVoucherUnits <= 0) {
    reward.reversedAt = at;
    reward.reversalLogId = logId;
    reward.reversalStatus = 'reversed';
    delete reward.outstandingNote;
  }
  // 退款同时停发该单的算力积分计划：整单直接停，部分退款按比例缩池子。
  // 放在最后一步：先把账追回来再停计划，中途抛错也不会出现「计划还在发、钱已经退了」。
  cancelReportingPlan(store, order.id, { ratio, now: Date.now(), reason: complete ? '订单退款停发' : '订单部分退款缩减发放计划' });
  // 直推加速是「拿 A 的积分换来的」，退款要按同一比例撤回：消费券收回、积分还给 A 并重开计划。
  // 同样不允许抛错 —— 渠道已经把钱退给会员，这里失败只会让整笔退款卡住。
  try {
    reverseReportingBoost(store, order, actor, { ratio, reason: complete ? '下级订单退款' : '下级订单部分退款', now: Date.now() });
  } catch (error) {
    store.audit(actor.subject, '直推加速退款撤回失败，待巡检补追：' + String(error.message).slice(0, 200), order.id);
  }
}
