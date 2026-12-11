import { sxfRefundClient, paymentRecord } from './suixingpay.mjs';
/**
 * 原路退款编排（APIv3 原路退回）
 *
 * 为什么要单独一层：退款是「外部资金动作 + 本地账务」的混合流程，
 * 而 refundAction 是一个同步 SQLite 事务。把 HTTP 调用塞进事务会锁库数秒，
 * 回滚还会造成「钱已退、本地记录未变」的最坏结果。
 *
 * 因此拆成三段：
 *   1) 事务内冻结：refundAction 把售后单从 pending 推进到 refunding，并固定商户退款单号；
 *   2) 事务外请求：本模块调用微信，按返回状态决定「完成 / 处理中 / 失败」；
 *   3) 事务内落账：finishWechatRefund 只做一次，以售后单状态为幂等闸门，
 *      由「同步返回 SUCCESS」「退款回调」「主动查询」三个入口共用。
 *
 * 退款状态口径（与微信一致）：
 *   SUCCESS    退款成功（零钱通常即时，银行卡可能几小时）
 *   PROCESSING 退款处理中，只能等回调或主动查询
 *   CLOSED     退款关闭，钱未退出
 *   ABNORMAL   退款异常（原账户注销等），需到商户平台人工处理
 */
import { createWechatPay, wechatPayConfigFromEnv, WechatPayError } from './wechat-pay.mjs';
import { fail, refundAction, applyRefundSettlement, wechatRefundable, wechatOutRefundNo, wechatPendingCents } from './domain.mjs';
import { handleOfflineRefundNotify } from './offline-wechat-refund.mjs';
import { recordPayNotify, clientIpOf } from './pay-notify-log.mjs';
import { applySupplierReturn, isSupplierOrder } from './supplier-order.mjs';

let client = null;
function payClient() {
  if (!client) client = createWechatPay(wechatPayConfigFromEnv());
  return client;
}
export const resetRefundClient = () => { client = null; };
/** 测试注入：传入一个 createWechatPay 返回值（可带 mock fetcher） */
export const setRefundClient = instance => { client = instance; };

const who = subject => ({ role: 'admin', subject: subject || 'wechat-refund' });

/**
 * 结果「不确定」的错误码：请求可能已到达微信并创建了退款单，
 * 这类情况必须保留原退款单号重试，换号会导致重复退款。
 */
const uncertainCodes = new Set(['NETWORK_ERROR', 'SYSTEM_ERROR', 'FREQUENCY_LIMITED', 'BANK_ERROR', 'UNKNOWN']);
const isUncertain = code => uncertainCodes.has(code) || /^HTTP_5\d\d$/.test(code);

const refundStatusText = { SUCCESS: '退款成功', PROCESSING: '退款处理中', CLOSED: '退款已关闭', ABNORMAL: '退款异常' };

/**
 * 计算本次退款金额。
 * 微信要求 amount.total 恒为「原订单金额」（多次部分退款也一样），amount.refund 才是本次金额；
 * 因此 total 取订单总额，refund 取售后单上冻结的本次金额。
 * 含账户抵扣的订单现金与账户混付，渠道侧只能退现金那部分，金额需人工核对，直接拒绝。
 */
function refundAmounts(record, order) {
  // 渠道侧只认「那笔支付」的金额：混合支付时订单总额含券抵扣，
  // 而 amount.total 必须是微信实际收过的现金，否则微信会直接拒单。
  const paidCents = Number(order.wechatPayment?.amountCents ?? order.totalCents ?? 0);
  if (!Number.isInteger(paidCents) || paidCents <= 0) fail('订单渠道实收金额异常，无法退款', 409);
  const leftCents = wechatPendingCents(order);
  if (leftCents <= 0) fail('该订单的在线收款已全额退回，不能重复退款', 409);
  // 售后单上冻结的原路退款金额优先（refundAction 已按可退现金算好）；
  // 老数据没有这个字段时退回按订单金额取，并与可退余额取小，绝不超额。
  const frozen = Number(record.wechatRefundCents || 0);
  const applied = Number.isInteger(frozen) && frozen > 0 ? frozen : Number(record.refundCents || 0);
  const refundCents = Number.isInteger(applied) && applied > 0 ? Math.min(applied, leftCents) : leftCents;
  if (refundCents <= 0) fail('可退金额为 0，该订单可能已全额退款', 409);
  return { refundCents, totalCents: paidCents };
}

