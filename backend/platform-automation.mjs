import { createHash, randomInt } from 'node:crypto';
import { fail, cents, orderAction } from './domain.mjs';
import { afterSaleDeadline, canCompleteOrder, autoReceiveDays, transitDays, returnWindowDays } from './order-lifecycle.mjs';
import { accounts, postAccount, allocatedCents } from './platform-accounts.mjs';
import { sessionEnabled, entryOrderEligible } from './group-sessions.mjs';
import { isPromotion, validatePromotionActivity, leaderEligibility } from './group-promotion.mjs';
import { settlePromotionDraw, reversePromotionRewards } from './group-promotion-payments.mjs';
import { ensurePickupCode } from './pickup.mjs';
import { isSpecialPackageProduct } from './special-package.mjs';
import { runGroupVouchers } from './group-vouchers.mjs';
import { recoverReferralRewards } from './discover-referral.mjs';
import { pushWechatRefund } from './wechat-refund.mjs';
import { retryGroupPrincipalRefunds } from './refund-reconcile.mjs';
import { clawbackTake, recoverVoucherClawbacks, centsToUnits } from './voucher-clawback.mjs';
import { releaseStaleVoucherHolds } from './voucher-reservation.mjs';
import { runReportingExchanges } from './reporting-exchange.mjs';
import { retryReportingBoostClawbacks, backfillReportingBoosts } from './reporting-referral-boost.mjs';
import { grantFulfilledReportingRewards } from './reporting-points.mjs';
import { runPackageEntitlements } from './package-entitlements.mjs';

const system = { role: 'admin', subject: 'automatic' };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = (type, id) => type + '-' + hash(id);
const iso = now => new Date(now).toISOString();
function money(value, label) {
  const n = Number(value);
  if (value === '' || !Number.isFinite(n) || n < 0 || n > 100000000 || Math.abs(n * 100 - Math.round(n * 100)) > 0.00001) fail(label + '须为非负金额，最多两位小数');
  return Math.round(n * 100);
}
const account = currency => { if (!Object.hasOwn(accounts, currency)) fail('无效奖励账户'); return currency; };
const requireRow = (store, kind, id) => { const r = kind === 'orders' ? store.order(id) : store.get(kind, id); if (!r) fail('关联资料不存在：' + kind, 409); return r; };
const active = (store, id) => { const m = requireRow(store, 'members', id); if (m.status !== 'normal') fail('参与或受益会员已停用', 409); return m; };
const pendingRefund = (store, id) => store.all('refunds').some(r => r.orderId === id && ['pending', 'refunding'].includes(r.status));
const version = (row, input) => { if (row.version !== input.version) fail('资料已更新，请刷新后重试', 409); };
function finishDrawJob(store, groupId, result, now) {
  const id = key('draw', groupId), old = store.get('platformAutomationJobs', id);
  store.put('platformAutomationJobs', id, { ...old, type: 'draw', target_id: groupId, targetKind: 'platformLotteryGroups', status: result.status, terminal: true, lastAt: iso(now), amount: result.amount, draw_id: result.id, error: '', attempts: (old?.attempts || 0) + 1, source: 'local' });
}

export function validateDrawPolicy(activity, options = {}) {
  if (isPromotion({ model: activity.ruleModel })) return validatePromotionActivity(activity, options);
  if (!['off', 'full', 'deadline'].includes(activity.automaticDraw || 'off')) fail('开奖触发条件无效');
  if (!activity.automaticDraw || activity.automaticDraw === 'off') return null;
  if (!Number.isInteger(activity.winnerCount) || activity.winnerCount < 1 || activity.winnerCount > activity.nums) fail('中奖人数须在1至成团人数之间');
  account(activity.rewardCurrency);
  money(activity.winnerReward, '中奖奖励'); money(activity.loserReward, '未中奖奖励');
  return { trigger: activity.automaticDraw, winnerCount: activity.winnerCount, currency: activity.rewardCurrency, winnerCents: money(activity.winnerReward, '中奖奖励'), loserCents: money(activity.loserReward, '未中奖奖励'), need: activity.nums, days: activity.days, activityVersion: activity.version, model: 'uniform-paid-entry' };
}

