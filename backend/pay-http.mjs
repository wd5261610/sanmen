import { chooseSxf, freezeSxf, sxfPrepay, paymentRecord, sxfAppId, querySxfPayment, closeSxfPayment, confirmedSxfPayment, sxfPayParamsFresh, SxfError } from './suixingpay.mjs';
import { randomDiscountEnabled } from './random-discount.mjs';
import { fail, orderAction, wechatOutRefundNo } from './domain.mjs';
import { applyOfflineWechatPayment } from './offline-stores.mjs';
import { postAccountExact } from './platform-accounts.mjs';
import { paymentSplit, policyForMethod } from './consumption-checkout.mjs';
import { discoverPaymentMethods, wholeCentUnits, barterArea, areaLabel } from './consumption-rules.mjs';
import { holdVouchers, consumeVouchers, spendableUnits } from './voucher-reservation.mjs';
import { spendableUnitsFor } from './voucher-buckets.mjs';
import { createWechatPay, wechatPayConfigFromEnv, wechatPayEnabled, WechatPayError, clampBytes } from './wechat-pay.mjs';
import { pushWechatRefund } from './wechat-refund.mjs';
import { recordPayNotify, clientIpOf } from './pay-notify-log.mjs';
import { isCashPromotion } from './group-promotion.mjs';
import { assertPromotionCashPayable, applyPromotionCashPayment } from './group-promotion-payments.mjs';
import { isSupplierOrder, submitSupplierOrder } from './supplier-order.mjs';

let client = null;
function payClient() {
  if (!client) client = createWechatPay(wechatPayConfigFromEnv());
  return client;
}
export const resetPayClient = () => { client = null; };
/** 测试注入：替换为带 mock fetcher 的客户端，避免联调时真实调用微信接口 */
export const setPayClient = instance => { client = instance; };

/**
 * 方案 A（只接纯现金订单）的判定：
 * 订单不含消费券、不含拼团权益、不属于特惠套餐，且金额为正。
 * 凡是有券/积分参与抵扣的订单，继续走现有内部记账，不进在线支付。
 *
 * 注意：必须检查 paymentPolicy 里的 electronicUnits / walletUnits，
 * 而不能只看 consumptionPayment 对象——后者在付款前本来就不存在，
 * 只看它会让「抵扣券 + 现金」的混合订单通过校验，从而按全额收款。
 */
export function isPlainCashOrder(order) {
  if (!order || Number(order.totalCents) <= 0) return false;
  if (order.promotionGroupId) return false;
  if (order.consumptionPayment) return false;
  if (order.promotionPayment) return false;
  if (order.cashPayment) return false;
  const policy = order.paymentPolicy;
  if (policy && ((policy.electronicUnits || 0) > 0 || (policy.walletUnits || 0) > 0)) return false;
  return true;
}

/** 微信应实收金额：有支付策略时取现金部分，并须与订单总额一致 */
export function wechatPayableCents(order) {
  // 选「全部现金」时抵扣券不参与，应收就是订单全额（不能回落到冻结策略的券后金额）
  if (order?.paymentMethod === 'cash') return Number(order?.totalCents || 0);
  const cash = order?.paymentPolicy?.cashCents;
  if (cash === undefined || cash === null) return Number(order?.totalCents || 0);
  return Number(cash);
}

/**
 * 商城订单能否走在线支付（2026-11-01 放开混合支付）。
 *
 * 与 isPlainCashOrder 的区别：后者只允许「一分券都不参与」的纯现金单；
 * 这里允许抵扣券 / 消费券先抵扣，渠道只收剩余的现金部分。
 * 券在**回调到账之后**才扣——钱没到手就先扣会员的券，用户放弃支付时会产生无谓的冲回。
 *
 * 仍然排除：历史余额模式、已支付过的单；拼团订单只有「抵扣券＋现金」模型才放行。
 */
export function isWechatPayableOrder(order) {
  if (!order || Number(order.totalCents) <= 0) return false;
  if (order.state !== 'unpaid') return false;
  if (order.promotionPayment || order.consumptionPayment || order.cashPayment) return false;
  if (order.paymentPolicy?.walletUnits) return false;
  // 易货专区只收抵扣券：现金恒为 0，本来靠「金额为 0」兜住，这里补一道专区硬闸，
  // 免得将来改了抵扣券比例就让易货单悄悄变成可在线收款的单。
  if (order.purchaseArea === barterArea || order.paymentPolicy?.area === barterArea) return false;
  // 拼团订单只有「40% 抵扣券＋60% 现金」这一种模型能在线收款；
  // v3（消费券）与 v2（余额）历史上就走账户付款，不能因为放开这道闸而改成向会员收现金。
  // 现金版只走随行付（不接微信直连），实际渠道闸门在 handleMemberPay 里按随行付商户配置拦。
  if (order.promotionGroupId && !isCashPromotion(order.paymentPolicy)) return false;
  return true;
}