/** 只更新售后单字段，不触碰订单（事务内） */
function patchRefund(store, refundId, patch) {
  return store.transaction(() => {
    const record = store.get('refunds', refundId);
    if (!record) fail('售后记录不存在', 404);
    const next = { ...record, ...patch };
    store.put('refunds', refundId, next);
    return next;
  });
}

/** 结果不确定：保持 refunding，保留原退款单号，等查询或回调 */
function markUncertain(store, record, message) {
  return patchRefund(store, record.id, {
    status: 'refunding',
    refundError: String(message || '').slice(0, 300),
    refundAttempts: Number(record.refundAttempts || 0) + 1
  });
}

/**
 * 明确失败 / 渠道侧已关闭：退回待处理，清空退款单号。
 * 下次发起会生成新单号，避免复用微信已关闭的单号被拒。
 */
function releaseRefund(store, record, message, actor) {
  const next = patchRefund(store, record.id, {
    status: 'pending',
    refundError: String(message || '').slice(0, 300),
    outRefundNo: '',
    refundAttempts: Number(record.refundAttempts || 0) + 1
  });
  store.audit(actor.subject, '原路退款未完成，售后单退回待处理', record.id);
  return next;
}

/**
 * 落账：原路退款成功后，把本地订单与账目同步。
 * 幂等：已 approved 直接返回，不重复回补库存、不重复冲回积分与奖励。
 */
export function finishWechatRefund(store, refundId, wx, actor) {
  return store.transaction(() => {
    const record = store.get('refunds', refundId);
    if (!record) fail('售后记录不存在', 404);
    if (record.status === 'approved') return record;
    if (record.status !== 'refunding') fail('售后单不在退款处理中，无法落账', 409);
    const order = store.order(record.orderId);
    if (!order) fail('订单不存在', 404);
    // 迟到/重复收款的自动退款不是售后流程：只结算钱，不碰订单履约状态（详见 pay-http.handleLateWechatPayment）
    if (record.type === 'compensation') return settleCompensationRefund(store, record, order, wx, actor);
    // 拼团未中奖/未成团的现金本金退回同理：钱退回去，但订单事实是「未中奖」，
    // 不能被改写成 refunded——否则开奖记录与订单状态互相矛盾，财务对不上。
    if (record.type === 'group-principal') return settleGroupPrincipalRefund(store, record, order, wx, actor);
    const receipt = order.consumptionPayment;
    if (['suixingpay', 'huifu'].includes(wx?.channel) && order.wechatPayment?.channel === wx.channel && !order.paymentPolicy &&
        receipt?.source === 'wechat-pay' && receipt.electronicUnits === 0 && receipt.voucherUnits === 0 && !receipt.walletUnits &&
        Number.isSafeInteger(order.totalCents) && order.totalCents > 0 &&
        receipt.cashCents === order.totalCents && order.wechatPayment.amountCents === order.totalCents) {
      return applyRefundSettlement(store, record, { ...order, consumptionPayment: undefined }, actor || who('wechat-refund'), { wechat: wx });
    }
    return applyRefundSettlement(store, record, order, actor || who('wechat-refund'), { wechat: wx || {} });
  });
}

/**
 * 迟到 / 重复收款补偿单的落账。
 *
 * 与售后退款的关键差别：这张订单没有发生真实的履约，钱是「多收」的，
 * 所以不能回补库存、不能冲回积分奖励，也不能把已取消的订单改写成已退款——
 * 会员看到的仍应是自己取消的那张单，只是多了一笔「收款已原路退回」的记录。
 */
