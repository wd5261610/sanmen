import { fail } from './domain.mjs';
import { accountUnits, accountScale } from './account-amount.mjs';
import { postAccount, postAccountExact } from './platform-accounts.mjs';
import { shrinkReportingPlans, restoreReportingPlans, restoreReferralExchange, planKind } from './reporting-exchange.mjs';
import { isDiscoverProduct, isConsumptionProduct, discoverCashModel, savingsCashModel, rebateRange } from './consumption-rules.mjs';
import { isSpecialPackageProduct } from './special-package.mjs';
import { reservedQuotaUnits } from './points-reservation.mjs';
import { isRootMember } from './root-account.mjs';
import { clawbackTake, recoverVoucherClawbacks, centsToUnits, unitsToCents } from './voucher-clawback.mjs';

// 好物优选计酬（2026-12-01 用户口径）：奖励池只对外分配一层 —— 直推 25%，其余 75% 平台留存。
// A（间接）的 25% 不是池内分配，只是一个计量值：用它衡量 A 本人「算力积分加速转消费券」的额度，
// 兑换由 A 自己的算力积分 1:1 支付（不足补消费积分），平台零现金支出，因此不占用奖励池。
// 层级与比例写死在代码里，后台只能设置 5%–35% 的让利比例，任何配置项都不得突破两级。
// 完整算例（售价 ¥10、让利 10%，A 推荐 B、B 推荐 C，C 下单）：
//   让利额 10×10% = ¥1.00 → 一分为二：¥0.50 转买家抵扣券、¥0.50 进推广奖励池
//   C 付 ¥0.50 券 + ¥9.50 现金；商家实收 ¥9.00 现金
//   池内：B（直推）得 0.50×25% = ¥0.125 消费券；平台留存 0.50×75% = ¥0.375 现金
//   A（间推）计量值 0.50×25% = ¥0.125 —— 由 A 本人算力积分加速兑成消费券，不占池
export const referralRule = Object.freeze({
  model: 'discover-referral-v1',
  maxLevels: 2,
  directBps: 2500,      // B 直推 25%（奖励池内分配）
  indirectBps: 2500,    // A 间接 25%（仅计量值：不占奖励池，由 A 本人算力积分加速兑付）
  platformBps: 7500,    // 平台留存 75%（奖励池扣除直推后的余额，非独立比例）
  minRebateBps: rebateRange.minBps,    // 商家让利下限 5%
  maxRebateBps: rebateRange.maxBps,    // 商家让利上限 35%
  defaultRebateBps: 1000,
  unlockCents: 100000,  // 本人累计消费 1000 元
  evidenceDays: 90,
  evidenceMin: 1,
  // 与拼团直推兑换同一口径：已被周期发行轮次预留的积分份额，即时兑换不得侵占。
  reservationPriority: 'cycle-first'
});

// ---------------------------------------------------------------------------
// 间推解锁门槛（可配置）
//
// 原口径写死 1000 元：间推 A 必须先在好物优选实付满 ¥1000 现金，才允许把计量值
// 兑成消费券。上线后的问题是「新会员拉来的第一批下线单，间推那份一律拿不到」，
// 运营看报表会误判成漏发，而这个门槛本身只是防刷，不该拦住正常起步。
//
// 现在门槛存 settings.referralSettings.unlockCents（分），平台后台可改：
//   0 = 关闭门槛（任何间推都能兑），其余为「本人好物优选累计实付现金」下限。
// 只放开门槛这一项；直推/间推/平台比例仍写死在 referralRule，任何配置都不得突破两级。
// ---------------------------------------------------------------------------
export const maxUnlockCents = 100000000; // 100 万元上限，防手滑多敲一个零

export function referralSettings(store) {
  const row = store.setting('referralSettings') || {};
  const raw = row.unlockCents;
  const parsed = raw === '' || raw == null ? referralRule.unlockCents : Math.round(Number(raw));
  const unlockCents = Number.isFinite(parsed) ? Math.min(Math.max(0, parsed), maxUnlockCents) : referralRule.unlockCents;
  return {
    unlockCents,
    revision: Number(row.revision) || 0,
    updatedBy: row.updatedBy || '',
    updatedAt: row.updatedAt || ''
  };
}

/** 当前生效的间推解锁门槛（分）。0 表示不设门槛。 */
export function referralUnlockCents(store) {
  return referralSettings(store).unlockCents;
}

/** 门槛文案：0 元要写成「已关闭」，否则容易被读成「满 0 元才发」。 */
export function unlockCentsLabel(cents) {
  const value = Number(cents) || 0;
  return value <= 0 ? '不设门槛' : (value / 100).toFixed(2).replace(/\.00$/, '') + ' 元';
}

