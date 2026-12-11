import { randomInt, createHash } from 'node:crypto';
import { fail, wechatOutRefundNo } from './domain.mjs';
import { accounts, postAccountExact } from './platform-accounts.mjs';
import { clawbackTake } from './voucher-clawback.mjs';
import { releaseStaleVoucherHolds, spendableUnits, consumeVouchers } from './voucher-reservation.mjs';
import { spendableUnitsFor } from './voucher-buckets.mjs';
import { accountUnits, accountScale } from './account-amount.mjs';
import { isPromotion, isCurrentPromotion, isCashPromotion, isActivePromotion, promotionPrincipals, promotionPayment, validPromotionPayment, promotionLoserCredits, promotionPoints, leaderCredits } from './group-promotion.mjs';
import { wholeCentUnits } from './consumption-rules.mjs';
import { isSpecialPackageItem } from './special-package.mjs';
import { preflightDirectLoserExchanges, settleDirectLoserExchanges, reverseDirectLoserExchanges } from './group-referral-exchange.mjs';

export function payPromotionOrder(store, groupId, orderId, actor, input = {}, now = Date.now()) {
  return store.transaction(() => {
    const group = store.get('platformLotteryGroups', groupId), order = store.order(orderId);
    if (!group || group.source === 'synthetic' || !order || actor.subject !== order.memberId) fail('订单或拼团不存在', 404);
    if (order.items.some(i => isSpecialPackageItem(i))) fail('特惠套餐须100%现金支付，不能使用拼团双账户付款', 409);
    if (order.promotionPayment) { if (order.promotionPayment.groupId !== groupId) fail('订单已用于其他团', 409); return order; }
    const p = group.drawPolicy, member = store.get('members', actor.subject), activity = store.get('platformLotteries', group.activity_id);
    // v4 的现金必须由支付渠道实收：这条入口只做账户扣款，放它进来就等于「没收到钱也能进团」。
    if (isCashPromotion(p)) fail('抵扣券＋现金的拼团请通过在线支付完成付款', 409);
    if (isCurrentPromotion(p) && (store.all('platformLotteryEntries').some(e => e.group_id === groupId && e.user_id === actor.subject) || store.orders(actor.subject).some(o => o.id !== order.id && o.promotionPayment?.groupId === groupId && !o.promotionPayment.principalReturned))) fail('您已参加此团，不能重复参加', 409);
    if (!isPromotion(p) || p.configurationMissing.length || group.status !== 'running' || group.join_num >= 10 || now < Date.parse(p.startsAt) || now >= Math.min(Date.parse(p.endsAt), Date.parse(group.expiresAt)) || group.session && now < Date.parse(group.session.startsAt)) fail('促销拼团尚未开放或已结束', 409);
    if (activity?.state !== 'normal' || store.get('platformShops', group.shop_id)?.status !== 'normal' || group.slot_id && store.get('platformTimeSlots', group.slot_id)?.status !== 'normal' || group.period_id && store.get('platformPeriods', group.period_id)?.status !== 'normal' || !member || member.status !== 'normal' || member.tenantId !== store.get('platformShops', group.shop_id)?.tenantId) fail('活动、店铺或会员不可用', 409);
    if (order.source === 'synthetic' || order.state !== 'unpaid' || order.shopId !== group.shop_id || order.items.length !== 1 || order.items[0].productId !== group.goods_id || order.items[0].quantity !== 1 || order.freightCents || order.totalCents !== group.promotionPriceCents) fail('请使用本人该团档位的单件免运费待付款订单', 409);
    if (order.promotionGroupId && order.promotionGroupId !== groupId) fail('订单属于其他拼团', 409);
    if (input.updatedAt && input.updatedAt !== order.updatedAt) fail('订单已更新，请刷新后重试', 409);
    if (store.orders().filter(o => o.promotionPayment?.groupId === groupId && o.state === 'group_pending').length >= 10) fail('本团付款名额已满', 409);
    const payment = promotionPayment(order.totalCents, p);
    // 券可能被一张早就放弃支付的预下单冻着（会员点了收银台的返回商户就再没回来）。
    // 那种冻结按规则早该失效了，付款前先清一次，别让「看着有钱却付不了」耽误人家参团。
    releaseStaleVoucherHolds(store, { now });
    for (const [currency, units] of promotionPrincipals(payment)) postAccountExact(store, actor.subject, currency, -units, 'group-payment', order.id, isCurrentPromotion(p) ? '拼团40%抵扣券＋60%消费券支付' : '历史拼团40%抵扣券＋60%余额支付', { ...actor, postingAt: new Date(now).toISOString() });
    const inviter = member.inviterId && store.get('members', member.inviterId);
    if (inviter && (inviter.id === member.id || inviter.tenantId !== member.tenantId || inviter.status !== 'normal')) fail('直接推荐人不可用或归属错误', 409);
    const result = store.saveOrder({ ...order, state: 'group_pending', paymentAt: new Date(now).toISOString(), promotionPayment: { ...payment, groupId, policy: p, inviterId: inviter?.id || '', principalReturned: false }, orderType: 'group-promotion' });
    store.audit(actor.subject, '拼团双账户支付', order.id); return result;
  });
}