function settleCompensationRefund(store, record, order, wx = {}, actor) {
  const row = store.get('refunds', record.id) || record;
  if (row.status === 'approved') return row;
  const cashCents = Number(wx.refundCents || row.wechatRefundCents || order.wechatPayment?.amountCents || 0);
  if (!Number.isInteger(cashCents) || cashCents <= 0) fail('补偿退款金额异常，无法落账', 409);
  const at = new Date().toISOString();
  const entry = {
    refundId: String(wx.refundId || ''),
    outRefundNo: String(wx.outRefundNo || row.outRefundNo || ''),
    amountCents: cashCents,
    cashCents,
    refundedAt: String(wx.successTime || at),
    status: 'SUCCESS',
    source: 'wechat-pay'
  };
  store.saveOrder({
    ...order,
    wechatRefunds: [...(order.wechatRefunds || []), entry],
    wechatCompensationRefund: { ...entry, settledAt: at }
  });
  store.put('ledger', store.id('ledger-'), {
    name: '在线支付退款',
    orderId: order.id,
    amount: '-' + (cashCents / 100).toFixed(2),
    type: 'refund',
    note: `订单${row.orderState === 'cancelled' ? '已取消' : '非待支付'}状态下多收的款项已原路退回，商户退款单号 ${entry.outRefundNo}`,
    paymentSource: 'wechat-pay',
    cashCents
  });
  const settled = { ...row, status: 'approved', approvedAt: at, refundMode: 'wechat', refundCents: cashCents, wechat: entry, refundError: '', orderFullyRefunded: false, settledAt: at };
  store.put('refunds', row.id, settled);
  store.audit((actor || who('wechat-refund')).subject, '迟到/重复的在线收款已自动原路退回完成', row.id);
  return settled;
}

/**
 * 拼团现金本金退回的落账（未中奖 / 到期未成团）。
 *
 * 与 compensation 的区别：这笔钱本来就是会员付的货款，退的是「本金」而非「多收」；
 * 与售后退款的区别：订单没有退货、没有回补库存、不改写订单状态。
 * 所以只做三件事：记渠道退款明细、记一条退款流水、把退款单收口。
 */
function settleGroupPrincipalRefund(store, record, order, wx = {}, actor) {
  const row = store.get('refunds', record.id) || record;
  if (row.status === 'approved') return row;
  const cashCents = Number(wx.refundCents || row.wechatRefundCents || 0);
  if (!Number.isInteger(cashCents) || cashCents <= 0) fail('拼团本金退款金额异常，无法落账', 409);
  const at = new Date().toISOString();
  const entry = {
    refundId: String(wx.refundId || ''),
    outRefundNo: String(wx.outRefundNo || row.outRefundNo || ''),
    amountCents: cashCents,
    cashCents,
    refundedAt: String(wx.successTime || at),
    status: 'SUCCESS',
    source: 'wechat-pay',
    channel: String(wx.channel || '')
  };
  const pay = order.promotionPayment || {};
  store.saveOrder({
    ...order,
    wechatRefunds: [...(order.wechatRefunds || []), entry],
    // 本金退回完成标记：后续对账、预警页据此判断「这笔现金已经原路退回」
    promotionPayment: { ...pay, cashRefunded: true, cashRefundedAt: entry.refundedAt, cashRefundId: row.id }
  });
  store.put('ledger', store.id('ledger-'), {
    name: '在线支付退款',
    orderId: order.id,
    amount: '-' + (cashCents / 100).toFixed(2),
    type: 'refund',
    note: '拼团未中奖，现金本金原路退回，商户退款单号 ' + entry.outRefundNo,
    paymentSource: entry.channel === 'suixingpay' ? 'suixingpay' : 'wechat-pay',
    cashCents
  });
  // 通道要如实记：随行付收的单退的是随行付，写成微信会让对账按错渠道核账。
  const channel = entry.channel === 'suixingpay' ? 'suixingpay' : 'wechat';
  const settled = { ...row, status: 'approved', approvedAt: at, refundMode: channel, cashChannel: channel === 'suixingpay' ? 'suixingpay' : 'wechat-direct', refundCents: cashCents, wechat: entry, refundError: '', orderFullyRefunded: false, settledAt: at };
  store.put('refunds', row.id, settled);
  store.audit((actor || who('wechat-refund')).subject, '拼团现金本金已原路退回 ¥' + (cashCents / 100).toFixed(2) + (channel === 'suixingpay' ? '（随行付）' : '（微信支付）'), row.id);
  return settled;
}

/** 处理原路退款接口/查询接口返回的结果 */function supersededSxfRefund(store, record, pay) {
  if (!['suixingpay', 'huifu'].includes(pay.channel)) return null;
  const current = store.get('refunds', record.id);
  return current && (current.status !== 'refunding' || current.outRefundNo !== record.outRefundNo) ? current : null;
}

