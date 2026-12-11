/**
 * 算力积分 → 抵扣券：**按订单分日释放**（2026-11-26 口径，替换原「会员每天定额 95~105」）。
 *
 * 规则：
 *   - 每笔特惠套餐订单履约确认后建一张「发放计划」：池子 = 商品金额 × 2 算力积分，
 *     起发日 = 履约确认的**次日**（北京时间），按日释放；
 *   - 每天释放「该单商品金额 × 当日比例」，比例在 0.85%~0.89% 之间随机（默认规则），
 *     所以 13800 元单每天约 117.30 ~ 122.82 元，不会每天同一个数；
 *   - 池子发满即停：这一单退出，后续不再计入当日额度，其他单照常发；
 *   - 多单并行时，当日到账 = 所有「已到起发日且未发满」订单的释放额之和；
 *     1 算力积分兑换 1 单位抵扣券（进 currency_cny）；
 *   - 一单按 0.87% 算约 230 天发满（2 ÷ 0.87%）。
 *
 * 老规则（会员整体每天 95~105，不区分订单）同日下线：它没有「单」的概念，
 * 无法判断哪一单发完，也无法和订单金额挂钩。存量余额属测试数据、后续清空，
 * 因此不再为「没有计划的余额」生成兑换 —— 账户里干放着的积分不会自动变券。
 */
import { postAccountExact } from './platform-accounts.mjs';
import { accountUnits, accountScale } from './account-amount.mjs';

// 本地实现而非从 group-vouchers 引入：后者 import 了 domain，domain 又 import
// reporting-points，本模块再反向引 group-vouchers 就成环了。
const shanghaiDay = time => new Date(Number(time) + 8 * 3600000).toISOString().slice(0, 10);

export const releaseModel = 'reporting-daily-release-v1';
export const exchangeKind = 'platformReportingExchanges';
/** 每笔订单一条：记录该单的池子、已释放量、起发日与状态 */
export const planKind = 'platformReportingPlans';

/**
 * 默认规则；保存在 `reportingReleaseRule` 设置里。
 * minBps/maxBps 是**万分位**的日比例：85 = 0.85%、89 = 0.89%。
 */
export const defaultReleaseRule = { enabled: true, model: releaseModel, version: 2, minBps: 85, maxBps: 89 };
/** 兼容旧引用名 */
export const defaultExchangeRule = defaultReleaseRule;

const systemActor = { role: 'admin', subject: 'automatic' };
const exact = units => Math.floor(units / accountScale) + '.' + String(units % accountScale).padStart(4, '0');

/**
 * 现行规则。`enabled` 兼容旧的 `reportingExchangeRule`：
 * 老测试/老配置把它关掉，这里也要一起关，否则隔离不住。
 */
export function reportingReleaseRule(store, now = Date.now()) {
  const saved = store.setting('reportingReleaseRule') || {};
  const legacy = store.setting('reportingExchangeRule') || {};
  const enabled = saved.enabled !== undefined ? saved.enabled : (legacy.enabled !== undefined ? legacy.enabled : defaultReleaseRule.enabled);
  return { ...defaultReleaseRule, ...saved, enabled, updatedAt: saved.updatedAt || '' };
}

/** 当日比例（万分位）：在 [minBps, maxBps] 之间取整数，会员之间、每天之间都不等 */
export function drawReleaseBps(rule, random = Math.random) {
  const min = Math.max(1, Math.floor(Number(rule.minBps) || 0));
  const max = Math.max(min, Math.floor(Number(rule.maxBps) || 0));
  const span = max - min;
  // random() 可能返回 1，直接乘 (span+1) 会掉出区间（旧规则曾兑出过 106）
  const draw = Math.min(span, Math.floor(random() * (span + 1)));
  return min + draw;
}

/** 单日释放额（units）：该单金额 × 比例，四舍五入到「分」，会员看到的是两位数 */
export const releaseUnitsFor = (baseCents, bps) => Math.round(Number(baseCents) * Number(bps) / 10000) * 100;

export const reportingPlanId = orderId => 'reportingPlan-' + orderId;

/** 该订单的发放计划（没有则 null） */
export function reportingPlanOf(store, orderId) {
  return store.get(planKind, reportingPlanId(orderId)) || null;
}

/**
 * 履约发放时建计划（幂等：同一订单只会有一张）。
 *
 * 起发日 = 次日，是因为「今天买的今天就开始发」会让当天已经很晚才核销的单
 * 拿到一天的额度，和规则写的「从次日开始」不符。
 */