/** 从 wechat_identities 取会员在本 AppID 下的 openid */
export function openidFor(store, memberId, appId) {
  if (!appId || !memberId) return '';
  const row = store.db.prepare('SELECT open_id FROM wechat_identities WHERE app_id=? AND member_id=?').get(appId, memberId);
  return row?.open_id || '';
}

const payChannels = ['wechat', 'huifu', 'suixingpay'];
const payChannelEnabled = name => {
  const key = `FHBOSS_PAY_${name.toUpperCase()}_ENABLED`;
  return process.env[key] !== '0' && process.env[key] !== 'false';
};

function resolvePayChannel(input, order, selection) {
  const promotionCash = Boolean(order.promotionGroupId) && isCashPromotion(order.paymentPolicy);
  if (promotionCash) {
    if (!selection) fail('渔家乐现金付款只支持随行付（商家未开通随行付，或本单已在其他渠道下单），请稍后重试或重新下单', 409);
    return 'suixingpay';
  }
  // 未显式指定通道时的兜底顺序（2026-12-07 修）：微信直连可用才走微信，
  // 否则只要本单能选出随行付/汇付账户就走随行付传输层。
  // 以前这里写死 'wechat'，微信商户号没下来时会员点支付直接 503，收银台却显示可付。
  const requested = String(input?.channel || process.env.FHBOSS_PAY_CHANNEL_DEFAULT || ''
    || (wechatPayEnabled() ? 'wechat' : selection ? 'suixingpay' : 'wechat')).trim().toLowerCase();
  if (!payChannels.includes(requested)) fail('支付通道不正确', 400);
  if (!payChannelEnabled(requested)) fail(`支付通道「${requested}」暂未开通`, 503);
  if (requested === 'suixingpay' && !selection) fail('当前订单不支持随行付支付', 409);
  // 汇付没有独立传输层：选到汇付账户就复用随行付那条链路，由 freezeSxf 按 channel='huifu' 落单。
  if (requested === 'huifu') {
    if (!selection) fail('当前订单不支持汇付支付', 409);
    return 'suixingpay';
  }
  return requested;
}

function validateOrderForPay(store, input, actor) {
  const memberId = actor?.subject;
  if (!memberId) fail('请登录会员', 401);
  const orderId = String(input?.orderId || '').trim();
  if (!orderId) fail('缺少订单号');
  const order = store.order(orderId);
  if (!order) fail('订单不存在', 404);
  if (order.memberId !== memberId) fail('无权支付该订单', 403);
  if (order.state !== 'unpaid') fail('该订单无需再支付');
  if (order.reviewStatus === 'pending') fail('该订单金额较大，需平台人工审核通过后再支付', 409);
  if (order.reviewStatus === 'rejected') fail('该订单未通过平台审核，已不能支付', 409);
  if (!isWechatPayableOrder(order)) fail('该订单不支持在线支付，请改用现有支付方式', 409);
  if (order.promotionGroupId) {
    const group = store.get('platformLotteryGroups', order.promotionGroupId);
    if (!group) fail('拼团不存在', 404);
    assertPromotionCashPayable(store, group, order, memberId);
  }
  return { memberId, order, orderId };
}

function resolvePayMethod(order, input) {
  const payMethod = String(input?.paymentMethod || order.paymentMethod || 'electronic-cash');
  if (payMethod !== 'electronic-cash') {
    // 好物优选与自营专区三种方式全开（2026-12-10 起同口径）；特惠套餐只额外开「全部现金」。
    const cashExit = order.purchaseArea === 'gifts' && payMethod === 'cash';
    if (order.purchaseArea !== 'benefits' && order.purchaseArea !== 'savings' && !cashExit) fail('该专区不支持所选支付方式', 409);
    if (!discoverPaymentMethods.includes(payMethod)) fail('支付方式不正确', 400);
  }
  return payMethod;
}

function computePaymentSplit(store, order, payMethod, orderId, memberId) {
  const split = paymentSplit(store, order, payMethod);
  const amountCents = split.cashCents;
  if (!Number.isInteger(amountCents) || amountCents <= 0) fail('该订单无需在线支付，请直接用账户付款', 409);
  if (amountCents > Number(order.totalCents)) fail('订单金额与支付策略不一致，请联系商家核对', 409);
  if (split.electronicUnits > spendableUnitsFor(store, memberId, order.purchaseArea || '', orderId)) fail('抵扣券不足：本板块只能用通用抵扣券，易货专用券请到易货专区使用', 409);
  return split;
}