/**
 * 抵扣券＋现金拼团（v4）：预下单前的资格校验。
 *
 * 与 payPromotionOrder 的校验同源，但只在 v4 上生效——v3 的历史团仍走账户付款，
 * 规则一条都不改，避免「存量团忽然不能付」。
 */
export function assertPromotionCashPayable(store, group, order, memberId, now = Date.now()) {
  const p = group?.drawPolicy;
  if (!isCashPromotion(p)) fail('该拼团不是抵扣券＋现金规则', 409);
  const member = store.get('members', memberId), activity = store.get('platformLotteries', group.activity_id);
  if (store.all('platformLotteryEntries').some(e => e.group_id === group.id && e.user_id === memberId) ||
    store.orders(memberId).some(o => o.id !== order.id && o.promotionPayment?.groupId === group.id && !o.promotionPayment.principalReturned)) fail('您已参加此团，不能重复参加', 409);
  if (p.configurationMissing.length || group.status !== 'running' || group.join_num >= 10 || now < Date.parse(p.startsAt) || now >= Math.min(Date.parse(p.endsAt), Date.parse(group.expiresAt)) || group.session && now < Date.parse(group.session.startsAt)) fail('促销拼团尚未开放或已结束', 409);
  if (activity?.state !== 'normal' || store.get('platformShops', group.shop_id)?.status !== 'normal' ||
    group.slot_id && store.get('platformTimeSlots', group.slot_id)?.status !== 'normal' ||
    group.period_id && store.get('platformPeriods', group.period_id)?.status !== 'normal' ||
    !member || member.status !== 'normal' || member.tenantId !== store.get('platformShops', group.shop_id)?.tenantId) fail('活动、店铺或会员不可用', 409);
  if (order.source === 'synthetic' || order.state !== 'unpaid' || order.shopId !== group.shop_id ||
    order.items.length !== 1 || order.items[0].productId !== group.goods_id || order.items[0].quantity !== 1 ||
    order.freightCents || order.totalCents !== group.promotionPriceCents) fail('请使用本人该团档位的单件免运费待付款订单', 409);
  if (order.promotionGroupId && order.promotionGroupId !== group.id) fail('订单属于其他拼团', 409);
  if (store.orders().filter(o => o.promotionPayment?.groupId === group.id && o.state === 'group_pending').length >= 10) fail('本团付款名额已满', 409);
  return member;
}

