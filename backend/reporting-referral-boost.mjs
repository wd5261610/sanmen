/**
 * 特惠套餐直推加速：让推荐人把「下级这单的一部分」提前从自己的积分里兑成消费券。
 *
 * 规则（2026-11-27 用户确认）：
 *   - 关系：B 的**直接**推荐人 A（`member.inviterId`，一生只绑定一次）；
 *   - 触发：B 的特惠套餐订单**履约确认**时，与 B 自己的算力积分发放同一事务；
 *   - 额度：B 订单商品金额（不含运费）× 15%（13800 → 2070）；
 *   - 扣款顺序：**加速积分 → 算力积分 → 消费积分**（2026-11-30 起加速积分排第一）：
 *       先扣平台专给的「加速积分」（专款专用、无日释放计划，扣它不影响会员的抵扣券节奏），
 *       再扣算力积分（扣多少同步缩多少日释放计划），最后才扣消费积分；
 *   - 到账：等额**消费券**（currency_xfq），1∶1，不是抵扣券；
 *   - 口径：**转换**，A 总共不多拿 —— 扣走的算力积分同步缩减 A 的发放计划（reporting-exchange.shrinkReportingPlans）；
 *   - 都不够：按能扣多少发多少，差额不补、不挂账；
 *   - B 退款：按退款比例追回 A 的消费券，并把额度还回计划（撤销转换）。
 *
 * 为什么扣的是「账户余额」而不是「某一单的池子」：算力积分账户就是所有计划未发部分的合计，
 * 二者恒等。A 买了 13800 的套餐，账上立刻有 27600 —— 这 2070 直接从这笔池子里出，不用等日释放。
 */
import { postAccountExact } from './platform-accounts.mjs';
import { accountUnits, accountScale } from './account-amount.mjs';
import { reservedQuotaUnits } from './points-reservation.mjs';
import { clawbackTake } from './voucher-clawback.mjs';
import { isSpecialPackageItem, specialPackageBoostRates } from './special-package.mjs';
import { shrinkReportingPlans, restoreReportingPlans } from './reporting-exchange.mjs';

export const boostModel = 'reporting-referral-boost-v1';
export const boostKind = 'reportingReferralBoosts';
/** orderBps 为万分位：1500 = 15% */
export const defaultBoostRule = Object.freeze({ enabled: true, model: boostModel, orderBps: 1500 });

export const boostRecordId = orderId => 'reportingBoost-' + orderId;

/**
 * 现行规则；保存在 `reportingReferralBoostRule` 设置里，后台可开关与改比例。
 *
 * `effectiveFrom` 在首次读取时固化：补发巡检只处理这之后的订单，
 * 否则规则一上线就会把历史上所有有推荐人的订单全补一遍加速。
 */
export function reportingBoostRule(store) {
  const saved = store.setting('reportingReferralBoostRule') || {};
  const bps = Number(saved.orderBps);
  let effectiveFrom = saved.effectiveFrom;
  if (!effectiveFrom) {
    effectiveFrom = new Date().toISOString();
    store.setting('reportingReferralBoostRule', { ...defaultBoostRule, ...saved, effectiveFrom });
  }
  return {
    ...defaultBoostRule, ...saved, effectiveFrom,
    orderBps: Number.isFinite(bps) && bps > 0 && bps <= 10000 ? Math.floor(bps) : defaultBoostRule.orderBps
  };
}

/** 额度（units）：商品金额（分）× 比例，四舍五入到「分」 */
export const boostUnitsFor = (baseCents, bps) => Math.round(Number(baseCents) * Number(bps) / 10000) * 100;

/**
 * 这笔订单适用的直推比例：优先用下单时冻结的快照，存量订单回查商品当前配置。
 * 商品已删除或配置非法（越界）时按 0 处理 —— 奖励发不出去可以补，履约不能因此中断。
 */
