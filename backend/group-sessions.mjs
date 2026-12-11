import { fail } from './domain.mjs';
import { isPromotion, isActivePromotion } from './group-promotion.mjs';

// Consumer surfaces are restricted to reviewed Figma products.
export const groupProductIds = ['group-toothbrush'];
export const beijingDate = now => new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

export function dailySession(store, now = Date.now()) {
  const date = beijingDate(now);
  const sessions = store.all('platformTimeSlots').filter(s => s.status === 'normal').map(s => ({
    slotId: s.id, name: s.name, date, timeZone: 'Asia/Shanghai', sort: s.sort || 0,
    startsAt: new Date(date + 'T' + s.start_time + ':00+08:00').toISOString(),
    endsAt: new Date(date + 'T' + s.end_time + ':00+08:00').toISOString()
  })).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) || a.sort - b.sort || a.slotId.localeCompare(b.slotId));
  const session = sessions.find(s => now < Date.parse(s.endsAt)) || sessions.at(-1);
  if (!session) return null;
  return { ...session, state: now < Date.parse(session.startsAt) ? 'upcoming' : now < Date.parse(session.endsAt) ? 'running' : 'ended' };
}

export function snapshotSession(store, group, old, now = Date.now()) {
  if (old?.drawPolicy) {
    if (['slot_id', 'session_date', 'period_id'].some(k => (group[k] || '') !== (old[k] || ''))) fail('团场次和期数已冻结，不能修改', 409);
    group.session = old.session;
    return;
  }
  if (!group.slot_id && isActivePromotion(group.drawPolicy)) {
    const session = dailySession(store, now);
    if (!session) fail('请先在后台启用每日拼团时间', 409);
    if (session.state === 'ended') fail('今日拼团时间已结束，请在下个开放时段开团', 409);
    group.slot_id = session.slotId;
    group.session_date = session.date;
  }
  if (group.period_id && store.get('platformPeriods', group.period_id)?.status !== 'normal') fail('请选择启用的期数', 409);
  if (!group.slot_id) {
    if (group.session_date) fail('填写场次日期时须选择每日拼团时间');
    return;
  }
  const slot = store.get('platformTimeSlots', group.slot_id);
  if (!slot || slot.status !== 'normal') fail('请选择启用的每日拼团时间', 409);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(group.session_date || '')) fail('场次日期须为 YYYY-MM-DD');
  const startsAt = Date.parse(group.session_date + 'T' + slot.start_time + ':00+08:00');
  const endsAt = Date.parse(group.session_date + 'T' + slot.end_time + ':00+08:00');
  if (!Number.isFinite(startsAt) || beijingDate(startsAt) !== group.session_date || endsAt <= startsAt) fail('场次日期或时间无效');
  if (endsAt <= now) fail('不能创建已经结束的场次', 409);
  group.session = { name: slot.name, startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString(), date: group.session_date, timeZone: 'Asia/Shanghai' };
  group.expiresAt = group.session.endsAt;
}

export function sessionEnabled(store, group) {
  return (!group.slot_id || store.get('platformTimeSlots', group.slot_id)?.status === 'normal') && (!group.period_id || store.get('platformPeriods', group.period_id)?.status === 'normal');
}

export function joinWindow(store, group, now = Date.now()) {
  const activity = store.get('platformLotteries', group.activity_id), product = store.get('products', group.goods_id);
  return Boolean(group.drawPolicy && group.source !== 'synthetic' && group.status === 'running' && group.join_num < group.need_num &&
    (!isPromotion(group.drawPolicy) || now >= Date.parse(group.drawPolicy.startsAt) && now < Date.parse(group.drawPolicy.endsAt) && !group.drawPolicy.configurationMissing.length) &&
    now < Date.parse(group.expiresAt) && (!group.session || now >= Date.parse(group.session.startsAt)) && sessionEnabled(store, group) &&
    activity?.state === 'normal' && store.get('platformShops', group.shop_id)?.status === 'normal' && product?.status === 'normal');
}

export function entryOrderEligible(store, group, order, memberId, entryId) {
  return Boolean(order && order.memberId === memberId && order.source !== 'synthetic' && order.shopId === group.shop_id &&
    (isPromotion(group.drawPolicy) ? order.promotionPayment?.groupId === group.id && order.state === 'group_pending' : !order.promotionPayment) &&
    !['unpaid', 'cancelled', 'refunded'].includes(order.state) && order.items.some(i => i.productId === group.goods_id) &&
    !store.all('refunds').some(r => r.orderId === order.id && ['pending', 'refunding'].includes(r.status)) &&
    !store.all('platformLotteryEntries').some(e => e.id !== entryId && e.order_no === order.id && store.get('platformLotteryGroups', e.group_id)?.drawPolicy));
}

export function ensureGroupProduct(store) {
  if (store.get('products', 'group-toothbrush', true)) return;
  store.put('products', 'group-toothbrush', { name: '牙刷', category: '牙刷', categoryId: '', brand: '海八鲜', subtitle: '', image: '/assets/group-toothbrush.png', memberPrice: '99.00', retailPrice: '99.00', deduction: '39.6', purchasePrice: 0, settlementPrice: 0, stock: 100, weight: 0, skus: [], placement: 'catalog', categories: ['group'], shopId: 'local-main', freightId: 'default', status: 'hidden', source: 'figma-reference', description: 'Figma 参考商品，待商家确认资料后上架。抵扣额仅展示，订单按会员价计价。' });
}
