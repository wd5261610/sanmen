import { createHash, randomBytes } from 'node:crypto';
import { fail } from './domain.mjs';
import { accountUnits, formatAccount } from './account-amount.mjs';
import { postAccountExact } from './platform-accounts.mjs';
import { releaseStaleVoucherHolds, spendableUnits } from './voucher-reservation.mjs';
import { storeLocation } from './store-location.mjs';
import { offlineStoreFinanceFields, offlineSettlementSnapshot, queueOfflineSettlement } from './offline-merchant.mjs';
import { syncMerchantFromRecord } from './member-types.mjs';
import { offlineRefundSourceWechatAuto, offlineRefundSourceWechatManual } from './offline-refund-sources.mjs';
import { assertCanConsume } from './member-gate.mjs';

export const offlineLabels = { unpaid: '待付款', paid: '待核销', redeemed: '已核销', refund_pending: '退款审核中', refunding: '退款处理中', refunded: '已退款', cancelled: '已取消', expired: '已过期' };
export const offlineCashNotice = '本单含现金，提交订单后在订单页点「在线支付」完成付款；未付款前不扣除消费券，也不占用核销码。';
export const offlinePaymentModel = 'offline-consumption-wechat-v2';
function validateProductPayment(product, status = 409) {
  if (product.electronicPercent != null && product.electronicPercent !== 0) fail('旧门店抵扣券配置须先调整为现金和消费券', status);
  if (!Number.isInteger(product.cashPercent) || product.cashPercent < 50 || product.cashPercent > 100) fail('现金比例不得低于50%，且须为50至100的整数', status);
  if (product.consumptionPercent !== 100 - product.cashPercent) fail('现金与消费券比例须合计100%', status);
  if (!Number.isSafeInteger(product.unitCents) || product.unitCents < 1 || !Number.isSafeInteger(product.rewardUnits) || product.rewardUnits < 0) fail('商品金额或赠券数量不正确', status);
  if (product.cashPercent < 100 && product.rewardUnits > 0) fail('支持消费券抵扣的商品，核销后不再赠送消费券', status);
  if (product.rewardUnits > product.unitCents * 79) fail('每份赠券不得超过商品单价的79%', status);
}
function paymentNotice(product) {
  return product.cashPercent < 100 ? `本商品支持消费券抵扣（现金 ${product.cashPercent}% + 消费券 ${product.consumptionPercent}%）。支持抵扣的商品，核销后不再重复赠送消费券。`
    : product.rewardUnits > 0 ? `本商品全额现金支付，核销后赠送消费券 ${formatAccount(product.rewardUnits / 10000)} / 份。` : '本商品全额现金支付，核销后不赠送消费券。';
}
function validateFrozenPayment(order) {
  if (order.paymentModel !== offlinePaymentModel) return;
  validateProductPayment({ ...order, cashPercent: order.ratio?.cash, consumptionPercent: order.ratio?.consumption });
  const plannedCash = Math.round(order.totalCents * order.ratio.cash / 100), plannedConsumption = (order.totalCents - plannedCash) * 100;
  if (order.paymentReceipt && (order.paymentReceipt.cashCents !== order.cashCents || order.paymentReceipt.electronicUnits !== 0 || order.paymentReceipt.consumptionUnits !== order.consumptionUnits)) fail('订单付款凭证不一致', 409);
  if (!Number.isInteger(order.quantity) || order.quantity < 1 || order.quantity > 999 || order.totalCents !== order.unitCents * order.quantity || order.electronicUnits !== 0 || order.consumptionUnits < 0 || !Number.isSafeInteger(order.consumptionUnits) || order.consumptionUnits % 100 || order.consumptionUnits > plannedConsumption || order.cashCents !== order.totalCents - order.consumptionUnits / 100 || order.plannedCashCents !== plannedCash || order.plannedConsumptionUnits !== plannedConsumption || order.rewardTotalUnits !== order.rewardUnits * order.quantity) fail('订单付款或赠券快照不一致', 409);
}

