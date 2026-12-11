/**
 * 订单履约与售后期的唯一口径（只读规则，不依赖任何外部接口）。
 *
 * 背景：平台曾把「全平台统一 7 天」当成售后期，但两类订单的最短履约路径完全不同——
 *   ① 普通自提：核销即完成，顾客当场验货，售后入口关掉才是合理的；
 *   ② 普通配送：快递送到才开始算 7 天无理由退货期，期满自动确认收货；
 *   ③ 拼团：仍有自己的支付/奖励/售后合同，暂保持不变。
 *
 * 配送单的完整时间轴（2026-11-24 口径）：
 *
 *   发货 ──(运输 transitDays 天)──> 视为快递签收 ──(退货期 returnWindowDays 天)──> 自动确认收货
 *
 *   - **确认收货 = 无理由退货权的终点**。会员主动点确认收货，视为认可货没问题，
 *     立刻终结退货权并发放赠送权益；系统满期自动确认，效果完全一样。
 *   - 自动确认收货的时点因此等于「发货 + 运输天数 + 退货期」，默认 3 + 7 = 10 天。
 *   - 为什么不按真实快递签收算：本系统只向微信上报发货信息，拿不到快递轨迹与签收回调
 *     （见 wechat-shipping.mjs）。运输天数是一个可调常量，接入物流查询后把
 *     「发货 + transitDays」换成真实签收时间即可，其余规则不用动。
 *
 * 规则来源：docs/plans/2026-10-29-order-lifecycle-t3a.md，2026-11-24 按上述口径修订：
 *   - 首次签收时间仍是换货、二次签收都不能重置的锚点；
 *   - 缺失或非法的时间不允许用付款时间、创建时间去「推测」成熟；
 *   - 本模块只算时间，不写任何资产、不推进订单状态。
 */
export const afterSaleDays = Object.freeze({ delivery: 7, pickup: 0, group: 7 });
/** 默认运输天数：发货到「视为快递签收」的间隔，用于推算退货期起点 */
export const transitDays = 3;
/** 配送单无理由退货期天数（从视为快递签收那天起算） */
export const returnWindowDays = afterSaleDays.delivery;
/**
 * 发货后多少天未确认收货，系统自动确认收货（= 退货期满）。
 *
 * 为什么必须有：履约确认是赠送权益的发放前提，而「确认收货」是会员才会主动点的动作。
 * 会员收到货就不管小程序了是常态，这些单会永远停在待收货——货已经交付、钱已经收到，
 * 权益却一直不发，投诉全部落到客服头上。满期自动确认把这条路补齐。
 */
export const autoReceiveDays = transitDays + returnWindowDays;
const day = 86400000;
const time = value => typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;

export const isGroupOrder = order => Boolean(order && (order.promotionPayment || order.promotionGroupId || order.orderType === 'group-promotion'));

/** 履约模式：pickup / delivery / group，取不到返回 ''（此时不套售后期规则） */
export function lifecycleMode(order) {
  if (isGroupOrder(order)) return 'group';
  if (order.fulfillment === 'pickup' || order.pickupReceipt) return 'pickup';
  if (order.fulfillment === 'delivery' || order.shippedAt) return 'delivery';
  return '';
}

/**
 * 首次签收时间。
 * order.firstReceivedAt 是换货后也不会被覆盖的原始时点。
 */
export function firstReceiptTime(order) {
  return time(order.firstReceivedAt || order.receivedAt || order.pickupReceipt?.at);
}

/**
 * 履约确认时刻：自提核销 / 配送签收（含满期自动签收）。
 *
 * 2026-12-08 用户定：**所有权益（旅游券、直推转券、认购凭证）都在这一刻生效**，
 * 付款只代表钱到账，不代表货已交付。没履约确认一律返回空串，不给任何默认时点——
 * 用付款时间兜底会把「已付款未提货」的单一律算成已履约，权益提前发放。
 */