export function referralRuleView(store) {
  const row = referralSettings(store);
  const indirect = store.all('referralRewards').filter(item => item.relation === 'indirect');
  const skipped = indirect.filter(item => item.status === 'skipped');
  return {
    ...row,
    defaultUnlockCents: referralRule.unlockCents,
    maxUnlockCents,
    effectiveUnlockCents: row.unlockCents,
    thresholdLabel: unlockCentsLabel(row.unlockCents),
    enabled: row.unlockCents > 0,
    levels: referralRule.maxLevels,
    directBps: referralRule.directBps,
    indirectBps: referralRule.indirectBps,
    platformBps: referralRule.platformBps,
    indirectCount: indirect.length,
    skippedCount: skipped.length,
    skippedCents: skipped.reduce((sum, item) => sum + (Number(item.rebateCents) || 0), 0)
  };
}

/**
 * 保存门槛。入参用「元」，比让运营填分更不容易错。
 *
 * 只改以后的新订单：历史 skipped 记录不补发、不追溯 —— 那批订单当时的推荐人确实没达标，
 * 事后改门槛补发会凭空多出一笔支出，要补必须走总账号手工发放并留痕。
 */
export function saveReferralRule(store, input, actor) {
  if (actor?.role !== 'admin') fail('请登录平台后台', 401);
  const old = referralSettings(store);
  if (input.revision !== undefined && input.revision !== null && Number(input.revision) !== old.revision) {
    fail('分账规则已被其他管理员更新，请刷新后重试', 409);
  }
  const raw = String(input.unlockYuan ?? '').trim();
  if (raw === '') fail('请填写间推解锁门槛；要关闭门槛请填 0');
  const yuan = Number(raw);
  if (!Number.isFinite(yuan) || yuan < 0) fail('间推解锁门槛须为不小于 0 的数字');
  if (yuan > maxUnlockCents / 100) fail('间推解锁门槛不得超过 ' + (maxUnlockCents / 100) + ' 元');
  const unlockCents = Math.round(yuan * 100);

  return store.transaction(() => {
    const row = {
      unlockCents,
      revision: old.revision + 1,
      updatedBy: actor.subject,
      updatedAt: new Date().toISOString()
    };
    store.setting('referralSettings', row);
    store.audit(
      actor.subject,
      '设置好物优选间推解锁门槛：' + (unlockCents <= 0 ? '关闭（0 元）' : unlockCentsLabel(unlockCents)),
      JSON.stringify(row)
    );
    return referralRuleView(store);
  });
}

export const serviceTypes = Object.freeze({
  training: '培训', coaching: '带教', support: '答疑与运营支持', promotion: '活动宣导', compliance: '合规督导'
});

const day = 86400000;
const iso = value => new Date(value).toISOString();
/** 金额文案：units → 元，去掉尾随零，0.125 不会被截成 0.13 */
const fmtUnits = units => ((Number(units) || 0) / accountScale).toFixed(4).replace(/\.?0+$/, '');
// 自动任务的执行人：与 platform-automation 同口径，保证补追留有操作痕迹。
const system = { role: 'admin', subject: 'automatic' };

export function normalizeRebateBps(value, label = '好物优选') {
  const bps = value === '' || value == null || Number(value) === 0 ? referralRule.defaultRebateBps : Number(value);
  if (!Number.isInteger(bps) || bps < referralRule.minRebateBps || bps > referralRule.maxRebateBps) {
    fail(label + '让利比例须为 ' + referralRule.minRebateBps / 100 + '% 至 ' + referralRule.maxRebateBps / 100 + '%', 400);
  }
  return bps;
}

// 好物优选与自营专区参与计酬（2026-12-10 起两区同口径）；特惠套餐、易货、拼团不适用。
// 新商品以 placement 为准，老商品仍认各自的历史编号清单。
export function isReferralProduct(product) {
  return isDiscoverProduct(product) || isConsumptionProduct(product);
}

export function rebateSnapshot(product) {
  return isReferralProduct(product) ? { model: referralRule.model, bps: normalizeRebateBps(product.rebateBps) } : undefined;
}

export function isReferralOrder(order) {
  return [discoverCashModel, savingsCashModel].includes(order?.paymentPolicy?.model) && order?.rebate?.model === referralRule.model && !order.promotionGroupId && !order.promotionPayment;
}

/**
 * 推荐关系快照：与让利比例、支付策略同为**下单时**冻结（用户 2026-11-01 确认）。
 *
 * 为什么必须冻结：结算发生在「确认收货（会员主动或发货满 10 天自动）」之后，这中间改绑、补绑推荐人
 * 会直接改写这笔订单的受益人 —— 奖金发给谁取决于谁手快，而不是谁真正促成了这单。
 * 快照连「下单时没有推荐人」也算数：之后补绑的新推荐人不能倒回来领历史订单的钱。
 */