export function createReportingPlan(store, order, { now = Date.now(), rule } = {}) {
  const reward = order?.reportingPointsReward;
  if (!reward || !Number.isSafeInteger(reward.pointsUnits) || reward.pointsUnits <= 0) return null;
  const id = reportingPlanId(order.id);
  const existing = store.get(planKind, id);
  if (existing) return existing;
  const member = store.get('members', order.memberId) || {};
  const policy = rule || reportingReleaseRule(store, now);
  return store.put(planKind, id, {
    name: '算力积分发放计划',
    orderId: order.id, orderNo: order.orderNo || order.id,
    memberId: order.memberId, memberCode: member.memberId || '', memberName: member.name || '', tenantId: member.tenantId || '',
    baseCents: Number(reward.baseCents) || 0,
    baseAmount: (Number(reward.baseCents) || 0) / 100,
    targetUnits: Number(reward.pointsUnits),
    targetAmount: Number(reward.pointsUnits) / accountScale,
    releasedUnits: 0,
    releasedAmount: 0,
    startDate: shanghaiDay(Number(now) + 86400000),
    lastDate: '',
    status: 'active',
    model: releaseModel,
    ruleVersion: Number(policy.version) || defaultReleaseRule.version,
    minBps: Number(policy.minBps) || defaultReleaseRule.minBps,
    maxBps: Number(policy.maxBps) || defaultReleaseRule.maxBps,
    source: 'local'
  });
}

/**
 * 退款时收缩/停发该单计划。
 * 整单退款直接停；部分退款按比例把池子缩小，已经发出去的不再重复计算。
 */
export function cancelReportingPlan(store, orderId, { ratio = 1, now = Date.now(), reason = '订单退款' } = {}) {
  const plan = reportingPlanOf(store, orderId);
  if (!plan || plan.status === 'cancelled') return plan;
  const safeRatio = Math.max(0, Math.min(1, Number.isFinite(Number(ratio)) ? Number(ratio) : 1));
  const targetUnits = safeRatio >= 1
    ? Number(plan.targetUnits)
    : Math.min(Number(plan.targetUnits), Math.round(Number(plan.targetUnits) * safeRatio));
  const released = Number(plan.releasedUnits) || 0;
  const stopped = safeRatio >= 1 || released >= targetUnits;
  return store.put(planKind, plan.id, {
    ...plan,
    targetUnits,
    targetAmount: targetUnits / accountScale,
    status: stopped ? (safeRatio >= 1 ? 'cancelled' : 'done') : 'active',
    ...(safeRatio >= 1 ? { cancelledAt: new Date(Number(now)).toISOString(), cancelReason: reason } : {}),
    ...(stopped ? { closedDate: shanghaiDay(now), closedReason: reason } : {})
  });
}

/** 先买的先扣：与日释放的排序保持一致，扣最早的计划不会打乱后续节奏 */
const oldestFirst = (a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id));

/**
 * 即时兑换：把会员「还没释放」的额度提前扣走（直推加速用）。
 *
 * 为什么必须同时缩小 targetUnits：账户余额恒等于「ΣtargetUnits − ΣreleasedUnits」。
 * 只扣余额不动计划，日释放仍会按原额发满 —— 同一笔积分被用了两次，平台多送一份。
 * 缩计划后总额恒等：会员拿到的券总额不变，只是其中一部分从抵扣券换成了消费券。
 *
 * 只扣「未发部分」（targetUnits − releasedUnits），已经发到手的抵扣券不会被倒扣。
 * 返回实际扣减明细，写进兑换记录，退款时可以原路还回去。
 */
export function shrinkReportingPlans(store, memberId, units, { now = Date.now(), reason = '直推即时兑换', prefer = 'oldest' } = {}) {
  const wanted = Math.max(0, Math.floor(Number(units) || 0));
  const plans = [];
  if (!wanted) return { units: 0, plans };
  const candidates = store.all(planKind)
    .filter(plan => plan.memberId === memberId && plan.status !== 'cancelled' && Number(plan.targetUnits) - Number(plan.releasedUnits) > 0)
    // 默认「老单先发满」，从新单开始缩；业务上明确要求先缩老单时传 prefer='oldest'
    .sort(prefer === 'newest' ? (a, b) => -oldestFirst(a, b) : oldestFirst);
  let remaining = wanted;
  for (const item of candidates) {
    if (remaining <= 0) break;
    const plan = store.get(planKind, item.id);
    if (!plan || plan.memberId !== memberId) continue;
    const free = Number(plan.targetUnits) - Number(plan.releasedUnits);
    if (free <= 0) continue;
    const cut = Math.min(free, remaining);
    const targetUnits = Number(plan.targetUnits) - cut;
    const done = Number(plan.releasedUnits) >= targetUnits;
    store.put(planKind, plan.id, {
      ...plan,
      targetUnits,
      targetAmount: targetUnits / accountScale,
      boostedUnits: (Number(plan.boostedUnits) || 0) + cut,
      ...(done ? { status: 'done', closedDate: shanghaiDay(now), closedReason: reason } : {})
    });
    plans.push({ orderId: plan.orderId, units: cut });
    remaining -= cut;
  }
  return { units: wanted - remaining, plans };
}

