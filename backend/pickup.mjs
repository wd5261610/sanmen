import { randomBytes, createHash } from 'node:crypto';
import { fail } from './domain.mjs';
import { isConsumptionItem, frozenAccountPolicy, barterArea } from './consumption-rules.mjs';
import { isSpecialPackageItem, hasFullCashRecord, hasSpecialPackagePayment } from './special-package.mjs';
import { settleReferralRewards } from './discover-referral.mjs';
import { settleBarterOrder } from './barter.mjs';
import { afterSaleExpired, pickupRedeemed } from './order-lifecycle.mjs';
import { queueShippingUpload } from './shipping-state.mjs';
import { grantReportingPointsSafely } from './reporting-points.mjs';
import { createOrderSettlement } from './merchant-onboarding.mjs';
import { ensureEntitlements } from './package-entitlements.mjs';
import { settlePackageCashConversionSafely } from './package-cash-conversion.mjs';

const now = () => new Date().toISOString();
const clean = (value, label, max = 100) => { if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail('请填写有效' + label); return value.trim(); };
const member = (store, id) => { const row = store.get('members', id); if (!row || row.status !== 'normal' || row.source === 'synthetic') fail('会员不可用', 403); return row; };
const admin = actor => { if (actor?.role !== 'admin') fail('需要平台管理员权限', 403); };
const revision = (row, input) => { if (row && input.version !== row.version) fail('资料已更新，请刷新后重试', 409); };
/**
 * 自提资格：自营专区、特惠套餐、易货专区、好物优选的本地现货。
 *
 * 易货专区 2026-12-02 起开放自提。此前的口径是「纯券交换，不产生实物出货单」，
 * 默认易货商品只能由商家快递发出；但易货成交的同样是实物，客户到总仓/门店自提
 * 完全成立，且能省掉一趟快递。判定只用 purchaseArea：下单前的 classifiedItems
 * 与订单行都带这个字段，不依赖商品 categories —— 易货商品不挂专区标签。
 *
 * 好物优选同日放开：以前整区一律配送，因为区内多数是供应链代发；现在按订单行的
 * `noPickup` 快照区分 —— 总仓/商家门店有现货的可以自提，供应链代发/运营标记「仅配送」的仍然只能配送。
 * `noPickup` 一律优先：任一行为 true 就不是自提单，与建单闸门保持同一口径。
 */
const pickupEligibleItem = item => !item.noPickup && (isConsumptionItem(item) || isSpecialPackageItem(item)
  || item.purchaseArea === barterArea || item.purchaseArea === 'benefits');
export const pickupEligibleItems = items => Array.isArray(items) && items.length > 0 && items.every(pickupEligibleItem);
/**
 * 拼团中奖单的自提资格。
 *
 * 拼团商品不像自营专区那样固定在某个专区，`pickupEligibleItems` 直接套过来会让大多数
 * 拼团商品失去自提资格，所以单独判定，只排两类：
 *   - 好物优选（`benefits`）：供货商异地代发，门店根本没有货；
 *   - 易货专区（`barter`）：易货商品不参与拼团，这里排除是防御异常数据（混进团单会让
 *     90/5/5 的券分账和拼团本金退回两套口径撞在一起）。易货本身的自提资格由
 *     `pickupEligibleItems` 单独放行，与此处无关。
 * 其余商品一律允许「中奖后凭码到店提货」，与业务口径一致。
 */