const text = (value, label, max = 100, optional = false) => {
  if (typeof value !== 'string' || value.trim().length > max || (!optional && !value.trim())) fail('请正确填写' + label);
  return value.trim();
};
const integer = (value, label, min, max) => { const n = Number(value); if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value)) || !Number.isSafeInteger(n) || n < min || n > max) fail(label + '不正确'); return n; };
const imagePath = value => { if (!value) return ''; if (typeof value !== 'string' || !/^\/(?:assets\/[a-zA-Z0-9_-]+\.png|uploads\/[a-zA-Z0-9_-]+\.(?:png|jpg|jpeg|webp))$/.test(value)) fail('请使用商城图片空间中的图片'); return value; };
const actorName = actor => actor.subject;
const now = () => new Date().toISOString();
const revision = (row, input) => { if (row && input.version !== row.version) fail('资料已更新，请刷新后重试', 409); };
const member = (store, id) => { if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) fail('会员标识不正确'); const m = store.get('members', id); if (!m || m.status !== 'normal' || m.source === 'synthetic') fail('会员不可用', 403); return m; };
const byId = (store, kind, id) => { const row = typeof id === 'string' && store.get(kind, id); if (!row) fail('记录不存在', 404); return row; };
const publicStore = row => ({ ...Object.fromEntries(['id', 'name', 'image', 'city', 'address', 'phone', 'category', 'status', 'version'].map(key => [key, row[key] || ''])), latitude: row.latitude ?? null, longitude: row.longitude ?? null, coordinateSystem: 'gcj02' });
export function offlineStores(store, all = false) {
  const products = offlineProducts(store);
  return store.all('stores').filter(row => row.source !== 'synthetic' && (all || row.status === 'normal')).map(row => {
    const available = products.filter(product => product.storeId === row.id);
    return { ...publicStore(row), ...(all ? { ownerMemberId: row.ownerMemberId || '', serviceFeePercent: row.feeBps === undefined || row.feeBps === null ? '' : row.feeBps / 100 } : {}), coverImage: row.image || available.find(product => product.image)?.image || '', productNames: available.map(product => product.name) };
  });
}
export function offlineProductView(row) {
  const { id, version, storeId, name, image, description, unitCents, stock, cashPercent, consumptionPercent, rewardUnits, validity, validDays, status } = row;
  let paymentRuleReady = true; try { validateProductPayment(row); } catch { paymentRuleReady = false; }
  return { id, version, storeId, name, image, description, detailImages: Array.isArray(row.detailImages) ? row.detailImages : [], unitCents, price: (unitCents / 100).toFixed(2), stock, cashPercent, consumptionPercent, rewardUnits, reward: formatAccount(rewardUnits / 10000), validity, validDays, validityText: validity === 'unlimited' ? '不限期' : '付款成功后' + validDays + '天', status, paymentRuleReady, paymentModel: row.paymentModel, paymentNotice: paymentRuleReady ? paymentNotice(row) : '商品付款规则待调整，暂不能下单，请联系平台。' };
}
export function offlineProducts(store, storeId, all = false) {
  return store.all('offlineProducts').filter(row => (!storeId || row.storeId === storeId) && (all || row.status === 'normal' && store.get('stores', row.storeId)?.status === 'normal')).map(offlineProductView);
}
export function saveOfflineStore(store, id, input, actor) {
  return store.transaction(() => {
    const old = id ? byId(store, 'stores', id) : null; revision(old, input);
    if (!['normal', 'hidden'].includes(input.status)) fail('门店状态不正确');
    const category = input.category ?? old?.category ?? '';
    if (!['', '海鲜餐饮', '礼盒自提'].includes(category)) fail('门店分类不正确');
    const finance = offlineStoreFinanceFields(store, old, input);
    const row = store.put('stores', id || store.id('store-'), { ...old, ...finance, ...storeLocation(input, old || {}), name: text(input.name, '门店名称'), city: text(input.city || '', '城市', 60, true), address: text(input.address || '', '地址', 300, true), phone: text(input.phone || '', '电话', 40, true), category, image: imagePath(input.image), status: input.status, categoryId: old?.categoryId || 'offline', source: 'local' }, old?.version);
    store.audit(actorName(actor), old ? '修改线下门店' : '新增线下门店', row.id);
    // 门店设了店主就重算商家会员：门店商品在售时才算「上了产品」，商品全下架也不降级
    syncMerchantFromRecord(store, 'stores', row, { actor: actorName(actor) });
    return publicStore(row);
  });
}
export function saveOfflineProduct(store, id, input, actor) {
  return store.transaction(() => {
    const old = id ? byId(store, 'offlineProducts', id) : null; revision(old, input);
    const shop = byId(store, 'stores', input.storeId);
    if (shop.source === 'synthetic') fail('不能使用虚构样本门店', 409);
    if (old && old.storeId !== input.storeId) fail('已有商品不能更换所属门店，请新建商品', 409);
    if (Object.hasOwn(input, 'electronicPercent')) fail('门店不再接受抵扣券比例，请使用现金和消费券');
    const cashPercent = integer(input.cashPercent, '现金比例（不得低于50%）', 50, 100), consumptionPercent = 100 - cashPercent;
    if (input.consumptionPercent !== undefined && integer(input.consumptionPercent, '消费券比例', 0, 50) !== consumptionPercent) fail('现金与消费券比例须合计100%');
    if (!/^\d+(\.\d{1,2})?$/.test(String(input.price))) fail('售价最多保留两位小数');
    const unitCents = Math.round(Number(input.price) * 100); if (!Number.isSafeInteger(unitCents) || unitCents < 1 || unitCents > 100000000) fail('售价不正确');
    const rewardUnits = accountUnits(input.reward ?? '0'); if (!Number.isSafeInteger(rewardUnits * 999) || rewardUnits * 999 > 1000000000000) fail('每份赠券数量超限');
    validateProductPayment({ cashPercent, consumptionPercent, rewardUnits, unitCents }, 400);
    if (!['unlimited', 'days'].includes(input.validity)) fail('请选择有效期');
    const validDays = input.validity === 'days' ? integer(input.validDays, '有效天数', 1, 3650) : 0;
    if (!['normal', 'hidden'].includes(input.status)) fail('商品状态不正确');
    const gallery = input.detailImages === undefined ? old?.detailImages || [] : input.detailImages;
    if (!Array.isArray(gallery) || gallery.length > 20) fail('详情图片最多20张');
    const detailImages = gallery.map(value => { const image = imagePath(value); if (!image) fail('详情图片不能为空'); return image; });
    if (new Set(detailImages).size !== detailImages.length) fail('详情图片请勿重复');
    const row = store.put('offlineProducts', id || store.id('offline-product-'), { storeId: shop.id, name: text(input.name, '商品名称', 100), description: text(input.description || '', '商品说明', 2000, true), image: imagePath(input.image), detailImages, unitCents, stock: integer(input.stock, '可售库存', 0, 1000000), paymentModel: offlinePaymentModel, cashPercent, consumptionPercent, rewardUnits, validity: input.validity, validDays, status: input.status, source: 'local' }, old?.version);
    store.audit(actorName(actor), old ? '修改门店商品' : '新增门店商品', row.id);
    // 门店商品上架即视为「在门店板块上了产品」，店主自动成为商家会员
    syncMerchantFromRecord(store, 'offlineProducts', row, { actor: actorName(actor) });
    return offlineProductView(row);
  });
}
export function offlineMemberOptions(store) { return store.all('members').filter(row => row.status === 'normal' && row.source !== 'synthetic').map(row => ({ id: row.id, name: row.name, memberId: row.memberId })); }
export function saveOfflineStaff(store, input, actor) {
  return store.transaction(() => {
    const m = member(store, input.memberId), shop = byId(store, 'stores', input.storeId);
    if (shop.source === 'synthetic' || !['normal', 'hidden'].includes(input.status)) fail('授权资料不正确');
    const id = createHash('sha256').update(m.id + '\0' + shop.id).digest('hex'), old = store.get('offlineStaff', id);
    if (old) revision(old, input);
    else if (input.version !== 0) fail('授权版本不正确', 409);
    const row = store.put('offlineStaff', id, { memberId: m.id, storeId: shop.id, status: input.status, source: 'local' }, old?.version);
    store.audit(actorName(actor), '更新门店店员授权', row.id); return row;
  });
}
export function offlineStaffStores(store, memberId) {
  member(store, memberId);
  return store.all('offlineStaff').filter(row => row.memberId === memberId && row.status === 'normal').map(row => store.get('stores', row.storeId)).filter(row => row?.status === 'normal').map(publicStore);
}
const event = (order, type, actor) => { (order.events ||= []).push({ type, at: now(), actor: actorName(actor) }); };
export function offlineStateAt(order, cutoff = Date.now()) {
  let status = 'unpaid';
  for (const e of order.events || []) {
    if (Date.parse(e.at) > cutoff) continue;
    if (e.type === 'paid' || e.type === 'refund_rejected') status = 'paid';
    if (e.type === 'redeemed') status = 'redeemed';
    if (e.type === 'refund_requested') status = 'refund_pending';
    // 原路退款是异步的：钱没退回来之前停在「退款处理中」，核销与重复售后都要被挡住
    if (e.type === 'wechat_refund_started') status = 'refunding';
    if (e.type === 'wechat_refund_released') status = 'refund_pending';
    if (e.type === 'refunded') status = 'refunded';
    if (e.type === 'cancelled') status = 'cancelled';
  }
  return status === 'paid' && order.expiresAt && Date.parse(order.expiresAt) <= cutoff ? 'expired' : status;
}
export function offlineOrderView(order, options = {}) {
  const status = offlineStateAt(order);
  const { redemptionToken, merchantSettlement, ...safe } = order;
  return { ...safe, state: status, stateName: offlineLabels[status], total: (order.totalCents / 100).toFixed(2), price: (order.unitCents / 100).toFixed(2), cash: (order.cashCents / 100).toFixed(2), electronic: formatAccount(order.electronicUnits / 10000), consumption: formatAccount(order.consumptionUnits / 10000), reward: formatAccount(order.rewardUnits / 10000), rewardTotal: formatAccount(order.rewardTotalUnits / 10000), rewardIssued: Boolean(order.rewardReceipt), paymentLabel: order.paymentReceipt?.source === 'local-cash-record' ? '本地调试收款记账（非渠道实收）' : order.paymentReceipt?.source === 'wechat-pay' ? '渠道实收' : order.paymentReceipt ? '商城券账户付款' : '', legacyPayment: order.paymentModel !== offlinePaymentModel, canPay: status === 'unpaid' && order.paymentModel === offlinePaymentModel && order.cashCents === 0, canWechatPay: status === 'unpaid' && order.paymentModel === offlinePaymentModel && order.cashCents > 0, canRefund: status === 'paid', canCancel: status === 'unpaid', canRedeem: status === 'paid', validityText: order.expiresAt ? new Date(order.expiresAt).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) + ' 到期' : order.validity === 'unlimited' ? '不限期' : '付款成功后' + order.validDays + '天', ...(options.code && status === 'paid' ? { redemptionCode: 'HBXOFFLINE:' + redemptionToken } : {}) };
}
export function quoteOffline(store, memberId, input) {
  const m = member(store, memberId), product = byId(store, 'offlineProducts', input.productId), shop = byId(store, 'stores', product.storeId);
  if (product.status !== 'normal' || shop.status !== 'normal') fail('门店或商品已停用', 409);
  validateProductPayment(product);
  const quantity = integer(input.quantity, '购买份数', 1, 999);
  if (product.stock < quantity) fail('商品库存不足', 409);
  const totalCents = product.unitCents * quantity;
  const plannedCash = Math.round(totalCents * product.cashPercent / 100), plannedElectronic = 0;
  const plannedConsumption = totalCents - plannedCash;
  const electronicUnits = 0, consumptionUnits = Math.min(plannedConsumption * 100, Math.floor(accountUnits(m.consumption || 0) / 100) * 100);
  const cashCents = totalCents - (electronicUnits + consumptionUnits) / 100;
  const result = { paymentModel: offlinePaymentModel, paymentNotice: paymentNotice(product), productId: product.id, productVersion: product.version, storeVersion: shop.version, storeId: shop.id, storeName: shop.name, productName: product.name, image: product.image || shop.image || '/assets/store-logo.png', unitCents: product.unitCents, quantity, totalCents, cashCents, electronicUnits, consumptionUnits, plannedCashCents: plannedCash, plannedElectronicUnits: plannedElectronic * 100, plannedConsumptionUnits: plannedConsumption * 100, topupCents: cashCents - plannedCash, rewardUnits: product.rewardUnits, rewardTotalUnits: product.rewardUnits * quantity, validity: product.validity, validDays: product.validDays, ratio: { cash: product.cashPercent, consumption: product.consumptionPercent } };
  result.quoteToken = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  return { ...result, total: (totalCents / 100).toFixed(2), cash: (cashCents / 100).toFixed(2), electronic: formatAccount(electronicUnits / 10000), consumption: formatAccount(consumptionUnits / 10000), rewardTotal: formatAccount(result.rewardTotalUnits / 10000), consumptionAvailable: formatAccount(m.consumption || 0), cashNotice: cashCents ? offlineCashNotice : '', canPay: cashCents === 0 };
}
const ownOrder = (store, memberId, id) => { const order = byId(store, 'offlineOrders', id); if (order.memberId !== memberId) fail('订单不存在', 404); return order; };
export function createOfflineOrder(store, memberId, input, actor) {
  return store.transaction(() => {
    member(store, memberId);
    // 门店消费同样只对已激活会员开放
    assertCanConsume(store, memberId);
    if (typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(input.requestId)) fail('订单提交编号不正确');
    const id = 'OFF-' + createHash('sha256').update(memberId + '\0' + input.requestId).digest('hex').slice(0, 32), old = store.get('offlineOrders', id);
    if (old) { if (old.productId !== input.productId || old.quantity !== Number(input.quantity)) fail('提交编号已用于其它订单', 409); return offlineOrderView(old); }
    const quote = quoteOffline(store, memberId, input);
    if (input.quoteToken !== quote.quoteToken) fail('商品或付款组成已变化，请重新确认订单', 409);
    const product = byId(store, 'offlineProducts', input.productId);
    store.put('offlineProducts', product.id, { ...product, stock: product.stock - quote.quantity }, product.version);
    const order = { ...quote, merchantSettlement: offlineSettlementSnapshot(store, byId(store, 'stores', quote.storeId)), memberId, requestId: input.requestId, status: 'unpaid', source: 'local', events: [], rewardReceipt: null, paymentReceipt: null, expiresAt: null };
    for (const field of ['canPay', 'cashNotice', 'total', 'cash', 'electronic', 'consumption', 'rewardTotal', 'electronicAvailable', 'consumptionAvailable']) delete order[field];
    event(order, 'created', actor); store.audit(actorName(actor), '创建门店订单', id);
    return offlineOrderView(store.put('offlineOrders', id, order));
  });
}
export function listOfflineOrders(store, memberId) { return store.all('offlineOrders').filter(order => !memberId || order.memberId === memberId).map(order => offlineOrderView(order)); }
export function readOfflineOrder(store, memberId, id) { return offlineOrderView(ownOrder(store, memberId, id), { code: true }); }
export function payOfflineOrder(store, memberId, id, input, actor, localRecording = false) {
  return store.transaction(() => {
    const order = ownOrder(store, memberId, id);
    if (order.paymentReceipt) return offlineOrderView(order);
    if (order.status !== 'unpaid') fail('当前订单不能付款', 409);
    if (order.paymentModel !== offlinePaymentModel) fail('历史门店付款规则已停用，请取消后重新下单', 410);
    validateFrozenPayment(order);
    revision(order, input); const m = member(store, memberId);
    // 下单后资格被收回（例如管理员手工停用）时，付款这一步同样要拦
    assertCanConsume(store, memberId);
    if (store.get('stores', order.storeId)?.status !== 'normal' || store.get('offlineProducts', order.productId)?.status !== 'normal') fail('门店或商品已停用，请取消订单', 409);
    // 现金部分不再走「本地占位收款」：门店单已接入真实在线支付，
    // 走 /member/offline/orders/:id/prepay 由微信回调落账（见 applyOfflineWechatPayment）。
    if (order.cashCents > 0 && !localRecording) fail('本单含现金 ¥' + (order.cashCents / 100).toFixed(2) + '，请点「在线支付」完成付款', 409);
    if (localRecording && (actor.role !== 'admin' || input.confirmLocalRecording !== true || !text(input.reason, '调试记账说明', 300))) fail('须由平台明确确认本地调试收款记账', 403);
    // 券可能被一张早就放弃支付的预下单冻着（会员在微信收银台点了返回就没再回来）。
    // 那种冻结按规则早该失效，付款前先清一次，别让会员看着有钱却付不了。
    releaseStaleVoucherHolds(store, { now: Date.now() });
    // 按「可动用余额」校验：已被其它待支付订单冻结的那部分不属于这里（门店单自己没有冻结）。
    if (spendableUnits(store, memberId, 'currency_xfq', '') < order.consumptionUnits) fail('账户可用券已变化，请取消后重新下单', 409);
    if (order.consumptionUnits) postAccountExact(store, memberId, 'currency_xfq', -order.consumptionUnits, 'offline_pay', id, '门店订单消费券付款', actor);
    const paidAt = now();
    order.status = 'paid'; order.paidAt = paidAt; order.expiresAt = order.validity === 'days' ? new Date(Date.parse(paidAt) + order.validDays * 86400000).toISOString() : null;
    order.redemptionToken = randomBytes(20).toString('hex');
    order.paymentReceipt = { cashCents: order.cashCents, electronicUnits: order.electronicUnits, consumptionUnits: order.consumptionUnits, source: order.cashCents ? 'local-cash-record' : 'platform-accounts', paidAt, actor: actorName(actor), ...(order.cashCents ? { reason: input.reason.trim(), notice: offlineCashNotice } : {}) };
    event(order, 'paid', actor);
    store.audit(actorName(actor), order.cashCents ? '门店订单本地调试收款记账（非渠道实收）' : '门店订单账户付款', id);
    return offlineOrderView(store.put('offlineOrders', id, order, order.version));
  });
}
/**
 * 门店订单的商户订单号。
 * 微信要求 1–32 位，而门店单 id 是 'OFF-' + 32 位 hex（36 位），
 * 因此取订单 id 中的 29 位 hex 加前缀 'OFF'，得到稳定的 32 位纯字母数字单号。
 * 由订单 id 派生而不是随机生成，保证下单、支付、查单、退款始终指向同一个商户单号。
 */
