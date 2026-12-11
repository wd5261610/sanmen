/**
 * 发货上报的本地状态标记。
 * 本模块零依赖（不 import 任何业务模块），供 domain/pickup 安全引用，
 * 避免出现 domain -> shipping-report -> wechat-shipping -> domain 的循环依赖。
 */

/** 登记一次「待上报」，供异步任务消费 */
export function queueShippingUpload(order, patch = {}) {
  const prev = order?.wechatShippingPending || null;
  return {
    wechatShippingPending: {
      queuedAt: prev?.queuedAt || new Date().toISOString(),
      attempts: Number(prev?.attempts || 0),
      ...patch
    }
  };
}

/** 是否还有待上报任务 */
export function needsShippingUpload(order) {
  const pending = order?.wechatShippingPending;
  // terminal=true：微信已明确答复「这笔单不能再发货」（如已退款、已关闭、已用过重新发货机会）。
  // 再推只会持续打接口、刷日志、撞每日限额，保留标记仅供后台排查。
  return Boolean(pending) && pending.terminal !== true;
}

/** 上报成功后清除标记并落时间戳 */
export function shippingUploadDone(order) {
  const next = { ...order };
  delete next.wechatShippingPending;
  next.wechatShippingUploadedAt = new Date().toISOString();
  return next;
}

/**
 * 无需上报：全额抵扣券/消费券支付的订单根本没有微信支付单，
 * 微信侧也不存在「待发货」，继续排队只会每 30 秒空转一次。
 * 单独记一个 skipped 标记，后台能区分「没报」和「本来就不用报」。
 */
export function shippingUploadSkipped(order, reason = '') {
  const next = { ...order };
  delete next.wechatShippingPending;
  next.wechatShippingSkipped = { reason: String(reason || '无需上报').slice(0, 200), at: new Date().toISOString() };
  return next;
}

/** 上报失败：累计次数并记录原因，供重试与后台排查 */
export function shippingUploadFailed(order, reason = '', { terminal = false } = {}) {
  const prev = order?.wechatShippingPending || {};
  return {
    wechatShippingPending: {
      queuedAt: prev.queuedAt || new Date().toISOString(),
      attempts: Number(prev.attempts || 0) + 1,
      lastError: String(reason || '').slice(0, 200),
      lastAttemptAt: new Date().toISOString(),
      ...(terminal ? { terminal: true, terminalAt: new Date().toISOString() } : {})
    }
  };
}