export function snapshotGroup(store, group, activity, old, now = Date.now()) {
  const policy = old?.drawPolicy || validateDrawPolicy(activity);
  if (!policy) return;
  if (activity.state !== 'normal') fail('自动开奖活动须启用', 409);
  if (group.need_num !== policy.need) fail('自动团人数必须与创建时活动规则一致', 409);
  if (old?.drawPolicy && ['activity_id', 'goods_id', 'leader_id', 'need_num'].some(k => group[k] !== old[k])) fail('自动团规则已冻结，不能修改关联或人数', 409);
  group.drawPolicy = policy;
  if (isPromotion(policy) && !old?.drawPolicy) {
    const eligibility = leaderEligibility(store, group.leader_id), product = store.get('products', group.goods_id);
    if (isSpecialPackageProduct(product)) fail('特惠套餐须100%现金支付，不能作为双账户促销拼团商品', 409);
    if (!eligibility.prices.includes(Number(product.memberPrice))) fail('团长直推业绩未达到该商品所在档位，不能开团', 409);
    group.leaderQualification = eligibility; group.promotionPriceCents = cents(product.memberPrice);
  }
  group.expiresAt = old?.expiresAt || iso(now + policy.days * 86400000);
  if (isPromotion(policy)) group.expiresAt = iso(Math.min(Date.parse(group.expiresAt), Date.parse(policy.endsAt)));
}

export function validateAutomaticEntry(store, group, row, id) {
  if (!group.drawPolicy) return;
  if (!sessionEnabled(store, group) || group.session && Date.now() < Date.parse(group.session.startsAt)) fail('场次未开始或已停用', 409);
  if (Date.now() >= Date.parse(group.expiresAt)) fail('自动团已到期，不能变更参与明细', 409);
  if (!row.order_no) fail('自动开奖须关联参与会员已付款的本地商品订单');
  const order = requireRow(store, 'orders', row.order_no);
  if (!entryOrderEligible(store, group, order, row.user_id, id)) fail('订单不符合参团资格：请使用未退款、未参团的本人已付款订单', 409);
  if (order.source === 'synthetic' || order.shopId !== group.shop_id || order.memberId !== row.user_id || !order.items.some(i => i.productId === group.goods_id) || ['unpaid', 'cancelled', 'refunded'].includes(order.state) || pendingRefund(store, order.id)) fail('自动团订单无效、未付款或正在售后', 409);
  if (store.all('platformLotteryEntries').some(e => e.id !== id && e.order_no === order.id && store.get('platformLotteryGroups', e.group_id)?.drawPolicy)) fail('同一订单只能用于一个自动团', 409);
}

function drawCandidates(store, g) {
  const entries = store.all('platformLotteryEntries').filter(e => e.group_id === g.id).sort((a, b) => a.id.localeCompare(b.id));
  if (entries.length !== g.need_num || !isPromotion(g.drawPolicy) && new Set(entries.map(e => e.user_id)).size !== entries.length || new Set(entries.map(e => e.order_no)).size !== entries.length) fail('开奖名额或唯一订单资格不符合规则', 409);
  const shop = requireRow(store, 'platformShops', g.shop_id);
  return entries.map(e => {
    const m = active(store, e.user_id), o = requireRow(store, 'orders', e.order_no);
    if (m.tenantId !== shop.tenantId || o.source === 'synthetic' || o.memberId !== m.id || o.shopId !== g.shop_id || ['unpaid', 'cancelled', 'refunded'].includes(o.state) || pendingRefund(store, o.id)) fail('候选订单无效、已退款或正在售后', 409);
    const baseCents = o.items.filter(i => i.productId === g.goods_id).reduce((n, i) => n + i.subtotalCents, 0);
    if (!baseCents) fail('候选订单没有团商品', 409);
    return { entry_id: e.id, user_id: m.id, order_id: o.id, baseCents };
  });
}