const boostRatesFor = (store, order) => {
  const frozen = order?.boostPolicy;
  if (frozen && Number.isFinite(Number(frozen.total))) {
    return { xfq: Number(frozen.xfq) || 0, cny: Number(frozen.cny) || 0, total: Number(frozen.total) || 0 };
  }
  const item = (order?.items || []).find(isSpecialPackageItem);
  const product = item ? store.get('products', item.productId) : null;
  if (!product) return { xfq: 0, cny: 0, total: 0 };
  try { return specialPackageBoostRates(product); } catch { return { xfq: 0, cny: 0, total: 0 }; }
};

const yuan = units => (Number(units) || 0) / accountScale;
const pct = bps => (Number(bps) / 100).toFixed(2).replace(/\.?0+$/, '') + '%';

/** 结算只认含特惠套餐商品的订单：自营专区的订单不发这笔加速 */
const isPackageOrder = order => (order?.items || []).some(isSpecialPackageItem);

/**
 * 履约时结算 A 的加速兑换。返回落库的记录（没有推荐人则返回 null，不留空记录）。
 *
 * 失败不抛错由调用方决定：调用处是「B 的权益发放」，A 这里出错不能连累 B 收货。
 */
export function settleReportingBoost(store, order, actor, now = Date.now()) {
  const reward = order?.reportingPointsReward;
  if (!reward || !Number.isSafeInteger(reward.baseCents) || reward.baseCents <= 0) return null;
  if (!isPackageOrder(order)) return null;
  const rule = reportingBoostRule(store);
  if (!rule.enabled) return null;

  const buyer = store.get('members', order.memberId);
  if (!buyer) return null;
  const inviterId = buyer.inviterId && buyer.inviterId !== buyer.id ? buyer.inviterId : '';
  if (!inviterId) return null;

  const id = boostRecordId(order.id);
  const existing = store.get(boostKind, id);
  if (existing) return existing;

  const inviter = store.get('members', inviterId);
  const blocked = !inviter ? 'inviter-missing'
    : inviter.status !== 'normal' ? 'inviter-inactive'
      : inviter.tenantId !== buyer.tenantId ? 'tenant-mismatch'
        : '';
  const baseCents = Number(reward.baseCents);
  // 2026-11-30 起比例按**商品**配置，且可拆两段：转消费券 / 转抵扣券。
  // 优先用下单时冻结的快照，存量订单回查商品当前配置（没有配置就是 0，不发）。
  const rates = boostRatesFor(store, order);
  const rateBpsXfq = Math.round(rates.xfq * 100), rateBpsCny = Math.round(rates.cny * 100);
  const xfqRequestedUnits = boostUnitsFor(baseCents, rateBpsXfq);
  const cnyRequestedUnits = boostUnitsFor(baseCents, rateBpsCny);
  const requestedUnits = xfqRequestedUnits + cnyRequestedUnits;
  const at = new Date(now).toISOString();
  const postingActor = { ...actor, postingAt: at };
  const base = {
    name: '特惠套餐直推加速',
    orderId: order.id, orderNo: order.orderNo || order.id,
    memberId: buyer.id, memberCode: buyer.memberId || '', memberName: buyer.name || '',
    inviterId: inviter?.id || inviterId, inviterName: inviter?.name || inviter?.memberId || '',
    tenantId: buyer.tenantId || '',
    baseCents, baseAmount: baseCents / 100,
    rateBps: rateBpsXfq + rateBpsCny, rateBpsXfq, rateBpsCny,
    xfqRequestedUnits, cnyRequestedUnits,
    requestedUnits, requestedAmount: yuan(requestedUnits),
    model: boostModel, source: 'local', createdAt: at, actor: actor?.subject || ''
  };
  // 这款商品没配直推比例（两段都是 0）：不发，但留一条 skipped 记录，便于运营核对「为什么没奖」。
  if (!requestedUnits) {
    return store.put(boostKind, id, {
      ...base, status: 'skipped', reason: 'product-no-boost',
      issuedUnits: 0, issuedAmount: 0, issuedXfqUnits: 0, issuedCnyUnits: 0,
      fromAccelUnits: 0, fromPointsUnits: 0, fromQuotaUnits: 0, plans: [], outstandingUnits: 0
    });
  }
  if (blocked) {
    return store.put(boostKind, id, {
      ...base, status: 'skipped', reason: blocked,
      issuedUnits: 0, issuedAmount: 0, fromPointsUnits: 0, fromQuotaUnits: 0, plans: [], outstandingUnits: 0
    });
  }

  // ① 先扣加速积分：专款专用（平台指定「只能兑消费券」的那笔），没有日释放计划，
  //    扣它不影响任何计划，也不会让 A 的抵扣券少发，所以排在最前面。
  const accelAvailable = accountUnits((store.get('members', inviterId) || {}).accelPoints || 0);
  const fromAccelUnits = Math.min(requestedUnits, Math.max(0, accelAvailable));
  if (fromAccelUnits > 0) {
    postAccountExact(store, inviterId, 'currency_accel', -fromAccelUnits, 'reporting_boost', order.id,
      '直推加速：下级订单 ' + (baseCents / 100).toFixed(2) + ' 元 × ' + pct(rateBpsXfq + rateBpsCny) + ' 从加速积分扣减', postingActor);
  }

  // ② 再扣算力积分：扣多少就同步缩多少计划，保证 A 的券总额不增加
  const afterAccel = requestedUnits - fromAccelUnits;
  const pointsAvailable = accountUnits((store.get('members', inviterId) || {}).reportingPoints || 0);
  const fromPointsUnits = Math.min(afterAccel, Math.max(0, pointsAvailable));
  let plans = [];
  if (fromPointsUnits > 0) {
    plans = shrinkReportingPlans(store, inviterId, fromPointsUnits, { now, reason: '特惠套餐直推加速' }).plans;
    postAccountExact(store, inviterId, 'currency_bdjf', -fromPointsUnits, 'reporting_boost', order.id,
      '直推加速：下级订单 ' + (baseCents / 100).toFixed(2) + ' 元 × ' + pct(rateBpsXfq + rateBpsCny) + ' 从算力积分扣减', postingActor);
  }

  // ③ 最后扣消费积分；已被周期发券预留的份额不能动，否则到期发券会撞校验
  let fromQuotaUnits = 0;
  const rest = requestedUnits - fromAccelUnits - fromPointsUnits;
  if (rest > 0) {
    const quotaUnits = accountUnits((store.get('members', inviterId) || {}).quota || 0);
    const spendable = Math.max(0, quotaUnits - reservedQuotaUnits(store, inviterId));
    fromQuotaUnits = Math.min(rest, spendable);
    if (fromQuotaUnits > 0) {
      postAccountExact(store, inviterId, 'currency_lmt', -fromQuotaUnits, 'reporting_boost', order.id,
        '直推加速：加速积分与算力积分不足，从消费积分补扣 ' + yuan(fromQuotaUnits).toFixed(2) + ' 元', postingActor);
    }
  }

  const issuedUnits = fromAccelUnits + fromPointsUnits + fromQuotaUnits;
  // 额度按「先消费券、后抵扣券」分配：余额不够全额时优先把消费券那段发满，差额不补、不挂账。
  const issuedXfqUnits = Math.min(xfqRequestedUnits, issuedUnits);
  const issuedCnyUnits = Math.max(0, Math.min(cnyRequestedUnits, issuedUnits - issuedXfqUnits));
  let creditLogId = '';
  if (issuedXfqUnits > 0) {
    const credit = postAccountExact(store, inviterId, 'currency_xfq', issuedXfqUnits, 'reporting_boost', order.id,
      '直推加速：下级订单 ' + (baseCents / 100).toFixed(2) + ' 元 × ' + pct(rateBpsXfq) + ' 即时转为消费券', postingActor);
    creditLogId = credit.id;
  }
  if (issuedCnyUnits > 0) {
    // 抵扣券按会员身份分桶（普通会员 50% 易货 / 50% 通用），走 postAccountExact 的默认分桶即可。
    const credit = postAccountExact(store, inviterId, 'currency_cny', issuedCnyUnits, 'reporting_boost', order.id,
      '直推加速：下级订单 ' + (baseCents / 100).toFixed(2) + ' 元 × ' + pct(rateBpsCny) + ' 即时转为抵扣券', postingActor);
    if (!creditLogId) creditLogId = credit.id;
  }
  const reason = issuedUnits <= 0 ? 'inviter-no-balance'
    : issuedUnits < requestedUnits ? 'insufficient-partial'
      : '';

  return store.put(boostKind, id, {
    ...base,
    status: issuedUnits <= 0 ? 'skipped' : issuedUnits < requestedUnits ? 'partial' : 'completed',
    reason,
    issuedUnits, issuedAmount: yuan(issuedUnits),
    issuedXfqUnits, issuedXfqAmount: yuan(issuedXfqUnits),
    issuedCnyUnits, issuedCnyAmount: yuan(issuedCnyUnits),
    fromAccelUnits, fromAccelAmount: yuan(fromAccelUnits),
    fromPointsUnits, fromPointsAmount: yuan(fromPointsUnits),
    fromQuotaUnits, fromQuotaAmount: yuan(fromQuotaUnits),
    plans, creditLogId, outstandingUnits: 0, reversedUnits: 0
  });
}