function buildDescription(order) {
  const prefix = String(process.env.FHBOSS_WECHAT_PAY_DESC_PREFIX || '').trim();
  const first = order.items?.[0]?.name || '商品';
  const extra = (order.items?.length || 1) > 1 ? ` 等${order.items.length}件` : '';
  return clampBytes(`${prefix} ${first}${extra}`.trim(), 128);
}

/** 换付款组合时的新单号：订单号 + R序号（随行付只认 0-9A-Za-z_，不能用短横线） */
function nextOutTradeNo(store, orderId) {
  for (let n = 2; n <= 99; n++) {
    const candidate = orderId + 'R' + n;
    if (!paymentRecord(store, candidate)) return candidate;
  }
  return fail('该订单已生成过多张支付单，请取消订单后重新下单', 409);
}

/**
 * 关掉旧支付单，给「换了付款组合」的新单腾位置。
 *
 * 顺序不能反：**先查单确认真实状态，只有确认没收到钱才允许关单替换**。
 * 一旦渠道回「已付款」，立刻中止——否则同一单会被收两次钱。
 * 关单失败时再查一次单，把「其实已经付了」这种情形认出来，避免让会员反复重试。
 */
async function supersedeSxfTrade(store, trade, actor) {
  const retire = reason => {
    const latest = paymentRecord(store, trade.id) || trade;
    if (latest.state !== 'paid') {
      store.put('suixingpayTrades', latest.id, { ...latest, state: 'closed', payParams: null, closedAt: new Date().toISOString(), supersededReason: '付款组合变更' }, latest.version);
    }
    store.audit(actor?.subject || 'member', '变更付款组合，关闭原支付单 ' + trade.id + (reason ? '（' + reason + '）' : ''), trade.orderId);
  };
  // 从没拿到过支付参数（预下单没成功，或连渠道单都没落成）→ 会员不可能付过款。
  // 这种单子渠道可能压根不存在，去查单只会拿到「订单不存在」而把换组合卡死，直接本地作废。
  if (!trade.payParams && !trade.channelId) return retire('原单未生成支付参数');
  const paid = result => {
    try { return Boolean(confirmedSxfPayment(trade, result)); }
    catch { fail('原支付单状态异常，请刷新订单或联系平台核对', 409); }
  };
  let result = null;
  try { result = await querySxfPayment(store, trade); }
  catch (error) {
    if (!(error instanceof SxfError)) throw error;
    fail('原支付单状态尚未确认，请稍后重试；若已付款请直接刷新订单', 409);
  }
  if (paid(result)) fail('原支付单已付款成功，请刷新订单查看结果', 409);
  if (!['CLOSED', 'CANCELED'].includes(result.tranSts)) {
    let closed = false;
    try { closed = await closeSxfPayment(store, trade, trade.channelId || result.uuid); }
    catch (error) { if (!(error instanceof SxfError)) throw error; closed = false; }
    if (!closed) {
      let latest = null;
      try { latest = await querySxfPayment(store, trade); } catch { latest = null; }
      if (latest && paid(latest)) fail('原支付单已付款成功，请刷新订单查看结果', 409);
      fail('原支付单暂时无法关闭，请稍后重试或取消订单重新下单', 409);
    }
  }
  retire('');
}

/**
 * 会员端：POST /api/member/pay/prepay  { orderId, channel?, paymentMethod? }
 * 返回统一支付参数，支持 wechat / huifu / suixingpay 三通道。
 */