export const offlineWechatOutTradeNo = orderId => 'OFF' + String(orderId).replace(/^OFF-/, '').slice(0, 29);

/**
 * 在线支付回调落账（门店单）。
 *
 * 为什么不复用商城的 orderAction：门店单是独立表、独立状态（由 events 推导），
 * 且允许「消费券 + 现金」混合，渠道只收现金部分，落账时要同时扣券。
 *
 * 幂等靠 paymentReceipt：微信会重发回调，重复落账会多扣券、多发赠券、多记流水。
 * 找不到订单返回 null（让回调层回 FAIL），不用抛异常污染整条回调。
 */
export function applyOfflineWechatPayment(store, outTradeNo, trade = {}, actor = { role: 'admin', subject: 'wechat-pay-callback' }) {
  const order = store.all('offlineOrders').find(row => row.wechatOutTradeNo === outTradeNo
    || (!row.wechatOutTradeNo && row.status === 'unpaid' && offlineWechatOutTradeNo(row.id) === outTradeNo));
  if (!order) return null;
  return store.transaction(() => {
    const paidCents = Number(trade.amountCents);
    if (!Number.isSafeInteger(paidCents) || paidCents !== Number(order.cashCents)) fail('在线支付金额与门店订单现金部分不一致', 409);

    if (order.paymentReceipt) {
      if (order.paymentReceipt.transactionId && order.paymentReceipt.transactionId === trade.transactionId) return offlineOrderView(order);
      fail('门店订单已有其它付款记录', 409);
    }
    if (offlineStateAt(order) !== 'unpaid') fail('门店订单当前状态不能确认收款', 409);
    validateFrozenPayment(order);
    const m = member(store, order.memberId);

    // 消费券可能在等待支付的这段时间里被别的订单花掉（预支付单最长 2 小时）。
    // 钱已经收到，订单必须能核销，所以凭证仍按快照的券额记账——一旦改快照，
    // 核销与结算的凭证校验会永远失败，订单变成死单。
    // 实在扣不动的那部分记为 shortfall 并留痕，由后台人工跟进，不静默吞掉。
    // 同上：预下单会把券冻住，回调绝不能因为这笔冻结而整笔失败（钱已经收到了），
    // 所以先清僵尸冻结，再按「可动用余额」计算本次能扣多少，扣不到的记为 shortfall 留痕。
    releaseStaleVoucherHolds(store, { now: Date.now() });
    const available = spendableUnits(store, order.memberId, 'currency_xfq', '');
    const usedUnits = Math.min(order.consumptionUnits, Math.floor(available / 100) * 100);
    const shortfallUnits = order.consumptionUnits - usedUnits;
    if (usedUnits) postAccountExact(store, order.memberId, 'currency_xfq', -usedUnits, 'offline_pay', order.id, '门店订单消费券付款（现金已到账）', actor);

    const paidAt = trade.paidAt || now();
    order.status = 'paid'; order.paidAt = paidAt;
    order.expiresAt = order.validity === 'days' ? new Date(Date.parse(paidAt) + order.validDays * 86400000).toISOString() : null;
    order.redemptionToken = randomBytes(20).toString('hex');
    order.wechatPayment = { transactionId: trade.transactionId || '', outTradeNo, amountCents: paidCents, paidAt, openid: trade.openid || '', source: 'wechat-pay', channel: trade.channel || 'wechat-pay', tradeState: 'SUCCESS' };
    order.wechatPayState = 'paid';
    order.paymentReceipt = { cashCents: order.cashCents, electronicUnits: 0, consumptionUnits: order.consumptionUnits, source: 'wechat-pay', paidAt, actor: actorName(actor), transactionId: trade.transactionId || '', outTradeNo, ...(shortfallUnits ? { consumptionShortfallUnits: shortfallUnits } : {}) };
    event(order, 'paid', actor);
    store.audit(actorName(actor), '门店订单在线支付到账', order.id);
    if (shortfallUnits) store.audit(actorName(actor), '门店订单消费券不足，少抵扣 ' + formatAccount(shortfallUnits / 10000) + '，需人工跟进', order.id);
    store.put('ledger', store.id('ledger-'), {
      name: trade.channel === 'huifu' ? '汇付实收' : trade.channel === 'suixingpay' ? '随行付实收' : '渠道实收', orderId: order.id, amount: (paidCents / 100).toFixed(2), type: 'goods',
      note: '门店订单在线支付，交易单号 ' + (trade.transactionId || '') + (shortfallUnits ? '；消费券实抵 ' + formatAccount(usedUnits / 10000) + '，缺 ' + formatAccount(shortfallUnits / 10000) : ''),
      paymentMethod: 'wechat', paymentSource: 'wechat-pay', channel: trade.channel || 'wechat-pay', cashCents: paidCents
    });
    return offlineOrderView(store.put('offlineOrders', order.id, order, order.version));
  });
}

