import { fail } from './domain.mjs';
import { applyConfirmedCashPayment } from './pay-http.mjs';
import { huifuClient } from './huifu.mjs';
import { syncWechatRefund } from './wechat-refund.mjs';
import { syncOfflineWechatRefund } from './offline-wechat-refund.mjs';
import { centsOf, confirmedSxfPayment, querySxfPayment, closeSxfPayment, paymentRecord, stableNo, tradeClient, sxfRefundClient, splitSxf, sxfSplitEligible } from './suixingpay.mjs';

export function sxfTradeView(store, id) {
  const row = paymentRecord(store, id);
  if (!row) return null;
  const split = store.get('suixingpaySplits', stableNo('S', row.id));
  const late = store.get('suixingpayLateRefunds', row.id);
  const refunds = row.kind === 'mall' ? store.all('refunds').filter(item => item.orderId === row.orderId) : [];
  const offline = row.kind === 'offline' ? store.get('offlineOrders', row.orderId) : null;
  const refundStates = [late?.state === 'pending' && 'refunding', late?.state === 'succeeded' && 'approved', ...refunds.map(item => item.status), offline?.status === 'refunding' && 'refunding', offline?.status === 'refunded' && 'approved'];
  const refundState = late?.state === 'failed' ? 'failed' : refundStates.includes('refunding') ? 'refunding' : refundStates.includes('approved') ? 'refunded' : '';
  return { orderId: row.orderId, outTradeNo: row.outTradeNo, state: row.state, cents: row.amountCents, splitState: split?.state || (row.splitRule ? 'notStarted' : 'notApplicable'), splitCents: split?.cents || 0, refundState };
}
async function reconcileLateOfflineRefund(store, trade, order, late) {
  const no = stableNo('LATE', trade.id);
  if (late.state === 'pending') {
    const outcome = await sxfRefundClient(store, order, () => null, trade.amountCents).queryRefund(no);
    if (!['SUCCESS', 'CLOSED'].includes(outcome.status)) fail('已取消的门店订单迟到款待退款确认', 409);
    store.transaction(() => {
      const latestLate = store.get('suixingpayLateRefunds', trade.id);
      if (latestLate.state !== 'pending') return;
      const failed = outcome.status === 'CLOSED';
      store.put('suixingpayLateRefunds', trade.id, { ...latestLate, state: failed ? 'failed' : 'succeeded', outRefundNo: no, refundId: outcome.refundId || latestLate.refundId, updatedAt: new Date().toISOString() }, latestLate.version);
      if (failed) store.audit('system', `随行付迟到款退款失败，需人工处理；退款单号 ${no}`, trade.orderId);
    });
  }
  const latest = paymentRecord(store, trade.id);
  if (latest.state !== 'paid') store.put('suixingpayTrades', latest.id, { ...latest, state: 'paid', channelId: late.paymentUuid, payParams: null, compensation: true, paidAt: late.paidAt }, latest.version);
  return sxfTradeView(store, trade.id);
}
export async function reconcileSxfTrade(store, trade) {
  trade = paymentRecord(store, trade.id) || trade;
  if (trade.state === 'paid' || trade.state === 'closed') return sxfTradeView(store, trade.id);
  const offlineOrder = trade.kind === 'offline' ? store.get('offlineOrders', trade.orderId) : null;
  const recordedLate = offlineOrder?.status === 'cancelled' ? store.get('suixingpayLateRefunds', trade.id) : null;
  if (recordedLate?.paymentUuid && recordedLate.paidAt && recordedLate.cents === trade.amountCents && recordedLate.paymentUuid === trade.channelId) {
    return reconcileLateOfflineRefund(store, trade, offlineOrder, recordedLate);
  }
  const result = await querySxfPayment(store, trade);
  const resource = confirmedSxfPayment(trade, result);
  if (!resource) {
    const order = trade.kind === 'offline' ? store.get('offlineOrders', trade.orderId) : store.order(trade.orderId);
    const cancelled = trade.kind === 'offline' ? order?.status === 'cancelled' : order?.state === 'cancelled';
    const current = paymentRecord(store, trade.id);
    if (cancelled && current && !['paid', 'closed'].includes(current.state)) {
      const closed = ['CLOSED', 'CANCELED'].includes(result.tranSts) || (result.tranSts === 'PAYING' && await closeSxfPayment(store, current, current.channelId || result.uuid));
      const latest = paymentRecord(store, trade.id);
      if (closed && latest && !['paid', 'closed'].includes(latest.state)) store.put('suixingpayTrades', latest.id, { ...latest, state: 'closed', payParams: null, closedAt: new Date().toISOString() }, latest.version);
    }
    return sxfTradeView(store, trade.id);
  }
  resource.payer = { openid: resource.buyerId || '' };
  const date = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(resource.payTime || '');
  if (date) resource.success_time = `${date[1]}-${date[2]}-${date[3]}T${date[4]}:${date[5]}:${date[6]}+08:00`;
  const current = paymentRecord(store, trade.id);
  if (current.state === 'paid') return sxfTradeView(store, trade.id);
  const order = trade.kind === 'offline' ? store.get('offlineOrders', trade.orderId) : store.order(trade.orderId);
  if (!order) fail('支付原订单不存在，需人工核对', 409);
  if (trade.kind === 'offline' && order.status === 'cancelled') {
    const late = store.transaction(() => {
      const existing = store.get('suixingpayLateRefunds', trade.id);
      if (existing?.paymentUuid) return existing;
      if (current.channelId !== resource.uuid) store.put('suixingpayTrades', current.id, { ...current, channelId: resource.uuid }, current.version);
      const now = new Date().toISOString();
      return store.put('suixingpayLateRefunds', trade.id, { state: 'pending', createdAt: now, ...existing, cents: trade.amountCents, paymentUuid: resource.uuid, paidAt: resource.success_time || now }, existing?.version);
    });
    return reconcileLateOfflineRefund(store, trade, order, late);
  } else {
    const result = await applyConfirmedCashPayment(store, resource, data => data, trade.channel || 'suixingpay');
    if (result?.code !== 'SUCCESS') fail(result?.message || '随行付入账未完成', 409);
  }
  const latest = paymentRecord(store, trade.id);
  if (latest.state !== 'paid') store.put('suixingpayTrades', latest.id, { ...latest, state: 'paid', channelId: resource.uuid, payParams: null, compensation: order.state === 'cancelled' || order.status === 'cancelled', paidAt: resource.success_time || new Date().toISOString(), ...(trade.channel === 'huifu' ? { huifuPendingAmount: resource.huifuPendingAmount } : {}) }, latest.version);
  return sxfTradeView(store, trade.id);
}
export async function handleSxfNotify(store, packet) {
  const trade = typeof packet?.ordNo === 'string' && paymentRecord(store, packet.ordNo);
  if (!trade || trade.channel === 'huifu' || trade.account.mno !== packet.mno || !tradeClient(store, trade).valid(packet, true) || (trade.channelId && trade.channelId !== packet.uuid)) return { code: 'fail', msg: '验签或交易校验失败' };
  const result = await reconcileSxfTrade(store, trade);
  return result.state === 'paid' ? { code: 'success', msg: '成功' } : { code: 'fail', msg: '交易尚未确认' };
}
export async function handleHuifuNotify(store, packet) {
  if (typeof packet?.resp_data !== 'string') return null;
  let data;
  try { data = JSON.parse(packet.resp_data); } catch { return null; }
  const trade = paymentRecord(store, data?.req_seq_id);
  if (trade?.channel !== 'huifu' || !huifuClient(trade.account).valid(packet.resp_data, packet.sign) || data.req_date !== trade.reqDate || data.huifu_id !== trade.account.mno || (trade.channelId && data.hf_seq_id !== trade.channelId)) return null;
  const outcome = await reconcileSxfTrade(store, trade);
  return ['paid', 'closed'].includes(outcome.state) ? 'RECV_ORD_ID_' + trade.outTradeNo : null;
}
export async function handleHuifuRefundNotify(store, packet) {
  if (typeof packet?.resp_data !== 'string') return null;
  let data;
  try { data = JSON.parse(packet.resp_data); } catch { return null; }
  if (typeof data?.req_seq_id !== 'string') return null;
  const request = store.get('suixingpayRefundRequests', data.req_seq_id);
  const trade = paymentRecord(store, request?.tradeId);
  if (request?.channel !== 'huifu' || trade?.channel !== 'huifu' || data.req_date !== request.reqDate || data.huifu_id !== trade.account.mno || !huifuClient(trade.account).valid(packet.resp_data, packet.sign)) return null;
  if (trade.kind === 'mall') {
    const refund = store.all('refunds').find(item => item.orderId === trade.orderId && item.outRefundNo === request.outRefundNo);
    if (!refund) return null;
    await syncWechatRefund(store, refund.id, 'huifu-notify');
  } else if (request.outRefundNo === stableNo('LATE', trade.id)) {
    await reconcileSxfTrade(store, trade);
  } else {
    const order = store.get('offlineOrders', trade.orderId);
    if (order?.wechatRefund?.outRefundNo !== request.outRefundNo) return null;
    await syncOfflineWechatRefund(store, order.id, 'huifu-notify');
  }
  return ['failed', 'succeeded', 'manualReview'].includes(store.get('suixingpayRefundRequests', request.id)?.state) ? 'RECV_ORD_ID_' + request.id : null;
}
export async function handleSxfRefundNotify(store, packet) {
  const reject = { code: 'fail', msg: '退款通知未确认' };
  if (typeof packet?.ordNo !== 'string' || typeof packet.origOrdNo !== 'string') return reject;
  const request = store.get('suixingpayRefundRequests', packet.ordNo);
  const trade = paymentRecord(store, request?.tradeId);
  if (!request?.outRefundNo || !trade || trade.channel === 'huifu' || packet.origOrdNo !== trade.outTradeNo || packet.mno !== trade.account.mno || (trade.channelId && packet.origUuid !== trade.channelId) || !tradeClient(store, trade).valid(packet, true) || packet.payWay !== '05' || packet.payType !== 'WECHAT') return reject;
  try { if (centsOf(packet.amt) !== request.cents) return reject; } catch { return reject; }
  if (trade.kind === 'mall') {
    const refund = store.all('refunds').find(item => item.orderId === trade.orderId && item.outRefundNo === request.outRefundNo);
    if (!refund || (await syncWechatRefund(store, refund.id, 'suixingpay-notify')).status !== 'approved') return reject;
  } else if (request.outRefundNo === stableNo('LATE', trade.id)) {
    await reconcileSxfTrade(store, trade);
    if (store.get('suixingpayLateRefunds', trade.id)?.state !== 'succeeded') return reject;
  } else {
    const order = store.get('offlineOrders', trade.orderId);
    if (!order || order.wechatRefund?.outRefundNo !== request.outRefundNo || (await syncOfflineWechatRefund(store, order.id, 'suixingpay-notify')).state !== 'refunded') return reject;
  }
  return { code: 'success', msg: '成功' };
}

