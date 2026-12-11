/**
 * 支付回调日志：给对接方一个「通知到没到、验签过没过」的自查通道。
 *
 * 为什么要有它：
 * 支付公司联调时 90% 的时间在问「我发的通知你们收到了吗、为什么返回 FAIL」。
 * 以前这件事只能翻服务器 journalctl，于是对方自然要求登机器 —— 而这等价于要 root。
 * 把回调落成结构化日志 + 一个只读令牌查询接口，对方自己就能查到答案，
 * 完全不需要碰服务器、也不需要后台账号。
 *
 * 脱敏原则：
 * - openid 只留首尾各 4 位，对方只需确认「这笔是不是我的单」，不需要用户身份；
 * - 不整体保存原始报文（报文里有加密 resource，存了也没法读，反而扩大泄露面）；
 * - 只存解析出的业务关键字段，够定位问题即可。
 */

import { randomBytes } from 'node:crypto';

export const payNotifyLogsKind = 'payNotifyLogs';
export const payLogTokenKey = 'payNotifyLogToken';

/** 只保留最近 N 条，避免回调越积越多把库撑大。 */
export const PAY_LOG_RETENTION = 2000;

const clip = (value, max = 200) => {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, max);
};

/** openid 脱敏：保留首尾各 4 位，中间打码。太短的整个打码。 */
export function maskOpenid(value) {
  const text = clip(value, 128);
  if (!text) return '';
  if (text.length <= 8) return '****';
  return text.slice(0, 4) + '****' + text.slice(-4);
}

/** 从请求头里取真实来源 IP：nginx 反代会带 x-forwarded-for。 */
export function clientIpOf(headers = {}) {
  const forwarded = headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = String(raw || headers['x-real-ip'] || headers['cf-connecting-ip'] || '').split(',')[0].trim();
  return clip(first, 60);
}

/**
 * 记一条回调日志。
 *
 * @param {object} store
 * @param {object} input
 *   { kind:'pay'|'refund', trace:{ started, bodyBytes, ip, verified, verifyReason, body, resource }, result:{ code, message }, error }
 */
export function recordPayNotify(store, input = {}) {
  // 日志本身绝不能把主流程搞挂：任何异常都吞掉。
  try {
    const trace = input.trace || {};
    const resource = trace.resource || {};
    const body = trace.body || {};
    const result = input.result || {};
    const amount = resource.amount || {};
    const at = new Date(trace.started || Date.now()).toISOString();
    const row = {
      at,
      kind: input.kind === 'refund' ? 'refund' : 'pay',
      ip: clip(trace.ip, 60),
      bodyBytes: Number(trace.bodyBytes || 0),
      verified: trace.verified === true,
      verifyReason: clip(trace.verifyReason, 200),
      eventType: clip(body.event_type, 60),
      outTradeNo: clip(resource.out_trade_no, 64),
      outRefundNo: clip(resource.out_refund_no, 64),
      transactionId: clip(resource.transaction_id, 64),
      tradeState: clip(resource.trade_state, 32),
      refundStatus: clip(resource.refund_status, 32),
      amountCents: Number(amount.total || amount.refund || 0),
      openidMasked: maskOpenid(resource.payer?.openid),
      resultCode: clip(result.code, 20),
      resultMessage: clip(result.message, 300),
      durationMs: Math.max(0, Date.now() - Number(trace.started || Date.now())),
      error: clip(input.error?.message, 300)
    };
    const saved = store.put(payNotifyLogsKind, store.id('pnl-'), row);
    maybePrune(store);
    return saved;
  } catch {
    return null;
  }
}

/**
 * 只读令牌：给对接方查询用的长期凭据。
 *
 * 为什么不直接开后台账号：
 * 后台账号能看到会员手机号、收货地址、商家结算银行卡；而对方只需要看回调。
 * 一个只能读一类脱敏数据的 token，权限边界清晰、随时可吊销、不需要改密码流程。
 */