export async function handleMemberPay(store, parts, method, input, actor, ok) {
  if (parts[2] !== 'pay' || parts[3] !== 'prepay' || parts.length > 4) fail('支付接口不存在', 404);
  if (method !== 'POST') fail('请用 POST 请求支付接口');
  const pay = payClient();

  const { memberId, order, orderId } = validateOrderForPay(store, input, actor);
  const payMethod = resolvePayMethod(order, input);
  const split = computePaymentSplit(store, order, payMethod, orderId, memberId);
  // 随机立减只减现金部分，订单原始 totalCents 不动；立减在订单创建时已锁定，重复调起支付不重新随机。
  // 开关关掉时按 0 处理，避免「订单里锁了立减、预下单却按关停后的口径收款」造成金额对不上。
  const discountCents = randomDiscountEnabled() ? Math.min(Number(order.randomDiscountCents || 0), Math.max(0, split.cashCents - 1)) : 0;
  // 渠道只认实付：原价和抵扣券不进入支付单；按本次实际选择的支付方式计算，不能拿订单创建时的默认值。
  const amountCents = split.cashCents - discountCents;
  if (amountCents <= 0) fail('该订单无需在线支付，请直接用账户付款', 409);
  const selection = chooseSxf(store, order, order.id, order.shopId || '');
  const channel = resolvePayChannel(input, order, selection);

  // 换付款组合 / 旧单过期（2026-12-11）：同一订单此前生成过的渠道支付单，只要金额变了、已被关闭，
  // 或者 5 分钟支付参数已过期，就不能复用——先关旧单（有支付参数的才需要向渠道确认），
  // 再换一个新单号下单。金额没变、只是券与现金分摊变了的情形不惊动渠道，由 freezeSxf 就地更新快照。
  let outTradeNo = order.id;
  if (channel === 'suixingpay') {
    const previous = paymentRecord(store, String(order.wechatOutTradeNo || '')) || paymentRecord(store, order.id);
    if (previous && previous.kind === 'mall' && previous.orderId === order.id && previous.state !== 'paid') {
      const stale = previous.state === 'closed' || previous.amountCents !== amountCents
        || Boolean(previous.payParams) && !sxfPayParamsFresh(previous);
      if (stale) {
        if (previous.state !== 'closed') await supersedeSxfTrade(store, previous, actor);
        outTradeNo = nextOutTradeNo(store, order.id);
      }
    }
  }

  const description = buildDescription(order);
  const snapshot = { method: payMethod, electronicUnits: split.electronicUnits, consumptionUnits: split.consumptionUnits, voucherUnits: split.voucherUnits, cashCents: amountCents, grossCashCents: split.cashCents, randomDiscountCents: discountCents, totalCents: amountCents, grossCents: Number(order.grossCents || order.totalCents) };
  // 实际落地账户是汇付时，渠道标记要如实写 huifu，否则后台与退款按随行付查单会扑空。
  const cashChannel = selection?.channel === 'huifu' ? 'huifu' : channel;
  const baseResponse = { orderId, outTradeNo, amountCents, randomDiscountCents: discountCents, channel: cashChannel, split: { electronicUnits: split.electronicUnits, voucherUnits: split.voucherUnits, cashCents: amountCents, grossCashCents: split.cashCents } };

  if (channel === 'suixingpay') {
    const trade = store.transaction(() => {
      const current = store.order(order.id);
      if (!current || current.state !== 'unpaid') fail('订单已变化，请刷新', 409);
      const frozen = freezeSxf(store, selection, current, 'mall', outTradeNo, amountCents, snapshot);
      holdVouchers(store, { orderId: order.id, memberId, electronicUnits: split.electronicUnits, voucherUnits: split.voucherUnits + split.consumptionUnits });
      store.saveOrder({ ...current, orderAmountCents: amountCents, paymentMethod: payMethod, paymentTradeNo: outTradeNo, wechatOutTradeNo: outTradeNo, cashChannel, wechatPayState: 'prepay', wechatPaySnapshot: snapshot });
      return frozen;
    });
    const params = await sxfPrepay(store, trade, description, openidFor(store, memberId, sxfAppId(selection)));
    ok({ ...baseResponse, type: 'miniprogram', ...params });
    return;
  }

  // 微信直连（仅在微信支付已配置时才会走到这里）
  if (!pay.enabled) fail('在线支付暂未启用，请改用现有支付方式', 503);
  const openid = openidFor(store, memberId, process.env.FHBOSS_WECHAT_APPID || '');
  if (!openid) fail('未获取到微信身份，请重新登录后重试', 401);
  store.saveOrder({ ...store.order(order.id), cashChannel: 'wechat-direct' });
  let prepayId;
  try {
    ({ prepayId } = await pay.jsapiTransaction({ outTradeNo, description, amountCents, openid, attach: outTradeNo }));
  } catch (error) {
    if (error instanceof WechatPayError) fail('下单失败：' + error.message, 502);
    throw error;
  }
  holdVouchers(store, { orderId: order.id, memberId, electronicUnits: split.electronicUnits, voucherUnits: split.voucherUnits + split.consumptionUnits });
  store.saveOrder({
    ...store.order(order.id),
    orderAmountCents: amountCents,
    paymentMethod: payMethod,
    paymentTradeNo: outTradeNo,
    wechatPrepayId: prepayId,
    wechatOutTradeNo: outTradeNo,
    wechatPayState: 'prepay',
    wechatPaySnapshot: { ...snapshot, at: new Date().toISOString() }
  });
  ok({ ...baseResponse, type: 'miniprogram', ...pay.buildPayParams(prepayId) });
}

/**
 * 会员端 H5 支付入口：POST /api/member/pay/h5prepay  { orderId, channel?, paymentMethod? }
 * 目前兼容现有 prepay，未来可独立返回 H5 支付链接。
 */
export async function handleMemberH5Pay(store, parts, method, input, actor, ok) {
  if (parts[2] !== 'pay' || parts[3] !== 'h5prepay' || parts.length > 4) fail('支付接口不存在', 404);
  input = { ...(input || {}), clientType: 'h5' };
  return handleMemberPay(store, ['api', 'member', 'pay', 'prepay'], method, input, actor, ok);
}