function settleWechatResult(store, previous, result, actor, pay) {
  const superseded = supersededSxfRefund(store, previous, pay);
  if (superseded) return superseded;
  const refundId = previous.id;
  const status = String(result.status || '');
  if (status === 'SUCCESS') return finishWechatRefund(store, refundId, result, actor);

  const record = store.get('refunds', refundId);
  if (!record) fail('售后记录不存在', 404);

  if (status === 'MANUAL_REVIEW') {
    return record.refundError === result.message ? record : patchRefund(store, refundId, { refundError: result.message });
  }
  if (status === 'PROCESSING') {
    return patchRefund(store, refundId, {
      status: 'refunding',
      refundError: '',
      wechat: {
        refundId: result.refundId || '',
        outRefundNo: result.outRefundNo || record.outRefundNo || '',
        amountCents: Number(result.refundCents || 0),
        status: 'PROCESSING',
        channel: result.channel || '',
        updatedAt: new Date().toISOString()
      }
    });
  }

  const label = refundStatusText[status] || status || '未知状态';
  return releaseRefund(store, record, '原路退款状态：' + label, actor);
}

/**
 * 发起原路退款（幂等：复用售后单上固定的商户退款单号）。
 * 返回落账后的售后单；PROCESSING 时返回的仍是 refunding 状态。
 */
export async function pushWechatRefund(store, refundId, subject) {
  const actor = who(subject);
  const record = store.get('refunds', refundId);
  if (!record) fail('售后记录不存在', 404);
  if (record.status === 'approved') return record;
  if (record.status !== 'refunding') fail('该售后单不在退款处理中，无法发起原路退款', 409);

  const order = store.order(record.orderId);
  if (!order) fail('订单不存在', 404);
  if (!wechatRefundable(order)) fail('该订单没有渠道实收记录，不能走原路退款', 409);

  const { refundCents, totalCents } = refundAmounts(record, order);
  const pay = sxfRefundClient(store, order, payClient, refundCents);
  if (!pay.enabled) {
    markUncertain(store, record, '在线支付未启用，退款未发起');
    fail('在线支付未配置，退款未发起', 503);
  }

  const outRefundNo = wechatOutRefundNo(record);
  const transactionId = String(order.wechatPayment?.transactionId || '');
  let result;
  try {
    result = await pay.createRefund({
      // 二选一：有渠道交易单号优先用它，否则用商户订单号（订单号即 out_trade_no）
      transactionId: transactionId || undefined,
      outTradeNo: transactionId ? undefined : String(order.wechatPayment?.outTradeNo || order.id),
      outRefundNo,
      reason: String(record.reason || '').slice(0, 80),
      refundCents,
      totalCents
    });
  } catch (error) {
    const superseded = supersededSxfRefund(store, record, pay);
    if (superseded) return superseded;
    const code = error instanceof WechatPayError ? error.code : (error?.code || 'UNKNOWN');
    const message = error?.message || '原路退款请求失败';
    if (isUncertain(code)) {
      markUncertain(store, record, message);
      fail('退款结果不确定（' + message + '）。请点「查询退款结果」核对，不要重复发起', 502);
    }
    releaseRefund(store, record, message, actor);
    fail('原路退款未成功：' + message, 502);
  }

  return settleWechatResult(store, record, result, actor, pay);
}

/** 主动查询退款结果（对账、回调丢失时的兜底） */
export async function syncWechatRefund(store, refundId, subject) {
  const actor = who(subject);
  const record = store.get('refunds', refundId);
  if (!record) fail('售后记录不存在', 404);
  if (record.status === 'approved') return record;
  const outRefundNo = String(record.outRefundNo || '');
  if (!outRefundNo) fail('该售后单尚未发起原路退款', 409);

  const pay = sxfRefundClient(store, store.order(record.orderId), payClient, Number(record.wechatRefundCents || record.refundCents));
  if (!pay.enabled) fail('在线支付未配置，无法查询退款', 503);

  let result;
  try {
    result = await pay.queryRefund(outRefundNo);
  } catch (error) {
    const superseded = supersededSxfRefund(store, record, pay);
    if (superseded) return superseded;
    const code = error instanceof WechatPayError ? error.code : (error?.code || 'UNKNOWN');
    if (code === 'REFUND_NOT_EXIST' || code === 'ORDER_NOT_EXIST' || /^HTTP_404$/.test(code)) {
      return releaseRefund(store, record, '渠道侧查不到该退款单，可重新发起', actor);
    }
    fail('查询退款结果失败：' + (error?.message || '未知错误'), 502);
  }

  return settleWechatResult(store, record, result, actor, pay);
}