export function fulfillmentConfirmedAt(order) {
  const at = firstReceiptTime(order);
  return Number.isFinite(at) ? new Date(at).toISOString() : '';
}
/** 是否已完成履约确认（自提核销 / 配送签收） */
export const fulfillmentConfirmed = order => Boolean(fulfillmentConfirmedAt(order));

/** 配送单「视为快递签收」的时刻：拿不到真实签收，用发货时间 + 运输天数近似 */
export function deliveryReceivedEstimate(order) {
  const shipped = time(order.shippedAt);
  return Number.isFinite(shipped) ? shipped + transitDays * day : NaN;
}

/**
 * 售后截止时刻。
 *
 * - 已确认收货（手动或自动）：截止时间就是确认那一刻，售后入口立刻关闭；
 * - 未确认收货但已发货：截止到「发货 + 运输天数 + 退货期」，也就是自动确认收货的时点；
 * - 自提：核销即关闭；拼团：沿用签收后 7 天；
 * - 模式未知：NaN，表示「售后期还没开始」。
 */
export function afterSaleDeadline(order) {
  const mode = lifecycleMode(order);
  if (!mode) return NaN;
  const received = firstReceiptTime(order);
  if (mode === 'group') return Number.isFinite(received) ? received + afterSaleDays.group * day : NaN;
  if (mode === 'pickup') return Number.isFinite(received) ? received : NaN;
  // delivery：确认收货即终结退货权，未确认则等退货期满（= 自动确认收货时点）
  if (Number.isFinite(received)) return received;
  const shipped = time(order.shippedAt);
  return Number.isFinite(shipped) ? shipped + autoReceiveDays * day : NaN;
}

/** 是否已过售后期（未开始、无法判定的一律视为未过） */
export function afterSaleExpired(order, now = Date.now()) {
  const deadline = afterSaleDeadline(order);
  return Number.isFinite(deadline) && now > deadline;
}

/** 自提订单是否已经提货离场 */
export function pickupRedeemed(order) {
  return Boolean(order?.pickupReceipt) || Boolean(lifecycleMode(order) === 'pickup' && order?.completedAt);
}

/** 是否已有未处理完的售后（退款处理中同样要拦住核销与完成） */
export function hasPendingAfterSale(store, order) {
  return store.all('refunds').some(row => row.orderId === order.id && ['pending', 'refunding'].includes(row.status));
}

/**
 * 普通订单能否推进到「完成」。
 * 只看履行事实，不凭付款或创建时间推测：配送必须过了退货期（确认收货即视为已过），自提必须已核销。
 */
export function canCompleteOrder(store, order, now = Date.now()) {
  if (!order || order.source === 'synthetic' || order.orderType !== 'goods' || isGroupOrder(order) || order.state !== 'commenting') return false;
  if (!Number.isFinite(time(order.paymentAt))) return false;
  if (lifecycleMode(order) === 'pickup' && !order.pickupReceipt) return false;
  const deadline = afterSaleDeadline(order);
  if (!Number.isFinite(now) || !Number.isFinite(deadline) || now < deadline) return false;
  return !hasPendingAfterSale(store, order);
}

/** 只读展示：签收时间、退货期天数与截止、自动确认收货时点 */
export function afterSaleView(order) {
  const mode = lifecycleMode(order), deadline = afterSaleDeadline(order), received = firstReceiptTime(order);
  const autoConfirmAt = mode === 'delivery' && !Number.isFinite(received)
    ? time(order.shippedAt) + autoReceiveDays * day
    : NaN;
  return {
    receivedAt: order.receivedAt || '',
    firstReceivedAt: order.firstReceivedAt || order.receivedAt || '',
    completedAt: order.completedAt || '',
    afterSaleDays: mode ? afterSaleDays[mode] : null,
    afterSaleEndsAt: Number.isFinite(deadline) ? new Date(deadline).toISOString() : '',
    autoConfirmAt: Number.isFinite(autoConfirmAt) ? new Date(autoConfirmAt).toISOString() : '',
    receiveSource: order.receiveSource || (order.receivedAt ? 'member' : '')
  };
}