function restoreStock(store, order) {
  if (order.stockRestored) return;
  const product = byId(store, 'offlineProducts', order.productId);
  store.put('offlineProducts', product.id, { ...product, stock: product.stock + order.quantity }, product.version); order.stockRestored = true;
}
export function cancelOfflineOrder(store, memberId, id, input, actor) {
  return store.transaction(() => {
    const order = ownOrder(store, memberId, id); if (order.status === 'cancelled') return offlineOrderView(order);
    revision(order, input); if (order.status !== 'unpaid') fail('只有未付款订单可取消', 409);
    restoreStock(store, order); order.status = 'cancelled'; event(order, 'cancelled', actor); store.audit(actorName(actor), '取消门店订单', id);
    return offlineOrderView(store.put('offlineOrders', id, order, order.version));
  });
}
function staffOrder(store, actor, code) {
  const shops = offlineStaffStores(store, actor.subject).map(shop => shop.id);
  if (!shops.length) fail('当前会员没有门店核销权限', 403);
  if (typeof code !== 'string' || !/^HBXOFFLINE:[a-f0-9]{40}$/.test(code)) fail('核销码格式不正确');
  const token = code.slice('HBXOFFLINE:'.length), order = store.all('offlineOrders').find(row => row.redemptionToken === token);
  if (!order || !shops.includes(order.storeId)) fail('核销码无效或不属于已授权门店', 404);
  return order;
}
export function inspectOfflineCode(store, actor, code) { return offlineOrderView(staffOrder(store, actor, code)); }
export function redeemOfflineOrder(store, id, input, actor) {
  return store.transaction(() => {
    const order = actor.role === 'admin' ? byId(store, 'offlineOrders', id) : staffOrder(store, actor, input.code);
    if (actor.role !== 'admin' && order.id !== id) fail('核销信息不一致', 409);
    if (input.wholeOrder !== true || ['quantity', 'redeemQuantity', 'partialQuantity'].some(key => Object.hasOwn(input, key))) fail('须确认整单全部数量一次核销，不支持按份核销');
    if (order.status === 'redeemed') return offlineOrderView(order);
    revision(order, input);
    if (offlineStateAt(order) !== 'paid') fail('当前订单不可核销，可能已退款、审核中或已过期', 409);
    validateFrozenPayment(order);
    if (store.get('stores', order.storeId)?.status !== 'normal') fail('门店已停用，不能核销', 409);
    member(store, order.memberId);
    if (!order.paymentReceipt || store.get('offlineGiftReceipts', order.id)) fail('订单凭证状态不一致，请联系平台', 409);
    order.status = 'redeemed'; order.redeemedAt = now(); order.redeemedBy = actor.role === 'admin' ? '平台后台人工' : '店员扫码'; order.redeemedActor = actorName(actor);
    event(order, 'redeemed', actor);
    if (order.rewardTotalUnits > 0) {
      const ledger = postAccountExact(store, order.memberId, 'currency_xfq', order.rewardTotalUnits, 'offline_redemption_gift', order.id, '门店整单核销赠送消费券：' + order.productName + ' × ' + order.quantity + '份', actor);
      order.rewardReceipt = { units: order.rewardTotalUnits, ledgerId: ledger.id, currency: 'currency_xfq', issuedAt: now() };
      store.put('offlineGiftReceipts', order.id, { orderId: order.id, memberId: order.memberId, ...order.rewardReceipt }); event(order, 'reward_issued', actor);
    }
    queueOfflineSettlement(store, order);
    store.audit(actorName(actor), '门店整单核销' + order.quantity + '份', order.id);
    return offlineOrderView(store.put('offlineOrders', order.id, order, order.version));
  });
}
export function requestOfflineRefund(store, memberId, id, input, actor) {
  return store.transaction(() => {
    const order = ownOrder(store, memberId, id); if (order.status === 'refund_pending') return offlineOrderView(order);
    revision(order, input); if (offlineStateAt(order) !== 'paid') fail('当前订单不能申请未核销退款；过期及已核销售后请联系平台', 409);
    order.refundReason = text(input.reason, '退款原因', 300); order.status = 'refund_pending'; event(order, 'refund_requested', actor);
    store.audit(actorName(actor), '申请门店未核销退款', id); return offlineOrderView(store.put('offlineOrders', id, order, order.version));
  });
}
export function reviewOfflineRefund(store, id, input, actor) {
  return store.transaction(() => {
    const order = byId(store, 'offlineOrders', id);
    if (!['approve', 'reject'].includes(input.decision)) fail('审核决定不正确');
    if (order.status === 'refunded' && input.decision === 'approve') return offlineOrderView(order);
    revision(order, input); if (order.status !== 'refund_pending') fail('订单不在退款审核中', 409);
    const reason = text(input.reason, '审核说明', 300);
    if (input.decision === 'reject') { order.status = 'paid'; event(order, 'refund_rejected', actor); }
    else {
      const receipt = order.paymentReceipt;
      validateFrozenPayment(order);
      if (!receipt || order.rewardReceipt || receipt.cashCents !== order.cashCents || receipt.electronicUnits !== order.electronicUnits || receipt.consumptionUnits !== order.consumptionUnits) fail('订单付款或赠券凭证不一致', 409);
      // 现金已通过渠道实收：必须原路退回，不能让后台“标记退款完成”了事。
      // 事务内只冻结到「退款处理中」并固定商户退款单号，微信请求由 offline-wechat-refund.mjs
      // 在事务外发起（HTTP 调用不能放进 SQLite 事务），成功后由 finishOfflineWechatRefund 落账。
      if (receipt.cashCents && receipt.source === 'wechat-pay') startOfflineWechatRefund(store, order, receipt, reason, actor);
      else {
        if (receipt.cashCents && receipt.source !== 'local-cash-record') fail('未知的现金收款来源，不能标记退款完成', 503);
        if (receipt.cashCents && input.confirmLocalRecording !== true) fail('本订单仅有本地调试收款记账，须明确确认本地冲销，不表示真实原路退款');
        // 门店订单不接易货专用券，退款只回通用桶
        if (receipt.electronicUnits) postAccountExact(store, order.memberId, 'currency_cny', receipt.electronicUnits, 'offline_refund', id, '未核销门店订单退款回原抵扣券账户', actor, id, { buckets: { barter: 0, general: Number(receipt.electronicUnits) } });
        if (receipt.consumptionUnits) postAccountExact(store, order.memberId, 'currency_xfq', receipt.consumptionUnits, 'offline_refund', id, '未核销门店订单退款回原消费券账户', actor);
        order.status = 'refunded'; order.refundedAt = now(); order.refundReceipt = { ...receipt, returnedAt: order.refundedAt, source: receipt.cashCents ? 'local-cash-record-reversal' : 'platform-accounts', reviewer: actorName(actor), reason };
        restoreStock(store, order); event(order, 'refunded', actor);
      }
    }
    order.review = { decision: input.decision, reason, actor: actorName(actor), at: now() }; store.audit(actorName(actor), '审核门店退款：' + input.decision, id);
    return offlineOrderView(store.put('offlineOrders', id, order, order.version));
  });
}

