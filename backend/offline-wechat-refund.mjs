import { sxfRefundClient, paymentRecord } from './suixingpay.mjs';
/**
 * 门店订单原路退款编排（APIv3 原路退回）
 *
 * 与商城退款同构：HTTP 调用不能放进 SQLite 事务，所以拆成
 *   冻结（offline-stores.startOfflineWechatRefund，事务内）
 *   → 请求（本模块 pushOfflineWechatRefund，事务外）
 *   → 落账（offline-stores.finishOfflineWechatRefund，事务内，以订单状态为幂等闸门）
 * 「同步 SUCCESS」「退款回调」「主动查询」三个入口共用同一个落账函数，重复触发只记一次账。
 *
 * 依赖方向：offline-http.mjs / wechat-refund.mjs → 本模块 → offline-stores.mjs，
 * 单向依赖避免循环引用。
 */
import { fail } from './domain.mjs';
import { createWechatPay, wechatPayConfigFromEnv, WechatPayError } from './wechat-pay.mjs';
import {
  offlineStateAt, offlineOrderView,
  patchOfflineWechatRefund, finishOfflineWechatRefund, releaseOfflineWechatRefund, offlineRefundPending
} from './offline-stores.mjs';

let client = null;
function payClient() {
  if (!client) client = createWechatPay(wechatPayConfigFromEnv());
  return client;
}
/** 测试注入：传入带 mock fetcher 的支付客户端 */
export const setOfflineRefundClient = instance => { client = instance; };
export const resetOfflineRefundClient = () => { client = null; };

const who = subject => ({ role: 'admin', subject: subject || 'offline-wechat-refund' });

/** 结果「不确定」的错误码：请求可能已到达微信，必须保留原单号，换号会重复退款 */
const uncertainCodes = new Set(['NETWORK_ERROR', 'SYSTEM_ERROR', 'FREQUENCY_LIMITED', 'BANK_ERROR', 'UNKNOWN']);
const isUncertain = code => uncertainCodes.has(code) || /^HTTP_5\d\d$/.test(code);
const statusText = { SUCCESS: '退款成功', PROCESSING: '退款处理中', CLOSED: '退款已关闭', ABNORMAL: '退款异常' };

/** 按微信返回的状态分流：成功落账、处理中等待、其余退回待审核 */
function settleOfflineResult(store, orderId, result, actor) {
  const status = String(result.status || '');
  if (status === 'SUCCESS') return finishOfflineWechatRefund(store, orderId, result, actor);
  if (status === 'MANUAL_REVIEW') {
    const order = store.get('offlineOrders', orderId);
    return order?.wechatRefund?.error === result.message ? offlineOrderView(order) : patchOfflineWechatRefund(store, orderId, { status: 'refunding', error: result.message }, actor);
  }
  if (status === 'PROCESSING') {
    return patchOfflineWechatRefund(store, orderId, {
      status: 'refunding',
      refundId: String(result.refundId || ''),
      amountCents: Number(result.refundCents || 0),
      wechatStatus: 'PROCESSING',
      error: ''
    }, actor);
  }
  return releaseOfflineWechatRefund(store, orderId, '原路退款状态：' + (statusText[status] || status || '未知'), actor);
}