/**
 * 撤销上一次 shrink：把额度还回原来那几张计划。
 * 退款追回时必须走这里 —— 消费券被收回、积分也得回到池子里继续按日释放，
 * 否则会员既没拿到消费券、又永久少了这段抵扣券。
 */
export function restoreReportingPlans(store, memberId, plans = [], { reason = '撤销即时兑换' } = {}) {
  const restored = [];
  for (const row of plans) {
    const units = Math.max(0, Math.floor(Number(row.units) || 0));
    if (!units) continue;
    const plan = reportingPlanOf(store, row.orderId);
    if (!plan || plan.memberId !== memberId || plan.status === 'cancelled') continue;
    const targetUnits = Number(plan.targetUnits) + units;
    const reopened = Number(plan.releasedUnits) < targetUnits;
    const next = {
      ...plan,
      targetUnits,
      targetAmount: targetUnits / accountScale,
      boostedUnits: Math.max(0, (Number(plan.boostedUnits) || 0) - units),
      ...(reopened ? { status: 'active' } : {})
    };
    if (reopened) { delete next.closedDate; delete next.closedReason; }
    store.put(planKind, plan.id, next);
    restored.push({ orderId: plan.orderId, units });
  }
  return restored;
}

/**
 * 把「计划剩余总额」压到不超过账户余额。
 *
 * 算力积分被业务扣走（易货上架算力费、直推加速）后，计划剩余可能大于余额：
 * 释放任务会天天算出 shortfall 却发不出券，账面上看着「计划永远发不完」。
 * 这里主动把超出余额的部分从**最新**的计划上裁掉 —— 老单先发满，新单先缩，
 * 配合 runReportingExchanges 里「当日额度 / 计划剩余 / 账户余额」三道上限，
 * 保证释放完恰好等于余额 0，永远不会把余额放成负数。
 */
export function alignReportingPlansToBalance(store, memberId, { reason = '计划与账户余额对齐', now = Date.now() } = {}) {
  const member = store.get('members', memberId);
  let balance = 0;
  try { balance = Math.max(0, accountUnits(member?.reportingPoints || 0)); } catch { balance = 0; }
  const candidates = store.all(planKind)
    .filter(plan => plan.memberId === memberId && plan.status !== 'cancelled' && Number(plan.targetUnits) - Number(plan.releasedUnits) > 0)
    .sort((a, b) => -oldestFirst(a, b));
  const total = candidates.reduce((n, plan) => n + Number(plan.targetUnits) - Number(plan.releasedUnits), 0);
  let excess = total - balance;
  const cut = [];
  if (excess <= 0) return { units: 0, plans: cut };
  for (const item of candidates) {
    if (excess <= 0) break;
    const plan = store.get(planKind, item.id);
    if (!plan) continue;
    const free = Number(plan.targetUnits) - Number(plan.releasedUnits);
    if (free <= 0) continue;
    const take = Math.min(free, excess);
    const targetUnits = Number(plan.targetUnits) - take;
    const done = Number(plan.releasedUnits) >= targetUnits;
    store.put(planKind, plan.id, {
      ...plan,
      targetUnits,
      targetAmount: targetUnits / accountScale,
      boostedUnits: (Number(plan.boostedUnits) || 0) + take,
      ...(done ? { status: 'done', closedDate: shanghaiDay(now), closedReason: reason } : {})
    });
    cut.push({ orderId: plan.orderId, units: take });
    excess -= take;
  }
  return { units: total - balance - excess, plans: cut };
}

/**
 * 定时任务：把所有到期未发满的计划按当日比例释放成抵扣券。
 *
 * 幂等键仍是「会员 + 日期」，同一天重复跑不会重复扣分。
 * 池子发满的单当场置 done，第二天起不再参与合计 —— 这就是「13800 那单发完了，
 * 后面只按 9888+2088 那两单的和来发」的实现方式。
 */