/**
 * 门店订单原路退款
 *
 * 与商城退款同构，同样拆成三段：HTTP 调用放进 SQLite 事务会锁库数秒，
 * 且回滚会造成「钱已退、本地还是待核销」的最坏结果。
 *   1) 事务内冻结：startOfflineWechatRefund 推进到 refunding 并固定商户退款单号；
 *   2) 事务外请求：offline-wechat-refund.mjs 调微信，按结果分流；
 *   3) 事务内落账：finishOfflineWechatRefund 以订单状态为幂等闸门，
 *      由「同步 SUCCESS」「退款回调」「主动查询」三个入口共用。
 *
 * 金额口径：门店单允许「消费券 + 现金」混合，渠道侧只收现金部分，
 * 因此原交易金额取 wechatPayment.amountCents（恒等于 cashCents），本次退全额现金。
 */
export const offlineWechatOutRefundNo = (orderId, attempt = 0) => {
  const stem = String(orderId).replace(/^OFF-/, '').replace(/[^a-zA-Z0-9]/g, '');
  // 明确失败后换号重试：微信已关闭的退款单不能复用原号，用 -1/-2 后缀保持 32 位以内
  return 'OFFR' + stem.slice(0, attempt > 0 ? 26 : 28) + (attempt > 0 ? '-' + Math.min(9, attempt) : '');
};