export function referralSnapshot(store, memberId, now = Date.now()) {
  const chain = referralChain(store, memberId);
  return { model: referralRule.model, direct: chain.direct, indirect: chain.indirect, at: iso(now) };
}

/**
 * 结算用的推荐链：优先取订单里的下单时快照。
 * 老订单（快照上线前建的）没有快照，只能按当前关系兜底；其余一律认快照。
 * 关系确实变过的情况下写一条审计，方便事后核对「受益人为什么不是现在的推荐人」。
 */
function frozenChain(store, order, actor, now) {
  const snapshot = order.referral;
  if (!snapshot || snapshot.model !== referralRule.model) return referralChain(store, order.memberId);
  const current = referralChain(store, order.memberId);
  if (snapshot.direct === current.direct && snapshot.indirect === current.indirect) return { direct: snapshot.direct, indirect: snapshot.indirect };
  const names = partner => partner || '（无）';
  store.audit(actor.subject, '订单提交后推荐关系发生变化，按下单时快照计酬：快照直推 ' + names(snapshot.direct) + ' / 间推 ' + names(snapshot.indirect) + '，当前直推 ' + names(current.direct) + ' / 间推 ' + names(current.indirect), order.id);
  return { direct: snapshot.direct, indirect: snapshot.indirect };
}

function upline(store, memberId) {
  const member = store.get('members', memberId);
  if (!member) return null;
  const parent = member.inviterId ? store.get('members', member.inviterId) : null;
  return parent && parent.id !== memberId && parent.status === 'normal' && parent.tenantId === member.tenantId ? parent : null;
}

// 硬锁两级：第 3 层及以下的 id 一律不返回。
// 总账号（渔洲易选，isRoot）**不能当间推**：它的算力积分恒为负数（平台总账号与全体会员对账），
// 一旦被当成第二级，indirectExchange 会拿负余额去算账，核销直接 400「账户金额须为非负数」。
// 直推仍允许是总账号（平台直邀的会员），那一路只加券不减余额，不受影响。
export function referralChain(store, memberId) {
  const direct = upline(store, memberId);
  const indirect = direct ? upline(store, direct.id) : null;
  return { direct: direct?.id || '', indirect: indirect && !isRootMember(indirect) ? indirect.id : '' };
}

/**
 * 一笔订单实际付出去的**现金**。
 *
 * 为什么不能直接用 paymentPolicy.cashCents：那是下单时冻结的「应付现金」，
 * 结算时会员可能用消费券抵掉其中一部分（券+现金混合支付），
 * 此时平台实际收到的现金 = 应付现金 − 消费券抵扣额。拿冻结值当实收，
 * 会出现「¥1200 商品，券120 + 消费券1080、微信实付 0」却累计出 1080 元并解锁门槛。
 * 券（抵扣券/消费券）都不是现金收款，一律不计入。
 */
/**
 * 这笔订单到底有没有**收款凭证**。
 *
 * 解锁 1000 元门槛与平台留存台账只认凭证：
 * vouchersPayment/wechatPayment/cashPayment 三种凭证至少要有一种，
 * 否则连「这笔现金真的到过账」都无法证明 —— 冻结策略里的 cashCents 只是「应付」，
 * 拿应付当实收，会员一分钱没付也能累计满门槛。
 */
export function hasPaymentEvidence(order) {
  if (Number(order?.wechatPayment?.amountCents || 0) > 0) return true;
  if (order?.consumptionPayment) return true;
  // 本地手工记账不是收款；只有标明渠道实收的现金凭据才算数。
  return order?.cashPayment?.source === 'wechat-pay' && Number(order.cashPayment.cashCents || 0) > 0;
}

export function orderPaidCashCents(order) {
  const wechat = Number(order?.wechatPayment?.amountCents || 0);
  // 渠道实收：混合支付时回调已按「券后现金」记账，直接用，不要再减券
  if (wechat > 0) return wechat;
  const receipt = order?.consumptionPayment;
  if (receipt?.source === 'wechat-pay') return Number(receipt.cashCents || 0);
  // 平台账户支付（含本地调试记账）：现金部分减去实际抵扣的消费券
  if (receipt) return Math.max(0, Number(receipt.cashCents || 0) - Math.floor(Number(receipt.voucherUnits || 0) / 100));
  if (order?.cashPayment?.source === 'wechat-pay') return Number(order.cashPayment.cashCents || 0);
  // 无付款凭证的历史订单：一分现金都不认。宁可少算也不能凭「应付金额」凭空造一笔实收。
  return 0;
}

