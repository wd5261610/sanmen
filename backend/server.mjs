import { merchantPaymentSettings, paymentSettings } from './suixingpay.mjs';
import { huifuSettings, huifuShop, saveHuifuShop } from './huifu.mjs';
import { handleHuifuNotify, handleHuifuRefundNotify, handleSxfNotify, handleSxfRefundNotify, pollSxfPayments } from './suixingpay-http.mjs';
import http from 'node:http';
import cluster from 'node:cluster';
import os from 'node:os';
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { openStore, hashToken } from './store.mjs';
import { createCatalogCache } from './catalog-cache.mjs';
import { migrateBrandDisplay, migrateBrandCatalog } from './branding.mjs';
import { cleanupLegacyActivityData } from './legacy-cleanup.mjs';
import { ensureActivityNotice } from './activity-notice.mjs';
import { normalizeCategoryStatus } from './category-status.mjs';
import { ensureRegions, migrateProductRegions, listRegions, regionOptions, filterByRegion, regionScope } from './regions.mjs';
import { schemas, settingSchemas, menu, orderStates } from './schema.mjs';
// 好物优选首屏：主题横幅（图片/视频）+ 爆款双位（后台指定，超 7 天未设置自动换成近 30 天销量前二）。
import { readDecor, resolveDecor, validateDecorAssets, manualDaysLeft, manualFreshDays, salesWindowDays, decorSettingKey, decorSettingKeys, scopeOfDecorKey, decorScopes, topSellers } from './discover-decor.mjs';
import { fail, validate, publicProduct, createOrder, orderAction, preserveProductImages, updateProductSaleSettings } from './domain.mjs';
import { pickupForbidden, supplyChainProductIds } from './fulfillment-rules.mjs';
// 列表/详情的「配送价起」与结算页共用同一个计价函数，避免两套口径。
import { fromFreightCents, barterFreightCents } from './freight-zones.mjs';
import { seedPlatform } from './platform-seed.mjs';
import { handlePlatform, validateOwnership } from './platform.mjs';
import { handleManagement, protectBalances, rejectRetiredAccounts, validateRemoval, stripRetiredPlacementRecord } from './platform-management.mjs';
// 经营模式约束：自营模式下商品必须挂在平台主店，商家后台的写入路径也要拦一次
import { assertProductShop, isSelfOperated, publicProductVisible, publicShopName } from './business-model.mjs';
import { runAutomations } from './platform-automation.mjs';
import { flushPrintQueue, afterDelivery, flushStockPrints, afterRefundPrint } from './print-dispatch.mjs';
import { handleMember, publicExtras } from './member.mjs';
import { saveMemberImage, memberImage } from './member-forms.mjs';
import { createWechatAuth, wechatConfigFromEnv } from './wechat-auth.mjs';
import { createPhoneAuth } from './phone-auth.mjs';
import { createWechatPhone } from './wechat-phone.mjs';
import { ensureGroupProduct } from './group-sessions.mjs';
import { createPasswordChanger } from './admin-password.mjs';
import { formatAccount } from './account-amount.mjs';
import { paymentBreakdown, ledgerBreakdown, sumBreakdown, withPayment, withLedgerPayment } from './payment-breakdown.mjs';
import { formatReportingPoints } from './reporting-points.mjs';
import { parseVariantPath, ensureVariant, variantContentType } from './image-variants.mjs';
import { memberTypeOf, memberTypeLabels, isMerchantMember, merchantBadge } from './member-types.mjs';
import { isBackofficeRole, canWriteBackoffice, backofficeRoleLabels, listAdminAccounts, createAdminAccount, resetAdminPassword, setAdminAccountStatus, canUsePlatform, menuForAccount, setAdminAccountShop, setAdminAccountPermissions, accessDenialFor, grantsOf } from './backoffice-accounts.mjs';
import { alwaysAllowedResources } from './permission-catalog.mjs';
import { handleVenueLogin, handleVenue, handleMemberEntitlements, handlePackageAdmin } from './package-http.mjs';
import { subscriptionCertificate } from './subscription-certificate.mjs';
import { isSpecialPackageProduct, offlineTransferRule } from './special-package.mjs';
import { barterOverview, barterMerchantAccount, saveBarterRule, createBarterMerchant, signBarterAgreement, setBarterMerchantStatus, setBarterMerchantWarehouse, approveBarterProduct, rejectBarterProduct, setBarterProductStatus, writeOffBarterDebt, barterStorefront, barterMerchantOptions, barterProductDetail } from './barter.mjs';
import { inviteGiftOverview, saveInviteGiftRule, releaseLegacyInviteHolds } from './invite-gift.mjs';
import {
  listApplications as listMerchantApplications, applicationDetail as merchantApplicationDetail,
  onboardingRule, saveOnboardingRule, createApplication as createMerchantApplication,
  updateApplication as updateMerchantApplication, submitApplication as submitMerchantApplication,
  reviewApplication as reviewMerchantApplication, signAgreement as signMerchantAgreement,
  registerDeposit as registerMerchantDeposit, adjustDeposit as adjustMerchantDeposit,
  activateMerchant, setMerchantStatus as setMerchantApplicationStatus,
  addQualification, updateQualification, removeQualification,
  qualificationAlerts, listSettlements as listMerchantSettlements, markSettlement,
  merchantSelfView, onboardingRuleKey as merchantRuleKey, updateShopConfig as updateMerchantShopConfig,
  saveBankAccount as saveMerchantBankAccount, bankAccountView, maskAccountNo,
  barterMerchantIdForShop
} from './merchant-onboarding.mjs';
import { isConsumptionProduct, isDiscoverProduct } from './consumption-rules.mjs';
import { handleOffline } from './offline-http.mjs';
import { listOfflineOrders } from './offline-stores.mjs';
import { handlePickup } from './pickup-http.mjs';
import { handlePrint } from './print-http.mjs';
import { handleMemberPay, handleMemberH5Pay, handlePayNotify } from './pay-http.mjs';
import { handleRefundAction, handleRefundNotify, settleDeferredRefunds } from './wechat-refund.mjs';
import { queryPayNotifyLogs, vendorPayLogView, verifyPayLogToken, payLogToken, rotatePayLogToken, ensurePayLogToken } from './pay-notify-log.mjs';
import { reconcileRefunds } from './refund-reconcile.mjs';
import { handleChangeCloudCallback, supplierMessageView } from './changecloud-http.mjs';
import { reconcileSupplierOrders } from './supplier-order.mjs';
import { reportPendingShipping, retryPendingShippings, listShippingCouriers } from './shipping-report.mjs';
import { expressOverview, createExpressWaybill, expressLabel, expressPath, cancelExpressWaybill } from './express-shipping.mjs';
import { pushOrderToFhd, handleFhdNotify, handleFhdShipping, fhdPanel, saveFhdSettings, checkFhdMerchant, fhdAuthUrl, syncFhdStatuses, autoPushPendingOrders, pushScheduledOrders } from './fhd-sync.mjs';
import { runOfflineSettlements, hasOfflineMerchant } from './offline-merchant.mjs';
import { localTestMember, localTestMemberRows, isLocalTestIdentity } from './local-test-members.mjs';
import { companyAccountView } from './company-account.mjs';
import { grantRootVouchers, planRootGrant, rootGrantOverview } from './root-grants.mjs';
import { bucketView } from './voucher-buckets.mjs';
import { retryPackageCashConversions, retryPackageCashConversionClawbacks } from './package-cash-conversion.mjs';
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mime = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.wxss': 'text/plain', '.wxml': 'text/plain', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4' };
function send(res, data, status = 200, headers = {}) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(data)); }
function requestOrigin(req, port) {
  const origin = req.headers.origin;
  // Some local browser middleware strips the Origin port. Require two browser
  // signals and the exact loopback Host before restoring only that missing port.
  if (['http://127.0.0.1', 'http://localhost'].includes(origin) && req.headers['sec-fetch-site'] === 'same-origin') {
    const expected = origin + ':' + port;
    try {
      if (req.headers.host === new URL(expected).host && new URL(req.headers.referer).origin === expected) return expected;
    } catch {}
  }
  return origin;
}
async function body(req, form = false) {
  let size = 0; const buffers = [];
  for await (const part of req) { size += part.length; if (size > 12 * 1024 * 1024) fail('请求内容过大', 413); buffers.push(part); }
  const raw = Buffer.concat(buffers).toString();
  if (form && /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return Object.fromEntries(new URLSearchParams(raw));
  try { return JSON.parse(raw || '{}'); } catch { fail('请求 JSON 格式不正确'); }
}
// 后台商品表单与列表：把 regionId 的动态选项换成本机真实地区（含已停用的，老商品才不会显示成空白）。
// optionsKind 在这里去掉，后台直接渲染普通下拉，不必再靠前端异步补选项。
function schemasWithRegions(store) {
  const options = regionOptions(store);
  const fields = schemas.products.fields.map(field => field.key === 'regionId' ? { ...field, options, optionsKind: undefined } : field);
  return { ...schemas, products: { ...schemas.products, fields } };
}
function filterRows(rows, params) {
  const q = (params.get('q') || '').trim().toLowerCase();
  const status = params.get('status'); const scope = params.get('scope');
  return rows.filter(row => (!status || (row.state || row.status || row.statusb) === status) && (!scope || row.scope === scope || row.placement === scope) && (!q || JSON.stringify(row).toLowerCase().includes(q)));
}
function paginate(rows, params) {
  const filtered = filterRows(rows, params);
  const limit = Math.min(100, Math.max(1, Number(params.get('limit')) || 10));
  const page = Math.max(1, Math.floor(Number(params.get('page')) || 1));
  return { rows: filtered.slice((page - 1) * limit, page * limit), total: filtered.length, page, limit };
}
// 一次请求内复用公开目录上下文：原来每个商品都要读一次经营模式、查一次店铺和供应商映射，
// 几十个商品就是上百次 SQL + JSON 解析，首页吞吐会被压到 200 rps 以下。
function catalogContext(store) {
  const shops = new Map(store.all('platformShops').map(shop => [shop.id, shop]));
  const supplierIds = supplyChainProductIds(store);
  // 运费模板一次读全：列表要给每件商品算「配送价（含运费）」，逐个查库会把列表拖回几十次 SQL。
  const freights = new Map(store.all('freight').filter(row => row.status === 'normal').map(row => [row.id, row]));
  const setting = store.setting('businessModel');
  // 与 businessModelSetting 保持一致：缺失或非法值都按默认的自营模式处理。
  const model = setting && setting.model ? setting.model : 'self-operated';
  return { shops, supplierIds, freights, selfOperated: model === 'self-operated' };
}
/**
 * 单件首重运费（分）。
 *
 * 与 `domain.createOrder` / `consumption-checkout.selection` 的算法保持一致：
 * 按件时单位数=1，按重量时单位数=商品重量；首费 + 超出首件部分按续件向上取整。
 * 这里只算「买 1 件」的运费，用于列表与详情展示「配送价 ¥X 起」；
 * 多件、满额包邮等精确金额仍由结算页的报价接口给出，两边口径不能各算一套。
 */
/**
 * 首件运费已迁到 freight-zones.fromFreightCents（分区模板与旧的按件/首重模板在这里分流）。
 * 保留注释是为了避免有人再写第三套公式。
 */
function productVisibleWith(store, product, context) {
  if (!product || product.status !== 'normal') return false;
  if (!context) return publicProductVisible(store, product);
  const shopId = product.shopId || 'local-main';
  if (context.selfOperated) return shopId === 'local-main';
  return context.shops.get(shopId)?.status === 'normal';
}
// 公开列表：商品按经营模式判定（自营模式只放平台主店），其它实体只看 status。
const publicRows = (store, kind, context = null) => store.all(kind).filter(p => p.status === 'normal' && (kind !== 'products' || productVisibleWith(store, p, context))).sort((a, b) => (b.weigh || 0) - (a.weigh || 0));
/**
 * 公开商品 + 店铺名 + 两个价。
 *
 * 多商家之后，同一个专区里并排摆着不同商家的货，列表卡片必须能说明「这件是谁家的」；
 * 以前只有详情页拼了 shopname，列表只有 shopId，小程序端拿不到可显示的名字。
 *
 * ⚠️ 2026-12-07 起 shopname 一律下发平台主店名（见 publicShopName）：
 * 后台允许商品挂商家店铺，但顾客端不出现商家名称。真名只在后台接口里给。
 *
 * 价格口径（2026-12-04 定）：`memberPrice` 就是**自提价**（不再另外存一份），
 * **配送价 = 自提价 + 运费**，所以配送价不落库、由这里按运费模板派生：
 * 列表/详情只给「买 1 件的到手价」，多件与满额包邮以结算页报价为准。
 * 供应链代发商品（pickupDisabled）没有自提，配送价就是唯一价格。
 */
const publicProductWithShop = (store, p, context = null) => {
  const pickupDisabled = context ? (context.supplierIds.has(p.id) || p.pickupDisabled === 'no') : pickupForbidden(store, p.id);
  const raw = context?.freights ? context.freights.get(p.freightId || 'default') : store.get('freight', p.freightId || 'default');
  const template = raw && raw.status === 'normal' ? raw : null;
  const baseCents = p.memberPrice === '' || p.memberPrice === undefined || p.memberPrice === null ? 0 : Math.round(Number(p.memberPrice) * 100);
  const freeAboveCents = template && Number(template.freeAbove) > 0 ? Math.round(Number(template.freeAbove) * 100) : 0;
  const firstFreight = template && !(freeAboveCents && baseCents >= freeAboveCents) ? fromFreightCents(store, template, p) : 0;
  // 易货商品的券价与运费不是同一币种：运费是人民币，展示成券要按 1 元 = 3 券折算，
  // 否则列表算出来的「配送价」会比结算页低三分之一。
  const freightShown = p.placement === 'barter' ? barterFreightCents(firstFreight) : firstFreight;
  return {
    ...publicProduct(p),
    shopname: publicShopName(store),
    pickupDisabled,
    pickupPrice: p.memberPrice === '' || p.memberPrice === undefined || p.memberPrice === null ? '' : Number(p.memberPrice).toFixed(2),
    deliveryFromPrice: baseCents ? ((baseCents + freightShown) / 100).toFixed(2) : '',
    firstFreight: (firstFreight / 100).toFixed(2)
  };
};
/**
 * 列表卡片专用：详情图集只在商品详情接口下发。
 * 首页 28 个商品的 detailImages 就有 19KB，占整个响应约 30%；
 * 列表页只渲染首图，背着整套详情图纯属浪费公网带宽（22Mbps 下这是硬成本）。
 */
const listProductWithShop = (store, p, context = null) => {
  const row = publicProductWithShop(store, p, context);
  delete row.detailImages;
  delete row.mainImages;
  if (Array.isArray(row.skus)) row.skus = row.skus.map(sku => { const copy = { ...sku }; delete copy.detailImages; return copy; });
  return row;
};
/** 店铺作用域：商家管理员账号返回自己的 shopId，管理员/只读监控返回空串（全平台） */
function shopScopeOf(store, actor) {
  if (!actor?.role) return '';
  return store.identity(actor.subject)?.shopId || '';
}
/**
 * 一条记录是否属于这个店铺。
 * 只对真正带店铺归属的板块做隔离：商品看 shopId，售后看它对应的订单店铺。
 * 类目、运费、优惠券这些是平台级配置，多店共用一套，不做隔离。
 */
function inShopScope(store, kind, row, scope) {
  if (!scope) return true;
  if (!row) return false;
  if (kind === 'products') return row.shopId === scope;
  if (kind === 'refunds') return store.order(row.orderId)?.shopId === scope;
  if (kind === 'ledger') return (!row.shopId || row.shopId === scope) && store.order(row.orderId)?.shopId === scope;
  return true;
}

function stats(store, scope = '') {
  const allOrders = store.orders();
  const orders = scope ? allOrders.filter(o => o.shopId === scope) : allOrders;
  const active = orders.filter(o => !['cancelled', 'refunded'].includes(o.state));
  const paid = active.filter(o => o.state !== 'unpaid');
  const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
  const today = dayFormat.format(new Date());
  const dateOf = d => dayFormat.format(new Date(d));
  const trend = Array.from({ length: 7 }, (_, i) => { const day = dayFormat.format(new Date(Date.now() - (6 - i) * 86400000)); return { day, orders: active.filter(o => dateOf(o.createdAt) === day).length, amount: paid.filter(o => dateOf(o.paymentAt || o.createdAt) === day).reduce((n, o) => n + o.totalCents, 0) / 100 }; });
  const productRows = scope ? store.all('products').filter(p => p.shopId === scope) : store.all('products');
  // 会员数按店铺口径算：商家看到的应该是「在我店里下过单的人」，而不是全平台会员数
  const shopMembers = scope ? new Set(orders.map(o => o.memberId).filter(Boolean)).size : store.all('members').length;
  const refundRows = scope ? store.all('refunds').filter(r => store.order(r.orderId)?.shopId === scope) : store.all('refunds');
  return { shopScoped: Boolean(scope), goods: productRows.length, selling: scope ? productRows.filter(p => p.status === 'normal').length : publicRows(store, 'products', catalogContext(store)).length, members: shopMembers, orders: orders.length, amount: paid.reduce((n, o) => n + o.totalCents, 0) / 100,// 支付构成只统计已付款订单：待支付单没有「怎么付的」可言，混进来会拉低现金占比
    breakdown: sumBreakdown(paid.map(paymentBreakdown)), todayBreakdown: sumBreakdown(paid.filter(o => dateOf(o.paymentAt || o.createdAt) === today).map(paymentBreakdown)), unpaid: orders.filter(o => o.state === 'unpaid').length, shipping: orders.filter(o => o.state === 'shipping' && o.fulfillment !== 'pickup').length, pickup: orders.filter(o => o.state === 'shipping' && o.fulfillment === 'pickup').length, refunds: refundRows.filter(o => ['pending', 'refunding'].includes(o.status)).length, todayOrders: active.filter(o => dateOf(o.createdAt) === today).length, todayAmount: paid.filter(o => dateOf(o.paymentAt || o.createdAt) === today).reduce((n, o) => n + o.totalCents, 0) / 100, trend, recent: orders.slice(0, 5).map(withPayment) };
}
/**
 * 启动期一次性数据准备（种子、迁移、归一化）。
 * 单进程时由 createApplication 直接调用；多进程时只由 primary 在 fork 之前执行一次，
 * 避免每个 worker 同时改库、重复跑迁移。
 */
export function bootstrapStore(store) {
  seedPlatform(store);
  ensureGroupProduct(store);
  migrateBrandDisplay(store);
  migrateBrandCatalog(store);
  // 早期原型遗留的活动资料（八仙乐 + 未接入的结构样本）清理一次，幂等
  cleanupLegacyActivityData(store);
  ensureActivityNotice(store);
  normalizeCategoryStatus(store);
  // 特产地区：补齐九个默认地区（幂等），再把改造前的自营商品一次性归到三门特产。
  ensureRegions(store);
  migrateProductRegions(store);
  // 固定金额赠券上线时释放 v1 遗留的「邀请额度」长期冻结，否则老会员的抵扣券会被永久锁死
  releaseLegacyInviteHolds(store);
  // 历史库里的分类名迁移：一次改造后重启即生效，改过名的行不再命中，天然幂等。
  const designNames = { '特惠礼包': '特惠套餐', '海鲜热卖': '门店热卖', '福利专区': '好物优选', '复购专区': '易货贸易', '消费专区': '自营专区' };
  store.transaction(() => { for (const row of store.all('categories')) if (row.scope === 'catalog' && designNames[row.name]) store.put('categories', row.id, { ...row, name: designNames[row.name] }); });
}

export function createApplication({ dbPath = path.join(root, 'backend/local/mall.sqlite'), password = process.env.FHBOSS_ADMIN_PASSWORD, localDemo = true, wechat = wechatConfigFromEnv(), wechatFetch = fetch, automationIntervalMs = 30000, allowAccountAdjustment = false, allowLocalTestSwitch = process.env.FHBOSS_LOCAL_TEST_SWITCH === '1', lan = process.env.FHBOSS_LAN === '1', bootstrap = true, catalogCache: cacheInstance = null } = {}) {
  const store = openStore(dbPath, root, password);
  const catalogCache = cacheInstance || createCatalogCache({ enabled: false });
  // 只有后台内容类写入才清目录缓存；订单扣库存等高频写入不触发，避免缓存被订单打穿。
  const catalogKinds = new Set(['products', 'categories', 'pages', 'announcements', 'platformShops', 'settings', 'regions']);
  const invalidateCatalog = kind => { if (catalogKinds.has(kind)) catalogCache.clearSoon(); };
  const auth = createWechatAuth(store, { ...wechat, invitationCacheDir: path.join(path.dirname(dbPath), 'invite-codes') }, wechatFetch);
  // 手机号验证码登录（H5）与小程序手机号授权绑定共用一套：手机号即两端共同身份锚点
  const phoneAuth = createPhoneAuth(store, { appId: wechat.appId });
  const wechatPhone = createWechatPhone({ appId: wechat.appId, secret: wechat.secret }, wechatFetch);
  const changePassword = createPasswordChanger(store);
  localDemo = localDemo && auth.mode === 'local-demo';
  const localTestSwitch = localDemo && allowLocalTestSwitch === true;
  Object.defineProperty(store, 'allowAccountAdjustment', { value: localDemo && allowAccountAdjustment === true });
  Object.defineProperty(store, 'allowLocalPaymentRecording', { value: localDemo });
  if (bootstrap) bootstrapStore(store);
  const attempts = new Map();
  // 失败登录记录只保留一分钟：否则来自不同 IP 的失败尝试会永久累积，形成内存泄漏。
  const attemptSweep = setInterval(() => {
    const now = Date.now();
    for (const [key, attempt] of attempts) if (now >= attempt.until) attempts.delete(key);
  }, 60000);
  attemptSweep.unref();
  // 套餐直推券转换的补转 / 退款追回巡检：A 账上后来有券了就补转，退款没追回的消费券继续追。
  // 5 分钟一轮，量级很小（只扫 pending 记录），不影响请求处理。
  const conversionSweep = setInterval(() => {
    try {
      retryPackageCashConversions(store, { limit: 100 });
      retryPackageCashConversionClawbacks(store, { limit: 100 });
    } catch { /* 单轮失败不影响服务，下一轮继续 */ }
  }, 5 * 60000);
  conversionSweep.unref();
  // 线上走 nginx 反代时 req.socket.remoteAddress 恒为 127.0.0.1，
  // 直接拿它当限流键会让所有访客共用一个计数桶：别人输错 8 次，自己也被锁一分钟。
  // 反代已用 proxy_set_header 覆盖 X-Real-IP / X-Forwarded-For；直连（本机、局域网）没有这两个头，回落 socket 地址。
  const clientAddress = req => {
    const forwarded = String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || '').trim();
    return forwarded || req.socket.remoteAddress || '';
  };
  const uploadRoot = path.join(path.dirname(dbPath), 'uploads');
  const privateUploadRoot = path.join(path.dirname(dbPath), 'private-uploads');
  // 图片变体缓存（列表/详情用的小图），与原图分开存放，删了也能自动重建
  const imageCacheRoot = path.join(path.dirname(dbPath), 'image-cache');
  const server = http.createServer(async (req, res) => {
    try {
      const port = server.address()?.port;
      const origin = requestOrigin(req, port);
      const sameOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
      // H5/App 在正式域名下发起 POST 时，浏览器会带 Origin: https://api.haohuomall.cn，
      // 而 Nginx 反代把 Host 改成了 127.0.0.1:5198，光靠 Host 推不出来，必须显式白名单。
      for (const item of String(process.env.FHBOSS_ALLOWED_ORIGINS || '').split(',')) {
        const value = item.trim().replace(/\/+$/, '');
        if (value) sameOrigins.push(value);
      }
      // 局域网模式：同事从 http://192.168.x.x:5180 打开后台，浏览器发的 Origin 就是这个地址。
      // 只认回环会让他在登录那一步就被「登录来源不允许」挡掉，所以把请求实际到达的 Host 也算同源。
      // 伪造 Host 的人必须已经能连上这台机器，且仍要过账号口令；相比之下，写死 IP 会在
      // DHCP 换号或换网口后立刻失效，维护成本远高于风险。
      if (lan && req.headers.host) sameOrigins.push(`http://${req.headers.host}`);
      const frontOrigins = ['http://127.0.0.1:5173', 'http://localhost:5173'];
      res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin');
      if (origin && [...sameOrigins, ...frontOrigins].includes(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization'); res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS'); }
      const url = new URL(req.url, 'http://127.0.0.1'); const parts = url.pathname.split('/').filter(Boolean); const method = req.method;
      if (method === 'OPTIONS') { if (origin && ![...sameOrigins, ...frontOrigins].includes(origin)) fail('来源不允许', 403); res.writeHead(204); res.end(); return; }
      if (origin && method !== 'GET' && ![...sameOrigins, ...frontOrigins].includes(origin)) {
        if (url.pathname === '/api/admin/login') console.warn('[login-origin-rejected] ' + JSON.stringify({ origin: String(origin).slice(0, 200), host: String(req.headers.host || '').slice(0, 200), fetchSite: req.headers['sec-fetch-site'] || '', expected: sameOrigins }));
        fail('来源不允许', 403);
      }
      const cookie = /(?:^|;\s*)fhboss_session=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1];
      const bearer = /^Bearer ([a-f0-9]+)$/.exec(req.headers.authorization || '')?.[1];
      const actor = store.sessionFor(bearer || cookie);
      // role=viewer 是只读监控账号：读放行、写一律拦。
      // 只有登出与改自己密码例外——否则监控账号连退出和改密码都做不了。
      const adminSelfWrites = new Set(['/api/admin/logout', '/api/admin/change-password']);
      const admin = () => {
        if (!isBackofficeRole(actor?.role)) fail('请登录后台', 401);
        if (method !== 'GET' && origin && !sameOrigins.includes(origin)) fail('后台操作来源不允许', 403);
        if (!canWriteBackoffice(actor.role) && !['GET', 'HEAD'].includes(method) && !adminSelfWrites.has(url.pathname)) fail('当前是只读监控账号，只能查看和导出数据，不能修改', 403);
        // 岗位账号（供应链/财务/运营）：按资源与实体表的放行清单逐条判定。
        // 前端隐藏菜单只是体验层，这里才是真正的边界——绕过页面直接调接口同样 403。
        // 岗位与自定义账号：按账号自己的模块勾选逐条判定，勾了哪个模块才放行它背后的接口。
        // 前端隐藏菜单只是体验层，这里才是真正的边界——绕过页面直接调接口同样 403。
        if (actor.role !== 'admin' && actor.role !== 'merchant' && !adminSelfWrites.has(url.pathname)) {
          const resource = parts[1] === 'admin' ? (parts[2] || '') : '';
          if (!alwaysAllowedResources.has(resource)) {
            const denial = accessDenialFor(store.identity(actor.subject) || { role: actor.role }, {
              resource,
              kind: resource === 'entities' ? (parts[3] || '') : '',
              settingKey: resource === 'settings' ? (parts[3] || '') : '',
              exportKind: resource === 'export' ? (url.searchParams.get('kind') || '') : '',
              method
            });
            if (denial) fail(denial, 403);
          }
        }
        return actor;
      };
      const member = () => { if (actor?.role !== 'member') fail('请登录会员', 401); if (auth.mode === 'wechat' && !auth.ownsIdentity(actor.subject)) { const current = store.get('members', actor.subject); if (!current || !String(current.phone || '').trim()) fail('请重新使用微信登录', 401); } if (!localTestSwitch && isLocalTestIdentity(actor.subject)) fail('本地测试会员切换未开启', 403); const row = store.get('members', actor.subject); if (!row || row.status !== 'normal') fail('会员不可用', 403); return actor.subject; };
      const ok = data => send(res, { code: 0, data });
      if (url.pathname === '/api/health') { ok({ status: 'ok', mode: 'local', version: '1.0.0' }); return; }
      if (url.pathname === '/api/pay/notify/huifu' && method === 'POST') {
        const ack = await handleHuifuNotify(store, await body(req, true));
        res.writeHead(ack ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(ack || 'FAIL'); return;
      }
      if (url.pathname === '/api/pay/notify/huifu-refund' && method === 'POST') {
        const ack = await handleHuifuRefundNotify(store, await body(req, true));
        res.writeHead(ack ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(ack || 'FAIL'); return;
      }
      if (url.pathname === '/api/pay/notify/suixingpay' && method === 'POST') {
        const result = await handleSxfNotify(store, await body(req));
        send(res, result, result.code === 'success' ? 200 : 400); return;
      }
      if (url.pathname === '/api/pay/notify/suixingpay-refund' && method === 'POST') {
        const result = await handleSxfRefundNotify(store, await body(req));
        send(res, result, result.code === 'success' ? 200 : 400); return;
      }
      // 在线支付回调：来自微信服务器，没有登录态，靠验签保证来源，必须挂在鉴权之前
      if (url.pathname === '/api/pay/notify/wechat' && method === 'POST') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        await handlePayNotify(store, Buffer.concat(chunks).toString('utf8'), req.headers, ok); return;
      }
      // 退款结果回调：异步通知退款是否到账，同样靠验签保证来源
      if (url.pathname === '/api/pay/notify/wechat-refund' && method === 'POST') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        await handleRefundNotify(store, Buffer.concat(chunks).toString('utf8'), req.headers, ok); return;
      }
      // 全境供应链云回调：平台按「我的应用」里配的地址推订单/售后/价格变更。
      // 也挂在鉴权之前——推送方没有我们的会话，只靠 sign 认来源。
      // 平台未公开回调签名口径，所以验签失败**不拒绝**（拒绝会让平台不断重试），
      // 只在记录上打 verified=false；任何涉及金额或状态的改动都必须回头查接口再落账。
      if (url.pathname === '/api/changecloud/callback' && method === 'POST') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        send(res, handleChangeCloudCallback(store, Buffer.concat(chunks).toString('utf8'), req.headers)); return;
      }
      // 风火递打单回调（打印通知 / 发货通知 / 订单发货通知）。公开路径，靠签名辨识来源，
      // 白名单已在 nginx vhost 显式放行；验签失败只标记不拒收，避免对方无限重试。
      // GET 兜一层：开放平台的「回调地址」输入框提示是「授权完成后回调」，如果对方真按跳转
      // 地址用它，浏览器会 GET 过来——回 200 的静态页，别让用户在授权流程末尾吃到 404。
      if (url.pathname === '/api/fhd/notify' && (method === 'GET' || method === 'HEAD')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><meta charset="utf-8"><title>风火递回调已就绪</title>'
          + '<div style="font:15px/1.8 system-ui,-apple-system,sans-serif;padding:32px;color:#1f2329">'
          + '<h3 style="margin:0 0 8px">风火递回调地址已就绪</h3>'
          + '<p style="margin:0;color:#646a73">这里只接收风火递服务端的 POST 通知，可以关闭本页继续操作。</p>'
          + '</div>');
        return;
      }
      if (url.pathname === '/api/fhd/notify' && method === 'POST') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        send(res, handleFhdNotify(store, Buffer.concat(chunks).toString('utf8'), req.headers)); return;
      }
      // 风火递「发货回调地址」：表单提交，返回 {success,errorCode,errorMsg}。
      // 与上面的订单通知是两个不同用途的地址，后台各填一处，别混填。
      if (url.pathname === '/api/fhd/shipping' && method === 'POST') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        send(res, handleFhdShipping(store, Buffer.concat(chunks).toString('utf8'), req.headers)); return;
      }
      // 支付回调日志（对接方专用只读通道）：独立令牌，不占用后台账号体系。
      // 放在鉴权之前——对接方没有我们的登录会话，只持有这一枚 token。
      // 返回字段已脱敏：不含 openid 全量、会员手机号、收货地址、商家结算银行卡。
      if (url.pathname === '/api/pay/logs' && (method === 'GET' || method === 'HEAD')) {
        if (!verifyPayLogToken(store, url.searchParams.get('token') || '')) fail('令牌无效或已被吊销', 401);
        ok(vendorPayLogView(store, {
          limit: url.searchParams.get('limit') || 50,
          since: url.searchParams.get('since') || '',
          outTradeNo: url.searchParams.get('outTradeNo') || '',
          kind: url.searchParams.get('kind') || ''
        })); return;
      }
      if (url.pathname === '/api/venue/login' && method === 'POST') {
        if (origin && !sameOrigins.includes(origin)) fail('登录来源不允许', 403);
        const key = 'venue:' + clientAddress(req); const attempt = attempts.get(key) || { count: 0, until: Date.now() + 60000 };
        if (attempt.until < Date.now()) { attempt.count = 0; attempt.until = Date.now() + 60000; }
        if (attempt.count >= 8) fail('登录尝试过多，请一分钟后重试', 429);
        const input = await body(req);
        try {
          const result = await handleVenueLogin(store, input);
          attempts.delete(key);
          store.audit(input.username, '套餐核销点登录', result.profile.venueId);
          ok(result); return;
        } catch (error) { attempt.count++; attempts.set(key, attempt); throw error; }
      }
      if (url.pathname === '/api/admin/login' && method === 'POST') {
        if (origin && !sameOrigins.includes(origin)) fail('登录来源不允许', 403);
        const key = clientAddress(req); const attempt = attempts.get(key) || { count: 0, until: Date.now() + 60000 };
        if (attempt.until < Date.now()) { attempt.count = 0; attempt.until = Date.now() + 60000; }
        if (attempt.count >= 8) fail('登录尝试过多，请一分钟后重试', 429);
        const input = await body(req);
        if (typeof input.username !== 'string' || typeof input.password !== 'string' || input.password.length > 500 || !store.authenticate(input.username, input.password)) { attempt.count++; attempts.set(key, attempt); fail('账号或密码不正确', 401); }
        attempts.delete(key);
        const identity = store.identity(input.username);
        if (!identity) fail('账号或密码不正确', 401);
        const token = store.session(identity.role, identity.username);
        store.audit(input.username, identity.role === 'viewer' ? '后台登录（只读监控）' : '后台登录', 'admin');
        send(res, { code: 0, data: { username: identity.username, role: identity.role, roleLabel: backofficeRoleLabels[identity.role] } }, 200, { 'Set-Cookie': `fhboss_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200` }); return;
      }
      if (url.pathname === '/api/admin/logout' && method === 'POST') { admin(); store.db.prepare('DELETE FROM sessions WHERE hash=?').run(hashToken(cookie || bearer)); send(res, { code: 0 }, 200, { 'Set-Cookie': 'fhboss_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' }); return; }
      if (parts[0] === 'api' && parts[1] === 'platform') {
        admin();
        // 商家管理员只能待在商家后台：平台侧的会员、财务、账号、平台配置与拼团接口一律不开放。
        // 这是服务端硬拦，前端把入口藏起来只是体验层。
        if (!canUsePlatform(actor?.role)) fail('商家账号只能使用商家后台，不能访问总后台接口', 403);
        if (parts[2] === 'supplier') {
          // 供应链消息一览：回调（callback）与轮询（poll）落库的原始消息，
          // 用来回答「对方到底有没有推过来」——这是联调期最常被问的问题。
          if (parts[3] === 'messages' && parts.length === 4 && (method === 'GET' || method === 'HEAD')) {
            ok(supplierMessageView(store, { limit: url.searchParams.get('limit') || 50, onlyUnprocessed: url.searchParams.get('unprocessed') === '1' })); return;
          }
          fail('供应链接口不存在', 404);
        }
        if (parts[2] === 'suixingpay') {
          if (actor.role !== 'admin') fail('仅平台管理员可管理支付账户', 403);
          if (parts.length === 3 && method === 'GET') { ok({ ...paymentSettings(store, ''), huifu: huifuSettings(store) }); return; }
          if (parts.length === 3 && method === 'POST') {
            const input = await body(req);
            store.transaction(() => {
              if (input.mode === 'huifu') huifuSettings(store, input, actor);
              else paymentSettings(store, '', input, actor);
              store.setting('huifu:default', input.mode === 'huifu');
            });
            ok({ ...paymentSettings(store, ''), huifu: huifuSettings(store) }); return;
          }
          fail('支付配置接口不存在', 404);
        }
        if (parts[2] === 'accounts') {
          // 后台账号管理：列表允许只读账号查看（能确认自己权限），写操作只有管理员能做。
          const username = parts[3] ? decodeURIComponent(parts[3]) : '';
          if (!username && method === 'GET') { ok(listAdminAccounts(store, actor, menu)); return; }
          if (!username && method === 'POST') { ok(createAdminAccount(store, await body(req), actor, menu)); return; }
          if (username && parts[4] === 'permissions' && method === 'PUT') { ok(setAdminAccountPermissions(store, username, await body(req), actor)); return; }
          if (username && parts[4] === 'password' && method === 'POST') { ok(resetAdminPassword(store, username, await body(req), actor)); return; }
          if (username && parts[4] === 'status' && method === 'POST') { ok(setAdminAccountStatus(store, username, await body(req), actor)); return; }
          if (username && parts[4] === 'shop' && method === 'POST') { ok(setAdminAccountShop(store, username, await body(req), actor)); return; }
          fail('后台接口不存在', 404);
        }
        // 公司总账户：只读接口。只读监控账号也能看，符合"能看全部数据"的权限口径。
        // 记账流水与现金台账各自支持按日期查（from/to 北京时间自然日；days=0 不限时间），
        // 现金那套参数用 cash 前缀，两个面板互不影响。
        if (parts[2] === 'company' && method === 'GET') {
          const dateParam = name => (/^\d{4}-\d{2}-\d{2}$/.test(String(url.searchParams.get(name) || '')) ? url.searchParams.get(name) : '');
          const dayParam = (name, fallback) => (url.searchParams.has(name) ? Number(url.searchParams.get(name)) || 0 : fallback);
          ok(companyAccountView(store, {
            limit: Math.min(Number(url.searchParams.get('limit')) || 60, 300),
            logLimit: Math.min(Number(url.searchParams.get('logLimit')) || 200, 500),
            from: dateParam('from'),
            to: dateParam('to'),
            days: dayParam('days', 3),
            cashLimit: Math.min(Number(url.searchParams.get('cashLimit')) || 200, 500),
            cashFrom: dateParam('cashFrom'),
            cashTo: dateParam('cashTo'),
            cashDays: dayParam('cashDays', 3)
          }));
          return;
        }
        // 邀请赠券规则：平台级配置（总账号页的权益发行面板要用），与 /api/admin 下那份同源
        if (parts[2] === 'invite-reward' && !parts[3]) {
          if (method === 'GET') { ok(inviteGiftOverview(store)); return; }
          if (method === 'PUT') { ok(saveInviteGiftRule(store, await body(req), actor)); return; }
        }
        // 总账号批量发放抵扣券（首批会员每人 2 万，平台出资）
        // preview 只算不写；正式发放整批一个事务，任何一笔失败全批回滚。
        if (parts[2] === 'root-grants') {
          if (!parts[3] && method === 'GET') {
            // 发放批次支持按北京时间自然日筛选（from/to 或 days=0 看全量），与流水、现金台账同口径。
            const grantDate = name => (/^\d{4}-\d{2}-\d{2}$/.test(String(url.searchParams.get(name) || '')) ? url.searchParams.get(name) : '');
            ok(rootGrantOverview(store, {
              limit: Math.min(Number(url.searchParams.get('limit')) || 200, 500),
              from: grantDate('from'),
              to: grantDate('to'),
              days: url.searchParams.has('days') ? Number(url.searchParams.get('days')) || 0 : 3
            }));
            return;
          }
          if (parts[3] === 'preview' && method === 'POST') { ok(planRootGrant(store, await body(req))); return; }
          if (!parts[3] && method === 'POST') {
            const input = await body(req);
            ok(grantRootVouchers(store, { ...input, dryRun: input.dryRun === true }, actor));
            return;
          }
          fail('发放接口不存在', 404);
        }
        // 总账号的官方邀请码：平台只允许会员消费，第一批人必须从这里扫进来
        if (parts[2] === 'root-invitation' && method === 'GET') { ok(await auth.rootInvitation()); return; }
        if (parts[2] === 'pickup') { await handlePickup(store, parts, url, method, method === 'GET' ? {} : await body(req), actor, ok); return; }
        if (parts[2] === 'packages') { await handlePackageAdmin(store, parts, url, method, method === 'GET' ? {} : await body(req), actor, ok); return; }
        if (parts[2] === 'offline') { await handleOffline(store, parts, url, method, method === 'GET' ? {} : await body(req), actor, ok, localDemo); return; }
        // 打印设备管理：只给后台，会员端没有任何打印入口
        if (parts[2] === 'print') { await handlePrint(store, parts, url, method, method === 'GET' ? {} : await body(req), actor, ok); return; }
        // 支付回调日志管理：内部排查看全量；同时发放/轮换给对接方的只读令牌
        if (parts[2] === 'pay') {
          const sub = parts[3] || '';
          if (sub === 'logs' && !parts[4] && (method === 'GET' || method === 'HEAD')) {
            ok(queryPayNotifyLogs(store, {
              limit: url.searchParams.get('limit') || 50,
              since: url.searchParams.get('since') || '',
              outTradeNo: url.searchParams.get('outTradeNo') || '',
              kind: url.searchParams.get('kind') || ''
            })); return;
          }
          if (sub === 'logs' && parts[4] === 'token') {
            if (method === 'GET') { const value = ensurePayLogToken(store, actor?.subject || 'admin'); ok({ token: value.token, createdAt: value.createdAt }); return; }
            if (method === 'POST') { const value = rotatePayLogToken(store, actor?.subject || 'admin'); ok({ token: value.token, createdAt: value.createdAt, rotated: true }); return; }
          }
        }
        // 商家入驻中心：EDI 资质办妥之前只开放后台代录入，小程序端没有入口。
        // 全部挂在 /api/platform 下，商家管理员角色（merchant）会被上面的 canUsePlatform 拦成 403。
        if (parts[2] === 'merchants') {
          const post = method === 'GET' || method === 'HEAD' ? {} : await body(req);
          const id = parts[3] || '';
          const sub = parts[4] || '';
          if (!id && method === 'GET') {
            ok(listMerchantApplications(store, { status: url.searchParams.get('status') || '', keyword: url.searchParams.get('keyword') || '', alert: url.searchParams.get('alert') === '1' }));
            return;
          }
          if (!id && method === 'POST') { ok(createMerchantApplication(store, post, actor)); return; }
          // 固定路径必须在 :id 之前判断，否则 rule / settlements 会被当成申请编号
          if (id === 'rule') {
            if (method === 'GET') { ok(onboardingRule(store)); return; }
            if (method === 'PUT') { ok(saveOnboardingRule(store, post, actor)); return; }
          }
          if (id === 'qualification-alerts' && method === 'GET') {
            ok(qualificationAlerts(store, { warnDays: Number(url.searchParams.get('days')) || undefined })); return;
          }
          if (id === 'settlements') {
            if (!sub && method === 'GET') {
              ok(listMerchantSettlements(store, { shopId: url.searchParams.get('shopId') || '', status: url.searchParams.get('status') || '', limit: url.searchParams.get('limit') })); return;
            }
            if (sub && parts[5] === 'action' && method === 'POST') { ok(markSettlement(store, sub, post, actor)); return; }
          }
          if (id) {
            if ((!sub && method === 'GET') || (sub === 'suixingpay' && method === 'POST' && parts.length === 5)) {
              const detail = merchantApplicationDetail(store, id);
              if (!sub) {
                ok(actor.role === 'admin' && detail.shopId && detail.shopId !== 'local-main' && store.get('platformShops', detail.shopId) ? { ...detail, suixingpay: merchantPaymentSettings(store, detail.shopId, undefined, actor), huifu: huifuShop(store, detail.shopId) } : detail);
              } else {
                ok(store.transaction(() => {
                  if (post.mode === 'huifu') {
                    merchantPaymentSettings(store, detail.shopId, { mode: 'default' }, actor);
                    saveHuifuShop(store, detail.shopId, post);
                    store.audit(actor.subject, '保存汇付独立收款', detail.shopId);
                    return { mode: 'huifu', ...huifuShop(store, detail.shopId) };
                  }
                  const result = merchantPaymentSettings(store, detail.shopId, post, actor);
                  if (huifuShop(store, detail.shopId)?.mno) store.setting('huifu:shop:' + detail.shopId, {});
                  return result;
                }));
              }
              return;
            }
            if (!sub && method === 'PUT') { ok(updateMerchantApplication(store, id, post, actor)); return; }
            if (sub === 'submit' && method === 'POST') { ok(submitMerchantApplication(store, id, post, actor)); return; }
            if (sub === 'review' && method === 'POST') { ok(reviewMerchantApplication(store, id, post, actor)); return; }
            if (sub === 'agreement' && method === 'POST') { ok(signMerchantAgreement(store, id, post, actor)); return; }
            if (sub === 'deposit' && method === 'POST') { ok(registerMerchantDeposit(store, id, post, actor)); return; }
            if (sub === 'deposit-adjust' && method === 'POST') { ok(adjustMerchantDeposit(store, id, post, actor)); return; }
            if (sub === 'activate' && method === 'POST') { ok(activateMerchant(store, id, post, actor)); return; }
            if (sub === 'status' && method === 'POST') { ok(setMerchantApplicationStatus(store, id, post, actor)); return; }
            if (sub === 'shop-config' && method === 'POST') { ok(updateMerchantShopConfig(store, id, post, actor)); return; }
            if (sub === 'bank-account' && method === 'POST') { ok(saveMerchantBankAccount(store, id, post, actor)); return; }
            if (sub === 'qualifications') {
              if (!parts[5] && method === 'POST') { ok(addQualification(store, { ...post, applicationId: id }, actor)); return; }
              if (parts[5] && method === 'PUT') { ok(updateQualification(store, parts[5], post, actor)); return; }
              if (parts[5] && method === 'DELETE') { ok(removeQualification(store, parts[5], actor)); return; }
            }
          }
          fail('商家入驻接口不存在', 404);
        }
        if (await handleManagement(store, parts, method, method==='GET'?Object.fromEntries(url.searchParams):await body(req), actor, ok, validateOwnership)) return;
        handlePlatform(store, parts, url, method, ok, paginate); return;
      }
      if (parts[0] === 'api' && parts[1] === 'admin') {
        admin();
        if (url.pathname === '/api/admin/change-password' && method === 'POST') {
          const result = changePassword(actor, bearer || cookie, await body(req));
          send(res, { code: 0, data: result }, 200, { 'Set-Cookie': 'fhboss_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' }); return;
        }
        if (parts[2] === 'member-media' && method === 'GET') { const image=await memberImage(store,privateUploadRoot,parts[3]);res.writeHead(200,{'Content-Type':image.mime,'Cache-Control':'private, no-store'});res.end(image.bytes);return; }
        if (parts[2] === 'me' && method === 'GET') {
          // 商家管理员绑定了一个店铺：shop 返回自己那家店的资料，前端据此决定标题与店铺名。
          // 管理员与只读监控账号 shopId 为空，仍然返回全局店铺设置（行为与升级前一致）。
          const identity = store.identity(actor.subject);
          const boundShopId = identity?.shopId || '';
          const boundShop = boundShopId ? store.get('platformShops', boundShopId) : null;
          const globalShop = store.setting('shop') || {};
          const shop = boundShop ? { ...globalShop, shopname: boundShop.shopname, businessStatus: boundShop.status === 'normal' ? 'open' : 'closed' } : globalShop;
          // writableRoutes：前端据此把只读模块的增删改按钮灰掉，点到也不该报错；
          // 真正的边界仍在服务端，这里只是体验层。
          ok({ username: actor.subject, role: actor.role, roleLabel: backofficeRoleLabels[actor.role] || actor.role, canWrite: canWriteBackoffice(actor.role), writableRoutes: grantsOf(identity).write, shopId: boundShopId, shop, localDemo, allowLocalPaymentRecording: store.allowLocalPaymentRecording, offlineTransfer: offlineTransferRule(store) });
          return;
        }
        // 商家自视：只看自己店铺的入驻信息、资质到期与分账汇总
        if (parts[2] === 'merchant' && parts[3] === 'profile' && method === 'GET') {
          const boundShopId = store.identity(actor.subject)?.shopId || '';
          if (!boundShopId) fail('当前账号未绑定店铺', 404);
          ok(merchantSelfView(store, boundShopId)); return;
        }
        // 商家自视：资质到期提醒（登录后顶部提示用）
        if (parts[2] === 'merchant' && parts[3] === 'alerts' && method === 'GET') {
          const boundShopId = store.identity(actor.subject)?.shopId || '';
          if (!boundShopId) { ok({ rows: [] }); return; }
          const view = merchantSelfView(store, boundShopId);
          ok({ rows: (view.qualifications || []).filter(q => ['expired', 'expiring'].includes(q.state)), messages: view.alerts || [] }); return;
        }
        if (parts[2] === 'schema' && method === 'GET') { const identity = store.identity(actor.subject) || { role: actor.role }; ok({ schemas: schemasWithRegions(store), settingSchemas, menu: menuForAccount(menu, identity), orderStates }); return; }
        if (parts[2] === 'packages') { await handlePackageAdmin(store, parts, url, method, method === 'GET' ? {} : await body(req), actor, ok); return; }
        if (parts[2] === 'stats' && method === 'GET') { ok(stats(store, shopScopeOf(store, actor))); return; }
        if (parts[2] === 'audit' && method === 'GET') { ok(paginate(store.db.prepare('SELECT id,actor AS name,action,target,created AS createdAt FROM audit ORDER BY id DESC').all(), url.searchParams)); return; }
        if (parts[2] === 'export' && method === 'GET') {
          const kind = url.searchParams.get('kind');
          if (!(kind in schemas) && !['orders', 'refunds', 'ledger'].includes(kind)) fail('无效导出板块');
          // 商家管理员导出同样受店铺范围限制，否则「导出全部」就成了绕过隔离的后门
          const scope = shopScopeOf(store, actor);
          const rows = kind === 'orders' ? store.orders() : store.all(kind);
          const scoped = scope ? rows.filter(row => inShopScope(store, kind, row, scope)) : rows;
          // 导出的每一行也要带支付构成，否则商家拿到表格后还得自己对着订单号手工拆现金和券
          const enriched = kind === 'orders' ? scoped.map(withPayment) : kind === 'ledger' ? scoped.map(row => withLedgerPayment(store, row)) : scoped;
          send(res, { exportedAt: new Date().toISOString(), kind, rows: enriched }, 200, { 'Content-Disposition': `attachment; filename="fhboss-${kind}.json"` }); return;
        }
        if (parts[2] === 'settings' && settingSchemas[parts[3]]) {
          const settingScope = shopScopeOf(store, actor);
          // 商家管理员改「店铺资料」= 改自己那家店，绝不能落到平台主店或全局设置上。
          // 全局 shop 设置是平台级（logo、关键字、所在城市等），商家只能改自己店的展示字段，
          // 所以这些字段存在 platformShops 行上，读的时候以自家行为准、缺的回落全局值。
          if (parts[3] === 'shop' && settingScope) {
            const own = store.get('platformShops', settingScope);
            // 传 row 是为了写完之后用新行回显：否则前端拿到的还是保存前的旧值，看着像没存上
            const ownView = (row = own) => {
              const global = store.setting('shop') || {};
              if (!row) return { ...global, businessStatus: 'closed' };
              const pick = (key, fallback) => (row[key] === undefined || row[key] === '' ? fallback : row[key]);
              return {
                ...global,
                shopname: pick('shopname', global.shopname || ''),
                avatar: pick('avatar', global.avatar),
                keywords: pick('keywords', global.keywords),
                description: pick('description', global.description),
                bio: pick('bio', global.bio),
                servicePhone: pick('servicePhone', global.servicePhone),
                hours: pick('hours', global.hours),
                city: pick('city', global.city),
                address: pick('address', global.address),
                businessStatus: row.status === 'normal' ? 'open' : 'closed'
              };
            };
            if (method === 'GET') { ok(ownView()); return; }
            if (method === 'PUT') {
              const input = await body(req); const value = validate(parts[3], input, settingSchemas[parts[3]]);
              const wantsOpen = value.businessStatus === 'open';
              // 自营模式下店铺上不上线由平台说了算：商家自己点「营业中」不能绕过提审合规的那道闸。
              // 多商家模式（平台已确认）不拦，商家可自助开关。
              if (wantsOpen && own?.status !== 'normal' && isSelfOperated(store)) {
                fail('平台当前为自营模式，店铺上线由平台统一安排；如需开业请联系平台运营', 409);
              }
              store.transaction(() => {
                if (own) {
                  const { businessStatus, ...profile } = value;
                  store.put('platformShops', settingScope, {
                    ...own, ...profile,
                    // 只改开关时不把已经上线（normal）的店误关成 hidden
                    status: businessStatus === 'open' ? 'normal' : businessStatus === 'closed' ? 'hidden' : own.status
                  });
                  store.audit(actor.subject, '更新店铺资料（' + (own.shopname || settingScope) + '）', 'platformShops/' + settingScope);
                }
              });
              ok(ownView(store.get('platformShops', settingScope))); return;
            }
          }
          if (method === 'GET') { ok(store.setting(parts[3])); return; }
          if (method === 'PUT') {
            const input = await body(req);
            let value = validate(parts[3], input, settingSchemas[parts[3]]);
            // 首屏装修（好物优选 / 易货专区）：只有左右两个商品位「真的换了」才刷新手动设置时间。
            // 只换横幅也续期的话，自动兜底的 7 天永远走不到，爆款位会一直挂着旧商品。
            if (decorSettingKeys.includes(parts[3])) {
              // 首屏装修是平台级展示配置：商家账号即使权限表里有这一项，也不能改整个平台的首屏
              if (actor.role === 'merchant') fail('商家账号不能修改平台首屏装修', 403);
              const decorScope = scopeOfDecorKey(parts[3]);
              validateDecorAssets(value);
              const previous = readDecor(store, decorScope);
              const changed = previous.slotA !== value.slotA || previous.slotB !== value.slotB;
              value = { ...value, slotsUpdatedAt: changed ? new Date().toISOString() : previous.slotsUpdatedAt };
            }
            store.transaction(() => { store.setting(parts[3], value); if (parts[3] === 'shop') { const shop = store.get('platformShops', 'local-main'); if (shop) store.put('platformShops', 'local-main', { ...shop, shopname: value.shopname, status:value.businessStatus==='open'?'normal':'hidden' }); } store.audit(actor.subject, '更新设置', parts[3]); });
            ok(value); return;
          }
        }
        if (parts[2] === 'upload' && method === 'POST') {
          const input = await body(req); const bytes = Buffer.from(String(input.base64 || ''), 'base64');
          // MP4：ISO BMFF 容器在第 4–8 字节写 'ftyp'，比扩展名可靠（前端只给 base64，没有文件名）
          const mp4 = bytes.length > 12 && bytes.toString('ascii', 4, 8) === 'ftyp';
          if (!bytes.length || bytes.length > 8 * 1024 * 1024) fail(mp4 ? '视频需小于 8MB' : '图片需小于 8MB');
          const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])); const jpg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255; const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
          if (!png && !jpg && !webp && !mp4) fail('仅支持 PNG、JPEG、WebP 图片或 MP4 视频');
          await mkdir(uploadRoot, { recursive: true }); const filename = randomUUID() + (mp4 ? '.mp4' : png ? '.png' : jpg ? '.jpg' : '.webp'); await writeFile(path.join(uploadRoot, filename), bytes); store.audit(actor.subject, mp4 ? '上传视频' : '上传图片', filename); ok({ url: '/uploads/' + filename, kind: mp4 ? 'video' : 'image' });
          // 视频没有缩图变体，直接返回（小程序按 Range 分段拉，见静态文件那段）
          if (mp4) return;
          // 上传完顺手把小图预热好（不阻塞返回）：列表第一位访客也不用等转码
          const stem = filename.replace(/\.[A-Za-z0-9]+$/, '');
          for (const width of [500, 1200]) {
            ensureVariant({ uploadRoot, cacheRoot: imageCacheRoot, width, stem, format: 'jpg' }).catch(() => {});
          }
          return;
        }
        if (parts[2] === 'attachments' && method === 'GET') {
          const local = (await readdir(path.join(root, 'miniprogram/assets'))).filter(n => /\.(png|jpe?g|webp)$/i.test(n)).map(n => ({ id: n, name: n, image: '/assets/' + n, source: '项目素材' }));
          // 图片空间只列图片：横幅视频在「好物优选装修」里单独上传，混进来只会是一格裂图
          const uploaded = (await readdir(uploadRoot).catch(() => [])).filter(n => /\.(png|jpe?g|webp)$/i.test(n)).map(n => ({ id: n, name: n, image: '/uploads/' + n, source: '本地上传' })); ok(paginate([...uploaded, ...local], url.searchParams)); return;
        }
        if (parts[2] === 'orders') {
          const scope = shopScopeOf(store, actor);
          // 订单操作的执行身份。岗位账号（supply / warehouse / ops）与绑定了店铺的商家管理员
          // 都要能推进履约，而领域层 orderAction 与风火递推单只认「平台管理员」——
          // 所以在过了 admin() 的模块写权限校验、并确认商家有店铺归属之后，显式打上 ordersOperator。
          // 商家对别人家订单的越权，仍由下方每处 scope 校验在进入领域层之前拦掉。
          // 没绑店铺的商家管理员不给这个标记：否则他能动全平台所有店铺的单。
          const orderActor = actor.role === 'admin' || actor.role !== 'merchant' || scope
            ? { ...actor, ordersOperator: true }
            : actor;
          if (!parts[3] && method === 'GET') { let rows = store.orders(); if (scope) rows = rows.filter(r => r.shopId === scope); if (url.searchParams.get('status') === 'shipping' && url.searchParams.get('fulfillment') === 'delivery') rows = rows.filter(r => r.fulfillment !== 'pickup'); const type=url.searchParams.get('type'); if (type) { const joined=new Set(store.all('platformLotteryEntries').map(e=>e.order_no)); rows = rows.filter(r => type==='group'?joined.has(r.id):r.orderType===type); }
            // supplier 标记：供应链代发单由供应商直发，后台不出「发货」按钮（前端据此只显示「供应链直发」）
            const supplierIds=supplyChainProductIds(store); rows=rows.map(r=>({...r,supplier:(r.items||[]).some(i=>supplierIds.has(i.productId))}));
            // 支付构成：每行带 payment；另给一份「当前筛选条件下全部订单」的合计。
            // 只汇总当前页会让商家翻页时看到合计跳变，那是最容易引起对账纠纷的坑。
            const page = paginate(rows, url.searchParams);
            ok({ ...page, rows: page.rows.map(withPayment), payments: sumBreakdown(filterRows(rows, url.searchParams).map(paymentBreakdown)) }); return; }
          if (parts[3] && !parts[4] && method === 'GET') { const row = store.order(parts[3]); if (!row || (scope && row.shopId !== scope)) fail('订单不存在', 404); const supplierIds=supplyChainProductIds(store); ok({...withPayment(row),supplier:(row.items||[]).some(i=>supplierIds.has(i.productId))}); return; }
          // 一键导出申诉凭证：订单、支付、自提及签字/现场照片打包成单个 HTML 附件。
          if (parts[3] && parts[4] === 'evidence' && !parts[5] && method === 'GET') {
            const order = store.order(parts[3]);
            if (!order || (scope && order.shopId !== scope)) fail('订单不存在', 404);
            if (order.testOrder) fail('测试订单已隔离，不生成申诉凭证', 409);
            const h = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
            const images = [];
            for (const [label, item] of [['顾客签字', order.pickupReceipt?.signature], ['提货现场', order.pickupReceipt?.photo]]) {
              if (!item?.id) continue;
              try { const image = await memberImage(store, privateUploadRoot, item.id); images.push(`<h3>${h(label)}</h3><img src="data:${h(image.mime)};base64,${Buffer.from(image.bytes).toString('base64')}" style="max-width:100%;border:1px solid #ddd">`); } catch {}
            }
            const payment = { wechatPayment: order.wechatPayment || null, cashPayment: order.cashPayment || null, consumptionPayment: order.consumptionPayment || null, promotionPayment: order.promotionPayment || null };
            const html = `<!doctype html><meta charset="utf-8"><title>订单凭证 ${h(order.id)}</title><style>body{font:14px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:900px;margin:32px auto;padding:0 20px;color:#222}h1{font-size:22px}h3{margin-top:24px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:8px;text-align:left}pre{background:#f6f8fa;padding:14px;overflow:auto;white-space:pre-wrap}</style><h1>订单交易凭证 · ${h(order.id)}</h1><table><tr><th>订单状态</th><td>${h(order.state)}</td></tr><tr><th>会员</th><td>${h(order.memberName)} / ${h(order.memberId)}</td></tr><tr><th>下单时间</th><td>${h(order.createdAt)}</td></tr><tr><th>支付时间</th><td>${h(order.paymentAt || '')}</td></tr><tr><th>订单金额</th><td>¥${(Number(order.totalCents || 0) / 100).toFixed(2)}</td></tr><tr><th>实付金额</th><td>¥${(Number(order.orderAmountCents ?? order.totalCents ?? 0) / 100).toFixed(2)}</td></tr><tr><th>履约方式</th><td>${h(order.fulfillment || '')}</td></tr><tr><th>提货人</th><td>${h(order.address?.name || '')} ${h(order.address?.phone || '')}</td></tr><tr><th>提货门店</th><td>${h(order.pickup ? `${order.pickup.name} / ${order.pickup.address} / ${order.pickup.phone}` : '')}</td></tr><tr><th>风控审核</th><td>${h(order.reviewStatus || '')} ${h((order.riskFlags || []).join('、'))}</td></tr></table><h3>商品</h3><table><tr><th>商品</th><th>规格</th><th>数量</th><th>小计</th></tr>${(order.items || []).map(i => `<tr><td>${h(i.name)}</td><td>${h(i.skuName || '')}</td><td>${i.quantity}</td><td>¥${(Number(i.subtotalCents || 0) / 100).toFixed(2)}</td></tr>`).join('')}</table><h3>支付凭证</h3><pre>${h(JSON.stringify(payment, null, 2))}</pre><h3>提货回执</h3><pre>${h(JSON.stringify(order.pickupReceipt || null, null, 2))}</pre>${images.join('')}<p style="color:#888;margin-top:32px">由渔洲易选商城导出 · ${h(new Date().toISOString())}</p>`;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': `attachment; filename="evidence-${order.id}.html"`, 'Cache-Control': 'private, no-store' });
            res.end(html); return;
          }
          // 快递取号 / 电子面单 / 取消运单：要调微信接口，独立于订单动作
          if (parts[3] && parts[4] === 'waybill') {
            const order = store.order(parts[3]);
            if (!order || (scope && order.shopId !== scope)) fail('订单不存在', 404);
            if (method === 'POST' && !parts[5]) { ok(await createExpressWaybill(store, order, await body(req), orderActor)); return; }
            if (method === 'GET' && parts[5] === 'label') { ok(await expressLabel(store, order, { printType: url.searchParams.get('print') === '0' ? 0 : 1 })); return; }
            if (method === 'DELETE' && !parts[5]) { ok(await cancelExpressWaybill(store, order, orderActor)); return; }
            fail('接口不存在', 404);
          }
          if (parts[3] && parts[4] === 'express' && method === 'GET') {
            const order = store.order(parts[3]);
            if (!order || (scope && order.shopId !== scope)) fail('订单不存在', 404);
            ok(await expressPath(store, order)); return;
          }
          // 推送到风火递打单：与「取号」是两回事——风火递在它自己的端上打印，单号由回调回传
          if (parts[3] && parts[4] === 'fhd' && method === 'POST') {
            const order = store.order(parts[3]);
            if (!order || (scope && order.shopId !== scope)) fail('订单不存在', 404);
            ok(await pushOrderToFhd(store, parts[3], await body(req), orderActor)); return;
          }
          if (parts[3] && parts[4] && method === 'POST') {
            // 以 __ 开头的字段是内部标记（如在线支付回调的 __paySource），禁止由外部请求注入
            const input = await body(req);
            if (input && typeof input === 'object') for (const key of Object.keys(input)) if (key.startsWith('__')) delete input[key];
            // 商家管理员只能操作自己店铺的订单：换店改单等于越权处理别人的货
            if (scope) { const own = store.order(parts[3]); if (!own || own.shopId !== scope) fail('订单不存在', 404); }
            // 供应链代发单货在供应商手里，付款时已自动推给对方，这单只能由对方出库回传单号推进；
            // 后台若允许「手动发货」会出现两头都发、或者我们这边先标已发货而对方还没受理。
            if (parts[4] === 'ship') {
              const supplierIds = supplyChainProductIds(store);
              const target = store.order(parts[3]);
              if (target && (target.items || []).some(item => supplierIds.has(item.productId))) {
                fail('供应链代发单由供应链平台直发，这边不用发货；10 分钟后会自动出备货单留档', 409);
              }
            }
            const updated = orderAction(store, parts[3], parts[4], input, orderActor); reportPendingShipping(store, updated); ok(updated);
            // 发货成功才出纸：结算单下到发货方那台机器（异步，不拖慢响应）
            if (parts[4] === 'ship') afterDelivery(store, updated.id, { actor: orderActor });
            return;
          }
        }
        if (parts[2] === 'shipping' && parts[3] === 'couriers' && method === 'GET') { ok(await listShippingCouriers({ refresh: url.searchParams.get('refresh') === '1' })); return; }
        // 快递接口总览：是否可用 + 可选快递公司 + 已绑定账号 + 寄件人是否填全
        if (parts[2] === 'shipping' && parts[3] === 'express' && method === 'GET') { ok(await expressOverview(store, { refresh: url.searchParams.get('refresh') === '1' })); return; }
        // 风火递：通道状态、商户绑定、授权链接、最近回调
        if (parts[2] === 'shipping' && parts[3] === 'fhd') {
          if (!parts[4] && method === 'GET') { ok(fhdPanel(store)); return; }
          if (!parts[4] && method === 'PUT') { ok(saveFhdSettings(store, await body(req), actor)); return; }
          if (parts[4] === 'check' && method === 'POST') { ok(await checkFhdMerchant(store)); return; }
          if (parts[4] === 'auth-url' && method === 'POST') { const input = await body(req); ok({ url: fhdAuthUrl(store, input) }); return; }
          fail('接口不存在', 404);
        }
        // 邀请赠券：邀请人出资，额度挂在邀请码上；后台只能调「单次上限」
        if (parts[2] === 'invite-reward' && !parts[3]) {
          if (method === 'GET') { ok(inviteGiftOverview(store)); return; }
          if (method === 'PUT') { ok(saveInviteGiftRule(store, await body(req), actor)); return; }
        }
        if (parts[2] === 'barter') {
          const post = method === 'GET' || method === 'HEAD' ? {} : await body(req);
          if (!parts[3] && method === 'GET') { ok(barterOverview(store)); return; }
          if (!parts[3] && method === 'PUT') { ok(saveBarterRule(store, post, actor)); return; }
          if (parts[3] === 'merchants' && !parts[4] && method === 'GET') { ok(barterMerchantOptions(store)); return; }
          if (parts[3] === 'merchants' && !parts[4] && method === 'POST') { ok(createBarterMerchant(store, post, actor)); return; }
          if (parts[3] === 'merchants' && parts[4] && parts[5] === 'agreement' && method === 'POST') { ok(signBarterAgreement(store, parts[4], post, actor)); return; }
          // 保证金登记接口已于 2026-11-29 随保证金规则一起删除
          if (parts[3] === 'merchants' && parts[4] && parts[5] === 'account' && method === 'GET') { ok(barterMerchantAccount(store, parts[4])); return; }
          if (parts[3] === 'merchants' && parts[4] && parts[5] === 'status' && method === 'POST') { ok(setBarterMerchantStatus(store, parts[4], post, actor)); return; }
          // 平台自营仓标记：自营仓的成交款 90% 进平台台账，不进负责人会员余额
          if (parts[3] === 'merchants' && parts[4] && parts[5] === 'warehouse' && method === 'POST') { ok(setBarterMerchantWarehouse(store, parts[4], post, actor)); return; }
          // 招商人角色已于 2026-11-29 移除：推荐关系改为「买家的邀请人」，商户不再绑定推荐人
          if (parts[3] === 'products' && parts[4] && parts[5] === 'approve' && method === 'POST') { ok(approveBarterProduct(store, parts[4], post, actor)); return; }
          if (parts[3] === 'products' && parts[4] && parts[5] === 'reject' && method === 'POST') { ok(rejectBarterProduct(store, parts[4], post, actor)); return; }
          if (parts[3] === 'products' && parts[4] && parts[5] === 'status' && method === 'POST') { ok(setBarterProductStatus(store, parts[4], post, actor)); return; }
          if (parts[3] === 'rewards' && parts[4] && parts[5] === 'writeoff' && method === 'POST') { ok(writeOffBarterDebt(store, parts[4], post, actor)); return; }
        }
        if (parts[2] === 'refunds' && parts[3] && parts[4] && method === 'POST') {
          // approve 可以带 items（只退其中几件）；不传即整单退
          const input = await body(req);
          if (input && typeof input === 'object') for (const key of Object.keys(input)) if (key.startsWith('__')) delete input[key];
          const record = await handleRefundAction(store, parts[3], parts[4], actor, input);
          ok(record);
          // 售后同意后必须出一张冲销纸：已发货出退货单、未发货出取消单。
          // 放在响应之后：钱已经退成功，纸打不出来是另一回事，绝不能让它影响退款结果。
          if (parts[4] === 'approve' && record && ['refunding', 'awaiting-supplier', 'refunded', 'approved'].includes(record.status)) {
            try { afterRefundPrint(store, record, { actor }); } catch (error) { console.error('售后退款出单失败：', error.message); }
          }
          return;
        }
        // 手动触发一次退款对账：处理「退款处理中」卡住、或怀疑回调丢失时用
        if (parts[2] === 'refund-reconcile' && method === 'POST') {
          const input = await body(req);
          ok(await reconcileRefunds(store, { minAgeMs: input?.force ? 0 : undefined, subject: actor?.subject || 'admin' })); return;
        }
        // 首屏装修页（好物优选 / 易货专区）：一次给全「当前配置 + 实际生效结果 + 自动榜单」，
        // 后台不用自己算就能显示「现在挂的是手动指定的还是自动兜底的」。
        if (parts[2] === 'discover-decor' && method === 'GET') {
          const decorScope = url.searchParams.get('scope') === 'barter' ? 'barter' : 'discover';
          const context = catalogContext(store);
          const all = publicRows(store, 'products', context);
          // 两个专区的价格单位不同：好物优选是人民币，易货是抵扣券。
          // 统一给一个 priceLabel，后台照抄即可，不用自己判断。
          const pool = decorScope === 'barter'
            ? all.filter(p => p.placement === 'barter' && Number(p.memberPrice) > 0)
            : all.filter(isDiscoverProduct);
          const mapProduct = p => decorScope === 'barter'
            ? { id: p.id, name: p.name, image: p.image, priceLabel: '券 ' + Number(p.memberPrice || 0).toFixed(2), retailPrice: Number(p.retailPrice) > 0 ? Number(p.retailPrice).toFixed(2) : '' }
            : { ...listProductWithShop(store, p, context), priceLabel: '¥' + Number(p.memberPrice || 0).toFixed(2) };
          const decor = readDecor(store, decorScope);
          const resolved = resolveDecor(store, { scope: decorScope, pool, mapProduct });
          const ranking = topSellers(store, { pool, limit: 6, scope: decorScope }).map(row => ({
            id: row.product.id, name: row.product.name, image: row.product.image, quantity: row.quantity,
            priceLabel: decorScope === 'barter' ? '券 ' + Number(row.product.memberPrice || 0).toFixed(2) : '¥' + Number(row.product.memberPrice || 0).toFixed(2)
          }));
          ok({ scope: decorScope, unit: decorScope === 'barter' ? 'coupon' : 'yuan', label: decorScopes[decorScope].label, decor, banner: resolved.banner, promo: resolved.promo, ranking, windowDays: salesWindowDays, freshDays: manualFreshDays, daysLeft: manualDaysLeft(decor) });
          return;
        }
        if (parts[2] === 'entities') {
          const kind = parts[3]; const id = parts[4];
          // 商家管理员登录后只在自己的店铺范围内读写：商品按 shopId，售后按订单所属店铺。
          const scope = shopScopeOf(store, actor);
          if (!Object.hasOwn(schemas, kind) && !['refunds', 'ledger'].includes(kind)) fail('无效板块', 404);
          if (method === 'GET') {
            if (id) {
              const row = store.get(kind, id, true);
              if (!row || !inShopScope(store, kind, row, scope)) fail('资料不存在', 404);
              ok(row); return;
            }
            const rowsAll = store.all(kind, url.searchParams.get('trash') === '1');
            const scopedRows = scope ? rowsAll.filter(row => inShopScope(store, kind, row, scope)) : rowsAll;
            // 对账单要看清「这家店到底收了多少现金 / 抵扣券 / 消费券」，
            // 每行带 payment，并额外给一份当前筛选条件下的合计。
            if (kind === 'ledger') {
              const page = paginate(scopedRows, url.searchParams);
              ok({ ...page, rows: page.rows.map(row => withLedgerPayment(store, row)), payments: sumBreakdown(filterRows(scopedRows, url.searchParams).map(row => ledgerBreakdown(store, row))) });
              return;
            }
            ok(paginate(scopedRows, url.searchParams));
            return;
          }
          if (!schemas[kind]) fail('此板块通过业务操作产生记录', 405);
          if (scope && (id || kind === 'products')) {
            // 写操作前先确认这条记录属于自己店铺；新建商品时下面会强制回填 shopId
            if (id) {
              const existing = store.get(kind, id, true);
              if (!existing || !inShopScope(store, kind, existing, scope)) fail('资料不存在', 404);
            }
          }
          if (method === 'POST' && kind === 'products' && id && parts[5] === 'sale-settings') { const row = updateProductSaleSettings(store, id, await body(req), actor); invalidateCatalog('products'); ok(row); return; }
          if (method === 'POST' && id && parts[5] === 'restore') {
            if (!store.get(kind, id, true)) fail('资料不存在', 404);
            store.remove(kind, id, false);
            invalidateCatalog(kind);
            stripRetiredPlacementRecord(store, kind, id);
            store.audit(actor.subject, '恢复资料', kind + '/' + id); ok(store.get(kind, id)); return;
          }
          if (method === 'DELETE' && id) { if (!store.get(kind, id)) fail('资料不存在', 404); validateRemoval(store,kind,id); store.remove(kind, id); invalidateCatalog(kind); store.audit(actor.subject, '移入回收站', kind + '/' + id); ok({ id }); return; }
          if ((method === 'POST' && !id) || (method === 'PUT' && id && !parts[5])) {
            const input = await body(req); if (id && !store.get(kind, id)) fail('资料不存在', 404);
            const entityId = id || (typeof input.id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(input.id) ? input.id : store.id(kind + '-'));
            if (!id && store.get(kind, entityId, true)) fail('ID 已存在', 409);
            if (kind === 'products' && id) Object.assign(input, preserveProductImages(input, store.get(kind, id)));
            // 商家管理员的商品归属由账号决定：表单传什么 shopId 都不算，避免把商品挂到别人店里
            if (scope && kind === 'products') {
              input.shopId = scope;
              const previous = id ? store.get('products', id) : null;
              // 板块决定支付与分账口径，商家不能自己拍板：新建商品或换板块一律进「审核中」，
              // 由平台在后台改成「出售中」才算通过。改价格/图片/库存不打断在售状态。
              const nextPlacement = String(input.placement ?? previous?.placement ?? '');
              if (!previous || nextPlacement !== String(previous.placement || '')) input.status = 'pending';
              // 审核中的商品不能被商家自己改成出售中，否则这道门禁形同虚设
              else if (previous.status === 'pending') input.status = 'pending';
              else if (input.status === undefined) input.status = previous.status;
              // 易货板块只认 barterMerchants：一律用本店绑定的那份，商家传别人的商户 ID 无效
              if (nextPlacement === 'barter') {
                const own = barterMerchantIdForShop(store, scope);
                if (!own) fail('本店还没有易货商户档案，请联系平台在「易货交易」里补录后再上架易货专区', 409);
                input.barterMerchantId = own;
              }
            }
            const clean = validate(kind, kind === 'products' ? { ...input, id: entityId } : input, undefined, { store, id });
            if (id && ['reviews', 'memberRequests'].includes(kind)) { const old = store.get(kind, id); for (const key of ['memberId', 'orderId', 'digest', 'details']) if (old[key] !== undefined) clean[key] = old[key]; }
            if (kind === 'members') { rejectRetiredAccounts(input, id?store.get(kind,id):null); protectBalances(id?store.get(kind,id):null,clean); }
            if (id && store.get(kind, id)?.source) { clean.source = store.get(kind, id).source; clean.sourceLabel = store.get(kind, id).sourceLabel; }
            // 与总后台同一条约束：店铺必须存在，且自营模式下不允许出现非主店商品
            if (kind === 'products') {
              if (clean.shopId && !store.get('platformShops', clean.shopId)) fail('所属店铺不存在');
              assertProductShop(store, clean, id ? store.get(kind, id) : null);
            }
            validateOwnership(store, kind, clean, entityId, input, actor);
            if (kind === 'products' && id) {
              const used = store.orders().filter(o => ['unpaid', 'shipping', 'group_pending'].includes(o.state)).flatMap(o => o.items).filter(i => i.productId === id); const previousProduct=store.get(kind,id); if(used.length && (previousProduct.shopId!==clean.shopId || Boolean(previousProduct.skus?.length)!==Boolean(clean.skus.length)))fail('未完成订单使用的店铺或库存模式不能改变',409);
              if (used.some(i => i.skuId && !clean.skus.some(s => s.id === i.skuId))) fail('未完成订单使用的规格不能删除', 409);
            }
            const referralChanged = kind === 'members' && clean.lastReferralApplication && clean.inviterId !== (store.get(kind, entityId)?.inviterId || ''); const row = store.put(kind, entityId, clean, id ? input.version : undefined); invalidateCatalog(kind); store.audit(actor.subject, referralChanged ? '会员推荐关系更正：' + clean.lastReferralApplication.reason : id ? '修改资料' : '新增资料', kind + '/' + entityId); ok(row); return;
          }
        }
        fail('后台接口不存在', 404);
      }
      if (url.pathname === '/api/auth/config' && method === 'GET') { ok({ ...auth.status(), localDemo, localTestSwitch, phoneLogin: phoneAuth.status() }); return; }
      // H5 / APP 套壳：手机号 + 验证码登录（与小程序共用同一 member 记录）
      if (url.pathname === '/api/auth/sms-send' && method === 'POST') { const input = await body(req); ok(await phoneAuth.sendCode(input?.phone)); return; }
      if (url.pathname === '/api/auth/sms-login' && method === 'POST') { const input = await body(req); ok(phoneAuth.login(input?.phone, input?.code)); return; }
      if (url.pathname === '/api/auth/local-members' && method === 'GET') {
        if (!localTestSwitch) fail('本地测试会员切换未开启', 403);
        localTestMember(store, member()); ok({ currentId: actor.subject, rows: localTestMemberRows(store) }); return;
      }
      if (url.pathname === '/api/auth/wechat' && method === 'POST') { ok(await auth.login(await body(req), clientAddress(req))); return; }
      if (url.pathname === '/api/auth/logout' && method === 'POST') {
        if (actor?.role !== 'member' || !bearer) fail('请登录会员', 401);
        store.db.prepare('DELETE FROM sessions WHERE hash=?').run(hashToken(bearer)); ok({ loggedOut: true }); return;
      }
      if (url.pathname === '/api/auth/local' && method === 'POST') {
        if (!localDemo) fail('本地演示登录未开启', 403);
        const input = await body(req); if (!input || typeof input !== 'object' || Array.isArray(input)) fail('登录资料格式不正确');
        const selectedId = input.memberId || 'demo-member';
        if (selectedId !== 'demo-member' && !localTestSwitch) fail('本地测试会员切换未开启', 403);
        const demo = localTestSwitch ? localTestMember(store, selectedId) : store.get('members', 'demo-member'); if (demo?.status !== 'normal') fail('本地演示会员已停用', 403);
        ok({ token: store.session('member', demo.id), expiresAt: Date.now() + 12 * 3600 * 1000, profile: { id: demo.id, name: demo.name, memberId: demo.memberId }, mode: 'local-demo' }); return;
      }
      if (parts[0] === 'api' && parts[1] === 'shop') {
        if (method !== 'GET') fail('接口方法不允许', 405);
        if (parts[2] === 'invitation' && parts.length === 4) { ok(auth.publicInvitation(parts[3])); return; }
        if (parts[2] === 'offline') { await handleOffline(store, parts, url, method, {}, null, ok, localDemo); return; }
        const extra = publicExtras(store, parts[2], parts[3]); if (extra !== undefined) { ok(extra); return; }
        if (parts[2] === 'home') {
          const cacheKey = catalogCache.key(url.pathname);
          const response = await catalogCache.getOrLoad(cacheKey, () => {
            const context = catalogContext(store);
            return { products: publicRows(store, 'products', context).filter(p => p.placement === 'home' || isConsumptionProduct(p) && p.categories?.includes('savings') || isSpecialPackageProduct(p) && p.categories?.includes('gifts')).map(p => listProductWithShop(store, p, context)), categories: publicRows(store, 'categories').filter(c => c.scope === 'catalog'), banners: publicRows(store, 'pages').filter(p => p.position === 'home'), announcement: publicRows(store, 'announcements').find(p => p.scope === 'home') || null };
          });
          send(res, { code: 0, data: response.value }, 200, { 'X-Catalog-Cache': response.state });
          return;
        }
        /**
         * 首屏装修（轻量）：只回横幅与左右两个爆款位，不带商品列表、不进目录缓存。
         *
         * 好物优选页把商品列表存在页面实例里（从详情返回不重排、不回到顶部），
         * 但装修是运营随时会换的：后台把爆款位换成新品后，会员切回 tab 看到的还是
         * 第一次进页面时那件——2026-12-11「换成洗沐全家桶，会员端还是旧毛巾」就是这个。
         * 所以列表照旧留着，装修单独刷这一份（实测 <2KB，10 秒节流足够）。
         */
        if (parts[2] === 'decor' && !parts[3] && method === 'GET') {
          const decorScope = url.searchParams.get('scope') === 'barter' ? 'barter' : 'discover';
          if (decorScope === 'barter') { ok({ scope: decorScope, ...barterStorefront(store).decor }); return; }
          const context = catalogContext(store);
          const pool = publicRows(store, 'products', context).filter(isDiscoverProduct);
          ok({ scope: decorScope, ...resolveDecor(store, { scope: decorScope, pool, mapProduct: p => listProductWithShop(store, p, context) }) });
          return;
        }
        if (parts[2] === 'discover') {
          const cacheKey = catalogCache.key(url.pathname, [
            ['category', url.searchParams.get('category') || ''],
            ['q', url.searchParams.get('q') || ''],
            ['page', url.searchParams.get('page') || ''],
            ['limit', url.searchParams.get('limit') || '']
          ]);
          const response = await catalogCache.getOrLoad(cacheKey, () => {
            const context = catalogContext(store);
            const pool = publicRows(store, 'products', context).filter(isDiscoverProduct);
          /**
           * 分类栏只露出**真正有商品**的分类。
           *
           * 2026-12-02 审核驳回「女装等页面无具体运营内容」的真实原因就在这里：
           * 后台配了 7 个发现页分类（女装/食品/手机数码/男装/鞋靴/百货/美妆），
           * 但自营模式下只有平台主店的食品有货，其余 6 个点进去是纯空白页 ——
           * 审核员随手点「女装」，看到的是一张空列表，判定「运营内容不完整」。
           * 空分类对用户同样是死胡同，不应该出现在导航里。
           */
          const filled = publicRows(store, 'categories')
            .filter(c => c.scope === 'discover')
            .filter(c => pool.some(p => p.category === c.name || p.categories?.includes(c.id)))
            .map(c => c.name);
          /**
           * 分页 + 分类 + 关键词。
           *
           * 2026-12-04 接入供应链货盘后，这个专区从 5 件涨到 1241 件，整包 JSON 约 2MB；
           * 小程序 setData 单次上限 1MB，一次性塞进去必然失败，页面只会停在上一屏旧数据上
           * （用户看到的就是「还是只有 5 件」）。所以列表必须分页下发。
           *
           * limit 默认 20：每张卡片还要把主图下载到本地，一次 20 张是手机端比较稳的量；
           * 上限 60，防止有人手工请求把内存撑爆。
           */
          const category = String(url.searchParams.get('category') || '').trim();
          const keyword = String(url.searchParams.get('q') || '').trim().toLowerCase();
          const scoped = pool.filter(p => {
            const byCategory = !category || category === '推荐' || p.category === category || p.categories?.includes(category);
            const byKeyword = !keyword || (String(p.name || '') + ' ' + String(p.subtitle || '')).toLowerCase().includes(keyword);
            return byCategory && byKeyword;
          });
          // 未上过新版小程序的客户端（线上 1.1.2 / 1.2.1）不会传 page，也就没有触底加载：
          // 它们只能看到第一屏，所以给到 60 件（约 100KB，setData 安全），而不是 20 件。
          // 新版本显式传 page+limit，走正常分页，不受这条影响。
          const paged = url.searchParams.has('page') || url.searchParams.has('limit');
          const limit = Math.min(60, Math.max(1, Number(url.searchParams.get('limit')) || (paged ? 20 : 60)));
          const page = Math.max(1, Math.floor(Number(url.searchParams.get('page')) || 1));
          const start = (page - 1) * limit;
          const rows = scoped.slice(start, start + limit);
          // 首屏装饰跟着列表一起下发：横幅（图片/视频）与左右两个爆款位。
          // 手动设置超过 7 天没人改，就自动换成近 30 天销量前二（口径在 backend/discover-decor.mjs）。
            return {
              products: rows.map(p => listProductWithShop(store, p, context)),
              categories: ['推荐', ...filled],
              total: scoped.length,
              page,
              limit,
              hasMore: start + limit < scoped.length,
              announcement: publicRows(store, 'announcements').find(p => p.scope === 'discover') || null,
              decor: resolveDecor(store, { pool, mapProduct: p => listProductWithShop(store, p, context) })
            };
          });
          send(res, { code: 0, data: response.value }, 200, { 'X-Catalog-Cache': response.state });
          return;
        }
        // 易货专区对游客开放浏览：商品、券价、库存都是公开信息，只有下单才需要会员身份。
        // 审核要求「先浏览体验、再由用户自行选择授权登录」，所以列表与详情不能再走 member 段。
        if (parts[2] === 'barter' && parts[3] === 'home' && !parts[4]) { ok(barterStorefront(store)); return; }
        if (parts[2] === 'barter' && parts[3] === 'products' && parts[4] && !parts[5]) { ok(barterProductDetail(store, parts[4])); return; }
        if (parts[2] === 'products') {
          if (parts[3]) {
            const cacheKey = catalogCache.key(url.pathname);
            const response = await catalogCache.getOrLoad(cacheKey, () => {
              const p = store.get('products', parts[3]); if (!p || !publicProductVisible(store, p)) fail('商品不存在或已下架', 404);
              return publicProductWithShop(store, p);
            });
            send(res, { code: 0, data: response.value }, 200, { 'X-Catalog-Cache': response.state });
            return;
          }
          const cacheKey = catalogCache.key(url.pathname, [
            ['category', url.searchParams.get('category') || ''],
            ['placement', url.searchParams.get('placement') || ''],
            ['region', url.searchParams.get('region') || ''],
            ['inStock', url.searchParams.get('inStock') || ''],
            ['sort', url.searchParams.get('sort') || ''],
            ['descending', url.searchParams.get('descending') || ''],
            ['q', url.searchParams.get('q') || ''],
            ['status', url.searchParams.get('status') || ''],
            ['scope', url.searchParams.get('scope') || ''],
            ['page', url.searchParams.get('page') || ''],
            ['limit', url.searchParams.get('limit') || '']
          ]);
          const response = await catalogCache.getOrLoad(cacheKey, () => {
            const context = catalogContext(store);
            let rows = publicRows(store, 'products', context); const category = url.searchParams.get('category'); const placement = url.searchParams.get('placement');
          if (category) rows = rows.filter(p => category === 'savings' ? isConsumptionProduct(p) && p.categories?.includes('savings') : category === 'gifts' ? isSpecialPackageProduct(p) && p.categories?.includes('gifts') : p.categories?.includes(category) || p.category === category);
          if (placement) rows = rows.filter(p => p.placement === placement);
          // 特产地区筛选：region 为空 / all 表示「全部地区」，其余按 regionId 精确匹配。
          // 筛选在服务端做，分页与销量、价格排序才能正确叠加。
          const region = (url.searchParams.get('region') || '').trim();
          if (region) rows = filterByRegion(rows, region);
          if (url.searchParams.get('inStock') === '1') rows = rows.filter(p => Number(p.stock) > 0);
          const sort = url.searchParams.get('sort');
          if (sort === 'price') rows.sort((a, b) => (Number(a.memberPrice) - Number(b.memberPrice)) * (url.searchParams.get('descending') === '1' ? -1 : 1));
          if (sort === 'sales') rows.sort((a, b) => (b.sales || 0) - (a.sales || 0));
          if (sort === 'new') rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
            const result = paginate(rows.map(p => listProductWithShop(store, p, context)), url.searchParams);
            // 只有自营专区需要地区栏；其他专区不返回，避免前端多出无意义的按钮行。
            if (category === 'savings') result.regions = listRegions(store);
            return result;
          });
          send(res, { code: 0, data: response.value }, 200, { 'X-Catalog-Cache': response.state });
          return;
        }
        if (parts[2] === 'stores') { let rows = publicRows(store, 'stores'); const category = url.searchParams.get('category'); if (category === 'followed') rows = []; else if (category && category !== 'recommended') rows = rows.filter(s => s.categoryId === category); const sort = url.searchParams.get('sort'); if (sort === 'rating') rows.sort((a, b) => b.rating - a.rating); if (sort === 'distance') rows.sort((a, b) => a.distance - b.distance); if (['ascending', 'descending'].includes(sort)) rows.sort((a, b) => (a.averagePrice - b.averagePrice) * (sort === 'ascending' ? 1 : -1)); ok({ ...paginate(rows, url.searchParams), categories: publicRows(store, 'categories').filter(c => c.scope === 'store') }); return; }
        if (parts[2] === 'services') { const rows = publicRows(store, 'services'); ok({ featuredServices: rows.filter(r => r.group === 'featured'), lifeServices: rows.filter(r => r.group === 'life') }); return; }
        if (parts[2] === 'announcements') { ok(publicRows(store, 'announcements').filter(r => !url.searchParams.get('scope') || r.scope === url.searchParams.get('scope'))); return; }
        if (parts[2] === 'activities') { ok(publicRows(store, 'activities')); return; }
        if (parts[2] === 'profile') { const shop = store.setting('shop'); ok({ shopname: shop.shopname, description: shop.description, hours: shop.hours, servicePhone: shop.servicePhone, address: shop.address, businessStatus: shop.businessStatus }); return; }
      }
      if (parts[0] === 'api' && parts[1] === 'venue') {
        // 合作方核销端：只有 role=venue 的账号能进，进来后也只能碰自己场所的数据。
        if (method !== 'GET' && origin && !sameOrigins.includes(origin) && !actor) fail('来源不允许', 403);
        const input = method === 'GET' ? {} : await body(req);
        handleVenue(store, parts, url, method, input, actor, ok); return;
      }
      if (parts[0] === 'api' && parts[1] === 'member') {
        const memberId = member();
        actor.authMode = auth.mode;
        if (parts[2] === 'media' && method === 'GET') { const image=await memberImage(store,privateUploadRoot,parts[3],memberId);res.writeHead(200,{'Content-Type':image.mime,'Cache-Control':'private, no-store'});res.end(image.bytes);return; }
        const memberInput = method === 'GET' ? {} : await body(req);
        // 以 __ 开头的字段是内部标记（如微信回调的 __paySource、自动任务的 __now），
        // 会员端同样禁止外部注入，否则可以伪造「已在线收款」或「售后期已满」。
        if (memberInput && typeof memberInput === 'object') for (const key of Object.keys(memberInput)) if (key.startsWith('__')) delete memberInput[key];
        if (parts[2] === 'invitation' && parts.length === 3 && method === 'GET') { ok(auth.invitationFor(memberId)); return; }
        if (parts[2] === 'invitation' && parts[3] === 'relation' && parts.length === 4 && method === 'GET') { ok(auth.invitationRelation(memberId)); return; }
        if (parts[2] === 'invitation' && parts[3] === 'gift' && parts.length === 4 && method === 'POST') { ok(auth.setGift(memberId, memberInput)); return; }
        if (parts[2] === 'invitation' && parts[3] === 'bind' && parts.length === 4 && method === 'POST') { ok(auth.bindInvitation(memberId, memberInput)); return; }
        if (parts[2] === 'invitation' && parts[3] === 'qrcode' && parts.length === 4 && method === 'POST') {
          if (!memberInput || Array.isArray(memberInput) || Object.keys(memberInput).length) fail('生成本人邀请海报无需指定其他会员资料');
          ok(await auth.invitationQr(memberId)); return;
        }
        if (parts[2] === 'pickup') { await handlePickup(store, parts, url, method, memberInput, actor, ok); return; }
        if (parts[2] === 'entitlements') { handleMemberEntitlements(store, parts, method, actor, ok); return; }
        if (parts[2] === 'barter') {
          if (parts[3] === 'home' && !parts[4] && method === 'GET') { ok(barterStorefront(store)); return; }
          if (parts[3] === 'products' && parts[4] && !parts[5] && method === 'GET') { ok(barterProductDetail(store, parts[4])); return; }
        }
        if (parts[2] === 'offline') { await handleOffline(store, parts, url, method, memberInput, actor, ok, localDemo); return; }
        if (parts[2] === 'phone' && parts[3] === 'bind' && parts.length === 4 && method === 'POST') {
          // 小程序 getPhoneNumber 授权码换取手机号后绑定；手机号已属他人时按规则合并空账号
          const boundPhone = await wechatPhone.exchange(memberInput?.code);
          ok(phoneAuth.bindPhone(memberId, boundPhone));
          return;
        }
        if (parts[2] === 'phone' && parts[3] === 'bind-code' && parts.length === 4 && method === 'POST') {
          // 兜底：没有微信手机号授权权限时，用短信验证码绑定
          ok(phoneAuth.bindPhoneWithCode(memberId, memberInput?.phone, memberInput?.code));
          return;
        }
        if (parts[2] === 'pay') {
          if (parts[3] === 'h5prepay') { await handleMemberH5Pay(store, parts, method, memberInput, actor, ok); return; }
          await handleMemberPay(store, parts, method, memberInput, actor, ok);
          return;
        }
        if (parts[2] === 'upload' && method === 'POST') { const row=await saveMemberImage(store,privateUploadRoot,memberId,memberInput);ok({id:row.id,name:row.name});return; }
        if (await handleMember(store, parts, url, method, memberInput, actor, ok, paginate)) return;
        if (parts[2] === 'profile' && method === 'GET') { const row = store.get('members', memberId); const orders = store.orders(memberId); const counts = Object.fromEntries(Object.keys(orderStates).map(s => [s, orders.filter(o => o.state === s).length])); counts.aftersales = store.all('refunds').filter(r => r.memberId === memberId && ['pending', 'refunding'].includes(r.status)).length; const offlineOrders = listOfflineOrders(store, memberId), offlineCounts = { unpaid: offlineOrders.filter(o => o.state === 'unpaid').length, aftersales: offlineOrders.filter(o => o.state === 'refund_pending').length }; counts.unpaid += offlineCounts.unpaid; counts.aftersales += offlineCounts.aftersales; ok({ ...(auth.mode === 'wechat' && auth.ownsIdentity(memberId) ? { invitation: auth.invitationFor(memberId, { lenient: true }) } : {}), hasOfflineMerchant: hasOfflineMerchant(store, memberId), offlineCounts, subscriptionCertificate: subscriptionCertificate(store, memberId), profile: { name: row.name, memberId: row.memberId, level: row.level, mall: store.setting('shop').shopname, phone: row.phone || '', phoneVerified: Boolean(String(row.phone || '').trim()), memberType: memberTypeOf(row), memberTypeLabel: memberTypeLabels[memberTypeOf(row)], merchantBadge: isMerchantMember(row) ? merchantBadge : '' }, balances: ['electronic', 'consumption', 'reportingPoints'].map(id => ({ id, value: id === 'reportingPoints' ? formatReportingPoints(row[id] || 0) : formatAccount(row[id] || 0) })), voucherBuckets: bucketView(row), points: formatAccount(row.points || 0), counts, mode: auth.mode }); return; }
        if (parts[2] === 'orders') {
          if (!parts[3] && method === 'GET') { const params = new URLSearchParams(url.searchParams); let rows = store.orders(memberId); if (params.get('status') === 'aftersales') { const ids = store.all('refunds').filter(r => r.memberId === memberId).map(r => r.orderId); rows = rows.filter(r => ids.includes(r.id)); params.delete('status'); } ok(paginate(rows, params)); return; }
          if (!parts[3] && method === 'POST') { ok(createOrder(store, memberId, memberInput)); return; }
          // 会员查物流轨迹：只能查自己的订单
          if (parts[3] && parts[4] === 'express' && !parts[5] && method === 'GET') { const row = store.order(parts[3]); if (!row || row.memberId !== memberId) fail('订单不存在', 404); ok(await expressPath(store, row)); return; }
          if (parts[3] && parts[4] && method === 'POST') { ok(orderAction(store, parts[3], parts[4], memberInput, actor)); return; }
          if (parts[3] && method === 'GET') { const row = store.order(parts[3]); if (!row || row.memberId !== memberId) fail('订单不存在', 404); ok(row); return; }
        }
      }
      if (parts[0] === 'api') fail('接口不存在', 404);
      if (method !== 'GET' && method !== 'HEAD') fail('接口方法不允许', 405);
      const pathname = decodeURIComponent(url.pathname); let filename;
      // /uploads/s<宽>/xxx.jpg：线上原图动辄 1MB 起步，列表直接吃原图会拖到好几秒。
      // 这里按需生成小图（磁盘缓存、同尺寸只算一次），生成不了就回落到原图，不让页面白块。
      const variant = pathname.startsWith('/uploads/') ? parseVariantPath(pathname) : null;
      if (variant) {
        const served = await ensureVariant({ uploadRoot, cacheRoot: imageCacheRoot, width: variant.width, stem: variant.stem, format: variant.format });
        if (served) {
          const bytes = await readFile(served);
          res.writeHead(200, {
            'Content-Type': variantContentType(variant.format),
            'Content-Length': bytes.length,
            // 文件名是上传时的 UUID，内容永不变更 → 一年强缓存，回访不再重复下载
            'Cache-Control': 'public, max-age=31536000, immutable'
          });
          res.end(method === 'HEAD' ? undefined : bytes);
          return;
        }
      }
      if (pathname === '/admin' || pathname === '/admin/') filename = path.join(root, 'admin/index.html');
      else if (pathname === '/platform' || pathname === '/platform/') filename = path.join(root, 'platform/index.html');
      else if (pathname === '/system' || pathname === '/system/') filename = path.join(root, 'system/index.html');
      else if (pathname === '/') filename = path.join(root, 'preview/index.html');
      else if (pathname.startsWith('/assets/')) filename = path.resolve(root, 'miniprogram', '.' + pathname);
      else if (pathname.startsWith('/uploads/')) filename = path.resolve(uploadRoot, pathname.slice('/uploads/'.length));
      else filename = path.resolve(root, '.' + pathname);
      const allowedRoots = ['admin', 'platform', 'preview', 'miniprogram', 'system'].map(n => path.join(root, n)); allowedRoots.push(uploadRoot);
      if (!allowedRoots.some(dir => filename.startsWith(dir + path.sep)) || ['.sqlite', '.ps1', '.cmd'].includes(path.extname(filename))) fail('禁止访问', 403);
      // 视频要支持分段请求（Range）：不然微信播放器得把整段下完才出画面，横幅视频的体验会很差。
      // 视频文件与上传图一样是 UUID 命名、内容不变，所以给一年强缓存。
      if (path.extname(filename).toLowerCase() === '.mp4') {
        const info = await stat(filename);
        const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable' };
        const match = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
        if (match) {
          const start = match[1] ? Number(match[1]) : 0;
          const end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
          if (!Number.isFinite(start) || start >= info.size || start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + info.size }); res.end(); return; }
          res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': 'bytes ' + start + '-' + end + '/' + info.size });
          if (method === 'HEAD') { res.end(); return; }
          createReadStream(filename, { start, end }).pipe(res); return;
        }
        res.writeHead(200, { ...headers, 'Content-Length': info.size });
        if (method === 'HEAD') { res.end(); return; }
        createReadStream(filename).pipe(res); return;
      }
      const bytes = await readFile(filename);
      // 上传图（UUID 命名，内容不变）给一年强缓存；项目素材图给 7 天（发版可能换内容）；
      // 代码与页面保持 no-store，避免发版后拿到旧前端。
      const isUpload = pathname.startsWith('/uploads/');
      const isAssetImage = pathname.startsWith('/assets/') && ['.png', '.jpg', '.jpeg', '.webp', '.svg'].includes(path.extname(filename).toLowerCase());
      const cacheControl = isUpload ? 'public, max-age=31536000, immutable' : isAssetImage ? 'public, max-age=604800' : 'no-store';
      res.writeHead(200, { 'Content-Type': mime[path.extname(filename)] || 'application/octet-stream', 'Cache-Control': cacheControl }); res.end(method === 'HEAD' ? undefined : bytes);
    } catch (error) { send(res, { code: error.status || (error.code === 'ENOENT' ? 404 : 500), message: error.status || error.code === 'ENOENT' ? (error.code === 'ENOENT' ? '文件不存在' : error.message) : '服务器内部错误' }, error.status || (error.code === 'ENOENT' ? 404 : 500)); if (!error.status && error.code !== 'ENOENT') console.error(error); }
  });
  let automationTimer;
  let lastReconcileAt = 0;
  const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
  const checkAutomation = () => {
    try { runAutomations(store); } catch (error) { console.error('自动任务检查失败：', error.message); }
    try { const result = runOfflineSettlements(store); if (result.errors.length) console.error('门店结算检查：', result.errors.length, '笔待处理'); } catch (error) { console.error('门店结算检查失败：', error.message); }
    retryPendingShippings(store).then(rows => { const failed = rows.filter(r => !r.ok && !r.skipped); if (failed.length) console.error('发货上报重推：', failed.length, '笔仍失败'); }).catch(error => console.error('发货上报重推失败：', error.message));
    // 风火递退款状态对账：客户一申请退款就要把风火递端的待发货单挂起，
    // 否则仓库照常打单发货。状态一致的订单直接跳过，不产生接口调用。
    syncFhdStatuses(store).then(s => {
      if (s.synced) console.log('风火递状态同步：', s.synced, '笔');
      if (s.failed) console.error('风火递状态同步：', s.failed, '笔失败', s.errors.slice(0, 3).join('；'));
    }).catch(error => console.error('风火递状态同步失败：', error.message));
    // 自动推单：新的待发货订单 30 秒内自动进风火递待打印列表，仓库不用再逐个点按钮。
    // 商户未授权时内部直接跳过（不产生接口调用），所以授权前开着也不会报错刷屏。
    autoPushPendingOrders(store).then(s => {
      if (s.pushed) console.log('风火递自动推单：', s.pushed, '笔');
      if (s.failed) console.error('风火递自动推单：', s.failed, '笔失败', s.errors.slice(0, 3).join('；'));
    }).catch(error => console.error('风火递自动推单失败：', error.message));
    // 定时打单：每天到点把待发货订单推给风火递（风火递自动打印随后取号出纸）。
    // 没配 fhdPrintAt 时内部直接跳过，不产生接口调用。
    pushScheduledOrders(store).then(s => {
      if (s.pushed) console.log('风火递定时打单：', s.at, '推送', s.pushed, '笔');
      if (s.failed) console.error('风火递定时打单：', s.failed, '笔失败', s.errors.slice(0, 3).join('；'));
    }).catch(error => console.error('风火递定时打单失败：', error.message));
    // 核销小票补发：缺纸/离线时任务留在 pending，30 秒一轮补；失败 3 次或 15 分钟过期转人工。
    // 未配置飞鹅时 flushPrintQueue 内部直接跳过，不会产生噪音。
    flushPrintQueue(store).then(s => {
      if (s.sent || s.printed) console.log('核销小票：下发', s.sent, '张，确认打印', s.printed, '张');
      if (s.failed || s.expired) console.error('核销小票：下发失败', s.failed, '张，过期', s.expired, '张，需人工补打');
    }).catch(error => console.error('核销小票补发失败：', error.message));
    // 配送备货单：付款满 N 分钟、仍是待发货、还没出过纸的配送单，到点出一张。
    // 不靠内存计时器，按 paymentAt 现算，服务重启不会丢单。
    flushStockPrints(store).then(s => {
      if (s.created) console.log('配送备货单：到点出单', s.created, '张');
    }).catch(error => console.error('配送备货单巡检失败：', error.message));
    // 退款对账：回调会丢，靠主动查询兜底，把卡在「退款处理中」的售后单收口。
    // 自动化每 30 秒一跳，但查微信接口要 5 分钟一次：避免有单在途时打出高频请求。
    if (Date.now() - lastReconcileAt >= RECONCILE_INTERVAL_MS) {
      lastReconcileAt = Date.now();
      pollSxfPayments(store).catch(error => console.error('随行付查单任务失败：', error.message));
      // 供应链代发对账：补提交失败的单，把对方已发货的单回填物流。
      // 对方消息池恒为 0、回调又是唯一通道，丢了就没有补偿源，只能主动查。
      reconcileSupplierOrders(store).then(result => {
        if (result.submitted) console.log('供应链代发：补提交', result.submitted, '笔');
        if (result.shipped) console.log('供应链代发：回填物流', result.shipped, '笔');
        if (result.submitFailed) console.error('供应链代发：', result.submitFailed, '笔提交失败，需人工处理');
        if (result.returnSynced) console.log('供应链售后：', result.returnSynced, '笔状态已更新');
        // 对方审核通过的单，到这一步才真正把钱退给买家（供应链单退款放最后一环）
        return settleDeferredRefunds(store);
      }).then(result => {
        if (result.settled) console.log('供应链售后：', result.settled, '笔对方已退款，买家原路退回完成');
        if (result.rejected) console.error('供应链售后：', result.rejected, '笔被供应商拒绝，需人工处理');
        if (result.errors.length) console.error('供应链售后：', result.errors.length, '笔买家退款发起失败，下轮重试');
      }).catch(error => console.error('供应链代发对账失败：', error.message));
      reconcileRefunds(store).then(result => {
        if (result.settled) console.log('退款对账：', result.settled, '笔确认到账');
        if (result.failed) console.error('退款对账：', result.failed, '笔查询失败，下轮重试');
        if (result.stale.length) console.error('退款对账：', result.stale.length, '笔超过 24 小时仍在处理中，需人工核对');
      }).catch(error => console.error('退款对账失败：', error.message));
    }
  };
  server.on('listening', () => { if (automationIntervalMs > 0) { checkAutomation(); automationTimer = setInterval(checkAutomation, automationIntervalMs); automationTimer.unref(); } });
  server.on('close', () => clearInterval(automationTimer));
  return { server, store, close: () => new Promise(resolve => { clearInterval(automationTimer); clearInterval(attemptSweep); catalogCache.close(); server.close(() => { store.db.close(); resolve(); }); server.closeAllConnections?.(); }) };
}
async function main() {
  // 命令行显式传入的环境变量优先于 .env，便于本地用副本库/备用端口做验证。
  const providedEnv = { ...process.env };
  try { process.loadEnvFile(path.join(root, '.env')); } catch (error) { if (error.code !== 'ENOENT') throw new Error('本机环境配置文件无法读取'); }
  Object.assign(process.env, providedEnv);
  // FHBOSS_HOST 不填 = 只给本机用；填 0.0.0.0 = 允许局域网访问（同时自动放开同源校验）。
  const host = process.env.FHBOSS_HOST || '127.0.0.1';
  const lanHost = host !== '127.0.0.1' && host !== 'localhost';
  const port = Number(process.env.FHBOSS_PORT || 5180);
  const dbPath = process.env.FHBOSS_DB ? path.resolve(process.env.FHBOSS_DB) : path.join(root, 'backend/local/mall.sqlite');
  const workers = Math.max(1, Math.floor(Number(process.env.FHBOSS_WORKERS) || 1));
  const automationEnabled = process.env.FHBOSS_AUTOMATION !== '0';
  if (workers > 1 && cluster.isPrimary) {
    // 迁移/种子只在 fork 之前跑一次：多个 worker 同时改库会互相抢写锁，也容易重复执行迁移。
    const bootstrapStoreInstance = openStore(dbPath, root, process.env.FHBOSS_ADMIN_PASSWORD);
    bootstrapStore(bootstrapStoreInstance);
    bootstrapStoreInstance.db.close();
    let shuttingDown = false;
    let restarts = 0;
    const indexById = new Map();
    const fork = index => { const worker = cluster.fork({ FHBOSS_WORKER_INDEX: String(index) }); indexById.set(worker.id, index); };
    for (let i = 0; i < workers; i++) fork(i);
    cluster.on('exit', (worker, code, signal) => {
      const index = indexById.get(worker.id) ?? 0;
      indexById.delete(worker.id);
      if (shuttingDown || worker.exitedAfterDisconnect) return;
      restarts += 1;
      const delay = Math.min(10000, 500 * restarts);
      console.error(`[cluster] worker ${worker.process.pid} 退出 (${code}/${signal})，${delay}ms 后重启`);
      setTimeout(() => fork(index), delay).unref();
    });
    const stop = () => {
      shuttingDown = true;
      for (const worker of Object.values(cluster.workers || {})) worker?.disconnect();
      setTimeout(() => process.exit(0), 3000).unref();
    };
    process.on('SIGTERM', stop); process.on('SIGINT', stop);
    console.log(`渔洲易选已启动 ${workers} 个 worker（主进程 ${process.pid}）`);
    return;
  }
  const index = Number(process.env.FHBOSS_WORKER_INDEX || 0);
  // 商品目录缓存只在 worker 内建连；primary 只负责 fork，不处理请求。
  const catalogCache = createCatalogCache({
    url: process.env.FHBOSS_REDIS_URL || 'redis://127.0.0.1:6379/0',
    ttl: Number(process.env.FHBOSS_CATALOG_CACHE_TTL) || 20,
    enabled: process.env.FHBOSS_CATALOG_CACHE === '1',
    poolSize: Number(process.env.FHBOSS_REDIS_POOL) || 4
  });
  const app = createApplication({
    dbPath,
    bootstrap: workers === 1,
    lan: lanHost || process.env.FHBOSS_LAN === '1',
    // 自动任务只让 0 号 worker 跑，否则 4 个进程会重复关单、重复退款、重复推单。
    automationIntervalMs: automationEnabled && index === 0 ? 30000 : 0,
    catalogCache
  });
  app.server.listen(port, host, () => {
    console.log(`渔洲易选本地后台：http://127.0.0.1:${port}/admin/\n小程序联通预览：http://127.0.0.1:${port}/`);
    if (workers > 1) console.log(`worker #${index} pid=${process.pid} 已就绪`);
    if (lanHost || host === '0.0.0.0') {
      const addresses = Object.values(os.networkInterfaces()).flat().filter(net => net && net.family === 'IPv4' && !net.internal).map(net => net.address);
      for (const address of addresses) console.log(`局域网同事访问：http://${address}:${port}/admin/`);
    }
  });
  app.server.on('error', error => { console.error(error.message); process.exitCode = 1; app.store.db.close(); });
  const shutdown = () => { app.close().finally(() => process.exit(0)); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}
// 只有被直接执行（node backend/server.mjs）才启动监听。
// 测试和脚本 import 本模块只是取 createApplication，之前会顺带在 5180 起一个服务，
// 端口被占时报 EADDRINUSE 并把退出码改成 1，整批测试跟着失败。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
