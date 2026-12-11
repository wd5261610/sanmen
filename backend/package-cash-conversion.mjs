/**
 * 特惠套餐履约确认后，把直推会员的抵扣券按套餐价的一定比例转成消费券。
 *
 * 规则（2026-12-07 立、2026-12-08 两度修订）：
 *   - 适用范围：**按比例**的特惠套餐（`paymentPolicy.model = consumption-voucher-wechat-v1`），
 *     即 2088 / 5088 / 9888 三档（抵扣券 + 消费券合计 40%）。13800 本来就是 100% 现金（比例 0），
 *     模型是 `special-package-cash-v1`，**不在这条规则里**；
 *   - 触发（2026-12-08 定稿）：**履约确认（自提核销 / 配送签收）时转**。
 *     同一天早些时候曾改成「付款成交就转」，但用户随后明确「所有权益的触发时间都是履约确认」，
 *     于是统一收口到履约节点；付款只代表钱到账，不代表货已交付；
 *   - 对象：B 的**直接**推荐人 A（`member.inviterId`）；
 *   - 金额：商品金额（不含运费）× 商品配置的券比例合计 → 9888 × 40% = 3955.2；
 *   - 动作：从 A 的**抵扣券账户**扣等额，**1∶1 转进 A 的消费券账户**（`currency_xfq`）；
 *   - 不够：先记账（`pendingUnits`），等 A 账上有足够的券再转，由巡检补；
 *   - 退款：B 退款时按比例把消费券追回，并把追回的部分退回到 A 的抵扣券账户。
 *
 * 为什么是「转换」而不是「发放」：A 的券总额不增加，只是从抵扣券变成消费券。
 * 所以记账要成对——扣 cny、加 xfq，两个科目各自镜像总账号，恒等式不受影响。
 *
 * 扣哪个桶（2026-12-07 用户定）：**先扣通用桶，再扣易货桶**。
 * 抵扣券按身份分 50% 易货专用 / 50% 通用，转换必须把两个桶都算进可用额度；
 * 顺序固定为通用优先，只有通用花光了才动易货专用券。
 * 实际扣了多少、各扣哪个桶都记进记录的 `debitGeneralUnits` / `debitBarterUnits`，
 * 退款按这份明细**原路退回**——否则一笔「通用 + 易货」混合的转换撤销后，
 * 会把易货专用券洗成通用券。
 */
import { postAccountExact } from './platform-accounts.mjs';
import { accountScale } from './account-amount.mjs';
import { bucketsOf } from './voucher-buckets.mjs';
import { heldUnits } from './voucher-reservation.mjs';
import { clawbackTake } from './voucher-clawback.mjs';
import { isSpecialPackageMixed, isSpecialPackageItem, specialPackageRates, hasFullCashRecord } from './special-package.mjs';
import { fulfillmentConfirmedAt } from './order-lifecycle.mjs';

export const conversionKind = 'packageCashConversions';
export const conversionId = orderId => 'pkgCashConv-' + orderId;
export const conversionModel = 'package-cash-referral-v1';
/** 账务科目：支出抵扣券、到账消费券，都用它，方便对账时一把筛出来 */
export const conversionPostingType = 'package_cash_referral';
export const conversionRefundType = 'package_cash_referral_refund';

const yuan = units => Number(units || 0) / accountScale;
const iso = value => new Date(value).toISOString();

/**
 * 这单是否触发转换；触发时给出金额口径。
 *
 * **2026-12-08 定稿：履约确认（自提核销 / 配送签收）才转。**
 * 用户口径是「所有权益的触发时间都是履约确认」，所以这里硬性要求订单已有履约确认时点，
 * 付款成功但没提货／没签收一律返回 null —— 防止调用方在中途（比如支付回调）提前触发。
 *
 * 13800 这类纯现金模型（`special-package-cash-v1`，两项比例都为 0）仍然不触发。
 * 比例取「抵扣券比例 + 消费券比例」而不是只看抵扣券比例 —— 三档配置是 0% + 40%，
 * 只看前者会算成 0，整条规则会静默失效。
 *
 * 2026-12-09 补：**线下转账单同样要转**（用户明确「以后都要按这条来」）。
 * 线下单只是钱没走渠道，直推权益口径不能不同。付款凭据认两种：
 * `consumptionPayment`（收银台用券支付）与 `cashPayment`（线下转账全额现金）。
 * 线下单的支付快照是「全额现金」（两项比例都是 0），比例取不到时回查商品配置。
 */