// 解锁门槛：本人「好物优选」专区累计实付现金（不含运费、只统计已完成且非合成订单）。
// 只认现金部分：券抵扣不产生收款，不计入；其它专区的消费也不计入。
export function qualifyingSpendCents(store, memberId) {
  return store.orders(memberId)
    .filter(order => isReferralOrder(order) && order.state === 'completed' && order.source !== 'synthetic')
    .reduce((sum, order) => sum + Math.max(0, Math.floor(orderPaidCashCents(order)) - (Number(order.freightCents) || 0)), 0);
}

export function signedAgreement(store, memberId) {
  return store.all('promotionServiceAgreements').find(row => row.memberId === memberId && row.status === 'signed') || null;
}

export function serviceEvidenceCount(store, memberId, at) {
  const deadline = Date.parse(iso(at)) - referralRule.evidenceDays * day;
  return store.all('promotionServiceRecords')
    .filter(row => row.memberId === memberId && Object.hasOwn(serviceTypes, row.serviceType) && Number.isFinite(Date.parse(row.occurredAt || '')))
    .filter(row => { const at2 = Date.parse(row.occurredAt); return at2 <= Date.parse(iso(at)) && at2 >= deadline; })
    .length;
}

export function hasServiceEvidence(store, memberId, at) {
  return Boolean(signedAgreement(store, memberId)) && serviceEvidenceCount(store, memberId, at) >= referralRule.evidenceMin;
}

export function evidenceStatus(store, memberId, at) {
  if (!signedAgreement(store, memberId)) return { ok: false, reason: '未签署营销推广服务协议' };
  const count = serviceEvidenceCount(store, memberId, at);
  if (count < referralRule.evidenceMin) return { ok: false, reason: '近 ' + referralRule.evidenceDays + ' 天无服务记录' };
  return { ok: true, reason: '', count };
}

// B 的挂账：无有效期，达标后一次性补发全部历史挂账。
export function releasePendingRewards(store, memberId, actor, now = Date.now()) {
  if (qualifyingSpendCents(store, memberId) < referralUnlockCents(store)) return 0;
  const at = iso(now);
  let released = 0;
  for (const row of store.all('referralRewards').filter(row => row.memberId === memberId && row.status === 'pending')) {
    postAccount(store, memberId, 'currency_xfq', row.amountCents, 'referral-reward', row.orderId, '营销推广奖励补发（本人累计消费已达标）', actor);
    store.put('referralRewards', row.id, { ...row, status: 'issued', issuedAt: at, unlockedAt: at });
    released++;
  }
  return released;
}

// B 不再卡「本人累计消费 1000 元」门槛：直推奖励即时发放，不挂账。
// 奖励池 = 好物优选商品售价 × 让利比例 × 50%，其中直推占 25%（2026-12-01 口径），其余 75% 留平台。
function directReward(store, order, memberId, amountUnits, at, actor) {
  const record = {
    orderId: order.id, memberId, relation: 'direct', level: 1, bps: referralRule.directBps,
    rebateCents: amountUnits / 100, amountCents: amountUnits / 100, amountUnits,
    status: 'issued', form: 'issue', reason: '', issuedAt: at
  };
  // 25% 经常落在半分上（10 元让利 10% → 0.125 元），必须走 units 记账，整数分接口会直接拒绝。
  postAccountExact(store, memberId, 'currency_xfq', amountUnits, 'referral-reward', order.id,
    '好物优选营销推广奖励（直推）：' + fmtUnits(amountUnits) + ' 元消费券', actor);
  return store.put('referralRewards', store.id('rr-'), record);
}

// A 走「扣本人算力积分 → 等额转消费券」，算力积分不足时补扣消费积分；平台无新增支出。
// 一律不挂账、不补差；不再校验《营销推广服务协议》与服务记录。
// 2026-12-01 用户口径：扣算力积分要同步缩日释放计划，否则「转换」会变成「凭空多发一份」。
// 余额可能是负数：总账号对账后恒为负、历史账目也可能不平。`|| 0` 兜不住负值，
// accountUnits 收到负数会直接抛 400，把整笔核销/签收事务一起回滚（2026-12-11 线上事故）。
// 统一按「可动用 0」处理，并四舍五入到 4 位，避免浮点尾数（0.30000000000000004）踩同一条校验。
const spendableBalanceUnits = value => {
  const n = Math.max(0, Number(value) || 0);
  return accountUnits((Math.round(n * accountScale) / accountScale).toFixed(4));
};