const activeRuns = new WeakSet();
const dayMs = 86400000;
export async function pollSxfPayments(store) {
  if (activeRuns.has(store)) return;
  activeRuns.add(store);
  try {
    const now = Date.now();
    const pendingLateRefunds = new Set(store.all('suixingpayLateRefunds').filter(row => row.state === 'pending').map(row => row.id));
    const unresolved = store.all('suixingpayTrades').filter(row => !['paid', 'closed'].includes(row.state));
    for (const row of unresolved.filter(row => !row.queryWindowExpiredAt && !pendingLateRefunds.has(row.id) && Date.parse(row.createdAt) <= now - 365 * dayMs).slice(0, 10)) {
      store.transaction(() => {
        store.put('suixingpayTrades', row.id, { ...row, queryWindowExpiredAt: new Date(now).toISOString() }, row.version);
        store.audit('system', `随行付支付已超查询期限，支付结果未确认，需人工核对；交易单号 ${row.outTradeNo}`, row.orderId);
      });
    }
    const rows = unresolved.filter(row => {
      const age = now - Date.parse(row.createdAt);
      const interval = pendingLateRefunds.has(row.id) || age < 3 * dayMs ? 60000 : dayMs;
      return (pendingLateRefunds.has(row.id) || age < 365 * dayMs) && Date.parse(row.lastCheckedAt || row.createdAt) < now - interval;
    }).sort((left, right) => (left.lastCheckedAt || left.createdAt).localeCompare(right.lastCheckedAt || right.createdAt)).slice(0, 10);
    for (const trade of rows) {
      const current = paymentRecord(store, trade.id);
      if (current.state === 'paid' || current.state === 'closed') continue;
      const checked = store.put('suixingpayTrades', current.id, { ...current, lastCheckedAt: new Date().toISOString() }, current.version);
      try { await reconcileSxfTrade(store, checked); }
      catch (error) { console.error('随行付待核对：', checked.id, error.message); }
    }
    const splits = store.all('suixingpayTrades').filter(trade => trade.state === 'paid' && trade.splitRule?.automatic && !trade.compensation).map(trade => ({ trade, split: store.get('suixingpaySplits', stableNo('S', trade.id)) })).filter(({ trade, split }) => split ? split.state === 'pending' : sxfSplitEligible(store, trade));
    const splitPriority = ({ split, trade }) => split?.lastCheckedAt || split?.createdAt || trade.createdAt;
    for (const { trade, split } of splits.sort((left, right) => splitPriority(left).localeCompare(splitPriority(right))).slice(0, 10)) {
      try {
        if (split) {
          const latest = store.get('suixingpaySplits', split.id);
          if (latest?.state !== 'pending') continue;
          store.put('suixingpaySplits', latest.id, { ...latest, lastCheckedAt: new Date().toISOString() }, latest.version);
        }
        await splitSxf(store, trade, split ? 'query' : 'start');
      }
      catch (error) { console.error('随行付分账待核对：', trade.id, error.message); }
    }
  } finally { activeRuns.delete(store); }
}