export function executeDraw(store, groupId, now = Date.now(), actor = system) {
  return store.transaction(() => {
    const id = key('draw', groupId), existing = store.get('platformDraws', id);
    if (existing) return null;
    const g = requireRow(store, 'platformLotteryGroups', groupId), p = g.drawPolicy;
    if (!p || g.source === 'synthetic' || !['running', 'success'].includes(g.status)) return null;
    const entries = store.all('platformLotteryEntries').filter(e => e.group_id === g.id);
    const expired = now >= Date.parse(g.expiresAt), validEntries = entries.filter(e => { const o = store.order(e.order_no); return o && !['unpaid', 'cancelled', 'refunded'].includes(o.state); });
    const full = entries.length === g.need_num && validEntries.length === g.need_num;
    // Pausing an activity pauses draws, but must not strand the principal of an
    // expired, unformed promotion group.
    if (!(isPromotion(p) && expired && !full)) {
      if (!sessionEnabled(store, g)) fail('场次或期数已停用，开奖暂停', 409);
      const a = requireRow(store, 'platformLotteries', g.activity_id), shop = requireRow(store, 'platformShops', g.shop_id);
      if (a.state !== 'normal' || shop.status !== 'normal') fail('活动或店铺已停用，开奖暂停', 409);
    }
    if (!expired && (!full || p.trigger === 'deadline')) return null;
    if (isPromotion(p)) {
      const candidates = full ? drawCandidates(store, g) : store.orders().filter(o => o.promotionPayment?.groupId === g.id && o.state === 'group_pending').map(o => ({ entry_id: entries.find(e => e.order_no === o.id)?.id || '', user_id: o.memberId, order_id: o.id, baseCents: o.totalCents }));
      const value = settlePromotionDraw(store, g, candidates, id, actor, now, full);
      // 中奖单如果是「到店自提」，开奖即生成核销码：等会员自己点开提货页才生成的话，
      // 后台核销台会先看到一张没有码的待提货单，店员扫码时无从下手。
      for (const row of value.results) if (row.win === 'yes') { const won = store.order(row.order_id); if (won) ensurePickupCode(store, won); }
      const result = store.put('platformDraws', id, value);
      store.put('platformLotteryGroups', g.id, { ...g, join_num: entries.length, status: full ? 'drawn' : 'failed', draw_id: id });
      finishDrawJob(store, g.id, result, now); store.audit(actor.subject, '促销拼团结算及原账户退回', id); return result;
    }
    if (!full) {
      if (entries.length > g.need_num) fail('参团人数超过规则人数', 409);
      const result = store.put('platformDraws', id, { group_id: g.id, activity_id: g.activity_id, policy: p, status: 'cancelled', winners: [], candidates: entries.map(e => ({ entry_id: e.id, user_id: e.user_id, order_id: e.order_no })), amount: 0, funding: [], executedAt: iso(now), note: '到期人数不足，未开奖、未发放奖励', source: 'local' });
      for (const e of entries) store.put('platformLotteryEntries', e.id, { ...e, status: 'cancelled', win: 'no' });
      store.put('platformLotteryGroups', g.id, { ...g, join_num: entries.length, status: 'failed', draw_id: id });
      finishDrawJob(store, g.id, result, now);
      store.audit(actor.subject, '自动团到期未成团', g.id); return result;
    }
    const candidates = drawCandidates(store, g);
    const total = p.winnerCount * p.winnerCents + (candidates.length - p.winnerCount) * p.loserCents;
    if (!Number.isSafeInteger(total)) fail('奖励总额超限', 409);
    const budget = candidates.map(c => ({ order_id: c.order_id, available: Math.max(0, c.baseCents - allocatedCents(store, c.order_id)) }));
    if (total > budget.reduce((n, b) => n + b.available, 0)) fail('奖励超过参与订单商品金额剩余预算', 409);
    // Validate every possible recipient before drawing. A balance limit must not trigger
    // a retry that conditionally rerolls a particular winner.
    for (const c of candidates) {
      const balance = cents(requireRow(store, 'members', c.user_id)[accounts[p.currency][0]] || 0);
      if (balance + Math.max(p.winnerCents, p.loserCents) > 10000000000) fail('候选会员奖励账户金额超限，请先处理余额', 409);
    }
    // Partial Fisher-Yates: crypto.randomInt avoids modulo bias; no admin supplied winner.
    const selected = [...candidates];
    for (let i = 0; i < p.winnerCount; i++) { const j = randomInt(i, selected.length); [selected[i], selected[j]] = [selected[j], selected[i]]; }
    const winners = selected.slice(0, p.winnerCount).map(c => c.entry_id);
    const results = candidates.map(c => ({ ...c, win: winners.includes(c.entry_id) ? 'yes' : 'no', rewardCents: winners.includes(c.entry_id) ? p.winnerCents : p.loserCents }));
    const funding = []; let remaining = total;
    for (const b of budget) { const n = Math.min(remaining, b.available); if (n) funding.push({ order_id: b.order_id, cents: n }); remaining -= n; }
    const commitment = hash({ group_id: g.id, policy: p, candidates });
    for (const c of results) {
      if (c.rewardCents) postAccount(store, c.user_id, p.currency, c.rewardCents, 'draw', id, '拼团开奖奖励：' + g.id, actor);
      const e = requireRow(store, 'platformLotteryEntries', c.entry_id);
      store.put('platformLotteryEntries', e.id, { ...e, win: c.win, status: 'completed', reward: c.rewardCents / 100, draw_id: id });
    }
    const result = store.put('platformDraws', id, { group_id: g.id, activity_id: g.activity_id, shop_id: g.shop_id, policy: p, candidates, results, winners, funding, commitment, algorithm: 'crypto.randomInt / partial-fisher-yates-v1', currency: p.currency, amount: total / 100, status: 'completed', executedAt: iso(now), source: 'local', actor: actor.subject });
    store.put('platformLotteryGroups', g.id, { ...g, join_num: candidates.length, status: 'drawn', draw_id: id });
    finishDrawJob(store, g.id, result, now);
    store.audit(actor.subject, '自动开奖及奖励入账', id); return result;
  });
}