function indirectExchange(store, order, memberId, requestedUnits, at, actor, now = Date.now()) {
  const member = store.get('members', memberId);
  const thresholdCents = referralUnlockCents(store);
  const unlocked = qualifyingSpendCents(store, memberId) >= thresholdCents;
  const pointsUnits = spendableBalanceUnits(member?.reportingPoints);
  const quotaUnits = spendableBalanceUnits(member?.quota);
  const reservedUnits = reservedQuotaUnits(store, memberId);
  let fromPointsUnits = 0, fromQuotaUnits = 0, plans = [];
  if (unlocked) {
    // ① 算力积分：先扣「有计划覆盖」的那部分。
    //    扣了积分却不缩计划 = 会员的日释放额度被凭空吞掉，且计划还会继续把券发出去，账必然不平；
    //    所以以 shrinkReportingPlans 实际缩掉的额度为准，而不是按余额想当然地扣。
    const pointsWanted = Math.min(requestedUnits, Math.max(0, pointsUnits));
    if (pointsWanted > 0) {
      const shrink = shrinkReportingPlans(store, memberId, pointsWanted, { now, reason: '好物优选间推加速' });
      fromPointsUnits = Number(shrink.units) || 0;
      plans = shrink.plans || [];
      // ② 计划缩不掉的剩余部分：**只动不受计划约束的自由余额**（2026-12-11 用户定）。
      //    手工发放、后台补发、以及计划已释放到账的积分都属于这类，它们不欠任何分期承诺，
      //    直接扣余额不会重复发放，所以允许即时兑换；分期释放计划本身不动。
      //    可自由动用的额度 = 余额 − 计划未释放总额：余额里已包含未释放的计划额度（见余额口径），
      //    先扣掉这部分，剩下的才是能直接变现的。
      const pointRest = pointsWanted - fromPointsUnits;
      if (pointRest > 0) {
        const planPendingUnits = store.all(planKind)
          .filter(plan => plan.memberId === memberId && plan.status !== 'cancelled')
          .reduce((sum, plan) => sum + Math.max(0, Number(plan.targetUnits) - Number(plan.releasedUnits)), 0);
        const freeUnits = Math.min(pointRest, Math.max(0, pointsUnits - planPendingUnits));
        if (freeUnits > 0) fromPointsUnits += freeUnits;
      }
      if (fromPointsUnits > 0) {
        postAccountExact(store, memberId, 'currency_bdjf', -fromPointsUnits, 'referral-exchange', order.id,
          '好物优选间推加速：从算力积分扣减 ' + fmtUnits(fromPointsUnits) + ' 元', actor);
      }
    }
    // ② 消费积分：已被周期发券预留的份额动不得，否则到期发券会撞校验
    const rest = requestedUnits - fromPointsUnits;
    if (rest > 0) {
      const spendable = Math.max(0, quotaUnits - reservedUnits);
      fromQuotaUnits = Math.min(rest, spendable);
      if (fromQuotaUnits > 0) {
        postAccountExact(store, memberId, 'currency_lmt', -fromQuotaUnits, 'referral-exchange', order.id,
          '好物优选间推加速：算力积分不足，从消费积分补扣 ' + fmtUnits(fromQuotaUnits) + ' 元', actor);
      }
    }
  }
  const grantedUnits = fromPointsUnits + fromQuotaUnits;
  const reason = !unlocked ? '本人好物优选累计实付现金未达 ' + unlockCentsLabel(thresholdCents)
    : grantedUnits <= 0
      ? (quotaUnits > 0 ? '本人消费积分已被周期发放预留，无可兑余额'
        : pointsUnits > 0 ? '本人算力积分已被周期发放预留，无可兑余额' : '本人算力积分与消费积分均为 0')
      : '';
  const record = {
    orderId: order.id, memberId, relation: 'indirect', level: 2, bps: referralRule.indirectBps,
    rebateCents: requestedUnits / 100, amountCents: grantedUnits / 100, amountUnits: grantedUnits,
    requestedUnits, fromPointsUnits, fromQuotaUnits, plans,
    status: reason ? 'skipped' : 'issued', form: 'exchange', reason,
    pointsUnits, quotaUnits, reservedUnits
  };
  if (!reason && grantedUnits > 0) {
    postAccountExact(store, memberId, 'currency_xfq', grantedUnits, 'referral-reward', order.id,
      '好物优选间推加速（算力积分兑消费券）：' + fmtUnits(grantedUnits) + ' 元', actor);
    record.issuedAt = at;
  }
  return store.put('referralRewards', store.id('rr-'), record);
}