/**
 * 抵扣券＋现金拼团：渠道确认收到现金后的入团结账。
 *
 * 与商城混合支付同一套不变量：
 *   ① 渠道实收必须等于应付现金（逐分比对）；
 *   ② 券在**钱到账之后**才扣，扣不动的部分记 shortfall 留痕——
 *      钱已经收了，团必须能进，不能让会员「付了钱却参不了团」；
 *   ③ 幂等靠 paymentAt/promotionPayment，渠道重发回调不会重复扣券、重复入团。
 *
 * 返回本次实扣明细，供回调写流水与审计。
 */
export function applyPromotionCashPayment(store, orderInput, trade = {}) {
  return store.transaction(() => {
    const order = store.order(typeof orderInput === 'string' ? orderInput : orderInput?.id || '');
    if (!order) fail('订单不存在', 404);
    const group = store.get('platformLotteryGroups', order.promotionGroupId);
    if (!group) fail('拼团不存在', 404);
    const policy = group.drawPolicy;
    if (!isCashPromotion(policy)) fail('该拼团不是抵扣券＋现金规则', 409);
    if (order.promotionPayment?.groupId === group.id) return { duplicate: true, cashCents: Number(order.promotionPayment.cashCents || 0), electronicUnits: Number(order.promotionPayment.electronicUnits || 0) };
    if (order.state !== 'unpaid') fail('订单已不是待支付状态，无法入团', 409);

    const payment = promotionPayment(order.totalCents, policy);
    const paidCents = Number(trade.amountCents);
    if (!Number.isSafeInteger(paidCents) || paidCents !== payment.cashCents) fail('在线支付金额与拼团应付现金不一致', 409);

    const member = store.get('members', order.memberId);
    if (!member || member.status !== 'normal') fail('会员不可用', 409);
    const at = trade.paidAt || new Date().toISOString();
    const actor = { role: 'admin', subject: 'wechat-pay-callback', postingAt: at };

    // 抵扣券按可动用余额扣（含本单已冻结的部分）；不足记 shortfall，不阻断入团
    const wantUnits = payment.electronicUnits;
    const spendable = wholeCentUnits(spendableUnitsFor(store, order.memberId, 'group', order.id));
    const usedUnits = Math.min(wantUnits, spendable);
    if (usedUnits) postAccountExact(store, order.memberId, 'currency_cny', -usedUnits, 'group-payment', order.id, '拼团40%抵扣券＋60%现金支付（现金已到账）', actor, order.id, { area: 'group' });

    const inviter = member.inviterId && store.get('members', member.inviterId);
    const record = {
      ...payment,
      // 应付券额保持原值，保证 validPromotionPayment 的「券＋现金＝总额」恒等式永远成立；
      // 实扣与缺口单独记，退款只退实扣的部分。
      electronicUsed: usedUnits,
      electronicShortfall: wantUnits - usedUnits,
      groupId: group.id, policy, inviterId: inviter?.id || '', principalReturned: false,
      cashTransactionId: String(trade.transactionId || ''), cashPaidAt: at,
      cashChannel: String(trade.channel || 'wechat-pay'), cashRefunded: false
    };
    store.saveOrder({
      ...order,
      state: 'group_pending',
      paymentAt: at,
      orderType: 'group-promotion',
      paymentMethod: 'electronic-cash',
      promotionPayment: record,
      wechatPayment: { transactionId: record.cashTransactionId, amountCents: paidCents, paidAt: at, openid: String(trade.openid || ''), source: 'wechat-pay', channel: record.cashChannel, tradeState: 'SUCCESS' },
      wechatPayState: 'paid'
    });
    // 预留转已消费，不再占用可动用余额；缺额必须留痕，否则「券没扣够」没人知道
    consumeVouchers(store, order.id);
    // 实收流水：渠道只经手现金，券抵扣部分单独记，月底对渠道账单时金额能对上
    store.put('ledger', store.id('ledger-'), {
      name: record.cashChannel === 'suixingpay' ? '随行付实收' : '渠道实收',
      orderId: order.id, amount: (paidCents / 100).toFixed(2), type: 'goods',
      note: '拼团40%抵扣券＋60%现金，在线支付交易单号 ' + record.cashTransactionId + '（抵扣券部分不走渠道）',
      paymentMethod: 'wechat', paymentSource: 'wechat-pay', channel: record.cashChannel,
      cashCents: paidCents, electronicCents: Math.round(usedUnits / 100), voucherCents: 0
    });
    if (record.electronicShortfall) store.audit(actor.subject, '拼团抵扣券扣减不足，需人工跟进：应付 ' + (wantUnits / 10000).toFixed(2) + ' 券、实扣 ' + (usedUnits / 10000).toFixed(2) + ' 券', order.id);
    if (record.cashChannel === 'suixingpay') store.audit(actor.subject, '拼团现金实收（随行付）', order.id);
    return { cashCents: paidCents, electronicUnits: usedUnits, electronicShortfall: record.electronicShortfall };
  });
}