/** 发起原路退款（幂等：复用订单上固定的商户退款单号） */
export async function pushOfflineWechatRefund(store, orderId, subject) {
  const actor = who(subject);
  const order = store.get('offlineOrders', orderId);
  if (!order) fail('订单不存在', 404);
  const state = offlineStateAt(order);
  if (state === 'refunded') return offlineOrderView(order);
  if (state !== 'refunding') fail('订单不在原路退款处理中，无法发起退款', 409);

  const snapshot = order.wechatRefund || {};
  const outRefundNo = String(snapshot.outRefundNo || '');
  if (!outRefundNo) fail('订单缺少商户退款单号，请重新审核', 409);

  const pay = sxfRefundClient(store, order, payClient, Number(snapshot.refundCents));
  if (!pay.enabled) {
    patchOfflineWechatRefund(store, orderId, { status: 'refunding', error: '在线支付未启用，退款未发起' }, actor);
    fail('在线支付未配置，退款未发起', 503);
  }

  let result;
  try {
    result = await pay.createRefund({
      // 有渠道交易单号优先用它；没有则退回用商户订单号
      transactionId: snapshot.transactionId || undefined,
      outTradeNo: snapshot.transactionId ? undefined : String(order.wechatOutTradeNo || order.wechatPayment?.outTradeNo || ''),
      outRefundNo,
      reason: String(snapshot.reason || '门店订单退款').slice(0, 80),
      refundCents: Number(snapshot.refundCents),
      totalCents: Number(snapshot.totalCents)
    });
  } catch (error) {
    const code = error instanceof WechatPayError ? error.code : (error?.code || 'UNKNOWN');
    const message = error?.message || '原路退款请求失败';
    if (isUncertain(code)) {
      patchOfflineWechatRefund(store, orderId, { status: 'refunding', error: message }, actor);
      fail('退款结果不确定（' + message + '）。请点「查询退款结果」核对，不要重复发起', 502);
    }
    releaseOfflineWechatRefund(store, orderId, message, actor);
    fail('原路退款未成功：' + message, 502);
  }

  return settleOfflineResult(store, orderId, result, actor);
}

/**
 * 退款结果回调分流：按 out_refund_no 反查门店订单。
 * 找不到对应门店单时返回 null，交给商城售后逻辑继续处理。
 * 与商城共用同一个回调地址 /api/pay/notify/wechat-refund，靠单号区分两张表。
 */
export function handleOfflineRefundNotify(store, resource = {}, actor = { role: 'admin', subject: 'wechat-refund-callback' }) {
  const outRefundNo = String(resource.out_refund_no || '');
  if (!outRefundNo) return null;
  const order = store.all('offlineOrders').find(row => String(row.wechatRefund?.outRefundNo || '') === outRefundNo);
  if (!order || paymentRecord(store, order.wechatOutTradeNo)) return null;

  const state = String(resource.refund_status || '');
  if (state === 'SUCCESS') {
    finishOfflineWechatRefund(store, order.id, {
      refundId: String(resource.refund_id || ''),
      outRefundNo,
      refundCents: Number(resource.amount?.refund || 0),
      totalCents: Number(resource.amount?.total || 0),
      successTime: resource.success_time ? String(resource.success_time) : '',
      status: 'SUCCESS'
    }, actor);
    return { code: 'SUCCESS', message: '成功' };
  }
  if (['ABNORMAL', 'CLOSED'].includes(state) && offlineStateAt(order) === 'refunding') {
    releaseOfflineWechatRefund(store, order.id, '原路退款状态：' + (statusText[state] || state), actor);
  }
  return { code: 'SUCCESS', message: '已记录' };
}

/** 供对账扫描：处于原路退款处理中的门店单 */
export function offlineRefundingOrders(store) {
  return store.all('offlineOrders').filter(row => offlineRefundPending(row));
}

/** 主动查询退款结果（对账、回调丢失时的兜底） */
export async function syncOfflineWechatRefund(store, orderId, subject) {
  const actor = who(subject);
  const order = store.get('offlineOrders', orderId);
  if (!order) fail('订单不存在', 404);
  if (offlineStateAt(order) === 'refunded') return offlineOrderView(order);
  const outRefundNo = String(order.wechatRefund?.outRefundNo || '');
  if (!outRefundNo) fail('该订单尚未发起原路退款', 409);

  const pay = sxfRefundClient(store, order, payClient, Number(order.wechatRefund?.refundCents));
  if (!pay.enabled) fail('在线支付未配置，无法查询退款', 503);

  let result;
  try {
    result = await pay.queryRefund(outRefundNo);
  } catch (error) {
    const code = error instanceof WechatPayError ? error.code : (error?.code || 'UNKNOWN');
    if (['REFUND_NOT_EXIST', 'ORDER_NOT_EXIST'].includes(code) || /^HTTP_404$/.test(code)) {
      return releaseOfflineWechatRefund(store, orderId, '渠道侧查不到该退款单，可重新发起', actor);
    }
    fail('查询退款结果失败：' + (error?.message || '未知错误'), 502);
  }

  return settleOfflineResult(store, orderId, result, actor);
}