/**
 * 这笔订单买家实际付出去的组合（现金 / 消费券 / 抵扣券），按**商品额**口径还原（不含运费）。
 *
 * 关键：看实收，不看冻结策略。会员选「全部现金」时渠道实收是全额 ¥100，
 * 而 paymentPolicy 里记的仍是「应付 ¥90」——只认策略就会漏掉那 ¥10 未使用的券权益，
 * 台账上出现「商家 80 + 平台 7 + B 3 = 90」却实收 100、差额无人认领的情况。
 *
 * 运费不参与让利，故按「商品额 / 订单总额」折算到商品口径；抵扣券取余数，
 * 保证「现金 + 消费券 + 抵扣券 = 商品额」三项恒等，不受四舍五入影响。
 *
 * 查不到任何付款凭证的老订单（见 hasPaymentEvidence）现金按 0 记：
 * 既然证明不了收到过现金，就不能凭冻结策略凭空造一笔实收，
 * 差额落在抵扣券科目上，平台留存不因此虚增。
 */
function paidSplit(order, saleCents) {
  const receipt = order.consumptionPayment;
  const totalCents = Number(order.totalCents) || saleCents;
  const ratio = totalCents > 0 && saleCents <= totalCents ? saleCents / totalCents : 1;
  const cashCents = Math.round(orderPaidCashCents(order) * ratio);
  const voucherCents = Math.round((Number(receipt?.voucherUnits) || 0) / 100 * ratio);
  return { cashCents, voucherCents, electronicCents: saleCents - cashCents - voucherCents };
}

// 订单过售后期完成时结算。同一订单只结算一次。
export function settleReferralRewards(store, order, actor, now = Date.now()) {
  if (!isReferralOrder(order)) return [];
  if (store.all('referralRewards').some(row => row.orderId === order.id)) return [];
  // 奖励池 = 好物优选商品售价（不含运费）× 让利比例 × 50%。
  // 让利的另一半以抵扣券形式让给买家，所以池子只取一半；不按实付现金计，避免券抵扣越多池子越小。
  // 2026-12-07 用户口径：基数**固定**为「售价 × 配置让利比例」，一律不认实收现金 ——
  // 抵扣券不足时会员会转成多付现金（见 partialElectronicPolicy），若按实收计酬，
  // 「会员券不够」就会被当成「平台多赚了」而多发奖励；多收的现金只进平台留存的
  // unusedVoucherCents（未使用券权益），不参与计酬。改动前先看 tests/discover-referral 的锁死用例。
  const saleCents = order.items.reduce((sum, item) => sum + Math.max(0, Number(item.subtotalCents) || 0), 0);
  // 池按 units（1 元 = 10000）计算：25% 的额度经常落在半分上（10 元让利 10% → 池 50 分 × 25% = 12.5 分），
  // 只到分就会丢掉半份，会员到账与规则算例对不上。所有金额先化 units 再取整。
  const poolUnits = Math.floor(saleCents * 100 * order.rebate.bps / 10000 / 2);
  if (poolUnits <= 0) return [];
  const at = iso(now), chain = frozenChain(store, order, actor, now), rows = [];
  const directUnits = Math.floor(poolUnits * referralRule.directBps / 10000);
  const indirectUnits = Math.floor(poolUnits * referralRule.indirectBps / 10000);
  if (chain.direct) rows.push(directReward(store, order, chain.direct, directUnits, at, actor));
  if (chain.indirect) rows.push(indirectExchange(store, order, chain.indirect, indirectUnits, at, actor, now));
  // 平台留存台账：让利额一分为二，一半给买家券、一半进池；池扣直推后的余额即平台留存（现金）。
  // 资金流自洽：买家实付（现金等价=现金+消费券） = 商家实收 + 平台留存 + 直推备付 + 未使用券权益。
  // 「未使用券权益」= 让利中本该给买家的那一半，买家全额付现金没用券时它仍是真金白银：
  // 现金已被平台收取，会员自愿放弃这部分权益，因此归平台留存（用户 2026-11-01 确认）。
  if (!store.all('referralPlatformRetention').some(row => row.orderId === order.id)) {
    const paid = paidSplit(order, saleCents);
    const voucherCents = Math.round(saleCents * order.rebate.bps / 10000 / 2); // 让利的一半 → 买家券权益
    const unusedVoucherCents = Math.max(0, voucherCents - paid.electronicCents); // 买家没用掉的券权益 → 平台留存
    store.put('referralPlatformRetention', store.id('pr-'), {
      orderId: order.id, buyerMemberId: order.memberId, shopId: order.shopId || '',
      saleCents, rebateBps: order.rebate.bps,
      rebateCents: Math.floor(saleCents * order.rebate.bps / 10000),   // 让利总额
      voucherCents,                                                    // 让利的一半 → 买家券抵扣权益
      poolCents: poolUnits / 100,                                      // 让利的另一半 → 推广奖励池
      directCents: chain.direct ? directUnits / 100 : 0,               // B 直推消费券（需现金备付）
      indirectMeasureCents: indirectUnits / 100,                       // A 间推计量值（本人算力积分兑付，平台零支出）
      retentionCents: (poolUnits - (chain.direct ? directUnits : 0)) / 100,  // 平台留存现金（池扣直推后的余额）
      unusedVoucherCents,                                              // 买家未使用的券权益 → 平台留存现金
      platformCents: (poolUnits - (chain.direct ? directUnits : 0)) / 100 + unusedVoucherCents,
      merchantCashCents: saleCents - Math.floor(saleCents * order.rebate.bps / 10000), // 商家实收现金
      // 买家实付：非券部分「现金 + 消费券」按收款凭证还原（不取冻结策略，否则全现金单会少记）。
      buyerCashCents: paid.cashCents,
      buyerVoucherCents: paid.voucherCents,
      buyerElectronicCents: paid.electronicCents,
      status: 'posted', postedAt: at, reversedAt: '', source: 'local'
    });
  }
  return rows;
}

