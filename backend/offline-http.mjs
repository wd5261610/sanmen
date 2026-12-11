import QRCode from 'qrcode';
import { fail } from './domain.mjs';
import { offlineStores, offlineProducts, saveOfflineStore, saveOfflineProduct, saveOfflineStaff, offlineStaffStores, offlineMemberOptions, quoteOffline, createOfflineOrder, listOfflineOrders, readOfflineOrder, payOfflineOrder, cancelOfflineOrder, inspectOfflineCode, redeemOfflineOrder, requestOfflineRefund, reviewOfflineRefund, markOfflineRefundExternal, offlineCashNotice } from './offline-stores.mjs';
import { offlineReport } from './offline-reports.mjs';
import { prepayOfflineOrder } from './offline-wechat-pay.mjs';
import { pushOfflineWechatRefund, syncOfflineWechatRefund } from './offline-wechat-refund.mjs';
import { staffPickupPoints } from './pickup.mjs';
import { merchantFinance, saveSettlementSettings, requestMerchantWithdrawal, merchantWithdrawalAction, runOfflineSettlements } from './offline-merchant.mjs';
import { releaseOfflineCashSettlement } from './offline-payment-provider.mjs';
import { afterRedemption } from './print-dispatch.mjs';

// Called only after the server's existing role / identity / Origin checks.
export async function handleOffline(store, parts, url, method, input, actor, ok, localDemo) {
  if (!['shop', 'member', 'platform'].includes(parts[1]) || parts[2] !== 'offline') return false;
  if (method !== 'GET' && (!input || typeof input !== 'object' || Array.isArray(input))) fail('请求资料格式不正确');
  const section = parts[3], id = parts[4], action = parts[5];
  if (parts.length > 6) fail('门店接口不存在', 404);
  if (parts[1] === 'shop') {
    if (method !== 'GET') fail('接口方法不允许', 405);
    if (section === 'stores' && !id) { ok(offlineStores(store)); return true; }
    if (section === 'stores' && id) { const row = offlineStores(store).find(row => row.id === id); if (!row) fail('门店不存在或已停用', 404); ok({ ...row, products: offlineProducts(store, id) }); return true; }
    if (section === 'products' && id) { const row = offlineProducts(store).find(row => row.id === id); if (!row) fail('商品不存在或已下架', 404); const shop = offlineStores(store).find(shop => shop.id === row.storeId); ok({ ...row, storeName: shop.name, storeAddress: shop.address }); return true; }
  }
  if (parts[1] === 'member') {
    if (actor?.role !== 'member') fail('请登录会员', 401);
    if (section === 'merchant' && !id && method === 'GET') { ok(merchantFinance(store, actor, url.searchParams)); return true; }
    if (section === 'merchant-withdrawals' && !id && method === 'POST') { ok(requestMerchantWithdrawal(store, input, actor)); return true; }
    if (section === 'quote' && !id && method === 'POST') { ok(quoteOffline(store, actor.subject, input)); return true; }
    if (section === 'orders' && !id && method === 'GET') { ok(listOfflineOrders(store, actor.subject)); return true; }
    if (section === 'orders' && !id && method === 'POST') { ok(createOfflineOrder(store, actor.subject, input, actor)); return true; }
    if (section === 'orders' && id && !action && method === 'GET') {
      const order = readOfflineOrder(store, actor.subject, id);
      if (order.redemptionCode) order.qrImage = await QRCode.toDataURL(order.redemptionCode, { errorCorrectionLevel: 'M', margin: 3, width: 420 });
      ok(order); return true;
    }
    if (section === 'orders' && id && method === 'POST') {
      if (action === 'pay') { ok(payOfflineOrder(store, actor.subject, id, input, actor)); return true; }
      if (action === 'prepay') { ok(await prepayOfflineOrder(store, actor.subject, id)); return true; }
      if (action === 'cancel') { ok(cancelOfflineOrder(store, actor.subject, id, input, actor)); return true; }
      if (action === 'refund') { ok(requestOfflineRefund(store, actor.subject, id, input, actor)); return true; }
    }
    if (section === 'staff' && !id && method === 'GET') { ok({ stores: [...offlineStaffStores(store, actor.subject), ...staffPickupPoints(store, actor.subject)] }); return true; }
    if (section === 'staff' && id === 'inspect' && !action && method === 'POST') { ok(inspectOfflineCode(store, actor, input.code)); return true; }
    if (section === 'staff' && id && action === 'redeem' && method === 'POST') { const view = redeemOfflineOrder(store, id, input, actor); ok(view); afterRedemption(store, 'offline', id, { actor }); return true; }
  }
  if (parts[1] === 'platform') {
    if (actor?.role !== 'admin') fail('请登录后台', 401);
    if (section === 'finance' && !id && method === 'GET') { ok(merchantFinance(store, actor, url.searchParams)); return true; }
    if (section === 'finance-settings' && !id && method === 'PUT') { ok(saveSettlementSettings(store, input, actor)); return true; }
    if (section === 'finance-run' && !id && method === 'POST') { ok(runOfflineSettlements(store)); return true; }
    if (section === 'cash-settlements' && id && action === 'release' && method === 'POST') { const row = store.get('offlineMerchantSettlements', id); if (!row || row.cashCents === 0) fail('现金结算记录不存在', 404); if (row.book !== 'live') fail('演示现金不可发起真实打款', 403); releaseOfflineCashSettlement({ settlement: row }); return true; }
    if (section === 'merchant-withdrawals' && id && action && method === 'POST') { ok(merchantWithdrawalAction(store, id, action, input, actor, { localDemo })); return true; }
    if (section === 'workspace' && !id && method === 'GET') { ok({ stores: offlineStores(store, true), products: offlineProducts(store, '', true), staff: store.all('offlineStaff'), members: offlineMemberOptions(store), orders: listOfflineOrders(store), localRecordingAvailable: localDemo, cashNotice: offlineCashNotice }); return true; }
    if (section === 'report' && !id && method === 'GET') { ok(offlineReport(store, url.searchParams)); return true; }
    if (section === 'stores' && !action && ((!id && method === 'POST') || (id && method === 'PUT'))) { ok(saveOfflineStore(store, id, input, actor)); return true; }
    if (section === 'products' && !action && ((!id && method === 'POST') || (id && method === 'PUT'))) { ok(saveOfflineProduct(store, id, input, actor)); return true; }
    if (section === 'staff' && !id && method === 'POST') { ok(saveOfflineStaff(store, input, actor)); return true; }
    if (section === 'orders' && id && method === 'POST') {
      if (action === 'record-payment') {
        if (!localDemo) fail('微信身份模式不允许本地调试收款记账；请配置真实支付渠道', 403);
        const order = store.get('offlineOrders', id); if (!order) fail('订单不存在', 404);
        ok(payOfflineOrder(store, order.memberId, id, input, actor, true)); return true;
      }
      if (action === 'redeem') { const view = redeemOfflineOrder(store, id, input, actor); ok(view); afterRedemption(store, 'offline', id, { actor }); return true; }
      // 原路退款分两段：审核事务只冻结到「退款处理中」并固定商户退款单号，
      // 微信 HTTP 请求必须在事务外发起，成功后再由落账函数回补券与库存。
      if (action === 'refund-review') {
        const order = reviewOfflineRefund(store, id, input, actor);
        ok(order.state === 'refunding' ? await pushOfflineWechatRefund(store, id, actor.subject) : order); return true;
      }
      if (action === 'refund-sync') { ok(await syncOfflineWechatRefund(store, id, actor.subject)); return true; }
      // 已在微信商户平台手工退过款的订单：登记结果并回补券与库存，不再向微信发起退款
      if (action === 'refund-external') { ok(markOfflineRefundExternal(store, id, input, actor)); return true; }
    }
  }
  fail('门店接口不存在', 404);
}