function productPackagePercent(store, order) {
  if (!store) return 0;
  const item = (order?.items || []).find(isSpecialPackageItem);
  const product = item ? store.get('products', item.productId) : null;
  if (!product) return 0;
  try {
    const rates = specialPackageRates(product);
    return Number(rates.electronic || 0) + Number(rates.consumption || 0);
  } catch { return 0; }
}

export function packageCashConversionFor(order, store) {
  if (!order || order.purchaseArea !== 'gifts') return null;
  const offlinePaid = hasFullCashRecord(order);
  if (!isSpecialPackageMixed(order) && !offlinePaid) return null;
  if (!fulfillmentConfirmedAt(order)) return null;
  const receipt = order.consumptionPayment || (offlinePaid ? order.cashPayment : null);
  if (!receipt || receipt.returnedAt) return null;
  const totalCents = Number(order.totalCents || 0);
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) return null;
  const policy = order.paymentPolicy || {};
  let percent = Number(policy.electronicPercent || 0) + Number(policy.consumptionPercent || 0);
  if (!Number.isInteger(percent) || percent <= 0) percent = productPackagePercent(store, order);
  if (!Number.isInteger(percent) || percent <= 0) return null;
  // 商品金额不含运费：运费不是商品价值，不参与券的换算
  const baseCents = totalCents - Number(order.freightCents || 0);
  if (!Number.isInteger(baseCents) || baseCents <= 0) return null;
  const discountCents = Math.max(0, Number(receipt.randomDiscountCents ?? order.wechatPaySnapshot?.randomDiscountCents ?? 0) || 0);
  // 1 分 × 1% = 1 unit（1 元 = 10000 units）；百分比为整数，结果天然是整数
  return { baseCents, percent, requestedUnits: baseCents * percent, cashCents: Number(receipt.cashCents || 0), discountCents };
}

/**
 * 这笔要转的券从哪几个桶出：**先通用、后易货**。
 *
 * 冻结（其它待支付订单占住的券）不算可动用 —— 冻结是按抵扣券总额记的，
 * 所以对通用桶做保守扣减（通用 − 冻结），余额里属于易货的那部分同样被扣住。
 */
export function conversionDebitPlan(store, memberId, wantUnits, excludeOrderId = '') {
  const member = store.get('members', memberId) || {};
  const buckets = bucketsOf(member);
  const held = heldUnits(store, memberId, 'currency_cny', excludeOrderId);
  const totalAvailable = Math.max(0, buckets.total - held);
  const generalAvailable = Math.min(totalAvailable, Math.max(0, buckets.general - held));
  const general = Math.min(wantUnits, generalAvailable);
  const barter = Math.min(wantUnits - general, totalAvailable - general);
  return { general, barter, total: general + barter };
}

/** 把 A 的抵扣券转成消费券；返回实际转账额（units）与分桶明细。调用方负责整笔落库。 */
function transfer(store, record, wantUnits, order, actor, at) {
  const plan = conversionDebitPlan(store, record.inviterId, wantUnits, order.id);
  const take = plan.total;
  if (take <= 0) return { transferred: 0, general: 0, barter: 0, debitLogId: '', creditLogId: '' };
  const postingActor = { ...actor, postingAt: at };
  const amountText = yuan(take).toFixed(2);
  const bucketText = plan.barter > 0
    ? '（通用 ' + yuan(plan.general).toFixed(2) + ' + 易货 ' + yuan(plan.barter).toFixed(2) + '）'
    : '（通用 ' + amountText + '）';
  const debit = postAccountExact(store, record.inviterId, 'currency_cny', -take, conversionPostingType, order.id,
    '套餐直推转换：下级订单 ' + (Number(order.totalCents || 0) / 100).toFixed(2) + ' 元履约确认，抵扣券转出 ' + amountText + ' 元' + bucketText,
    postingActor, order.id, { buckets: { barter: -plan.barter, general: -plan.general } });
  const credit = postAccountExact(store, record.inviterId, 'currency_xfq', take, conversionPostingType, order.id,
    '套餐直推转换：下级订单 ' + (Number(order.totalCents || 0) / 100).toFixed(2) + ' 元履约确认，消费券到账 ' + amountText + ' 元', postingActor);
  return { transferred: take, general: plan.general, barter: plan.barter, debitLogId: debit.id, creditLogId: credit.id };
}