/**
 * 在线支付结果回调：POST /api/pay/notify/wechat
 * 不需要登录态，靠验签保证来源。必须返回 { code: 'SUCCESS' }，否则微信会持续重发。
 */
export async function handlePayNotify(store, rawBody, headers = {}, ok) {
  const pay = payClient();
  // 回调日志：done 统一记账，保证每条通知（含验签失败、报文非法）都留痕。
  // 对接方靠这份日志自查「通知到没到」，不必登服务器翻 journalctl。
  const trace = { started: Date.now(), bodyBytes: Buffer.byteLength(rawBody || ''), ip: clientIpOf(headers) };
  const done = data => { recordPayNotify(store, { kind: 'pay', trace, result: data }); ok(data); return data; };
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

  if (paymentRecord(store, String(resource.out_trade_no || ''))) return done({ code: 'FAIL', message: '订单使用随行付通道' });
  return applyConfirmedCashPayment(store, resource, done);
}

export async function applyConfirmedCashPayment(store, resource, done, channel = 'wechat-pay') {
  const tradeState = String(resource.trade_state || '');
  if (tradeState && tradeState !== 'SUCCESS') return done({ code: 'FAIL', message: '支付未完成：' + tradeState });

  const outTradeNo = String(resource.out_trade_no || '');
  // 换过付款组合的订单单号带 R 后缀（orderIdR2…），不等于订单号，靠支付单记录反查订单。
  const frozenTrade = paymentRecord(store, outTradeNo);
  const order = store.order(outTradeNo) || (frozenTrade?.kind === 'mall' ? store.order(frozenTrade.orderId) : null);

  // 门店订单存在 offlineOrders（另一张表、另一套状态机），不能套用商城的 orderAction——
  // 门店单允许「消费券 + 现金」混合，落账时要同时扣券并生成核销码。
  if (!order) {
    let offline = null;
    try {
      offline = applyOfflineWechatPayment(store, outTradeNo, {
        transactionId: String(resource.transaction_id || ''),
        amountCents: Number(resource.amount?.total),
        paidAt: resource.success_time ? String(resource.success_time) : '',
        openid: resource.payer?.openid ? String(resource.payer.openid) : '',
        channel
      });
    } catch (error) {
      // 落账失败要让微信重试，但必须把原因写进响应，否则只能翻日志猜
      return done({ code: 'FAIL', message: '门店订单收款落账失败：' + (error?.message || 'unknown') });
    }
    if (!offline) return done({ code: 'FAIL', message: '订单不存在：' + outTradeNo });
    return done({ code: 'SUCCESS', message: '成功' });
  }

  // 订单已不是待支付（典型场景：用户在回调到达前取消了订单、订单已退款、同一笔钱重复到账），
  // 钱却在渠道侧真实收走了。这类「迟到/重复收款」必须原路退回，不能回 SUCCESS 了事——
  // 否则会员的钱没了、订单也没有，任何台账都对不上。
  if (order.state !== 'unpaid') {
    const late = handleLateWechatPayment(store, order, { transactionId: String(resource.transaction_id || ''), amountCents: Number(resource.amount?.total), paidAt: resource.success_time ? String(resource.success_time) : '', openid: resource.payer?.openid ? String(resource.payer.openid) : '' });
    if (late.code !== 'REFUND') return done({ code: late.code, message: late.message });
    try {
      await pushWechatRefund(store, late.refundId, 'wechat-pay-callback');
      return done({ code: 'SUCCESS', message: '订单已失效，收款已原路退回' });
    } catch (error) {
      // 退款没发出去：返回 FAIL 让微信重发，下一轮进来会命中幂等分支；
      // 本地补偿单停在 refunding，由退款自动对账继续重试，不会漏退。
      return done({ code: 'FAIL', message: '订单已失效，自动退款未成功：' + (error?.message || 'unknown') });
    }
  }

  const transactionId = String(resource.transaction_id || '');
  const paidAt = resource.success_time ? String(resource.success_time) : new Date().toISOString();
  const openid = resource.payer?.openid ? String(resource.payer.openid) : '';

  // 拼团（抵扣券＋现金）：走拼团自己的入团结账。
  // 不能套用商城的 confirm-payment——普通订单状态机不认 group_pending，
  // 而且拼团不发货、不自提码，走错分支会把待开奖的单推进成待发货。
  if (order.promotionGroupId && isCashPromotion(order.paymentPolicy)) {
    try {
      applyPromotionCashPayment(store, order, { amountCents: Number(resource.amount?.total), transactionId, paidAt, openid, channel });
    } catch (error) {
      return done({ code: 'FAIL', message: '拼团收款落账失败：' + (error?.message || 'unknown') });
    }
    return done({ code: 'SUCCESS', message: '成功' });
  }

  // 混合支付（券抵扣 + 现金）：渠道只收现金部分，券在钱到账后才扣。
  // 落账失败要让微信重试，但必须把原因写进响应，否则只能翻日志猜。
  try {
    store.transaction(() => {
      const settled = applyMallWechatPayment(store, order, { amountCents: Number(resource.amount?.total), transactionId, paidAt, openid });
      const saved = store.order(order.id);
      store.saveOrder({
        ...saved,
        wechatPayment: { transactionId, paidAt, amountCents: paidCentsOf(settled, order), openid, source: 'wechat-pay', channel, tradeState: 'SUCCESS', outTradeNo },
        wechatPayState: 'paid'
      });
      const cashCents = paidCentsOf(settled, order);
      store.put('ledger', store.id('ledger-'), {
        name: channel === 'huifu' ? '汇付实收' : channel === 'suixingpay' ? '随行付实收' : '渠道实收',
        orderId: order.id,
        // 混合支付时渠道只收现金部分，按实收记账，不能按订单总额虚增
        amount: String(Number(cashCents / 100).toFixed(2)),
        type: 'goods',
        note: `在线支付交易单号 ${transactionId}` + (cashCents !== Number(order.totalCents) ? '（混合支付，券抵扣部分不走微信）' : ''),
        paymentMethod: 'wechat',
        paymentSource: 'wechat-pay', channel,
        cashCents,
        grossCents: Number(order.wechatPaySnapshot?.grossCashCents ?? cashCents),
        discountCents: Number(order.wechatPaySnapshot?.randomDiscountCents ?? 0),
        electronicCents: Math.round((settled?.electronicUnits || 0) / 100),
        voucherCents: Math.round((settled?.voucherUnits || 0) / 100)
      });
    });
  } catch (error) {
    return done({ code: 'FAIL', message: '商城订单收款落账失败：' + (error?.message || 'unknown') });
  }
  // 供应链代发：这里已经在事务之外了，只做异步排队。
  // 绝不能塞进上面的 store.transaction —— 外部接口超时会把写锁拖住 15 秒，
  // 而且一旦它抛错，已收的钱会被回滚掉。失败只写进订单的 supplierOrder，不影响收款。
  if (isSupplierOrder(store, store.order(order.id))) {
    submitSupplierOrder(store, order.id).catch(error => console.error('供应链代发异常：', error?.message || error));
  }
  return done({ code: 'SUCCESS', message: '成功' });
}
function paidCentsOf(settled, order) {
  return Number(settled?.cashCents ?? wechatPayableCents(order));
}