function restock(store, order) {
  if (order.promotionRestocked) return;
  for (const item of order.items) {
    const product = store.get('products', item.productId, true);
    if (!product) fail('商品库存记录不存在', 409);
    if (item.skuId) { const sku = product.skus.find(s => s.id === item.skuId); if (!sku) fail('规格库存记录不存在', 409); sku.stock += item.quantity; }
    product.stock += item.quantity; store.put('products', product.id, product);
  }
  order.promotionRestocked = true;
}
// kind 记录奖励来源（winner 中奖积分 / leader 团长激励 / loser 未中奖奖励 / referral 推荐奖励），
// 随 rewardPostings 一起保存，冲回时按同一来源反记账，保证「消费积分流转」能按中奖/团长拆分核对。
function credit(store, postings, userId, currency, units, type, drawId, memo, actor, kind) {
  if (!units) return;
  postAccountExact(store, userId, currency, units, type, drawId, memo, actor); postings.push({ userId, currency, units, kind });
}
/**
 * 本金退回的账户部分。
 *
 * v4 只退**实际扣掉**的抵扣券（预下单冻结时满额，回调时若因并发被别的单花掉一部分，
 * 退按实扣才不会凭空多给会员券）；现金部分不进账户，另行建原路退款单。
 */
function principalEntries(pay) {
  if (!isCashPromotion(pay)) return promotionPrincipals(pay);
  const used = Number.isSafeInteger(pay.electronicUsed) ? pay.electronicUsed : pay.electronicUnits;
  return used ? [['currency_cny', used]] : [];
}
/**
 * 未中奖 / 未成团：现金本金建原路退款单。
 *
 * 只建单（本地留痕），真正的渠道调用在事务外做——网络请求不能包在开奖事务里，
 * 否则一次超时会让整场开奖回滚。退款单停在 refunding 由退款对账继续重试，不会漏退。
 */
/**
 * 拼团现金本金该退哪个渠道：钱是从哪个渠道收的就退哪个。
 * 现金版收款只开随行付（用户确认「走随行付，不用微信现金」），所以新单默认退随行付；
 * 只有改版前真的被微信直连收过的遗留单才退微信——那笔钱只在微信侧，退随行付必然失败。
 */