/**
 * 履约确认时结算一次。幂等：同一订单只建一条记录，后续补转走 `retryPackageCashConversions`。
 * 返回落库记录；不适用（非套餐 / 未履约确认 / 无推荐人）返回 null，不留空记录。
 */
export function settlePackageCashConversion(store, order, actor, now = Date.now()) {
  const info = packageCashConversionFor(order, store);
  if (!info) return null;
  const id = conversionId(order.id);
  const existing = store.get(conversionKind, id);
  if (existing) return existing;

  const buyer = store.get('members', order.memberId);
  if (!buyer) return null;
  const inviterId = buyer.inviterId && buyer.inviterId !== buyer.id ? buyer.inviterId : '';
  if (!inviterId) return null;
  const inviter = store.get('members', inviterId);

  const at = iso(now);
  const base = {
    name: '套餐成交·直推券转换',
    model: conversionModel,
    orderId: order.id, orderNo: order.orderNo || order.id,
    memberId: buyer.id, memberCode: buyer.memberId || '', memberName: buyer.name || '',
    inviterId, inviterName: inviter?.name || inviter?.memberId || '',
    tenantId: buyer.tenantId || '',
    baseCents: info.baseCents, baseAmount: info.baseCents / 100,
    percent: info.percent,
    cashCents: info.cashCents, cashAmount: info.cashCents / 100,
    randomDiscountCents: info.discountCents, randomDiscountAmount: info.discountCents / 100,
    requestedUnits: info.requestedUnits, requestedAmount: yuan(info.requestedUnits),
    transferredUnits: 0, transferredAmount: 0,
    debitGeneralUnits: 0, debitGeneralAmount: 0,
    debitBarterUnits: 0, debitBarterAmount: 0,
    pendingUnits: 0, pendingAmount: 0,
    reversedUnits: 0, reversedAmount: 0,
    outstandingUnits: 0, outstandingAmount: 0,
    source: 'local', createdAt: at, actor: actor?.subject || ''
  };

  const blocked = !inviter ? 'inviter-missing'
    : inviter.status !== 'normal' ? 'inviter-inactive'
      : inviter.tenantId !== buyer.tenantId ? 'tenant-mismatch'
        : '';
  if (blocked) return store.put(conversionKind, id, { ...base, status: 'skipped', reason: blocked });

  const done = transfer(store, { inviterId }, info.requestedUnits, order, actor, at);
  const pendingUnits = info.requestedUnits - done.transferred;
  return store.put(conversionKind, id, {
    ...base,
    status: pendingUnits === 0 ? 'completed' : done.transferred > 0 ? 'partial' : 'pending',
    reason: pendingUnits === 0 ? '' : 'inviter-voucher-insufficient',
    transferredUnits: done.transferred, transferredAmount: yuan(done.transferred),
    debitGeneralUnits: done.general, debitGeneralAmount: yuan(done.general),
    debitBarterUnits: done.barter, debitBarterAmount: yuan(done.barter),
    pendingUnits, pendingAmount: yuan(pendingUnits),
    debitLogId: done.debitLogId, creditLogId: done.creditLogId,
    lastConvertedAt: done.transferred > 0 ? at : ''
  });
}

/** 结算失败只留痕，绝不让 A 这边的问题回滚 B 的付款。 */
export function settlePackageCashConversionSafely(store, order, actor, now = Date.now()) {
  try {
    return settlePackageCashConversion(store, order, actor, now);
  } catch (error) {
    store.audit(actor?.subject || 'automatic', '套餐直推券转换失败，已留痕：' + String(error.message).slice(0, 200), order?.id || '');
    return null;
  }
}