// 平台留存台账：订单维度查询与区间汇总，供商家对账与平台利润报表使用。
//
// ⚠️ 口径提醒：这是**分账台账**，不是在线收款流水。
//   - `buyerCashCents` / `buyerVoucherCents` / `buyerElectronicCents` 记的是买家真实负担构成，
//     全券付款时现金为 0；三方相加恒等于商品额。
//   - `merchantCashCents` 是按让利比例算出的**商家应得结算款**，不代表当期真有现金过账。
//   - 微信实际收款请查收款流水（ledger 的「渠道实收」）与订单 wechatPayment.amountCents。
export function retentionLedger(store, orderId) {
  return store.all('referralPlatformRetention').filter(row => row.orderId === orderId);
}
export function retentionSummary(store, { from, to } = {}) {
  const rows = store.all('referralPlatformRetention').filter(row => row.status === 'posted'
    && (!from || Date.parse(row.postedAt) >= Date.parse(from)) && (!to || Date.parse(row.postedAt) <= Date.parse(to)));
  const sum = key => rows.reduce((n, row) => n + (Number(row[key]) || 0), 0);
  return {
    count: rows.length, saleCents: sum('saleCents'), rebateCents: sum('rebateCents'),
    voucherCents: sum('voucherCents'), poolCents: sum('poolCents'), directCents: sum('directCents'),
    indirectMeasureCents: sum('indirectMeasureCents'), retentionCents: sum('retentionCents'),
    unusedVoucherCents: sum('unusedVoucherCents'), platformCents: sum('platformCents'),
    merchantCashCents: sum('merchantCashCents'), buyerCashCents: sum('buyerCashCents'), buyerVoucherCents: sum('buyerVoucherCents'), buyerElectronicCents: sum('buyerElectronicCents')
  };
}

/**
 * 退款冲回：B 追回已发消费券；A 按原路还原，券扣回额 = 积分还原额，不产生负余额。
 *
 * 追不全的行**不能标已冲回**：B 若已把券花掉，账户里可能只剩一部分，
 * 只追回 ¥1 就把 ¥3 的奖励记成 reversed，等于 ¥2 没人再管（无台账、无追回机制）。
 * 所以：全额追回才写 reversed；追回一部分或未追回一律进 `reversing`（待追回），
 * 缺口记在 outstandingCents，由 recoverReferralRewards 在余额补足后自动补追。
 */