export const promotionPickupItems = items => Array.isArray(items) && items.length > 0 && items.every(i => ![barterArea, 'benefits'].includes(i.purchaseArea));
/** 订单是否属于拼团（下单就挂在团上，或付款后写了拼团凭证，两种都要认）。 */
const isPromotionOrder = order => Boolean(order && (order.promotionGroupId || order.promotionPayment?.groupId));
// 拼团单只有**中奖之后**才是自提单：未开奖时还不知道货归谁，未中奖的商品本来就不是他的。
export const pickupEligibleOrder = order => pickupEligibleItems(order?.items) || Boolean(isPromotionOrder(order) && order.promotionWon === true && promotionPickupItems(order?.items));
// 拼团单不再无条件排除：中奖后它就是一张真实待提货的订单，配送单则因 fulfillment 不是 pickup 自然落选。
export const isPickupOrder = order => Boolean(order && order.source !== 'synthetic' && order.fulfillment === 'pickup' && pickupEligibleOrder(order));
const activePoint = (store, row) => row?.status === 'normal' && row.source !== 'synthetic' && (row.type === 'warehouse' || store.get('stores', row.storeId)?.status === 'normal');
export function pickupPoints(store, all = false) { return store.all('pickupPoints').filter(row => row.source !== 'synthetic' && (all || activePoint(store, row))); }
export function pickupSnapshot(store, id) {
  const row = typeof id === 'string' && store.get('pickupPoints', id);
  if (!activePoint(store, row)) fail('请选择已启用的总仓或门店自提点', 409);
  return { id: row.id, name: row.name, type: row.type, typeName: row.type === 'warehouse' ? '总仓' : '门店', address: row.address, phone: row.phone, storeId: row.storeId || '' };
}
export function savePickupPoint(store, id, input, actor) {
  admin(actor);
  return store.transaction(() => {
    const old = id ? store.get('pickupPoints', id) : null;
    if (id && !old) fail('自提点不存在', 404); revision(old, input);
    if (!['warehouse', 'store'].includes(input.type) || !['normal', 'hidden'].includes(input.status)) fail('自提点类型或状态不正确');
    const shop = input.type === 'store' && store.get('stores', input.storeId);
    if (input.type === 'store' && (!shop || shop.source === 'synthetic')) fail('请选择实际门店');
    if (old && (old.type !== input.type || old.storeId !== (shop?.id || ''))) fail('已有自提点不能更换类型或所属门店，请另建自提点', 409);
    const row = store.put('pickupPoints', id || store.id('pickup-'), { name: clean(input.name, '自提点名称'), type: input.type, storeId: shop?.id || '', address: clean(input.address, '自提地址', 300), phone: clean(input.phone, '联系电话', 40), status: input.status, source: 'local' }, old?.version);
    store.audit(actor.subject, old ? '修改商城自提点' : '新增商城自提点', row.id); return row;
  });
}
export function savePickupStaff(store, input, actor) {
  admin(actor);
  return store.transaction(() => {
    member(store, input.memberId);
    if (!store.get('pickupPoints', input.pointId) || !['normal', 'hidden'].includes(input.status)) fail('自提核销授权资料不正确');
    const id = createHash('sha256').update(input.memberId + '\0' + input.pointId).digest('hex'), old = store.get('pickupStaff', id);
    if (old) revision(old, input); else if (input.version !== 0) fail('授权版本不正确', 409);
    const row = store.put('pickupStaff', id, { memberId: input.memberId, pointId: input.pointId, status: input.status, source: 'local' }, old?.version);
    store.audit(actor.subject, '更新商城自提核销人员授权', id); return row;
  });
}
export function staffPickupPoints(store, memberId) {
  member(store, memberId);
  const ids = store.all('pickupStaff').filter(r => r.memberId === memberId && r.status === 'normal').map(r => r.pointId);
  return pickupPoints(store).filter(row => ids.includes(row.id)).map(row => ({ id: row.id, name: (row.type === 'warehouse' ? '总仓自提 · ' : '门店自提 · ') + row.name, pickup: true }));
}
export function pickupPaid(order) {
  if (!order.paymentAt || ['unpaid', 'cancelled', 'refunded'].includes(order.state)) return false;
  // 拼团单的钱在 promotionPayment 里（40% 抵扣券 + 60% 消费券），没有 consumptionPayment
  // 或 cashPayment 可查。中奖且本金未退回 = 货款确实留在了平台，可以出货。
  if (order.promotionPayment) return Boolean(order.promotionWon) && !order.promotionPayment.principalReturned;
  // 特惠套餐两套凭证并存：历史全额现金单看 cashPayment，按比例新单的凭证在 consumptionPayment。
  if (order.items.every(i => isSpecialPackageItem(i))) return hasSpecialPackagePayment(order);
  // 微信全额实收：回调确认时由状态机写入 cashPayment，视为已付款。
  const c = order.cashPayment;
  if (c?.source === 'wechat-pay' && c.status === 'recorded' && c.cashCents === order.totalCents && !(c.electronicCents > 0) && !(c.walletCents > 0)) return true;
  const receipt = order.consumptionPayment;
  if (!receipt || receipt.returnedAt || receipt.model !== order.paymentPolicy?.model) return false;
  // 微信混合支付单（券 + 现金）的凭证写在回调里，必须与**预下单快照**核对而不是重算冻结策略：
  // 券在等待支付期间可能被会员花掉，回调按实扣留下 shortfall 已另有留痕跟进，
  // 若这里再按原策略比对，就会出现「钱已付、货提不走」的断点。
  if (order.wechatPaySnapshot) {
    const snap = order.wechatPaySnapshot, shortfall = order.voucherShortfall || {};
    const settledUnits = Number(receipt.electronicUnits || 0) + Number(receipt.voucherUnits || 0) + Number(receipt.consumptionUnits || 0)
      + Number(shortfall.electronicUnits || 0) + Number(shortfall.voucherUnits || 0) + Number(shortfall.consumptionUnits || 0);
    return Number(order.wechatPayment?.amountCents) === Number(snap.cashCents)
      && Number(receipt.cashCents) === Number(snap.cashCents)
      && settledUnits === Number(snap.electronicUnits || 0) + Number(snap.voucherUnits || 0) + Number(snap.consumptionUnits || 0);
  }
  try {
    const policy = frozenAccountPolicy(order.totalCents, order.paymentPolicy);
    // 2026-12-07：自营专区 / 好物优选允许券不足时按可用余额部分抵扣，
    // 实扣券额会小于冻结快照，逐项相等会把「钱已付」判成未付款、提不了货。
    // 口径改为：三项之和 = 订单总额，且各券不超过冻结上限（多扣一分都不认）。
    if (policy.model !== receipt.model) return false;
    if (!Number.isSafeInteger(Number(receipt.cashCents)) || Number(receipt.cashCents) < 0) return false;
    // 凭证里的 cashCents 是「消费券抵扣前的余款」，voucherUnits 是从中抵掉的部分，不重复相加
    const settled = Number(receipt.electronicUnits || 0) + Number(receipt.consumptionUnits || 0)
      + Number(receipt.walletUnits || 0) + Number(receipt.cashCents || 0) * 100;
    // 特惠套餐的消费券按「能抵多少抵多少」扣（2026-12-08），实扣可以超过商品配比的 40%，
    // 上限是订单总额；其余板块仍以冻结策略为上限，多扣一分都不认。
    const consumptionCap = order.purchaseArea === 'gifts' ? Number(policy.totalUnits || 0) : Number(policy.consumptionUnits || 0);
    // 随机立减只减现金，不改变券额；结算校验要扣掉立减后再比对，否则新单永远差几角。
    const expectedUnits = Number(order.totalCents || 0) * 100 - Number(order.randomDiscountCents || 0) * 100;
    return settled === expectedUnits
      && Number(receipt.electronicUnits || 0) <= Number(policy.electronicUnits || 0)
      && Number(receipt.consumptionUnits || 0) <= consumptionCap;
  } catch { return false; }
}
// Called inside the existing payment transaction; no second payment or reward is posted.
export function ensurePickupCode(store, order) {
  if (!isPickupOrder(order) || order.state !== 'shipping' || order.pickupReceipt || !pickupPaid(order) || pendingRefund(store, order)) return;
  if (!store.get('pickupCodes', order.id)) store.put('pickupCodes', order.id, { orderId: order.id, token: randomBytes(20).toString('hex'), source: 'local' });
}
// 退款处理中（refunding）同样要拦住核销：钱正在退，货不能再出
const pendingRefund = (store, order) => store.all('refunds').some(r => r.orderId === order.id && ['pending', 'refunding'].includes(r.status));
export function pickupOrderView(store, order, includeCode = false, actor = null) {
  if (!isPickupOrder(order)) fail('该订单不属于自营专区或特惠套餐自提订单', 409);
  const pending = pendingRefund(store, order), paid = pickupPaid(order), receipt = order.pickupReceipt;
  // 前端入口与后端闸门必须用同一套售后期口径，否则会员点得进去却在提交时被拒。
  // 后台（客服）不受「无理由期」限制：质量问题由人工判断，会员自助入口才按期关闭。
  const actable = ['shipping', 'receiving', 'commenting', 'completed'].includes(order.state) && !pending;
  const canRefund = actable && (actor?.role === 'admin' || (!pickupRedeemed(order) && !afterSaleExpired(order)));
  const canRedeem = order.state === 'shipping' && paid && !pending && !receipt;
  // 新订单在下单时就锁定具体门店；历史订单没有 pickup 快照，只能用已完成的核销回执还原。
  const point = order.pickup || (receipt ? receipt.point || (order.pickup?.id === receipt.pointId ? order.pickup : null) : null);
  const state = order.state === 'refunded' ? 'refunded' : receipt ? 'redeemed' : order.state === 'cancelled' ? 'cancelled' : order.state === 'unpaid' ? 'unpaid' : pending ? 'refund_pending' : canRedeem ? 'paid' : 'unavailable';
  const labels = { redeemed: '已提货', paid: '待核销提货', unpaid: '待付款', refund_pending: '退款审核中', refunded: '已退款', cancelled: '已取消', unavailable: '暂不可核销' };
  const code = canRedeem && store.get('pickupCodes', order.id);
  // 拼团中奖单要单独标「拼团中奖」，不能笼统算成自营专区：门票（券）付的是拼团价，
  // 与自营专区的 50% 现金口径完全不同，混在一起会被当成漏收款。
  const promotion = isPromotionOrder(order);
  const purchaseArea = promotion ? 'group' : order.purchaseArea || (isSpecialPackageItem(order.items[0]) ? 'gifts' : 'savings');
  // 易货自提单要单独标「易货专区」：券标价、分账比例（90/5/5）与自营专区完全不同，
  // 混进「自营专区」会让核销员按现金单核对，对不上账。
  const areaName = promotion ? '拼团中奖' : purchaseArea === barterArea ? '易货专区' : purchaseArea === 'benefits' ? '好物优选' : isSpecialPackageItem(order.items[0]) ? '特惠套餐' : '自营专区';
  return { id: order.id, pickup: true, updatedAt: order.updatedAt, createdAt: order.createdAt, memberId: order.memberId, memberName: order.memberName, reviewStatus: order.reviewStatus || '', riskFlags: order.riskFlags || [], testOrder: order.testOrder === true, purchaseArea, areaName, state, stateName: labels[state], originalState: order.state, // 全额现金单要区分「谁收的钱」：渠道回调写的凭据和后台本地记账都会命中 hasFullCashRecord，
// 若一律标成「本地调试」，核销员会以为这单没真收到钱，售后与对账也会被误导。
  paymentLabel: hasFullCashRecord(order) ? (order.cashPayment?.source === 'wechat-pay' ? '渠道实收' : '本地调试收款记账（非渠道实收）') : '', point, pickupContact: order.address ? { name: order.address.name, phone: order.address.phone } : null, storeName: point?.name || (receipt ? '历史提货地点未记录' : '历史订单未绑定门店'), productName: order.items.map(i => i.name + ' × ' + i.quantity).join('；'), items: order.items.map(i => ({ name: i.name, quantity: i.quantity, skuName: i.skuName })), quantity: order.items.reduce((n, i) => n + i.quantity, 0), total: (order.totalCents / 100).toFixed(2), canRedeem, canRefund, paidAt: order.paymentAt, redeemedAt: receipt?.at || '', redeemedBy: receipt?.method || '', validityText: point ? `请到 ${point.name}（${point.address}）提货，联系电话 ${point.phone}；整单一次提货` : promotion ? '中奖商品，请按平台通知的地点整单一次提货' : '历史订单未绑定具体门店，请联系平台确认提货地点', evidence: receipt ? { signature: receipt.signature || null, photo: receipt.photo || null } : null, ...(includeCode && code ? { redemptionCode: 'HBXPICKUP:' + code.token } : {}) };
}
export function readPickupOrder(store, id, actor) {
  const order = store.order(id);
  if (!order || actor.role !== 'admin' && order.memberId !== actor.subject) fail('订单不存在', 404);
  return store.transaction(() => {
    if (actor.role === 'member') ensurePickupCode(store, order);
    return pickupOrderView(store, order, actor.role === 'member', actor);
  });
}
function staffOrder(store, actor, code) {
  if (actor?.role !== 'member') fail('请登录核销人员账号', 401);
  const ids = staffPickupPoints(store, actor.subject).map(p => p.id);
  if (!ids.length) fail('当前会员没有商城自提核销权限', 403);
  if (typeof code !== 'string' || !/^HBXPICKUP:[a-f0-9]{40}$/.test(code)) fail('自提核销码格式不正确');
  const record = store.all('pickupCodes').find(row => row.token === code.slice(10));
  const order = record && store.order(record.orderId);
  if (!order || !isPickupOrder(order)) fail('核销码无效', 404);
  return order;
}
export function inspectPickupCode(store, actor, code) { return { ...pickupOrderView(store, staffOrder(store, actor, code), false, actor), redemptionPoints: staffPickupPoints(store, actor.subject) }; }
export function redeemPickupOrder(store, id, input, actor) {
  return store.transaction(() => {
    const order = actor.role === 'admin' ? store.order(id) : staffOrder(store, actor, input.code);
    if (!order || order.id !== id || !isPickupOrder(order)) fail('自提订单不存在', 404);
    if (input.wholeOrder !== true || ['quantity', 'redeemQuantity', 'partialQuantity'].some(k => Object.hasOwn(input, k))) fail('须核对整单全部商品一次提货，不支持分次核销');
    if (order.pickupReceipt) return pickupOrderView(store, order);
    if (input.updatedAt !== order.updatedAt) fail('订单已更新，请重新读取核销码', 409);
    if (!pickupOrderView(store, order).canRedeem) fail('当前订单不可核销，请检查付款及退款审核状态', 409);
    const point = pickupSnapshot(store, input.pointId);
    if (actor.role !== 'admin' && !staffPickupPoints(store, actor.subject).some(p => p.id === point.id)) fail('未获授权在该自提点核销', 403);
    member(store, order.memberId);
    if (store.get('pickupReceipts', order.id)) fail('提货回执已存在，请联系平台', 409);
    const evidence = value => {
      if (!value) return null;
      const row = store.get('memberUploads', String(value));
      if (!row || row.memberId !== actor.subject) fail('核销凭证图片不存在', 404);
      return { id: row.id, name: row.name, url: '/api/admin/member-media/' + row.id };
    };
    const signature = evidence(input.signatureImageId), photo = evidence(input.photoImageId);
    if (actor.role !== 'admin' && !signature && !photo) fail('请上传顾客签字或提货现场照片', 409);
    const at = now();
    order.pickupReceipt = { at, actor: actor.subject, method: actor.role === 'admin' ? '平台后台人工' : '店员扫码', pointId: point.id, point, quantity: order.items.reduce((n, i) => n + i.quantity, 0), ...(signature ? { signature } : {}), ...(photo ? { photo } : {}) };
    // 自提核销即交易完成：没有配送签收环节，也不适用7天无理由退货期。
    order.state = 'completed'; order.receivedAt = at; order.firstReceivedAt ||= at; order.completedAt = at;
    Object.assign(order, queueShippingUpload(order));
    store.put('pickupReceipts', order.id, { orderId: order.id, memberId: order.memberId, ...order.pickupReceipt });
    // 核销提货就是履约确认：积分与抵扣券在这一刻才发（付款成功不再提前发）。
    // 发放失败只留痕不阻断——货必须先交到会员手里，账由自动巡检补。
    grantReportingPointsSafely(store, order, actor);
    settleReferralRewards(store, order, actor);
    settleBarterOrder(store, order, actor);
    // 套餐权益同样在核销这一刻生效（2026-12-08 用户定：所有权益统一由履约确认触发）：
    // 旅游券权益包 + 直推人抵扣券按套餐价 40% 转消费券。两者都幂等，失败只留痕。
    settlePackageCashConversionSafely(store, order, actor);
    ensureEntitlements(store, order, { actor });
    // 好物优选（以及任何挂商家店铺的自提单）核销就是履约完成，没有「发货 → 签收」这一环，
    // 配送路径里的 createOrderSettlement（domain.mjs 完成订单时）永远不会被触发。
    // 不在这里补，商家的分账台账会整块缺失：商家后台看不到这笔收入，平台也没法按期结算。
    // 易货与平台自营在 merchantShareOf 里返回 kind≠merchant，本调用对它们是空操作。
    createOrderSettlement(store, order, actor);
    store.audit(actor.subject, '商城自提整单核销', id);
    return pickupOrderView(store, store.saveOrder(order));
  });
}
export function pickupWorkspace(store, params = new URLSearchParams()) {
  const date = value => value ? new Date(value).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '';
  const today = date(Date.now()), start = params.get('start') || today.slice(0, 7) + '-01', end = params.get('end') || today;
  const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
  if (!validDate(start) || !validDate(end) || start > end || end > today) fail('请选择有效的报表日期');
  const area = params.get('area') || '', pointId = params.get('pointId') || '';
  if (area && !['savings', 'gifts', 'group', barterArea, 'benefits'].includes(area)) fail('订单来源不正确');
  const all = store.orders().filter(isPickupOrder).map(o => ({ ...pickupOrderView(store, o), createdAt: o.createdAt }));
  const rows = all.filter(o => (!area || o.purchaseArea === area) && (!pointId || o.point?.id === pointId));
  const within = time => date(time) >= start && date(time) <= end;
  const metric = list => ({ orders: list.length, quantity: list.reduce((n, r) => n + r.quantity, 0) });
  return { points: pickupPoints(store, true), staff: store.all('pickupStaff'), orders: rows, report: { start, end, created: metric(rows.filter(r => within(r.createdAt))), redeemed: metric(rows.filter(r => within(r.redeemedAt))), pending: metric(rows.filter(r => r.state === 'paid')), refundsPending: metric(rows.filter(r => r.state === 'refund_pending')) } };
}