/**
 * 履约发放的兜底封装：A 的加速出错只留痕，绝不阻断 B 的核销与签收。
 * 与 grantReportingPointsSafely 同一原则 —— 货已经交到会员手里。
 */
export function settleReportingBoostSafely(store, order, actor, now = Date.now()) {
  try {
    return settleReportingBoost(store, order, actor, now);
  } catch (error) {
    store.audit(actor?.subject || 'automatic', '直推加速结算失败，已留痕：' + String(error.message).slice(0, 200), order.id);
    return null;
  }
}

/**
 * B 退款：按累计退款比例追回 A 已拿到的消费券。
 *
 * 追回额按「原扣款构成」还回去：从算力积分扣的那部分，还回算力积分并重开计划；
 * 从消费积分扣的那部分，还回消费积分。这样 A 的账回到「没发生过这次兑换」的状态。
 * 消费券已被花掉、追不动的部分记 outstandingUnits，由巡检按有余多少追多少。
 */
export function reverseReportingBoost(store, order, actor, { ratio = 1, reason = '下级订单退款', now = Date.now() } = {}) {
  const record = store.get(boostKind, boostRecordId(order.id));
  if (!record || !record.issuedUnits) return record;
  const r = Math.max(0, Math.min(1, Number(ratio) || 1));
  // 旧记录（2026-11-30 之前）只有消费券一段：issuedCnyUnits 缺失时按 0 处理。
  const issuedXfq = record.issuedXfqUnits ?? record.issuedUnits ?? 0;
  const issuedCny = record.issuedCnyUnits || 0;
  // 老记录的 reversedUnits 全是消费券，不能重复叠加到抵扣券那一栏。
  const stateXfq = record.reversedXfqUnits ?? (issuedCny ? 0 : record.reversedUnits || 0);
  const stateCny = record.reversedCnyUnits || 0;
  const targetXfq = Math.min(issuedXfq, Math.round(issuedXfq * r));
  const targetCny = Math.min(issuedCny, Math.round(issuedCny * r));
  const owedXfq = targetXfq - stateXfq;
  const owedCny = targetCny - stateCny;
  if (owedXfq <= 0 && owedCny <= 0) return record;

  const at = new Date(now).toISOString();
  const postingActor = { ...actor, postingAt: at };
  const takeXfq = owedXfq > 0 ? clawbackTake(store, {
    memberId: record.inviterId, currency: 'currency_xfq', units: owedXfq, minUnits: 100,
    serviceId: order.id, type: 'reporting_boost_refund',
    note: '下级订单退款：追回直推加速消费券 ' + yuan(owedXfq).toFixed(2) + ' 元', actor: postingActor
  }) : { taken: 0, outstanding: 0 };
  const takeCny = owedCny > 0 ? clawbackTake(store, {
    memberId: record.inviterId, currency: 'currency_cny', units: owedCny, minUnits: 100,
    serviceId: order.id, type: 'reporting_boost_refund',
    note: '下级订单退款：追回直推加速抵扣券 ' + yuan(owedCny).toFixed(2) + ' 元', actor: postingActor
  }) : { taken: 0, outstanding: 0 };
  const taken = takeXfq.taken + takeCny.taken;
  const owed = owedXfq + owedCny;

  // 按原扣款构成还原，保证「从哪扣的还回哪」：加速积分 / 算力积分 / 消费积分三段。
  // 老记录（2026-11-30 之前）没有 fromAccelUnits，按 0 处理，仍走原来的两段逻辑。
  const caps = {
    accel: Number(record.fromAccelUnits) || 0,
    points: Number(record.fromPointsUnits) || 0,
    quota: Number(record.fromQuotaUnits) || 0
  };
  const issuedBase = Number(record.issuedUnits) || 0;
  const alloc = { accel: 0, points: 0, quota: 0 };
  if (taken > 0 && issuedBase > 0) {
    let left = taken;
    // 先按各段在本次发放中的占比分摊（不超过该段原扣款额），尾差再按同顺序补足
    for (const key of ['accel', 'points', 'quota']) {
      const share = Math.min(caps[key], Math.round(taken * caps[key] / issuedBase));
      alloc[key] = Math.min(share, left);
      left -= alloc[key];
    }
    for (const key of ['accel', 'points', 'quota']) {
      if (left <= 0) break;
      const room = caps[key] - alloc[key];
      if (room <= 0) continue;
      const add = Math.min(room, left);
      alloc[key] += add; left -= add;
    }
  }
  if (taken > 0) {
    const undo = [];
    if (alloc.accel > 0) {
      // 加速积分没有发放计划，直接退回余额，不需要重开任何计划
      postAccountExact(store, record.inviterId, 'currency_accel', alloc.accel, 'reporting_boost_refund', order.id,
        '下级订单退款：直推加速撤销，加速积分退回 ' + yuan(alloc.accel).toFixed(2) + ' 元', postingActor);
    }
    if (alloc.points > 0) {
      const restored = record.plans || [];
      // 按比例只还回本次撤销对应的一部分计划额度
      const scale = record.fromPointsUnits > 0 ? alloc.points / record.fromPointsUnits : 0;
      let left = alloc.points;
      const partial = [];
      for (const row of restored) {
        if (left <= 0) break;
        const units = Math.min(left, Math.round(Number(row.units) * scale));
        if (units > 0) { partial.push({ orderId: row.orderId, units }); left -= units; }
      }
      if (left > 0 && partial.length) partial[partial.length - 1].units += left;
      restoreReportingPlans(store, record.inviterId, partial, { reason: '直推加速退款撤销' });
      if (restored.length) undo.push(...partial);
      postAccountExact(store, record.inviterId, 'currency_bdjf', alloc.points, 'reporting_boost_refund', order.id,
        '下级订单退款：直推加速撤销，算力积分退回 ' + yuan(alloc.points).toFixed(2) + ' 元', postingActor);
    }
    if (alloc.quota > 0) {
      postAccountExact(store, record.inviterId, 'currency_lmt', alloc.quota, 'reporting_boost_refund', order.id,
        '下级订单退款：直推加速撤销，消费积分退回 ' + yuan(alloc.quota).toFixed(2) + ' 元', postingActor);
    }
  }

  return store.put(boostKind, record.id, {
    ...record,
    reversedUnits: stateXfq + stateCny + taken,
    reversedAmount: yuan(stateXfq + stateCny + taken),
    reversedXfqUnits: stateXfq + takeXfq.taken,
    reversedCnyUnits: stateCny + takeCny.taken,
    outstandingUnits: Math.max(0, owed - taken),
    outstandingAmount: yuan(Math.max(0, owed - taken)),
    lastReversedAt: at,
    reason: (takeXfq.outstanding || 0) + (takeCny.outstanding || 0) > 0 ? 'refund-outstanding' : record.reason || '',
    ...(targetXfq + targetCny >= issuedXfq + issuedCny && takeXfq.taken + takeCny.taken >= owed ? { status: 'reversed', reversedAt: at } : {})
  });
}