/**
 * 补转巡检：A 后来有券了，把还挂着的 pendingUnits 继续转。
 * 可指定 memberId 只补某个人（A 一入账就能立刻补，不必等下一轮）。
 */
export function retryPackageCashConversions(store, { memberId = '', limit = 200, now = Date.now(), actor = { role: 'admin', subject: 'automatic' } } = {}) {
  const result = { retried: 0, converted: 0 };
  if (limit <= 0) return result;
  const at = iso(now);
  for (const record of store.all(conversionKind)) {
    if (result.retried >= limit) break;
    if (!['pending', 'partial'].includes(record.status)) continue;
    const pending = Number(record.pendingUnits || 0);
    if (pending <= 0) continue;
    if (memberId && record.inviterId !== memberId) continue;
    const order = store.order(record.orderId);
    // 订单没了或已整单退款：不再转，直接作废这笔待转额度
    if (!order || order.state === 'refunded') {
      store.put(conversionKind, record.id, { ...record, status: 'cancelled', reason: 'order-refunded', pendingUnits: 0, pendingAmount: 0, cancelledAt: at });
      continue;
    }
    try {
      store.transaction(() => {
        const latest = store.get(conversionKind, record.id);
        if (!latest || !['pending', 'partial'].includes(latest.status)) return;
        const done = transfer(store, latest, Number(latest.pendingUnits || 0), order, actor, at);
        if (done.transferred <= 0) return;
        const transferred = Number(latest.transferredUnits || 0) + done.transferred;
        const stillPending = Math.max(0, Number(latest.requestedUnits || 0) - transferred);
        const debitGeneral = Number(latest.debitGeneralUnits || 0) + done.general;
        const debitBarter = Number(latest.debitBarterUnits || 0) + done.barter;
        store.put(conversionKind, latest.id, {
          ...latest,
          status: stillPending === 0 ? 'completed' : 'partial',
          reason: stillPending === 0 ? '' : 'inviter-voucher-insufficient',
          transferredUnits: transferred, transferredAmount: yuan(transferred),
          debitGeneralUnits: debitGeneral, debitGeneralAmount: yuan(debitGeneral),
          debitBarterUnits: debitBarter, debitBarterAmount: yuan(debitBarter),
          pendingUnits: stillPending, pendingAmount: yuan(stillPending),
          debitLogId: latest.debitLogId || done.debitLogId,
          creditLogId: latest.creditLogId || done.creditLogId,
          lastConvertedAt: at
        });
        result.retried += 1; result.converted += done.transferred;
      });
    } catch {
      // 单人失败不影响其他人，下一轮继续
    }
  }
  return result;
}

/**
 * B 退款：按累计退款比例把 A 的消费券追回，追回多少就退回多少抵扣券。
 *
 * 为什么退回抵扣券：这笔消费券本来就是 A 的抵扣券换来的，撤销转换就要让它回到原账户。
 * 消费券已被 A 花掉、追不动的部分记 outstandingUnits，由巡检按有余多少追多少。
 */
