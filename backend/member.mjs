import { createHash } from 'node:crypto';
import { memberGroupVouchers } from './group-vouchers.mjs';
import { fail } from './domain.mjs';
import { cleanForm, cleanDetails, formKinds } from './member-forms.mjs';
import { accounts } from './platform-accounts.mjs';
import { createFinance, handleManagement, createMemberPromotionGroup } from './platform-management.mjs';
import { groupProductIds, joinWindow, entryOrderEligible, sessionEnabled, dailySession } from './group-sessions.mjs';
import { runAutomations } from './platform-automation.mjs';
import { isPromotion, isCurrentPromotion, isCashPromotion, isActivePromotion, promotionPayment, leaderEligibility } from './group-promotion.mjs';
import { payPromotionOrder } from './group-promotion-payments.mjs';
import { accountScale, accountUnits, formatAccount } from './account-amount.mjs';
import { heldUnits, reservationKind } from './voucher-reservation.mjs';
import { activityNotice } from './activity-notice.mjs';
import { reportingCurrency, formatReportingPoints } from './reporting-points.mjs';
import { customerRelations } from './member-relations.mjs';
import { customerPerformance } from './customer-performance.mjs';
import { memberSpending } from './member-spending.mjs';
import { quoteConsumption, createConsumptionOrder, consumptionCashier, payConsumptionOrder } from './consumption-checkout.mjs';
import { subscriptionCertificateDetails } from './subscription-certificate.mjs';
import { groupOpeningQuota } from './group-opening-limit.mjs';
import { memberTypeOf, memberTypeLabels, isMerchantMember, merchantBadge, channelLabel } from './member-types.mjs';
import { memberGateView } from './member-gate.mjs';
import { guestPurchaseAllowed } from './consumer-access.mjs';
import { bucketView } from './voucher-buckets.mjs';