export function reverseReferralRewards(store, orderId, actor, now = Date.now()) {
  const at = iso(now), reversed = [];
  for (const row of store.all('referralRewards').filter(row => row.orderId === orderId && ['issued', 'pending'].includes(row.status))) {
    if (row.status === 'pending') {
      store.put('referralRewards', row.id, { ...row, status: 'void', reason: '订单退款，挂账作废', reversedAt: at });
      reversed.push(row.id);
      continue;
    }
    // 只追「可动用」的券：已被别的待支付订单冻结的部分动不得（见 voucher-reservation），
    // 而且退款冲回不能被一张未付款的单卡住 —— 追不全照样进 reversing，等账户有钱再补。
    // 与 groupReferralExchanges、拼团抽奖奖励共用同一套追回语义（voucher-clawback.mjs）。
    const amountUnits = Number(row.amountUnits) || centsToUnits(row.amountCents);
    // 旧记录（2026-12-01 之前）的间推兑换只有消费积分一段，仍走 pointsPerUnit 还原；
    // 新记录是「算力积分 + 消费积分」两段，必须按原路各归各位，不能统统还成消费积分。
    const legacyExchange = row.form === 'exchange' && !(Number(row.fromPointsUnits) || 0) && !(Number(row.fromQuotaUnits) || 0);
    const res = clawbackTake(store, {
      memberId: row.memberId, serviceId: orderId, type: 'referral-reverse', units: amountUnits,
      pointsPerUnit: row.form === 'exchange' && legacyExchange ? 1 : 0,
      note: '订单退款，营销推广奖励冲回', pointNote: '订单退款，权益转换原路还原', actor, now
    });
    const restored = row.form === 'exchange' && !legacyExchange && res.taken > 0
      ? restoreReferralExchange(store, row, res.taken, { actor, now, note: '订单退款，权益转换原路还原' })
      : { pointsUnits: 0, quotaUnits: 0 };
    const take = unitsToCents(res.taken);
    const outstandingCents = unitsToCents(res.outstanding);
    // 追回一分对应的权益还原一分：未追回部分将来补追时再同步还原，避免账上加账。
    store.put('referralRewards', row.id, {
      ...row, status: outstandingCents > 0 ? 'reversing' : 'reversed',
      reversedAt: outstandingCents > 0 ? '' : at, reversedCents: take, outstandingCents,
      outstandingUnits: res.outstanding,
      restoredPointsUnits: (Number(row.restoredPointsUnits) || 0) + restored.pointsUnits,
      restoredQuotaUnits: (Number(row.restoredQuotaUnits) || 0) + restored.quotaUnits,
      outstandingNote: outstandingCents > 0 ? '退款时账户余额不足，待追回 ' + (outstandingCents / 100).toFixed(2) + ' 元' : ''
    });
    if (outstandingCents > 0) store.audit(actor.subject, '订单退款，营销推广奖励未追回，转入待追回：' + (outstandingCents / 100).toFixed(2) + ' 元', row.id);
    reversed.push(row.id);
  }
  // 退款把整笔让利退回去，平台留存失去依据：台账整笔冲回（不删除，保留可追）。
  for (const row of store.all('referralPlatformRetention').filter(row => row.orderId === orderId && row.status === 'posted')) {
    store.put('referralPlatformRetention', row.id, { ...row, status: 'reversed', reversedAt: at, reversedCents: row.platformCents, reason: '订单退款，平台留存冲回' });
  }
  return reversed;
}

/**
 * 自动补追待追回的推广奖励（定时任务调用）。
 *
 * 退款那一刻会员券账户可能空了，但账户之后会有进账（新的奖励、积分兑换、退款回补……）。
 * 这里只做「有余多少、追多少」的增量补追：不动账上原本就有的钱，也绝不把余额追成负数；
 * 一笔追满后连同权益原路还原一并完成，状态才转 `reversed`。
 * 追回始终从同一会员的券账户实扣，多笔待追回按记录顺序依次抵扣，不会重复扣同一份余额。
 *
 * 每笔单独成事务且用版本号把关（详见函数内的注释）：
 * 扣券、权益还原、更新追回记录要么一起成，要么一起败，绝不留下「钱扣了、缺口没变」的半截账。
 */
export function recoverReferralRewards(store, options = {}) {
  // 追回的三条铁律 — 只看可动用余额、追多少记多少、事务原子 — 统一在 voucher-clawback.mjs，
  // 与未中奖直推兑换、拼团抽奖奖励共用同一份实现。这里只保留本业务线的查询结果（返回字段维持原状）。
  const { recovered, remaining } = recoverVoucherClawbacks(store, { ...options, kinds: ['referral'] });
  return { recovered, remaining };
}

export function referralSummary(store, memberId) {
  const rows = store.all('referralRewards').filter(row => row.memberId === memberId);
  const sum = status => rows.filter(row => row.status === status).reduce((n, row) => n + row.amountCents, 0);
  const outstandingCents = rows.filter(row => row.status === 'reversing').reduce((n, row) => n + (Number(row.outstandingCents) || 0), 0);
  return {
    memberId, issued: sum('issued'), pending: sum('pending'), skipped: rows.filter(row => row.status === 'skipped').length,
    reversed: rows.filter(row => row.status === 'reversed').length,
    // 待追回：退款时账户余额不足，还在等会员账户有钱时自动补追的金额
    recovering: rows.filter(row => row.status === 'reversing').length, outstandingCents,
    spendCents: qualifyingSpendCents(store, memberId), unlocked: qualifyingSpendCents(store, memberId) >= referralUnlockCents(store),
    unlockCents: referralUnlockCents(store),
    agreement: Boolean(signedAgreement(store, memberId))
  };
}