export function payLogToken(store) {
  const value = store.setting(payLogTokenKey);
  return typeof value?.token === 'string' ? value.token : '';
}

export function ensurePayLogToken(store, actor = 'system') {
  const existing = store.setting(payLogTokenKey);
  if (existing?.token) return existing;
  return rotatePayLogToken(store, actor);
}

export function rotatePayLogToken(store, actor = 'admin') {
  const value = {
    token: randomBytes(24).toString('hex'),
    createdAt: new Date().toISOString(),
    createdBy: actor
  };
  store.setting(payLogTokenKey, value);
  store.audit(actor, '轮换支付回调只读令牌', 'settings/' + payLogTokenKey);
  return value;
}

/** 常量时间比较，避免逐字符比对泄漏长度信息。 */
export function verifyPayLogToken(store, token) {
  const current = payLogToken(store);
  if (!current || !token) return false;
  const given = String(token);
  if (given.length !== current.length) return false;
  let diff = 0;
  for (let index = 0; index < current.length; index += 1) diff |= current.charCodeAt(index) ^ given.charCodeAt(index);
  return diff === 0;
}

/** 管理员视角：全字段（已脱敏，但含 IP、耗时等排查信息）。 */
export function queryPayNotifyLogs(store, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200);
  const since = clip(options.since, 40);
  const outTradeNo = clip(options.outTradeNo, 64);
  const kind = clip(options.kind, 10);
  let rows = store.all(payNotifyLogsKind);
  if (since) rows = rows.filter(row => String(row.at) >= since);
  if (outTradeNo) rows = rows.filter(row => row.outTradeNo === outTradeNo || row.outRefundNo === outTradeNo);
  if (kind === 'pay' || kind === 'refund') rows = rows.filter(row => row.kind === kind);
  rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const stats = { total: rows.length, success: 0, failed: 0 };
  for (const row of rows) {
    if (row.resultCode === 'SUCCESS') stats.success += 1;
    else stats.failed += 1;
  }
  return { rows: rows.slice(0, limit), stats, retention: PAY_LOG_RETENTION };
}

/**
 * 对接方视角：去掉与他们对账无关的字段。
 * 保留 IP —— 他们需要判断「这条通知是不是自己服务器发的」，这属于他们的合法排查信息。
 */
export function vendorPayLogView(store, options = {}) {
  const { rows, stats } = queryPayNotifyLogs(store, options);
  return {
    stats,
    rows: rows.map(row => ({
      at: row.at,
      kind: row.kind,
      ip: row.ip,
      verified: row.verified,
      verifyReason: row.verifyReason,
      eventType: row.eventType,
      outTradeNo: row.outTradeNo,
      outRefundNo: row.outRefundNo,
      transactionId: row.transactionId,
      tradeState: row.tradeState,
      refundStatus: row.refundStatus,
      amountCents: row.amountCents,
      resultCode: row.resultCode,
      resultMessage: row.resultMessage,
      durationMs: row.durationMs
    }))
  };
}

/** 超量裁剪：只保留最新 PAY_LOG_RETENTION 条。 */
export function prunePayNotifyLogs(store) {
  try {
    const rows = store.all(payNotifyLogsKind);
    if (rows.length <= PAY_LOG_RETENTION) return 0;
    const sorted = rows.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const drop = sorted.slice(PAY_LOG_RETENTION);
    for (const row of drop) store.remove(payNotifyLogsKind, row.id);
    return drop.length;
  } catch {
    return 0;
  }
}

// 每 50 条才检查一次存量：prunePayNotifyLogs 要全量读一遍再排序，
// 每条回调都跑会让高频回调场景退化成 O(n²)。
let pruneTick = 0;
function maybePrune(store) {
  pruneTick += 1;
  if (pruneTick % 50 !== 0) return 0;
  return prunePayNotifyLogs(store);
}