/**
 * 迟到 / 重复的在线收款补偿。
 *
 * 场景：订单在本回调到达之前已经不是待支付（会员取消、已退款、走了别的渠道付款完成），
 * 但微信这笔钱实实在在收走了。此前这里直接回 SUCCESS「已处理」，
 * 结果是「钱扣了、订单没了、账上查不到」——会员投诉无据可查。
 *
 * 处理原则：钱必须先留痕、再原路退回，两步都不能静默跳过。
 *   ① 写 wechatPayment 与实收流水：没有它，后台和渠道账单永远对不上；
 *   ② 生成 type='compensation' 的补偿退款单并原路退回：
 *      复用售后退款的商户退款单号、回调、对账重试三条链路，但不改动订单自身状态——
 *      一张已取消的订单不能因为「多收了一笔钱又退回去」就被改写成交退款。
 *
 * @returns {{code:'SUCCESS'|'FAIL'|'REFUND', message:string, refundId?:string, cashCents?:number}}
 *   REFUND 表示本地已记账并建好补偿单，调用方须接着发起原路退款。
 */
export function handleLateWechatPayment(store, orderInput, trade = {}, actor = { role: 'admin', subject: 'wechat-pay-callback' }) {
  return store.transaction(() => {
    const order = store.order(orderInput?.id || '');
    if (!order) return { code: 'FAIL', message: '订单不存在' };
    if (order.source === 'synthetic') return { code: 'SUCCESS', message: '结构样本，忽略' };
    const transactionId = String(trade.transactionId || '');
    const stateLabel = { cancelled: '已取消', refunded: '已退款', completed: '已完成', commenting: '待评价', receiving: '待收货', shipping: '待发货' }[order.state] || order.state;
    const at = new Date().toISOString();
    // 幂等闸门：同一笔交易只见第一次。微信重发回调、会员重复走来都会命中这里。
    const existing = store.all('refunds').find(row => row.orderId === order.id && row.type === 'compensation' && String(row.transactionId || '') === transactionId);
    if (existing) return { code: 'SUCCESS', message: '已处理', refundId: existing.id, cashCents: Number(existing.wechatRefundCents || 0) };
    if (transactionId && order.wechatPayment?.transactionId === transactionId) return { code: 'SUCCESS', message: '已处理' };

    const expectedCents = Number.isInteger(order.wechatPaySnapshot?.cashCents) ? order.wechatPaySnapshot.cashCents : wechatPayableCents(order);
    const paidCents = Number(trade.amountCents);
    // 金额对不上时绝不记账：可能是被篡改的回调，也可能是别的单号串过来
    if (!Number.isSafeInteger(paidCents) || paidCents <= 0 || paidCents !== expectedCents) return { code: 'FAIL', message: '支付金额与订单应付现金不一致' };

    const paidAt = trade.paidAt || at;
    const openid = String(trade.openid || '');
    store.saveOrder({
      ...order,
      wechatPayment: { transactionId, amountCents: paidCents, paidAt, openid, source: 'wechat-pay', tradeState: 'SUCCESS', late: true },
      wechatPayState: 'paid',
      wechatLatePayment: { transactionId, amountCents: paidCents, paidAt, orderState: order.state, detectedAt: at }
    });
    store.put('ledger', store.id('ledger-'), {
      name: '渠道实收（订单已失效）',
      orderId: order.id,
      amount: (paidCents / 100).toFixed(2),
      type: 'goods',
      note: `订单${stateLabel}期间到达的在线收款，交易单号 ${transactionId}；已自动发起原路退回`,
      paymentMethod: 'wechat',
      paymentSource: 'wechat-pay',
      cashCents: paidCents
    });

    const refundId = store.id('refund-');
    store.put('refunds', refundId, {
      name: order.id, orderId: order.id, memberId: order.memberId, type: 'compensation',
      amount: (paidCents / 100).toFixed(2), refundCents: paidCents, wechatRefundCents: paidCents, wechatCashCents: paidCents,
      scope: 'full', items: [],
      reason: '订单' + stateLabel + '后到达的在线收款，系统自动原路退回',
      status: 'refunding', refundMode: 'wechat',
      outRefundNo: wechatOutRefundNo({ id: refundId }),
      refundRequestedAt: at, refundAttempts: 0, refundError: '',
      source: 'wechat-late-payment', transactionId, orderState: order.state
    });
    store.audit(actor.subject, '订单' + stateLabel + '后收到微信付款款 ¥' + (paidCents / 100).toFixed(2) + '，已生成自动原路退回补偿单', order.id);
    return { code: 'REFUND', refundId, cashCents: paidCents, message: '订单已失效，待原路退回' };
  });
}