export function reversePackageCashConversion(store, order, actor, { ratio = 1, now = Date.now() } = {}) {
  let record = store.get(conversionKind, conversionId(order.id));
  if (!record) return null;
  const at = iso(now);
  if (!record.transferredUnits) {
    // 一分都没转（pending / skipped）：直接作废，不碰账户
    if (record.status === 'reversed' || record.status === 'cancelled') return record;
    return store.put(conversionKind, record.id, { ...record, status: 'cancelled', reason: 'order-refunded', pendingUnits: 0, pendingAmount: 0, cancelledAt: at });
  }
  const r = Math.max(0, Math.min(1, Number(ratio) || 1));
  const target = Math.round(Number(record.transferredUnits) * r);
  const owed = target - Number(record.reversedUnits || 0);
  if (owed <= 0) return record;

  const take = clawbackTake(store, {
    memberId: record.inviterId, currency: 'currency_xfq', units: owed, minUnits: 100,
    serviceId: order.id, type: conversionRefundType,
    note: '下级套餐订单退款：追回直推转换消费券 ' + yuan(owed).toFixed(2) + ' 元', actor
  });
  if (take.taken > 0) {
    // 追回多少，抵扣券就退回多少 —— 转换撤销后 A 的账回到原样。
    // 按当初的扣款明细分桶退回（通用、易货各回各的桶）：
    // 若一律退回通用桶，一笔「先通用后易货」的转换撤销后会把易货专用券洗成通用券。
    // 老记录（2026-12-07 之前只扣通用桶）没有明细，全部回通用桶。
    const debitedGeneral = Math.max(0, Number(record.debitGeneralUnits || 0));
    const debitedBarter = Math.max(0, Number(record.debitBarterUnits || 0));
    const debitedTotal = debitedGeneral + debitedBarter;
    const backGeneral = debitedTotal > 0 ? Math.min(take.taken, Math.round(take.taken * debitedGeneral / debitedTotal)) : take.taken;
    const backBarter = take.taken - backGeneral;
    const bucketText = backBarter > 0
      ? '（通用 ' + yuan(backGeneral).toFixed(2) + ' + 易货 ' + yuan(backBarter).toFixed(2) + '）'
      : '';
    postAccountExact(store, record.inviterId, 'currency_cny', take.taken, conversionRefundType, order.id,
      '下级套餐订单退款：转换撤销，抵扣券退回 ' + yuan(take.taken).toFixed(2) + ' 元' + bucketText,
      { ...actor, postingAt: at }, order.id, { buckets: { barter: backBarter, general: backGeneral } });
    record = { ...record, reversedGeneralUnits: Number(record.reversedGeneralUnits || 0) + backGeneral, reversedBarterUnits: Number(record.reversedBarterUnits || 0) + backBarter };
  }
  const reversedUnits = Number(record.reversedUnits || 0) + take.taken;
  const outstandingUnits = Math.max(0, owed - take.taken);
  return store.put(conversionKind, record.id, {
    ...record,
    reversedUnits, reversedAmount: yuan(reversedUnits),
    outstandingUnits, outstandingAmount: yuan(outstandingUnits),
    status: target >= Number(record.transferredUnits) ? 'reversed' : record.status,
    reason: outstandingUnits > 0 ? 'refund-outstanding' : record.reason || '',
    lastReversedAt: at,
    ...(target >= Number(record.transferredUnits) ? { reversedAt: at } : {})
  });
}

/** 巡检：上次没追回来的消费券继续追（A 花掉了就等下次有余再追）。 */
export function retryPackageCashConversionClawbacks(store, { limit = 200, now = Date.now(), actor = { role: 'admin', subject: 'automatic' } } = {}) {
  const result = { retried: 0, taken: 0 };
  for (const record of store.all(conversionKind)) {
    if (result.retried >= limit) break;
    if (record.status === 'reversed') continue;
    if (!(Number(record.outstandingUnits) > 0)) continue;
    const order = store.order(record.orderId);
    if (!order) continue;
    try {
      store.transaction(() => {
        const before = Number(store.get(conversionKind, record.id)?.outstandingUnits) || 0;
        const next = reversePackageCashConversion(store, order, actor, { ratio: 1, now });
        result.retried += 1;
        result.taken += Math.max(0, before - (Number(next?.outstandingUnits) || 0));
      });
    } catch {
      // 单笔失败不影响其他人
    }
  }
  return result;
}

/** 会员视角：作为推荐人拿到的转换记录 / 作为买家触发的转换记录 */
export function memberPackageCashConversions(store, memberId, limit = 30) {
  return store.all(conversionKind)
    .filter(row => row.inviterId === memberId || row.memberId === memberId)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, limit)
    .map(row => ({
      id: row.id, orderId: row.orderId, orderNo: row.orderNo,
      buyerName: row.memberName, inviterName: row.inviterName,
      baseAmount: row.baseAmount, percent: row.percent,
      requestedAmount: row.requestedAmount, transferredAmount: row.transferredAmount,
      pendingAmount: row.pendingAmount, status: row.status, reason: row.reason || '', createdAt: row.createdAt
    }));
}
