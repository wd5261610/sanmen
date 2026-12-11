import QRCode from 'qrcode';
import { fail } from './domain.mjs';
import { pickupPoints, savePickupPoint, savePickupStaff, readPickupOrder, inspectPickupCode, redeemPickupOrder, pickupWorkspace } from './pickup.mjs';
import { afterRedemption } from './print-dispatch.mjs';
import { reportPendingShipping } from './shipping-report.mjs';

/**
 * 核销成功后的统一收尾：出票 + 立刻向微信上报发货信息。
 *
 * 为什么不能只靠定时任务：核销就是自提订单的履约完成，
 * 微信侧只要一天没收到发货信息，就会一直显示「待发货」并给用户推送提醒。
 * 这里在上报之外还保留了 30 秒一轮的兜底重推，接口抖动也不会漏单。
 */
function afterPickupRedeem(store, id, actor) {
  afterRedemption(store, 'pickup', id, { actor });
  try { reportPendingShipping(store, store.order(id)); } catch (error) { console.error('核销后上报发货失败：', error.message); }
}

// The server applies the existing member/administrator and Origin checks first.
export async function handlePickup(store, parts, url, method, input, actor, ok) {
  const section = parts[3], id = parts[4], action = parts[5];
  if (parts.length > 6 || method !== 'GET' && (!input || typeof input !== 'object' || Array.isArray(input))) fail('自提请求格式不正确');
  if (parts[1] === 'member' && actor?.role === 'member') {
    if (section === 'points' && !id && method === 'GET') { ok(pickupPoints(store).map(({ id, name, type, address, phone }) => ({ id, name, type, address, phone }))); return; }
    if (section === 'orders' && id && !action && method === 'GET') { const row = readPickupOrder(store, id, actor); if (row.redemptionCode) row.qrImage = await QRCode.toDataURL(row.redemptionCode, { errorCorrectionLevel: 'M', margin: 3, width: 420 }); ok(row); return; }
    if (section === 'staff' && id === 'inspect' && !action && method === 'POST') { ok(inspectPickupCode(store, actor, input.code)); return; }
    if (section === 'staff' && id && action === 'redeem' && method === 'POST') { const view = redeemPickupOrder(store, id, input, actor); ok(view); afterPickupRedeem(store, id, actor); return; }
  }
  if (parts[1] === 'platform' && actor?.role === 'admin') {
    if (section === 'workspace' && !id && method === 'GET') { ok(pickupWorkspace(store, url.searchParams)); return; }
    if (section === 'points' && !action && (id && method === 'PUT' || !id && method === 'POST')) { ok(savePickupPoint(store, id, input, actor)); return; }
    if (section === 'staff' && !id && method === 'POST') { ok(savePickupStaff(store, input, actor)); return; }
    if (section === 'orders' && id && method === 'POST') {
      if (action === 'redeem') { const view = redeemPickupOrder(store, id, input, actor); ok(view); afterPickupRedeem(store, id, actor); return; }
    }
  }
  fail('自提接口不存在', 404);
}