export function principalCashRefundChannel(store, order) {
  const trade = store.get('suixingpayTrades', String(order?.wechatOutTradeNo || order?.payTradeNo || order?.id || ''));
  if (trade) return 'suixingpay';
  if (order?.cashChannel === 'wechat-direct') return 'wechat';
  return 'suixingpay';
}
function queuePrincipalCashRefund(store, order, pay, drawId, reason) {
  const cashCents = Math.max(0, Number(pay.cashCents || 0) - Number(pay.cashRefundedCents || 0));
  if (!cashCents) return '';
  const refundId = store.id('refund-');
  const at = new Date().toISOString();
  const channel = principalCashRefundChannel(store, order);
  store.put('refunds', refundId, {
    name: order.id, orderId: order.id, memberId: order.memberId, type: 'group-principal',
    amount: (cashCents / 100).toFixed(2), refundCents: cashCents, wechatRefundCents: cashCents, wechatCashCents: cashCents,
    scope: 'full', items: [], reason: reason + '（本单活动结束即发起）',
    status: 'refunding', refundMode: channel, cashChannel: channel === 'suixingpay' ? 'suixingpay' : 'wechat-direct',
    // 退款时点是规则的一部分：本团一结束（满团开奖 / 到期未成团）当场发起，
    // 不等确认收货、不设冷静期。记下来是给对账和后台看「这笔该不该现在就退」。
    refundTiming: 'on-group-end', immediate: true,
    outRefundNo: wechatOutRefundNo({ id: refundId }),
    refundRequestedAt: at, refundAttempts: 0, refundError: '',
    source: 'group-draw', drawId, transactionId: String(pay.cashTransactionId || '')
  });
  return refundId;
}
export function settlePromotionDraw(store, group, candidates, drawId, actor, now, full) {
  // executeDraw owns the transaction. Principal refunds are recorded separately
  // from rewards: reversing rewards must not confiscate the refunded principal.
  actor = { ...actor, postingAt: new Date(now).toISOString() };
  const p = group.drawPolicy, payments = candidates.map(c => {
    const o = store.order(c.order_id), pay = o?.promotionPayment;
    if (!pay || pay.groupId !== group.id || o.state !== 'group_pending' || pay.principalReturned) fail('参与订单没有本团双账户付款', 409);
    // 按 model 逐字比对：旧写法用 isCurrentPromotion 判，v3/v4 都会得到 false，
    // 会把「用消费券付的 v3 单」混进 v4 团里一起算，金额直接错。
    validPromotionPayment(pay); if (pay.model !== p.model) fail('付款与拼团规则版本不一致', 409); return { c, o, pay };
  });
  const leader = store.get('members', group.leader_id);
  if (full && (!leader || leader.status !== 'normal')) fail('团长账户不可用', 409);
  const rewards = [], refunds = [], possible = new Map(), cashRefunds = [];
  const reserve = (userId, currency, units) => { const key = userId + '/' + currency; possible.set(key, (possible.get(key) || 0) + units); };
  // 团长激励的基数随规则版本走：v4 是「团商品单笔售价」的 5%，v3 是「全团消费券合计」的 6%。
  const totalCashCents = payments.reduce((n, { pay }) => n + Number(pay.cashCents || 0), 0);
  const unitPriceCents = Math.round(Number(group.promotionPriceCents || (payments[0]?.pay.totalUnits || 0) / 100));
  for (const { c, pay } of payments) {
    if (full) {
      for (const r of promotionLoserCredits(pay)) reserve(c.user_id, r.currency, r.units);
      reserve(c.user_id, 'currency_lmt', promotionPoints(pay, p.pointsBasis).units);
      // 旧式推荐奖励（抵扣券/余额各 10%）已移除：余额停用后发放不出来，
      // 抵扣券部分也不再作为推荐权益发放，推荐权益只保留「未中奖直推即时兑换」。
    } else for (const [currency, units] of principalEntries(pay)) reserve(c.user_id, currency, units);
  }
  if (full) for (const r of leaderCredits(p, payments.reduce((n, { pay }) => n + pay.consumptionUnits, 0), payments.reduce((n, { pay }) => n + pay.totalUnits, 0), totalCashCents, unitPriceCents)) reserve(group.leader_id, r.currency, r.units);
  if (full) preflightDirectLoserExchanges(store,group,payments,id=>possible.get(id+'/currency_lmt')||0,reserve);
  // Preflight all possible recipients before choosing a winner, avoiding rerolls
  // caused by one particular winner's account limit or invalid beneficiary.
  for (const [key, delta] of possible) { const [userId, currency] = key.split('/'); if (accountUnits(store.get('members', userId)?.[accounts[currency][0]] || 0) + delta > 1000000000000) fail('候选会员或激励账户金额超限', 409); }
  const selected = full ? randomInt(0, payments.length) : -1;
  const results = payments.map(({ c, o, pay }, index) => {
    const won = index === selected, credits = full && !won ? promotionLoserCredits(pay) : [];
    if (!won) {
      const principal = principalEntries(pay);
      for (const [currency, units] of principal) credit(store, refunds, c.user_id, currency, units, 'group-principal', drawId, isCashPromotion(pay) ? '拼团40%抵扣券本金原账户退回' : '拼团本金原账户退回', actor);
      // 现金本金原路退回：建单在事务内、调渠道在事务外
      const cashRefundId = queuePrincipalCashRefund(store, o, pay, drawId, full ? '拼团未中奖，现金本金原路退回' : '拼团到期未成团，现金本金原路退回');
      if (cashRefundId) { pay.cashRefundId = cashRefundId; pay.cashRefundedCents = Number(pay.cashCents || 0); cashRefunds.push({ refundId: cashRefundId, orderId: o.id, cashCents: Number(pay.cashCents || 0) }); }
      for (const r of credits) credit(store, rewards, c.user_id, r.currency, r.rewardUnits, 'draw', drawId, isCashPromotion(pay) ? '未中奖本单1%消费券奖励' : '未中奖原支付账户1%奖励', actor, 'loser');
      pay.principalReturned = true; restock(store, o); o.state = full ? 'group_lost' : 'cancelled';
    } else {
      const points = promotionPoints(pay, p.pointsBasis);
      credit(store, rewards, c.user_id, points.currency, points.units, 'draw', drawId, isCashPromotion(pay) ? '中奖现金支付部分3倍消费积分，参与平台消费券分配' : isCurrentPromotion(pay) ? '中奖消费券部分3倍消费积分，参与平台消费券分配' : '历史中奖3倍积分，旧兑换计划', actor, 'winner');
      o.state = 'shipping'; o.promotionWon = true;
      const planId = 'redemption-' + createHash('sha256').update(drawId).digest('hex');
      if (!isActivePromotion(pay)) store.put('promotionRedemptions', planId, { memberId: c.user_id, drawId, orderId: o.id, totalUnits: points.units, redeemedUnits: 0, scale: accountScale, status: store.setting('groupVoucherRule')?.enabled ? 'stopped' : 'pending-configuration', targetCurrency: 'currency_cny', source: 'local' });
    }
    o.promotionPayment = pay; o.promotionDrawId = drawId; store.saveOrder(o);
    const result = { ...c, win: won ? 'yes' : 'no', principal: !won ? principalEntries(pay).map(([currency, units]) => ({ currency, units })) : [], cashRefundCents: !won ? Number(pay.cashCents || 0) : 0, credits: credits.map(r => ({ currency: r.currency, units: r.rewardUnits })), points: won ? promotionPoints(pay, p.pointsBasis) : null, goods: won, rewardCents: 0 };
    return result;
  });
  // 团长激励单独登记为 draw-leader，与中奖积分（draw）区分，便于报表按来源拆分核对。
  if (full) for (const r of leaderCredits(p, payments.reduce((n, { pay }) => n + pay.consumptionUnits, 0), payments.reduce((n, { pay }) => n + pay.totalUnits, 0), totalCashCents, unitPriceCents)) credit(store, rewards, group.leader_id, r.currency, r.units, 'draw-leader', drawId, isCashPromotion(p) ? '按团商品单笔售价5%团长券激励（消费券+抵扣券）' : '按全团消费券支付部分6%团长消费积分激励', actor, 'leader');
  const referralExchanges=full?settleDirectLoserExchanges(store,group,results,payments,drawId,actor,now):[];
  for(const result of results){const e=store.get('platformLotteryEntries',result.entry_id);if(e)store.put('platformLotteryEntries',e.id,{...e,win:result.win,status:full?'completed':'cancelled',draw_id:drawId,reward:0,promotionResult:result});}
  return { group_id: group.id, activity_id: group.activity_id, shop_id: group.shop_id, policy: p, candidates, results, winners: results.filter(r => r.win === 'yes').map(r => r.entry_id), rewardPostings: rewards, principalPostings: refunds, cashRefunds, funding: [], amount: 0,
    referralExchanges,
    rewardAmounts: Object.fromEntries([...new Set(rewards.map(r => r.currency))].map(currency => [currency, rewards.filter(r => r.currency === currency).reduce((n, r) => n + r.units, 0) / accountScale])),
    status: full ? 'completed' : 'cancelled', executedAt: new Date(now).toISOString(), source: 'local', algorithm: 'crypto.randomInt / uniform-single-winner', commitment: createHash('sha256').update(JSON.stringify({ policy: p, candidates })).digest('hex') };
}
/**
 * 拼团抽奖奖励的整体冲回。
 *
 * 以前这里只要有一个受益人把券花光，`postAccountExact` 抛出资产不足，
 * 整场抽奖的冲回（连同其它所有人的）一起回滚，运营一次量都推进不了。
 * 现在改成「追多少记多少」：追不全的返回到 `reversalOutstanding`，
 * 由调用方落进开奖记录，交给统一的自动补追（voucher-clawback.mjs）续追。
 *
 * @returns {Array} 追回缺口清单，供 platformDraws.reversalOutstanding 记录
 */