/**
 * 商城订单在线支付落账（含混合支付）。
 *
 * 三条硬规则：
 * 1. 金额必须是「现金部分」，与预下单快照逐分比对——多收少收都拒绝，绝不放行。
 * 2. 券在**钱到账之后**才扣。预支付单最长 2 小时，期间会员可能把券花在别处，
 *    所以按快照扣、扣不动的部分记 shortfall 留痕由人工跟进，绝不静默吞掉。
 * 3. 幂等靠 order.state：非 unpaid 直接返回，微信重发不会重复扣券、重复发货。
 *
 * 返回本次实际扣账明细，供回调写流水。
 */
export function applyMallWechatPayment(store, order, trade = {}, actor = { role: 'admin', subject: 'wechat-pay-callback' }) {
  return store.transaction(() => {
    const snap = order.wechatPaySnapshot || {};
    const expectedCents = Number.isInteger(snap.cashCents) ? snap.cashCents : wechatPayableCents(order);
    const paidCents = Number(trade.amountCents);
    if (!Number.isSafeInteger(paidCents) || paidCents <= 0 || paidCents !== expectedCents) fail('在线支付金额与订单应付现金不一致', 409);
    if (order.state !== 'unpaid') return { duplicate: true, cashCents: paidCents };

    const member = store.get('members', order.memberId);
    if (!member) fail('会员不存在', 409);

    // 按订单所属专区取名（含易货专区）；缺 purchaseArea 的历史单才退回自营专区。
    const label = areaLabel(order.purchaseArea || 'savings');
    // 券额度一律按「可动用余额」算：余额里可能已被别的待支付订单冻结走一部分，
    // 那份额度不属于本次可扣的范围，硬扣会被账户层的冻结保护拦成 409、整个回调失败。
    const spendableElectronic = wholeCentUnits(spendableUnitsFor(store, order.memberId, order.purchaseArea || '', order.id));
    const spendableVoucher = wholeCentUnits(spendableUnits(store, order.memberId, 'currency_xfq', order.id));
    // 抵扣券：按快照扣，可动用不足的部分记 shortfall（钱已收到，订单必须能继续履约）
    const wantElectronic = Number(snap.electronicUnits ?? order.paymentPolicy?.electronicUnits ?? 0) || 0;
    const usedElectronic = Math.min(wantElectronic, spendableElectronic);
    // 消费券：券不足本就该转成现金，落账时仍按快照尽力扣
    const wantVoucher = Number(snap.voucherUnits || 0) || 0;
    // 特惠套餐的消费券按「消费券优先、能抵多少抵多少」分摊（2026-12-08），
    // 实际额度在预下单时就算定并写进快照——回调必须认快照，
    // 用冻结策略的配比额度会让「券不够、差额转现金」的单少扣或多扣券。
    const wantConsumption = Number(snap.consumptionUnits ?? order.paymentPolicy?.consumptionUnits ?? 0) || 0;
    const usedConsumption = Math.min(wantConsumption, spendableVoucher);
    const usedVoucher = Math.min(wantVoucher, spendableVoucher - usedConsumption);

    if (usedElectronic) postAccountExact(store, order.memberId, 'currency_cny', -usedElectronic, 'consumption_pay', order.id, label + '抵扣券付款（现金已到账）', actor, order.id, { area: order.purchaseArea || '' });
    if (usedConsumption) postAccountExact(store, order.memberId, 'currency_xfq', -usedConsumption, 'consumption_pay', order.id, label + '消费券付款（按商品配比，现金已到账）', actor);
    if (usedVoucher) postAccountExact(store, order.memberId, 'currency_xfq', -usedVoucher, 'consumption_pay', order.id, label + '消费券付款（现金已到账）', actor);

    // 先凭**本次付款凭证**落账，再推进订单状态：
    // confirm-payment 内部要按 receipt 判断是否能出自提核销码，
    // 顺序反了会出现「钱已到账但核销码生成不出来」的断点。
    const shortfall = { electronicUnits: wantElectronic - usedElectronic, voucherUnits: wantVoucher - usedVoucher, consumptionUnits: wantConsumption - usedConsumption };
    // 凭证按「本次选择的支付方式」生效的策略记：选全现金时抵扣券比例就是 0，
    // 但订单冻结策略不动，会员切回用券时比例还在。
    const tradePaidAt = trade.paidAt || new Date().toISOString();
    const receipt = { ...policyForMethod(order, snap.method || order.paymentMethod || 'electronic-cash'), electronicUnits: usedElectronic, voucherUnits: usedVoucher, consumptionUnits: usedConsumption, method: snap.method || order.paymentMethod || 'electronic-cash', tradeNo: String(trade.transactionId || ''), paidAt: tradePaidAt, source: 'wechat-pay', cashCents: paidCents, randomDiscountCents: Number(snap.randomDiscountCents || 0) };
    // wechatPayment 必须由这一步写死：它是退款、积分、认购凭证判断付款真伪的唯一依据，
    // 交给外面补写的话，任何绕过回调的入口（主动查单、补记账）都会留下「没有实收凭证」的半成品订单。
    store.saveOrder({
      ...order,
      consumptionPayment: receipt,
      voucherUnits: usedVoucher,
      wechatPayment: { transactionId: String(trade.transactionId || ''), amountCents: paidCents, paidAt: tradePaidAt, openid: String(trade.openid || ''), source: 'wechat-pay', tradeState: 'SUCCESS' },
      wechatPayState: 'paid',
      // 实际分摊单存一份：报表与对账要看「真的扣了多少券」，不能只看冻结比例。
      appliedPolicy: { ...receipt, cashCents: paidCents },
      ...(shortfall.electronicUnits || shortfall.voucherUnits || shortfall.consumptionUnits ? { voucherShortfall: shortfall } : {})
    });

    // 复用现有 confirm-payment 的状态流转（含自提码、积分发放），保证与人工确认收款完全一致。
    // __paySource 告知状态机「这是真实在线收款」，避免它再写一条「本地记账、未发生第三方资金交易」的流水。
    orderAction(store, order.id, 'confirm-payment', { __paySource: 'wechat-pay', __transactionId: String(trade.transactionId || '') }, actor);

    // 券已实扣（冻结时校验过额度，正常不会短少）；把预留转为已消费，不再占用可动用余额。
    consumeVouchers(store, order.id);
    // 直推转券不在收款时结算：2026-12-08 起统一改为履约确认（核销 / 签收）后触发，
    // 见 pickup.mjs 的 redeemPickupOrder 与 domain.mjs 的 receive 分支。
    if (shortfall.electronicUnits || shortfall.voucherUnits || shortfall.consumptionUnits) store.audit(actor.subject, '混合支付券额扣减不足，需人工跟进：抵扣券 ' + (shortfall.electronicUnits / 10000).toFixed(4) + ' 券、消费券 ' + ((shortfall.voucherUnits + shortfall.consumptionUnits) / 10000).toFixed(4) + ' 券', order.id);
    return { cashCents: paidCents, electronicUnits: usedElectronic, voucherUnits: usedVoucher, shortfall };
  });
}