const pick = (row, keys) => Object.fromEntries(keys.map(k => [k, row[k] ?? '']));
const text = (value, label, max = 1000) => { if (typeof value !== 'string' || !value.trim() || value.length > max) fail('请正确填写' + label); return value.trim(); };
const own = (store, kind, id, memberId) => { const r = store.get(kind, id); if (!r || r.memberId !== memberId) fail('记录不存在', 404); return r; };
const revision = (row, input) => { if (input.version !== row.version) fail('资料已更新，请刷新后重试', 409); };
const scopedId = (memberId, value) => { text(value, '提交编号', 70); if (!/^[a-zA-Z0-9_-]{8,70}$/.test(value)) fail('提交编号无效'); return createHash('sha256').update(memberId).digest('hex').slice(0, 16) + '-' + value; };
const normal = (store, kind) => store.all(kind).filter(r => r.status === 'normal');
// 明细页的日期筛选统一按「北京时间自然日」：from/to 均为 YYYY-MM-DD、闭区间，单日即 from === to。
// 账本行存的是 UTC 时间串，直接比字符串会把北京时间凌晨 0–8 点的记录错归到前一天。
const dayRange = params => {
  const read = name => {
    const value = String(params.get(name) || '').trim();
    if (!value) return '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value))) fail('日期格式不正确，请重新选择');
    return value;
  };
  const from = read('from'), to = read('to');
  if (from && to && from > to) fail('开始日期不能晚于结束日期');
  return { from, to };
};
const beijingDay = value => {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? new Date(time + 8 * 3600 * 1000).toISOString().slice(0, 10) : '';
};
// 时间无法解析的历史行在筛选时直接排除：宁可少一条，也不要把它错归到某一天。
const inDayRange = (value, { from, to }) => {
  if (!from && !to) return true;
  const day = beijingDay(value);
  return Boolean(day) && (!from || day >= from) && (!to || day <= to);
};
const dayRangeLabel = ({ from, to }) => !from && !to ? '全部时间' : from && to ? (from === to ? from : from + ' 至 ' + to) : from ? from + ' 起' : '至 ' + to;
const moneySum = rows => Number(rows.reduce((sum, row) => sum + Number(row.money || 0), 0).toFixed(4));
const groupView = (store, group, memberId) => {
  const a = store.get('platformLotteries', group.activity_id), p = store.get('products', group.goods_id);
  const groupEntries = store.all('platformLotteryEntries').filter(e => e.group_id === group.id), entries = groupEntries.filter(e => e.user_id === memberId);
  const draw = group.draw_id && store.get('platformDraws', group.draw_id);
  if (isPromotion(group.drawPolicy)) for (const r of draw?.results || []) if (r.user_id === memberId && store.order(r.order_id)?.memberId === memberId && !entries.some(e => e.order_no === r.order_id)) entries.push({ id: r.order_id, order_no: r.order_id, win: r.win, status: draw.status, promotionResult: r });
  const entry = entries[0];
  // 现金退款进度：文案对会员承诺「本单活动结束即退回随行付原账户」，
  // 页面就得知道钱退到哪一步了——否则会出现「页面说已退回、实际还卡在 refunding」的谎报。
  const cashOrderIds = entries.filter(e => Number(e.promotionResult?.cashRefundCents) > 0).map(e => e.order_no);
  const principalRefunds = cashOrderIds.length ? store.all('refunds').filter(r => r.type === 'group-principal' && cashOrderIds.includes(r.orderId)) : [];
  const withRefund = result => {
    if (!result) return null;
    if (!(Number(result.cashRefundCents) > 0)) return result;
    const row = principalRefunds.find(r => r.orderId === result.order_id);
    return { ...result, cashRefundStatus: row?.status || 'pending', cashRefundChannel: row?.refundMode || 'suixingpay' };
  };
  // 支付拆分由后端算给前端：券 40% / 现金 60% 的碎分归属（余数归券）只有一处口径，
  // 前端自己乘系数会出现「界面 59.40、实际收 59.41」的差额。
  const promotionPay = isPromotion(group.drawPolicy) ? promotionPayment(group.promotionPriceCents, group.drawPolicy) : null;
  return { ...pick(group, ['id', 'activity_id', 'goods_id', 'need_num', 'join_num', 'status', 'expiresAt', 'createdAt']), participantCount: new Set(groupEntries.map(e => e.user_id)).size, session: group.session || null, name: a?.name || '渔家乐', productName: p?.name || '活动商品', category: p?.category || '', image: p?.image || '/assets/account-activity-gift.png', price: isPromotion(group.drawPolicy) ? group.promotionPriceCents / 100 : p?.memberPrice ?? '', retailPrice: p?.retailPrice ?? '', deduction: p?.deduction ?? '', note: a?.note || '', policy: group.drawPolicy || null, payment: promotionPay ? { model: promotionPay.model, electronic: (promotionPay.electronicUnits / 10000).toFixed(2), cash: (promotionPay.cashCents / 100).toFixed(2), consumption: (promotionPay.consumptionUnits / 10000).toFixed(2), cashPayment: isCashPromotion(promotionPay) } : null, joined: Boolean(entry), entry: entry ? pick(entry, ['id', 'win', 'status', 'order_no', 'createdAt']) : null, promotionResult: withRefund(entry?.promotionResult), ownEntries: entries.map(e => ({ ...pick(e, ['id','win','status','order_no']), promotionResult: withRefund(e.promotionResult) })), reward: draw?.status === 'completed' ? Number(entry?.reward || 0) : 0, rewardAccount: accounts[group.drawPolicy?.currency]?.[1] || '', drawStatus: draw?.status || '', canJoin: joinWindow(store, group) && (!entry || isPromotion(group.drawPolicy) && !isActivePromotion(group.drawPolicy)) && store.get('members', memberId)?.tenantId === store.get('platformShops', group.shop_id)?.tenantId };
};

export function publicExtras(store, area, id) {
  if (area === 'store-detail') { const r = store.get('stores', id); if (!r || r.status !== 'normal') fail('门店不存在或已停用', 404); return pick(r, ['id', 'name', 'image', 'categoryId', 'city', 'address', 'phone', 'rating', 'averagePrice', 'distance']); }
  if (area === 'content') return { coupons: normal(store, 'coupons').map(r => pick(r, ['id', 'name', 'type', 'value', 'minimum', 'quantity', 'endAt'])), activities: normal(store, 'activities').map(r => pick(r, ['id', 'name', 'type', 'content', 'startAt', 'endAt', 'productId'])), videos: normal(store, 'videos').map(r => pick(r, ['id', 'name', 'image', 'type', 'content', 'videoUrl', 'productId', 'views'])), guides: normal(store, 'pages').filter(r => r.position === 'custom').map(r => pick(r, ['id', 'name', 'image', 'content'])) };
  if (area === 'reviews') return normal(store, 'reviews').filter(r => !id || r.productId === id).map(r => pick(r, ['id', 'name', 'score', 'content', 'reply', 'createdAt', 'productId']));
  return undefined;
}