export function reversePromotionRewards(store, draw, actor, reason) {
  if (isCurrentPromotion(draw.policy) && store.all('groupVoucherDays').some(d => d.drawIds?.includes(draw.id))) fail('已纳入消费券统计的开奖不能直接冲回', 409);
  reverseDirectLoserExchanges(store,draw,actor,reason);
  const outstanding=[];
  for (const r of draw.rewardPostings) {
    const res=clawbackTake(store,{
      memberId:r.userId,currency:r.currency,serviceId:draw.id,minUnits:1,
      type:r.kind==='leader'?'draw-leader':'draw',units:r.units,
      note:'促销奖励冲回：'+reason,actor
    });
    if(res.outstanding>0)outstanding.push(clawbackRow(r,res,reason));
  }
  for (const plan of store.all('promotionRedemptions').filter(r => r.drawId === draw.id)) {
    if (plan.redeemedUnits) fail('兑换已执行，请先冲回对应兑换记录', 409);
    store.put('promotionRedemptions', plan.id, { ...plan, status: 'reversed' });
  }
  return outstanding;
}
/** 待追回条目：记谁差多少、哪种券，供后续自动补追逐笔勾销 */
export function clawbackRow(posting,res,reason) {
  return { userId:posting.userId,currency:posting.currency,units:posting.units,takenUnits:res.taken,outstandingUnits:res.outstanding,kind:posting.kind||'',reason:String(reason||''),reversedAt:'',recoveredAt:'' };
}
export function refundPromotionPrincipal(store, order, actor) {
  const pay = order.promotionPayment;
  if (isActivePromotion(pay) && order.promotionWon) fail('中奖商品不能申请退回', 409);
  if (!pay || pay.principalReturned) fail('拼团本金已退回或缺少付款记录', 409);
  // v4 的现金部分由售后退款走渠道原路退回（applyRefundSettlement 认 order.wechatPayment），
  // 这里只把抵扣券退回账户——同一笔钱不能既退渠道又退账户。
  for (const [currency, units] of principalEntries(pay)) postAccountExact(store, order.memberId, currency, units, 'group-principal', order.id, isCashPromotion(pay) ? '拼团抵扣券本金原账户退回' : '7天无理由退货本金原账户退回', actor, order.id, currency === 'currency_cny' ? { buckets: { barter: 0, general: units } } : {});
  order.promotionPayment = { ...pay, principalReturned: true };
}