/**
 * 退款结果回调：POST /api/pay/notify/wechat-refund
 * 与支付回调同样靠验签保证来源，必须回 { code: 'SUCCESS' }，否则微信会持续重发。
 */
export async function handleRefundNotify(store, rawBody, headers = {}, ok) {
  const pay = payClient();
  const trace = { started: Date.now(), bodyBytes: Buffer.byteLength(rawBody || ''), ip: clientIpOf(headers) };
  const done = data => { recordPayNotify(store, { kind: 'refund', trace, result: data }); ok(data); return data; };
  if (!pay.enabled) return done({ code: 'FAIL', message: '支付未启用' });

  const verified = pay.verifyNotify(headers, rawBody);
  trace.verified = verified.valid === true;
  trace.verifyReason = verified.valid ? '' : String(verified.reason || '');
  if (!verified.valid) return done({ code: 'FAIL', message: verified.reason });

  let body = null;
  try { body = JSON.parse(rawBody); } catch { return done({ code: 'FAIL', message: '报文不是合法 JSON' }); }
  trace.body = body;

  let resource = null;
  try { resource = pay.decryptResource(body.resource || {}); } catch (error) { return done({ code: 'FAIL', message: error.message }); }
  trace.resource = resource;

  const outRefundNo = String(resource.out_refund_no || '');
  const refundState = String(resource.refund_status || '');
  if (!outRefundNo) return done({ code: 'SUCCESS', message: '无退款单号，已忽略' });

  const row = store.all('refunds').find(item => item.outRefundNo === outRefundNo);
  if (row && paymentRecord(store, row.orderId)) return done({ code: 'FAIL', message: '订单退款使用随行付通道' });
  // 门店订单是独立表，没有售后单；按商户退款单号分流过去，落账与幂等由门店侧自己保证
  if (!row) {
    const offline = handleOfflineRefundNotify(store, resource, who('wechat-refund-callback'));
    if (offline) return done(offline);
    // 找不到对应记录时回 SUCCESS：数据已清理的情况下继续重发没有意义
    return done({ code: 'SUCCESS', message: '无对应售后单，已忽略' });
  }

  const actor = who('wechat-refund-callback');
  if (refundState === 'SUCCESS') {
    const wx = {
      refundId: String(resource.refund_id || ''),
      outRefundNo,
      refundCents: Number(resource.amount?.refund || 0),
      totalCents: Number(resource.amount?.total || 0),
      successTime: resource.success_time ? String(resource.success_time) : '',
      status: 'SUCCESS'
    };
    try {
      finishWechatRefund(store, row.id, wx, actor);
    } catch (error) {
      return done({ code: 'FAIL', message: error.message });
    }
    return done({ code: 'SUCCESS', message: '成功' });
  }

  if (['ABNORMAL', 'CLOSED'].includes(refundState) && row.status === 'refunding') {
    releaseRefund(store, row, '原路退款状态：' + (refundStatusText[refundState] || refundState), actor);
  }
  return done({ code: 'SUCCESS', message: '已记录' });
}

/**
 * 后台统一入口：把同步的 refundAction 与异步的原路退款串起来。
 * action: approve | reject | sync | retry
 * input.items 只在 approve 时生效：不传表示整单退，传了表示按件部分退款。
 */