function recordError(store, type, target, error, now) {
  store.transaction(() => {
    const id = key(type, target), old = store.get('platformAutomationJobs', id);
    if (old?.terminal) return;
    const snapshot = old?.snapshot;
    store.put('platformAutomationJobs', id, { ...old, type, target_id: target, targetKind: type === 'draw' ? 'platformLotteryGroups' : 'orders', status: 'retry', terminal: false, snapshot, error: String(error.message).slice(0, 1000), attempts: (old?.attempts || 0) + 1, lastAt: iso(now), source: 'local' });
    if (old?.error !== error.message) store.audit('automatic', '自动任务待重试', type + '/' + target + ': ' + error.message);
  });
}

// 履约状态机：自提核销即完成；配送订单「确认收货即终结退货权」，签收后即可完成。
// 具体时点全部由 order-lifecycle 的 afterSaleDeadline 决定（domain 层同样的口径），
// 这里只负责到点自动执行，不自己算天数。
export function completeAfterSaleOrders(store, now = Date.now(), actor = system) {
  let completed = 0;
  for (const order of store.orders()) {
    if (order.state !== 'commenting' || order.source === 'synthetic') continue;
    // 回收站里的样本单与拼团单不走这条自动完成（拼团有自己的奖励合同）
    if (!canCompleteOrder(store, order, now)) continue;
    try {
      orderAction(store, order.id, 'complete', { __now: now }, actor);
      store.audit(actor.subject, order.receiveSource === 'auto' ? '配送订单自动确认收货后自动完成' : '配送订单确认收货后自动完成', order.id);
      completed++;
    } catch (error) { recordError(store, 'complete', order.id, error, now); }
  }
  return completed;
}

/**
 * 配送订单满退货期未确认收货，系统自动确认收货并发权益。
 *
 * 为什么必须有：履约确认（签收/核销）是赠送权益的发放前提，而「确认收货」只有会员会主动点。
 * 会员收到货就不再打开小程序是常态，这些单会永远停在待收货——货已交付、钱已收到，
 * 算力积分与抵扣券却一直不发。满期自动确认把这条路补齐。
 *
 * 时点 = 退货期截止（发货 + 运输天数 + 退货期，默认 10 天），与 afterSaleDeadline 完全同步：
 * 退货期一结束就不能再退，同一刻自动确认收货。起算点是发货时间，不是付款时间。
 * 有未结的售后（待处理/退款中）不自动确认，避免把争议单推进到不可退。
 */