/** 事务内冻结：只改 order 对象，由调用方（审核事务）统一保存 */
export function startOfflineWechatRefund(store, order, receipt, reason, actor) {
  if (!receipt || receipt.source !== 'wechat-pay') fail('该订单不是渠道实收，不能走原路退款', 409);
  const transactionId = String(receipt.transactionId || order.wechatPayment?.transactionId || '');
  if (!transactionId) fail('订单缺少渠道交易单号，无法原路退款', 409);
  const totalCents = Number(order.wechatPayment?.amountCents || 0);
  if (!Number.isInteger(totalCents) || totalCents <= 0) fail('订单渠道实收金额异常，无法退款', 409);
  const refundCents = Number(order.cashCents || 0);
  if (!Number.isInteger(refundCents) || refundCents <= 0 || refundCents > totalCents) fail('退款金额与渠道实收不一致，请人工核对后再处理', 409);

  const previous = order.wechatRefund || {};
  // 失败重发时换号：attempt 取已失败次数，保证与上一次的单号不同
  const attempt = Number(previous.attempts || 0);
  order.wechatRefund = {
    outRefundNo: previous.outRefundNo || offlineWechatOutRefundNo(order.id, attempt),
    transactionId,
    refundCents,
    totalCents,
    status: 'refunding',
    reason: String(reason || '').slice(0, 300),
    requestedAt: previous.status === 'failed' ? now() : (previous.requestedAt || now()),
    attempts: Number(previous.attempts || 0) + 1
  };
  order.status = 'refunding';
  event(order, 'wechat_refund_started', actor);
  store.audit(actorName(actor), '同意门店退款，待原路退回 ¥' + (refundCents / 100).toFixed(2), order.id);
  return order.wechatRefund;
}

