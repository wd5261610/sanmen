import { chooseSxf, freezeSxf, sxfPrepay, sxfAppId, stableNo, offlinePaymentScope } from './suixingpay.mjs';
/**
 * 门店订单（offlineOrders / OFF- 前缀）的在线支付下单。
 *
 * 为什么不复用 pay-http.mjs：
 *   商城 orders 与门店 offlineOrders 是两张表、两套状态机（门店单状态由 events 推导），
 *   金额口径也不同——门店单允许「消费券 + 现金」混合，渠道只收 cashCents 现金部分，
 *   而商城的 isPlainCashOrder 明确拒绝含券订单。共用同一套状态机会把两边账都做乱。
 *
 * 两边共用的是同一个在线支付客户端（wechat-pay.mjs）与同一份验签/解密逻辑，
 * 回调也走同一个 /api/pay/notify/wechat，由 pay-http 按单号前缀分流到本模块的落账函数。
 *
 * 依赖方向：pay-http.mjs → 本模块 → offline-stores.mjs，保持单向避免循环引用，
 * 因此 openidFor 在这里本地实现（查询逻辑与 pay-http 中的那份一致）。
 */
import { fail } from './domain.mjs';
import { accountUnits } from './account-amount.mjs';
import { createWechatPay, wechatPayConfigFromEnv, WechatPayError, clampBytes } from './wechat-pay.mjs';
import { offlinePaymentModel, offlineStateAt, offlineWechatOutTradeNo } from './offline-stores.mjs';

let client = null;
function payClient() {
  if (!client) client = createWechatPay(wechatPayConfigFromEnv());
  return client;
}
/** 测试用：替换支付客户端，避免真实调用微信接口 */
export const setOfflinePayClient = instance => { client = instance; };
export const resetOfflinePayClient = () => { client = null; };

/** 从 wechat_identities 取会员在本 AppID 下的 openid（与 pay-http.openidFor 等价） */
function openidFor(store, memberId, appId) {
  if (!appId || !memberId) return '';
  const row = store.db.prepare('SELECT open_id FROM wechat_identities WHERE app_id=? AND member_id=?').get(appId, memberId);
  return row?.open_id || '';
}

/**
 * 门店订单预支付：POST /api/member/offline/orders/:id/prepay
 * 返回 { orderId, outTradeNo, amountCents, timeStamp, nonceStr, package, signType, paySign }
 */
export async function prepayOfflineOrder(store, memberId, orderId, actor) {
  const order = store.get('offlineOrders', orderId);
  if (!order || order.memberId !== memberId) fail('订单不存在', 404);
  if (offlineStateAt(order) !== 'unpaid') fail('该订单无需再支付，请刷新后查看最新状态', 409);
  if (order.paymentModel !== offlinePaymentModel) fail('历史门店付款规则已停用，请取消后重新下单', 410);
  if (!Number.isInteger(order.cashCents) || order.cashCents <= 0) fail('本单没有现金部分，请用消费券账户付款', 409);

  const pay = payClient();
  const sxfNo = stableNo('OFFS', order.id);
  const scope = offlinePaymentScope(order.storeId);
  const selection = chooseSxf(store, order, sxfNo, scope);
  if (!selection && !pay.enabled) fail('在线支付暂未启用，请联系平台', 503);

  // 券可能已被花掉：付款前先校验一次，避免用户付完钱才发现券不足
  const m = store.get('members', memberId);
  if (!m || m.status !== 'normal') fail('账号不可用', 403);
  if (accountUnits(m.consumption || 0) < order.consumptionUnits) fail('账户可用消费券已变化，请取消订单后重新下单', 409);

  const openid = openidFor(store, memberId, selection ? sxfAppId(selection) : process.env.FHBOSS_WECHAT_APPID || '');
  if (!openid) fail('未获取到微信身份，请重新登录后重试', 401);

  // 商户单号由订单 id 派生且固定：重复点支付、关掉重进都复用同一个单号，渠道侧不会重复下单
  const outTradeNo = order.wechatOutTradeNo || offlineWechatOutTradeNo(order.id);
  const prefix = String(process.env.FHBOSS_WECHAT_PAY_DESC_PREFIX || '').trim();
  const description = clampBytes((prefix + ' ' + order.productName + (order.quantity > 1 ? ' ×' + order.quantity + '份' : '')).trim(), 128);

  if (selection) {
    const trade = store.transaction(() => {
      const current = store.get('offlineOrders', order.id);
      if (!current || offlineStateAt(current) !== 'unpaid') fail('订单已变化，请刷新', 409);
      const frozen = freezeSxf(store, selection, current, 'offline', sxfNo, order.cashCents, { consumptionUnits: order.consumptionUnits });
      if (current.wechatOutTradeNo !== sxfNo) store.put('offlineOrders', order.id, { ...current, wechatOutTradeNo: sxfNo, wechatPayState: 'prepay' }, current.version);
      return frozen;
    });
    return { orderId, outTradeNo: sxfNo, amountCents: order.cashCents, ...await sxfPrepay(store, trade, description, openid) };
  }
  const current = store.get('offlineOrders', order.id);
  const pinned = current.cashChannel === 'wechat-direct' ? current : store.put('offlineOrders', order.id, { ...current, cashChannel: 'wechat-direct' }, current.version);
  let prepayId;
  try {
    ({ prepayId } = await pay.jsapiTransaction({ outTradeNo, description, amountCents: order.cashCents, openid, attach: order.id }));
  } catch (error) {
    if (error instanceof WechatPayError) fail('下单失败：' + error.message, 502);
    throw error;
  }

  // 记录商户单号，回调据此反查订单；预支付单号仅供排查，不参与对账
  store.put('offlineOrders', order.id, {
    ...pinned,
    wechatOutTradeNo: outTradeNo,
    wechatPrepayId: prepayId,
    wechatPayState: 'prepay',
    wechatPayerOpenid: openid,
    wechatPrepayAt: new Date().toISOString()
  }, pinned.version);

  return { orderId: order.id, outTradeNo, amountCents: order.cashCents, ...pay.buildPayParams(prepayId) };
}