/**
 * 补结算：权益已经发出、但加速记录缺失的订单。
 *
 * 首次发放那一刻 A 那边异常（会员被删、余额异常）时，Safely 只留痕不抛出，
 * 事务照常提交 —— 这条单就再也不会自动重试。这里按规则生效日之后补。
 */
export function backfillReportingBoosts(store, { now = Date.now(), actor = { role: 'admin', subject: 'automatic' }, limit = 200 } = {}) {
  const rule = reportingBoostRule(store);
  const result = { settled: 0, skipped: 0 };
  if (!rule.enabled) return result;
  for (const order of store.orders()) {
    if (result.settled >= limit) break;
    const reward = order.reportingPointsReward;
    if (!reward || reward.reversedAt) continue;
    if (String(reward.grantedAt || '') < rule.effectiveFrom) { result.skipped++; continue; }
    if (store.get(boostKind, boostRecordId(order.id))) continue;
    if (!isPackageOrder(order)) continue;
    const buyer = store.get('members', order.memberId);
    if (!buyer?.inviterId) continue;
    if (settleReportingBoostSafely(store, order, actor, now)) result.settled += 1;
  }
  return result;
}

/**
 * 巡检：把上次没追回来的加速券继续追。
 * 会员花掉了就等下次有余再追，永远不改写「已追回」的总额。
 */