/**
 * 事务内落账：原路退款成功后才回补券与库存（钱没退之前不能先还券）。
 * source 区分来源：'wechat-pay-refund' 为系统发起的原路退款，
 * 'wechat-pay-refund-manual' 为后台登记「已在微信商户平台手工退款」的结果。
 */
function settleOfflineRefund(store, id, wx = {}, actor, source) {
  return store.transaction(() => {
    const order = byId(store, 'offlineOrders', id);
    const state = offlineStateAt(order);
    if (state === 'refunded') return offlineOrderView(order);
    if (state === 'redeemed') fail('订单已核销，请先与门店和会员核对实物与款项', 409);
    const receipt = order.paymentReceipt;
    validateFrozenPayment(order);
    if (!receipt || receipt.source !== 'wechat-pay') fail('订单付款凭证缺失或来源不符，无法落账', 409);
    const returned = Number(wx.refundCents || 0);
    if (Number.isInteger(returned) && returned > 0 && returned !== Number(order.cashCents)) fail('渠道退回金额与订单现金不一致（' + (returned / 100).toFixed(2) + ' 元）', 409);

    // 券按「实扣」回补：券不足时差额记为 shortfall 未真正扣过，不能照快照多退
    const usedUnits = Math.max(0, Number(receipt.consumptionUnits || 0) - Number(receipt.consumptionShortfallUnits || 0));
    if (receipt.electronicUnits) postAccountExact(store, order.memberId, 'currency_cny', receipt.electronicUnits, 'offline_refund', id, '未核销门店订单退款（原路退回）回原抵扣券账户', actor, id, { buckets: { barter: 0, general: Number(receipt.electronicUnits) } });
    if (usedUnits) postAccountExact(store, order.memberId, 'currency_xfq', usedUnits, 'offline_refund', id, '未核销门店订单退款（原路退回）回原消费券账户', actor);

    order.status = 'refunded'; order.refundedAt = now();
    order.refundReceipt = {
      ...receipt,
      returnedAt: order.refundedAt,
      source,
      refundId: String(wx.refundId || ''),
      outRefundNo: String(wx.outRefundNo || order.wechatRefund?.outRefundNo || ''),
      reviewer: actorName(actor),
      reason: String(order.wechatRefund?.reason || wx.reason || '')
    };
    order.wechatRefund = { ...(order.wechatRefund || {}), status: 'SUCCESS', refundId: String(wx.refundId || ''), successTime: String(wx.successTime || ''), finishedAt: now(), ...(source === offlineRefundSourceWechatManual ? { manual: true } : {}) };
    order.wechatPayState = 'refunded';
    restoreStock(store, order); event(order, 'refunded', actor);
    store.audit(actorName(actor), (source === offlineRefundSourceWechatManual ? '登记微信商户平台手工退款' : '门店订单原路退款到账') + ' ¥' + (Number(order.cashCents) / 100).toFixed(2), id);
    return offlineOrderView(store.put('offlineOrders', id, order, order.version));
  });
}

