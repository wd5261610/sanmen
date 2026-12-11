/**
 * 未付款订单取消后的渠道侧收口。
 *
 * 为什么需要它：会员在小程序点了「在线支付」后返回取消订单，本地订单变 cancelled，
 * 但微信那张预支付单还挂着——只要它在有效期内，会员回到微信收银台照样能付款成功。
 * 于是出现「订单已取消、钱却被收走」的钱货两空。
 *
 * 处理顺序（两道防线）：
 *   1) 取消失效单据：本模块在本地取消的同时，尽快调用微信「关闭订单」接口；
 *   2) 迟到收款补救：万一关闭失败或钱已进来，由 pay-http.handleLateWechatPayment
 *      记实收并自动发起原路退款（详见该函数注释）。
 *
 * 只做「关闭」这一件外部动作，不改订单状态、不动库存与账目；
 * 失败只留痕，不阻断取消流程（本地取消必须成功，否则会员连取消都做不到）。
 */
import { createWechatPay, wechatPayConfigFromEnv } from './wechat-pay.mjs';

let client = null;
function payClient() {
  if (!client) client = createWechatPay(wechatPayConfigFromEnv());
  return client;
}
export const resetGuardClient = () => { client = null; };
/** 测试注入：替换支付客户端，避免真实调用微信接口 */
export const setGuardClient = instance => { client = instance; };

/** 已经向微信下过单的状态，只有它们才需要关闭 */
const openPayStates = new Set(['prepay', 'frozen']);

/**
 * 关闭一张在线支付单。
 * @returns {{closed:boolean, reason:string}} 失败原因写进审计，调用方可安全忽略
 */
export async function closeWechatOrder(store, orderId, actor = { subject: 'system' }) {
  const pay = payClient();
  if (!pay.enabled) return { closed: false, reason: 'wechat-pay-disabled' };
  try {
    await pay.closeOrder(orderId);
    store.audit(actor.subject, '关闭未付款订单的在线支付单，避免会员在订单取消后仍能付款', orderId);
    return { closed: true, reason: '' };
  } catch (error) {
    // 钱已经付成功了微信会拒绝关单，这种情况由「迟到收款」流程原路退回，这里只留痕
    const reason = error?.message || String(error);
    store.audit(actor.subject, '关闭在线支付单失败，如已收款将按迟到收款自动退款：' + reason, orderId);
    return { closed: false, reason };
  }
}

const flying = new Set();

/**
 * 取消订单时调用（在 store.transaction 内也可以安全调用）。
 * 真正的 HTTP 请求排在同步事务提交之后：SQL 事务是全同步的，
 * 而 await 出的微任务一定晚于当前同步块，不会出现「事务没提交就调微信」。
 */
export function scheduleCloseWechatOrder(store, order, actor) {
  if (!order?.id) return false;
  // 换过付款组合的订单，支付单号带 R 后缀（orderIdR2…），不能只按 order.id 判存在。
  if (store.all('suixingpayTrades').some(row => row.orderId === order.id)) return false;
  // 只有已经产生过预支付单的订单才需要关；从未点过在线支付的单不必打扰
  if (!openPayStates.has(String(order.wechatPayState || '')) && !order.wechatPrepayId) return false;
  const task = closeWechatOrder(store, order.id, actor).catch(() => ({ closed: false, reason: 'unhandled' }));
  flying.add(task);
  task.finally(() => flying.delete(task));
  return true;
}

/** 测试与停机收口用：等待所有飞行中的关单请求结束 */
export async function flushWechatGuards() {
  let guard = 0;
  while (flying.size && guard++ < 20) await Promise.allSettled([...flying]);
}
