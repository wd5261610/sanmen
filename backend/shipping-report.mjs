import { createWechatShipping, wechatShippingConfigFromEnv } from './wechat-shipping.mjs';
import { needsShippingUpload, shippingUploadDone, shippingUploadFailed, shippingUploadSkipped } from './shipping-state.mjs';

let client = null;
function shippingClient() {
  if (!client) client = createWechatShipping(wechatShippingConfigFromEnv());
  return client;
}
export const resetShippingClient = () => { client = null; };
/**
 * 注入客户端（单测用，也可用于按店铺切换不同 AppID 的场景）。
 * 生产路径由 shippingClient() 按环境变量懒加载，不需要显式调用。
 */
export const setShippingClient = instance => { client = instance || null; };

/**
 * 微信明确表示「这笔支付单不能再发货」的错误码。
 * 命中后重试毫无意义（已退款、已关闭、已用过重新发货机会），
 * 继续每 30 秒推一次只会空转接口、刷日志、撞每日调用上限。
 */
const terminalErrcodes = new Set([10060002, 10060003, 10060004, 10060005, 10060031, 268485195]);

/** 组装商品描述，微信限制 ≤120 字 */
export function buildItemDesc(order) {  const items = order?.items || [];
  const text = items.map(item => item.name || '').filter(Boolean).join('、');
  const suffix = items.length > 1 ? ` 共${items.length}件` : '';
  return `${text}${suffix}`.trim().slice(0, 120) || '商品';
}

/** 物流类型：自提 4，其余按快递 1 */
function logisticsTypeOf(order) {
  return order?.fulfillment === 'pickup' ? 4 : 1;
}

/**
 * 上报单个订单的发货信息。
 * 未配置 AppSecret 时直接跳过（skipped），不算失败，不产生待上报标记。
 *
 * 2026-12-09 修：汇付/随行付通道落账时 `wechatPayment.openid` 是空的
 * （渠道回执里没有 openid），原逻辑遇到空 openid 直接判终态，
 * 结果 10 笔真实在线支付单永远发不出去，微信侧资金一直冻结。
 * 正确做法：拿支付单号去问微信要 openid —— `get_order` 返回的
 * openid / order_state 才是权威值，比本地成员的 openid 更可靠。
 */
export async function uploadForOrder(store, order) {
  const c = shippingClient();
  if (!c.enabled) return { ok: false, skipped: true, reason: '未配置 AppSecret 或发货功能已关闭' };

  const payment = order.wechatPayment || {};
  const transactionId = String(payment.transactionId || '');
  // 全额抵扣券/消费券支付的订单没有微信支付单，微信侧也没有「待发货」，
  // 上报必然回 10060001。这类订单要明确标「无需上报」，不能当失败反复重试。
  if (!transactionId) return { ok: true, skipped: true, notApplicable: true, reason: '非微信支付订单，无需上报发货信息' };

  let openid = String(payment.openid || '');
  if (!openid) {
    if (typeof c.getOrder !== 'function') return { ok: false, terminal: true, reason: '缺少支付者 openid，且客户端不支持查单' };
    const located = await c.getOrder({ transactionId });
    const state = Number(located?.order?.order_state || 0);
    openid = String(located?.order?.openid || '');
    // order_state：1 待发货 / 2 已发货 / 3 确认收货 / 4 交易完成 / 5 已退款。
    // ≥2 说明微信侧这笔单已经走完或已关闭，再传只会拿 10060002 / 10060004。
    if (state >= 2) return { ok: true, alreadyShipped: true, reason: `微信侧非待发货（state=${state}）`, orderState: state };
    if (!openid) return { ok: false, terminal: true, reason: '微信侧未返回支付者 openid，无法上报' };
  }

  const logisticsType = logisticsTypeOf(order);
  let expressCompany = '';
  if (logisticsType === 1) {
    if (!String(order.trackingNo || '').trim()) return { ok: false, terminal: true, reason: '运单号为空' };
    const resolved = await c.resolveCourier(String(order.carrier || '').trim());
    expressCompany = resolved?.id || '';
    if (!expressCompany) return { ok: false, terminal: true, reason: `未能识别快递公司「${order.carrier || '空'}」` };
  }

  const result = await c.uploadShippingInfo({
    transactionId,
    outTradeNo: String(order.paymentTradeNo || order.id || ''),
    mchid: process.env.FHBOSS_WECHAT_MCHID || '',
    logisticsType,
    trackingNo: String(order.trackingNo || ''),
    expressCompany,
    itemDesc: buildItemDesc(order),
    openid,
    contact: String(order.address?.phone || '')
  });
  return result;
}