export function autoReceiveDeliveredOrders(store, now = Date.now(), actor = system) {
  let received = 0;
  for (const order of store.orders()) {
    if (order.state !== 'receiving' || order.source === 'synthetic') continue;
    const deadline = afterSaleDeadline(order);
    if (!Number.isFinite(deadline) || deadline > now) continue;
    if (store.all('refunds').some(row => row.orderId === order.id && ['pending', 'refunding'].includes(row.status))) continue;
    try {
      orderAction(store, order.id, 'receive', { __now: now, __auto: true }, actor);
      store.audit(actor.subject, '配送订单发货满' + autoReceiveDays + '天（运输' + transitDays + '天＋退货期' + returnWindowDays + '天）未确认收货，系统自动确认并发放赠送权益', order.id);
      received++;
    } catch (error) { recordError(store, 'receive', order.id, error, now); }
  }
  return received;
}

/** 待支付订单保留时长：超时自动关闭，避免废单长期占住库存与冻结的抵扣券 */
export const unpaidOrderTtlMs = 30 * 60 * 1000;
/**
 * 待支付超时自动关单。
 *
 * 为什么必须做：会员下单后不付款就退出小程序是常态，而「取消订单」只有愿意主动找的人才会点。
 * 这些单会一直占着库存和冻结的抵扣券，「待支付」列表也会越积越脏。
 *
 * 为什么复用 orderAction('cancel') 而不自己改 state：取消有三个副作用——回补库存、
 * 释放冻结券、去微信关单——会员手动取消与系统自动关单必须走同一份实现，
 * 否则两条路径迟早分叉（例如自动关单忘了关预支付单，会员回到收银台还能付成功）。
 */
export function closeExpiredUnpaidOrders(store, { now = Date.now(), ttlMs = unpaidOrderTtlMs, actor = system, gateKey = 'unpaidAutoCloseEnabledAt' } = {}) {
  // 启用门槛：只关「自动关单上线之后」新产生的订单。
  //
  // 不加门槛的后果是上线瞬间把历史遗留的待支付单一次清空——那里面可能正有客户在等付款的
  // 大额单，关了之后客户回来只能重新拍（优惠券比例、价格都可能已经变了）。历史单宁可留着，
  // 由客服在后台逐单处理，也不能让一次部署把它们批量作废。
  //
  // 门槛值在首次执行时落库，此后不再变动；想连历史单一起清，删掉这个 setting 再重启即可。
  const gate = store.setting(gateKey);
  if (!gate) {
    store.setting(gateKey, new Date(now).toISOString());
    return 0;
  }
  // 先用 SQL 粗筛候选（走 orders_state 索引），再逐单读完整数据。
  // 这个函数每 30 秒跑一次，不能把全部订单 JSON 解析一遍——单量上万后那才是真的卡。
  const deadline = new Date(now - ttlMs).toISOString();
  const candidates = store.db.prepare("SELECT id FROM orders WHERE state='unpaid' AND created < ? AND created >= ? ORDER BY created").all(deadline, gate);
  let closed = 0;
  for (const row of candidates) {
    const order = store.order(row.id);
    // 粗筛到细筛之间订单可能已被会员自己取消或刚付完款，必须再确认一次状态
    if (!order || order.state !== 'unpaid') continue;
    // 结构性样本单（source === 'synthetic'）是历史导入的展示数据，不参与任何订单业务流转
    if (order.source === 'synthetic') continue;
    const createdAt = Date.parse(order.createdAt || '');
    // 时间不可解析时不动它：宁可留一张旧单，也不要误关一张刚下的单
    if (!Number.isFinite(createdAt) || now - createdAt < ttlMs) continue;
    try {
      orderAction(store, order.id, 'cancel', { __now: now }, actor);
      store.audit(actor.subject, '待支付超过' + Math.round(ttlMs / 60000) + '分钟未付款，自动关闭', order.id);
      closed++;
    } catch (error) { recordError(store, 'close-unpaid', order.id, error, now); }
  }
  return closed;
}