export async function handleRefundAction(store, id, action, actor, input = {}) {
  const subject = actor?.subject || 'admin';
  if (action === 'sync') return syncWechatRefund(store, id, subject);
  if (action === 'retry') {
    // 人工放行：供应链卡住（对方迟迟不审、或拒绝了但我们决定照退）时，
    // 把售后单从等待态拉回 refunding 再退款，保留原退款单号，不会重复退。
    const waiting = store.get('refunds', id);
    if (waiting && ['awaiting-supplier', 'supplier-rejected'].includes(waiting.status)) {
      patchRefund(store, id, { status: 'refunding', manualReleaseAt: new Date().toISOString() });
    }
    return pushWechatRefund(store, id, subject);
  }

  // 供应链代发的单：钱不能先退。先推售后，等对方审核通过再由对账任务触发退款。
  const before = store.get('refunds', id);
  const target = before ? store.order(before.orderId) : null;
  const deferred = action === 'approve' && target && isSupplierOrder(store, target);

  const record = refundAction(store, id, action, actor, deferred ? { ...input, deferPayment: true } : input);

  if (deferred) {
    const applied = await applySupplierReturn(store, record.orderId, { refund: record });
    const fresh = store.get('refunds', id);
    if (!applied.ok && !applied.skipped) {
      store.put('refunds', id, {
        ...fresh,
        refundError: '供应链售后提交失败：' + String(applied.message || applied.error || '').slice(0, 200)
      });
    }
    return store.get('refunds', id);
  }

  let result = record;
  if (record && record.status === 'refunding') result = await pushWechatRefund(store, record.id, subject);
  return result;
}

/**
 * 等供应商审核的售后单：对方审核通过才退买家，拒绝就停住等人工。
 *
 * 业务口径（2026-12-02 定）：供应链代发单的退款必须放在最后一环——
 * 我方同意 → 推对方审核 → 对方退款成功 → 才原路退给买家。
 * 这样对方拒绝时我们不会已经把货钱垫出去。
 */
export async function settleDeferredRefunds(store, { subject = 'changecloud-auto' } = {}) {
  const RETURN_SUCCESS = new Set([3, 9, 13, 18]);
  const RETURN_REJECT = new Set([2, 4, 7, 10, 14, 17]);
  const REVIEW_TIMEOUT_MS = 48 * 3600 * 1000;
  const rows = store.all('refunds').filter(row => row.status === 'awaiting-supplier');
  const result = { settled: 0, rejected: 0, waiting: 0, errors: [] };

  for (const row of rows) {
    const order = store.order(row.orderId);
    const state = order?.supplierOrder || {};
    if (!state.returnSn) { result.waiting++; continue; }

    const status = Number(state.returnStatus || 0);
    if (RETURN_SUCCESS.has(status)) {
      const moved = store.transaction(() => {
        const fresh = store.get('refunds', row.id);
        if (!fresh || fresh.status !== 'awaiting-supplier') return null;
        const next = { ...fresh, status: 'refunding', supplierSettledAt: new Date().toISOString(), refundError: '' };
        store.put('refunds', row.id, next);
        return next;
      });
      if (!moved) continue;
      try {
        await pushWechatRefund(store, row.id, subject);
        result.settled++;
      } catch (error) {
        result.errors.push({ refundId: row.id, error: error?.message || 'unknown' });
      }
      continue;
    }

    if (RETURN_REJECT.has(status)) {
      store.put('refunds', row.id, {
        ...row,
        status: 'supplier-rejected',
        refundError: '供应商拒绝售后：' + (state.returnStatusName || status) + '，需人工决定是否仍退款'
      });
      result.rejected++;
      continue;
    }

    const waited = Date.now() - Date.parse(row.refundRequestedAt || row.approvedAt || 0);
    if (waited > REVIEW_TIMEOUT_MS && !String(row.refundError || '').includes('超过')) {
      store.put('refunds', row.id, { ...row, refundError: '供应商超过 48 小时未审核售后，需人工跟进（可在后台点「重试」强制退款）' });
    }
    result.waiting++;
  }
  return result;
}

/** 运营视角的退款状态，供后台列表展示 */
export function refundStatusLabel(record) {
  if (!record) return '';
  if (record.status === 'refunding') return record.refundError ? '退款待处理（有报错）' : '退款处理中';
  if (record.status === 'approved') return record.refundMode === 'wechat' ? '已原路退回' : '已同意';
  if (record.status === 'rejected') return '已拒绝';
  if (record.status === 'awaiting-supplier') return '等待供应商审核';
  if (record.status === 'supplier-rejected') return '供应商拒绝，待人工';
  return '待处理';
}
