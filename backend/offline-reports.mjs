import { fail } from './domain.mjs';
import { formatAccount } from './account-amount.mjs';
import { offlineStateAt, offlineLabels } from './offline-stores.mjs';

const dayMs = 86400000;
export const offlineDate = value => new Date(value).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const dayStart = value => Date.parse(value + 'T00:00:00+08:00');
const dateValid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(dayStart(value)) && offlineDate(dayStart(value)) === value;
const sum = (rows, field) => rows.reduce((total, order) => total + (order[field] || 0), 0);
const at = (order, type) => Date.parse(order.events?.find(event => event.type === type)?.at || '');
const metric = rows => ({ orders: rows.length, quantity: sum(rows, 'quantity') });
const fullTime = value => Number.isFinite(value) ? new Date(value).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) + ' +08:00' : '';
function summary(rows, start, cutoff) {
  const inside = type => rows.filter(row => at(row, type) >= start && at(row, type) <= cutoff);
  const created = inside('created'), paid = inside('paid'), redeemed = inside('redeemed'), refunded = inside('refunded'), gifted = inside('reward_issued');
  // 退款处理中（已发起原路退款、等待结果）也要计入待处理存量：它既不能核销，也还没退完
  const pending = rows.filter(row => at(row, 'paid') <= cutoff && ['paid', 'refund_pending', 'refunding', 'expired'].includes(offlineStateAt(row, cutoff)));
  const statuses = Object.fromEntries(['paid', 'refund_pending', 'refunding', 'expired'].map(status => [status, metric(pending.filter(row => offlineStateAt(row, cutoff) === status))]));
  const cohortRedeemed = paid.filter(row => at(row, 'redeemed') <= cutoff).length;
  const funds = ['cashCents', 'electronicUnits', 'consumptionUnits'].map(field => ({ field, paid: sum(paid, field), refunded: sum(refunded, field), net: sum(paid, field) - sum(refunded, field) }));
  return { created, paid, redeemed, pending, refunded, gifted, metrics: { created: metric(created), paid: metric(paid), redeemed: metric(redeemed), pending: metric(pending), refunded: metric(refunded), reward: { orders: gifted.length, units: sum(gifted, 'rewardTotalUnits'), quantity: formatAccount(sum(gifted, 'rewardTotalUnits') / 10000) } }, statuses, cohort: { paid: paid.length, redeemed: cohortRedeemed, rate: paid.length ? Number((cohortRedeemed / paid.length * 100).toFixed(1)) : null }, funds, anticipatedGiftUnits: sum(pending.filter(row => offlineStateAt(row, cutoff) === 'paid'), 'rewardTotalUnits'), wechatCashCents: sum(paid.filter(row => row.paymentReceipt?.source === 'wechat-pay'), 'cashCents'), localCashRecordedCents: sum(paid.filter(row => row.paymentReceipt?.source === 'local-cash-record'), 'cashCents'), localCashReversedCents: sum(refunded.filter(row => row.refundReceipt?.source === 'local-cash-record-reversal'), 'cashCents') };
}
export function offlineReport(store, params = new URLSearchParams(), time = Date.now()) {
  const today = offlineDate(time), end = params.get('end') || today, start = params.get('start') || today.slice(0, 7) + '-01';
  if (!dateValid(start) || !dateValid(end) || start > end || end > today || (dayStart(end) - dayStart(start)) / dayMs > 3660) fail('请选择有效日期，开始日不晚于结束日，结束日不晚于今天，最多查询10年');
  const from = dayStart(start), cutoff = Math.min(dayStart(end) + dayMs - 1, time), storeId = params.get('storeId') || '', productId = params.get('productId') || '';
  const records = store.all('offlineOrders').filter(row => row.source !== 'synthetic' && at(row, 'created') <= cutoff && (!storeId || row.storeId === storeId) && (!productId || row.productId === productId));
  const data = summary(records, from, cutoff), basis = params.get('basis') || 'created', status = params.get('status') || '', q = (params.get('q') || '').trim().toLowerCase();
  if (!['created', 'paid', 'redeemed', 'pending', 'refunded', 'gifted'].includes(basis)) fail('报表明细口径不正确');
  if (status && !Object.hasOwn(offlineLabels, status)) fail('订单状态不正确');
  const eventType = basis === 'pending' ? 'paid' : basis === 'gifted' ? 'reward_issued' : basis;
  const details = data[basis].filter(row => (!status || offlineStateAt(row, cutoff) === status) && (!q || (row.id + row.storeName + row.productName).toLowerCase().includes(q))).sort((a, b) => at(b, eventType) - at(a, eventType)).map(row => {
    const paid = at(row, 'paid') <= cutoff, refunded = at(row, 'refunded') <= cutoff, redeemed = at(row, 'redeemed') <= cutoff, gifted = at(row, 'reward_issued') <= cutoff;
    return { id: row.id, memberId: row.memberId, storeId: row.storeId, productId: row.productId, storeName: row.storeName, productName: row.productName, quantity: row.quantity, state: offlineStateAt(row, cutoff), stateName: offlineLabels[offlineStateAt(row, cutoff)], createdAt: fullTime(at(row, 'created')), paidAt: paid ? fullTime(at(row, 'paid')) : '', redeemedAt: redeemed ? fullTime(at(row, 'redeemed')) : '', redeemedBy: redeemed ? row.redeemedBy : '', refundedAt: refunded ? fullTime(at(row, 'refunded')) : '', cash: paid ? (row.cashCents / 100).toFixed(2) : '0.00', electronic: paid ? formatAccount(row.electronicUnits / 10000) : '0.00', consumption: paid ? formatAccount(row.consumptionUnits / 10000) : '0.00', refundCash: refunded ? (row.cashCents / 100).toFixed(2) : '0.00', refundElectronic: refunded ? formatAccount(row.electronicUnits / 10000) : '0.00', refundConsumption: refunded ? formatAccount(row.consumptionUnits / 10000) : '0.00', gift: gifted ? formatAccount(row.rewardTotalUnits / 10000) : '0.00', paymentSource: paid && row.paymentReceipt?.source === 'wechat-pay' ? '渠道实收' : paid && row.paymentReceipt?.source === 'local-cash-record' ? '本地调试收款记账（非渠道实收）' : paid ? '商城券账户付款' : '未付款' };
  });
  const groupBy = params.get('groupBy') === 'product' ? 'productId' : 'storeId';
  const groups = [...new Set(records.map(row => row[groupBy]))].map(id => { const rows = records.filter(row => row[groupBy] === id), s = summary(rows, from, cutoff); return { id, storeId: rows[0].storeId, label: groupBy === 'productId' ? rows[0].productName : rows[0].storeName, ...s.metrics, cashNetCents: s.funds[0].net }; });
  const bins = [], days = (dayStart(end) - from) / dayMs + 1;
  if (days === 1) for (let hour = 0; hour < 24; hour += 3) bins.push({ start: from + hour * 3600000, end: from + (hour + 3) * 3600000, label: String(hour).padStart(2, '0') + ':00' });
  else if (days <= 93) for (let value = from; value <= dayStart(end); value += dayMs) bins.push({ start: value, end: value + dayMs, label: offlineDate(value).slice(5) });
  else {
    let month = start.slice(0, 7) + '-01';
    while (dayStart(month) <= dayStart(end)) { const date = new Date(dayStart(month) + 8 * 3600000); date.setUTCMonth(date.getUTCMonth() + 1); const next = date.toISOString().slice(0, 10); bins.push({ start: Math.max(from, dayStart(month)), end: dayStart(next), label: month.slice(0, 7) }); month = next; }
  }
  const trend = bins.map(bin => ({ label: bin.label, paid: data.paid.filter(row => at(row, 'paid') >= bin.start && at(row, 'paid') < bin.end).length, redeemed: data.redeemed.filter(row => at(row, 'redeemed') >= bin.start && at(row, 'redeemed') < bin.end).length }));
  return { start, end, cutoff: fullTime(cutoff), timeZone: 'Asia/Shanghai', source: '本机后台实际记录', cashNotice: '现金列按收款来源区分：渠道实收为真实到账；本地调试记账仅用于联调，不代表实际收款。', metrics: data.metrics, statuses: data.statuses, cohort: data.cohort, funds: data.funds, anticipatedGift: formatAccount(data.anticipatedGiftUnits / 10000), wechatCashCents: data.wechatCashCents, localCashRecordedCents: data.localCashRecordedCents, localCashReversedCents: data.localCashReversedCents, groups, trend, basis, details };
}