export function runReportingExchanges(store, { now = Date.now(), actor = systemActor, random = Math.random } = {}) {
  const rule = reportingReleaseRule(store, now), date = shanghaiDay(now);
  const result = { date, enabled: rule.enabled, members: 0, units: 0, orders: 0, completed: 0, shortfall: 0, skipped: 0, errors: [] };
  if (!rule.enabled) return result;

  const due = new Map();
  for (const plan of store.all(planKind)) {
    if (plan.status !== 'active') continue;
    if (String(plan.startDate || '') > date) continue;
    if (Number(plan.releasedUnits) >= Number(plan.targetUnits)) continue;
    if (!due.has(plan.memberId)) due.set(plan.memberId, []);
    due.get(plan.memberId).push(plan);
  }

  for (const [memberId, plans] of [...due].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
    const member = store.get('members', memberId);
    if (!member || member.status !== 'normal' || member.source === 'synthetic') { result.skipped++; continue; }
    const id = 'exchange-' + memberId + '-' + date;
    if (store.get(exchangeKind, id)) { result.skipped++; continue; }
    try {
      store.transaction(() => {
        const fresh = store.get('members', memberId);
        let available = accountUnits(fresh.reportingPoints || 0);
        let total = 0, orders = 0, completed = 0, shortfall = 0;
        const breakdown = [];
        // 先买的先发：余额极端不足时，优先保证老单发完
        const ordered = [...plans].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id)));
        for (const item of ordered) {
          const plan = store.get(planKind, item.id);
          const remaining = Number(plan.targetUnits) - Number(plan.releasedUnits);
          if (remaining <= 0) { completed += 1; continue; }
          const bps = drawReleaseBps(rule, random);
          // 三道上限：当日额度、该单剩余池子、账户可用余额
          let units = Math.min(releaseUnitsFor(plan.baseCents, bps), remaining, available);
          units = Math.max(0, Math.floor(units / 100) * 100);
          if (units <= 0) { shortfall += 1; continue; }
          available -= units; total += units; orders += 1;
          const nextReleased = Number(plan.releasedUnits) + units;
          const done = nextReleased >= Number(plan.targetUnits);
          store.put(planKind, plan.id, {
            ...plan, releasedUnits: nextReleased, releasedAmount: nextReleased / accountScale, lastDate: date,
            ...(done ? { status: 'done', closedDate: date } : {})
          });
          if (done) completed += 1;
          breakdown.push({ orderId: plan.orderId, baseCents: plan.baseCents, rateBps: bps, units, amount: exact(units) });
        }
        if (total <= 0) { result.skipped += 1; result.shortfall += shortfall; return; }
        const pointsBefore = accountUnits(fresh.reportingPoints || 0), electronicBefore = accountUnits(fresh.electronic || 0);
        const note = '算力积分按订单分日释放抵扣券（1∶1）：' + date;
        const debit = postAccountExact(store, memberId, 'currency_bdjf', -total, 'reporting_exchange', id, note, actor);
        const credit = postAccountExact(store, memberId, 'currency_cny', total, 'reporting_exchange', id, note, actor);
        store.put(exchangeKind, id, {
          name: '算力积分分日释放', user_id: memberId, memberCode: member.memberId || '', memberName: member.name || '', tenantId: member.tenantId || '',
          amount: exact(total), electronicAmount: exact(total), units: total, scale: accountScale, ratio: '1:1',
          pointsBefore: exact(pointsBefore), pointsAfter: exact(pointsBefore - total),
          electronicBefore: exact(electronicBefore), electronicAfter: exact(electronicBefore + total),
          debitLogId: debit.id, creditLogId: credit.id, reason: '按订单分日释放', actor: actor.subject,
          status: 'completed', source: 'local', date, model: releaseModel,
          planCount: orders, completedPlans: completed, breakdown
        });
        result.members += 1; result.units += total; result.orders += orders; result.completed += completed; result.shortfall += shortfall;
      });
    } catch (error) {
      // 一个人失败不影响其他人：留痕后下一轮巡检继续
      result.errors.push({ memberId, message: error.message });
    }
  }
  if (result.members) store.audit(actor.subject, '算力积分分日释放完成：' + result.members + ' 位会员、' + result.orders + ' 笔订单，共 ' + exact(result.units) + ' 抵扣券', 'reporting-exchange-' + date);
  return result;
}