export function runAutomations(store, { now = Date.now(), scope = 'all', actor = system, manual = false, groupId } = {}) {
  const summary = { checkedAt: iso(now), draws: 0, cancelled: 0, skipped: 0, errors: [] };
  if (!['all', 'draw', 'group-vouchers'].includes(scope)) fail('任务范围无效', 400);
  // 自动分红已彻底移除：本函数只处理开奖、周期券、超时签收与配送订单期满完成。
  // 超时签收必须排在期满完成之前：同一轮里刚签收的订单要从签收时间重新起算售后期，
  // 顺序反了会拿上一轮的状态判完成。
  if (scope === 'all') summary.autoReceived = autoReceiveDeliveredOrders(store, now, actor);
  if (scope === 'all') summary.completed = completeAfterSaleOrders(store, now, actor);
  // 待支付超时关单必须排在放券巡检之前：关单那一刻就会释放该单冻结的券，
  // 排在后面的话本轮刚放出来的券要等下一个巡检周期才能用上。
  if (scope === 'all') summary.closedUnpaid = closeExpiredUnpaidOrders(store, { now, actor });
  // 僵尸冻结必须在开奖结账**之前**清掉，顺序很重要：同一轮里，
  // 开奖要退本金、发奖励、退推荐即时兑换，全都依赖会员券余额的判断。
  // 排在最后的话，本轮刚放掉的券这轮就用不上，白等一个巡检周期。
  // 会员放弃支付（关掉收银台、预支付单超时）不会经过取消订单接口，冻结只能靠巡检放掉，
  // 否则一张永远不付款的单会长期占住会员的券余额。
  if (scope === 'all') summary.reservationReleases = releaseStaleVoucherHolds(store, { now }).released;
  if (['all', 'draw'].includes(scope)) for (const g of store.all('platformLotteryGroups').filter(g => (!groupId || g.id === groupId) && g.drawPolicy && g.source !== 'synthetic' && ['running', 'success'].includes(g.status) && !store.get('platformDraws', key('draw', g.id)))) {
    try {
      const r = executeDraw(store, g.id, now, actor);
      if (r) {
        summary[r.status === 'cancelled' ? 'cancelled' : 'draws']++;
        // 未中奖/未成团的现金本金已在事务内建好退款单，这里补调渠道原路退回。
        // 放在事务外：网络请求不能进开奖事务，一次超时会把整场开奖回滚。
        // 推送失败停在 refunding，由退款对账逐笔重试，不会漏退。
        for (const refund of r.cashRefunds || []) {
          summary.cashRefundRequests = (summary.cashRefundRequests || 0) + 1;
          pushWechatRefund(store, refund.refundId, actor?.subject || 'group-draw')
            .catch(error => recordError(store, 'refund', refund.refundId, error, now));
        }
      }
    } catch (e) { recordError(store, 'draw', g.id, e, now); summary.errors.push({ type: 'draw', id: g.id, message: e.message }); }
  }
  // 拼团现金「本单活动结束即退」的失败重发：开奖那一刻已经发起过一次，
  // 这里兜网络抖动/渠道临时故障的那些单，失败自动重试到上限，
  // 否则规则写着「结束就退」，实际要人工点「重新发起」才动，等于没做到。
  if (scope === 'all') summary.groupRefundRetries = retryGroupPrincipalRefunds(store, { now, actor }).queued;
  if (['all', 'group-vouchers'].includes(scope)) summary.groupVouchers = runGroupVouchers(store, { now, actor });
  // 待追回的三类：推广奖励、未中奖直推兑换、抽奖奖励冲回。退款那一刻会员券账户可能空了，
  // 之后只要有进账，每轮巡检按「有余多少追多少」结算，详见 voucher-clawback.mjs。
  if (scope === 'all') summary.rewardRecoveries = recoverVoucherClawbacks(store, { actor, now });
  // 特惠套餐直推加速的退款补追：下级退款时推荐人消费券可能已经花光，
  // 之后有余再追，与上一行同一套「有余多少追多少」的语义。
  if (scope === 'all') summary.reportingBoostRecoveries = retryReportingBoostClawbacks(store, { now, actor }).taken;
  // 履约确认后本该发放却没发成功的补发（核销/签收当场发失败才会留到这里）。
  // 必须排在每日自动兑换之前：先把该发的发出去，当天才能一起兑换。
  if (scope === 'all') summary.reportingGrants = grantFulfilledReportingRewards(store, { actor });
  // 权益已发、但加速记录缺失的订单补结算（首次发放那一刻 A 那边异常才会留到这里）。
  // 只补规则生效日之后的订单，不会把历史订单翻出来重算。
  if (scope === 'all') summary.reportingBoosts = backfillReportingBoosts(store, { now, actor }).settled;
  // 算力积分每日自动兑换：每天自动把干放着不动的积分换成能花的抵扣券，
  // 余额为 0 时自动停止（详见 reporting-exchange.mjs）。放在追回之后：
  // 先补追回欠款，再给会员兑换，顺序反了会让欠款更容易沉淀。
  if (scope === 'all') summary.reportingExchanges = runReportingExchanges(store, { now, actor });
  // 特惠套餐旅游券：① 已付款但还没生成权益包的单补生成（支付回调异常时的兜底）；
  // ② 到期未用完的券置为过期并记下作废次数，作为「已收钱未交付」的负债释放。
  if (scope === 'all') summary.packageEntitlements = runPackageEntitlements(store, { now, actor });
  store.setting('platformAutomationStatus', summary);
  return summary;
}