export function retryReportingBoostClawbacks(store, { now = Date.now(), actor = { role: 'admin', subject: 'automatic' }, limit = 200 } = {}) {
  const result = { retried: 0, taken: 0, outstanding: 0 };
  for (const record of store.all(boostKind)) {
    if (result.retried >= limit) break;
    if (record.status === 'reversed') continue;
    if (!(Number(record.outstandingUnits) > 0)) continue;
    const order = store.order(record.orderId);
    if (!order) continue;
    try {
      store.transaction(() => {
        const before = Number(store.get(boostKind, record.id).outstandingUnits) || 0;
        const next = reverseReportingBoost(store, order, actor, { ratio: 1, reason: '退款追回巡检', now });
        result.retried += 1;
        result.taken += Math.max(0, before - (Number(next?.outstandingUnits) || 0));
      });
    } catch {
      // 单笔失败不影响其他人，下一轮继续
    }
  }
  result.outstanding = store.all(boostKind).reduce((n, row) => n + (row.status === 'reversed' ? 0 : Number(row.outstandingUnits) || 0), 0);
  if (result.retried) store.audit(actor.subject, '直推加速退款追回巡检：处理 ' + result.retried + ' 笔，追回 ' + yuan(result.taken).toFixed(2) + ' 元消费券', 'reporting-boost-clawback');
  return result;
}

/** 会员视角：我作为推荐人拿到的加速记录 / 我作为买家触发的加速记录 */
export function memberReportingBoosts(store, memberId, limit = 30) {
  return store.all(boostKind)
    .filter(row => row.inviterId === memberId || row.memberId === memberId)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, limit)
    .map(row => ({
      id: row.id, orderId: row.orderId, orderNo: row.orderNo,
      buyerName: row.memberName, inviterName: row.inviterName,
      baseAmount: row.baseAmount, rateBps: row.rateBps,
      requestedAmount: row.requestedAmount, issuedAmount: row.issuedAmount,
      fromPointsAmount: row.fromPointsAmount, fromQuotaAmount: row.fromQuotaAmount,
      status: row.status, reason: row.reason || '', createdAt: row.createdAt
    }));
}