/** 会员视角：最近若干天的释放记录 */
export function memberReportingExchanges(store, memberId, limit = 30) {
  return store.all(exchangeKind)
    .filter(row => row.user_id === memberId)
    .sort((a, b) => String(b.date || b.createdAt).localeCompare(String(a.date || a.createdAt)))
    .slice(0, limit)
    .map(row => ({ id: row.id, date: row.date || '', amount: row.amount, electronicAmount: row.electronicAmount, ratio: row.ratio, units: row.units, scale: row.scale, planCount: row.planCount || 0, breakdown: row.breakdown || [] }));
}

/** 会员视角：每笔订单的发放进度（还剩多少、发到哪天） */
export function memberReportingPlans(store, memberId, limit = 60) {
  return store.all(planKind)
    .filter(plan => plan.memberId === memberId)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, limit)
    .map(plan => {
      const targetUnits = Number(plan.targetUnits) || 0, releasedUnits = Number(plan.releasedUnits) || 0;
      return {
        ...plan,
        targetAmount: exact(targetUnits), releasedAmount: exact(releasedUnits),
        remainingUnits: Math.max(0, targetUnits - releasedUnits),
        remainingAmount: exact(Math.max(0, targetUnits - releasedUnits)),
        progress: targetUnits > 0 ? Math.min(100, Math.round(releasedUnits / targetUnits * 1000) / 10) : 0
      };
    });
}

/**
 * 好物优选间推加速的回退：按「从哪扣的还回哪」两段还原。
 *
 * 记录上存 `fromPointsUnits`（算力积分）/ `fromQuotaUnits`（消费积分）/ `plans`（被缩掉的计划额度）。
 * 追回券时按发放构成占比分摊，算力积分那一段连同日释放计划一起恢复 ——
 * 只还积分不还计划，会员的抵扣券节奏就永远少了那一截。
 *
 * 放在本模块而不是 discover-referral：那里 import 了 voucher-clawback，
 * 而退款补追也要用这套还原，只有本模块是两边都能引且不产生环的公共层。
 */
export function restoreReferralExchange(store, row, takenUnits, { actor = {}, now = Date.now(), note = '' } = {}) {
  const taken = Math.max(0, Math.floor(Number(takenUnits) || 0));
  if (!taken) return { pointsUnits: 0, quotaUnits: 0 };
  const capPoints = Math.max(0, Number(row.fromPointsUnits) || 0);
  const capQuota = Math.max(0, Number(row.fromQuotaUnits) || 0);
  const donePoints = Math.max(0, Number(row.restoredPointsUnits) || 0);
  const doneQuota = Math.max(0, Number(row.restoredQuotaUnits) || 0);
  const roomPoints = Math.max(0, capPoints - donePoints);
  const roomQuota = Math.max(0, capQuota - doneQuota);
  if (!roomPoints && !roomQuota) return { pointsUnits: 0, quotaUnits: 0 };

  // 先按占比分摊，尾差顺延到还有余量的那一段
  let left = Math.min(taken, roomPoints + roomQuota);
  const total = roomPoints + roomQuota;
  let pointsUnits = Math.min(roomPoints, Math.round(left * roomPoints / total));
  let quotaUnits = Math.min(roomQuota, left - pointsUnits);
  left -= pointsUnits + quotaUnits;
  if (left > 0) { const add = Math.min(roomPoints - pointsUnits, left); pointsUnits += add; left -= add; }
  if (left > 0) { const add = Math.min(roomQuota - quotaUnits, left); quotaUnits += add; }

  const postingActor = { ...actor, postingAt: new Date(now).toISOString() };
  const label = note || '好物优选间推加速撤销';
  if (pointsUnits > 0) {
    // 按还原比例重开计划：只还回本次撤销对应的那一部分，不多不少
    const scale = capPoints > 0 ? pointsUnits / capPoints : 0;
    const back = (row.plans || [])
      .map(plan => ({ orderId: plan.orderId, units: Math.round(Number(plan.units) * scale) }))
      .filter(plan => plan.units > 0);
    if (back.length) restoreReportingPlans(store, row.memberId, back, { reason: label });
    postAccountExact(store, row.memberId, 'currency_bdjf', pointsUnits, 'referral-exchange-refund', row.orderId,
      label + '：算力积分还原 ' + exact(pointsUnits) + ' 元', postingActor);
  }
  if (quotaUnits > 0) {
    postAccountExact(store, row.memberId, 'currency_lmt', quotaUnits, 'referral-exchange-refund', row.orderId,
      label + '：消费积分还原 ' + exact(quotaUnits) + ' 元', postingActor);
  }
  return { pointsUnits, quotaUnits };
}