export function reverseDraw(store, id, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const d = requireRow(store, 'platformDraws', id); version(d, input);
    if (d.status !== 'completed') fail('当前开奖记录不能冲回', 409);
    if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 1000) fail('请填写冲回原因');
    // 追不全的差额记在开奖记录上：运营一次操作不会因为某个受益人把券花光而整批回滚。
    const outstanding = [];
    if (isPromotion(d.policy)) outstanding.push(...reversePromotionRewards(store, d, actor, input.reason));
    else for (const r of d.results) if (r.rewardCents) {
      // 同一套追回语义：某人把券花光了也不连累其它受益人（详见 voucher-clawback.mjs）
      const units = centsToUnits(r.rewardCents);
      const res = clawbackTake(store, { memberId: r.user_id, currency: d.currency, serviceId: id, minUnits: 1, type: 'draw', units, note: '开奖奖励冲回：' + input.reason, actor });
      if (res.outstanding > 0) outstanding.push({ userId: r.user_id, currency: d.currency, units, takenUnits: res.taken, outstandingUnits: res.outstanding, kind: '', reason: input.reason, reversedAt: '', recoveredAt: '' });
    }
    for (const r of d.results) { const e = requireRow(store, 'platformLotteryEntries', r.entry_id); store.put('platformLotteryEntries', e.id, { ...e, status: 'reversed' }); }
    const g = requireRow(store, 'platformLotteryGroups', d.group_id);
    store.put('platformLotteryGroups', g.id, { ...g, status: 'reversed' });
    const result = store.put('platformDraws', id, { ...d, status: 'reversed', reversedAt: iso(now), reverseReason: input.reason, reverseBy: actor.subject, reversalOutstanding: outstanding });
    const job = store.get('platformAutomationJobs', key('draw', g.id));
    if (job) store.put('platformAutomationJobs', job.id, { ...job, status: 'reversed', note: outstanding.length ? '奖励已冲回，尚有 ' + outstanding.length + ' 笔待追回（自动补追中）' : '奖励已冲回，原结果保留', lastAt: iso(now) });
    store.audit(actor.subject, '冲回开奖奖励（保留原结果，不重新开奖）', id); return result;
  });
}

export function handleAutomation(store, parts, method, input, actor, ok) {
  if (parts[2] !== 'automation') return false;
  const action = parts[3];
  if (method === 'GET' && action === 'status') { ok({ last: store.setting('platformAutomationStatus'), intervalSeconds: 30, jobs: store.all('platformAutomationJobs').slice(0, 100), note: '服务运行时每30秒检查；重启补扫；北京时间。含开奖、周期券、待支付超时关单与僵尸冻结清理；真实支付/打款未接入。' }); return true; }
  if (method === 'POST' && action === 'run') {
    if (!['all', 'draw'].includes(input.scope) || typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(input.requestId) || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 1000) fail('请填写任务范围、操作编号和执行原因');
    const id = input.requestId, digest = hash({ scope: input.scope, reason: input.reason }), old = store.get('platformAutomationRequests', id);
    if (old) { if (old.digest !== digest) fail('操作编号已用于其他请求', 409); ok(old.result); return true; }
    const result = runAutomations(store, { scope: input.scope, actor, manual: true });
    store.put('platformAutomationRequests', id, { digest, result }); store.audit(actor.subject, '手工触发自动任务检查', input.reason); ok(result); return true;
  }
  if (method === 'POST' && action === 'draws' && parts[4] && parts[5] === 'reverse') { ok(reverseDraw(store, parts[4], input, actor)); return true; }
  fail('自动任务接口不存在', 404);
}