/** 事务内落账（系统发起的原路退款：同步 SUCCESS / 退款回调 / 主动查询三个入口共用） */
export function finishOfflineWechatRefund(store, id, wx = {}, actor = { role: 'admin', subject: 'wechat-refund-callback' }) {
  const order = byId(store, 'offlineOrders', id);
  const state = offlineStateAt(order);
  // 微信会重发回调：已退完的直接返回，不重复回补券与库存
  if (state === 'refunded') return offlineOrderView(order);
  if (state !== 'refunding') fail('订单不在原路退款处理中，无法落账', 409);
  return settleOfflineRefund(store, id, wx, actor, offlineRefundSourceWechatAuto);
}

/**
 * 后台登记「已在微信商户平台手工退款」的结果。
 *
 * 为什么要有这个入口：门店原路退款接入之前，线下退过款的订单钱已退回用户，
 * 但本地仍是「待核销」——会员还能拿核销码提货，商家结算也没冲回，属于资损风险。
 * 这类订单必须能凭退款单号补记，而不必（也不能）再向微信发起一次退款。
 * 因此要求：渠道实收单 + 未核销 + 勾选确认 + 填退款单号，全程留审计。
 */
export function markOfflineRefundExternal(store, id, input = {}, actor = { role: 'admin', subject: 'admin' }) {
  if (actor?.role !== 'admin') fail('须由平台后台登记', 403);
  const refundId = text(input.externalRefundId, '退款单号', 64);
  if (input.confirmExternalRefund !== true) fail('请先确认这笔款已在微信商户平台退回，登记后不可撤销');
  return store.transaction(() => {
    const order = byId(store, 'offlineOrders', id);
    const state = offlineStateAt(order);
    if (state === 'refunded') return offlineOrderView(order);
    if (!['paid', 'refund_pending', 'refunding'].includes(state)) fail('当前订单状态不能登记退款（已核销、已取消或未付款）', 409);
    const receipt = order.paymentReceipt;
    if (!receipt || receipt.source !== 'wechat-pay' || !Number(receipt.cashCents)) fail('只有渠道实收且含现金的门店订单可登记外部退款', 409);
    const note = text(input.reason, '登记说明', 300);
    store.audit(actorName(actor), '登记微信商户平台手工退款（退款单号 ' + refundId + '）：' + note, id);
    return settleOfflineRefund(store, id, { refundId, successTime: input.refundedAt ? String(input.refundedAt) : now(), reason: note }, actor, offlineRefundSourceWechatManual);
  });
}

/** 事务内：退款处理中的中间状态更新（PROCESSING 或结果不确定） */
export function patchOfflineWechatRefund(store, id, patch, actor = { role: 'admin', subject: 'wechat-refund' }) {
  return store.transaction(() => {
    const order = byId(store, 'offlineOrders', id);
    if (offlineStateAt(order) !== 'refunding') return offlineOrderView(order);
    order.wechatRefund = { ...(order.wechatRefund || {}), ...patch, updatedAt: now() };
    return offlineOrderView(store.put('offlineOrders', id, order, order.version));
  });
}

/**
 * 事务内：明确失败（或渠道侧已关闭）时退回「退款审核中」并清空退款单号，
 * 下次审核会用新单号重新发起，避免复用微信已关闭的单号被拒。
 */
export function releaseOfflineWechatRefund(store, id, message, actor = { role: 'admin', subject: 'wechat-refund' }) {
  return store.transaction(() => {
    const order = byId(store, 'offlineOrders', id);
    if (offlineStateAt(order) !== 'refunding') return offlineOrderView(order);
    const attempts = Number(order.wechatRefund?.attempts || 0);
    order.wechatRefund = { ...(order.wechatRefund || {}), status: 'failed', error: String(message || '').slice(0, 300), outRefundNo: '', failedAt: now(), attempts };
    order.status = 'refund_pending';
    event(order, 'wechat_refund_released', actor);
    store.audit(actorName(actor), '门店原路退款未完成，退回待审核：' + String(message || '').slice(0, 120), id);
    return offlineOrderView(store.put('offlineOrders', id, order, order.version));
  });
}

/** 门店单是否处于原路退款处理中（供对账与后台展示） */
export function offlineRefundPending(order) {
  return offlineStateAt(order) === 'refunding' && Boolean(String(order.wechatRefund?.outRefundNo || ''));
}