export async function handleMember(store, parts, url, method, input, actor, ok, paginate) {
  if (method !== 'GET' && (!input || typeof input !== 'object' || Array.isArray(input))) fail('请求资料格式不正确');
  const memberId = actor.subject, area = parts[2], id = parts[3];
  if (area === 'checkout' && method === 'POST' && id === 'quote') { ok(quoteConsumption(store, memberId, input)); return true; }
  if (area === 'checkout' && method === 'POST' && id === 'orders') { ok(createConsumptionOrder(store, memberId, input)); return true; }
  if (area === 'orders' && id && parts[4] === 'cashier' && method === 'GET') { ok(consumptionCashier(store, memberId, id, url.searchParams.get('method') || '')); return true; }
  if (area === 'orders' && id && parts[4] === 'pay' && method === 'POST') { ok(payConsumptionOrder(store, memberId, id, actor, input)); return true; }
  if (area === 'group-catalog' && method === 'GET') {
    const now = Date.now(), price = url.searchParams.get('price') || '', category = url.searchParams.get('category') || '';
    if (price && !['99','199','399','899','1599','3999','9999'].includes(price)) fail('商品档位无效');
    const rows = store.all('platformLotteryGroups').filter(g => (groupProductIds.includes(g.goods_id) || isActivePromotion(g.drawPolicy)) && g.source !== 'synthetic' && g.drawPolicy && g.status === 'running' && now < Date.parse(g.expiresAt) && sessionEnabled(store, g) && store.get('platformLotteries', g.activity_id)?.state === 'normal' && store.get('platformShops', g.shop_id)?.status === 'normal' && store.get('products', g.goods_id)?.status === 'normal').sort((a,b) => Number(now < Date.parse(a.session?.startsAt)) - Number(now < Date.parse(b.session?.startsAt)) || Date.parse(a.expiresAt) - Date.parse(b.expiresAt)).map(g => groupView(store, g, memberId));
    const filtered = rows.filter(g => (!price || Number(g.price) === Number(price)) && (!category || g.category === category));
    const page = Math.max(1, Math.floor(Number(url.searchParams.get('page')) || 1)), limit = 10, first = rows[0];
    ok({ rows: filtered.slice((page - 1) * limit, page * limit), page, limit, total: filtered.length, serverTime: new Date(now).toISOString(), dailySession: dailySession(store, now), categories: [...new Set(rows.map(g => g.category).filter(Boolean))], session: first ? { name: first.session?.name || first.name, startsAt: first.session?.startsAt || first.createdAt, endsAt: first.expiresAt, state: now < Date.parse(first.session?.startsAt) ? 'upcoming' : 'running' } : null }); return true;
  }
  if (area === 'group-results' && method === 'GET') {
    ok(store.all('platformLotteryGroups').filter(g => (groupProductIds.includes(g.goods_id) || isActivePromotion(g.drawPolicy)) && g.source !== 'synthetic' && (store.all('platformLotteryEntries').some(e => e.group_id === g.id && e.user_id === memberId) || isPromotion(g.drawPolicy) && store.orders(memberId).some(o => o.promotionPayment?.groupId === g.id && o.promotionPayment.principalReturned))).map(g => groupView(store, g, memberId))); return true;
  }
  if (area === 'center' && method === 'GET') {
    const relations = customerRelations(store, memberId), performance = customerPerformance(store, memberId, relations), spending = memberSpending(store, memberId);
    const m = store.get('members', memberId), entries = store.all('platformLotteryEntries').filter(e => e.user_id === memberId && e.source !== 'synthetic');
    const groups = entries.map(e => store.get('platformLotteryGroups', e.group_id)).filter(Boolean);
    const activeGroups = store.all('platformLotteryGroups').filter(g => g.source !== 'synthetic' && groupView(store, g, memberId).canJoin);
    const rulesGroup = activeGroups.find(g => groupProductIds.includes(g.goods_id));
    // 会员身份只带展示所需字段：编号本身永不变，商家标识由前端渲染成金色徽标。
    const memberType = memberTypeOf(m), merchantMember = isMerchantMember(m);
    ok({ profile: { ...pick(m, ['name', 'memberId', 'level', 'phone', 'version', 'avatar', 'bio', 'gender', 'birthday']), memberType, memberTypeLabel: memberTypeLabels[memberType], merchantBadge: merchantMember ? merchantBadge : '', merchantChannels: merchantMember ? (m.merchantChannels || []).map(channelLabel) : [], merchantSince: merchantMember ? m.merchantSince || '' : '' },
      // 消费资格：未激活会员能看不能买，页面据此显示「去绑定推荐人」提示
      gate: memberGateView(m, guestPurchaseAllowed(store)), accounts: Object.entries(accounts).map(([id, [field, label]]) => ({ id, field, label, value: id === reportingCurrency ? formatReportingPoints(m[field] || 0) : formatAccount(m[field] || 0) })),
      // 抵扣券分桶：易货专用券只能易货，通用券用于其它板块（商家会员两桶都能易货）
      voucherBuckets: bucketView(m), activity: { rule: rulesGroup ? groupView(store, rulesGroup, memberId) : null, teams: new Set(groups.filter(g => ['drawn', 'success'].includes(g.status)).map(g=>g.id)).size, pending: entries.filter(e => e.win === 'no' && e.status !== 'cancelled').length, won: entries.filter(e => e.win === 'yes').length, joined: entries.length, available: activeGroups.length > 0, expiresAt: activeGroups[0]?.expiresAt || '' }, ...relations, customerStats: { ...relations.customerStats, performance: performance.total, spending: spending.totals.total }, customerSpending: spending, customerPerformance: performance, activityNotice: activityNotice(store), shops: store.all('platformShops').filter(r => r.ownerId === memberId).map(r => pick(r, ['id', 'shopname', 'status'])), mode: actor.authMode || 'local-demo' }); return true;
  }
  if (area === 'profile' && method === 'PUT') {
    ok(store.transaction(() => { const m = store.get('members', memberId); revision(m, input); const phone = String(input.phone || '').trim(); if (phone.length > 30) fail('联系电话过长'); if (phone && !/^1[3-9]\d{9}$/.test(phone)) fail('请填写 11 位手机号'); const r = store.put('members', memberId, { ...m, name: text(input.name, '姓名', 60), phone, bio: String(input.bio ?? m.bio ?? '').slice(0,300), gender: ['男','女','保密'].includes(input.gender) ? input.gender : m.gender || '保密', birthday: /^\d{4}-\d{2}-\d{2}$/.test(input.birthday || '') ? input.birthday : m.birthday || '', avatar: input.avatar && store.get('memberUploads',input.avatar)?.memberId===memberId ? input.avatar : m.avatar || '' }, m.version); store.audit(memberId, '更新会员资料', memberId); return pick(r, ['name', 'phone', 'version']); })); return true;
  }
  if (area === 'drafts' && formKinds.includes(id)) {
    const key=memberId+'/'+id, old=store.get('memberDrafts',key);
    if(method==='GET'){ok(old || {id:key,version:0,fields:{}});return true;}
    if(method==='PUT'){ok(store.transaction(()=>{const current=store.get('memberDrafts',key);if(current)revision(current,input);else if(input.version!==0)fail('资料已更新，请刷新后重试',409);const fields=cleanForm(id,input.fields);const attachments=id==='merchant'?cleanDetails(store,memberId,'join',{attachments:input.attachments||[]}).attachments:[];return store.put('memberDrafts',key,{memberId,kind:id,fields,attachments},current?.version);}));return true;}
  }
  if (area === 'addresses') {
    if (method === 'GET' && !id) { ok(store.all('memberAddresses').filter(r => r.memberId === memberId)); return true; }
    if ((method === 'POST' && !id) || (method === 'PUT' && id)) {
      ok(store.transaction(() => { const old = id ? own(store, 'memberAddresses', id, memberId) : null; if (old) revision(old, input); const rows = store.all('memberAddresses').filter(r => r.memberId === memberId); if (!old && rows.length >= 20) fail('最多保存20个地址'); const isDefault = input.isDefault === true || !rows.length; const clean = { memberId, name: text(input.name, '收货人', 60), phone: text(input.phone, '联系电话', 30), address: text(input.address, '完整地址', 300), isDefault }; if (isDefault) rows.filter(r => r.id !== id && r.isDefault).forEach(r => store.put('memberAddresses', r.id, { ...r, isDefault: false })); return store.put('memberAddresses', id || store.id('address-'), clean, old?.version); })); return true;
    }
    if (method === 'DELETE' && id) { ok(store.transaction(() => { const old = own(store, 'memberAddresses', id, memberId); revision(old, input); store.remove('memberAddresses', id); const rows = store.all('memberAddresses').filter(r => r.memberId === memberId); if (old.isDefault && rows.length) store.put('memberAddresses', rows[0].id, { ...rows[0], isDefault: true }); return { id }; })); return true; }
  }
  if (area === 'wallet' && method === 'GET') {
    const currency = url.searchParams.get('currency') || 'currency_cny';
    const range = dayRange(url.searchParams);
    if (currency === 'subscription_certificate') {
      const detail = subscriptionCertificateDetails(store, memberId);
      const rows = detail.rows.filter(row => inDayRange(row.createdAt, range));
      ok({ label: '认购凭证', currency, value: detail.value, readOnly: true, ...range, rangeLabel: dayRangeLabel(range), filtered: { count: rows.length, netMoney: moneySum(rows) }, ...paginate(rows, url.searchParams) }); return true;
    }
    if (!accounts[currency]) fail('账户不存在');
    const m = store.get('members', memberId);
    // 余额是「账面总额」，被待支付订单或邀请赠券额度占住的部分不含在可用里。
    // 明细页必须把两者都摆出来，否则会员会觉得券凭空少了/多了（邀请赠券只在发放时入账，冻结期间无流水）。
    const balanceUnits = accountUnits(m[accounts[currency][0]] || 0);
    const frozenUnits = heldUnits(store, memberId, currency);
    const giftFrozenUnits = store.all(reservationKind)
      .filter(r => r.memberId === memberId && r.currency === currency && r.status === 'held' && String(r.orderId || '').startsWith('invite:'))
      .reduce((sum, r) => sum + Number(r.units || 0), 0);
    // 选定时间段时只筛明细，余额仍是当前账面总额（余额没有「区间」概念，改了会误导会员）。
    const rows = store.all('platformCurrencyLogs')
      .filter(r => r.user_id === memberId && r.currency === currency)
      .filter(r => inDayRange(r.createdAt, range))
      .map(r => pick(r, ['id', 'money', 'before', 'after', 'type', 'memo', 'createdAt']));
    // Read-only benefit ledger: no recharge, no withdrawal, ever.
    ok({ label: accounts[currency][1], value: currency === reportingCurrency ? formatReportingPoints(m[accounts[currency][0]] || 0) : formatAccount(m[accounts[currency][0]] || 0), currency, readOnly: true, frozenUnits, frozen: formatAccount(frozenUnits / accountScale), available: formatAccount(Math.max(0, balanceUnits - frozenUnits) / accountScale), giftFrozenUnits, giftFrozen: formatAccount(giftFrozenUnits / accountScale), ...range, rangeLabel: dayRangeLabel(range), filtered: { count: rows.length, netMoney: moneySum(rows) }, ...paginate(rows, url.searchParams) }); return true;
  }
  if (area === 'group-open-options' && method === 'GET') {
    const q = leaderEligibility(store, memberId), session = dailySession(store);
    const availabilityMessage = !session ? '请先在后台启用每日拼团时间' : session.state === 'ended' ? '今日拼团时间已结束，请在下个开放时段开团' : '';
    const options = availabilityMessage ? [] : store.all('platformLotteries').filter(a => isActivePromotion({ model: a.ruleModel }) && a.state === 'normal' && Date.now() >= Date.parse(a.startAt) && Date.now() < Date.parse(a.endAt)).flatMap(a => store.all('products').filter(p => p.status === 'normal' && p.stock > 0 && p.shopId === a.shop_id && q.prices.includes(Number(p.memberPrice)) && (a.rangetype === 'all' || a.rangetype === 'goods' && a.range === p.id || a.rangetype === 'category' && p.categoryId === a.range)).map(p => ({ activityId: a.id, productId: p.id, name: p.name, price: p.memberPrice, cash: isCashPromotion({ model: a.ruleModel }) })));
    const { orderIds, ...qualification } = q; ok({ qualification, options, session, availabilityMessage, openingQuota:groupOpeningQuota(store,memberId) }); return true;
  }
  if (area === 'groups' && method === 'POST' && !id) {
    const a = store.get('platformLotteries', input.activityId);
    if (!isActivePromotion({ model: a?.ruleModel }) || a.state !== 'normal' || Date.now() < Date.parse(a.startAt) || Date.now() >= Date.parse(a.endAt)) fail('请选择已开放的新规则活动', 409);
    const key = scopedId(memberId, input.requestId);
    const group = createMemberPromotionGroup(store, key, memberId, input, actor);
    ok(groupView(store, group, memberId)); return true;
  }
  if (area === 'groups' && method === 'GET') {
    if (id) { const g = store.get('platformLotteryGroups', id); if (!g || g.source === 'synthetic') fail('活动不存在', 404); const view = groupView(store, g, memberId); const orders = store.orders(memberId).filter(o => entryOrderEligible(store, g, o, memberId)); const unpaidOrders = isPromotion(g.drawPolicy) ? store.orders(memberId).filter(o => o.state === 'unpaid' && (!o.promotionGroupId || o.promotionGroupId === g.id) && o.source !== 'synthetic' && o.items.length === 1 && o.items[0].productId === g.goods_id && o.items[0].quantity === 1 && !o.freightCents && o.totalCents === g.promotionPriceCents).map(o => ({ id: o.id, total: o.total, state: o.state })) : []; ok({ ...view, unpaidOrders, eligibleOrders: orders.map(o => ({ id: o.id, total: o.total, state: o.state })), refunds: store.all('refunds').filter(r => r.memberId === memberId && ['pending', 'refunding'].includes(r.status)).map(r => r.orderId) }); }
    else ok(store.all('platformLotteryGroups').filter(g => g.source !== 'synthetic' && (store.get('platformLotteries', g.activity_id)?.state === 'normal' || store.all('platformLotteryEntries').some(e => e.group_id === g.id && e.user_id === memberId))).map(g => groupView(store, g, memberId))); return true;
  }
  if (area === 'groups' && parts[4] === 'pay' && method === 'POST') { ok(payPromotionOrder(store, id, input.orderId, actor, input)); return true; }
  if (area === 'group-qualification' && method === 'GET') { const r = leaderEligibility(store, memberId); const { orderIds, ...safe } = r; ok(safe); return true; }
  if (area === 'group-vouchers' && method === 'GET') { ok(memberGroupVouchers(store, memberId)); return true; }
  if (area === 'group-redemptions' && method === 'GET') { ok(store.all('promotionRedemptions').filter(r => r.memberId === memberId).map(r => pick(r, ['id','orderId','status','totalUnits','redeemedUnits','scale','targetCurrency']))); return true; }
  if (area === 'groups' && id && parts[4] === 'join' && method === 'POST') {
    const g = store.get('platformLotteryGroups', id); if (!g || g.source === 'synthetic') fail('活动不存在', 404);
    const order = store.order(input.orderId); if (!order || order.memberId !== memberId) fail('订单不存在', 404);
    const existing = store.all('platformLotteryEntries').find(e => e.user_id === memberId && e.group_id === id && (!isPromotion(g.drawPolicy) || e.order_no === order.id)); if (existing) { if (existing.order_no !== order.id) fail('您已参加此团', 409); ok(pick(existing, ['id', 'group_id', 'win', 'order_no'])); return true; }
    if (!groupView(store, g, memberId).canJoin) fail('当前活动不可参团', 409);
    let entry;
    await handleManagement(store, ['api', 'platform', 'entities', 'lotteryEntries'], 'POST', { group_id: id, user_id: memberId, order_no: order.id, pv: 0, note: '会员主动参团' }, actor, r => { entry = r; }, () => {});
    runAutomations(store, { scope: 'draw', groupId: id });
    ok(pick(store.get('platformLotteryEntries', entry.id), ['id', 'group_id', 'win', 'order_no'])); return true;
  }
  if (area === 'requests') {
    if (method === 'GET') { ok(store.all('memberRequests').filter(r => r.memberId === memberId)); return true; }
    if (method === 'POST' && !id) {
      if (!['feedback', 'appeal', 'join', 'license', 'invoice', 'bank', 'contract'].includes(input.type)) fail('申请类型无效');
      const requestId = scopedId(memberId, input.requestId), contact = text(input.contact || (input.type === 'feedback' ? '站内回复' : ''), '联系方式', 100);
      const cleanedDetails=cleanDetails(store, memberId, input.type, input.details || {});
      const content=input.type==='bank'?'银行卡资料登记：'+cleanedDetails.fields.bank+' · '+cleanedDetails.fields.holder+' · '+cleanedDetails.fields.account:text(input.content, '申请内容', 2000);
      const details = JSON.stringify(cleanedDetails);
      const order = input.orderId ? store.order(input.orderId) : null; if (input.orderId && (!order || order.memberId !== memberId)) fail('订单不存在', 404);
      const digest = createHash('sha256').update(JSON.stringify({ type: input.type, content, contact, orderId: order?.id || '', details })).digest('hex');
      ok(store.transaction(() => { const old = store.get('memberRequests', requestId); if (old) { if (old.digest !== digest) fail('提交编号已用于其他申请', 409); return old; } const row = store.put('memberRequests', requestId, { name: store.get('members', memberId).name, memberId, type: input.type, content, contact, details, orderId: order?.id || '', status: 'pending', reply: '', digest, source: 'local' }); store.audit(memberId, '提交申请：' + input.type, row.id); return row; })); return true;
    }
  }
  if (area === 'reviews') {
    if (method === 'GET') { ok(store.all('reviews').filter(r => r.memberId === memberId)); return true; }
    if (method === 'POST') {
      const o = store.order(input.orderId); if (!o || o.memberId !== memberId || o.source === 'synthetic') fail('订单不存在', 404); if (!['commenting', 'completed'].includes(o.state) || !o.items.some(i => i.productId === input.productId)) fail('仅可评价已收货商品', 409);
      const score = Number(input.score); if (!Number.isInteger(score) || score < 1 || score > 5) fail('评分须为1至5');
      const content = text(input.content, '评价内容', 1000), key = createHash('sha256').update(memberId + '/' + o.id + '/' + input.productId).digest('hex');
      ok(store.transaction(() => { if (store.get('reviews', key)) fail('该商品已评价', 409); const r = store.put('reviews', key, { name: store.get('members', memberId).name, memberId, orderId: o.id, productId: input.productId, score, content, reply: '', status: 'hidden', source: 'local' }); store.audit(memberId, '提交商品评价', key); return r; })); return true;
    }
  }
  if (area === 'refunds' && method === 'GET') { ok(store.all('refunds').filter(r => r.memberId === memberId).map(r => pick(r, ['id', 'orderId', 'amount', 'reason', 'status', 'createdAt']))); return true; }
  if (area === 'store-follows') {
    if (method === 'GET') { const followed = store.all('memberStoreFollows').filter(r => r.memberId === memberId).map(r => store.get('stores', r.storeId)).filter(r => r?.status === 'normal'); ok(followed.map(r => pick(r, ['id', 'name', 'image', 'categoryId', 'address', 'phone', 'rating', 'averagePrice', 'distance', 'city']))); return true; }
    if (id && ['POST', 'DELETE'].includes(method)) { const r = store.get('stores', id); if (!r || r.status !== 'normal') fail('门店不存在', 404); const key = createHash('sha256').update(memberId + '/' + id).digest('hex'); if (method === 'DELETE') store.remove('memberStoreFollows', key); else { store.put('memberStoreFollows', key, { memberId, storeId: id }); store.remove('memberStoreFollows', key, false); } ok({ followed: method === 'POST' }); return true; }
  }
  if (area === 'messages' && method === 'GET') { ok(store.all('memberRequests').filter(r => r.memberId === memberId && r.reply).map(r => ({ id: r.id, title: '您的申请有新回复', content: r.reply, createdAt: r.updatedAt, url: ({join:'/pages/merchant/index',bank:'/pages/bank/index',contract:'/pages/contract/index'})[r.type] || '/pages/requests/index?type=' + r.type })).concat(store.all('refunds').filter(r => r.memberId === memberId).map(r => ({ id: r.id, title: '售后进度', content: r.status === 'pending' ? '商家正在处理您的售后申请' : r.status === 'refunding' ? '商家已同意退款，正在原路退回，请留意到账通知' : r.status === 'approved' ? (r.scope === 'partial' ? '部分退款 ¥' + (Number(r.refundCents || 0) / 100).toFixed(2) + ' 已原路退回，其余商品将继续履约' : r.refundMode === 'wechat' ? '退款已完成，款项已原路退回' : '商家已同意售后') : '商家已拒绝售后', createdAt: r.updatedAt, url: '/pages/order-detail/index?id=' + r.orderId }))).sort((a, b) => b.createdAt.localeCompare(a.createdAt))); return true; }
  return false;
}