/** 把一次上报结果写回订单；调用方（异步触发 / 定时重试 / 补推脚本）共用 */
export function persistShippingResult(store, order, result) {
  const fresh = store.order(order.id);
  if (!fresh) return null;
  try {
    if (result?.ok && result.notApplicable) store.saveOrder(shippingUploadSkipped(fresh, result.reason || '无需上报'));
    else if (result?.ok) store.saveOrder(shippingUploadDone(fresh));
    else if (!result?.skipped) store.saveOrder({ ...fresh, ...shippingUploadFailed(fresh, result?.reason || '上报失败', { terminal: result?.terminal === true }) });
    // 跳过（未配置 AppSecret / 功能被环境变量关闭）时**保留待上报标记**：
    // 早先这里会把标记清掉，等于把「还没上报」当成「已经报完」，
    // 等配置补齐、功能打开时也补不回来了，微信侧会一直显示待发货。
    // 保留标记后由 30 秒一轮的定时任务自动补推，配置好即生效。
  } catch { /* 状态回写失败不抛给调用方 */ }
  return store.order(order.id);
}


/** 微信答复「这笔单已发过货」，等价于成功，不必再传一次 */
const alreadyShippedErrcodes = new Set([10060002]);

/** 把异常收敛成统一结果：已发货算成功，查不到单要人工核对，其余按可重试/终态分流 */
function normalizeError(error) {
  const errcode = Number(error?.errcode);
  if (alreadyShippedErrcodes.has(errcode)) return { ok: true, alreadyShipped: true, reason: '微信侧已发货' };
  if (errcode === 10060001) {
    return { ok: false, terminal: true, reason: '微信侧查不到该支付单（可能不是本小程序下的微信支付），需人工核对' };
  }
  return { ok: false, reason: error?.message || '上报失败', terminal: terminalErrcodes.has(errcode) };
}

/**
 * 订单动作之后触发上报：异步执行，绝不阻塞发货/核销本身。
 * 上报失败仅写标记，由定时任务重试。
 */
export function reportPendingShipping(store, order) {
  if (!order?.id || !needsShippingUpload(order)) return;
  const run = async () => {
    let result;
    try { result = await uploadForOrder(store, order); }
    catch (error) { result = normalizeError(error); }
    persistShippingResult(store, order, result);
  };
  run();
}

/** 运力 ID 下拉数据。优先微信接口，失败回落到内置表，任何异常都不得影响发货表单。 */
export async function listShippingCouriers({ refresh = false } = {}) {
  try {
    return await shippingClient().deliveryCompanies({ refresh });
  } catch (error) {
    return { source: 'fallback', list: [], error: error.message };
  }
}

/** 定时任务：扫描并重推所有待上报订单 */
export async function retryPendingShippings(store, limit = 20) {
  const rows = (store.orders?.() || []).filter(needsShippingUpload).slice(0, limit);
  const results = [];
  for (const order of rows) {
    let result;
    try { result = await uploadForOrder(store, order); }
    catch (error) { result = normalizeError(error); }
    persistShippingResult(store, order, result);
    results.push({ orderId: order.id, ok: Boolean(result.ok), skipped: Boolean(result.skipped), terminal: result.terminal === true, reason: result.reason || '' });
  }
  return results;
}
